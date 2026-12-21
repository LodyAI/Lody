use axum::extract::{ConnectInfo, DefaultBodyLimit, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, AutomationActivityCursor,
    AutomationRegistrationInput, AutomationRunInput, IdGeneratorPort, MachineId,
    McpHttpEndpointConfig, PortError, PortErrorKind, PortResult, PreviewCandidateRecord,
    ScheduleEditPatch, SessionId, TurnId, VerifiedPrincipal, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[path = "mcp_feedback.rs"]
mod mcp_feedback;
#[path = "mcp_simulator_preview.rs"]
mod mcp_simulator_preview;
#[path = "mcp_today.rs"]
mod mcp_today;
#[path = "mcp_upload.rs"]
mod mcp_upload;

pub const MCP_HTTP_SESSION_ID_HEADER: &str = "x-lody-mcp-session-id";
pub const MCP_HTTP_WORKSPACE_ID_HEADER: &str = "x-lody-mcp-workspace-id";
pub const MCP_HTTP_MACHINE_ID_HEADER: &str = "x-lody-mcp-machine-id";
pub const MCP_HTTP_WORKDIR_B64_HEADER: &str = "x-lody-mcp-workdir-b64";

pub struct McpDispatcher {
    service: Arc<dyn ApplicationService>,
    version: String,
}

impl McpDispatcher {
    pub fn new(service: Arc<dyn ApplicationService>, version: &str) -> Self {
        Self {
            service,
            version: version.to_string(),
        }
    }

    pub async fn dispatch_jsonrpc(&self, ctx: &McpRequestContext, parsed: Value) -> Option<Value> {
        let principal = VerifiedPrincipal::AgentSession {
            workspace_id: ctx.workspace_id.clone(),
            session_id: ctx.session_id.clone(),
            machine_id: MachineId(ctx.machine_id.clone()),
            account_id: None,
        };
        self.dispatch_jsonrpc_with_principal(ctx, &principal, parsed)
            .await
    }

    pub async fn dispatch_jsonrpc_with_principal(
        &self,
        ctx: &McpRequestContext,
        principal: &VerifiedPrincipal,
        parsed: Value,
    ) -> Option<Value> {
        if let Some(batch) = parsed.as_array() {
            let mut replies = Vec::new();
            for item in batch {
                if let Some(r) = process_single_jsonrpc(self, ctx, principal, item.clone()).await {
                    replies.push(r);
                }
            }
            if replies.is_empty() {
                return None;
            }
            return Some(Value::Array(replies));
        }
        process_single_jsonrpc(self, ctx, principal, parsed).await
    }

    /// Built-in MCP tool definitions advertised by `tools/list` (principal-independent).
    pub fn tool_definitions(&self) -> &'static [Value] {
        builtin_tool_definitions()
    }

    /// Whether `name` is one of the built-in tools advertised by `tools/list`.
    pub fn is_builtin_tool(&self, name: &str) -> bool {
        builtin_tool_definitions()
            .iter()
            .any(|t| t.get("name").and_then(Value::as_str) == Some(name))
    }

    /// Executes a built-in tool directly and returns the MCP `tools/call` result object.
    pub async fn call_tool(
        &self,
        ctx: &McpRequestContext,
        principal: &VerifiedPrincipal,
        name: &str,
        args: &Value,
    ) -> Value {
        execute_tool_call(self, ctx, principal, name, args).await
    }
}

fn builtin_tool_definitions() -> &'static [Value] {
    static DEFS: std::sync::LazyLock<Vec<Value>> =
        std::sync::LazyLock::new(|| match builtin_mcp_tool_definitions() {
            Value::Array(items) => items,
            _ => Vec::new(),
        });
    &DEFS
}

/// Verified identity and workspace/session/turn scope bound to a minted MCP HTTP bearer token.
#[derive(Debug, Clone)]
pub struct McpHttpTokenScope {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub turn_id: Option<TurnId>,
    pub principal: VerifiedPrincipal,
    pub machine_id: String,
    pub workdir: String,
}

#[derive(Debug, Clone)]
struct RegisteredMcpToken {
    raw_token: String,
    scope: McpHttpTokenScope,
}

/// Registry of per-session / per-turn scoped MCP HTTP bearer tokens (`X-02`).
#[derive(Default)]
pub struct McpHttpTokenRegistry {
    tokens: Mutex<HashMap<[u8; 32], RegisteredMcpToken>>,
    bound_sessions: Mutex<HashSet<(WorkspaceId, SessionId)>>,
}

impl McpHttpTokenRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Mints and registers a scoped bearer token bound to `(workspace_id, session_id, turn_id, principal)`.
    pub fn mint_scoped_token(&self, ids: &dyn IdGeneratorPort, scope: McpHttpTokenScope) -> String {
        let raw_token = format!("mcp_{}", ids.next_secret_hex());
        let key = sha256_token_key(&raw_token);
        let session_key = (scope.workspace_id.clone(), scope.session_id.clone());
        self.tokens.lock().insert(
            key,
            RegisteredMcpToken {
                raw_token: raw_token.clone(),
                scope,
            },
        );
        self.bound_sessions.lock().insert(session_key);
        raw_token
    }

    /// Resolves a presented bearer token into its registered [`McpHttpTokenScope`].
    pub fn resolve_token(&self, presented: &str) -> Option<McpHttpTokenScope> {
        let key = sha256_token_key(presented);
        let guard = self.tokens.lock();
        let entry = guard.get(&key)?;
        if !timing_safe_token_equal(presented, &entry.raw_token) {
            return None;
        }
        Some(entry.scope.clone())
    }

    /// Revokes a specific scoped token.
    pub fn revoke_token(&self, token: &str) -> bool {
        let key = sha256_token_key(token);
        self.tokens.lock().remove(&key).is_some()
    }

    /// Returns `true` when `(workspace_id, session_id)` has registered scoped tokens.
    pub fn has_scoped_token_for_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> bool {
        self.bound_sessions
            .lock()
            .contains(&(workspace_id.clone(), session_id.clone()))
    }
}

fn sha256_token_key(raw: &str) -> [u8; 32] {
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

struct McpHttpServerState {
    dispatcher: Arc<McpDispatcher>,
    server_machine_id: String,
    legacy_token: Option<String>,
    token_registry: Arc<McpHttpTokenRegistry>,
}

#[derive(Debug, Clone)]
pub struct McpRequestContext {
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    pub machine_id: String,
    pub workdir: String,
    pub source_turn_id: Option<TurnId>,
}

pub fn timing_safe_token_equal(provided: &str, expected: &str) -> bool {
    let a = Sha256::digest(provided.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    bool::from(a.ct_eq(&b))
}

pub fn ip_to_proc_net_hexes(addr: IpAddr) -> Vec<String> {
    match addr {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            let v4_le = format!(
                "{:02X}{:02X}{:02X}{:02X}",
                octets[3], octets[2], octets[1], octets[0]
            );
            let mapped_v6 = format!("0000000000000000FFFF0000{v4_le}");
            vec![v4_le, mapped_v6]
        }
        IpAddr::V6(v6) => {
            let octets = v6.octets();
            let mut out = String::with_capacity(32);
            for chunk in octets.as_chunks::<4>().0 {
                lody_telemetry::ResultObserveExt::log_trace_if_err(
                    write!(
                        out,
                        "{:02X}{:02X}{:02X}{:02X}",
                        chunk[3], chunk[2], chunk[1], chunk[0]
                    ),
                    "mcp_http.format_proc_net_ipv6",
                );
            }
            if let Some(v4) = v6.to_ipv4_mapped() {
                let o4 = v4.octets();
                let v4_hex = format!("{:02X}{:02X}{:02X}{:02X}", o4[3], o4[2], o4[1], o4[0]);
                return vec![out, v4_hex];
            }
            vec![out]
        }
    }
}

fn proc_addr_matches(proc_addr: &str, allowed_hexes: &[String], expected_port: u16) -> bool {
    let Some((hex_ip, hex_port)) = proc_addr.rsplit_once(':') else {
        return false;
    };
    let Ok(parsed_port) = u16::from_str_radix(hex_port, 16) else {
        return false;
    };
    if parsed_port != expected_port {
        return false;
    }
    allowed_hexes
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(hex_ip))
}

pub fn find_peer_uid_in_proc_net_tcp(
    content: &str,
    peer_addr: IpAddr,
    peer_port: u16,
    server_addr: IpAddr,
    server_port: u16,
) -> Option<u32> {
    let peer_hexes = ip_to_proc_net_hexes(peer_addr);
    let server_hexes = ip_to_proc_net_hexes(server_addr);
    for line in content.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() <= 7 {
            continue;
        }
        if fields[3] != "01" {
            continue;
        }
        if !proc_addr_matches(fields[1], &peer_hexes, peer_port) {
            continue;
        }
        if !proc_addr_matches(fields[2], &server_hexes, server_port) {
            continue;
        }
        if let Ok(uid) = fields[7].parse::<u32>() {
            return Some(uid);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn verify_linux_loopback_peer_uid(peer: SocketAddr, server: SocketAddr) -> bool {
    let Ok(status_raw) = std::fs::read_to_string("/proc/self/status") else {
        return false;
    };
    let Some(my_uid) = status_raw.lines().find_map(|line| {
        let rest = line.strip_prefix("Uid:")?;
        rest.split_whitespace().next()?.parse::<u32>().ok()
    }) else {
        return false;
    };
    for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(content) = std::fs::read_to_string(table) else {
            continue;
        };
        if let Some(peer_uid) = find_peer_uid_in_proc_net_tcp(
            &content,
            peer.ip(),
            peer.port(),
            server.ip(),
            server.port(),
        ) {
            return peer_uid == my_uid;
        }
    }
    false
}

fn single_header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn decode_workdir_b64(encoded: &str) -> Option<String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .or_else(|_| URL_SAFE.decode(encoded))
        .ok()?;
    let decoded = String::from_utf8(bytes).ok()?;
    (!decoded.is_empty() && !decoded.contains('\0')).then_some(decoded)
}

pub fn encode_mcp_context_headers(ctx: &McpRequestContext) -> Vec<(String, String)> {
    let workdir_b64 = URL_SAFE_NO_PAD.encode(ctx.workdir.as_bytes());
    vec![
        (
            MCP_HTTP_SESSION_ID_HEADER.to_string(),
            ctx.session_id.0.clone(),
        ),
        (
            MCP_HTTP_WORKSPACE_ID_HEADER.to_string(),
            ctx.workspace_id.0.clone(),
        ),
        (
            MCP_HTTP_MACHINE_ID_HEADER.to_string(),
            ctx.machine_id.clone(),
        ),
        (MCP_HTTP_WORKDIR_B64_HEADER.to_string(), workdir_b64),
    ]
}

pub fn parse_mcp_context_headers(headers: &HeaderMap) -> Option<McpRequestContext> {
    let session_raw = single_header(headers, MCP_HTTP_SESSION_ID_HEADER)?;
    let workspace_raw = single_header(headers, MCP_HTTP_WORKSPACE_ID_HEADER)?;
    let machine_raw = single_header(headers, MCP_HTTP_MACHINE_ID_HEADER)?;
    let workdir_b64 = single_header(headers, MCP_HTTP_WORKDIR_B64_HEADER)?;
    let workdir = decode_workdir_b64(workdir_b64)?;

    Some(McpRequestContext {
        session_id: SessionId(session_raw.to_string()),
        workspace_id: WorkspaceId(workspace_raw.to_string()),
        machine_id: machine_raw.to_string(),
        workdir,
        source_turn_id: None,
    })
}

fn jsonrpc_http_error(
    status: StatusCode,
    code: i32,
    message: &str,
    allow_post_only: bool,
) -> Response {
    let body = json!({
        "jsonrpc": "2.0",
        "error": { "code": code, "message": message },
        "id": Value::Null,
    });
    if allow_post_only {
        (
            status,
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::ALLOW, "POST"),
            ],
            body.to_string(),
        )
            .into_response()
    } else {
        (
            status,
            [(header::CONTENT_TYPE, "application/json")],
            body.to_string(),
        )
            .into_response()
    }
}

