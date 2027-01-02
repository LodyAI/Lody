use crate::McpStdioMountBuilder;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::McpHttpEndpointConfig;
use lody_env::{HostEnv, is_blocked_child_env_key};
use lody_ports::{
    BackendPort, ClockPort, DataPlaneRoom, DataPlaneSyncPort, EnginePort, MachineId, McpEnvVar,
    McpHttpHeader, McpServerMount, McpServerTransport, SessionId, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use parking_lot::RwLock;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[path = "mcp_mounts_auth_local.rs"]
pub(crate) mod auth_local;

use auth_local::{Credential, CredentialFailure, LocalAuth, SystemMcpCredentialResolver};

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
    env_passthrough: Option<Vec<String>>,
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

enum MountFailure {
    Invalid(&'static str),
    NeedsOwnerApproval(String),
    LocalAuth(CredentialFailure),
    LocalAccountUnverified,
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
            Self::NeedsOwnerApproval(reason) => f.write_str(reason),
            Self::LocalAuth(failure) => write!(
                f,
                "{}; reauthenticate this MCP server in Settings → MCP",
                failure.reason()
            ),
            Self::LocalAccountUnverified => f.write_str(
                "local MCP credentials require the verified machine account; reauthenticate this MCP server on its executing machine",
            ),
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

fn local_auth_failure(failure: CredentialFailure) -> MountFailure {
    MountFailure::LocalAuth(failure)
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

pub(crate) struct PreparedHttpRelay {
    pub(crate) url: String,
    pub(crate) capability: String,
    pub(crate) lease: Arc<dyn std::any::Any + Send + Sync>,
}

pub(crate) type HttpRelayPreparer = Arc<
    dyn Fn(
            String,
            WorkspaceId,
            UserId,
            String,
            String,
            String,
            Vec<(String, String)>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<PreparedHttpRelay, &'static str>> + Send>,
        > + Send
        + Sync,
>;

#[derive(Default)]
pub(crate) struct ResolvedExternalMcp {
    pub(crate) mounts: Vec<McpServerMount>,
    #[cfg_attr(test, allow(dead_code))]
    pub(crate) relay_leases: Vec<Arc<dyn std::any::Any + Send + Sync>>,
}

struct PendingLocalHttpRelay {
    name: String,
    server_id: String,
    target_json: String,
    upstream_url: String,
    base_headers: Vec<(String, String)>,
}

enum ResolvedCatalogEntry {
    Direct(McpServerMount),
    PendingRelay(PendingLocalHttpRelay),
}

impl CatalogServer {
    fn into_mount(
        self,
        id: &str,
        host: &MountEnv,
        local_auth: Option<&LocalAuth<'_>>,
        use_http_relay: bool,
    ) -> Result<ResolvedCatalogEntry, MountFailure> {
        let connection = self.connection;
        if self.transport != connection.transport || self.name.trim().is_empty() {
            return Err(invalid("invalid server name or transport"));
        }
        let auth = match connection.authentication {
            CatalogAuthentication::None => None,
            CatalogAuthentication::Local => {
                Some(local_auth.ok_or(MountFailure::LocalAccountUnverified)?)
            }
            CatalogAuthentication::Invalid => {
                return Err(invalid(
                    "invalid authentication; expected the local credential marker",
                ));
            }
        };
        let name = self.name.trim().to_owned();
        match self.transport.as_str() {
            "stdio" => Ok(ResolvedCatalogEntry::Direct(McpServerMount {
                name,
                transport: connection.stdio(host, id, auth)?,
            })),
            "http" | "sse" => {
                if use_http_relay && self.transport == "http" && auth.is_some() {
                    let pending = connection.prepare_local_http_relay(host, id, &name)?;
                    Ok(ResolvedCatalogEntry::PendingRelay(pending))
                } else {
                    Ok(ResolvedCatalogEntry::Direct(McpServerMount {
                        name,
                        transport: connection.remote(host, id, auth)?,
                    }))
                }
            }
            _ => Err(invalid("unsupported transport")),
        }
    }
}

impl Connection {
    fn stdio(
        self,
        host: &MountEnv,
        id: &str,
        auth: Option<&LocalAuth<'_>>,
    ) -> Result<McpServerTransport, MountFailure> {
        let command = host.expand(
            self.command
                .as_deref()
                .ok_or_else(|| invalid("missing stdio command"))?,
            "command",
        )?;
        if command.trim().is_empty() {
            return Err(invalid("stdio command is empty"));
        }
        let args: Vec<String> = self
            .args
            .iter()
            .map(|arg| host.expand(arg, "args"))
            .collect::<Result<_, _>>()?;
        let local_env = if let Some(auth) = auth {
            let target =
                auth_local::stdio_target(&self, &command, &args).map_err(local_auth_failure)?;
            let Credential::Stdio(env) = auth.resolve(id, &target, "stdio")? else {
                return Err(local_auth_failure(CredentialFailure::Invalid));
            };
            env
        } else {
            BTreeMap::new()
        };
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
        for name in self.env_passthrough.into_iter().flatten() {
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
        for (name, value) in local_env {
            if !lody_app::is_valid_env_var_name(&name)
                || reserved_mcp_env(&name)
                || value.contains('\0')
            {
                return Err(local_auth_failure(CredentialFailure::Invalid));
            }
            let normalized = key(&name);
            env.retain(|pair| key(&pair.name) != normalized);
            env.push(McpEnvVar { name, value });
        }
        env.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(McpServerTransport::Stdio {
            command: PathBuf::from(command),
            args,
            env,
        })
    }

    fn prepare_local_http_relay(
        self,
        host: &MountEnv,
        id: &str,
        name: &str,
    ) -> Result<PendingLocalHttpRelay, MountFailure> {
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
        if parsed.query_pairs().any(|(qname, _)| {
            let compact = qname.to_ascii_lowercase().replace(['-', '_'], "");
            matches!(
                compact.as_str(),
                "accesstoken"
                    | "refreshtoken"
                    | "idtoken"
                    | "apikey"
                    | "apitoken"
                    | "auth"
                    | "authorization"
                    | "bearer"
                    | "token"
                    | "secret"
                    | "password"
                    | "clientsecret"
            )
        }) {
            return Err(invalid(
                "local MCP authentication requires a credential-free URL",
            ));
        }
        if parsed.scheme() == "http"
            && !match parsed.host() {
                Some(url::Host::Domain("localhost")) => true,
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            }
        {
            return Err(invalid("HTTP/SSE headers require HTTPS or a loopback URL"));
        }
        let target = auth_local::http_target(&self, &url).map_err(local_auth_failure)?;
        let target_json = serde_json::to_string(&target)
            .map_err(|_| local_auth_failure(CredentialFailure::Invalid))?;

        let mut base_headers = Vec::new();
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
            base_headers.push(("authorization".to_owned(), format!("Bearer {token}")));
        }
        for (hname, raw) in self.headers {
            let normalized = reqwest::header::HeaderName::from_bytes(hname.as_bytes())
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
            base_headers.push((normalized.as_str().to_owned(), value));
        }
        base_headers.sort();

        Ok(PendingLocalHttpRelay {
            name: name.to_owned(),
            server_id: id.to_owned(),
            target_json,
            upstream_url: url,
            base_headers,
        })
    }

    fn remote(
        self,
        host: &MountEnv,
        id: &str,
        auth: Option<&LocalAuth<'_>>,
    ) -> Result<McpServerTransport, MountFailure> {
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

        let local_credential = auth
            .map(|auth| {
                if parsed.query_pairs().any(|(name, _)| {
                    let compact = name.to_ascii_lowercase().replace(['-', '_'], "");
                    matches!(
                        compact.as_str(),
                        "accesstoken"
                            | "refreshtoken"
                            | "idtoken"
                            | "apikey"
                            | "apitoken"
                            | "auth"
                            | "authorization"
                            | "bearer"
                            | "token"
                            | "secret"
                            | "password"
                            | "clientsecret"
                    )
                }) {
                    return Err(invalid(
                        "local MCP authentication requires a credential-free URL",
                    ));
                }
                let target = auth_local::http_target(&self, &url).map_err(local_auth_failure)?;
                auth.resolve(id, &target, &self.transport)
            })
            .transpose()?;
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
        if let Some(Credential::Remote {
            headers: local_headers,
            bearer_token,
        }) = local_credential
        {
            let mut normalized = BTreeMap::new();
            for (name, value) in local_headers {
                let name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                    .map_err(|_| local_auth_failure(CredentialFailure::Invalid))?;
                if reqwest::header::HeaderValue::from_str(&value).is_err() {
                    return Err(local_auth_failure(CredentialFailure::Invalid));
                }
                normalized.insert(name.as_str().to_owned(), value);
            }
            if let Some(token) = bearer_token {
                if token.is_empty() || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
                    return Err(local_auth_failure(CredentialFailure::Invalid));
                }
                normalized.insert("authorization".to_owned(), format!("Bearer {token}"));
            }
            headers.retain(|header| !normalized.contains_key(&header.name.to_ascii_lowercase()));
            headers.extend(
                normalized
                    .into_iter()
                    .map(|(name, value)| McpHttpHeader { name, value }),
            );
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

/// Caller evidence for opening the synced workspace MCP catalog.
#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) enum McpWorkspaceBinding {
    #[default]
    Unverified,
    Plaintext,
    VerifiedEncrypted(String),
    EncryptedWithoutBinding,
    Blocked(&'static str),
}

pub(crate) type McpWorkspaceTrust = Arc<dyn Fn(&WorkspaceId, &str) -> bool + Send + Sync>;

pub(crate) struct McpTurnAdmission {
    pub(crate) engine: Arc<dyn EnginePort>,
    pub(crate) was_encrypted: bool,
    pub(crate) trust: Option<McpWorkspaceTrust>,
    pub(crate) turn_verified: bool,
}

impl McpTurnAdmission {
    pub(crate) fn binding(&self, workspace: &WorkspaceId) -> McpWorkspaceBinding {
        match self.engine.read_workspace_security_mode(workspace) {
            Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                if !self
                    .trust
                    .as_ref()
                    .is_some_and(|trust| trust(workspace, &genesis_hash))
                {
                    return McpWorkspaceBinding::Blocked(
                        "workspace E2EE binding is unverified, locked or conflicts with its retained identity",
                    );
                }
                if self.turn_verified {
                    McpWorkspaceBinding::VerifiedEncrypted(genesis_hash)
                } else {
                    McpWorkspaceBinding::EncryptedWithoutBinding
                }
            }
            Ok(WorkspaceSecurityMode::Plaintext) if self.was_encrypted => {
                McpWorkspaceBinding::Blocked(
                    "workspace security mode conflicts with its retained encrypted mode",
                )
            }
            Ok(WorkspaceSecurityMode::Plaintext) => McpWorkspaceBinding::Plaintext,
            Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
                McpWorkspaceBinding::Blocked("workspace security mode is unavailable")
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct McpMountContext<'a> {
    pub(crate) binding: McpWorkspaceBinding,
    pub(crate) auth: Option<LocalAuth<'a>>,
}

/// Refuses shared content the machine owner has not approved. An unreadable approval store counts
/// as not approved.
pub(crate) fn require_owner_approval(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    item: &lody_core::execution_approval::ExecutionApprovalItem,
) -> Result<(), String> {
    let withhold = |reason: &dyn std::fmt::Display| {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            server_id = %item.id,
            reason = %reason,
            "execution approval store unavailable; withholding stdio MCP server"
        );
        false
    };
    let approved = match serde_json::to_value(item) {
        Ok(item) => data_plane
            .check_shared_execution_approved(workspace_id, item)
            .unwrap_or_else(|err| withhold(&err)),
        Err(err) => withhold(&err),
    };
    if approved {
        Ok(())
    } else {
        Err(lody_core::execution_approval::needs_owner_approval(
            item,
            &local_hostname(),
        ))
    }
}

fn local_hostname() -> String {
    sysinfo::System::host_name()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "this machine".to_owned())
}

#[allow(dead_code, reason = "used by the mcp_mounts_auth integration test")]
pub(crate) fn load_external_mcp(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: &[String],
    host: &MountEnv,
    context: &McpMountContext<'_>,
) -> Vec<McpServerMount> {
    load_external_mcp_entries(
        data_plane,
        workspace_id,
        session_id,
        selected,
        host,
        context,
        false,
    )
    .into_iter()
    .filter_map(|entry| match entry {
        ResolvedCatalogEntry::Direct(mount) => Some(mount),
        ResolvedCatalogEntry::PendingRelay(_) => None,
    })
    .collect()
}

fn load_external_mcp_entries(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: &[String],
    host: &MountEnv,
    context: &McpMountContext<'_>,
    use_http_relay: bool,
) -> Vec<ResolvedCatalogEntry> {
    let mode = data_plane.workspace_bundle_security_mode(workspace_id);
    let requires_approval = !matches!(mode, Ok(WorkspaceSecurityMode::Plaintext));
    let reason = match (&context.binding, mode) {
        (McpWorkspaceBinding::Blocked(reason), _) => Some(*reason),
        (McpWorkspaceBinding::EncryptedWithoutBinding, _) => {
            Some("encrypted MCP selection has no verified binding to the executing turn")
        }
        (
            McpWorkspaceBinding::VerifiedEncrypted(expected),
            Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }),
        ) if expected == &genesis_hash => None,
        (McpWorkspaceBinding::VerifiedEncrypted(_), _) => {
            Some("workspace MCP security mode or genesis conflicts with the verified E2EE binding")
        }
        (
            McpWorkspaceBinding::Plaintext | McpWorkspaceBinding::Unverified,
            Ok(WorkspaceSecurityMode::Plaintext),
        ) => None,
        (_, Ok(WorkspaceSecurityMode::Encrypted { .. })) => {
            Some("encrypted MCP selection has no verified binding to the executing turn")
        }
        (_, Ok(WorkspaceSecurityMode::Unknown) | Err(_)) => {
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
    let mut entries = Vec::new();
    for id in selected.iter().map(|id| id.trim()) {
        if id.is_empty() || id.starts_with("plugin:") || !ids.insert(id) {
            continue;
        }
        let mut name = id.to_owned();
        let entry = data_plane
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
                if requires_approval
                    && server.transport == "stdio"
                    && server.connection.transport == "stdio"
                    && !server.name.trim().is_empty()
                    && let Some(command) = server
                        .connection
                        .command
                        .as_deref()
                        .filter(|cmd| !cmd.trim().is_empty())
                {
                    let item = lody_core::execution_approval::stdio_approval_item(
                        id,
                        command,
                        &server.connection.args,
                        &server.connection.env,
                        server.connection.env_passthrough.as_deref().unwrap_or(&[]),
                    );
                    require_owner_approval(data_plane, workspace_id, &item)
                        .map_err(MountFailure::NeedsOwnerApproval)?;
                }
                server.into_mount(id, host, context.auth.as_ref(), use_http_relay)
            })
            .and_then(|entry| {
                let entry_name = match &entry {
                    ResolvedCatalogEntry::Direct(m) => m.name.as_str(),
                    ResolvedCatalogEntry::PendingRelay(p) => p.name.as_str(),
                };
                if names.insert(entry_name.to_ascii_lowercase()) {
                    Ok(entry)
                } else {
                    Err(invalid("server name is reserved or already in use"))
                }
            });
        match entry {
            Ok(entry) => entries.push(entry),
            Err(reason) => log_mount_failure(workspace_id, session_id, id, &name, &reason),
        }
    }
    entries
}

#[cfg(test)]
#[allow(dead_code, reason = "used by the mcp_mounts_auth integration test")]
pub(crate) async fn resolve_external_mcp(
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: Vec<String>,
) -> Vec<McpServerMount> {
    resolve_external_mcp_for_turn(
        data_plane,
        workspace_id,
        session_id,
        selected,
        Default::default(),
    )
    .await
}

pub(crate) struct McpMachineAccount {
    pub(crate) machine: MachineId,
    pub(crate) requester: UserId,
    pub(crate) backend: Arc<dyn BackendPort>,
    pub(crate) clock: Arc<dyn ClockPort>,
    pub(crate) data_dir: Option<PathBuf>,
    pub(crate) http_relay: Option<HttpRelayPreparer>,
}

#[derive(Default)]
pub(crate) struct McpTurnContext {
    pub(crate) admission: Option<McpTurnAdmission>,
    pub(crate) machine_account: Option<McpMachineAccount>,
}

#[cfg(test)]
#[allow(dead_code, reason = "used by the mcp_mounts_auth integration test")]
impl McpTurnContext {
    #[allow(dead_code)]
    pub(crate) fn for_synced_turn(
        engine: Arc<dyn EnginePort>,
        was_encrypted: bool,
        trust: Option<McpWorkspaceTrust>,
    ) -> Self {
        Self::for_synced_turn_verified(engine, was_encrypted, trust, false)
    }

    pub(crate) fn for_synced_turn_verified(
        engine: Arc<dyn EnginePort>,
        was_encrypted: bool,
        trust: Option<McpWorkspaceTrust>,
        turn_verified: bool,
    ) -> Self {
        Self {
            admission: Some(McpTurnAdmission {
                engine,
                was_encrypted,
                trust,
                turn_verified,
            }),
            machine_account: None,
        }
    }
}

#[cfg(test)]
#[allow(dead_code, reason = "used by the mcp_mounts_auth integration test")]
pub(crate) async fn resolve_external_mcp_for_turn(
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: Vec<String>,
    context: McpTurnContext,
) -> Vec<McpServerMount> {
    resolve_external_mcp_for_turn_with_leases(
        data_plane,
        workspace_id,
        session_id,
        selected,
        context,
    )
    .await
    .mounts
}

pub(crate) async fn resolve_external_mcp_for_turn_with_leases(
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    selected: Vec<String>,
    context: McpTurnContext,
) -> ResolvedExternalMcp {
    if selected.is_empty() {
        return ResolvedExternalMcp::default();
    }
    let Some(data_plane) = data_plane else {
        lody_telemetry::tracing::warn!(session_id = %session_id.0, "selected MCP servers require a workspace catalog");
        return ResolvedExternalMcp::default();
    };
    let ws = workspace_id.clone();
    let sid = session_id.clone();
    let dp_for_load = Arc::clone(&data_plane);
    let has_http_relay = context
        .machine_account
        .as_ref()
        .is_some_and(|a| a.http_relay.is_some());
    let relay_preparer = context
        .machine_account
        .as_ref()
        .and_then(|a| a.http_relay.as_ref().map(Arc::clone));
    let requester_for_relay = context
        .machine_account
        .as_ref()
        .map(|a| a.requester.clone());
    let admission_for_recheck = context.admission.as_ref().map(|a| McpTurnAdmission {
        engine: Arc::clone(&a.engine),
        was_encrypted: a.was_encrypted,
        trust: a.trust.clone(),
        turn_verified: a.turn_verified,
    });

    let loaded =
        match tokio::task::spawn_blocking(move || {
            let (host, host_data_dir) = match HostEnv::from_process() {
                Ok(host) => {
                    let data_dir = host.data_dir.clone();
                    (MountEnv(host.automation_command_env()), Some(data_dir))
                }
                Err(_) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws.0,
                        session_id = %sid.0,
                        "could not read daemon environment for external MCP servers"
                    );
                    (MountEnv(BTreeMap::new()), None)
                }
            };
            let resolver =
                context
                    .machine_account
                    .as_ref()
                    .map(|account| SystemMcpCredentialResolver {
                        account: &account.requester,
                        backend: account.backend.control_plane(),
                        data_dir: account.data_dir.clone().or_else(|| host_data_dir.clone()),
                        verified: Default::default(),
                    });
            let owner_verified = resolver.as_ref().is_some_and(|r| r.verify_owner().is_ok());
            let now_ms = || {
                context
                    .machine_account
                    .as_ref()
                    .map_or(0, |account| account.clock.now_epoch_ms().0)
            };
            let auth = context.machine_account.as_ref().zip(resolver.as_ref()).map(
                |(account, resolver)| LocalAuth {
                    machine: &account.machine,
                    workspace: &ws,
                    account: &account.requester,
                    now_ms: &now_ms,
                    resolver,
                },
            );
            let binding = context
                .admission
                .as_ref()
                .map_or_else(McpWorkspaceBinding::default, |admission| {
                    admission.binding(&ws)
                });
            let entries = load_external_mcp_entries(
                dp_for_load.as_ref(),
                &ws,
                &sid,
                &selected,
                &host,
                &McpMountContext {
                    binding: binding.clone(),
                    auth,
                },
                has_http_relay,
            );
            (binding, owner_verified, entries)
        })
        .await
        {
            Ok(res) => res,
            Err(_) => {
                lody_telemetry::tracing::warn!("workspace MCP catalog reader stopped unexpectedly");
                return ResolvedExternalMcp::default();
            }
        };

    let (binding, owner_verified, entries) = loaded;
    let session_owner = format!("{}:{}", workspace_id.0, session_id.0);
    let mut mounts = Vec::new();
    let mut relay_leases = Vec::new();

    for entry in entries {
        match entry {
            ResolvedCatalogEntry::Direct(mount) => mounts.push(mount),
            ResolvedCatalogEntry::PendingRelay(pending) => {
                if !owner_verified {
                    log_mount_failure(
                        workspace_id,
                        session_id,
                        &pending.server_id,
                        &pending.name,
                        &MountFailure::LocalAccountUnverified,
                    );
                    continue;
                }
                let (Some(preparer), Some(requester)) =
                    (relay_preparer.as_ref(), requester_for_relay.as_ref())
                else {
                    log_mount_failure(
                        workspace_id,
                        session_id,
                        &pending.server_id,
                        &pending.name,
                        &MountFailure::LocalAccountUnverified,
                    );
                    continue;
                };
                match preparer(
                    session_owner.clone(),
                    workspace_id.clone(),
                    requester.clone(),
                    pending.server_id.clone(),
                    pending.target_json,
                    pending.upstream_url,
                    pending.base_headers,
                )
                .await
                {
                    Ok(prepared) => {
                        mounts.push(McpServerMount {
                            name: pending.name,
                            transport: McpServerTransport::Http {
                                url: prepared.url,
                                bearer_token: None,
                                headers: vec![McpHttpHeader {
                                    name: "Authorization".to_owned(),
                                    value: format!("Bearer {}", prepared.capability),
                                }],
                            },
                        });
                        relay_leases.push(prepared.lease);
                    }
                    Err(reason) => {
                        let failure = match reason {
                            "expired" => CredentialFailure::Expired,
                            "storage_unavailable" | "connection_failed" => {
                                CredentialFailure::Unavailable
                            }
                            _ => CredentialFailure::Missing,
                        };
                        log_mount_failure(
                            workspace_id,
                            session_id,
                            &pending.server_id,
                            &pending.name,
                            &local_auth_failure(failure),
                        );
                    }
                }
            }
        }
    }

    if !mounts.is_empty()
        && matches!(binding, McpWorkspaceBinding::VerifiedEncrypted(_))
        && admission_for_recheck.as_ref().is_some_and(|admission| {
            admission.binding(workspace_id) != binding
                || !matches!(
                    (&binding, data_plane.workspace_bundle_security_mode(workspace_id)),
                    (
                        McpWorkspaceBinding::VerifiedEncrypted(expected),
                        Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }),
                    ) if expected == &genesis_hash
                )
        })
    {
        lody_telemetry::tracing::warn!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            "workspace E2EE binding changed while resolving external MCP servers"
        );
        return ResolvedExternalMcp::default();
    }

    ResolvedExternalMcp {
        mounts,
        relay_leases,
    }
}

pub(crate) fn external_mcp_digest(mounts: &[McpServerMount]) -> String {
    if mounts.is_empty() {
        return "default".to_owned();
    }
    // The resolved configuration can change independently of the selected IDs.
    match serde_json::to_vec(mounts) {
        Ok(bytes) => hex::encode(Sha256::digest(zeroize::Zeroizing::new(bytes))),
        Err(_) => {
            lody_telemetry::tracing::warn!("could not fingerprint external MCP configuration");
            uuid::Uuid::new_v4().to_string()
        }
    }
}
