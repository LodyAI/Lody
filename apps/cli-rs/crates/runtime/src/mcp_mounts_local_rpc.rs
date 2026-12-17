//! Local-only `mcp/authentication` and `mcp/list-tools` Machine RPC, matching the TS
//! `McpAuthenticationLegacy.request` / `listTools` contract.
//!
//! Both methods are same-machine IPC only (`E2eeLocalOnlyMethod`): they are never admitted on
//! the encrypted feature channel. Credentials live only in the OS vault under the key
//! [`credential_key`] derives; the server definition arrives from the caller and is never
//! written anywhere by this module.

use super::super::{CatalogServer, Connection, MountEnv};
use super::{
    CredentialFailure, LocalAuth, LocalMcpCredentialStore, StoredCredential, credential_key,
    http_target_json, stdio_target_json,
};
use lody_ports::{
    MachineId, McpServerTransport, PortError, PortErrorKind, PortResult, UserId, WorkspaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::time::Duration;
use zeroize::{Zeroize, Zeroizing};

/// Caller-independent facts for one local MCP RPC.
pub(crate) struct LocalMcpRpc<'a> {
    pub(crate) machine: &'a MachineId,
    pub(crate) workspace: &'a WorkspaceId,
    /// The machine's authenticated account; `None` fails every credential operation closed.
    pub(crate) owner: Option<&'a UserId>,
    pub(crate) store: &'a dyn LocalMcpCredentialStore,
    pub(crate) host: &'a MountEnv,
    pub(crate) now_ms: &'a dyn Fn() -> u64,
}

const MAX_VALUES: usize = 64;
const MAX_VALUE_CHARS: usize = 16_384;
const MAX_CONFIG_BYTES: usize = 64 * 1024;
const MAX_TOOLS: usize = 2_000;
const MAX_TOOL_PAGES: usize = 100;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(30);
const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[serde(rename = "oauth")]
    OAuth,
    Manual,
}

/// `McpLocalAuthenticationSchema`: local RPC input only, never written to a shared document.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalAuthentication {
    mode: Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    bearer_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
}

impl Drop for LocalAuthentication {
    fn drop(&mut self) {
        for secret in [&mut self.bearer_token, &mut self.client_secret]
            .into_iter()
            .flatten()
        {
            secret.zeroize();
        }
        for values in [&mut self.headers, &mut self.env].into_iter().flatten() {
            values.values_mut().for_each(Zeroize::zeroize);
        }
    }
}

impl LocalAuthentication {
    fn parse(value: &Value) -> PortResult<Self> {
        let parsed: Self = serde_json::from_value(value.clone())
            .map_err(|_| invalid("invalid params.authentication"))?;
        let chars = |text: &str| text.encode_utf16().count();
        let too_long =
            |text: &Option<String>, limit: usize| text.as_deref().is_some_and(|t| chars(t) > limit);
        if too_long(&parsed.bearer_token, MAX_VALUE_CHARS)
            || too_long(&parsed.client_id, 2_048)
            || too_long(&parsed.client_secret, MAX_VALUE_CHARS)
        {
            return Err(invalid("authentication value is too large"));
        }
        for values in [&parsed.headers, &parsed.env].into_iter().flatten() {
            if values.len() > MAX_VALUES
                || values.iter().any(|(key, value)| {
                    key.is_empty() || chars(key) > 256 || chars(value) > MAX_VALUE_CHARS
                })
            {
                return Err(invalid("authentication fields exceed their bounds"));
            }
        }
        let encoded = Zeroizing::new(
            serde_json::to_string(&parsed).map_err(|_| invalid("invalid params.authentication"))?,
        );
        if chars(&encoded) > MAX_CONFIG_BYTES {
            return Err(invalid("authentication configuration is too large"));
        }
        Ok(parsed)
    }
}

/// `McpStoredAuthenticationSchema` as TS writes it for a manual configuration.
#[derive(Serialize)]
struct StoredRecord<'a> {
    target: &'a str,
    settings: &'a LocalAuthentication,
}

