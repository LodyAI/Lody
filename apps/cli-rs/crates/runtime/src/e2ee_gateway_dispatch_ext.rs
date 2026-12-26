use lody_app::{
    AppQuery, AppResponse, ApplicationService, BranchListQuery, LocalProjectId, PortError,
    PortErrorKind, PortResult, SessionGoalDisposition, SessionGoalOutcome, SessionGoalRequest,
    SessionId, VerifiedPrincipal, WorkspaceId,
};
use lody_core::e2ee::rpc_secret::{
    RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2, agent_config_exchange_context,
    encrypt_rpc_secret_v2,
};
use lody_ports::MachineId;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

const MAX_OPEN_AGENT_CONFIG_EXCHANGES: usize = 32;
const AGENT_CONFIG_EXCHANGE_LIFETIME_MS: u64 = 60_000;
const GIT_STATE_ALL_BRANCHES_LIMIT: usize = 10_000;

/// Host-supplied encrypted `local-project/control` executor wired by the L3 assembly root.
pub trait E2eeLocalProjectControlPort: Send + Sync {
    fn execute_encrypted_project_control(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        params: &Value,
    ) -> PortResult<Value>;
}

struct OpenAgentConfigExchange {
    signer_device_id: String,
    requester_transport_key_hex: String,
    recipient: RpcSecretRecipientV2,
    expires_at_ms: u64,
}

#[derive(Default)]
pub(super) struct AgentConfigExchangeStore {
    open: Mutex<HashMap<String, OpenAgentConfigExchange>>,
}

impl AgentConfigExchangeStore {
    fn expire(&self, now_ms: u64) {
        let mut guard = self.open.lock();
        guard.retain(|_, ex| {
            if ex.expires_at_ms <= now_ms {
                ex.recipient.dispose();
                false
            } else {
                true
            }
        });
    }
}

fn invalid_input(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn require_trimmed(raw: &str, key: &str) -> PortResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_input(format!("params.{key} must not be empty")));
    }
    Ok(trimmed.to_string())
}

pub(super) fn verified_account_id(principal: &VerifiedPrincipal) -> PortResult<String> {
    match principal {
        VerifiedPrincipal::EncryptedMember { account_id, .. } => Ok(account_id.0.clone()),
        other => other
            .effective_user_id()
            .map(|u| u.0.clone())
            .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing")),
    }
}

fn verified_execution_user_id(principal: &VerifiedPrincipal) -> PortResult<String> {
    principal
        .effective_user_id()
        .map(|u| u.0.clone())
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "verified user is missing"))
}

fn verified_requester_device(principal: &VerifiedPrincipal) -> PortResult<&str> {
    match principal {
        VerifiedPrincipal::EncryptedMember {
            device_pubkey_hex, ..
        } if !device_pubkey_hex.trim().is_empty() => Ok(device_pubkey_hex.as_str()),
        _ => Err(PortError::new(
            PortErrorKind::Unauthorized,
            "verified requester device is missing",
        )),
    }
}

fn parse_params<T: serde::de::DeserializeOwned>(params: &Value, method: &str) -> PortResult<T> {
    serde_json::from_value(params.clone())
        .map_err(|err| invalid_input(format!("invalid {method} params: {err}")))
}