/// Refresh static entries with mcp-contract-parity.test.mts --print-tools.
fn builtin_mcp_tool_definitions() -> Value {
    let mut upload = mcp_upload::upload_tool_definition();
    let fields = &mut upload["inputSchema"]["properties"];
    fields["kind"]["description"] = json!("images: shown inline. files: downloadable attachments.");
    fields["paths"]["description"] =
        json!("Absolute or session-workspace-relative paths; images max 8, files max 8.");
    let mut today = mcp_today::today_tool_definition();
    let mut edit = mcp_today::today_edit_tool_definition();
    for (tool, actions) in [
        (
            &mut today,
            "read{date?,member?,under?,depth?,limit?,timeZone?} | list | search{query?,todo?,date?,last?,from?,to?,member?,allMembers?,limit?,timeZone?} | getImage{target,out?}",
        ),
        (
            &mut edit,
            "add{text,markdown?,kind?,lang?,date?,member?,under?,top?,before?,after?,todo?,outline?,timeZone?} | edit{ref,text,markdown?,kind?,lang?,date?,member?,expectText?,allowDropMentions?,timeZone?} | cell{target,row,col,text} | todo | move | rm | uploadImage{target,path|url,alt?,displayWidth?} | removeImage{target} | editImage{target,alt?,displayWidth?|null}",
        ),
    ] {
        let fields = &mut tool["inputSchema"]["properties"];
        fields["action"]["description"] = json!(actions);
        fields["arguments"]["propertyNames"] = json!({"type":"string"});
        fields["arguments"]["additionalProperties"] = json!({});
    }
    json!([
        {
            "name": "lody_help",
            "title": "Read Lody command help",
            "description": "Command semantics on demand; detail:\"full\" adds the complete signature; section:\"batch\"/\"legacy\" read those parts.",
            "annotations": {"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false},
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "command": {"description":"Command name; omit for the command index.","type":"string","minLength":1,"maxLength":100},
                    "action": {"description":"One action of an action tool.","type":"string","minLength":1,"maxLength":100},
                    "detail": {"type":"string","enum":["full"]},
                    "section": {"type":"string","enum":["batch","legacy"]}
                }
            }
        },
        {
            "name": "lody_schedule",
            "title": "Change Lody Schedules",
            "description": "Propose scheduled work or a change to an owned Schedule for user confirmation, or pause an owned Schedule. Read Schedules with lody_catalog.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "additionalProperties": false,
                "properties": {
                    "action": {"description":"propose | propose_edit | pause","type":"string","enum":["propose","propose_edit","pause"]},
                    "arguments": {"description":"Fields of the chosen action; lody_help({command, action}) lists them.","type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
                }
            }
        },
        {
            "name": "lody_automation",
            "description": "Run commands beyond the current turn, register background conditions, and manage Session settings.",
            "inputSchema": {
                "type": "object",
                "required": ["command"],
                "additionalProperties": false,
                "properties": {
                    "command": {"oneOf":[{"type":"object","properties":{"program":{"type":"string","minLength":1,"maxLength":65536},"key":{"type":"string","minLength":1,"maxLength":128},"reason":{"type":"string","maxLength":2000},"intervalMs":{"default":30000,"type":"integer","minimum":1000,"maximum":86400000},"expiresAt":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991_i64},"type":{"type":"string","const":"register"},"sessionId":{"type":"string","minLength":1,"maxLength":512}},"required":["program","type"],"additionalProperties":false},{"type":"object","properties":{"command":{"type":"string","minLength":1,"maxLength":4096},"args":{"default":[],"maxItems":256,"type":"array","items":{"type":"string","maxLength":8192}},"cwd":{"type":"string","minLength":1,"maxLength":4096},"env":{"type":"object","propertyNames":{"type":"string","minLength":1,"maxLength":128,"pattern":"^[A-Za-z_][A-Za-z0-9_]*$"},"additionalProperties":{"type":"string","maxLength":8192}},"reason":{"type":"string","maxLength":2000},"type":{"type":"string","const":"run"},"sessionId":{"type":"string","minLength":1,"maxLength":512}},"required":["command","type"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"configure"},"sessionId":{"type":"string","minLength":1,"maxLength":512},"settings":{"type":"object","properties":{"recoverCapacity":{"type":"boolean"},"archiveAfterMerge":{"type":"boolean"},"compactWhenIdle":{"anyOf":[{"type":"boolean"},{"type":"object","properties":{"contextTokens":{"default":300000,"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991_i64},"cacheTtlMs":{"type":"integer","minimum":60000,"maximum":86400000},"leadTimeMs":{"default":60000,"type":"integer","minimum":1000,"maximum":9007199254740991_i64}},"required":["cacheTtlMs"],"additionalProperties":false}]},"autoDeliver":{"anyOf":[{"type":"boolean"},{"type":"object","properties":{"fixCi":{"default":true,"type":"boolean"},"resolveConflicts":{"default":true,"type":"boolean"},"merge":{"default":true,"type":"boolean"},"mergeMethod":{"type":"string","enum":["auto","squash","merge","rebase"]},"prUrls":{"maxItems":32,"type":"array","items":{"type":"string","format":"uri"}}},"additionalProperties":false}]}},"additionalProperties":false}},"required":["type","settings"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"settings"},"sessionId":{"type":"string","minLength":1,"maxLength":512}},"required":["type"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"list"},"sessionId":{"type":"string","minLength":1,"maxLength":512}},"required":["type"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"show"},"id":{"type":"string","minLength":1,"maxLength":512}},"required":["type","id"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"cancel"},"id":{"type":"string","minLength":1,"maxLength":512}},"required":["type","id"],"additionalProperties":false},{"type":"object","properties":{"type":{"type":"string","const":"activities"},"sessionId":{"type":"string","minLength":1,"maxLength":512},"limit":{"default":50,"type":"integer","minimum":1,"maximum":100},"before":{"type":"object","properties":{"updatedAt":{"type":"integer","minimum":0,"maximum":9007199254740991_i64},"id":{"type":"string","minLength":1,"maxLength":512}},"required":["updatedAt","id"],"additionalProperties":false}},"required":["type"],"additionalProperties":false}]}
                }
            }
        },
        {
            "name": "lody_agent_role",
            "title": "Propose Lody Agent Roles",
            "description": "Propose a new agent Role or edits to a saved one; the user must press Save. Read Roles with lody_catalog.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "additionalProperties": false,
                "properties": {
                    "action": {"description":"create | update","type":"string","enum":["create","update"]},
                    "arguments": {"description":"Fields of the chosen action; lody_help({command, action}) lists them.","type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
                }
            }
        },
        {
            "name": "lody_catalog",
            "title": "Read the Lody workspace catalog",
            "description": "Read-only workspace listings: machines, projects, MCP servers, agent configs, agent Roles, Schedules and members.",
            "annotations": {"readOnlyHint":true},
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "additionalProperties": false,
                "properties": {
                    "action": {"description":"machines{query?,limit?,cursor?,onlineStatus?,includeResources?,verbose?} | projects | mcp_servers | agent_configs | agent_roles | schedules | members","type":"string","enum":["machines","projects","mcp_servers","agent_configs","agent_roles","schedules","members"]},
                    "arguments": {"description":"Fields of the chosen action; lody_help({command, action}) lists them.","type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
                }
            }
        },
        {
            "name": "lody_mcp_configure",
            "title": "Configure a workspace MCP server",
            "description": "Add an MCP server for later turns on explicit user request; user review and selection are required.",
            "inputSchema": {
                "type": "object",
                "required": ["name","connection"],
                "additionalProperties": false,
                "properties": {
                    "name": {"description":"Unique workspace display name. Existing names must be updated in trusted UI/CLI.","type":"string","minLength":1,"maxLength":128},
                    "description": {"description":"Optional human-readable purpose.","type":"string","minLength":1,"maxLength":1024},
                    "connection": {"oneOf":[{"type":"object","properties":{"transport":{"type":"string","const":"stdio"},"command":{"type":"string","minLength":1,"maxLength":4096},"args":{"maxItems":64,"type":"array","items":{"type":"string","maxLength":4096}},"env":{"type":"object","propertyNames":{"type":"string","maxLength":256,"pattern":"^[A-Za-z_][A-Za-z0-9_]*$"},"additionalProperties":{"type":"string","maxLength":4096,"pattern":"^\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}$"}},"envPassthrough":{"maxItems":64,"type":"array","items":{"type":"string","pattern":"^[A-Za-z_][A-Za-z0-9_]*$"}}},"required":["transport","command"],"additionalProperties":false},{"type":"object","properties":{"transport":{"type":"string","const":"http"},"url":{"type":"string","minLength":1,"maxLength":4096},"bearerToken":{"type":"string","maxLength":4096,"pattern":"^\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}$"},"headers":{"type":"object","propertyNames":{"type":"string","minLength":1,"maxLength":256,"pattern":"^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$"},"additionalProperties":{"type":"string","maxLength":4096,"pattern":"^\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}$"}}},"required":["transport","url"],"additionalProperties":false}]}
                }
            }
        },
        {
            "name": "lody_report_preview_candidate",
            "title": "Report frontend dev server preview",
            "description": "Report the current web dev server so Lody can prepare its Browser preview.",
            "inputSchema": {
                "type": "object",
                "required": ["host","port"],
                "additionalProperties": false,
                "properties": {
                    "protocol": {"default":"http","type":"string","const":"http"},
                    "host": {"description":"Loopback host for the local dev server, usually 127.0.0.1 or localhost.","type":"string","minLength":1},
                    "port": {"description":"Local frontend dev server port, such as 5173 or 3000.","type":"integer","minimum":1,"maximum":65535},
                    "path": {"description":"Optional initial path to open first, such as /.","type":"string","minLength":1},
                    "devServerType": {"description":"Optional dev server type, such as vite, next, astro, or storybook.","type":"string","minLength":1},
                    "command": {"description":"Optional command used to start the server.","type":"string","minLength":1},
                    "cwd": {"description":"Optional working directory of the server command.","type":"string","minLength":1},
                    "pid": {"description":"Optional dev server process id.","type":"integer","exclusiveMinimum":0,"maximum":9007199254740991_i64}
                }
            }
        },
        {
            "name": "lody_session_create_options",
            "title": "List session create options",
            "description": "Discover this Session/worktree mode and available machine, project and agent configuration choices.",
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "machineId": {"description":"Optional machine id to filter local projects and agent configs.","type":"string","minLength":1},
                    "repoQuery": {"description":"Case-insensitive substring filter for GitHub repos. Repositories are omitted until this is supplied.","type":"string","minLength":1},
                    "agentConfigQuery": {"description":"Optional case-insensitive id/name/description filter. By default only the current agent config is returned.","type":"string","minLength":1},
                    "localProjectQuery": {"description":"Optional case-insensitive id/name/path filter. By default only the current local project is returned.","type":"string","minLength":1}
                }
            }
        },
        {
            "name": "lody_session_create",
            "title": "Create a Lody session",
            "description": "Delegate work to a new conversation with a chosen machine and shared or isolated code directory.",
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "attachments": {"description":"Caller-machine files; absolute or session-workspace-relative paths. Uploaded as target input.","maxItems":8,"type":"array","items":{"type":"string","minLength":1}},
                    "mcpServerIds": {"description":"Workspace MCP ids for this turn. Omit for project defaults on create or the target conversation selection on chat; [] selects none.","maxItems":1000,"type":"array","items":{"type":"string","minLength":1,"maxLength":256}},
                    "deadlineSeconds": {"description":"Result deadline seconds since acceptance (default 86400); call remains asynchronous.","type":"integer","minimum":60,"maximum":604800},
                    "prompt": {"description":"Self-contained task/context; optional with attachments.","type":"string"},
                    "title": {"description":"Session title; like a rename, generated titles never replace it.","type":"string","minLength":1,"maxLength":200},
                    "agentRoleId": {"description":"Workspace Role ID, @mention/alias, unique name, or ID prefix; overrides target/run config as described above.","type":"string","minLength":1},
                    "agentRoleMachineId": {"description":"Role target machine ID, unique name, alias, or ID prefix: required for multi-machine Roles unless implied by a target @mention/alias; otherwise must match.","type":"string","minLength":1},
                    "machineId": {"description":"Execution machine ID, unique name, or ID prefix; defaults to caller. Ignored with agentRoleId; no file transfer.","type":"string","minLength":1},
                    "agentConfigId": {"description":"Target agent config ID, unique name, or ID prefix; required if ambiguous, ignored with agentRoleId. Defaults above.","type":"string","minLength":1},
                    "standalone": {"description":"true: create an independent top-level conversation (parentConversationId=null) without waiting for a completion receipt back to this conversation. Forbidden with useCurrentSessionAsParent=true or parentConversationId.","type":"boolean"},
                    "parentConversationId": {"description":"Optional existing conversation ID, @mention, URI, or prefix to nest this sub-conversation under instead of the current conversation. Forbidden with useCurrentSessionAsParent=true or standalone=true.","type":"string","minLength":1},
                    "modeId": {"description":"runConfig.modes id. Permissions may exceed parent only within caller user authorization.","type":"string","minLength":1},
                    "configOptionValues": {"description":"runConfig.configOptions ids/choices (string or boolean values), including uncategorized permissions. Semantic model/reasoning/Fast/Plan controls keep precedence. Broader permissions must fit existing user authorization.","type":"object","propertyNames":{"type":"string","minLength":1},"additionalProperties":{}},
                    "modelId": {"description":"runConfig.models id.","type":"string","minLength":1},
                    "reasoningEffort": {"description":"runConfig.reasoningEffortValues choice.","type":"string","minLength":1},
                    "fastMode": {"description":"Fast on/off; requires runConfig.fastMode support.","type":"boolean"},
                    "speedTier": {"description":"Speed tier choice; requires runConfig.speedTiers support.","type":"string","enum":["normal","fast","ultrafast"]},
                    "planMode": {"description":"Plan on/off; requires runConfig.planMode support.","type":"boolean"},
                    "operationId": {"description":"Caller-chosen durable Operation id, or the id of an Operation to resume.","type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9._-]+$"},
                    "resume": {"description":"Set to true to resume an accepted Operation without resending its input.","type":"boolean"},
                    "useCurrentSessionAsParent": {"description":"false: sidebar conversation. true: shared-directory Tab. See directory/default rules above.","type":"boolean"},
                    "workContext": {"description":"Independent directory on target machine; choices/omission rules above. Forbidden for Tabs.","oneOf":[{"type":"object","properties":{"kind":{"type":"string","const":"chat"}},"required":["kind"],"additionalProperties":false},{"type":"object","properties":{"kind":{"type":"string","const":"github"},"repo":{"type":"string","minLength":1},"branch":{"type":"string","minLength":1}},"required":["kind","repo"],"additionalProperties":false},{"type":"object","properties":{"kind":{"type":"string","const":"local"},"projectId":{"type":"string","minLength":1},"branch":{"type":"string","minLength":1},"worktree":{"type":"boolean"}},"required":["kind","projectId"],"additionalProperties":false}]},
                    "defaults": {"description":"Batch mode: item defaults; items override fields shallowly. Item fields: the single-mode fields except operationId, attachments, resume and deadlineSeconds, plus label.","type":"object"},
                    "items": {"description":"Batch mode: 1-20 creates in one Operation; only operationId, deadlineSeconds and defaults may accompany it. Keep per-item prompts concise; send long custom prompts one call each or in small batches. Item fields: the single-mode fields except operationId, attachments, resume and deadlineSeconds, plus label.","type":"array","maxItems":20,"items":{"type":"object"}}
                }
            }
        },
        {
            "name": "lody_session_chat",
            "title": "Send a prompt to a Lody session",
            "description": "Send work to an existing conversation. Queue by default, steer, or explicitly interrupt the active turn.",
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "mcpServerIds": {"description":"Workspace MCP ids for this turn. Omit for project defaults on create or the target conversation selection on chat; [] selects none.","maxItems":1000,"type":"array","items":{"type":"string","minLength":1,"maxLength":256}},
                    "deliveryMode": {"description":"queue (default) waits. steer redirects a supported active turn. interrupt queues first and explicitly requests a stop of the observed turn.","type":"string","enum":["queue","steer","interrupt"]},
                    "operationId": {"description":"Caller-chosen durable Operation id. Required unless using the temporary wait=true compatibility adapter.","type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9._-]+$"},
                    "deadlineSeconds": {"type":"integer","minimum":60,"maximum":604800},
                    "sessionId": {"description":"Target session ID, @mention, lody:// link, or ID prefix (single mode).","type":"string","minLength":1},
                    "prompt": {"description":"User prompt; optional with attachments.","type":"string"},
                    "quotes": {"description":"Messages to quote verbatim, e.g. the human instruction you are relaying. Lody appends each original text with its recorded author; sessionId defaults to the current Session. An unreadable message is marked unverified instead of failing the chat.","maxItems":3,"type":"array","items":{"type":"object","properties":{"sessionId":{"type":"string","minLength":1},"messageId":{"type":"string","minLength":1}},"required":["messageId"],"additionalProperties":false}},
                    "attachments": {"description":"Caller-machine files; absolute or session-workspace-relative paths. Uploaded as target input.","maxItems":8,"type":"array","items":{"type":"string","minLength":1}},
                    "defaults": {"description":"Batch mode: item defaults; items override fields shallowly.","type":"object","properties":{"mcpServerIds":{"maxItems":1000,"type":"array","items":{"type":"string","minLength":1,"maxLength":256}},"deliveryMode":{"type":"string","enum":["queue","steer","interrupt"]},"sessionId":{"type":"string","minLength":1},"prompt":{"type":"string","minLength":1},"label":{"type":"string","minLength":1,"maxLength":128}},"additionalProperties":false},
                    "items": {"description":"Batch mode: 1-20 chats in one Operation; only operationId, deadlineSeconds and defaults may accompany it. Keep per-item prompts concise; send long custom prompts one call each or in small batches.","maxItems":20,"type":"array","items":{"type":"object","properties":{"mcpServerIds":{"maxItems":1000,"type":"array","items":{"type":"string","minLength":1,"maxLength":256}},"deliveryMode":{"type":"string","enum":["queue","steer","interrupt"]},"sessionId":{"type":"string","minLength":1},"prompt":{"type":"string","minLength":1},"label":{"type":"string","minLength":1,"maxLength":128}},"additionalProperties":false}}
                }
            }
        },
        {
            "name": "lody_session_queue",
            "title": "Manage queued inputs of a Lody session",
            "description": "Inspect, withdraw or replace your pending inputs without cancelling an active turn.",
            "inputSchema": {
                "type": "object",
                "required": ["action","sessionId"],
                "additionalProperties": false,
                "properties": {
                    "action": {"type":"string","enum":["list","withdraw","replace"]},
                    "sessionId": {"type":"string","minLength":1},
                    "userTurnId": {"type":"string","minLength":1},
                    "prompt": {"type":"string","minLength":1},
                    "operationId": {"type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9._-]+$"}
                }
            }
        },
        {
            "name": "lody_session_cancel",
            "title": "Cancel a Lody session turn",
            "description": "Request stopping the current conversation turn; queued inputs and other Sessions are preserved.",
            "inputSchema": {
                "type": "object",
                "required": ["sessionId"],
                "additionalProperties": false,
                "properties": {
                    "sessionId": {"description":"Target session id.","type":"string","minLength":1}
                }
            }
        },
        {
            "name": "lody_operation",
            "title": "Read Lody Operations",
            "description": "Inspect your asynchronous requests: one snapshot, an announced completion batch, or a list.",
            "annotations": {"readOnlyHint":true},
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "additionalProperties": false,
                "properties": {
                    "action": {"description":"get{operationId} | batch | list","type":"string","enum":["get","batch","list"]},
                    "arguments": {"description":"Fields of the chosen action; lody_help({command, action}) lists them.","type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
                }
            }
        },
        {
            "name": "lody_operation_cancel",
            "title": "Cancel a Lody Operation",
            "description": "Cancel one owned asynchronous request; stopping its target turns is best-effort.",
            "inputSchema": {
                "type": "object",
                "required": ["operationId"],
                "additionalProperties": false,
                "properties": {
                    "operationId": {"type":"string","minLength":1,"maxLength":64,"pattern":"^[A-Za-z0-9._-]+$"}
                }
            }
        },
        {
            "name": "lody_session_manage",
            "title": "Manage Lody sessions",
            "description": "Manage Sessions: rename, archive, settle, change logical parent, request a share link, and link, unlink or list pull requests (PR) of this Session.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "additionalProperties": false,
                "properties": {
                    "action": {"description":"rename | archive{sessionId?,sessionIds?} | set_parent | settle | share | pr_link | pr_unlink | pr_list","type":"string","enum":["rename","archive","set_parent","settle","share","pr_link","pr_unlink","pr_list"]},
                    "arguments": {"description":"Fields of the chosen action; lody_help({command, action}) lists them.","type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}
                }
            }
        },
        {
            "name": "lody_session_list",
            "title": "List Lody sessions",
            "description": "Find conversations by project, agent, creator, activity or execution state, with pagination.",
            "annotations": {"readOnlyHint":true},
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "query": {"type":"string","minLength":1,"maxLength":200},
                    "machineId": {"type":"string","minLength":1},
                    "agentConfigId": {"type":"string","minLength":1},
                    "agentRoleId": {"type":"string","minLength":1},
                    "archive": {"default":"active","type":"string","enum":["active","archived","any"]},
                    "createdBy": {"type":"string","const":"me"},
                    "openedBy": {"type":"string","minLength":1},
                    "parentConversation": {"description":"Filter by current logical parent conversation ID, \"current\", or \"none\" for standalone top-level conversations.","type":"string","minLength":1},
                    "parent": {"type":"string","minLength":1},
                    "executionState": {"type":"string","enum":["idle","busy"]},
                    "executionContext": {"oneOf":[{"type":"object","properties":{"kind":{"type":"string","const":"chat"}},"required":["kind"],"additionalProperties":false},{"type":"object","properties":{"kind":{"type":"string","const":"github"},"repo":{"type":"string","minLength":1}},"required":["kind","repo"],"additionalProperties":false},{"type":"object","properties":{"kind":{"type":"string","const":"local"},"projectId":{"type":"string","minLength":1}},"required":["kind","projectId"],"additionalProperties":false}]},
                    "pullRequest": {"type":"object","properties":{"url":{"type":"string","minLength":1},"number":{"type":"integer","exclusiveMinimum":0,"maximum":9007199254740991_i64},"exists":{"type":"boolean"},"state":{"type":"string","enum":["open","closed","merged"]},"draft":{"type":"boolean"}},"additionalProperties":false},
                    "updatedAfter": {"type":"string","format":"date-time"},
                    "limit": {"description":"Maximum sessions to return. Defaults to 20.","type":"integer","exclusiveMinimum":0,"maximum":100},
                    "cursor": {"description":"Opaque nextCursor from the previous page. Omit, null or empty reads the first page.","type":["string","null"]}
                }
            }
        },
        {
            "name": "lody_session_status_many",
            "title": "Get Lody session statuses",
            "description": "Inspect execution, machine liveness and recent failures for known conversations.",
            "annotations": {"readOnlyHint":true},
            "inputSchema": {
                "type": "object",
                "required": ["sessionIds"],
                "additionalProperties": false,
                "properties": {
                    "sessionIds": {"maxItems":1000,"type":"array","items":{"type":"string","minLength":1}}
                }
            }
        },
        {
            "name": "lody_session_history",
            "title": "Read Lody session history",
            "description": "Read messages from one conversation for task context or evidence, with pagination.",
            "annotations": {"readOnlyHint":true},
            "inputSchema": {
                "type": "object",
                "required": [],
                "additionalProperties": false,
                "properties": {
                    "sessionId": {"description":"Target session ID, @mention, ID prefix, or current. Defaults to current. Also accepts a full lody://session/<sessionId>?workspace=<workspaceId> link (workspace must match this tool context), or a legacy session:// URI.","type":"string","minLength":1},
                    "cursor": {"description":"Opaque nextCursor from the previous page. Omit, null or empty reads the first page.","type":["string","null"]},
                    "limit": {"description":"Maximum transcript turns to return. Defaults to 10.","type":"integer","exclusiveMinimum":0,"maximum":50},
                    "direction": {"description":"backward (default) starts at the newest page and nextCursor reads older entries; forward starts at the oldest and nextCursor reads newer ones, including entries appended later.","type":"string","enum":["backward","forward"]},
                    "role": {"description":"Only return entries from this role.","type":"string","enum":["user","assistant"]},
                    "since": {"description":"Only return entries at or after this time.","type":"string","format":"date-time"},
                    "maxChars": {"description":"Truncate each entry text to this many characters; cut entries carry truncated and originalChars. With turnId: exact characters to read.","type":"integer","maximum":100000,"minimum":1},
                    "maxTokens": {"description":"Estimated token budget for the response (default 8000, max 32000) to avoid host tool-output truncation.","type":"integer","maximum":32000,"minimum":1},
                    "format": {"description":"json (default): structured JSON. compact: lightweight plain text with headers and unescaped message bodies.","type":"string","enum":["json","compact"]},
                    "turnId": {"description":"Read one entry by id (an item id, or a completion's assistantTurnId) instead of a page.","type":"string","minLength":1},
                    "offset": {"description":"With turnId: character offset to read from, such as output.continue.offset.","type":"integer","minimum":0,"maximum":9007199254740991_i64},
                    "verbose": {"description":"Return complete author records.","type":"boolean"}
                }
            }
        },
        upload,
        today,
        edit,
        mcp_feedback::feedback_tool_definition(),
        mcp_simulator_preview::simulator_preview_tool_definition()
    ])
}

