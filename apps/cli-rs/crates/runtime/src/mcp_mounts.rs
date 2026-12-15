use crate::McpStdioMountBuilder;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::McpHttpEndpointConfig;
use lody_env::{HostEnv, is_blocked_child_env_key};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpEnvVar, McpHttpHeader, McpServerMount,
    McpServerTransport, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::RwLock;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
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
    #[serde(default)]
    authentication: CatalogAuthentication,
    command: Option<String>,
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

#[derive(Default)]
enum CatalogAuthentication {
    #[default]
    None,
    Local,
    Invalid,
}

impl<'de> Deserialize<'de> for CatalogAuthentication {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Ok(match value.as_str() {
            Some("local") => Self::Local,
            _ => Self::Invalid,
        })
    }
}

#[derive(Debug)]
enum MountFailure {
    Invalid(&'static str),
    MissingEnv {
        field: &'static str,
        variable: String,
    },
    BlockedEnv {
        field: &'static str,
    },
}

impl fmt::Display for MountFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(reason) => f.write_str(reason),
            Self::MissingEnv { field, variable } => write!(
                f,
                "{field} needs ${{{variable}}}; set {variable} in the daemon environment or update the server in Settings → MCP"
            ),
            Self::BlockedEnv { field } => {
                write!(
                    f,
                    "{field} references a reserved child environment variable"
                )
            }
        }
    }
}

fn invalid(reason: &'static str) -> MountFailure {
    MountFailure::Invalid(reason)
}

pub(crate) fn reserved_mcp_env(name: &str) -> bool {
    let uppercase = name.to_ascii_uppercase();
    is_blocked_child_env_key(&uppercase) || uppercase.starts_with("LODY_SUPERVISOR_")
}

fn env_reference(tail: &str) -> Option<(&str, &str)> {
    let end = tail
        .bytes()
        .position(|byte| !(byte.is_ascii_alphanumeric() || byte == b'_'))?;
    let (name, suffix) = tail.split_at(end);
    let rest = suffix.strip_prefix('}')?;
    lody_app::is_valid_env_var_name(name).then_some((name, rest))
}

pub(crate) fn contains_reserved_mcp_env_reference(value: &str) -> bool {
    value.match_indices("${").any(|(index, _)| {
        env_reference(&value[index + 2..]).is_some_and(|(name, _)| reserved_mcp_env(name))
    })
}

pub(crate) struct MountEnv(pub(crate) BTreeMap<String, String>);

impl MountEnv {
    fn required(&self, name: &str, field: &'static str) -> Result<&str, MountFailure> {
        if reserved_mcp_env(name) {
            return Err(MountFailure::BlockedEnv { field });
        }
        let value = self.0.get(name).or_else(|| {
            if cfg!(windows) {
                self.0
                    .iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value)
            } else {
                None
            }
        });
        value
            .map(String::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| MountFailure::MissingEnv {
                field,
                variable: name.to_owned(),
            })
    }

    fn expand(&self, value: &str, field: &'static str) -> Result<String, MountFailure> {
        let mut expanded = String::new();
        let mut remaining = value;
        while let Some((before, after)) = remaining.split_once("${") {
            expanded.push_str(before);
            if let Some((name, rest)) = env_reference(after) {
                expanded.push_str(self.required(name, field)?);
                remaining = rest;
            } else {
                expanded.push_str("${");
                remaining = after;
            }
        }
        expanded.push_str(remaining);
        if expanded.contains('\0') {
            return Err(invalid("connection field contains a NUL character"));
        }
        Ok(expanded)
    }
}

impl CatalogServer {
    fn into_mount(self, host: &MountEnv) -> Result<McpServerMount, MountFailure> {
        let connection = self.connection;
        if self.transport != connection.transport || self.name.trim().is_empty() {
            return Err(invalid("invalid server name or transport"));
        }
        match connection.authentication {
            CatalogAuthentication::None => {}
            CatalogAuthentication::Local => {
                return Err(invalid(
                    "local MCP credentials are unavailable in this daemon; configure a credential reference in Settings → MCP",
                ));
            }
            CatalogAuthentication::Invalid => {
                return Err(invalid(
                    "invalid authentication; expected the local credential marker",
                ));
            }
        }
        let transport = match self.transport.as_str() {
            "stdio" => connection.stdio(host)?,
            "http" | "sse" => connection.remote(host)?,
            _ => return Err(invalid("unsupported transport")),
        };
        Ok(McpServerMount {
            name: self.name.trim().to_owned(),
            transport,
        })
    }
}

impl Connection {
    fn stdio(self, host: &MountEnv) -> Result<McpServerTransport, MountFailure> {
        let command = host.expand(
            self.command
                .as_deref()
                .ok_or_else(|| invalid("missing stdio command"))?,
            "command",
        )?;
        if command.trim().is_empty() {
            return Err(invalid("stdio command is empty"));
        }
        let args = self
            .args
            .iter()
            .map(|arg| host.expand(arg, "args"))
            .collect::<Result<_, _>>()?;
        let mut env = Vec::new();
        let mut names = BTreeSet::new();
        let key = |name: &str| {
            if cfg!(windows) {
                name.to_ascii_uppercase()
            } else {
                name.to_owned()
            }
        };
        for (name, raw) in self.env {
            if !lody_app::is_valid_env_var_name(&name) {
                return Err(invalid("invalid stdio environment variable name"));
            }
            if reserved_mcp_env(&name) {
                return Err(MountFailure::BlockedEnv { field: "env" });
            }
            let value = host.expand(&raw, "env")?;
            if !names.insert(key(&name)) {
                return Err(invalid("duplicate stdio environment variable"));
            }
            env.push(McpEnvVar { name, value });
        }
        for name in self.env_passthrough {
            if !lody_app::is_valid_env_var_name(&name) {
                return Err(invalid("invalid envPassthrough variable name"));
            }
            let value = host.required(&name, "envPassthrough")?;
            if value.contains('\0') {
                return Err(invalid("envPassthrough value contains a NUL character"));
            }
            if names.insert(key(&name)) {
                env.push(McpEnvVar {
                    name,
                    value: value.to_owned(),
                });
            }
        }
        env.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(McpServerTransport::Stdio {
            command: PathBuf::from(command),
            args,
            env,
        })
    }