pub(super) fn handle_local_project_git_state(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct GitStateParams {
        local_project_id: String,
        requested_by_user_id: String,
    }

    let p: GitStateParams = parse_params(params, "local-project/git-state")?;
    let local_project_id = require_trimmed(&p.local_project_id, "localProjectId")?;
    let requested_by = require_trimmed(&p.requested_by_user_id, "requestedByUserId")?;
    let account_id = verified_account_id(principal)?;
    if requested_by != account_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_requester",
        ));
    }

    let summary_res = service.query(
        principal,
        AppQuery::InspectProjectGitSummary {
            workspace_id: workspace_id.clone(),
            local_project_id: Some(LocalProjectId(local_project_id.clone())),
            root_path: None,
        },
    );
    let observed_at_ms = service.clock().now_epoch_ms().as_u64();
    match summary_res {
        Ok(AppResponse::ProjectGitSummary(summary)) => {
            let state = if summary.git {
                let branches = collect_all_project_branches(
                    service.as_ref(),
                    principal,
                    workspace_id,
                    &local_project_id,
                    summary.current_branch.as_deref(),
                    summary.default_branch.as_deref(),
                );
                let mut state = json!({
                    "git": true,
                    "branches": branches,
                    "currentBranch": summary.current_branch,
                    "defaultBranch": summary.default_branch,
                    "githubRepoFullName": summary.github_repo_full_name,
                });
                if let Some(map) = state.as_object_mut() {
                    if let Some(remote) = summary.remote_repo {
                        map.insert("remoteRepo".to_owned(), json!(remote));
                    }
                    if let Some(host) = summary.unmatched_remote_host {
                        map.insert("unmatchedRemoteHost".to_owned(), json!(host));
                    }
                }
                state
            } else {
                json!({ "git": false })
            };
            Ok(json!({
                "type": "local-project/git-state_response",
                "machineId": machine_id.0,
                "workspaceId": workspace_id.0,
                "localProjectId": local_project_id,
                "success": true,
                "state": state,
                "observedAtMs": observed_at_ms,
            }))
        }
        Ok(_) => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected project git summary response",
        )),
        Err(err) if err.kind == PortErrorKind::NotFound => Ok(json!({
            "type": "local-project/git-state_response",
            "machineId": machine_id.0,
            "workspaceId": workspace_id.0,
            "localProjectId": local_project_id,
            "success": false,
            "error": "local_project_not_found",
            "message": err.message,
        })),
        Err(err) => Ok(json!({
            "type": "local-project/git-state_response",
            "machineId": machine_id.0,
            "workspaceId": workspace_id.0,
            "localProjectId": local_project_id,
            "success": false,
            "error": "git_state_failed",
            "message": err.message,
        })),
    }
}

fn collect_all_project_branches(
    service: &dyn ApplicationService,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    local_project_id: &str,
    current_branch: Option<&str>,
    default_branch: Option<&str>,
) -> Vec<String> {
    let mut branches = match service.query(
        principal,
        AppQuery::ListProjectBranches {
            workspace_id: workspace_id.clone(),
            local_project_id: Some(LocalProjectId(local_project_id.to_string())),
            root_path: None,
            branch_query: BranchListQuery {
                query: None,
                limit: GIT_STATE_ALL_BRANCHES_LIMIT,
                cursor: None,
            },
        },
    ) {
        Ok(AppResponse::ProjectBranchesListed(page)) if page.git => page.branches,
        _ => Vec::new(),
    };
    if let Some(cur) = current_branch
        && !branches.iter().any(|b| b == cur)
    {
        branches.push(cur.to_string());
    }
    if let Some(def) = default_branch
        && !branches.iter().any(|b| b == def)
    {
        branches.push(def.to_string());
    }
    branches
}

pub(super) fn handle_local_project_list_branches(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ListBranchesParams {
        local_project_id: String,
        requested_by_user_id: String,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        limit: Option<u64>,
        #[serde(default)]
        cursor: Option<String>,
    }

    let p: ListBranchesParams = parse_params(params, "local-project/list-branches")?;
    let local_project_id = require_trimmed(&p.local_project_id, "localProjectId")?;
    let requested_by = require_trimmed(&p.requested_by_user_id, "requestedByUserId")?;
    let account_id = verified_account_id(principal)?;
    if requested_by != account_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_requester",
        ));
    }
    if let Some(ref q) = p.query
        && q.len() > 256
    {
        return Err(invalid_input("params.query exceeds maximum length"));
    }
    let limit = match p.limit {
        None => 50usize,
        Some(v) if (1..=200).contains(&v) => v as usize,
        Some(_) => return Err(invalid_input("params.limit must be between 1 and 200")),
    };
    let cursor = match p.cursor {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.len() > 512 {
                return Err(invalid_input(
                    "params.cursor must be a non-empty string up to 512 chars",
                ));
            }
            Some(trimmed.to_string())
        }
    };

    let res = service.query(
        principal,
        AppQuery::ListProjectBranches {
            workspace_id: workspace_id.clone(),
            local_project_id: Some(LocalProjectId(local_project_id.clone())),
            root_path: None,
            branch_query: BranchListQuery {
                query: p.query,
                limit,
                cursor,
            },
        },
    );
    let observed_at_ms = service.clock().now_epoch_ms().as_u64();
    match res {
        Ok(AppResponse::ProjectBranchesListed(page)) => {
            let result = if page.git {
                let mut obj = json!({
                    "git": true,
                    "currentBranch": page.current_branch,
                    "defaultBranch": page.default_branch,
                    "pinnedBranches": page.pinned_branches,
                    "branches": page.branches,
                    "truncated": page.truncated,
                    "totalCount": page.total_count,
                });
                if let Some(next_cursor) = page.next_cursor
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert("nextCursor".to_string(), Value::String(next_cursor));
                }
                obj
            } else {
                json!({ "git": false })
            };
            Ok(json!({
                "type": "local-project/list-branches_response",
                "machineId": machine_id.0,
                "workspaceId": workspace_id.0,
                "localProjectId": local_project_id,
                "success": true,
                "result": result,
                "observedAtMs": observed_at_ms,
            }))
        }
        Ok(_) => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected project branch list response",
        )),
        Err(err) if err.kind == PortErrorKind::NotFound => Ok(json!({
            "type": "local-project/list-branches_response",
            "machineId": machine_id.0,
            "workspaceId": workspace_id.0,
            "localProjectId": local_project_id,
            "success": false,
            "error": "local_project_not_found",
            "message": err.message,
        })),
        Err(err) => Ok(json!({
            "type": "local-project/list-branches_response",
            "machineId": machine_id.0,
            "workspaceId": workspace_id.0,
            "localProjectId": local_project_id,
            "success": false,
            "error": "list_branches_failed",
            "message": err.message,
        })),
    }
}