fn mcp_tool_result(payload: &Value, is_error: bool) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string())
            }
        ],
        "isError": is_error,
    })
}

fn mcp_error_code(err: &PortError) -> &'static str {
    crate::error_map::mcp_tool_error_code(err)
}

fn validate_schedule_destination(raw: &Value) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err("destination must be an object".to_string());
    };
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "destination.kind is required".to_string())?;
    match kind {
        "new_session" | "own_session" => {
            if obj.len() != 1 {
                return Err(format!("destination.{kind} does not accept extra fields"));
            }
            Ok(json!({ "kind": kind }))
        }
        "existing_session" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "sessionId") {
                    return Err(format!("Unrecognized key in destination: '{key}'"));
                }
            }
            let session_id = obj
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "destination.sessionId is required for existing_session".to_string()
                })?;
            Ok(json!({ "kind": "existing_session", "sessionId": session_id }))
        }
        other => Err(format!(
            "Invalid destination.kind '{other}': expected new_session, own_session, or existing_session"
        )),
    }
}

fn validate_schedule_project_ref(raw: &Value) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err("target.project must be an object".to_string());
    };
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "target.project.kind is required".to_string())?;
    match kind {
        "github" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "repoFullName" | "branch") {
                    return Err(format!("Unrecognized key in target.project: '{key}'"));
                }
            }
            let repo = obj
                .get("repoFullName")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "target.project.repoFullName is required".to_string())?;
            let branch = obj
                .get("branch")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "target.project.branch is required".to_string())?;
            Ok(json!({ "kind": "github", "repoFullName": repo, "branch": branch }))
        }
        "local" => {
            for key in obj.keys() {
                if !matches!(
                    key.as_str(),
                    "kind" | "localProjectId" | "branch" | "githubRepoFullName" | "useWorktree"
                ) {
                    return Err(format!("Unrecognized key in target.project: '{key}'"));
                }
            }
            let local_project_id = obj
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "target.project.localProjectId is required".to_string())?;
            let mut out = serde_json::Map::new();
            out.insert("kind".into(), "local".into());
            out.insert("localProjectId".into(), local_project_id.into());
            if let Some(v) = obj.get("branch") {
                let s = v
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "target.project.branch must be a non-empty string".to_string()
                    })?;
                out.insert("branch".into(), s.into());
            }
            if let Some(v) = obj.get("githubRepoFullName") {
                let s = v
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        "target.project.githubRepoFullName must be a non-empty string".to_string()
                    })?;
                out.insert("githubRepoFullName".into(), s.into());
            }
            if let Some(v) = obj.get("useWorktree") {
                let b = v
                    .as_bool()
                    .ok_or_else(|| "target.project.useWorktree must be a boolean".to_string())?;
                out.insert("useWorktree".into(), b.into());
            }
            Ok(Value::Object(out))
        }
        other => Err(format!(
            "Invalid target.project.kind '{other}': expected github or local"
        )),
    }
}

