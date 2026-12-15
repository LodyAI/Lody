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
use std::sync::Arc;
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

fn builtin_mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "lody_help",
            "description": "Read documentation for a built-in Lody MCP command.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 100,
                        "description": "Command name; omit for the command index."
                    },
                    "action": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 100,
                        "description": "One action of an action tool."
                    },
                    "detail": {
                        "type": "string",
                        "enum": ["full"]
                    },
                    "section": {
                        "type": "string",
                        "enum": ["batch", "legacy"]
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_create",
            "description": "Create or resume a delegated session in the current workspace and return an Operation snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operationId": { "type": "string", "minLength": 1 },
                    "prompt": { "type": "string", "minLength": 1 },
                    "workContext": { "type": "object" },
                    "agentConfigId": { "type": "string" },
                    "agentRoleId": { "type": "string" },
                    "agentRoleMachineId": { "type": "string" },
                    "title": { "type": "string" },
                    "machineId": { "type": "string" },
                    "standalone": { "type": "boolean" },
                    "parentConversationId": { "type": ["string", "null"] },
                    "useCurrentSessionAsParent": { "type": "boolean" },
                    "deliveryMode": { "type": "string" },
                    "modeId": { "type": "string" },
                    "modelId": { "type": "string" },
                    "configOptionValues": { "type": "object" },
                    "mcpServerIds": { "type": "array", "items": { "type": "string" } },
                    "deadlineSeconds": { "type": "number" },
                    "resume": { "type": "boolean" },
                    "attachments": { "type": "array" },
                    "items": { "type": "array" },
                    "defaults": { "type": "object" },
                    "wait": { "type": "boolean" },
                    "adapterId": { "type": "string" },
                    "sessionId": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_chat",
            "description": "Send a follow-up turn to a local session (queue, steer, or interrupt) and return an Operation snapshot.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "minLength": 1 },
                    "operationId": { "type": "string", "minLength": 1 },
                    "prompt": { "type": "string", "minLength": 1 },
                    "deliveryMode": { "type": "string", "enum": ["queue", "steer", "interrupt"] },
                    "steerActiveTurn": { "type": "boolean" },
                    "quotes": { "type": "array" },
                    "modeId": { "type": "string" },
                    "modelId": { "type": "string" },
                    "configOptionValues": { "type": "object" },
                    "mcpServerIds": { "type": "array", "items": { "type": "string" } },
                    "deadlineSeconds": { "type": "number" },
                    "attachments": { "type": "array" },
                    "items": { "type": "array" },
                    "defaults": { "type": "object" },
                    "wait": { "type": "boolean" }
                },
                "required": ["sessionId", "prompt"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_cancel",
            "description": "Request stopping the current turn of a session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "minLength": 1 }
                },
                "required": ["sessionId"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_list",
            "description": "Search and filter workspace sessions for discovery. Excludes archived sessions by default.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Filter by session title substring." },
                    "machineId": { "type": "string", "description": "Filter by machine ID." },
                    "agentConfigId": { "type": "string", "description": "Filter by agent provider/config ID." },
                    "agentRoleId": { "type": "string", "description": "Filter by agent role ID." },
                    "archive": { "type": "string", "enum": ["active", "archived", "any"], "description": "Archive visibility scope. Defaults to active." },
                    "createdBy": { "type": "string", "description": "Filter by creator filter (\"me\")." },
                    "openedBy": { "type": "string", "description": "Filter by opener ID." },
                    "parentConversation": { "type": "string", "description": "Filter by parent session URI/ID." },
                    "parent": { "type": "string", "description": "Alias for parentConversation." },
                    "executionState": { "type": "string", "enum": ["busy", "idle"], "description": "Filter by live execution state." },
                    "executionContext": {
                        "type": "object",
                        "oneOf": [
                            { "type": "object", "properties": { "kind": { "const": "chat" } }, "required": ["kind"], "additionalProperties": false },
                            { "type": "object", "properties": { "kind": { "const": "github" }, "repo": { "type": "string" } }, "required": ["kind", "repo"], "additionalProperties": false },
                            { "type": "object", "properties": { "kind": { "const": "local" }, "projectId": { "type": "string" } }, "required": ["kind", "projectId"], "additionalProperties": false }
                        ]
                    },
                    "pullRequest": {
                        "type": "object",
                        "properties": {
                            "url": { "type": "string" },
                            "number": { "type": "integer", "minimum": 1 },
                            "exists": { "type": "boolean" },
                            "state": { "type": "string", "enum": ["open", "closed", "merged"] },
                            "draft": { "type": "boolean" }
                        },
                        "additionalProperties": false
                    },
                    "updatedAfter": { "type": "string", "description": "Filter to sessions updated on or after an ISO-8601 timestamp." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "cursor": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_history",
            "description": "Read turns from a session's persisted history with token-bounded truncation.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID, URI, title, or \"current\". Defaults to the current session." },
                    "cursor": { "type": "string", "description": "Opaque pagination cursor from a previous lody_session_history response." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Max turns per page (1-50). Defaults to 10." },
                    "direction": { "type": "string", "enum": ["backward", "forward"], "description": "Pagination direction. Defaults to backward." },
                    "role": { "type": "string", "enum": ["user", "assistant", "all"], "description": "Filter content to user prompts, assistant replies, or all (default)." },
                    "since": { "type": "string", "description": "Filter to turns updated on or after this ISO timestamp." },
                    "maxChars": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Truncate each entry text to this many characters; cut entries carry truncated and originalChars. With turnId: exact characters to read." },
                    "maxTokens": { "type": "integer", "minimum": 1, "maximum": 32000, "description": "Estimated token budget for the response (default 8000, max 32000) to avoid host tool-output truncation." },
                    "format": { "type": "string", "enum": ["compact", "json"], "description": "Output format: json (default) or compact markdown text." },
                    "turnId": { "type": "string", "description": "Inspect one specific turn in detail with offset paging." },
                    "offset": { "type": "integer", "minimum": 0, "description": "Character offset within the turn when turnId is set." },
                    "verbose": { "type": "boolean", "description": "Return complete author records." }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_status_many",
            "description": "Batch read live status snapshots for one or more sessions.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionIds": {
                        "type": "array",
                        "items": { "type": "string", "minLength": 1 },
                        "minItems": 1,
                        "maxItems": 50
                    }
                },
                "required": ["sessionIds"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_catalog",
            "description": "Read-only workspace listings: machines, projects, MCP servers, agent configs, agent Roles, Schedules and members.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["machines", "projects", "mcp_servers", "agent_configs", "agent_roles", "schedules", "members"],
                        "description": "machines{query, limit, cursor, onlineStatus, includeResources, verbose} | projects | mcp_servers | agent_configs | agent_roles | schedules | members"
                    },
                    "arguments": {
                        "type": "object",
                        "description": "Fields of the chosen action."
                    }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_schedule",
            "description": "Propose scheduled work or a change to an owned Schedule for user confirmation, or pause an owned Schedule.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["propose", "propose_edit", "pause"],
                        "description": "propose | propose_edit | pause"
                    },
                    "arguments": {
                        "type": "object",
                        "description": "Fields of the chosen action; lody_help({command, action}) lists them."
                    }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_automation",
            "description": "Run commands beyond the current turn, register background conditions, and manage Session settings.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "object" }
                },
                "required": ["command"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_operation",
            "description": "Inspect delegated asynchronous operations owned by this session: get one by operationId or list recent operations.",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["get", "list"] },
                    "operationId": { "type": "string" },
                    "state": { "type": "string", "enum": ["active", "finished"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                    "cursor": { "type": "string" },
                    "arguments": { "type": "object" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_operation_cancel",
            "description": "Cancel one owned asynchronous request; stopping its target turns is best-effort.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operationId": { "type": "string", "minLength": 1 }
                },
                "required": ["operationId"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_create_options",
            "description": "Discover this Session/worktree mode and available machine, project and agent configuration choices.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "machineId": { "type": "string", "minLength": 1 },
                    "repoQuery": { "type": "string", "minLength": 1 },
                    "agentConfigQuery": { "type": "string", "minLength": 1 },
                    "localProjectQuery": { "type": "string", "minLength": 1 }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_manage",
            "description": "Manage Sessions: rename, archive, settle, change logical parent, and link, unlink or list pull requests (PR) of this Session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["rename", "archive", "set_parent", "settle", "pr_link", "pr_unlink", "pr_list"],
                        "description": "archive{sessionId|sessionIds} | rename{sessionId?,title|items} | settle | set_parent | pr_link | pr_unlink | pr_list"
                    },
                    "arguments": {
                        "type": "object",
                        "description": "Fields of the chosen action."
                    }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_agent_role",
            "description": "Propose a new agent Role or edits to a saved one; the user must press Save. Read Roles with lody_catalog.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["create", "update"] },
                    "arguments": { "type": "object" }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_mcp_configure",
            "description": "Add an MCP server for later turns on explicit user request; user review and selection are required.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "description": { "type": "string", "minLength": 1, "maxLength": 1024 },
                    "connection": { "type": "object" }
                },
                "required": ["name", "connection"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_session_queue",
            "description": "Inspect or withdraw pending queued inputs without cancelling an active turn.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "withdraw"] },
                    "sessionId": { "type": "string", "minLength": 1 },
                    "userTurnId": { "type": "string" }
                },
                "required": ["action", "sessionId"],
                "additionalProperties": false
            }
        },
        {
            "name": "lody_report_preview_candidate",
            "description": "Report the current local web dev server so Lody can prepare its Browser preview.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "minLength": 1 },
                    "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                    "protocol": { "type": "string" },
                    "path": { "type": "string" },
                    "devServerType": { "type": "string" },
                    "command": { "type": "string" },
                    "cwd": { "type": "string" },
                    "pid": { "type": "integer" }
                },
                "required": ["host", "port"],
                "additionalProperties": false
            }
        },
        mcp_upload::upload_tool_definition(),
        mcp_today::today_tool_definition(),
        mcp_today::today_edit_tool_definition(),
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