pub(super) fn handle_session_goal(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct SessionGoalParams {
        session_id: String,
        action: String,
        #[serde(default)]
        objective: Option<String>,
        user_id: String,
    }

    let p: SessionGoalParams = parse_params(params, "session/goal")?;
    let sid = require_trimmed(&p.session_id, "sessionId")?;
    let action = require_trimmed(&p.action, "action")?;
    if !matches!(action.as_str(), "set" | "pause" | "resume" | "clear") {
        return Err(invalid_input(format!("invalid params.action '{action}'")));
    }
    let user_id = require_trimmed(&p.user_id, "userId")?;
    let account_id = verified_account_id(principal)?;
    if user_id != account_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_feature_requester",
        ));
    }
    let objective = match p.objective {
        Some(raw) => Some(require_trimmed(&raw, "objective")?),
        None => None,
    };
    let execution_uid = verified_execution_user_id(principal)?;
    let Some(port) = service.session_title_goal() else {
        return Ok(SessionGoalOutcome::with_disposition(
            sid,
            action,
            SessionGoalDisposition::Unsupported,
            Some("Session goal control is unavailable.".to_string()),
        )
        .to_wire_json());
    };
    let outcome = port.control_session_goal(SessionGoalRequest {
        workspace_id: workspace_id.clone(),
        session_id: SessionId(sid),
        action,
        objective,
        user_id: execution_uid,
    })?;
    Ok(outcome.to_wire_json())
}

pub(super) fn handle_machine_acp_binary_status(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    machine_id: &MachineId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct AcpBinaryStatusParams {
        agent_type: String,
        #[serde(default)]
        include_runtime_update: Option<bool>,
    }

    let p: AcpBinaryStatusParams = parse_params(params, "machine/acp-binary-status")?;
    let agent_type = require_trimmed(&p.agent_type, "agentType")?;
    let st = service.acp_binary_status(principal, &agent_type)?;
    let mut obj = json!({
        "type": "machine/acp-binary-status_response",
        "machineId": machine_id.0,
        "agentType": st.agent_type,
        "success": st.error.is_none(),
        "status": st.status,
    });
    if let Some(map) = obj.as_object_mut() {
        for (k, v) in [
            ("command", st.command),
            ("platformArch", st.platform_arch),
            ("installPath", st.install_path),
            ("version", st.version),
            ("current", st.current),
            ("required", st.required),
            ("error", st.error),
        ] {
            if let Some(val) = v {
                map.insert(k.to_string(), Value::String(val));
            }
        }
        if p.include_runtime_update == Some(true)
            && let Some(ru) = st.runtime_update
        {
            map.insert("runtimeUpdate".to_string(), json!(ru));
        }
    }
    Ok(obj)
}

pub(super) fn handle_machine_acp_binary_install(
    service: &Arc<dyn ApplicationService>,
    principal: &VerifiedPrincipal,
    machine_id: &MachineId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct AcpBinaryInstallParams {
        agent_type: String,
    }

    let p: AcpBinaryInstallParams = parse_params(params, "machine/acp-binary-install")?;
    let agent_type = require_trimmed(&p.agent_type, "agentType")?;
    let out = service.install_acp_binary(principal, &agent_type, &|_| {})?;
    let mut obj = json!({
        "type": "machine/acp-binary-install_response",
        "machineId": machine_id.0,
        "agentType": out.agent_type,
        "success": out.success,
    });
    if let Some(map) = obj.as_object_mut() {
        for (k, v) in [
            ("command", out.command),
            ("installPath", out.install_path),
            ("version", out.version),
            ("error", out.error),
        ] {
            if let Some(val) = v {
                map.insert(k.to_string(), Value::String(val));
            }
        }
    }
    Ok(obj)
}