    fn remote(self, host: &MountEnv) -> Result<McpServerTransport, MountFailure> {
        let raw_url = self
            .url
            .as_deref()
            .ok_or_else(|| invalid("missing HTTP/SSE URL"))?;
        let url = host.expand(raw_url, "url")?;
        let parsed = reqwest::Url::parse(&url).map_err(|_| invalid("invalid HTTP/SSE URL"))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
        {
            return Err(invalid(
                "HTTP/SSE URL must use HTTP or HTTPS without user information or a fragment",
            ));
        }

        let mut headers = Vec::new();
        let mut names = BTreeSet::new();
        if let Some(raw) = self.bearer_token {
            let token = host.expand(&raw, "bearerToken")?;
            if token.is_empty()
                || !token.bytes().all(|b| b.is_ascii_graphic())
                || reqwest::header::HeaderValue::from_str(&token).is_err()
            {
                return Err(invalid("invalid bearerToken"));
            }
            names.insert("authorization".to_owned());
            headers.push(McpHttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {token}"),
            });
        }
        for (name, raw) in self.headers {
            let normalized = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| invalid("invalid HTTP header name"))?;
            if !names.insert(normalized.as_str().to_owned()) {
                return Err(invalid(
                    "duplicate HTTP header name or bearerToken with Authorization",
                ));
            }
            let value = host.expand(&raw, "headers")?;
            if reqwest::header::HeaderValue::from_str(&value).is_err() {
                return Err(invalid("invalid HTTP header value"));
            }
            headers.push(McpHttpHeader { name, value });
        }
        if parsed.scheme() == "http"
            && !headers.is_empty()
            && !match parsed.host() {
                Some(url::Host::Domain("localhost")) => true,
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            }
        {
            return Err(invalid("HTTP/SSE headers require HTTPS or a loopback URL"));
        }
        if self.transport == "sse" {
            Ok(McpServerTransport::Sse { url, headers })
        } else {
            Ok(McpServerTransport::Http {
                url,
                bearer_token: None,
                headers,
            })
        }
    }
}

fn log_mount_failure(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    server_id: &str,
    server_name: &str,
    reason: &MountFailure,
) {
    lody_telemetry::tracing::warn!(
        workspace_id = %workspace_id.0,
        session_id = %session_id.0,
        server_id,
        server_name = ?server_name,
        reason = %reason,
        "could not mount external MCP server"
    );
}

pub(crate) fn load_external_mcp(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: &[String],
    host: &MountEnv,
) -> Vec<McpServerMount> {
    // This resolver receives selection IDs only. A catalog read never proves
    // that an encrypted turn authorized those IDs.
    let reason = match data_plane.workspace_bundle_security_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Plaintext) => None,
        Ok(WorkspaceSecurityMode::Encrypted { .. }) => {
            Some("encrypted MCP selection has no verified binding to the executing turn")
        }
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
            Some("workspace security mode is unavailable")
        }
    };
    if let Some(reason) = reason {
        for id in selected
            .iter()
            .map(|id| id.trim())
            .filter(|id| !id.is_empty())
        {
            log_mount_failure(workspace_id, session_id, id, id, &invalid(reason));
        }
        return Vec::new();
    }

    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
    };
    let mut ids = BTreeSet::new();
    let mut names = BTreeSet::from(["lody".to_owned()]);
    let mut mounts = Vec::new();
    for id in selected.iter().map(|id| id.trim()) {
        if id.is_empty() || !ids.insert(id) {
            continue;
        }
        let mut name = id.to_owned();
        let mount = data_plane
            .flock_get_value(workspace_id, &room, &["mcpServer", id])
            .map_err(|_| invalid("workspace MCP catalog read failed"))
            .and_then(|row| {
                row.ok_or_else(|| invalid("selected server is missing from the catalog"))
            })
            .and_then(|row| {
                if let Some(value) = row.get("name").and_then(serde_json::Value::as_str) {
                    name = value.to_owned();
                }
                let server = serde_json::from_value::<CatalogServer>(row)
                    .map_err(|_| invalid("invalid or incomplete server configuration"))?;
                server.into_mount(host)
            })
            .and_then(|mount| {
                if names.insert(mount.name.to_ascii_lowercase()) {
                    Ok(mount)
                } else {
                    Err(invalid("server name is reserved or already in use"))
                }
            });
        match mount {
            Ok(mount) => mounts.push(mount),
            Err(reason) => log_mount_failure(workspace_id, session_id, id, &name, &reason),
        }
    }
    mounts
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
        let host = match HostEnv::from_process() {
            Ok(host) => MountEnv(host.automation_command_env()),
            Err(_) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id.0,
                    "could not read daemon environment for external MCP servers"
                );
                MountEnv(BTreeMap::new())
            }
        };
        load_external_mcp(
            data_plane.as_ref(),
            &workspace_id,
            &session_id,
            &selected,
            &host,
        )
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