/// `McpAuthenticationResultSchema`.
fn result(status: &str, has_credentials: bool, mode: Option<&str>, reason: Option<&str>) -> Value {
    let mut value = json!({
        "type": "mcp/authentication",
        "status": status,
        "hasCredentials": has_credentials,
    });
    if let Some(mode) = mode {
        value["mode"] = json!(mode);
    }
    if let Some(reason) = reason {
        value["reason"] = json!(reason);
    }
    value
}

fn failure(reason: &str) -> Value {
    result("error", false, None, Some(reason))
}

fn reject_unknown_keys(
    object: &Map<String, Value>,
    allowed: &[&str],
    scope: &str,
) -> PortResult<()> {
    match object.keys().find(|key| !allowed.contains(&key.as_str())) {
        Some(key) => Err(invalid(format!("unexpected {scope} field '{key}'"))),
        None => Ok(()),
    }
}

fn shared_reference(value: &str) -> bool {
    super::shared_reference(value)
}

const SECRET_QUERY_KEYS: &[&str] = &[
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "apikey",
    "apitoken",
    "auth",
    "authorization",
    "bearer",
    "token",
    "secret",
    "password",
    "clientsecret",
];

/// A validated, credential-free server definition (`assertPublicMcpServer`).
struct PublicServer {
    id: String,
    local: bool,
    catalog: CatalogServer,
}

impl PublicServer {
    fn parse(value: Option<&Value>) -> PortResult<Self> {
        let object = value
            .and_then(Value::as_object)
            .ok_or_else(|| invalid("missing params.server"))?;
        reject_unknown_keys(
            object,
            &[
                "id",
                "name",
                "transport",
                "createdAt",
                "updatedAt",
                "description",
                "createdBy",
                "enabledByDefault",
                "connection",
            ],
            "server",
        )?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| invalid("missing params.server.id"))?
            .to_owned();
        let connection = object
            .get("connection")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid("MCP connection configuration is incomplete"))?;
        let http = connection.get("transport").and_then(Value::as_str) == Some("http");
        reject_unknown_keys(
            connection,
            if http {
                &[
                    "transport",
                    "authentication",
                    "url",
                    "bearerToken",
                    "headers",
                ]
            } else {
                &[
                    "transport",
                    "authentication",
                    "command",
                    "args",
                    "env",
                    "envPassthrough",
                ]
            },
            "connection",
        )?;
        let catalog: CatalogServer = serde_json::from_value(Value::Object(object.clone()))
            .map_err(|_| invalid("MCP connection configuration is incomplete"))?;
        let literal = |values: &BTreeMap<String, String>| {
            values.values().any(|value| !shared_reference(value))
        };
        let conn = &catalog.connection;
        if conn
            .bearer_token
            .as_deref()
            .is_some_and(|token| !shared_reference(token))
            || literal(&conn.headers)
            || literal(&conn.env)
        {
            return Err(invalid(
                "MCP credentials must be configured on the local machine, or referenced with ${VAR}",
            ));
        }
        if let Some(raw) = conn.url.as_deref()
            && let Ok(url) = reqwest::Url::parse(raw)
            && (!url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || url.query_pairs().any(|(name, _)| {
                    let compact = name.to_ascii_lowercase().replace(['-', '_'], "");
                    SECRET_QUERY_KEYS.contains(&compact.as_str())
                }))
        {
            return Err(invalid(
                "MCP URLs must not contain credentials. Configure authentication on the local machine",
            ));
        }
        let local = connection.get("authentication").and_then(Value::as_str) == Some("local");
        Ok(Self { id, local, catalog })
    }

    /// The expanded identity string TS binds a stored credential to.
    fn target(&self, host: &MountEnv) -> PortResult<String> {
        let conn: &Connection = &self.catalog.connection;
        let target = match conn.transport.as_str() {
            "http" => {
                let url = conn
                    .url
                    .as_deref()
                    .ok_or_else(|| invalid("missing HTTP URL"))
                    .and_then(|raw| {
                        host.expand(raw, "url")
                            .map_err(|err| invalid(err.to_string()))
                    })?;
                http_target_json(conn, &url)
            }
            "stdio" => {
                let command = conn
                    .command
                    .as_deref()
                    .ok_or_else(|| invalid("missing stdio command"))
                    .and_then(|raw| {
                        host.expand(raw, "command")
                            .map_err(|err| invalid(err.to_string()))
                    })?;
                let args = conn
                    .args
                    .iter()
                    .map(|arg| {
                        host.expand(arg, "args")
                            .map_err(|err| invalid(err.to_string()))
                    })
                    .collect::<PortResult<Vec<_>>>()?;
                stdio_target_json(conn, &command, &args)
            }
            _ => return Err(invalid("unsupported MCP transport")),
        };
        target.map_err(|_| invalid("MCP connection configuration is incomplete"))
    }
}

