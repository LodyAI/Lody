#[path = "e2ee_gateway_dispatch_ext.rs"]
mod ext;
#[path = "e2ee_gateway_dispatch_fork_conflicts.rs"]
mod fork_conflicts;

pub use ext::E2eeLocalProjectControlPort;

use super::{AuthorizedRemoteE2eeRequest, E2eeBusinessRpcExecutor, E2eeWorkspaceTrustPort};
use async_trait::async_trait;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, CodeCollabCallContext,
    CodeCollabCheckPathsRequest, CodeCollabInitDirectoryRequest, CodeCollabOpenDiffManifestRequest,
    CodeCollabReadBlobRequest, CodeCollabRefreshTextRequest, CodeCollabRpcPort,
    CodeCollabSaveTextRequest, CodeCollabV3DiffResponse, CodeCollabV3DiffSource,
    CodeCollabV3ErrorCode, CodeCollabV3MessageBudget, CodeCollabV3QueryRequest,
    CodeCollabV3QueryResponse, LocalProjectId, PortError, PortErrorKind, PortResult,
    SessionForkErrorCode, SessionForkResponse, SessionForkSpec, SessionGenerateTitleErrorCode,
    SessionGenerateTitleOutcome, SessionGenerateTitleRequest, SessionId, TurnId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_ports::{LoroPendingUserTurn, MachineId, MachineStatusSnapshot};
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

const MAX_SEARCH_QUERY_LEN: usize = 512;
const MAX_SEARCH_LIMIT: usize = 200;
const MAX_LIST_DIR_PATH_LEN: usize = 4096;
const MAX_LIST_DIR_LIMIT: usize = 5000;
const MAX_CURSOR_LEN: usize = 64;
const MAX_MANIFEST_CURSOR_LEN: usize = 256;
const MAX_CHECK_PATH_LEN: usize = 4096;

/// The live daemon adapter installed by the connected `lody` composition.
pub struct DaemonE2eeBusinessRpcExecutor {
    service: Arc<dyn ApplicationService>,
    code_collab: Option<Arc<dyn CodeCollabRpcPort>>,
    local_project_control: Option<Arc<dyn E2eeLocalProjectControlPort>>,
    agent_config_exchanges: Arc<ext::AgentConfigExchangeStore>,
    acp_interactions: Arc<crate::e2ee_acp_interaction::E2eeAcpInteractionStore>,
    machine_id: MachineId,
    data_dir: Option<PathBuf>,
}

struct DispatchContext {
    service: Arc<dyn ApplicationService>,
    code_collab: Option<Arc<dyn CodeCollabRpcPort>>,
    local_project_control: Option<Arc<dyn E2eeLocalProjectControlPort>>,
    agent_config_exchanges: Arc<ext::AgentConfigExchangeStore>,
    acp_interactions: Arc<crate::e2ee_acp_interaction::E2eeAcpInteractionStore>,
    envelope_request_id: Option<String>,
    requester_transport_key_hex: Option<String>,
    workflow_grant_signature: Option<String>,
    trust: Option<Arc<dyn E2eeWorkspaceTrustPort>>,
    machine_id: MachineId,
    data_dir: Option<PathBuf>,
}

impl DaemonE2eeBusinessRpcExecutor {
    /// Binds the actual daemon service and its Code Collab port to the encrypted RPC gateway.
    pub fn new(
        service: Arc<dyn ApplicationService>,
        code_collab: Option<Arc<dyn CodeCollabRpcPort>>,
        machine_id: MachineId,
        data_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            service,
            code_collab,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            machine_id,
            data_dir,
        }
    }

    /// Attaches the encrypted `local-project/control` executor from the L3 assembly root.
    #[must_use]
    pub fn with_local_project_control(
        mut self,
        local_project_control: Arc<dyn E2eeLocalProjectControlPort>,
    ) -> Self {
        self.local_project_control = Some(local_project_control);
        self
    }
}

enum CodeCollabAccess {
    Member,
    Owner,
    Save {
        genesis: [u8; 32],
        generation: String,
    },
}

#[async_trait]
impl E2eeBusinessRpcExecutor for DaemonE2eeBusinessRpcExecutor {
    async fn execute(
        &self,
        principal: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        self.execute_inner(
            principal,
            CodeCollabAccess::Member,
            None,
            None,
            None,
            None,
            None,
            workspace_id,
            method,
            params,
        )
        .await
    }

    async fn execute_authorized(
        &self,
        authorized: &AuthorizedRemoteE2eeRequest,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        let access = if !authorized.caller_is_owner {
            CodeCollabAccess::Member
        } else if let Some(admission) = authorized.code_collab_v3.as_deref()
            && authorized.policy.lane == lody_core::E2eeRpcLane::Write
            && authorized.policy.scope == lody_core::E2eeRpcScope::Machine
            && &admission.workspace_id == workspace_id
        {
            CodeCollabAccess::Save {
                genesis: admission.genesis,
                generation: admission.generation.clone(),
            }
        } else {
            CodeCollabAccess::Owner
        };
        self.execute_inner(
            &authorized.principal,
            access,
            Some(&authorized.request_id),
            Some(&authorized.requester_transport_key_hex),
            authorized.workflow_grant_signature.as_deref(),
            authorized.plugin_scope_grant.clone(),
            Some(Arc::clone(authorized.trust_port())),
            workspace_id,
            method,
            params,
        )
        .await
    }
}

impl DaemonE2eeBusinessRpcExecutor {
    #[allow(clippy::too_many_arguments)]
    async fn execute_inner(
        &self,
        principal: &VerifiedPrincipal,
        access: CodeCollabAccess,
        envelope_request_id: Option<&str>,
        requester_transport_key_hex: Option<&str>,
        workflow_grant_signature: Option<&str>,
        plugin_scope_grant: Option<Value>,
        trust: Option<Arc<dyn E2eeWorkspaceTrustPort>>,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        let service = Arc::clone(&self.service);
        let code_collab = self.code_collab.as_ref().map(Arc::clone);
        let local_project_control = self.local_project_control.as_ref().map(Arc::clone);
        let agent_config_exchanges = Arc::clone(&self.agent_config_exchanges);
        let acp_interactions = Arc::clone(&self.acp_interactions);
        let envelope_request_id = envelope_request_id.map(str::to_string);
        let requester_transport_key_hex = requester_transport_key_hex.map(str::to_string);
        let workflow_grant_signature = workflow_grant_signature.map(str::to_string);
        let machine_id = self.machine_id.clone();
        let data_dir = self.data_dir.clone();
        let principal = principal.clone();
        let workspace_id = workspace_id.clone();
        let method = method.to_string();
        let params = params.clone();
        tokio::task::spawn_blocking(move || {
            dispatch(
                DispatchContext {
                    service,
                    code_collab,
                    local_project_control,
                    agent_config_exchanges,
                    acp_interactions,
                    envelope_request_id,
                    requester_transport_key_hex,
                    workflow_grant_signature,
                    trust,
                    machine_id,
                    data_dir,
                },
                &principal,
                access,
                plugin_scope_grant,
                &workspace_id,
                &method,
                &params,
            )
        })
        .await
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                "e2ee business RPC task failed",
                err,
            )
        })?
    }
}