fn validate_schedule_target(raw: &Value) -> Result<Value, String> {
    let Some(obj) = raw.as_object() else {
        return Err("target must be an object".to_string());
    };
    let mut out = serde_json::Map::new();
    for (key, val) in obj {
        match key.as_str() {
            "agentConfigId" | "agentRoleId" | "machineId" | "projectId" => {
                let s = val
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| format!("target.{key} must be a non-empty string"))?;
                out.insert(key.clone(), s.into());
            }
            "project" => {
                out.insert("project".into(), validate_schedule_project_ref(val)?);
            }
            other => return Err(format!("Unrecognized key in target: '{other}'")),
        }
    }
    Ok(Value::Object(out))
}

static BUILTIN_TOOL_SCHEMAS: LazyLock<HashMap<String, Value>> = LazyLock::new(|| {
    builtin_mcp_tool_definitions()
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tool| {
            let name = tool.get("name").and_then(Value::as_str)?.to_owned();
            let schema = tool.get("inputSchema")?.clone();
            Some((name, schema))
        })
        .collect()
});

fn schema_allows_null(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    if obj.get("type").is_some_and(|t| {
        t.as_str() == Some("null")
            || t.as_array()
                .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("null")))
    }) {
        return true;
    }
    if obj.get("const").is_some_and(Value::is_null)
        || obj
            .get("enum")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(Value::is_null))
    {
        return true;
    }
    ["anyOf", "oneOf"].iter().any(|key| {
        obj.get(*key)
            .and_then(Value::as_array)
            .is_some_and(|branches| branches.iter().any(schema_allows_null))
    })
}

fn matching_union_branch<'a>(
    schema: &'a serde_json::Map<String, Value>,
    value: &serde_json::Map<String, Value>,
) -> Option<&'a Value> {
    let branches = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)?;
    let mut matched = branches.iter().filter(|branch| {
        let Some(props) = branch.get("properties").and_then(Value::as_object) else {
            return false;
        };
        let mut has_const = false;
        for (key, prop) in props {
            if let Some(expected) = prop.get("const") {
                has_const = true;
                if value.get(key) != Some(expected) {
                    return false;
                }
            }
        }
        has_const
    });
    let first = matched.next()?;
    if matched.next().is_some() {
        return None;
    }
    Some(first)
}

fn strip_optional_nulls_by_schema(schema: &Value, value: &Value) -> Value {
    match value {
        Value::Array(items) => {
            let Some(item_schema) = schema.get("items").filter(|s| s.is_object()) else {
                return value.clone();
            };
            Value::Array(
                items
                    .iter()
                    .map(|item| strip_optional_nulls_by_schema(item_schema, item))
                    .collect(),
            )
        }
        Value::Object(map) => {
            let Some(schema_obj) = schema.as_object() else {
                return value.clone();
            };
            if let Some(branch) = matching_union_branch(schema_obj, map) {
                return strip_optional_nulls_by_schema(branch, value);
            }
            let Some(props) = schema_obj.get("properties").and_then(Value::as_object) else {
                return value.clone();
            };
            let required: HashSet<&str> = schema_obj
                .get("required")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            let mut out = serde_json::Map::with_capacity(map.len());
            for (key, entry) in map {
                let Some(prop_schema) = props.get(key) else {
                    out.insert(key.clone(), entry.clone());
                    continue;
                };
                if entry.is_null()
                    && !required.contains(key.as_str())
                    && !schema_allows_null(prop_schema)
                {
                    continue;
                }
                out.insert(
                    key.clone(),
                    strip_optional_nulls_by_schema(prop_schema, entry),
                );
            }
            Value::Object(out)
        }
        _ => value.clone(),
    }
}

fn normalize_tool_args(tool_name: &str, args: &Value) -> Value {
    match BUILTIN_TOOL_SCHEMAS.get(tool_name) {
        Some(schema) => strip_optional_nulls_by_schema(schema, args),
        None => args.clone(),
    }
}