impl LocalMcpRpc<'_> {
    /// Fail closed unless `requester` is this machine's authenticated account.
    fn verified_account(&self, requester: &str) -> PortResult<&UserId> {
        match self.owner {
            Some(owner) if owner.0 == requester => Ok(owner),
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "MCP authentication account mismatch",
            )),
        }
    }

    fn key(&self, account: &UserId, server: &PublicServer) -> PortResult<String> {
        credential_key(self.machine, self.workspace, account, &server.id)
            .map_err(|_| invalid("invalid MCP server id"))
    }

    /// `mcp/authentication` parameters and result, exactly as TS validates and answers them.
    pub(crate) fn authentication(&self, params: &Value) -> PortResult<Value> {
        let object = params
            .as_object()
            .ok_or_else(|| invalid("params must be a JSON object"))?;
        let action = object
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("missing params.action"))?;
        if action == "complete" {
            reject_unknown_keys(
                object,
                &[
                    "server",
                    "requesterUserId",
                    "action",
                    "attemptId",
                    "callbackUrl",
                ],
                "params",
            )?;
            for (key, limit) in [("attemptId", 128), ("callbackUrl", 16_384)] {
                if !object
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty() && value.chars().count() <= limit)
                {
                    return Err(invalid(format!("invalid params.{key}")));
                }
            }
        } else {
            if !matches!(
                action,
                "status" | "configure" | "authorize" | "cancel" | "signout"
            ) {
                return Err(invalid("invalid params.action"));
            }
            reject_unknown_keys(
                object,
                &[
                    "server",
                    "requesterUserId",
                    "action",
                    "authentication",
                    "attemptId",
                ],
                "params",
            )?;
            if object
                .get("attemptId")
                .is_some_and(|value| value.as_str().is_none_or(|id| id.chars().count() > 128))
            {
                return Err(invalid("invalid params.attemptId"));
            }
        }
        let requester = object
            .get("requesterUserId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| invalid("missing params.requesterUserId"))?;
        let settings = object
            .get("authentication")
            .map(LocalAuthentication::parse)
            .transpose()?;
        let account = self.verified_account(requester)?;
        let server = PublicServer::parse(object.get("server"))?;
        let target = server.target(self.host)?;
        let key = self.key(account, &server)?;
        let answer = match action {
            "status" | "cancel" => self.status(&server, &key, &target),
            "configure" => match settings {
                Some(settings) if server.local && settings.mode == Mode::Manual => {
                    serde_json::to_vec(&StoredRecord {
                        target: &target,
                        settings: &settings,
                    })
                    .map(Zeroizing::new)
                    .map_err(|_| CredentialFailure::Invalid)
                    .and_then(|record| self.store.write(&key, &record))
                    .and_then(|()| self.status(&server, &key, &target))
                }
                // OAuth sign-in needs the browser relay, which this daemon does not run.
                _ => Ok(failure("unsupported")),
            },
            "signout" => self
                .store
                .remove(&key)
                .map(|()| result("required", false, None, None)),
            // No OAuth attempt can be waiting on this daemon.
            "complete" => Ok(failure("cancelled")),
            _ => Ok(failure("unsupported")),
        };
        Ok(answer.unwrap_or_else(|_| failure("storage_unavailable")))
    }

    fn status(
        &self,
        server: &PublicServer,
        key: &str,
        target: &str,
    ) -> Result<Value, CredentialFailure> {
        if !server.local {
            return Ok(result("unknown", false, None, None));
        }
        let Some(raw) = self.store.read(key)? else {
            return Ok(result("required", false, None, None));
        };
        let record: StoredCredential =
            serde_json::from_slice(&raw).map_err(|_| CredentialFailure::Invalid)?;
        if record.target != target {
            return Ok(result("required", false, None, None));
        }
        let settings = &record.settings;
        let (has_credentials, mode) = match settings.mode {
            super::AuthMode::OAuth => (record.tokens.is_some(), "oauth"),
            super::AuthMode::Manual => (
                settings
                    .bearer_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty())
                    || !settings.headers.is_empty()
                    || !settings.env.is_empty(),
                "manual",
            ),
        };
        Ok(result(
            if has_credentials {
                "authorized"
            } else {
                "required"
            },
            has_credentials,
            Some(mode),
            None,
        ))
    }

    /// Resolve the HTTP endpoint and headers `mcp/list-tools` connects with.
    pub(crate) fn list_tools_target(
        &self,
        params: &Value,
    ) -> PortResult<(String, Vec<(String, String)>)> {
        let object = params
            .as_object()
            .ok_or_else(|| invalid("params must be a JSON object"))?;
        reject_unknown_keys(object, &["server", "requesterUserId"], "params")?;
        let requester = match object.get("requesterUserId") {
            None => None,
            Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
            Some(_) => return Err(invalid("invalid params.requesterUserId")),
        };
        let server = PublicServer::parse(object.get("server"))?;
        let account = requester.map(|id| self.verified_account(id)).transpose()?;
        if server.catalog.connection.transport != "http" {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "MCP tool discovery supports HTTP servers on this daemon",
            ));
        }
        let auth = account.map(|account| LocalAuth {
            machine: self.machine,
            workspace: self.workspace,
            account,
            now_ms: self.now_ms,
            resolver: self.store,
        });
        let id = server.id.clone();
        let mount = server
            .catalog
            .into_mount(&id, self.host, auth.as_ref().filter(|_| server.local))
            .map_err(|err| PortError::new(PortErrorKind::Unavailable, err.to_string()))?;
        match mount.transport {
            McpServerTransport::Http { url, headers, .. } => Ok((
                url,
                headers.into_iter().map(|h| (h.name, h.value)).collect(),
            )),
            _ => Err(invalid("unsupported MCP transport")),
        }
    }
}

