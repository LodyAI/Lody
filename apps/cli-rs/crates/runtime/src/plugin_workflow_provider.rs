//! Acquires and releases `plugin:` workflow ACP provider leases via the Node.js plugin worker,
//! matching `apps/cli/src/session/session-manager.ts:1199-1229`.
//!
//! The worker validates the plugin generation, checks `authorizeWorkflowChild` for non-owners,
//! and records a lease; Rust launches the builtin managed ACP agent directly, releases the lease
//! when the session ends, and terminates that session's ACP process if the worker revokes the
//! lease via reverse `host-rpc` (`workflow-provider-revoke`).

use crate::plugin_worker::{
    EncryptedPluginRootResolver, PluginLaunchContext, PluginWorkerSupervisor,
    resolve_worker_host_env, validate_encrypted_plugin_root,
};
use lody_ports::{
    AgentConfigRecord, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const ACQUIRE_PROVIDER_TIMEOUT: Duration = Duration::from_secs(30);
const RELEASE_PROVIDER_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub(crate) struct WorkflowProviderAcquireRequest {
    pub workspace_id: WorkspaceId,
    pub machine_id: String,
    pub session_id: String,
    /// Verified account ID the daemon runs as (never synced session Meta `userId`).
    pub daemon_account_id: Option<String>,
    pub requester_user_id: String,
    pub project_id: Option<String>,
    pub agent_role_id: Option<String>,
    pub agent_config_id: Option<String>,
    pub cli_type: String,
    pub agent_type: String,
}

#[derive(Debug, Clone)]
pub(crate) struct WorkflowProviderLease {
    pub lease_id: String,
    pub config: AgentConfigRecord,
}

pub(crate) fn is_plugin_workflow_provider_request(
    agent_config_id: Option<&str>,
    agent_role_id: Option<&str>,
) -> bool {
    agent_config_id.is_some_and(|id| id.starts_with("plugin:"))
        || agent_role_id.is_some_and(|id| id.starts_with("plugin:"))
}

impl PluginWorkerSupervisor {
    pub(crate) fn acquire_workflow_provider(
        &self,
        ctx: &PluginLaunchContext,
        req: &WorkflowProviderAcquireRequest,
        encrypted_root: Option<&Path>,
    ) -> PortResult<WorkflowProviderLease> {
        if !is_plugin_workflow_provider_request(
            req.agent_config_id.as_deref(),
            req.agent_role_id.as_deref(),
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Not a plugin workflow provider request",
            ));
        }
        if req.cli_type != "builtin" {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Workflow provider unavailable",
            ));
        }
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let (encrypted, validated_root) = match encrypted_root {
            Some(root) => (
                true,
                Some(validate_encrypted_plugin_root(&host.data_dir, root)?),
            ),
            None => (false, None),
        };

        let owner = crate::local_owner::resolve_workspace_machine_owner(
            &req.workspace_id,
            &req.machine_id,
            req.daemon_account_id.as_deref(),
            Some(host.data_dir.as_path()),
        );
        let worker_user_id = owner.worker_user_id(req.daemon_account_id.as_deref());
        let machine_owner = owner.is_machine_owner(&req.requester_user_id);

        let mut frame = json!({
            "kind": "workflow-provider-acquire",
            "workspaceId": req.workspace_id.0,
            "machineId": req.machine_id,
            "sessionId": req.session_id,
            "userId": &worker_user_id,
            "machineOwner": machine_owner,
            "requesterUserId": req.requester_user_id,
            "cliType": req.cli_type,
            "agentType": req.agent_type,
        });
        if let Some(obj) = frame.as_object_mut() {
            if let Some(pid) = req.project_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert("projectId".to_string(), Value::String(pid.to_string()));
            }
            if let Some(role) = req.agent_role_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert("agentRoleId".to_string(), Value::String(role.to_string()));
            }
            if let Some(cfg_id) = req.agent_config_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert(
                    "agentConfigId".to_string(),
                    Value::String(cfg_id.to_string()),
                );
            }
            if encrypted && let Some(root) = validated_root {
                obj.insert("encrypted".to_string(), Value::Bool(true));
                obj.insert(
                    "encryptedRoot".to_string(),
                    Value::String(root.to_string_lossy().to_string()),
                );
            }
        }

        let res = self.send_and_wait(ctx, &worker_user_id, frame, ACQUIRE_PROVIDER_TIMEOUT)?;
        let lease_id = res
            .get("leaseId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Workflow provider worker returned no leaseId",
                )
            })?
            .to_string();
        let provider_id = res
            .get("providerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Workflow provider worker returned no providerId",
                )
            })?
            .to_string();
        let managed_agent = res
            .get("managedAgent")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Workflow provider worker returned no managedAgent",
                )
            })?
            .to_string();

        Ok(WorkflowProviderLease {
            lease_id,
            config: AgentConfigRecord {
                id: provider_id.clone(),
                name: provider_id,
                cli_type: "builtin".to_string(),
                agent_type: managed_agent,
                env: BTreeMap::new(),
                custom_acp: None,
                runtime_overrides: None,
            },
        })
    }

    pub(crate) fn release_workflow_provider(&self, ctx: &PluginLaunchContext, lease_id: &str) {
        if !self.is_alive() || lease_id.is_empty() {
            return;
        }
        let frame = json!({
            "kind": "workflow-provider-release",
            "leaseId": lease_id,
        });
        if let Err(err) = self.send_and_wait(ctx, "local-host", frame, RELEASE_PROVIDER_TIMEOUT) {
            lody_telemetry::tracing::debug!(
                lease_id,
                error = %err,
                "failed to release workflow provider lease"
            );
        }
    }
}

pub(crate) fn resolve_workflow_provider_for_runner_turn(
    worker: &Arc<PluginWorkerSupervisor>,
    ctx: &PluginLaunchContext,
    e2ee_gateway: &Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
    encrypted_root_resolver: &Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    req: &WorkflowProviderAcquireRequest,
) -> PortResult<WorkflowProviderLease> {
    let encrypted_root: Option<PathBuf> = match e2ee_gateway
        .workspace_security_mode(&req.workspace_id)
    {
        Ok(WorkspaceSecurityMode::Plaintext) => None,
        Ok(WorkspaceSecurityMode::Encrypted { .. }) => {
            let resolver = encrypted_root_resolver.read().clone();
            match resolver.and_then(|r| r.encrypted_plugin_root(&req.workspace_id).ok().flatten()) {
                Some(root) => Some(root),
                None => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "Encrypted plugin root unavailable for workflow provider",
                    ));
                }
            }
        }
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Workspace security mode unavailable for workflow provider",
            ));
        }
    };

    worker.acquire_workflow_provider(ctx, req, encrypted_root.as_deref())
}

#[cfg(test)]
#[path = "plugin_workflow_provider_tests.rs"]
mod tests;