async fn execute_tool_call(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    tool_name: &str,
    args: &Value,
) -> Value {
    let normalized = normalize_tool_args(tool_name, args);
    let args = &normalized;
    if let VerifiedPrincipal::AgentSession {
        workspace_id: p_ws,
        session_id: p_sid,
        machine_id: p_mid,
        ..
    } = principal
        && (p_ws != &ctx.workspace_id || p_sid != &ctx.session_id || p_mid.0 != ctx.machine_id)
    {
        return mcp_tool_result(
            &json!({
                "ok": false,
                "code": "FORBIDDEN",
                "error": "MCP principal does not match request context",
            }),
            true,
        );
    }
    let caller = principal.clone();
    let service = Arc::clone(&st.service);

    if matches!(tool_name, "lody_session_chat" | "lody_session_create")
        && let Some(id) = args.get("operationId")
        && !id
            .as_str()
            .is_some_and(crate::mcp_extra_tools::valid_operation_id)
    {
        return crate::mcp_envelope::mcp_structured_error_result(
            "INVALID_INPUT",
            "operationId must match [A-Za-z0-9._-]{1,64}",
            false,
        );
    }

    match tool_name {
        "lody_help" => {
            if args.get("detail").and_then(Value::as_str) == Some("summary") {
                crate::mcp_skills::handle_lody_help_enhanced(&json!({ "detail": "invalid" }))
            } else {
                crate::mcp_skills::handle_lody_help_enhanced(args)
            }
        }
        "lody_session_list" => {
            crate::mcp_session_read::handle_session_list(
                service,
                caller,
                ctx.workspace_id.clone(),
                args,
            )
            .await
        }
        "lody_session_create" => {
            crate::mcp_session_orchestration::handle_lody_session_create(service, ctx, caller, args)
                .await
        }
        "lody_session_chat" => {
            crate::mcp_session_orchestration::handle_lody_session_chat(service, ctx, caller, args)
                .await
        }
        "lody_session_cancel" => {
            crate::mcp_session_read::handle_session_cancel(
                service,
                caller,
                ctx.workspace_id.clone(),
                &ctx.session_id,
                args,
            )
            .await
        }
        "lody_session_history" => {
            crate::mcp_session_read::handle_session_history(
                service,
                caller,
                ctx.workspace_id.clone(),
                &ctx.session_id,
                args,
            )
            .await
        }
        "lody_session_status_many" => {
            crate::mcp_session_read::handle_session_status_many(
                service,
                caller,
                ctx.workspace_id.clone(),
                args,
            )
            .await
        }
        "lody_catalog" => {
            crate::mcp_catalog::handle_catalog(
                service,
                caller,
                ctx.workspace_id.clone(),
                ctx.session_id.clone(),
                args,
            )
            .await
        }
        "lody_schedule" => {
            let proposal_result = |out: lody_app::ScheduleProposalOutcome, edit: bool| {
                let pending = matches!(out.status.as_str(), "pending" | "pending_confirmation");
                let mut value = json!({
                    "ok": true, "requestId": out.request_id, "pending": pending, "proposal": out,
                });
                if !edit {
                    value["enabled"] = json!(false);
                }
                if let Some(id) = out.schedule_id {
                    value["scheduleId"] = json!(id);
                }
                if !pending {
                    value["outcome"] = json!(out.status);
                }
                mcp_tool_result(&value, false)
            };
            let action = args.get("action").and_then(Value::as_str).unwrap_or("");
            let sub = args.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if action == "propose" {
                let Some(request_id) = sub.get("requestId").and_then(Value::as_str) else {
                    return mcp_tool_result(
                        &json!({ "ok": false, "code": "INVALID_INPUT", "error": "requestId is required" }),
                        true,
                    );
                };
                let Some(title) = sub.get("title").and_then(Value::as_str) else {
                    return mcp_tool_result(
                        &json!({ "ok": false, "code": "INVALID_INPUT", "error": "title is required" }),
                        true,
                    );
                };
                let Some(prompt_text) = sub.get("prompt").and_then(Value::as_str) else {
                    return mcp_tool_result(
                        &json!({ "ok": false, "code": "INVALID_INPUT", "error": "prompt is required" }),
                        true,
                    );
                };
                let Some(rule) = sub.get("rule").cloned() else {
                    return mcp_tool_result(
                        &json!({ "ok": false, "code": "INVALID_INPUT", "error": "rule is required" }),
                        true,
                    );
                };
                let destination = match sub.get("destination") {
                    None | Some(Value::Null) => None,
                    Some(raw) => match validate_schedule_destination(raw) {
                        Ok(valid) => Some(valid),
                        Err(msg) => {
                            return mcp_tool_result(
                                &json!({ "ok": false, "code": "INVALID_INPUT", "error": msg }),
                                true,
                            );
                        }
                    },
                };
                let target = match sub.get("target") {
                    None | Some(Value::Null) => None,
                    Some(raw) => match validate_schedule_target(raw) {
                        Ok(valid) => Some(valid),
                        Err(msg) => {
                            return mcp_tool_result(
                                &json!({ "ok": false, "code": "INVALID_INPUT", "error": msg }),
                                true,
                            );
                        }
                    },
                };
                let workspace_id = ctx.workspace_id.clone();
                let invoking_session_id = ctx.session_id.clone();
                let request_id = request_id.to_string();
                let title = title.to_string();
                let prompt_text = prompt_text.to_string();
                return match tokio::task::spawn_blocking(move || {
                    service.propose_schedule_with_options(
                        &caller,
                        &workspace_id,
                        &invoking_session_id,
                        request_id,
                        title,
                        prompt_text,
                        rule,
                        destination,
                        target,
                    )
                })
                .await
                {
                    Ok(Ok(out)) => proposal_result(out, false),
                    Ok(Err(err)) => mcp_tool_result(
                        &json!({
                            "ok": false,
                            "code": mcp_error_code(&err),
                            "error": err.message,
                        }),
                        true,
                    ),
                    Err(err) => mcp_tool_result(&json!({ "error": err.to_string() }), true),
                };
            }
            let cmd = match action {
                "propose_edit" => {
                    let Some(schedule_id) = sub.get("scheduleId").and_then(Value::as_str) else {
                        return mcp_tool_result(
                            &json!({ "ok": false, "code": "INVALID_INPUT", "error": "scheduleId is required" }),
                            true,
                        );
                    };
                    let Some(request_id) = sub.get("requestId").and_then(Value::as_str) else {
                        return mcp_tool_result(
                            &json!({ "ok": false, "code": "INVALID_INPUT", "error": "requestId is required" }),
                            true,
                        );
                    };
                    AppCommand::ProposeScheduleEdit {
                        workspace_id: ctx.workspace_id.clone(),
                        invoking_session_id: ctx.session_id.clone(),
                        schedule_id: schedule_id.to_string(),
                        request_id: request_id.to_string(),
                        patch: ScheduleEditPatch {
                            title: sub
                                .get("title")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            prompt_text: sub
                                .get("prompt")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            rule: sub.get("rule").cloned(),
                        },
                    }
                }
                "pause" => {
                    let Some(schedule_id) = sub.get("scheduleId").and_then(Value::as_str) else {
                        return mcp_tool_result(
                            &json!({ "ok": false, "code": "INVALID_INPUT", "error": "scheduleId is required" }),
                            true,
                        );
                    };
                    let Some(request_id) = sub.get("requestId").and_then(Value::as_str) else {
                        return mcp_tool_result(
                            &json!({ "ok": false, "code": "INVALID_INPUT", "error": "requestId is required" }),
                            true,
                        );
                    };
                    AppCommand::PauseSchedule {
                        workspace_id: ctx.workspace_id.clone(),
                        invoking_session_id: Some(ctx.session_id.clone()),
                        schedule_id: schedule_id.to_string(),
                        request_id: request_id.to_string(),
                    }
                }
                other => {
                    return mcp_tool_result(
                        &json!({ "ok": false, "code": "INVALID_INPUT", "error": format!("unknown schedule action '{other}'") }),
                        true,
                    );
                }
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await {
                Ok(Ok(AppResponse::ScheduleProposed(out))) => proposal_result(out, true),
                Ok(Ok(AppResponse::SchedulePaused {
                    schedule_id,
                    changed,
                })) => mcp_tool_result(
                    &json!({ "ok": true, "scheduleId": schedule_id, "changed": changed }),
                    false,
                ),
                Ok(Ok(_)) => mcp_tool_result(&json!({ "error": "unexpected response" }), true),
                Ok(Err(err)) => mcp_tool_result(
                    &json!({
                        "ok": false,
                        "code": mcp_error_code(&err),
                        "error": err.message,
                    }),
                    true,
                ),
                Err(err) => mcp_tool_result(&json!({ "error": err.to_string() }), true),
            }
        }
        "lody_automation" => {
            let Some(command_obj) = args.get("command") else {
                return mcp_tool_result(
                    &json!({ "ok": false, "error": "command is required" }),
                    true,
                );
            };
            match dispatch_automation_command(
                service,
                caller,
                &ctx.workspace_id,
                Some(&ctx.session_id),
                command_obj,
            )
            .await
            {
                Ok(result_val) => mcp_tool_result(&result_val, false),
                Err(err) => mcp_tool_result(
                    &json!({
                        "ok": false,
                        "error": err.message,
                    }),
                    true,
                ),
            }
        }
        "lody_operation" => {
            crate::mcp_session_orchestration::handle_lody_operation(service, ctx, caller, args)
                .await
        }
        "lody_operation_cancel" => {
            crate::mcp_session_orchestration::handle_lody_operation_cancel(
                service, ctx, caller, args,
            )
            .await
        }
        "lody_session_create_options" => {
            crate::mcp_extra_tools::handle_lody_session_create_options(service, ctx, caller, args)
                .await
        }
        "lody_session_manage" => {
            crate::mcp_extra_tools::handle_lody_session_manage(service, ctx, caller, args).await
        }
        "lody_agent_role" => {
            crate::mcp_extra_tools::handle_lody_agent_role(service, ctx, caller, args).await
        }
        "lody_mcp_configure" => {
            crate::mcp_extra_tools::handle_lody_mcp_configure(service, ctx, caller, args).await
        }
        "lody_session_queue" => {
            crate::mcp_extra_tools::handle_session_queue(service, ctx, caller, args).await
        }
        "lody_report_preview_candidate" => {
            let Some(host) = args
                .get("host")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return mcp_tool_result(
                    &json!({ "ok": false, "code": "INVALID_INPUT", "error": "host is required" }),
                    true,
                );
            };
            let is_loopback = host.eq_ignore_ascii_case("localhost")
                || host
                    .strip_prefix('[')
                    .and_then(|s| s.strip_suffix(']'))
                    .unwrap_or(host)
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback());
            if !is_loopback {
                let mut err_obj = serde_json::Map::new();
                err_obj.insert("ok".into(), Value::Bool(false));
                err_obj.insert("code".into(), Value::String("INVALID_INPUT".to_string()));
                err_obj.insert(
                    "error".into(),
                    Value::String(
                        "host_not_loopback: preview candidate host must be a loopback address (localhost, 127.0.0.0/8, or ::1)".to_string(),
                    ),
                );
                return mcp_tool_result(&Value::Object(err_obj), true);
            }
            let protocol = args
                .get("protocol")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("http");
            if protocol != "http" && protocol != "https" {
                let mut err_obj = serde_json::Map::new();
                err_obj.insert("ok".into(), Value::Bool(false));
                err_obj.insert("code".into(), Value::String("INVALID_INPUT".to_string()));
                err_obj.insert(
                    "error".into(),
                    Value::String(
                        "invalid_protocol: protocol must be 'http' or 'https'".to_string(),
                    ),
                );
                return mcp_tool_result(&Value::Object(err_obj), true);
            }
            let Some(port) = args
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p > 0)
            else {
                return mcp_tool_result(
                    &json!({ "ok": false, "code": "INVALID_INPUT", "error": "port must be 1..=65535" }),
                    true,
                );
            };
            let now_ms = service.clock().now_epoch_ms().as_i64();
            let candidate = PreviewCandidateRecord {
                session_id: ctx.session_id.clone(),
                host: host.to_string(),
                port,
                protocol: protocol.to_string(),
                path: args
                    .get("path")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                dev_server_type: args
                    .get("devServerType")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                command: args
                    .get("command")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                cwd: args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                pid: args
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|p| u32::try_from(p).ok()),
                status: None,
                reported_at_ms: now_ms,
            };
            let cmd = AppCommand::ReportPreviewCandidate {
                workspace_id: ctx.workspace_id.clone(),
                candidate,
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await {
                Ok(Ok(AppResponse::PreviewCandidateReported(candidate))) => {
                    let mut payload = json!({ "ok": true, "candidate": &candidate });
                    if let Some(status) = candidate.status.as_deref() {
                        payload["status"] = json!(status);
                    }
                    mcp_tool_result(&payload, false)
                }
                Ok(Ok(_)) => mcp_tool_result(&json!({ "error": "unexpected response" }), true),
                Ok(Err(err)) => mcp_tool_result(
                    &json!({ "ok": false, "code": mcp_error_code(&err), "error": err.message }),
                    true,
                ),
                Err(err) => mcp_tool_result(&json!({ "error": err.to_string() }), true),
            }
        }
        mcp_upload::UPLOAD_TOOL_NAME => mcp_upload::handle_mcp_lody_upload(st, ctx, args).await,
        mcp_today::TODAY_TOOL_NAME => {
            mcp_today::handle_mcp_lody_today(st, ctx, principal, args).await
        }
        mcp_today::TODAY_EDIT_TOOL_NAME => {
            mcp_today::handle_mcp_lody_today_edit(st, ctx, principal, args).await
        }
        mcp_feedback::FEEDBACK_TOOL_NAME => {
            mcp_feedback::handle_mcp_lody_feedback(st, ctx, principal, args).await
        }
        mcp_simulator_preview::SIMULATOR_PREVIEW_TOOL_NAME => {
            mcp_simulator_preview::handle_mcp_lody_simulator_preview(st, ctx, principal, args).await
        }
        unknown => mcp_tool_result(
            &json!({ "error": format!("unknown Lody MCP tool '{unknown}'") }),
            true,
        ),
    }
}

pub async fn dispatch_automation_command(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    invoking_session_id: Option<&SessionId>,
    command_val: &Value,
) -> PortResult<Value> {
    let Some(obj) = command_val.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Automation command must be an object",
        ));
    };
    let Some(cmd_type) = obj.get("type").and_then(Value::as_str) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Automation command.type is required",
        ));
    };
    let target_sid = match obj.get("sessionId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 512 => {
            Some(SessionId(s.clone()))
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid sessionId",
            ));
        }
    };
    let inv_sid = invoking_session_id.cloned();
    let ws = workspace_id.clone();

    match cmd_type {
        "register" => {
            let Some(program) = obj.get("program").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "program is required",
                ));
            };
            if program.is_empty() || program.len() > 64 * 1024 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "program length out of bounds",
                ));
            }
            let key = match obj.get("key") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() && s.len() <= 128 => Some(s.clone()),
                Some(_) => {
                    return Err(PortError::new(PortErrorKind::InvalidInput, "Invalid key"));
                }
            };
            let reason = match obj.get("reason") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s.len() <= 2_000 => Some(s.clone()),
                Some(_) => {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Invalid reason",
                    ));
                }
            };
            let interval_ms = match obj.get("intervalMs") {
                None | Some(Value::Null) => 30_000,
                Some(v) => {
                    let Some(n) = v.as_i64() else {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Invalid intervalMs",
                        ));
                    };
                    if !(1_000..=86_400_000).contains(&n) {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "intervalMs must be between 1000 and 86400000",
                        ));
                    }
                    n
                }
            };
            let expires_at = match obj.get("expiresAt") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let Some(n) = v.as_i64().filter(|n| *n > 0) else {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Invalid expiresAt",
                        ));
                    };
                    Some(n)
                }
            };
            let app_cmd = AppCommand::AutomationRegister {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
                registration: AutomationRegistrationInput {
                    program: program.to_string(),
                    key,
                    reason,
                    interval_ms,
                    expires_at,
                },
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, app_cmd))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "run" => {
            let Some(command_bin) = obj.get("command").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "command is required",
                ));
            };
            if command_bin.is_empty() || command_bin.len() > 4_096 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Invalid command length",
                ));
            }
            let mut run_args = Vec::new();
            if let Some(raw_args) = obj.get("args") {
                let Some(arr) = raw_args.as_array() else {
                    return Err(PortError::new(PortErrorKind::InvalidInput, "Invalid args"));
                };
                if arr.len() > 256 {
                    return Err(PortError::new(PortErrorKind::InvalidInput, "Too many args"));
                }
                for item in arr {
                    let Some(s) = item.as_str().filter(|s| s.len() <= 8_192) else {
                        return Err(PortError::new(PortErrorKind::InvalidInput, "Invalid arg"));
                    };
                    run_args.push(s.to_string());
                }
            }
            let cwd = match obj.get("cwd") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() && s.len() <= 4_096 => Some(s.clone()),
                Some(_) => return Err(PortError::new(PortErrorKind::InvalidInput, "Invalid cwd")),
            };
            let env = match obj.get("env") {
                None | Some(Value::Null) => None,
                Some(Value::Object(map)) => {
                    if map.len() > 64 {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "At most 64 environment variables",
                        ));
                    }
                    let mut out = std::collections::BTreeMap::new();
                    for (k, v) in map {
                        let valid_name = !k.is_empty()
                            && k.len() <= 128
                            && k.bytes()
                                .next()
                                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                            && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
                        let Some(val_str) = v.as_str().filter(|s| s.len() <= 8_192) else {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "Invalid env value",
                            ));
                        };
                        if !valid_name {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "Invalid env variable name",
                            ));
                        }
                        out.insert(k.clone(), val_str.to_string());
                    }
                    Some(out)
                }
                Some(_) => return Err(PortError::new(PortErrorKind::InvalidInput, "Invalid env")),
            };
            let reason = match obj.get("reason") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s.len() <= 2_000 => Some(s.clone()),
                Some(_) => {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Invalid reason",
                    ));
                }
            };
            let app_cmd = AppCommand::AutomationRun {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
                run_spec: AutomationRunInput {
                    command: command_bin.to_string(),
                    args: run_args,
                    cwd,
                    env,
                    reason,
                },
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, app_cmd))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "configure" => {
            let Some(settings) = obj.get("settings").cloned() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "settings is required",
                ));
            };
            let app_cmd = AppCommand::AutomationConfigure {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
                settings,
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, app_cmd))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "cancel" => {
            let Some(id_str) = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 512)
            else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "id is required",
                ));
            };
            let app_cmd = AppCommand::AutomationCancel {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                item_id: id_str.to_string(),
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, app_cmd))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "settings" => {
            let q = AppQuery::AutomationSettings {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "list" => {
            let q = AppQuery::AutomationList {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "show" => {
            let Some(id_str) = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 512)
            else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "id is required",
                ));
            };
            let q = AppQuery::AutomationShow {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                item_id: id_str.to_string(),
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        "activities" => {
            let limit = obj
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(50)
                .clamp(1, 100);
            let before = match obj.get("before") {
                None | Some(Value::Null) => None,
                Some(cur_val) => {
                    let Some(updated_at) = cur_val.get("updatedAt").and_then(Value::as_i64) else {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Invalid before.updatedAt",
                        ));
                    };
                    let Some(id) = cur_val.get("id").and_then(Value::as_str) else {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Invalid before.id",
                        ));
                    };
                    Some(AutomationActivityCursor {
                        updated_at,
                        id: id.to_string(),
                    })
                }
            };
            let q = AppQuery::AutomationActivities {
                workspace_id: ws,
                invoking_session_id: inv_sid,
                target_session_id: target_sid,
                limit,
                before,
            };
            match tokio::task::spawn_blocking(move || service.query(&caller, q))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                AppResponse::AutomationResult { payload } => Ok(payload),
                _ => Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                )),
            }
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("AUTOMATION_COMMAND_UNSUPPORTED:{other}"),
        )),
    }
}