/// `tools/list` over MCP Streamable HTTP, bounded like TS `listMcpTools`.
/// Upstream errors are redacted: they may echo credential-bearing URLs or headers.
pub(crate) async fn list_http_tools(url: &str, headers: &[(String, String)]) -> PortResult<Value> {
    let discovery_failed =
        || PortError::new(PortErrorKind::Unavailable, "MCP tool discovery failed");
    tokio::time::timeout(DISCOVERY_TIMEOUT, discover(url, headers))
        .await
        .map_err(|_| discovery_failed())?
        .map_err(|()| discovery_failed())
}

struct Session<'a> {
    client: reqwest::Client,
    url: &'a str,
    headers: reqwest::header::HeaderMap,
    session_id: Option<reqwest::header::HeaderValue>,
    next_id: u64,
}

impl Session<'_> {
    async fn post(&mut self, method: &str, params: Value, notification: bool) -> Result<Value, ()> {
        let mut body = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        let id = self.next_id;
        if !notification {
            body["id"] = json!(id);
            self.next_id += 1;
        }
        let mut request = self
            .client
            .post(self.url)
            .headers(self.headers.clone())
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&body).map_err(|_| ())?);
        if let Some(session) = &self.session_id {
            request = request.header("mcp-session-id", session.clone());
        }
        let mut response = request.send().await.map_err(|_| ())?;
        if !response.status().is_success() {
            return Err(());
        }
        if let Some(session) = response.headers().get("mcp-session-id") {
            self.session_id = Some(session.clone());
        }
        if notification {
            return Ok(Value::Null);
        }
        let event_stream = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/event-stream"));
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
            if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(());
            }
            bytes.extend_from_slice(&chunk);
            if event_stream && let Some(reply) = sse_reply(&bytes, id) {
                return reply;
            }
        }
        if event_stream {
            return sse_reply(&bytes, id).unwrap_or(Err(()));
        }
        rpc_result(serde_json::from_slice(&bytes).map_err(|_| ())?, id)
    }
}