fn dispatch(
    context: DispatchContext,
    principal: &VerifiedPrincipal,
    access: CodeCollabAccess,
    plugin_scope_grant: Option<Value>,
    workspace_id: &WorkspaceId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    match method {
        "file/list-dir" => {
            let rpc = context
                .code_collab
                .ok_or_else(|| PortError::capability_unavailable("codeCollabRpc"))?;
            let params: SessionDirectoryParams = parse_params(params, method)?;
            if params.v != 3 {
                return Ok(json!({"status":"error","code":"unsupported_protocol"}));
            }
            let session = session_id(&params.session_id)?;
            validate_max_chars(&params.path, "path", MAX_LIST_DIR_PATH_LEN)?;
            validate_limit(params.limit, MAX_LIST_DIR_LIMIT)?;
            let caller = scoped_code_collab_principal(
                principal,
                workspace_id,
                &context.machine_id,
                &session,
            )?;
            match rpc.list_dir(
                &caller,
                workspace_id,
                &session,
                None,
                None,
                &params.path,
                params.limit,
                None,
            )? {
                Ok(page) => {
                    use lody_ports::CodeCollabDirEntryKind as Kind;
                    let entries: Vec<_> = page
                        .entries
                        .into_iter()
                        .filter_map(|entry| {
                            let kind = match entry.kind {
                                Kind::Dir => "directory",
                                Kind::File => "file",
                                Kind::Symlink | Kind::Special => return None,
                            };
                            Some(json!({"name":entry.name,"type":kind}))
                        })
                        .collect();
                    Ok(json!({"status":"ok","entries":entries,"truncated":page.truncated}))
                }
                Err(error) => Ok(json!({"status":"error","code":error.code})),
            }
        }
        "machine/status" => machine_status(
            &context.service,
            &context.machine_id,
            context.data_dir.as_deref(),
            params,
        ),
        "session/list-interactions"
        | "session/respond-interaction"
        | "session/hold-interaction" => {
            let sid = session_id(
                params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| invalid_input("missing params.sessionId"))?,
            )?;
            let command = match method {
                "session/respond-interaction" => lody_app::SessionInteractionCommand::Respond(
                    params
                        .get("reply")
                        .cloned()
                        .ok_or_else(|| invalid_input("missing params.reply"))?,
                ),
                "session/hold-interaction" => lody_app::SessionInteractionCommand::Hold(
                    params
                        .get("hold")
                        .cloned()
                        .ok_or_else(|| invalid_input("missing params.hold"))?,
                ),
                _ => lody_app::SessionInteractionCommand::List,
            };
            context
                .service
                .session_interactions(principal, workspace_id, &sid, &command)
        }
        "session/live-status" => session_live_status(
            &context.service,
            &context.machine_id,
            principal,
            workspace_id,
            params,
        ),
        "session/cancel" => {
            session_cancel(context.service.as_ref(), principal, workspace_id, params)
        }
        "session/dispatch-turn" => {
            session_dispatch_turn(context.service.as_ref(), principal, workspace_id, params)
        }
        "session/steer" => session_steer(context.service.as_ref(), principal, workspace_id, params),
        "session/withdraw-input" if params.get("queueItemId").is_some() => context
            .service
            .verified_session_control(principal, workspace_id, method, params.clone()),
        "session/withdraw-input" => {
            session_withdraw_input(context.service.as_ref(), principal, workspace_id, params)
        }
        "session/fork" => session_fork(&context.service, principal, workspace_id, params),
        "session/terminate" | "session/edit-and-resend" => context
            .service
            .verified_session_control(principal, workspace_id, method, params.clone()),
        "session/generate-title" => {
            session_generate_title(&context.service, principal, workspace_id, params)
        }
        "session/preview-create" | "session/preview-status" | "session/preview-revoke" => {
            session_preview(&context.service, principal, workspace_id, method, params)
        }
        "ios-simulator/control" => context.service.ios_simulator_control(
            principal,
            workspace_id,
            params.clone(),
            lody_app::DevicePreviewCallerPath::EncryptedRemote,
        ),
        "machine/automation-control" | "session/automation-control" => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "e2ee_feature_unavailable",
        )),
        "android-emulator/control" => context.service.android_emulator_control(
            principal,
            workspace_id,
            params.clone(),
            lody_app::DevicePreviewCallerPath::EncryptedRemote,
        ),
        "project/probe-local-member" => {
            let local_project_id = params
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("missing params.localProjectId"))?
                .to_string();
            match context.service.query(
                principal,
                AppQuery::ProbeLocalProjectMember {
                    workspace_id: workspace_id.clone(),
                    local_project_id: LocalProjectId(local_project_id),
                },
            )? {
                AppResponse::ProjectLocalMemberProbe(probe) => {
                    let mut out = json_value(probe)?;
                    response_object_mut(&mut out, method)?
                        .insert("type".to_string(), json!("project/probe-local-member"));
                    Ok(out)
                }
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected probe-local-member response",
                )),
            }
        }
        "machine/pi-extensions" => {
            if !matches!(
                access,
                CodeCollabAccess::Owner | CodeCollabAccess::Save { .. }
            ) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "machine/pi-extensions requires machine owner authority",
                ));
            }
            let config_id = match params.get("configId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim()),
                Some(_) => return Err(invalid_input("params.configId must be a non-empty string")),
            };
            context
                .service
                .list_machine_pi_extensions(principal, workspace_id, config_id)
        }
        "session/goal" => {
            ext::handle_session_goal(&context.service, principal, workspace_id, params)
        }
        "local-project/git-state" => ext::handle_local_project_git_state(
            &context.service,
            principal,
            workspace_id,
            &context.machine_id,
            params,
        ),
        "local-project/list-branches" => ext::handle_local_project_list_branches(
            &context.service,
            principal,
            workspace_id,
            &context.machine_id,
            params,
        ),
        "local-project/control" => ext::handle_local_project_control(
            context.local_project_control.as_ref(),
            principal,
            workspace_id,
            params,
        ),
        "machine/acp-binary-status" => ext::handle_machine_acp_binary_status(
            &context.service,
            principal,
            &context.machine_id,
            params,
        ),
        "machine/acp-binary-install" => ext::handle_machine_acp_binary_install(
            &context.service,
            principal,
            &context.machine_id,
            params,
        ),
        "machine/list-fork-conflicts" => fork_conflicts::handle_machine_list_fork_conflicts(
            context.trust.as_ref(),
            !matches!(access, CodeCollabAccess::Member),
            workspace_id,
            params,
        ),
        "machine/resolve-fork-claim" => fork_conflicts::handle_machine_resolve_fork_claim(params),
        "machine/agent-config" => ext::handle_machine_agent_config(
            &context.service,
            context.agent_config_exchanges.as_ref(),
            principal,
            context
                .requester_transport_key_hex
                .as_deref()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_agent_config_invalid_context",
                    )
                })?,
            workspace_id,
            &context.machine_id,
            params,
        ),
        "machine/provider-rate-limits-refresh" => {
            let config_id = params
                .get("configId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid_input("missing params.configId"))?;
            let success =
                context
                    .service
                    .refresh_provider_rate_limits(principal, workspace_id, config_id)?;
            Ok(json!({
                "type": "machine/provider-rate-limits-refresh_response",
                "machineId": context.machine_id.0,
                "configId": config_id,
                "success": success,
            }))
        }
        "machine/acp-interaction" => {
            let (Some(envelope_request_id), Some(requester_transport_key_hex)) = (
                context.envelope_request_id.as_deref(),
                context.requester_transport_key_hex.as_deref(),
            ) else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_acp_invalid_context",
                ));
            };
            context.acp_interactions.handle(
                &context.service,
                principal,
                workspace_id,
                &context.machine_id,
                envelope_request_id,
                requester_transport_key_hex,
                params,
            )
        }
        "machine/git-host-control" => {
            if matches!(access, CodeCollabAccess::Member)
                && matches!(
                    params.get("action").and_then(Value::as_str),
                    Some(
                        "list-github-prs"
                            | "github-pr-get-details"
                            | "github-pr-get-changes"
                            | "github-pr-get-file-content"
                    )
                )
            {
                return Ok(json!({
                    "type": "machine/git-host-control",
                    "ok": false,
                    "error": "Verified machine owner required",
                }));
            }
            context
                .service
                .control_machine_git_host(principal, workspace_id, params.clone())
        }
        "machine/memory" => {
            if params
                .get("providerId")
                .and_then(Value::as_str)
                .is_some_and(crate::memory_providers::is_local_only_memory_provider)
            {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "e2ee_feature_unavailable",
                ));
            }
            context
                .service
                .memory_provider_rpc(principal, workspace_id, false, params)
        }
        "plugin/catalog"
        | "plugin/control"
        | "plugin/session-create"
        | "plugin/query"
        | "plugin/mutate"
        | "plugin/attachment-search"
        | "plugin/attachment-resolve" => {
            let is_owner = matches!(
                access,
                CodeCollabAccess::Owner | CodeCollabAccess::Save { .. }
            );
            let mut workflow_ctx = lody_app::EncryptedPluginWorkflowContext::default();
            if is_owner
                && matches!(method, "plugin/catalog" | "plugin/control")
                && let Some(trust) = context.trust.as_deref()
                && let Ok(Some(local_dev_id)) = trust.local_machine_device_id(workspace_id)
                && let Ok(Some(transport_key)) =
                    trust.resolve_device_transport_key_hex(workspace_id, &local_dev_id)
            {
                workflow_ctx.target_device = Some(transport_key);
            }
            if method == "plugin/control" {
                let has_owner_session = params.get("ownerSessionId").is_some_and(|v| !v.is_null());
                if !is_owner || has_owner_session {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Verified machine owner required",
                    ));
                }
                if params.get("action").and_then(Value::as_str) == Some("manage-workflow-grant") {
                    let Some(trust) = context.trust.as_deref() else {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Signed owner grant required",
                        ));
                    };
                    let Some(sig) = context.workflow_grant_signature.as_deref() else {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Signed owner grant required",
                        ));
                    };
                    let verified =
                        crate::e2ee_workflow_grant::open_and_verify_declared_workflow_grant(
                            trust,
                            workspace_id,
                            &context.machine_id.0,
                            sig,
                        )?;
                    if params.get("grant") != Some(&verified.grant) {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Workflow approval forbidden",
                        ));
                    }
                    if verified.grant.get("action").and_then(Value::as_str) == Some("grant")
                        && let Some(project_ids) = verified
                            .grant
                            .get("allowed_project_ids")
                            .and_then(Value::as_array)
                    {
                        let existing: std::collections::BTreeSet<String> = match context
                            .service
                            .query(principal, AppQuery::ListProjects {})?
                        {
                            AppResponse::ProjectsListed { projects } => {
                                projects.into_iter().map(|p| p.project_id.0).collect()
                            }
                            _ => std::collections::BTreeSet::new(),
                        };
                        let all_exist = project_ids
                            .iter()
                            .all(|id| id.as_str().is_some_and(|s| existing.contains(s)));
                        if !all_exist {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Workflow approval forbidden",
                            ));
                        }
                    }
                    workflow_ctx.target_device = Some(verified.target_device);
                    workflow_ctx.grant_signature = Some(sig.to_string());
                }
            } else if params.get("scope").and_then(Value::as_str) == Some("machine") && !is_owner {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Verified machine owner required",
                ));
            }
            context.service.plugin_machine_rpc_encrypted(
                principal,
                workspace_id,
                is_owner,
                plugin_scope_grant,
                Some(&workflow_ctx),
                method,
                params,
            )
        }
        "file/preview"
        | "file/download-chunk"
        | "code-collab/open-current-diff"
        | "code-collab/open-all-changes-diff"
        | "code-collab/open-turn-diff" => {
            if method == "file/preview"
                && params.get("resolveMarkdownLink").and_then(Value::as_bool) == Some(true)
            {
                let path = params
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                return Ok(crate::code_collab_rpc::encrypted_markdown_link_error(path));
            }
            let sid = session_id(
                params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )?;
            let rewritten_params = if method == "file/download-chunk"
                && let Some(raw_attachment) = params.get("attachment").filter(|v| !v.is_null())
            {
                let Some(attachment) =
                    crate::code_collab_rpc::parse_local_attachment(raw_attachment)
                else {
                    return Ok(json!({ "status": "error", "code": "invalid_path" }));
                };
                if attachment.machine_id != context.machine_id.0 {
                    return Ok(json!({ "status": "error", "code": "invalid_path" }));
                }
                let mut cloned = params.clone();
                if let Some(obj) = cloned.as_object_mut() {
                    obj.remove("attachment");
                    obj.insert("path".to_string(), Value::String(attachment.path));
                }
                Some(cloned)
            } else {
                None
            };
            let scoped_caller =
                scoped_code_collab_principal(principal, workspace_id, &context.machine_id, &sid)?;
            context.service.code_collab_extended_rpc(
                &scoped_caller,
                workspace_id,
                None,
                method,
                rewritten_params.as_ref().unwrap_or(params),
            )
        }
        method if method.starts_with("code-collab/") => {
            let port = context
                .code_collab
                .ok_or_else(|| PortError::capability_unavailable("codeCollabRpc"))?;
            dispatch_code_collab(
                port,
                principal,
                access,
                workspace_id,
                &context.machine_id,
                method,
                params,
            )
        }
        other => Err(PortError::capability_unavailable(&format!(
            "e2eeRpc:{other}"
        ))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MachineStatusParams {
    #[serde(default)]
    include_disk: Option<bool>,
    #[serde(default)]
    include_daemon_update: Option<bool>,
}

fn machine_status(
    service: &Arc<dyn ApplicationService>,
    machine_id: &MachineId,
    data_dir: Option<&std::path::Path>,
    params: &Value,
) -> PortResult<Value> {
    let params: MachineStatusParams = parse_params(params, "machine/status")?;
    let sampler = service
        .machine_monitor_sampler()
        .ok_or_else(|| PortError::capability_unavailable("machineMonitor"))?;
    let snapshot =
        sampler.sample_machine_status(data_dir, params.include_disk.unwrap_or(false), "daemon")?;
    let _include_daemon_update = params.include_daemon_update;
    Ok(machine_status_response(machine_id, snapshot))
}

fn machine_status_response(machine_id: &MachineId, snapshot: MachineStatusSnapshot) -> Value {
    json!({
        "type": "machine/status_response",
        "machineId": machine_id.0,
        "success": true,
        "resources": snapshot.resources,
        "disk": snapshot.disk,
        "lifecycle": snapshot.lifecycle,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionLiveStatusParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    include_activity: Option<bool>,
}

fn session_live_status(
    service: &Arc<dyn ApplicationService>,
    machine_id: &MachineId,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let params: SessionLiveStatusParams = parse_params(params, "session/live-status")?;
    let session_id = session_id(&params.session_id)?;
    if params.include_activity == Some(false) {
        return Err(invalid_input(
            "params.includeActivity must be true when present",
        ));
    }
    let session_id_string = session_id.0.clone();
    match service.session_live_status(
        principal,
        workspace_id,
        &session_id,
        params.include_activity.unwrap_or(false),
    ) {
        Ok(live) => {
            let mut response = json!({
                "type": "session/live-status_response",
                "machineId": machine_id.0,
                "sessionId": session_id_string,
                "success": true,
                "state": live_state(&live.state),
                "observedAtMs": live.observed_at_ms,
            });
            let object = response_object_mut(&mut response, "session status")?;
            if let Some(reason) = live.reason {
                object.insert("reason".to_string(), Value::String(reason));
            }
            if let Some(activity) = live.activity {
                let mut activity_json = json!({"queuedInputs": activity.queued_inputs});
                let activity_object = response_object_mut(&mut activity_json, "session activity")?;
                if let Some(value) = activity.turn_started_at {
                    activity_object.insert("turnStartedAt".to_string(), json!(value));
                }
                if let Some(value) = activity.last_output_at {
                    activity_object.insert("lastOutputAt".to_string(), json!(value));
                }
                if let Some(value) = activity.current_action {
                    activity_object.insert("currentAction".to_string(), json!(value));
                }
                object.insert("activity".to_string(), activity_json);
            }
            Ok(response)
        }
        Err(err) => Ok(json!({
            "type": "session/live-status_response",
            "machineId": machine_id.0,
            "sessionId": session_id_string,
            "success": false,
            "state": "unknown",
            "error": err.to_string(),
        })),
    }
}

fn live_state(state: &str) -> &'static str {
    match state {
        "idle" => "idle",
        "initializing" => "initializing",
        "running" => "running",
        "waiting" => "waiting",
        _ => "unknown",
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionCancelParams {
    session_id: String,
    turn_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    cancel_id: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pause_inbox: Option<bool>,
    #[serde(default, deserialize_with = "present_non_null")]
    subagent_task_id: Option<String>,
}

pub(crate) fn session_cancel(
    service: &dyn ApplicationService,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let mut params: SessionCancelParams = parse_params(params, "session/cancel")?;
    let session_id = session_id(&params.session_id)?;
    params.turn_id = require_non_empty(params.turn_id, "turnId")?;
    validate_optional_non_empty(params.subagent_task_id.as_deref(), "subagentTaskId")?;
    if let Some(cancel_id) = &params.cancel_id
        && !is_uuid(cancel_id)
    {
        return Err(invalid_input("params.cancelId must be a UUID"));
    }
    let cancel_id = params.cancel_id;
    let pause_inbox = params.pause_inbox.unwrap_or(cancel_id.is_some());
    let command = AppCommand::CancelSession {
        workspace_id: workspace_id.clone(),
        session_id: session_id.clone(),
        turn_id: Some(TurnId(params.turn_id)),
        subagent_task_id: params.subagent_task_id,
        cancel_id,
        pause_inbox,
    };
    match service.execute(principal, command) {
        Ok(lody_app::AppResponse::SessionCancelled { applied: false, .. })
            if matches!(principal, VerifiedPrincipal::ConnectedMember { .. }) =>
        {
            Ok(json!({
                "type": "session/cancel_response", "sessionId": session_id.0, "success": false, "error":"No active turn matched"
            }))
        }
        Ok(_) => Ok(json!({
            "type": "session/cancel_response",
            "sessionId": session_id.0,
            "success": true,
        })),
        Err(err) => Ok(json!({
            "type": "session/cancel_response",
            "sessionId": session_id.0,
            "success": false,
            "error": err.to_string(),
        })),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionSteerParams {
    session_id: String,
    expected_turn_id: String,
    user_turn_id: String,
    user_id: String,
    timestamp: String,
    input_config: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionDispatchTurnParams {
    session_id: String,
    user_turn_id: String,
    user_id: String,
    timestamp: String,
    input_config: Value,
    #[serde(default)]
    input_origin: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    e2ee_intent: Option<Value>,
}

fn build_pending_user_turn(
    principal: &VerifiedPrincipal,
    user_turn_id: &str,
    input_config_val: &Value,
) -> PortResult<LoroPendingUserTurn> {
    let input_config = input_config_val
        .as_object()
        .ok_or_else(|| invalid_input("params.inputConfig must be an object"))?;
    let user_id = principal
        .effective_user_id()
        .map(|user| user.0.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing"))?;
    let blocks = input_config
        .get("inputBlocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt = input_config
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|prompt| !prompt.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| input_blocks_text(&blocks));
    let mut config_option_values = BTreeMap::new();
    if let Some(values) = input_config
        .get("configOptionValues")
        .and_then(Value::as_object)
    {
        for (key, value) in values {
            if !value.is_null() {
                config_option_values.insert(key.clone(), value.clone());
            }
        }
    }
    Ok(LoroPendingUserTurn {
        turn_id: user_turn_id.to_string(),
        user_id: Some(user_id),
        prompt,
        input_blocks: blocks,
        mcp_server_ids: input_config
            .get("mcpServerIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToOwned::to_owned)
            .collect(),
        agent_config_id: string_field(input_config, "agentConfigId"),
        cli_type: string_field(input_config, "cliType"),
        agent_type: string_field(input_config, "agentType"),
        mode_id: string_field(input_config, "modeId"),
        model_id: string_field(input_config, "modelId"),
        config_option_values,
        status: "pending".to_string(),
    })
}

pub(crate) fn session_dispatch_turn(
    service: &dyn ApplicationService,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let params: SessionDispatchTurnParams = parse_params(params, "session/dispatch-turn")?;
    let session_id = session_id(&params.session_id)?;
    let user_turn_id = require_non_empty(params.user_turn_id, "userTurnId")?;
    require_non_empty(params.user_id, "userId")?;
    require_non_empty(params.timestamp, "timestamp")?;
    if let Some(origin) = params.input_origin.as_deref()
        && !matches!(origin, "human" | "agent")
    {
        return Err(invalid_input(
            "params.inputOrigin must be 'human' or 'agent'",
        ));
    }
    let turn = build_pending_user_turn(principal, &user_turn_id, &params.input_config)?;
    let disposition = service.dispatch_session_turn_with_origin(
        principal,
        workspace_id,
        &session_id,
        turn,
        params.input_origin.as_deref(),
    )?;
    let accepted = matches!(
        disposition.as_str(),
        "accepted" | "duplicate" | "already-terminal"
    );
    Ok(json!({
        "type": "session/dispatch-turn_response",
        "sessionId": session_id.0,
        "userTurnId": user_turn_id,
        "accepted": accepted,
        "disposition": disposition,
    }))
}

pub(crate) fn session_steer(
    service: &dyn ApplicationService,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let params: SessionSteerParams = parse_params(params, "session/steer")?;
    let session_id = session_id(&params.session_id)?;
    let user_turn_id = require_non_empty(params.user_turn_id, "userTurnId")?;
    let expected_turn_id = require_non_empty(params.expected_turn_id, "expectedTurnId")?;
    require_non_empty(params.user_id, "userId")?;
    require_non_empty(params.timestamp, "timestamp")?;
    let turn = build_pending_user_turn(principal, &user_turn_id, &params.input_config)?;
    let outcome = service.steer_session_rpc(
        principal,
        workspace_id,
        &session_id,
        Some(&expected_turn_id),
        turn,
    )?;
    let mut response = json!({
        "type": "session/steer_response",
        "sessionId": session_id.0,
        "userTurnId": user_turn_id,
        "applied": outcome.applied,
        "disposition": outcome.disposition,
    });
    let object = response_object_mut(&mut response, "session steer")?;
    if outcome.recovery_owned {
        object.insert("recoveryOwned".to_string(), Value::Bool(true));
    }
    if let Some(error) = outcome.error {
        object.insert("error".to_string(), Value::String(error));
    }
    Ok(response)
}

fn input_blocks_text(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn string_field(object: &Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn session_withdraw_input(
    service: &dyn ApplicationService,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct SessionWithdrawInputParams {
        session_id: String,
        user_turn_id: String,
        requester_session_id: String,
        user_id: String,
    }

    let params: SessionWithdrawInputParams = parse_params(params, "session/withdraw-input")?;
    let session_id = session_id(&params.session_id)?;
    let user_turn_id = require_non_empty(params.user_turn_id, "userTurnId")?;
    let requester_session_id = session_id_field(params.requester_session_id, "requesterSessionId")?;
    let expected_uid = require_non_empty(params.user_id, "userId")?;
    let caller_uid = ext::verified_account_id(principal)?;
    if expected_uid != caller_uid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "session/withdraw-input userId does not match verified principal",
        ));
    }
    let command = lody_app::AppCommand::McpSessionManage {
        req: lody_app::McpSessionManageRequest {
            workspace_id: workspace_id.clone(),
            invoking_session_id: requester_session_id,
            action: lody_app::McpSessionManageAction::WithdrawInput {
                session_id: session_id.0.clone(),
                user_turn_id: user_turn_id.clone(),
            },
        },
    };
    match service.execute(principal, command)? {
        lody_app::AppResponse::McpOrchestration(lody_app::McpOrchestrationOutcome::Json {
            payload,
        }) => Ok(payload),
        lody_app::AppResponse::McpOrchestration(lody_app::McpOrchestrationOutcome::Error {
            error,
        }) => Ok(json!({
            "type": "session/withdraw-input_response",
            "sessionId": session_id.0,
            "userTurnId": user_turn_id,
            "outcome": "error",
            "error": error.message,
        })),
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("unexpected withdraw-input response: {other:?}"),
        )),
    }
}

fn session_id_field(raw: String, key: &str) -> PortResult<SessionId> {
    let trimmed = require_non_empty(raw, key)?;
    Ok(SessionId(trimmed))
}

fn session_fork(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let mut spec = SessionForkSpec::parse(params)
        .map_err(|message| invalid_input(format!("invalid session/fork params: {message}")))?;
    spec.requested_by_user_id = principal
        .effective_user_id()
        .map(|user| user.0.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing"))?;
    let Some(port) = service.session_fork() else {
        return json_value(SessionForkResponse::failure(
            &spec.source_session_id,
            &spec.target_session_id,
            SessionForkErrorCode::ForkUnavailable,
            "Session fork is unavailable on this machine.",
        ));
    };
    let response = port
        .fork_session(principal, workspace_id, &spec)
        .unwrap_or_else(|err| {
            SessionForkResponse::failure(
                &spec.source_session_id,
                &spec.target_session_id,
                SessionForkErrorCode::InternalError,
                err.message,
            )
        });
    json_value(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionGenerateTitleParams {
    session_id: String,
    requested_by_user_id: String,
}

fn session_generate_title(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let params: SessionGenerateTitleParams = parse_params(params, "session/generate-title")?;
    let session_id = session_id(&params.session_id)?;
    require_non_empty(params.requested_by_user_id, "requestedByUserId")?;
    let user_id = principal
        .effective_user_id()
        .map(|user| user.0.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing"))?;
    let request = SessionGenerateTitleRequest {
        workspace_id: workspace_id.clone(),
        session_id: session_id.clone(),
        requested_by_user_id: user_id,
    };
    let Some(port) = service.session_title_goal() else {
        return Ok(SessionGenerateTitleOutcome::err(
            session_id.0,
            SessionGenerateTitleErrorCode::Unsupported,
            "Session title generation is unavailable.",
        )
        .to_wire_json());
    };
    json_value(port.generate_session_title(request)?.to_wire_json())
}

fn session_preview(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    let obj = params
        .as_object()
        .ok_or_else(|| invalid_input(format!("invalid {method} params: expected object")))?;
    let sid_raw = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    session_id(sid_raw)?;
    let requested_by = obj
        .get("requestedByUserId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid_input("params.requestedByUserId must not be empty"))?;
    let expected_account = match principal {
        VerifiedPrincipal::EncryptedMember { account_id, .. } => account_id.0.as_str(),
        _ => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_feature_requester",
            ));
        }
    };
    if requested_by != expected_account {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_requester",
        ));
    }
    if !service.has_web_preview() {
        return Err(PortError::capability_unavailable("webPreview"));
    }
    service.web_preview(principal, workspace_id, method, params.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileIndexParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionDirectoryParams {
    v: u32,
    session_id: String,
    path: String,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListDirParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
    #[serde(default, deserialize_with = "present_non_null")]
    limit: Option<usize>,
    #[serde(default, deserialize_with = "present_non_null")]
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchFilesParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    query: String,
    #[serde(default, deserialize_with = "present_non_null")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenTextParams {
    session_id: String,
    #[serde(default, deserialize_with = "present_non_null")]
    root_id: Option<String>,
    path: String,
}

fn dispatch_code_collab(
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: &VerifiedPrincipal,
    access: CodeCollabAccess,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    let ctx = CodeCollabCallContext {
        caller,
        workspace_id,
        owner_session_id_hint: None,
    };
    let caller_is_owner = matches!(access, CodeCollabAccess::Owner);
    match method {
        "code-collab/v3-save" => {
            let CodeCollabAccess::Save {
                genesis,
                generation,
            } = access
            else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_machine_not_owned",
                ));
            };
            let Ok(req) = lody_ports::CodeCollabV3SaveRequest::deserialize(params) else {
                return json_value(lody_ports::CodeCollabV3SaveResponse::error(
                    CodeCollabV3ErrorCode::InvalidRequest,
                ));
            };
            json_value(rpc.v3_e2ee_save(ctx, &req, &genesis, &generation)?)
        }
        "code-collab/v3-query" => {
            let Ok(request) = CodeCollabV3QueryRequest::deserialize(params) else {
                return json_value(CodeCollabV3QueryResponse::error(
                    CodeCollabV3ErrorCode::InvalidRequest,
                ));
            };
            if !lody_ports::validate_v3_query_request_with_file(&request) {
                return json_value(CodeCollabV3QueryResponse::error(
                    CodeCollabV3ErrorCode::InvalidRequest,
                ));
            }
            let response =
                rpc.v3_query(ctx, &request, CodeCollabV3MessageBudget::E2EE_FEATURE_RPC)?;
            json_value(response)
        }
        "code-collab/v3-read" => {
            let Ok(request) = lody_ports::CodeCollabV3ReadRequest::deserialize(params) else {
                return json_value(lody_ports::CodeCollabV3ReadResponse::error(
                    CodeCollabV3ErrorCode::InvalidRequest,
                ));
            };
            if !lody_ports::validate_v3_read_request(&request) {
                return json_value(lody_ports::CodeCollabV3ReadResponse::error(
                    CodeCollabV3ErrorCode::InvalidRequest,
                ));
            }
            let response =
                rpc.v3_read(ctx, &request, CodeCollabV3MessageBudget::E2EE_FEATURE_RPC)?;
            json_value(response)
        }
        "code-collab/v3-diff" => {
            let request = match lody_app::parse_v3_diff_request(params) {
                Ok(req) => req,
                Err(err_resp) => return json_value(*err_resp),
            };
            let needs_exclusive_root =
                matches!(request.source, CodeCollabV3DiffSource::Current { .. })
                    && !caller_is_owner;
            if needs_exclusive_root
                && !rpc.v3_root_is_session_exclusive(ctx, &request.session_id, &request.root_id)?
            {
                return json_value(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::PermissionDenied,
                ));
            }
            let response = rpc.v3_e2ee_diff(
                ctx,
                caller_is_owner,
                &request,
                CodeCollabV3MessageBudget::E2EE_FEATURE_RPC,
            )?;
            // Re-verify current root exclusivity after execution (including cached cursor replays
            // and mid-flight root rebinding) before delivering the diff response.
            if needs_exclusive_root
                && !rpc.v3_root_is_session_exclusive(ctx, &request.session_id, &request.root_id)?
            {
                return json_value(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::PermissionDenied,
                ));
            }
            json_value(response)
        }
        "code-collab/v3-diff-read" => {
            let request = match lody_ports::parse_v3_diff_read_request(params) {
                Ok(req) => req,
                Err(err_resp) => return json_value(*err_resp),
            };
            // Handle/comparison principal binding and current-root exclusivity for non-owner
            // SessionRead callers are enforced by `CodeCollabRpcPort::v3_e2ee_diff_read` using `ctx`;
            // gateway post-execution re-verifies ledger device and MachineSharingV4 revocation.
            let response = rpc.v3_e2ee_diff_read(
                ctx,
                caller_is_owner,
                &request,
                CodeCollabV3MessageBudget::E2EE_FEATURE_RPC,
            )?;
            json_value(response)
        }
        "code-collab/get-file-index" => {
            let params: FileIndexParams = parse_params(params, method)?;
            validate_root_id(params.root_id.as_deref())?;
            let session_id = session_id(&params.session_id)?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.get_file_index(
                &scoped_caller,
                workspace_id,
                &session_id,
                None,
                params.root_id.as_deref(),
            )?;
            rpc_result(result)
        }
        "code-collab/list-dir" => {
            let params: ListDirParams = parse_params(params, method)?;
            let session_id = session_id(&params.session_id)?;
            validate_root_id(params.root_id.as_deref())?;
            validate_max_chars(&params.path, "path", MAX_LIST_DIR_PATH_LEN)?;
            validate_limit(params.limit, MAX_LIST_DIR_LIMIT)?;
            if let Some(cursor) = &params.cursor {
                let len = cursor.chars().count();
                if len == 0 || len > MAX_CURSOR_LEN {
                    return Err(invalid_input(format!(
                        "params.cursor length must be between 1 and {MAX_CURSOR_LEN}"
                    )));
                }
            }
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.list_dir(
                &scoped_caller,
                workspace_id,
                &session_id,
                None,
                params.root_id.as_deref(),
                &params.path,
                params.limit,
                params.cursor.as_deref(),
            )?;
            rpc_result(result)
        }
        "code-collab/search-files" => {
            let params: SearchFilesParams = parse_params(params, method)?;
            let session_id = session_id(&params.session_id)?;
            validate_root_id(params.root_id.as_deref())?;
            validate_max_chars(&params.query, "query", MAX_SEARCH_QUERY_LEN)?;
            validate_limit(params.limit, MAX_SEARCH_LIMIT)?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.search_files(
                &scoped_caller,
                workspace_id,
                &session_id,
                None,
                params.root_id.as_deref(),
                &params.query,
                params.limit,
            )?;
            rpc_result(result)
        }
        "code-collab/open-text" => {
            let params: OpenTextParams = parse_params(params, method)?;
            let session_id = session_id(&params.session_id)?;
            validate_root_id(params.root_id.as_deref())?;
            require_non_empty(params.path.clone(), "path")?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.open_text(
                &scoped_caller,
                workspace_id,
                &session_id,
                None,
                params.root_id.as_deref(),
                &params.path,
            )?;
            rpc_result(result)
        }
        "code-collab/refresh-text" => {
            let request: CodeCollabRefreshTextRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            require_non_empty(request.path.clone(), "path")?;
            validate_file_digest(&request.digest, "digest")?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.refresh_text(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        "code-collab/save-text" => {
            let mut request: CodeCollabSaveTextRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            require_non_empty(request.path.clone(), "path")?;
            require_non_empty(
                request.requested_by_user_id.trim().to_string(),
                "requestedByUserId",
            )?;
            validate_file_digest(&request.base_digest, "baseDigest")?;
            request.requested_by_user_id = verified_user_id(caller)?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.save_text(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        "code-collab/init-directory" => {
            let request: CodeCollabInitDirectoryRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            require_non_empty(request.path.clone(), "path")?;
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.init_directory(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        "code-collab/check-paths" => {
            let request: CodeCollabCheckPathsRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            if request.paths.is_empty()
                || request.paths.len() > lody_app::CODE_COLLAB_MAX_CHECK_PATHS
            {
                return Err(invalid_input(format!(
                    "params.paths must contain between 1 and {} entries",
                    lody_app::CODE_COLLAB_MAX_CHECK_PATHS
                )));
            }
            for path in &request.paths {
                require_non_empty(path.clone(), "paths[]")?;
                validate_max_chars(path, "paths[]", MAX_CHECK_PATH_LEN)?;
            }
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.check_paths(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        "code-collab/open-diff-manifest" => {
            let request: CodeCollabOpenDiffManifestRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            validate_optional_non_empty(request.path.as_deref(), "path")?;
            validate_optional_non_empty(request.turn_id.as_deref(), "turnId")?;
            validate_optional_non_empty(request.focus_path.as_deref(), "focusPath")?;
            validate_optional_non_empty(request.cursor.as_deref(), "cursor")?;
            if let Some(cursor) = &request.cursor {
                validate_max_chars(cursor, "cursor", MAX_MANIFEST_CURSOR_LEN)?;
            }
            if request.limit == Some(0) {
                return Err(invalid_input("params.limit must be positive"));
            }
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.open_diff_manifest(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        "code-collab/read-blob" => {
            let request: CodeCollabReadBlobRequest = parse_params(params, method)?;
            let session_id =
                validate_code_collab_session(&request.session_id, request.root_id.as_deref())?;
            validate_blob_key(&request.key)?;
            if request.length == 0 {
                return Err(invalid_input("params.length must be positive"));
            }
            let scoped_caller =
                scoped_code_collab_principal(caller, workspace_id, machine_id, &session_id)?;
            let result = rpc.read_blob(
                CodeCollabCallContext {
                    caller: &scoped_caller,
                    workspace_id,
                    owner_session_id_hint: None,
                },
                &request,
            )?;
            rpc_result(result)
        }
        other => Err(PortError::capability_unavailable(&format!(
            "e2eeRpc:{other}"
        ))),
    }
}

fn rpc_result<T: Serialize>(result: Result<T, lody_app::CodeCollabRpcError>) -> PortResult<Value> {
    let result = match result {
        Ok(value) => serde_json::to_value(value),
        Err(error) => serde_json::to_value(error),
    }
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("serialize Code Collab result: {err}"),
        )
    })?;
    Ok(json!({ "ok": true, "result": result }))
}

fn validate_code_collab_session(session: &str, root_id: Option<&str>) -> PortResult<SessionId> {
    let session_id = session_id(session)?;
    validate_root_id(root_id)?;
    Ok(session_id)
}

fn scoped_code_collab_principal(
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    session_id: &SessionId,
) -> PortResult<VerifiedPrincipal> {
    let user_id = match principal {
        VerifiedPrincipal::EncryptedMember {
            execution_user_id, ..
        } => execution_user_id.clone(),
        VerifiedPrincipal::ConnectedMember { user_id, .. } => user_id.clone(),
        VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::AgentSession { .. } => {
            return Ok(principal.clone());
        }
    };
    // The local Code Collab port rejects remote principals. The E2EE gateway has already
    // authorized this exact workspace and method, so narrow it to the requested session while
    // carrying forward only the ledger-verified execution user.
    Ok(VerifiedPrincipal::AgentSession {
        workspace_id: workspace_id.clone(),
        session_id: session_id.clone(),
        machine_id: machine_id.clone(),
        account_id: Some(user_id),
    })
}

fn validate_root_id(root_id: Option<&str>) -> PortResult<()> {
    match root_id {
        None | Some("main") => Ok(()),
        Some(raw) if raw.strip_prefix("member:").is_some_and(valid_member_id) => Ok(()),
        Some(_) => Err(invalid_input("params.rootId is invalid")),
    }
}

fn valid_member_id(id: &str) -> bool {
    if id.is_empty() || matches!(id, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn session_id(raw: &str) -> PortResult<SessionId> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input("params.sessionId must not be empty"));
    }
    Ok(SessionId(trimmed.to_string()))
}

fn validate_limit(limit: Option<usize>, max: usize) -> PortResult<()> {
    if limit.is_some_and(|value| value == 0 || value > max) {
        return Err(invalid_input(format!(
            "params.limit must be between 1 and {max}"
        )));
    }
    Ok(())
}

fn validate_max_chars(value: &str, key: &str, max: usize) -> PortResult<()> {
    if value.chars().count() > max {
        return Err(invalid_input(format!(
            "params.{key} exceeds {max} characters"
        )));
    }
    Ok(())
}

fn is_lower_hex(raw: &str, lengths: &[usize]) -> bool {
    lengths.contains(&raw.len())
        && raw
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_file_digest(digest: &str, key: &str) -> PortResult<()> {
    if digest
        .strip_prefix("sha256:")
        .is_some_and(|hash| is_lower_hex(hash, &[64]))
    {
        Ok(())
    } else {
        Err(invalid_input(format!(
            "params.{key} must be a sha256 digest"
        )))
    }
}

fn validate_blob_key(key: &str) -> PortResult<()> {
    let valid = match key.strip_prefix("git:") {
        Some(oid) => is_lower_hex(oid, &[40, 64]),
        None => key
            .strip_prefix("sha256:")
            .is_some_and(|hash| is_lower_hex(hash, &[64])),
    };
    if valid {
        Ok(())
    } else {
        Err(invalid_input("params.key is not a diff blob key"))
    }
}

fn require_non_empty(value: String, key: &str) -> PortResult<String> {
    if value.is_empty() {
        Err(invalid_input(format!("params.{key} must not be empty")))
    } else {
        Ok(value)
    }
}

fn validate_optional_non_empty(value: Option<&str>, key: &str) -> PortResult<()> {
    if value.is_some_and(str::is_empty) {
        Err(invalid_input(format!("params.{key} must not be empty")))
    } else {
        Ok(())
    }
}

fn verified_user_id(principal: &VerifiedPrincipal) -> PortResult<String> {
    principal
        .effective_user_id()
        .map(|user| user.0.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing"))
}

fn parse_params<T: DeserializeOwned>(params: &Value, method: &str) -> PortResult<T> {
    serde_json::from_value(params.clone())
        .map_err(|err| invalid_input(format!("invalid {method} params: {err}")))
}

fn response_object_mut<'a>(
    value: &'a mut Value,
    method: &str,
) -> PortResult<&'a mut Map<String, Value>> {
    value.as_object_mut().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            format!("{method} response must be an object"),
        )
    })
}

fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn is_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn invalid_input(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn json_value(value: impl Serialize) -> PortResult<Value> {
    serde_json::to_value(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{ProfileId, UserId};

    struct PiOnlyService;
    impl ApplicationService for PiOnlyService {
        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn list_machine_pi_extensions(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            config_id: Option<&str>,
        ) -> PortResult<Value> {
            Ok(json!({ "success": true, "configId": config_id }))
        }
    }

    #[test]
    fn machine_pi_extensions_requires_owner_access() {
        let ctx = || DispatchContext {
            service: Arc::new(PiOnlyService),
            code_collab: None,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            envelope_request_id: None,
            requester_transport_key_hex: None,
            workflow_grant_signature: None,
            trust: None,
            machine_id: MachineId("m_1".to_string()),
            data_dir: None,
        };
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: UserId("u_1".to_string()),
            execution_user_id: UserId("u_1".to_string()),
            device_pubkey_hex: "ab".repeat(32),
        };
        let ws = WorkspaceId("ws_1".to_string());
        let member_err = dispatch(
            ctx(),
            &principal,
            CodeCollabAccess::Member,
            None,
            &ws,
            "machine/pi-extensions",
            &json!({ "configId": "pi-1" }),
        )
        .expect_err("member must be forbidden");
        assert_eq!(member_err.kind, PortErrorKind::Forbidden);

        let owner_ok = dispatch(
            ctx(),
            &principal,
            CodeCollabAccess::Owner,
            None,
            &ws,
            "machine/pi-extensions",
            &json!({ "configId": "pi-1" }),
        )
        .expect("owner must succeed");
        assert_eq!(owner_ok, json!({ "success": true, "configId": "pi-1" }));
    }

    struct MemoryOnlyService;
    impl ApplicationService for MemoryOnlyService {
        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn memory_provider_rpc(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            relayed: bool,
            params: &Value,
        ) -> PortResult<Value> {
            Ok(json!({
                "type": "machine/memory",
                "status": "ready",
                "memories": [],
                "relayed": relayed,
                "providerId": params["providerId"],
            }))
        }
    }

    #[test]
    fn machine_memory_refuses_local_only_providers_and_allows_nowledge_mem() {
        let ctx = || DispatchContext {
            service: Arc::new(MemoryOnlyService),
            code_collab: None,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            envelope_request_id: None,
            requester_transport_key_hex: None,
            workflow_grant_signature: None,
            trust: None,
            machine_id: MachineId("m_1".to_string()),
            data_dir: None,
        };
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: UserId("u_1".to_string()),
            execution_user_id: UserId("u_1".to_string()),
            device_pubkey_hex: "ab".repeat(32),
        };
        let ws = WorkspaceId("ws_1".to_string());

        for (provider_id, action) in [
            ("everme", "list"),
            ("everme", "signIn"),
            ("everme", "install"),
            ("powercontext", "list"),
            ("powercontext", "connect"),
        ] {
            let err = dispatch(
                ctx(),
                &principal,
                CodeCollabAccess::Owner,
                None,
                &ws,
                "machine/memory",
                &json!({ "action": action, "providerId": provider_id }),
            )
            .expect_err("local-only account memory provider must be refused on encrypted ingress");
            assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
            assert_eq!(err.message(), "e2ee_feature_unavailable");
        }

        let allowed = dispatch(
            ctx(),
            &principal,
            CodeCollabAccess::Owner,
            None,
            &ws,
            "machine/memory",
            &json!({ "action": "list", "providerId": "nowledge-mem" }),
        )
        .expect("nowledge-mem must be allowed on encrypted ingress");
        assert_eq!(allowed["status"], "ready");
        assert_eq!(allowed["providerId"], "nowledge-mem");
    }

    #[test]
    fn encrypted_automation_control_is_refused_with_e2ee_feature_unavailable() {
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: UserId("u_1".to_string()),
            execution_user_id: UserId("u_1".to_string()),
            device_pubkey_hex: "ab".repeat(32),
        };
        let ws = WorkspaceId("ws_1".to_string());
        let ctx = DispatchContext {
            service: Arc::new(MemoryOnlyService),
            code_collab: None,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            trust: None,
            machine_id: MachineId("m_1".to_string()),
            data_dir: None,
            envelope_request_id: None,
            requester_transport_key_hex: None,
            workflow_grant_signature: None,
        };
        for method in ["machine/automation-control", "session/automation-control"] {
            let err = dispatch(
                DispatchContext {
                    service: Arc::clone(&ctx.service),
                    code_collab: None,
                    local_project_control: None,
                    agent_config_exchanges: Arc::clone(&ctx.agent_config_exchanges),
                    acp_interactions: Arc::clone(&ctx.acp_interactions),
                    trust: None,
                    machine_id: ctx.machine_id.clone(),
                    data_dir: None,
                    envelope_request_id: None,
                    requester_transport_key_hex: None,
                    workflow_grant_signature: None,
                },
                &principal,
                CodeCollabAccess::Owner,
                None,
                &ws,
                method,
                &json!({}),
            )
            .expect_err("encrypted automation control must be refused");
            assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
            assert_eq!(err.message(), "e2ee_feature_unavailable");
        }
    }

    #[test]
    fn encrypted_plugin_control_requires_owner_and_refuses_workflow_grant() {
        let ctx = || DispatchContext {
            service: Arc::new(PiOnlyService),
            code_collab: None,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            envelope_request_id: None,
            requester_transport_key_hex: None,
            workflow_grant_signature: None,
            trust: None,
            machine_id: MachineId("m_1".to_string()),
            data_dir: None,
        };
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: UserId("u_1".to_string()),
            execution_user_id: UserId("u_1".to_string()),
            device_pubkey_hex: "ab".repeat(32),
        };
        let ws = WorkspaceId("ws_enc".to_string());

        // Non-owner member must be refused with Forbidden for plugin/control.
        let member_err = dispatch(
            ctx(),
            &principal,
            CodeCollabAccess::Member,
            None,
            &ws,
            "plugin/control",
            &json!({ "action": "enable", "pluginId": "instabox" }),
        )
        .expect_err("non-owner member must be forbidden");
        assert_eq!(member_err.kind, PortErrorKind::Forbidden);

        // Even owner must be refused for manage-workflow-grant (not shipped).
        let grant_err = dispatch(
            ctx(),
            &principal,
            CodeCollabAccess::Owner,
            None,
            &ws,
            "plugin/control",
            &json!({ "action": "manage-workflow-grant", "grant": {} }),
        )
        .expect_err("manage-workflow-grant must stay forbidden");
        assert_eq!(grant_err.kind, PortErrorKind::Forbidden);
    }

    #[test]
    fn encrypted_plugin_session_create_enforces_owner_for_machine_scope_and_forwards_project_grant()
    {
        struct RecordingPluginService;
        impl lody_app::ApplicationService for RecordingPluginService {
            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                unreachable!()
            }
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                _command: AppCommand,
            ) -> PortResult<AppResponse> {
                unreachable!()
            }
            fn plugin_machine_rpc_encrypted(
                &self,
                _caller: &VerifiedPrincipal,
                workspace_id: &WorkspaceId,
                machine_owner: bool,
                scope_grant: Option<Value>,
                _workflow_ctx: Option<&lody_app::EncryptedPluginWorkflowContext>,
                method: &str,
                _params: &Value,
            ) -> PortResult<Value> {
                Ok(json!({
                    "type": method,
                    "workspaceId": workspace_id.0,
                    "machineOwner": machine_owner,
                    "scopeGrant": scope_grant,
                }))
            }
        }

        let make_ctx = || DispatchContext {
            service: Arc::new(RecordingPluginService),
            code_collab: None,
            local_project_control: None,
            agent_config_exchanges: Arc::new(ext::AgentConfigExchangeStore::default()),
            acp_interactions: Arc::new(
                crate::e2ee_acp_interaction::E2eeAcpInteractionStore::default(),
            ),
            envelope_request_id: None,
            requester_transport_key_hex: None,
            workflow_grant_signature: None,
            trust: None,
            machine_id: MachineId("m_1".to_string()),
            data_dir: None,
        };
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: UserId("u_1".to_string()),
            execution_user_id: UserId("u_1".to_string()),
            device_pubkey_hex: "ab".repeat(32),
        };
        let ws = WorkspaceId("ws_enc".to_string());

        // Non-owner machine-scoped plugin/session-create must be rejected.
        let machine_denied = dispatch(
            make_ctx(),
            &principal,
            CodeCollabAccess::Member,
            None,
            &ws,
            "plugin/session-create",
            &json!({
                "pluginId": "feedback-triage",
                "scope": "machine",
                "target": { "workspaceId": "ws_enc", "machineId": "m_1" },
                "input": { "requestId": "req-1", "prompt": "hi" }
            }),
        )
        .expect_err("non-owner machine scope must be forbidden");
        assert_eq!(machine_denied.kind, PortErrorKind::Forbidden);

        // Authorized shared member with project scopeGrant routes into plugin_machine_rpc_encrypted.
        let member_project = dispatch(
            make_ctx(),
            &principal,
            CodeCollabAccess::Member,
            Some(json!({ "projectId": "proj-1" })),
            &ws,
            "plugin/session-create",
            &json!({
                "pluginId": "feedback-triage",
                "scope": "project",
                "target": { "workspaceId": "ws_enc", "machineId": "m_1", "projectId": "proj-1" },
                "input": { "requestId": "req-2", "prompt": "hi" }
            }),
        )
        .expect("project-scoped member plugin/session-create routes cleanly");
        assert_eq!(member_project["type"], "plugin/session-create");
        assert_eq!(member_project["machineOwner"], false);
        assert_eq!(
            member_project["scopeGrant"],
            json!({ "projectId": "proj-1" })
        );
    }
}
