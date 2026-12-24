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
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            self.commands.lock().push(cmd);
            Ok(AppResponse::McpOrchestration(
                lody_app::McpOrchestrationOutcome::Json {
                    payload: json!({ "state": "active" }),
                },
            ))
        }

        fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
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

#[test]
fn validate_schedule_project_ref_accepts_gitlab_and_rejects_invalid() {
    let valid = validate_schedule_project_ref(&json!({
        "kind": "gitlab",
        "remoteRepo": {
            "provider": "gitlab",
            "baseUrl": "https://git.corp.example:8443/gitlab/",
            "repoPath": "/team/sub/service.git",
        },
        "branch": " main ",
    }))
    .expect("valid gitlab project ref");
    assert_eq!(
        valid,
        json!({
            "kind": "gitlab",
            "remoteRepo": {
                "provider": "gitlab",
                "baseUrl": "https://git.corp.example:8443/gitlab",
                "repoPath": "team/sub/service",
            },
            "branch": "main",
        })
    );

    for bad in [
        json!({
            "kind": "gitlab",
            "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.com", "repoPath": "org/repo" }
        }),
        json!({
            "kind": "gitlab",
            "remoteRepo": { "provider": "github", "baseUrl": "https://gitlab.com", "repoPath": "org/repo" },
            "branch": "main"
        }),
        json!({
            "kind": "gitlab",
            "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.com", "repoPath": "single" },
            "branch": "main"
        }),
        json!({
            "kind": "gitlab",
            "remoteRepo": { "provider": "gitlab", "baseUrl": "ftp://gitlab.com", "repoPath": "org/repo" },
            "branch": "main"
        }),
        json!({
            "kind": "gitlab",
            "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.com", "repoPath": "org/repo" },
            "branch": "main",
            "extra": 1
        }),
    ] {
        assert!(
            validate_schedule_project_ref(&bad).is_err(),
            "expected error for {bad}"
        );
    }
}

#[tokio::test]
async fn execute_tool_call_appends_help_reminder_on_error_and_inbox_notice_on_success() {
    struct NoticeService;
    impl ApplicationService for NoticeService {
        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::InvalidInput, "bad input"))
        }
        fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
            Ok(AppResponse::McpCatalog(lody_app::McpCatalogOutcome::Json {
                payload: json!({ "ok": true }),
            }))
        }
        fn mcp_unread_inbox_notice(
            &self,
            _caller: &VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
        ) -> Option<String> {
            Some(
                "[Lody Inbox] 1 completed operation unread: op-1 (succeeded). Available via lody_operation (action \"get\")."
                    .to_string(),
            )
        }
    }

    let dispatcher = McpDispatcher::new(Arc::new(NoticeService), "test-ver");
    let ctx = McpRequestContext {
        workspace_id: WorkspaceId("ws-1".into()),
        session_id: SessionId("sess-1".into()),
        source_turn_id: None,
        machine_id: "m-1".into(),
        workdir: "/tmp".into(),
    };
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(lody_ports::UserId("u-1".into())),
    };

    // Error on an action tool appends reminder with command + action.
    let err_res = dispatcher
        .call_tool(&ctx, &caller, "lody_operation", &json!({ "action": "get" }))
        .await;
    assert_eq!(err_res["isError"], true);
    let err_blocks = err_res["content"].as_array().unwrap();
    assert!(
        err_blocks.last().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("lody_help({command:\"lody_operation\",action:\"get\"})")
    );

    // Success on a non-help tool appends the unread inbox notice.
    let ok_res = dispatcher
        .call_tool(
            &ctx,
            &caller,
            "lody_catalog",
            &json!({ "action": "machines" }),
        )
        .await;
    assert_eq!(ok_res["isError"], false);
    let ok_blocks = ok_res["content"].as_array().unwrap();
    assert_eq!(
        ok_blocks.last().unwrap()["text"].as_str(),
        Some(
            "[Lody Inbox] 1 completed operation unread: op-1 (succeeded). Available via lody_operation (action \"get\")."
        )
    );

    // lody_help itself never appends either notice or reminder.
    let help_err = dispatcher
        .call_tool(&ctx, &caller, "lody_help", &json!({ "detail": "summary" }))
        .await;
    assert_eq!(help_err["content"].as_array().unwrap().len(), 1);
}