pub(super) fn handle_machine_agent_config(
    service: &Arc<dyn ApplicationService>,
    exchanges: &AgentConfigExchangeStore,
    principal: &VerifiedPrincipal,
    requester_transport_key_hex: &str,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    params: &Value,
) -> PortResult<Value> {
    let Some(obj) = params.as_object() else {
        return Err(invalid_input(
            "machine/agent-config params must be an object",
        ));
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    // Keep the signer pinned across both calls. TS binds both envelopes to its transport key.
    let signer_device_id = verified_requester_device(principal)?;
    let now_ms = service.clock().now_epoch_ms().as_u64();
    exchanges.expire(now_ms);

    match action {
        "prepare" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct PrepareParams {
                #[allow(dead_code)]
                action: String,
                exchange_id: String,
            }
            let p: PrepareParams = parse_params(params, "machine/agent-config")?;
            let exchange_id = require_trimmed(&p.exchange_id, "exchangeId")?;
            let recipient = RpcSecretRecipientV2::generate()?;
            let operation_key = recipient.public_key().clone();
            {
                let mut open = exchanges.open.lock();
                if open.len() >= MAX_OPEN_AGENT_CONFIG_EXCHANGES {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Too many open Agent requests",
                    ));
                }
                if open.contains_key(&exchange_id) {
                    return Err(invalid_input("This Agent request cannot be opened"));
                }
                open.insert(
                    exchange_id.clone(),
                    OpenAgentConfigExchange {
                        signer_device_id: signer_device_id.to_owned(),
                        requester_transport_key_hex: requester_transport_key_hex.to_owned(),
                        recipient,
                        expires_at_ms: now_ms.saturating_add(AGENT_CONFIG_EXCHANGE_LIFETIME_MS),
                    },
                );
            }
            Ok(json!({
                "type": "machine/agent-config",
                "action": "prepare",
                "exchangeId": exchange_id,
                "operationKey": operation_key,
            }))
        }
        "execute" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct ExecuteParams {
                #[allow(dead_code)]
                action: String,
                exchange_id: String,
                operation_envelope: RpcSecretEnvelopeV2,
                response_key: RpcSecretPublicKeyV2,
            }
            let p: ExecuteParams = parse_params(params, "machine/agent-config")?;
            let exchange_id = require_trimmed(&p.exchange_id, "exchangeId")?;
            let mut exchange = {
                let mut open = exchanges.open.lock();
                let matching = open.get(&exchange_id).is_some_and(|ex| {
                    ex.signer_device_id == signer_device_id
                        && ex.requester_transport_key_hex == requester_transport_key_hex
                });
                if !matching {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "This Agent request is not open",
                    ));
                }
                open.remove(&exchange_id).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "This Agent request is not open",
                    )
                })?
            };
            let op_ctx = agent_config_exchange_context(
                "operation",
                &workspace_id.0,
                &machine_id.0,
                requester_transport_key_hex,
                &exchange_id,
            )?;
            let decrypted = exchange.recipient.decrypt(&p.operation_envelope, &op_ctx);
            exchange.recipient.dispose();
            let operation_raw = decrypted.map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "Agent configuration request failed.",
                )
            })?;
            let operation: Value = serde_json::from_str(&operation_raw).map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "Agent configuration request failed.",
                )
            })?;
            let outcome =
                service.control_machine_agent_config(principal, workspace_id, operation)?;
            let outcome_json = serde_json::to_string(&outcome).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("encode agent-config outcome failed: {err}"),
                )
            })?;
            let out_ctx = agent_config_exchange_context(
                "outcome",
                &workspace_id.0,
                &machine_id.0,
                requester_transport_key_hex,
                &exchange_id,
            )?;
            let outcome_envelope = encrypt_rpc_secret_v2(&p.response_key, &outcome_json, &out_ctx)?;
            Ok(json!({
                "type": "machine/agent-config",
                "action": "execute",
                "exchangeId": exchange_id,
                "outcomeEnvelope": outcome_envelope,
            }))
        }
        _ => Err(invalid_input(
            "machine/agent-config requires prepare or execute in encrypted workspaces",
        )),
    }
}

pub(super) fn handle_local_project_control(
    port: Option<&Arc<dyn E2eeLocalProjectControlPort>>,
    principal: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    let port = port.ok_or_else(|| PortError::capability_unavailable("e2eeLocalProjectControl"))?;
    port.execute_encrypted_project_control(principal, workspace_id, params)
}
