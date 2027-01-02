//! Resolves `plugin:` workflow MCP servers and turn-scoped plugin tool MCP mounts
//! via the Node.js plugin worker, matching `apps/cli/src/session/session-manager.ts:955-1046`.

use crate::plugin_worker::{
    EncryptedPluginRootResolver, PluginLaunchContext, PluginWorkerSupervisor,
    resolve_worker_host_env, validate_encrypted_plugin_root,
};
use lody_ports::{
    McpEnvVar, McpHttpHeader, McpServerMount, McpServerTransport, PortError, PortErrorKind,
    PortResult, WorkspaceId, WorkspaceSecurityMode, encode_uri_component,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const BIND_MCP_TIMEOUT: Duration = Duration::from_secs(30);
const RELEASE_MCP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub(crate) struct PluginMcpTurnBindingRequest {
    pub workspace_id: WorkspaceId,
    pub machine_id: String,
    pub session_id: String,
    /// Verified account ID the daemon runs as (never synced session Meta `userId`).
    pub daemon_account_id: Option<String>,
    pub requester_user_id: String,
    pub project_id: Option<String>,
    pub agent_role_id: Option<String>,
    pub mcp_server_ids: Vec<String>,
    pub turn_id: String,
    pub source_turn_id: String,
    pub is_child_session: bool,
}

/// Determines whether `requester_user_id` is the daemon's own verified machine owner.
///
/// Never uses synced session Meta `userId` (the session creator). Delegates to
/// [`crate::local_owner::resolve_workspace_machine_owner`] so legacy `"local"`,
/// pure-local `lw_*` (`local-identity.json` + fail-closed `workspace-catalog.json`),
/// and cloud workspaces share a single rule.
#[cfg(test)]
pub(crate) fn is_machine_owner(
    workspace_id: &WorkspaceId,
    machine_id: &str,
    requester_user_id: &str,
    daemon_account_id: Option<&str>,
    data_dir: Option<&Path>,
) -> bool {
    crate::local_owner::resolve_workspace_machine_owner(
        workspace_id,
        machine_id,
        daemon_account_id,
        data_dir,
    )
    .is_machine_owner(requester_user_id)
}

fn has_plugin_catalog_file(plugin_root: &Path) -> bool {
    plugin_root.join("catalog.json").is_file()
}

pub(crate) fn parse_worker_mcp_mounts(value: &Value) -> PortResult<Vec<McpServerMount>> {
    let Some(servers) = value.get("servers").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut mounts = Vec::with_capacity(servers.len());
    for entry in servers {
        let Some(name) = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "Plugin worker returned an MCP server entry without a name",
            ));
        };
        if entry.get("type").and_then(Value::as_str) == Some("http") {
            let Some(url) = entry
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("Plugin HTTP MCP server `{name}` is missing a url"),
                ));
            };
            let mut headers = Vec::new();
            let mut bearer_token = None;
            if let Some(arr) = entry.get("headers").and_then(Value::as_array) {
                for h in arr {
                    let Some(h_name) = h.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(h_val) = h.get("value").and_then(Value::as_str) else {
                        continue;
                    };
                    if h_name.eq_ignore_ascii_case("authorization")
                        && let Some(tok) = h_val.strip_prefix("Bearer ")
                    {
                        bearer_token = Some(tok.to_string());
                    }
                    headers.push(McpHttpHeader {
                        name: h_name.to_string(),
                        value: h_val.to_string(),
                    });
                }
            }
            mounts.push(McpServerMount {
                name: name.to_string(),
                transport: McpServerTransport::Http {
                    url: url.to_string(),
                    bearer_token,
                    headers,
                },
            });
        } else {
            let Some(command) = entry
                .get("command")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("Plugin stdio MCP server `{name}` is missing a command"),
                ));
            };
            let args = entry
                .get("args")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let env = entry
                .get("env")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|e| {
                            Some(McpEnvVar {
                                name: e.get("name")?.as_str()?.to_string(),
                                value: e.get("value")?.as_str()?.to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            mounts.push(McpServerMount {
                name: name.to_string(),
                transport: McpServerTransport::Stdio {
                    command: PathBuf::from(command),
                    args,
                    env,
                },
            });
        }
    }
    Ok(mounts)
}