fn rpc_result(message: Value, id: u64) -> Result<Value, ()> {
    if message.get("id").and_then(Value::as_u64) != Some(id) {
        return Err(());
    }
    message.get("result").cloned().ok_or(())
}

/// The reply to `id` among complete `data:` events, if one has arrived.
fn sse_reply(bytes: &[u8], id: u64) -> Option<Result<Value, ()>> {
    let text = std::str::from_utf8(bytes).ok()?;
    let complete = &text[..text.rfind("\n\n")? + 2];
    complete
        .replace("\r\n", "\n")
        .split("\n\n")
        .filter_map(|event| {
            let data = event
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(|line| line.strip_prefix(' ').unwrap_or(line))
                .collect::<Vec<_>>()
                .join("\n");
            serde_json::from_str::<Value>(&data).ok()
        })
        .find(|message| message.get("id").and_then(Value::as_u64) == Some(id))
        .map(|message| rpc_result(message, id))
}

async fn discover(url: &str, headers: &[(String, String)]) -> Result<Value, ()> {
    let parsed = reqwest::Url::parse(url).map_err(|_| ())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(());
    }
    let mut header_map = reqwest::header::HeaderMap::new();
    for (name, value) in headers {
        let name = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|_| ())?;
        let mut value = reqwest::header::HeaderValue::from_str(value).map_err(|_| ())?;
        value.set_sensitive(true);
        header_map.insert(name, value);
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|_| ())?;
    let mut session = Session {
        client,
        url,
        headers: header_map,
        session_id: None,
        next_id: 1,
    };
    let initialized = session
        .post(
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "lody-settings", "version": env!("CARGO_PKG_VERSION") },
            }),
            false,
        )
        .await?;
    if let Some(version) = initialized
        .get("protocolVersion")
        .and_then(Value::as_str)
        .and_then(|version| reqwest::header::HeaderValue::from_str(version).ok())
    {
        session.headers.insert("mcp-protocol-version", version);
    }
    session
        .post("notifications/initialized", json!({}), true)
        .await?;
    let mut tools: Vec<(String, Option<String>)> = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_TOOL_PAGES {
        let params = cursor
            .take()
            .map_or_else(|| json!({}), |cursor| json!({ "cursor": cursor }));
        let page = session.post("tools/list", params, false).await?;
        for tool in page.get("tools").and_then(Value::as_array).ok_or(())? {
            let name = tool.get("name").and_then(Value::as_str).ok_or(())?;
            let description = tool
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_owned);
            match tools.iter_mut().find(|(known, _)| known == name) {
                Some(entry) => entry.1 = description,
                None => tools.push((name.to_owned(), description)),
            }
            if tools.len() > MAX_TOOLS {
                return Err(());
            }
        }
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    if cursor.is_some() {
        return Err(());
    }
    Ok(json!({
        "type": "mcp/tools",
        "tools": tools
            .into_iter()
            .map(|(name, description)| match description {
                Some(description) => json!({ "name": name, "description": description }),
                None => json!({ "name": name }),
            })
            .collect::<Vec<_>>(),
    }))
}