async fn process_single_jsonrpc(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    req: Value,
) -> Option<Value> {
    let id_opt = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let id = id_opt?;

    match method {
        "initialize" | "server/discover" | "skills/list" | "skills/get" | "resources/list"
        | "resources/read" => crate::mcp_skills::dispatch(&req),
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {},
        })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": builtin_tool_definitions(),
            }
        })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(crate::error_map::mcp_jsonrpc_error(
                    id,
                    &PortError::new(PortErrorKind::InvalidInput, "missing tool name"),
                ));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let tool_res = execute_tool_call(st, ctx, principal, name, &args).await;
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": tool_res,
            }))
        }
        _ => Some(crate::error_map::mcp_jsonrpc_error(
            id,
            &PortError::new(
                PortErrorKind::NotFound,
                format!("Method not found: {method}"),
            ),
        )),
    }
}

fn header_matches_scope_if_present(headers: &HeaderMap, key: &str, expected: &str) -> bool {
    match single_header(headers, key) {
        Some(actual) => actual == expected,
        None => true,
    }
}

fn is_valid_legacy_scope_segment(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.contains("..")
        && !raw.contains('/')
        && !raw.contains('\\')
        && !raw.contains('\0')
}

async fn handle_mcp_endpoint(
    State((st, local_addr)): State<(Arc<McpHttpServerState>, SocketAddr)>,
    ConnectInfo(peer_addr): ConnectInfo<SocketAddr>,
    method: Method,
    headers: HeaderMap,
    body: String,
) -> Response {
    if method == Method::GET || method == Method::HEAD {
        return jsonrpc_http_error(
            StatusCode::METHOD_NOT_ALLOWED,
            -32000,
            "Method not allowed",
            true,
        );
    }
    if method != Method::POST {
        return jsonrpc_http_error(
            StatusCode::METHOD_NOT_ALLOWED,
            -32000,
            "Method not allowed",
            true,
        );
    }

    let auth = single_header(&headers, "authorization").unwrap_or("");
    let Some(bearer) = auth.strip_prefix("Bearer ") else {
        return jsonrpc_http_error(StatusCode::UNAUTHORIZED, -32000, "Unauthorized", false);
    };

    #[cfg(target_os = "linux")]
    if !verify_linux_loopback_peer_uid(peer_addr, local_addr) {
        return jsonrpc_http_error(StatusCode::FORBIDDEN, -32000, "Forbidden", false);
    }
    #[cfg(not(target_os = "linux"))]
    lody_telemetry::tracing::trace!(
        peer = %peer_addr,
        local = %local_addr,
        "accepted local MCP HTTP request"
    );

    let (ctx, principal) = if let Some(scope) = st.token_registry.resolve_token(bearer) {
        // Scoped per-session/per-turn tokens always establish identity from the registry.
        // Any supplied context headers that disagree with the token scope fail closed.
        if !header_matches_scope_if_present(
            &headers,
            MCP_HTTP_SESSION_ID_HEADER,
            &scope.session_id.0,
        ) || !header_matches_scope_if_present(
            &headers,
            MCP_HTTP_WORKSPACE_ID_HEADER,
            &scope.workspace_id.0,
        ) || !header_matches_scope_if_present(
            &headers,
            MCP_HTTP_MACHINE_ID_HEADER,
            &scope.machine_id,
        ) {
            return jsonrpc_http_error(
                StatusCode::FORBIDDEN,
                -32002,
                "MCP context headers do not match scoped bearer token",
                false,
            );
        }
        let ctx = McpRequestContext {
            session_id: scope.session_id,
            workspace_id: scope.workspace_id,
            machine_id: scope.machine_id,
            workdir: scope.workdir,
            source_turn_id: scope.turn_id,
        };
        (ctx, scope.principal)
    } else if let Some(legacy) = st.legacy_token.as_deref()
        && timing_safe_token_equal(bearer, legacy)
    {
        let Some(ctx) = parse_mcp_context_headers(&headers) else {
            return jsonrpc_http_error(
                StatusCode::BAD_REQUEST,
                -32000,
                "Missing or invalid Lody MCP session context headers",
                false,
            );
        };
        if ctx.machine_id != st.server_machine_id
            || !is_valid_legacy_scope_segment(&ctx.session_id.0)
            || !is_valid_legacy_scope_segment(&ctx.workspace_id.0)
        {
            return jsonrpc_http_error(
                StatusCode::FORBIDDEN,
                -32002,
                "Legacy MCP token rejected invalid or cross-machine context",
                false,
            );
        }
        if st
            .token_registry
            .has_scoped_token_for_session(&ctx.workspace_id, &ctx.session_id)
        {
            return jsonrpc_http_error(
                StatusCode::FORBIDDEN,
                -32002,
                "Session has minted scoped MCP token; legacy shared token rejected",
                false,
            );
        }
        let principal = VerifiedPrincipal::AgentSession {
            workspace_id: ctx.workspace_id.clone(),
            session_id: ctx.session_id.clone(),
            machine_id: MachineId(st.server_machine_id.clone()),
            account_id: None,
        };
        (ctx, principal)
    } else {
        return jsonrpc_http_error(StatusCode::UNAUTHORIZED, -32000, "Unauthorized", false);
    };

    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return jsonrpc_http_error(StatusCode::BAD_REQUEST, -32700, "Parse error", false);
    };

    match st
        .dispatcher
        .dispatch_jsonrpc_with_principal(&ctx, &principal, parsed)
        .await
    {
        Some(mut reply) => {
            let modern = single_header(&headers, "mcp-protocol-version") == Some("2026-07-28");
            match &mut reply {
                Value::Array(items) => {
                    for item in items {
                        apply_http_revision(item, modern);
                    }
                }
                item => apply_http_revision(item, modern),
            }
            (StatusCode::OK, Json(reply)).into_response()
        }
        None => StatusCode::ACCEPTED.into_response(),
    }
}

fn apply_http_revision(reply: &mut Value, modern: bool) {
    let Some(result) = reply.get_mut("result").filter(|r| r.is_object()) else {
        return;
    };
    if modern {
        if result.get("resultType").is_none() {
            *result = if result.get("tools").is_some() {
                crate::mcp_skills::cached(result.take(), false)
            } else {
                crate::mcp_skills::complete(result.take())
            };
        }
    } else if let Some(fields) = result.as_object_mut()
        && fields.remove("resultType").is_some()
    {
        fields.remove("ttlMs");
        fields.remove("cacheScope");
        if let Some(meta) = fields.get_mut("_meta").and_then(Value::as_object_mut) {
            meta.remove("io.modelcontextprotocol/serverInfo");
            if meta.is_empty() {
                fields.remove("_meta");
            }
        }
    }
}

pub async fn start_mcp_http_server(
    service: Arc<dyn ApplicationService>,
    machine_id: &str,
    version: &str,
    shutdown: CancellationToken,
) -> PortResult<(McpHttpEndpointConfig, tokio::task::JoinHandle<()>)> {
    let (endpoint, _registry, task) =
        start_mcp_http_server_with_registry(service, machine_id, version, true, shutdown).await?;
    Ok((endpoint, task))
}

