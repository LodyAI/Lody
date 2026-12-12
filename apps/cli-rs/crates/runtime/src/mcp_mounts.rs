use crate::McpStdioMountBuilder;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::McpHttpEndpointConfig;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpHttpHeader, McpServerMount, McpServerTransport,
    SessionId, WorkspaceId,
};
use parking_lot::RwLock;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(crate) fn build_session_mcp_mounts(
    mcp_endpoint: &Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<&Arc<McpStdioMountBuilder>>,
    machine_id: &MachineId,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    cwd: &Path,
    external_mounts: &[McpServerMount],
) -> Vec<McpServerMount> {
    let builtin = if let Some(endpoint) = mcp_endpoint.read().clone() {
        let workdir_b64 = URL_SAFE_NO_PAD.encode(cwd.to_string_lossy().as_bytes());
        let headers = vec![
            McpHttpHeader {
                name: "Authorization".to_string(),
                value: format!("Bearer {}", endpoint.token),
            },
            McpHttpHeader {
                name: "x-lody-mcp-session-id".to_string(),
                value: session_id.0.clone(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-workspace-id".to_string(),
                value: workspace_id.0.clone(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-machine-id".to_string(),
                value: machine_id.0.clone(),
            },
            McpHttpHeader {
                name: "x-lody-mcp-workdir-b64".to_string(),
                value: workdir_b64,
            },
        ];
        Some(McpServerMount {
            name: "lody".to_string(),
            transport: McpServerTransport::Http {
                url: endpoint.url,
                bearer_token: Some(endpoint.token),
                headers,
            },
        })
    } else {
        mcp_stdio_mount_builder
            .and_then(|builder| builder(session_id, workspace_id, machine_id, cwd))
    };
    builtin
        .into_iter()
        .chain(external_mounts.iter().cloned())
        .collect()
}

#[derive(Deserialize)]
struct CatalogServer {
    name: String,
    transport: String,
    connection: Connection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    transport: String,
    authentication: Option<String>,
    command: Option<PathBuf>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    env_passthrough: Vec<String>,
    url: Option<String>,
    bearer_token: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
}

impl CatalogServer {
    fn into_mount(self) -> Result<McpServerMount, &'static str> {
        let connection = self.connection;
        if self.transport != connection.transport || self.name.trim().is_empty() {
            return Err("invalid server name or transport");
        }
        if connection.authentication.is_some()
            || !connection.env.is_empty()
            || !connection.env_passthrough.is_empty()
            || connection.bearer_token.is_some()
            || !connection.headers.is_empty()
        {
            return Err("machine-local credentials or environment are unavailable");
        }
        let transport = match self.transport.as_str() {
            "stdio" => {
                let command = connection
                    .command
                    .filter(|cmd| {
                        let text = cmd.to_string_lossy();
                        !text.trim().is_empty() && !text.contains('\0') && !text.contains("${")
                    })
                    .ok_or("missing or unresolved stdio command")?;
                if connection
                    .args
                    .iter()
                    .any(|arg| arg.contains('\0') || arg.contains("${"))
                {
                    return Err("invalid or unresolved stdio argument");
                }
                McpServerTransport::Stdio {
                    command,
                    args: connection.args,
                    env: Vec::new(),
                }
            }
            "http" | "sse" => {
                let url = connection
                    .url
                    .filter(|value| {
                        !value.contains("${")
                            && reqwest::Url::parse(value).is_ok_and(|url| {
                                matches!(url.scheme(), "http" | "https")
                                    && url.host_str().is_some()
                                    && url.username().is_empty()
                                    && url.password().is_none()
                            })
                    })
                    .ok_or("invalid or unresolved HTTP URL")?;
                if self.transport == "sse" {
                    McpServerTransport::Sse {
                        url,
                        headers: Vec::new(),
                    }
                } else {
                    McpServerTransport::Http {
                        url,
                        bearer_token: None,
                        headers: Vec::new(),
                    }
                }
            }
            _ => return Err("unsupported transport"),
        };
        Ok(McpServerMount {
            name: self.name.trim().to_owned(),
            transport,
        })
    }
}

pub(crate) async fn resolve_external_mcp(
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: Vec<String>,
) -> Vec<McpServerMount> {
    if selected.is_empty() {
        return Vec::new();
    }
    let Some(data_plane) = data_plane else {
        lody_telemetry::tracing::warn!(session_id = %session_id.0, "selected MCP servers require a workspace catalog");
        return Vec::new();
    };
    let workspace_id = workspace_id.clone();
    let session_id = session_id.clone();
    match tokio::task::spawn_blocking(move || {
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
        };
        let mut ids = BTreeSet::new();
        let mut names = BTreeSet::from(["lody".to_owned()]);
        let mut mounts = Vec::new();
        for (index, id) in selected.iter().map(|id| id.trim()).enumerate() {
            if id.is_empty() || !ids.insert(id) {
                continue;
            }
            let mount = data_plane
                .flock_get_value(&workspace_id, &room, &["mcpServer", id])
                .map_err(|_| "workspace MCP catalog read failed")
                .and_then(|row| row.ok_or("selected server is missing from the workspace catalog"))
                .and_then(|row| {
                    serde_json::from_value::<CatalogServer>(row)
                        .map_err(|_| "invalid or incomplete server configuration")
                })
                .and_then(CatalogServer::into_mount)
                .and_then(|mount| {
                    if names.insert(mount.name.to_ascii_lowercase()) {
                        Ok(mount)
                    } else {
                        Err("server name is reserved or already in use")
                    }
                });
            match mount {
                Ok(mount) => mounts.push(mount),
                Err(reason) => lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0, session_id = %session_id.0,
                    selection_index = index, reason, "skipping selected external MCP server"
                ),
            }
        }
        mounts
    })
    .await
    {
        Ok(mounts) => mounts,
        Err(_) => {
            lody_telemetry::tracing::warn!("workspace MCP catalog reader stopped unexpectedly");
            Vec::new()
        }
    }
}

pub(crate) fn external_mcp_digest(mounts: &[McpServerMount]) -> String {
    if mounts.is_empty() {
        return "default".to_owned();
    }
    // The resolved configuration can change independently of the selected IDs.
    match serde_json::to_vec(mounts) {
        Ok(bytes) => hex::encode(Sha256::digest(bytes)),
        Err(_) => {
            lody_telemetry::tracing::warn!("could not fingerprint external MCP configuration");
            uuid::Uuid::new_v4().to_string()
        }
    }
}