async fn execute_tool_call(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    tool_name: &str,
    args: &Value,
) -> Value {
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
                    Ok(Ok(out)) => mcp_tool_result(&json!({ "ok": true, "proposal": out }), false),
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
                Ok(Ok(AppResponse::ScheduleProposed(out))) => {
                    mcp_tool_result(&json!({ "ok": true, "proposal": out }), false)
                }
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
            let Some(action) = args.get("action").and_then(Value::as_str) else {
                return mcp_tool_result(
                    &json!({ "ok": false, "code": "INVALID_INPUT", "error": "action is required" }),
                    true,
                );
            };
            let Some(target_sid) = args
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            else {
                return mcp_tool_result(
                    &json!({ "ok": false, "code": "INVALID_INPUT", "error": "sessionId is required" }),
                    true,
                );
            };
            let session_id = SessionId(target_sid.to_string());
            match action {
                "list" => {
                    let q = AppQuery::ListSessionQueue {
                        workspace_id: ctx.workspace_id.clone(),
                        session_id,
                    };
                    match tokio::task::spawn_blocking(move || service.query(&caller, q)).await {
                        Ok(Ok(AppResponse::SessionQueueListed { items, .. })) => {
                            mcp_tool_result(&json!({ "ok": true, "items": items }), false)
                        }
                        Ok(Ok(_)) => {
                            mcp_tool_result(&json!({ "error": "unexpected response" }), true)
                        }
                        Ok(Err(err)) => mcp_tool_result(
                            &json!({ "ok": false, "code": mcp_error_code(&err), "error": err.message }),
                            true,
                        ),
                        Err(err) => mcp_tool_result(&json!({ "error": err.to_string() }), true),
                    }
                }
                "withdraw" => {
                    let Some(user_turn_id) = args
                        .get("userTurnId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    else {
                        return mcp_tool_result(
                            &json!({ "ok": false, "code": "INVALID_INPUT", "error": "userTurnId is required" }),
                            true,
                        );
                    };
                    let cmd = AppCommand::WithdrawQueuedInput {
                        workspace_id: ctx.workspace_id.clone(),
                        session_id,
                        turn_id: TurnId(user_turn_id.to_string()),
                    };
                    match tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await {
                        Ok(Ok(AppResponse::QueuedInputWithdrawn {
                            turn_id, withdrawn, ..
                        })) => mcp_tool_result(
                            &json!({
                                "ok": true,
                                "userTurnId": turn_id.0,
                                "withdrawn": withdrawn,
                            }),
                            false,
                        ),
                        Ok(Ok(_)) => {
                            mcp_tool_result(&json!({ "error": "unexpected response" }), true)
                        }
                        Ok(Err(err)) => mcp_tool_result(
                            &json!({ "ok": false, "code": mcp_error_code(&err), "error": err.message }),
                            true,
                        ),
                        Err(err) => mcp_tool_result(&json!({ "error": err.to_string() }), true),
                    }
                }
                other => mcp_tool_result(
                    &json!({ "ok": false, "code": "INVALID_INPUT", "error": format!("unknown session_queue action '{other}'") }),
                    true,
                ),
            }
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
                reported_at_ms: now_ms,
            };
            let cmd = AppCommand::ReportPreviewCandidate {
                workspace_id: ctx.workspace_id.clone(),
                candidate,
            };
            match tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await {
                Ok(Ok(AppResponse::PreviewCandidateReported(candidate))) => {
                    mcp_tool_result(&json!({ "ok": true, "candidate": candidate }), false)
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
        Some(reply) => (StatusCode::OK, Json(reply)).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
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

    let task = tokio::spawn(async move {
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

    struct RecordingMcpAppService {
        ids: Arc<SequentialIdGenerator>,
        clock: Arc<VirtualClock>,
        recorded_calls: Mutex<Vec<(VerifiedPrincipal, String)>>,
    }

    impl RecordingMcpAppService {
        fn new() -> Self {
            Self {
                ids: Arc::new(SequentialIdGenerator::new(1)),
                clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                recorded_calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl ApplicationService for RecordingMcpAppService {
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
}