impl PluginWorkerSupervisor {
    pub(crate) fn bind_session_mcp_mounts(
        &self,
        ctx: &PluginLaunchContext,
        req: &PluginMcpTurnBindingRequest,
        encrypted_root: Option<&Path>,
    ) -> PortResult<Vec<McpServerMount>> {
        let plugin_mcp_ids: Vec<&str> = req
            .mcp_server_ids
            .iter()
            .map(String::as_str)
            .filter(|id| id.starts_with("plugin:"))
            .collect();
        let workflow_selected = !plugin_mcp_ids.is_empty()
            || req
                .agent_role_id
                .as_deref()
                .is_some_and(|r| r.starts_with("plugin:"));

        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let (encrypted, validated_root, plugin_root) = match encrypted_root {
            Some(root) => {
                let valid = validate_encrypted_plugin_root(&host.data_dir, root)?;
                (true, Some(valid.clone()), valid)
            }
            None => (
                false,
                None,
                host.data_dir
                    .join("plugins")
                    .join(encode_uri_component(&req.workspace_id.0)),
            ),
        };

        // When no workflow MCP or plugin role was explicitly requested, never spawn Node
        // unless the worker is already alive or a plugin catalog exists on disk.
        if !workflow_selected && !self.is_alive() && !has_plugin_catalog_file(&plugin_root) {
            return Ok(Vec::new());
        }

        let owner = crate::local_owner::resolve_workspace_machine_owner(
            &req.workspace_id,
            &req.machine_id,
            req.daemon_account_id.as_deref(),
            Some(host.data_dir.as_path()),
        );
        let worker_user_id = owner.worker_user_id(req.daemon_account_id.as_deref());
        let machine_owner = owner.is_machine_owner(&req.requester_user_id);

        let mut frame = json!({
            "kind": "bind-session-mcp",
            "workspaceId": req.workspace_id.0,
            "machineId": req.machine_id,
            "sessionId": req.session_id,
            "userId": &worker_user_id,
            "machineOwner": machine_owner,
            "requesterUserId": req.requester_user_id,
            "mcpServerIds": plugin_mcp_ids,
            "turn": {
                "turnId": req.turn_id,
                "sourceTurnId": req.source_turn_id,
                "userId": req.requester_user_id,
            },
        });
        if let Some(obj) = frame.as_object_mut() {
            if let Some(pid) = req.project_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert("projectId".to_string(), Value::String(pid.to_string()));
            }
            if let Some(role) = req.agent_role_id.as_deref().filter(|s| !s.is_empty()) {
                obj.insert("agentRoleId".to_string(), Value::String(role.to_string()));
            }
            if encrypted && let Some(root) = validated_root {
                obj.insert("encrypted".to_string(), Value::Bool(true));
                obj.insert(
                    "encryptedRoot".to_string(),
                    Value::String(root.to_string_lossy().to_string()),
                );
            }
        }

        match self.send_and_wait(ctx, &worker_user_id, frame, BIND_MCP_TIMEOUT) {
            Ok(val) => parse_worker_mcp_mounts(&val),
            Err(err) => {
                if workflow_selected || err.kind != PortErrorKind::Unavailable {
                    Err(err)
                } else {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %req.workspace_id.0,
                        session_id = %req.session_id,
                        error = %err,
                        "skipping opportunistic plugin tool MCP mount because plugin worker is unavailable"
                    );
                    Ok(Vec::new())
                }
            }
        }
    }

    pub(crate) fn release_session_mcp_mounts(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        session_id: &str,
        turn_only: bool,
    ) {
        if !self.is_alive() {
            return;
        }
        let frame = json!({
            "kind": "release-session-mcp",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "sessionId": session_id,
            "turnOnly": turn_only,
        });
        if let Err(err) = self.send_and_wait(ctx, "local-host", frame, RELEASE_MCP_TIMEOUT) {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id = %session_id,
                turn_only,
                error = %err,
                "failed to release plugin session MCP mounts"
            );
        }
    }
}

pub(crate) fn resolve_plugin_mcp_for_runner_turn(
    worker: &Arc<PluginWorkerSupervisor>,
    ctx: &PluginLaunchContext,
    e2ee_gateway: &Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
    encrypted_root_resolver: &Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    req: &PluginMcpTurnBindingRequest,
) -> PortResult<Vec<McpServerMount>> {
    let workflow_selected = req
        .mcp_server_ids
        .iter()
        .any(|id| id.starts_with("plugin:"))
        || req
            .agent_role_id
            .as_deref()
            .is_some_and(|r| r.starts_with("plugin:"));
    let encrypted_root: Option<PathBuf> = match e2ee_gateway
        .workspace_security_mode(&req.workspace_id)
    {
        Ok(WorkspaceSecurityMode::Plaintext) => None,
        Ok(WorkspaceSecurityMode::Encrypted { .. }) => {
            if req.is_child_session && !workflow_selected {
                return Ok(Vec::new());
            }
            let resolver = encrypted_root_resolver.read().clone();
            match resolver.and_then(|r| r.encrypted_plugin_root(&req.workspace_id).ok().flatten()) {
                Some(root) => Some(root),
                None => {
                    if workflow_selected {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Encrypted plugin root unavailable for workflow MCP server",
                        ));
                    }
                    return Ok(Vec::new());
                }
            }
        }
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
            if workflow_selected {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Workspace security mode unavailable for workflow MCP server",
                ));
            }
            return Ok(Vec::new());
        }
    };

    worker.bind_session_mcp_mounts(ctx, req, encrypted_root.as_deref())
}

#[cfg(test)]
#[path = "plugin_mcp_tests.rs"]
mod tests;