/// Starts the local MCP HTTP server with an explicit [`McpHttpTokenRegistry`] handle for minting
/// per-session/per-turn scoped tokens.
pub async fn start_mcp_http_server_with_registry(
    service: Arc<dyn ApplicationService>,
    machine_id: &str,
    version: &str,
    allow_legacy_shared_token: bool,
    shutdown: CancellationToken,
) -> PortResult<(
    McpHttpEndpointConfig,
    Arc<McpHttpTokenRegistry>,
    tokio::task::JoinHandle<()>,
)> {
    #[cfg(target_os = "linux")]
    if std::fs::File::open("/proc/net/tcp").is_err() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "cannot read /proc/net/tcp; refusing to serve MCP over TCP",
        ));
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    lody_telemetry::tracing::info!(
        machine_id = machine_id,
        port = local_addr.port(),
        allow_legacy_shared_token,
        "started local MCP HTTP server"
    );
    let token = service.ids().next_secret_hex();
    let endpoint = McpHttpEndpointConfig {
        url: format!("http://127.0.0.1:{}/mcp", local_addr.port()),
        token: token.clone(),
    };
    service.set_mcp_http_endpoint(endpoint.clone());
    let service_for_clear = Arc::clone(&service);
    let endpoint_url_for_clear = endpoint.url.clone();

    let token_registry = Arc::new(McpHttpTokenRegistry::new());
    let state = Arc::new(McpHttpServerState {
        dispatcher: Arc::new(McpDispatcher::new(service, version)),
        server_machine_id: machine_id.to_string(),
        legacy_token: allow_legacy_shared_token.then_some(token),
        token_registry: Arc::clone(&token_registry),
    });

    let app = Router::new()
        .route("/mcp", any(handle_mcp_endpoint))
        .layer(DefaultBodyLimit::disable())
        .with_state((state, local_addr))
        .into_make_service_with_connect_info::<SocketAddr>();

    struct McpEndpointClearGuard {
        service: Arc<dyn ApplicationService>,
        expected_url: String,
    }

    impl Drop for McpEndpointClearGuard {
        fn drop(&mut self) {
            self.service.clear_mcp_http_endpoint(&self.expected_url);
        }
    }

    let clear_guard = McpEndpointClearGuard {
        service: service_for_clear,
        expected_url: endpoint_url_for_clear,
    };

    let task = tokio::spawn(async move {
        let _clear_guard = clear_guard;
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    shutdown.cancelled().await;
                })
                .await,
            "mcp_http.serve",
        );
    });

    Ok((endpoint, token_registry, task))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{ClockPort, SequentialIdGenerator, VirtualClock};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn chat_discovery_offers_interrupt_in_single_and_batch_requests() {
        let chat = builtin_tool_definitions()
            .iter()
            .find(|tool| tool["name"] == "lody_session_chat")
            .unwrap();
        let properties = &chat["inputSchema"]["properties"];
        for scope in [
            properties,
            &properties["defaults"]["properties"],
            &properties["items"]["items"]["properties"],
        ] {
            assert_eq!(
                scope["deliveryMode"]["enum"],
                json!(["queue", "steer", "interrupt"])
            );
        }
    }

    struct RecordingMcpAppService {
        ids: Arc<SequentialIdGenerator>,
        clock: Arc<VirtualClock>,
        recorded_calls: Mutex<Vec<(VerifiedPrincipal, String)>>,
        mcp_endpoint: Mutex<Option<McpHttpEndpointConfig>>,
    }

    impl RecordingMcpAppService {
        fn new() -> Self {
            Self {
                ids: Arc::new(SequentialIdGenerator::new(1)),
                clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                recorded_calls: Mutex::new(Vec::new()),
                mcp_endpoint: Mutex::new(None),
            }
        }
    }

    impl ApplicationService for RecordingMcpAppService {
        fn set_mcp_http_endpoint(&self, endpoint: McpHttpEndpointConfig) {
            *self.mcp_endpoint.lock() = Some(endpoint);
        }

        fn clear_mcp_http_endpoint(&self, expected_url: &str) {
            let mut guard = self.mcp_endpoint.lock();
            if guard.as_ref().is_some_and(|ep| ep.url == expected_url) {
                *guard = None;
            }
        }
        fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            self.recorded_calls
                .lock()
                .push((caller.clone(), format!("{cmd:?}")));
            match cmd {
                AppCommand::ReportPreviewCandidate { candidate, .. } => {
                    Ok(AppResponse::PreviewCandidateReported(candidate))
                }
                _ => Ok(AppResponse::QueuedInputWithdrawn {
                    session_id: SessionId("s".to_string()),
                    turn_id: TurnId("t".to_string()),
                    withdrawn: true,
                }),
            }
        }

        fn query(&self, caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            self.recorded_calls
                .lock()
                .push((caller.clone(), format!("{query:?}")));
            Ok(AppResponse::TerminalAck)
        }

        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }

        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }
    }

    async fn post_mcp_http(
        addr: &str,
        bearer: &str,
        extra_headers: &[(&str, &str)],
        body: &str,
    ) -> (u16, String) {
        let host_port = addr
            .strip_prefix("http://")
            .and_then(|s| s.strip_suffix("/mcp"))
            .expect("http url");
        let mut stream = tokio::net::TcpStream::connect(host_port)
            .await
            .expect("connect mcp http");
        let mut req = format!(
            "POST /mcp HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\nAuthorization: Bearer {bearer}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        for (k, v) in extra_headers {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        stream.write_all(req.as_bytes()).await.expect("write req");
        stream.flush().await.expect("flush req");
        let mut resp_bytes = Vec::new();
        stream
            .read_to_end(&mut resp_bytes)
            .await
            .expect("read resp");
        let resp_str = String::from_utf8_lossy(&resp_bytes).into_owned();
        let (head, body_part) = resp_str.split_once("\r\n\r\n").unwrap_or((&resp_str, ""));
        let status = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        (status, body_part.to_string())
    }

    #[tokio::test]
    async fn mcp_http_tool_results_follow_the_requested_revision() {
        let shutdown = CancellationToken::new();
        let (endpoint, task) = start_mcp_http_server(
            Arc::new(RecordingMcpAppService::new()),
            "m-local",
            "0.1.0",
            shutdown.clone(),
        )
        .await
        .unwrap();
        let context = encode_mcp_context_headers(&McpRequestContext {
            workspace_id: WorkspaceId("ws-a".into()),
            session_id: SessionId("sess-a".into()),
            machine_id: "m-local".into(),
            workdir: "/tmp".into(),
            source_turn_id: None,
        });
        for version in ["2026-07-28", "2025-11-25", "2025-06-18"] {
            let mut headers: Vec<_> = context
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            headers.push(("mcp-protocol-version", version));
            let body = json!([
                {"jsonrpc":"2.0","id":1,"method":"tools/list"},
                {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"lody_help","arguments":{}}},
                {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"lody_feedback","arguments":{}}},
                {"jsonrpc":"2.0","id":4,"method":"not/a/method"},
                {"jsonrpc":"2.0","method":"notifications/initialized"}
            ]);
            let (status, raw) =
                post_mcp_http(&endpoint.url, &endpoint.token, &headers, &body.to_string()).await;
            assert_eq!(status, 200);
            let response: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(response.as_array().unwrap().len(), 4);
            assert!(
                response[0]["result"]["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|t| t["name"] == "lody_feedback")
            );
            assert!(response[1]["result"]["content"].is_array());
            assert_eq!(response[2]["result"]["isError"], true);
            assert!(response[3].get("result").is_none());
            let list = &response[0]["result"];
            if version == "2026-07-28" {
                assert_eq!(list["ttlMs"], 0);
                assert_eq!(list["cacheScope"], "private");
            } else {
                assert!(list.get("ttlMs").is_none());
                assert!(list.get("cacheScope").is_none());
            }
            for index in 0..3 {
                let result = &response[index]["result"];
                if version == "2026-07-28" {
                    assert_eq!(result["resultType"], "complete");
                    assert_eq!(
                        result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
                        "lody"
                    );
                } else {
                    assert!(result.get("resultType").is_none());
                }
            }
        }
        shutdown.cancel();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn x02_scoped_tokens_derive_trusted_principal_and_block_header_spoofing() {
        let svc = Arc::new(RecordingMcpAppService::new());
        let shutdown = CancellationToken::new();
        let (endpoint, registry, task) = start_mcp_http_server_with_registry(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "m-local",
            "0.1.0",
            true,
            shutdown.clone(),
        )
        .await
        .expect("start mcp http");

        let token_a = registry.mint_scoped_token(
            svc.ids().as_ref(),
            McpHttpTokenScope {
                workspace_id: WorkspaceId("ws-a".to_string()),
                session_id: SessionId("sess-a".to_string()),
                turn_id: Some(TurnId("turn-a1".to_string())),
                principal: VerifiedPrincipal::AgentSession {
                    workspace_id: WorkspaceId("ws-a".to_string()),
                    session_id: SessionId("sess-a".to_string()),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: None,
                },
                machine_id: "m-local".to_string(),
                workdir: "/tmp/ws-a".to_string(),
            },
        );
        let _token_b = registry.mint_scoped_token(
            svc.ids().as_ref(),
            McpHttpTokenScope {
                workspace_id: WorkspaceId("ws-b".to_string()),
                session_id: SessionId("sess-b".to_string()),
                turn_id: Some(TurnId("turn-b1".to_string())),
                principal: VerifiedPrincipal::AgentSession {
                    workspace_id: WorkspaceId("ws-b".to_string()),
                    session_id: SessionId("sess-b".to_string()),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: None,
                },
                machine_id: "m-local".to_string(),
                workdir: "/tmp/ws-b".to_string(),
            },
        );

        let call_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "lody_operation",
                "arguments": { "action": "list" }
            }
        })
        .to_string();

        // 1. Token A with NO context headers derives (ws-a, sess-a) directly from token registry.
        let (status_ok, _) = post_mcp_http(&endpoint.url, &token_a, &[], &call_body).await;
        assert_eq!(status_ok, 200);
        {
            let calls = svc.recorded_calls.lock();
            assert_eq!(calls.len(), 1);
            assert_eq!(
                calls[0].0,
                VerifiedPrincipal::AgentSession {
                    workspace_id: WorkspaceId("ws-a".to_string()),
                    session_id: SessionId("sess-a".to_string()),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: None,
                }
            );
        }

        // 2. Token A with spoofed session/workspace headers is rejected with 403 Forbidden.
        let (status_spoof_sid, _) = post_mcp_http(
            &endpoint.url,
            &token_a,
            &[
                (MCP_HTTP_SESSION_ID_HEADER, "sess-b"),
                (MCP_HTTP_WORKSPACE_ID_HEADER, "ws-a"),
                (MCP_HTTP_MACHINE_ID_HEADER, "m-local"),
            ],
            &call_body,
        )
        .await;
        assert_eq!(status_spoof_sid, 403);

        let (status_spoof_ws, _) = post_mcp_http(
            &endpoint.url,
            &token_a,
            &[
                (MCP_HTTP_SESSION_ID_HEADER, "sess-a"),
                (MCP_HTTP_WORKSPACE_ID_HEADER, "ws-b"),
                (MCP_HTTP_MACHINE_ID_HEADER, "m-local"),
            ],
            &call_body,
        )
        .await;
        assert_eq!(status_spoof_ws, 403);

        // 3. Legacy shared token cannot impersonate a session that has minted scoped tokens.
        let legacy_headers = encode_mcp_context_headers(&McpRequestContext {
            session_id: SessionId("sess-a".to_string()),
            workspace_id: WorkspaceId("ws-a".to_string()),
            machine_id: "m-local".to_string(),
            workdir: "/tmp/ws-a".to_string(),
            source_turn_id: None,
        });
        let legacy_hdr_refs: Vec<(&str, &str)> = legacy_headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let (status_legacy_blocked, _) =
            post_mcp_http(&endpoint.url, &endpoint.token, &legacy_hdr_refs, &call_body).await;
        assert_eq!(status_legacy_blocked, 403);
        assert_eq!(svc.recorded_calls.lock().len(), 1);

        shutdown.cancel();
        task.await.expect("mcp task join");
    }

    #[tokio::test]
    async fn a2_1_mcp_http_accepts_over_3mib_json_body() {
        let svc = Arc::new(RecordingMcpAppService::new());
        let shutdown = CancellationToken::new();
        let (endpoint, registry, task) = start_mcp_http_server_with_registry(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "m-local",
            "0.1.0",
            false,
            shutdown.clone(),
        )
        .await
        .expect("start mcp http");

        let token = registry.mint_scoped_token(
            svc.ids().as_ref(),
            McpHttpTokenScope {
                workspace_id: WorkspaceId("ws-a2".to_string()),
                session_id: SessionId("sess-a2".to_string()),
                turn_id: Some(TurnId("turn-a2".to_string())),
                principal: VerifiedPrincipal::AgentSession {
                    workspace_id: WorkspaceId("ws-a2".to_string()),
                    session_id: SessionId("sess-a2".to_string()),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: None,
                },
                machine_id: "m-local".to_string(),
                workdir: "/tmp/ws-a2".to_string(),
            },
        );

        let large_blob = "m".repeat(3 * 1024 * 1024 + 64 * 1024);
        let call_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "lody_operation",
                "arguments": {
                    "action": "list",
                    "payload": large_blob,
                }
            }
        })
        .to_string();
        assert!(call_body.len() > 3 * 1024 * 1024);

        let (status, resp_body) = post_mcp_http(&endpoint.url, &token, &[], &call_body).await;
        assert_eq!(
            status, 200,
            "mcp_http should accept >3 MiB JSON without 413: {resp_body}"
        );
        assert_eq!(svc.recorded_calls.lock().len(), 1);

        shutdown.cancel();
        task.await.expect("mcp task join");
    }

    #[tokio::test]
    async fn scoped_token_propagates_source_turn_id_and_ignores_payload_and_headers() {
        struct CaptureCreateChatService {
            ids: Arc<SequentialIdGenerator>,
            clock: Arc<VirtualClock>,
            commands: Mutex<Vec<AppCommand>>,
        }

        impl ApplicationService for CaptureCreateChatService {
            fn execute(
                &self,
                _caller: &VerifiedPrincipal,
                cmd: AppCommand,
            ) -> PortResult<AppResponse> {
                self.commands.lock().push(cmd);
                Ok(AppResponse::McpOrchestration(
                    lody_app::McpOrchestrationOutcome::Json {
                        payload: json!({ "state": "active" }),
                    },
                ))
            }

            fn query(
                &self,
                _caller: &VerifiedPrincipal,
                _query: AppQuery,
            ) -> PortResult<AppResponse> {
                Ok(AppResponse::TerminalAck)
            }

            fn clock(&self) -> Arc<dyn ClockPort> {
                Arc::clone(&self.clock) as Arc<dyn ClockPort>
            }

            fn ids(&self) -> Arc<dyn IdGeneratorPort> {
                Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
            }
        }

        let svc = Arc::new(CaptureCreateChatService {
            ids: Arc::new(SequentialIdGenerator::new(10)),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            commands: Mutex::new(Vec::new()),
        });
        let shutdown = CancellationToken::new();
        let (endpoint, registry, task) = start_mcp_http_server_with_registry(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "m-local",
            "0.1.0",
            true,
            shutdown.clone(),
        )
        .await
        .expect("start mcp http");

        let scoped_token = registry.mint_scoped_token(
            svc.ids().as_ref(),
            McpHttpTokenScope {
                workspace_id: WorkspaceId("ws-turn".to_string()),
                session_id: SessionId("sess-turn".to_string()),
                turn_id: Some(TurnId("turn-scoped-1".to_string())),
                principal: VerifiedPrincipal::AgentSession {
                    workspace_id: WorkspaceId("ws-turn".to_string()),
                    session_id: SessionId("sess-turn".to_string()),
                    machine_id: MachineId("m-local".to_string()),
                    account_id: Some(lody_app::UserId("u-1".to_string())),
                },
                machine_id: "m-local".to_string(),
                workdir: "/tmp/ws-turn".to_string(),
            },
        );

        let create_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "lody_session_create",
                "arguments": {
                    "operationId": "op-http-create",
                    "prompt": "do work",
                    "workContext": { "kind": "chat" },
                    "sourceTurnId": "turn-payload-spoof"
                }
            }
        })
        .to_string();
        let chat_body = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "lody_session_chat",
                "arguments": {
                    "operationId": "op-http-chat",
                    "sessionId": "sess-target",
                    "prompt": "follow up",
                    "sourceTurnId": "turn-payload-spoof"
                }
            }
        })
        .to_string();

        let (s1, _) = post_mcp_http(&endpoint.url, &scoped_token, &[], &create_body).await;
        assert_eq!(s1, 200);
        let (s2, _) = post_mcp_http(&endpoint.url, &scoped_token, &[], &chat_body).await;
        assert_eq!(s2, 200);

        let legacy_headers = encode_mcp_context_headers(&McpRequestContext {
            session_id: SessionId("sess-unscoped".to_string()),
            workspace_id: WorkspaceId("ws-turn".to_string()),
            machine_id: "m-local".to_string(),
            workdir: "/tmp/ws-turn".to_string(),
            source_turn_id: Some(TurnId("must-not-serialize-into-headers".to_string())),
        });
        assert!(
            !legacy_headers.iter().any(|(k, _)| k.contains("turn")),
            "context headers must never encode source_turn_id"
        );
        let legacy_hdr_refs: Vec<(&str, &str)> = legacy_headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let (s3, _) = post_mcp_http(
            &endpoint.url,
            &endpoint.token,
            &legacy_hdr_refs,
            &create_body,
        )
        .await;
        assert_eq!(s3, 200);

        {
            let cmds = svc.commands.lock();
            assert_eq!(cmds.len(), 3);
            match &cmds[0] {
                AppCommand::McpSessionCreate { req } => {
                    assert_eq!(req.source_turn_id.as_deref(), Some("turn-scoped-1"));
                }
                other => panic!("expected McpSessionCreate, got {other:?}"),
            }
            match &cmds[1] {
                AppCommand::McpSessionChat { req } => {
                    assert_eq!(req.source_turn_id.as_deref(), Some("turn-scoped-1"));
                }
                other => panic!("expected McpSessionChat, got {other:?}"),
            }
            match &cmds[2] {
                AppCommand::McpSessionCreate { req } => {
                    assert_eq!(req.source_turn_id, None);
                }
                other => panic!("expected legacy McpSessionCreate, got {other:?}"),
            }
        }

        // Deserializing wire JSON cannot inject `sourceTurnId` into request structs.
        let deserialized_create: lody_app::McpCreateRequest = serde_json::from_value(json!({
            "workspaceId": "ws-turn",
            "invokingSessionId": "sess-turn",
            "operationId": "op-1",
            "prompt": "hi",
            "sourceTurnId": "turn-spoof"
        }))
        .expect("deserialize McpCreateRequest");
        assert_eq!(deserialized_create.source_turn_id, None);

        shutdown.cancel();
        task.await.expect("mcp task join");
    }

    #[tokio::test]
    async fn report_preview_candidate_rejects_non_loopback_and_accepts_loopback() {
        let svc = Arc::new(RecordingMcpAppService::new());
        let shutdown = CancellationToken::new();
        let (endpoint, task) =
            start_mcp_http_server(svc.clone(), "m-local", "test-ver", shutdown.clone())
                .await
                .expect("spawn mcp");

        let headers = encode_mcp_context_headers(&McpRequestContext {
            session_id: SessionId("sess-prev".to_string()),
            workspace_id: WorkspaceId("ws-prev".to_string()),
            machine_id: "m-local".to_string(),
            workdir: "/tmp/ws-prev".to_string(),
            source_turn_id: None,
        });
        let hdr_refs: Vec<(&str, &str)> = headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        for bad_host in [
            "0.0.0.0",
            "169.254.169.254",
            "8.8.8.8",
            "example.com",
            "[::]",
        ] {
            let body = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "lody_report_preview_candidate",
                    "arguments": { "host": bad_host, "port": 3000 }
                }
            })
            .to_string();
            let (status, resp_str) =
                post_mcp_http(&endpoint.url, &endpoint.token, &hdr_refs, &body).await;
            assert_eq!(status, 200);
            let resp: Value = serde_json::from_str(&resp_str).expect("json");
            assert_eq!(
                resp["result"]["isError"], true,
                "expected non-loopback host {bad_host} to be rejected: {resp}"
            );
            let text = resp["result"]["content"][0]["text"].as_str().unwrap_or("");
            assert!(
                text.contains("host_not_loopback"),
                "expected host_not_loopback for {bad_host}, got {text}"
            );
        }

        for good_host in ["localhost", "127.0.0.1", "[::1]"] {
            let body = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_report_preview_candidate",
                    "arguments": { "host": good_host, "port": 3000, "protocol": "http" }
                }
            })
            .to_string();
            let (status, resp_str) =
                post_mcp_http(&endpoint.url, &endpoint.token, &hdr_refs, &body).await;
            assert_eq!(status, 200);
            let resp: Value = serde_json::from_str(&resp_str).expect("json");
            assert!(
                resp["result"]["isError"].as_bool() != Some(true),
                "expected loopback host {good_host} to succeed: {resp}"
            );
        }

        shutdown.cancel();
        task.await.expect("mcp task join");
    }

    #[test]
    fn builtin_tools_publish_explicit_required_without_dollar_schema_and_include_chat_interrupt() {
        let tools = builtin_mcp_tool_definitions();
        let list = tools.as_array().expect("builtin_tools array");
        for tool in list {
            let name = tool["name"].as_str().expect("tool name");
            let schema = &tool["inputSchema"];
            assert!(
                schema.get("required").and_then(Value::as_array).is_some(),
                "{name}.inputSchema must declare an explicit required array"
            );
            assert!(
                schema.get("$schema").is_none(),
                "{name}.inputSchema must not expose $schema"
            );
        }
        for all_optional in [
            "lody_help",
            "lody_session_create_options",
            "lody_session_create",
            "lody_session_chat",
            "lody_session_list",
            "lody_session_history",
        ] {
            let tool = list
                .iter()
                .find(|t| t["name"] == all_optional)
                .unwrap_or_else(|| panic!("missing tool {all_optional}"));
            assert_eq!(tool["inputSchema"]["required"], json!([]));
        }
        let chat = list
            .iter()
            .find(|t| t["name"] == "lody_session_chat")
            .expect("lody_session_chat");
        let expected_modes = json!(["queue", "steer", "interrupt"]);
        assert_eq!(
            chat["inputSchema"]["properties"]["deliveryMode"]["enum"],
            expected_modes
        );
        assert_eq!(
            chat["inputSchema"]["properties"]["defaults"]["properties"]["deliveryMode"]["enum"],
            expected_modes
        );
        assert_eq!(
            chat["inputSchema"]["properties"]["items"]["items"]["properties"]["deliveryMode"]["enum"],
            expected_modes
        );
    }

    #[test]
    fn optional_null_normalization_unblocks_strict_clients_without_dropping_nullable_or_strict_checks()
     {
        // lody_help accepts explicit null on optional fields while keeping mutual-exclusion and unknown-key errors.
        let index = crate::mcp_skills::handle_lody_help_enhanced(&json!({
            "command": null,
            "action": null,
            "detail": null,
            "section": null
        }));
        assert_ne!(index["isError"], true);
        let full = crate::mcp_skills::handle_lody_help_enhanced(&json!({
            "command": "lody_session_chat",
            "action": null,
            "detail": "full",
            "section": null
        }));
        assert_ne!(full["isError"], true);
        let batch = crate::mcp_skills::handle_lody_help_enhanced(&json!({
            "command": "lody_session_chat",
            "action": null,
            "detail": null,
            "section": "batch"
        }));
        assert_ne!(batch["isError"], true);
        let conflict = crate::mcp_skills::handle_lody_help_enhanced(&json!({
            "command": "lody_session_chat",
            "detail": "full",
            "section": "batch"
        }));
        assert_eq!(conflict["isError"], true);
        assert_eq!(
            conflict["content"][0]["text"],
            "Pass detail or section, not both."
        );
        let unknown = crate::mcp_skills::handle_lody_help_enhanced(&json!({
            "command": "lody_session_chat",
            "extra": null
        }));
        assert_eq!(unknown["isError"], true);

        // lody_session_chat strips optional nulls across top-level and nested item objects, preserving unknown keys.
        let chat_single = normalize_tool_args(
            "lody_session_chat",
            &json!({
                "operationId": "op-1",
                "sessionId": "sess-1",
                "prompt": "hi",
                "deliveryMode": null,
                "items": null,
                "defaults": null,
                "quotes": null,
                "attachments": null,
                "unknownKey": null
            }),
        );
        assert_eq!(
            chat_single,
            json!({
                "operationId": "op-1",
                "sessionId": "sess-1",
                "prompt": "hi",
                "unknownKey": null
            })
        );

        let chat_batch = normalize_tool_args(
            "lody_session_chat",
            &json!({
                "operationId": "op-2",
                "sessionId": null,
                "prompt": null,
                "defaults": null,
                "items": [{ "sessionId": "sess-1", "prompt": "hi", "label": null, "deliveryMode": null }]
            }),
        );
        assert_eq!(
            chat_batch,
            json!({
                "operationId": "op-2",
                "items": [{ "sessionId": "sess-1", "prompt": "hi" }]
            })
        );

        // Explicitly nullable fields (`cursor: null`) and required non-nullable fields (`sessionId: null`) stay intact.
        let list_args = normalize_tool_args(
            "lody_session_list",
            &json!({ "cursor": null, "query": null }),
        );
        assert_eq!(list_args, json!({ "cursor": null }));

        let cancel_args = normalize_tool_args("lody_session_cancel", &json!({ "sessionId": null }));
        assert_eq!(cancel_args, json!({ "sessionId": null }));

        // Discriminated union branches strip optional nulls on the matched branch (`workContext.branch: null`).
        let create_args = normalize_tool_args(
            "lody_session_create",
            &json!({
                "operationId": "op-3",
                "prompt": "hi",
                "workContext": { "kind": "github", "repo": "owner/repo", "branch": null },
                "items": null,
                "defaults": null
            }),
        );
        assert_eq!(
            create_args,
            json!({
                "operationId": "op-3",
                "prompt": "hi",
                "workContext": { "kind": "github", "repo": "owner/repo" }
            })
        );
    }

    #[tokio::test]
    async fn mcp_http_server_clears_endpoint_on_shutdown_and_abort() {
        let svc = Arc::new(RecordingMcpAppService::new());
        let shutdown = CancellationToken::new();
        let (endpoint, task) = start_mcp_http_server(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "m-local",
            "test-ver",
            shutdown.clone(),
        )
        .await
        .expect("start mcp http server");
        assert_eq!(
            svc.mcp_endpoint.lock().as_ref().map(|e| e.url.as_str()),
            Some(endpoint.url.as_str())
        );

        shutdown.cancel();
        task.await.expect("mcp task should shut down cleanly");
        assert!(
            svc.mcp_endpoint.lock().is_none(),
            "mcp_endpoint must be cleared when server stops"
        );

        // Also verify aborting the task clears the endpoint without clobbering a replacement.
        let shutdown2 = CancellationToken::new();
        let (endpoint2, task2) = start_mcp_http_server(
            Arc::clone(&svc) as Arc<dyn ApplicationService>,
            "m-local",
            "test-ver",
            shutdown2,
        )
        .await
        .expect("start second mcp http server");
        assert_eq!(
            svc.mcp_endpoint.lock().as_ref().map(|e| e.url.as_str()),
            Some(endpoint2.url.as_str())
        );

        task2.abort();
        let join_err = task2
            .await
            .expect_err("aborted mcp task should report join error");
        assert!(join_err.is_cancelled());
        assert!(
            svc.mcp_endpoint.lock().is_none(),
            "mcp_endpoint must be cleared when server task aborts"
        );
    }
}
