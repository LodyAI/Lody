#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use super::*;

#[tokio::test]
async fn anti_hol_p0_preempts_p2_chunked_snapshot_stream() {
    // Verify OutboundQueue schedules P0 frames strictly ahead of queued P2 64 KiB chunks.
    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let big_snapshot = vec![0x5Au8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 8]; // 512 KiB -> 8 P2 chunks
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(9),
            header: Some(HybridFrameHeader {
                stream_key: Some("doc-big".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &big_snapshot,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue P2 chunks");
    assert_eq!(queue.queued_messages(), 8);

    // Pop first P2 chunk (simulating in-flight chunk 0 on the wire).
    let (first, _, _) = queue.pop_next_action().expect("first P2 chunk");
    match first {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::DocOpenSnapshot);
            assert_eq!(f.flags & WIRE_FLAG_FIN, 0);
        }
        other => panic!("expected Wire chunk 0, got {other:?}"),
    }

    // Now inject a P0 Ping AND a P0 Cancel/Stop JSON-RPC response while 7 P2 chunks remain!
    queue.enqueue_control_p0(WireFrameKind::Ping, None);
    queue.enqueue_json_response(
        WirePriority::P0,
        &JsonRpcResponse::ok(
            RequestId::String("cancel-1".to_string()),
            json!({ "stopped": true }),
        ),
    );

    let (p0_first, _, _) = queue.pop_next_action().expect("P0 Ping");
    let (p0_second, _, _) = queue.pop_next_action().expect("P0 Cancel");
    match p0_first {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::Ping);
        }
        other => panic!("expected P0 Ping ahead of P2, got {other:?}"),
    }
    match p0_second {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::RpcJson);
        }
        other => panic!("expected P0 Cancel ahead of P2, got {other:?}"),
    }

    // Also verify end-to-end over a real UDS socket: P2 response chunks + P0 Ping/Pong.
    struct LargeMcpAgentPort {
        inner: StubAgentRunnerPort,
        payload_bytes: usize,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for LargeMcpAgentPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            _params: McpCallToolParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpCallToolResult> {
            Ok(lody_app_protocol::McpCallToolResult {
                is_error: false,
                content: json!({ "blob": "A".repeat(self.payload_bytes) }),
            })
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> lody_ports::PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("hol.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let large_len = MAX_WIRE_FRAME_PAYLOAD_BYTES * 6 + 500;
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(LargeMcpAgentPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            payload_bytes: large_len,
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-hol".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");

    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(&mut host, ClientRole::DesktopHost, "host-hol", None, "host").await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-hol", "sessionId": "s-hol", "turnId": "t-hol" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut runner,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-hol",
        vec!["raw-pipe-v1".to_string()],
        None,
        None,
    )
    .await;

    // Trigger P2 >384 KiB chunked RpcJson reply and immediately send P0 Ping.
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": "big" })),
        ))
        .await;
    let ping = WireFrame::control(WireFrameKind::Ping, runner.last_ack, None).expect("ping");
    runner.send_frame(&ping).await;

    let mut saw_pong = false;
    let mut reply_blob_len = None;
    while !saw_pong || reply_blob_len.is_none() {
        let raw = runner.recv_raw_wire_frame().await.expect("raw frame");
        if raw.kind == WireFrameKind::Pong {
            saw_pong = true;
        }
        if let Some(msg) = runner.reassembler.push(raw).expect("reassemble") {
            match msg.kind {
                WireFrameKind::RpcJson => {
                    let resp: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("resp");
                    if resp.id == RequestId::Number(10) {
                        assert!(resp.error.is_none());
                        let res: lody_app_protocol::McpCallToolResult =
                            serde_json::from_value(resp.result.expect("res")).expect("decode");
                        reply_blob_len = res.content["blob"].as_str().map(str::len);
                    }
                }
                WireFrameKind::Pong => saw_pong = true,
                other => panic!("unexpected {other:?}"),
            }
        }
    }
    assert_eq!(reply_blob_len, Some(large_len));

    server.shutdown().await;
}

#[tokio::test]
async fn outbound_16mib_budget_triggers_busy_32001_without_oom() {
    // 1. Verify default 16 MiB byte budget fails fast with -32001 Busy without unbounded growth.
    assert_eq!(
        OutboundQueueConfig::default().max_bytes,
        OUTBOUND_BYTE_BUDGET_BYTES
    );
    assert_eq!(OUTBOUND_BYTE_BUDGET_BYTES, 16 * 1024 * 1024);

    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let chunk_1m = vec![0x33u8; 1024 * 1024]; // 1 MiB logical (~1,048,864 wire bytes across 16 chunks)
    let mut accepted = 0usize;
    let mut saw_busy = None;
    for i in 0..20 {
        match queue.try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocRemoteUpdate,
            base_flags: 0,
            stream_id: Some((i + 1) as u16),
            header: None,
            payload: &chunk_1m,
            record_in_replay: false,
            cas_lease: None,
        }) {
            Ok(()) => accepted += 1,
            Err(OutboundEnqueueError::Busy(busy)) => {
                saw_busy = Some(busy);
                break;
            }
            Err(OutboundEnqueueError::PayloadTooLarge(other)) => {
                panic!("1 MiB message should not exceed 16 MiB single-message ceiling: {other:?}")
            }
        }
    }
    assert!((15..=16).contains(&accepted), "accepted={accepted}");
    let busy_err = saw_busy.expect("16 MiB budget must trigger Busy overload");
    assert!(queue.queued_bytes() <= OUTBOUND_BYTE_BUDGET_BYTES);
    assert!(busy_err.queued_bytes <= OUTBOUND_BYTE_BUDGET_BYTES);

    // 2. Real slow-consumer UDS socket test: client stops reading while server pushes responses
    // past the 16 MiB budget -> fails fast with -32001 Busy and never OOMs.
    struct OneMibMcpPort {
        inner: StubAgentRunnerPort,
        blob: String,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for OneMibMcpPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            _params: McpCallToolParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpCallToolResult> {
            Ok(lody_app_protocol::McpCallToolResult {
                is_error: false,
                content: json!({ "blob": self.blob }),
            })
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> lody_ports::PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("budget.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(OneMibMcpPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            blob: "M".repeat(1024 * 1024),
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-budget".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-budget",
        None,
        "host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-budget", "sessionId": "s-budget", "turnId": "t-budget" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut slow_client = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut slow_client,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "slow-runner",
        vec!["raw-pipe-v1".to_string()],
        None,
        None,
    )
    .await;

    // Issue 20 x 1 MiB RPC calls WITHOUT reading from `slow_client` (> 16 MiB budget).
    for id in 10..30i64 {
        slow_client
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_MCP_CALL_TOOL,
                Some(json!({ "toolName": "one-mib" })),
            ))
            .await;
    }

    let mut saw_busy_code = false;
    for _ in 0..64 {
        let Some(msg) = slow_client.recv_message().await else {
            break;
        };
        if msg.kind == WireFrameKind::RpcJson {
            let val: Value = serde_json::from_slice(&msg.payload).expect("json");
            if (val.get("method").and_then(Value::as_str) == Some("server/overloaded")
                && val["params"]["code"].as_i64() == Some(error_codes::BUSY))
                || val["error"]["code"].as_i64() == Some(error_codes::BUSY)
            {
                saw_busy_code = true;
                break;
            }
        }
    }
    assert!(
        saw_busy_code,
        "slow consumer must receive -32001 BUSY on >16 MiB outbound overload"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn disconnect_and_reconnect_replay_replays_unacked_frames_losslessly() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("replay.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf())),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-replay".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-replay",
        None,
        "host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-replay", "sessionId": "s-replay", "turnId": "t-replay" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    // Connection 1: receive and ack responses 1..=2, then observe responses 3..=5
    // WITHOUT acking them before abruptly dropping the UDS socket.
    let mut runner1 = RawPipeClient::connect(&sock_path).await;
    let init1 = pipe_handshake(
        &mut runner1,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-replay-1",
    )
    .await;
    let conn_id = init1.assigned_connection_id.clone();

    for req_id in [10i64, 11i64] {
        runner1
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_MCP_LIST_TOOLS,
                Some(json!({})),
            ))
            .await;
    }
    let m1 = runner1.recv_message().await.expect("m1");
    let m2 = runner1.recv_message().await.expect("m2");
    assert_eq!(m1.kind, WireFrameKind::RpcJson);
    assert_eq!(m2.kind, WireFrameKind::RpcJson);
    let acked_seq = m2.seq_id;
    runner1.send_ack(acked_seq).await;

    // Deterministic barrier: Ping/Pong ensures the server processed Ack(acked_seq) before #3..#5.
    runner1
        .send_frame(&WireFrame::control(WireFrameKind::Ping, acked_seq, None).expect("ping"))
        .await;
    let pong = runner1.recv_message().await.expect("pong");
    assert_eq!(pong.kind, WireFrameKind::Pong);

    for req_id in [12i64, 13i64, 14i64] {
        runner1
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_MCP_CALL_TOOL,
                Some(json!({ "toolName": format!("tool-{req_id}") })),
            ))
            .await;
    }
    let m3 = runner1.recv_message().await.expect("m3");
    let m4 = runner1.recv_message().await.expect("m4");
    let m5 = runner1.recv_message().await.expect("m5");
    assert_eq!(m3.kind, WireFrameKind::RpcJson);
    assert_eq!(m4.kind, WireFrameKind::RpcJson);
    assert_eq!(m5.kind, WireFrameKind::RpcJson);
    drop(runner1); // Abrupt UDS disconnect without WireFrameKind::Close!

    // Wait deterministically until server retains `conn_id` in ReplayRegistry.
    let mut retained_ready = false;
    for _ in 0..100 {
        if state.replays.contains(&conn_id) {
            retained_ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        retained_ready,
        "server must retain replay slot on abrupt UDS drop"
    );

    // Reconnecting with mismatched instance_id must fail closed (Forbidden).
    let mut bad_resume = RawPipeClient::connect(&sock_path).await;
    bad_resume
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::AgentRunner,
                    token: mint.runner_token.clone(),
                    client_instance_id: "wrong-instance".to_string(),
                    invocation_token: mint.invocation_token.clone(),
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(conn_id.clone()),
                    last_ack_id: Some(acked_seq),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let bad_resp: JsonRpcResponse =
        serde_json::from_value(bad_resume.recv_text_json().await).expect("bad resume resp");
    assert_eq!(
        bad_resp.error.expect("mismatch error").code,
        error_codes::FORBIDDEN
    );
    drop(bad_resume);

    // Reconnect with matching role + client_instance_id + last_ack_id = acked_seq!
    let mut runner2 = RawPipeClient::connect(&sock_path).await;
    let init2 = pipe_handshake_with_opts(
        &mut runner2,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-replay-1",
        vec!["raw-pipe-v1".to_string()],
        Some(conn_id.clone()),
        Some(acked_seq),
    )
    .await;
    assert!(init2.resumed);
    assert_eq!(init2.assigned_connection_id, conn_id);
    assert_eq!(init2.replayed_frames, 3);

    let r3 = runner2.recv_message().await.expect("r3");
    let r4 = runner2.recv_message().await.expect("r4");
    let r5 = runner2.recv_message().await.expect("r5");
    for (msg, expected_id) in [(&r3, 12i64), (&r4, 13i64), (&r5, 14i64)] {
        assert_eq!(msg.kind, WireFrameKind::RpcJson);
        let parsed: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("replayed json");
        assert_eq!(parsed.id, RequestId::Number(expected_id));
    }
    assert!(r3.seq_id > acked_seq && r4.seq_id > r3.seq_id && r5.seq_id > r4.seq_id);

    // Explicit WireFrameKind::Close discards replay slot -> subsequent resume fails Conflict.
    runner2.send_close().await;
    let server_close = runner2.recv_message().await;
    assert!(
        server_close.is_none()
            || server_close
                .as_ref()
                .is_some_and(|m| m.kind == WireFrameKind::Close)
    );
    drop(runner2);

    let mut after_close = RawPipeClient::connect(&sock_path).await;
    after_close
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::AgentRunner,
                    token: mint.runner_token,
                    client_instance_id: "runner-replay-1".to_string(),
                    invocation_token: mint.invocation_token,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(conn_id),
                    last_ack_id: Some(r5.seq_id),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let after_resp: JsonRpcResponse =
        serde_json::from_value(after_close.recv_text_json().await).expect("after close resp");
    assert_eq!(
        after_resp.error.expect("expired slot").code,
        error_codes::CONFLICT
    );

    server.shutdown().await;
}

#[tokio::test]
async fn cas_0600_blob_ref_verifies_sha256_and_rejects_tampering_and_traversal() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("cas.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-cas", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(&mut host, ClientRole::DesktopHost, "host-cas", None, "host").await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_UI_MINT_TOKEN,
        Some(json!({})),
    ))
    .await;
    let mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-cas",
    )
    .await;

    // 1. Write > 1 MiB blob into 0600 CAS store and verify permissions.
    let big_blob: Vec<u8> = (0..(1024 * 1024 + 4096)).map(|i| (i % 251) as u8).collect();
    let cas_ref = state.cas.write_blob(&big_blob).expect("write CAS blob");
    assert_eq!(cas_ref.byte_length, big_blob.len() as u64);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&cas_ref.path)
            .expect("stat CAS file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "CAS blob must enforce 0600 permissions");
    }

    // 2. Submit EncryptedAttachmentChunk via WIRE_FLAG_CAS_REF (empty inline payload).
    let seq_upd = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_upd,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-upd-1".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("att-cas-1".to_string()),
            cas_ref: Some(cas_ref.clone()),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let upd_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("cas upd resp");
    assert!(
        upd_resp.error.is_none(),
        "CAS attachment failed: {:?}",
        upd_resp.error
    );
    assert_eq!(
        upd_resp
            .result
            .as_ref()
            .and_then(|r| r["acceptedBytes"].as_u64()),
        Some(big_blob.len() as u64)
    );

    // 3. Retired DocLocalUpdate with CAS ref is rejected with FORBIDDEN.
    let seq_retired = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::DocLocalUpdate,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_retired,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-retired".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
            cas_ref: Some(cas_ref.clone()),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let retired_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("retired cas resp");
    assert_eq!(
        retired_resp.error.expect("retired frame must fail").code,
        error_codes::FORBIDDEN
    );

    // 4. Negative security tests: traversal, outside path, symlink escape, bad permissions, sha256 tamper.
    // 4a. Path traversal (`..`) rejected.
    let seq_trav = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_trav,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-trav".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
            cas_ref: Some(CasBlobRef {
                path: format!("{}/../../etc/passwd", state.cas.canonical_root().display()),
                sha256: "a".repeat(64),
                byte_length: 10,
            }),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let trav_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("trav resp");
    assert_eq!(
        trav_resp.error.expect("traversal must fail").code,
        error_codes::FORBIDDEN
    );

    // 4b. File outside authorized CAS dir rejected.
    let outside_file = dir.path().join("outside.bin");
    fs::write(&outside_file, b"outside").expect("write outside");
    let outside_err = state
        .cas
        .read_verified_blob(&CasBlobRef {
            path: outside_file.to_string_lossy().into_owned(),
            sha256: "0".repeat(64),
            byte_length: 7,
        })
        .expect_err("outside path must be rejected");
    assert_eq!(outside_err.kind, PortErrorKind::Forbidden);

    // 4b-bis. Symlink inside CAS dir pointing outside rejected.
    #[cfg(unix)]
    {
        let symlink_path = state.cas.canonical_root().join("escape.blob");
        std::os::unix::fs::symlink(&outside_file, &symlink_path).expect("create symlink");
        let sym_err = state
            .cas
            .read_verified_blob(&CasBlobRef {
                path: symlink_path.to_string_lossy().into_owned(),
                sha256: "0".repeat(64),
                byte_length: 7,
            })
            .expect_err("symlink inside CAS dir must be rejected");
        assert_eq!(sym_err.kind, PortErrorKind::Forbidden);
    }

    // 4c. Over-permissive 0644 file inside CAS dir rejected on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let bad_perm_ref = state.cas.write_blob(b"perm-test").expect("write perm blob");
        fs::set_permissions(&bad_perm_ref.path, fs::Permissions::from_mode(0o644))
            .expect("chmod 0644");
        let perm_err = state
            .cas
            .read_verified_blob(&bad_perm_ref)
            .expect_err("0644 CAS file must be rejected");
        assert_eq!(perm_err.kind, PortErrorKind::Forbidden);
    }

    // 4d. Tampered sha256 / content rejected.
    let tamper_ref = state
        .cas
        .write_blob(b"original-data")
        .expect("write tamper blob");
    fs::write(&tamper_ref.path, b"tampered-data").expect("overwrite same length");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tamper_ref.path, fs::Permissions::from_mode(0o600))
            .expect("chmod 0600");
    }
    let seq_tamper = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_tamper,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-tamper".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("att-cas-1".to_string()),
            cas_ref: Some(tamper_ref),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let tamper_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("tamper resp");
    assert_eq!(
        tamper_resp.error.expect("tamper must fail").code,
        error_codes::INVALID_PARAMS
    );

    server.shutdown().await;
}

#[tokio::test]
async fn wave_h2a_write_side_seq_preemption_zero_p2_loss_and_mid_stream_replay() {
    use lody_app_server::queue::{ContiguousAckTracker, QueuedOutboundAction};

    // 1. ContiguousAckTracker only advances cumulative ack on gapless prefixes.
    let mut tracker = ContiguousAckTracker::default();
    assert_eq!(tracker.observe(1), 1);
    assert_eq!(tracker.observe(3), 1);
    assert_eq!(tracker.observe(4), 1);
    assert_eq!(tracker.observe(2), 4);

    // 2. Write-side seq assignment under P0/P1 preemption never drops incomplete P2 snapshots!
    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let snap_a = vec![0xAAu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 8]; // 8 chunks
    let snap_b = vec![0xBBu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 4]; // 4 chunks
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(1),
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-1".to_string()),
                stream_key: Some("snap-a".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &snap_a,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue snap_a");
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(2),
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-1".to_string()),
                stream_key: Some("snap-b".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &snap_b,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue snap_b");

    let mut popped_seqs = Vec::new();
    // Pop 2 chunks of snap_a (write-side seqs 1, 2) while leaving 6 chunks queued.
    for expected_seq in 1..=2 {
        let (act, _, _) = queue.pop_next_action().expect("pop p2 chunk");
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, expected_seq);
                popped_seqs.push(f.seq_id);
            }
            other => panic!("expected Wire, got {other:?}"),
        }
    }

    // Interleave P0 RpcJson (e.g. CancelSession response) + P1 RpcJson while snap_a (mid-stream) and snap_b (unsent) sit in queue.
    queue.enqueue_json_response(
        WirePriority::P0,
        &JsonRpcResponse::ok(RequestId::Number(76), json!({ "cancelled": true })),
    );
    queue.enqueue_json_response(
        WirePriority::P1,
        &JsonRpcResponse::ok(RequestId::Number(77), json!({ "ok": true })),
    );
    let mut preempt_max_seq = 0u32;
    for expected_seq in 3..=4 {
        let (act, _, _) = queue.pop_next_action().expect("pop preempt");
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, expected_seq);
                popped_seqs.push(f.seq_id);
                preempt_max_seq = f.seq_id;
            }
            other => panic!("expected Wire, got {other:?}"),
        }
    }

    // Peer cumulative Ack(4) MUST keep BOTH snap_a (incomplete!) and snap_b (unsent!) in ReplayBuffer!
    queue.ack_peer_seq(preempt_max_seq);

    // Pop remaining 6 chunks of snap_a + 4 chunks of snap_b; verify strictly monotonic seqs.
    let mut snap_a_tail = 0usize;
    let mut snap_b_chunks = 0usize;
    while let Some((act, _, _)) = queue.pop_next_action() {
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, popped_seqs.last().copied().unwrap_or(0) + 1);
                popped_seqs.push(f.seq_id);
                if f.stream_id == 1 {
                    snap_a_tail += 1;
                } else if f.stream_id == 2 {
                    snap_b_chunks += 1;
                }
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(snap_a_tail, 6);
    assert_eq!(snap_b_chunks, 4);
    assert_eq!(popped_seqs, (1..=14).collect::<Vec<_>>());

    // 3. Simulate mid-stream abrupt drop at `ack_id = preempt_max_seq` (4) after partial send:
    // ReplayBuffer must replay complete logical `snap_a` (8 chunks, chunk 0 header intact) & `snap_b` (4 chunks)!
    let (_next_seq, _next_stream, mut replay) = queue.snapshot_replay_state();
    let drained = replay
        .drain_since(preempt_max_seq)
        .expect("drain_since mid-stream");
    assert_eq!(drained.len(), 2, "must retain both P2 logical snapshots");
    assert_eq!(drained[0].frames.len(), 8);
    assert_eq!(drained[1].frames.len(), 4);

    let replay_queue = OutboundQueue::new(OutboundQueueConfig::default());
    replay_queue.restore_replay_state(15, 3, replay);
    replay_queue
        .enqueue_replayed_messages(drained)
        .expect("re-enqueue full logical snapshots");

    let mut reassembler = WireFrameReassembler::new();
    let mut recovered_docs = Vec::new();
    let mut replay_seqs = Vec::new();
    while let Some((act, _, _)) = replay_queue.pop_next_action() {
        if let QueuedOutboundAction::Wire(f) = act {
            replay_seqs.push(f.seq_id);
            if let Some(msg) = reassembler
                .push(*f)
                .expect("reassemble replayed chunked P2")
            {
                recovered_docs.push(msg.payload);
            }
        }
    }
    assert_eq!(replay_seqs, (15..=26).collect::<Vec<_>>());
    assert_eq!(recovered_docs.len(), 2);
    assert_eq!(recovered_docs[0], snap_a);
    assert_eq!(recovered_docs[1], snap_b);

    // 4. High-concurrency multi-task P0/P1/P2 stress: 0 lost P2 snapshots and strict write-side seq monotonicity.
    let stress_queue = Arc::new(OutboundQueue::new(OutboundQueueConfig {
        max_bytes: 32 * 1024 * 1024,
        ..OutboundQueueConfig::default()
    }));
    let stress_payload = Arc::new(vec![0xCDu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 3]); // 192 KiB (3 chunks each)
    let p2_total_msgs = 16usize;
    let p0_total_msgs = 40usize;
    let p1_total_msgs = 40usize;

    let q_p2 = Arc::clone(&stress_queue);
    let payload_p2 = Arc::clone(&stress_payload);
    let p2_prod = tokio::spawn(async move {
        for i in 0..p2_total_msgs {
            q_p2.try_enqueue_message(OutboundMessageSpec {
                priority: WirePriority::P2,
                kind: WireFrameKind::DocOpenSnapshot,
                base_flags: 0,
                stream_id: Some((100 + i) as u16),
                header: Some(HybridFrameHeader {
                    workspace_id: Some("ws-stress".to_string()),
                    stream_key: Some(format!("doc-{i}")),
                    ..HybridFrameHeader::default()
                }),
                payload: &payload_p2,
                record_in_replay: true,
                cas_lease: None,
            })
            .expect("enqueue P2 snapshot");
            tokio::task::yield_now().await;
        }
    });

    let q_p0 = Arc::clone(&stress_queue);
    let p0_prod = tokio::spawn(async move {
        for i in 0..p0_total_msgs {
            q_p0.enqueue_json_response(
                WirePriority::P0,
                &JsonRpcResponse::ok(
                    RequestId::String(format!("p0-{i}")),
                    json!({ "cancelled": true }),
                ),
            );
            tokio::task::yield_now().await;
        }
    });

    let q_p1 = Arc::clone(&stress_queue);
    let p1_prod = tokio::spawn(async move {
        for i in 0..p1_total_msgs {
            q_p1.enqueue_json_response(
                WirePriority::P1,
                &JsonRpcResponse::ok(RequestId::Number(i as i64), json!({ "ok": true })),
            );
            tokio::task::yield_now().await;
        }
    });

    let (r_p2, r_p0, r_p1) = tokio::join!(p2_prod, p0_prod, p1_prod);
    r_p2.expect("p2 producer");
    r_p0.expect("p0 producer");
    r_p1.expect("p1 producer");

    let mut last_seq = 0u32;
    let mut p2_reasm = WireFrameReassembler::new();
    let mut completed_p2 = 0usize;
    let mut observed_p0 = 0usize;
    let mut observed_p1 = 0usize;
    while let Some((act, _, _)) = stress_queue.pop_next_action() {
        if let QueuedOutboundAction::Wire(f) = act {
            assert!(
                f.seq_id > last_seq,
                "write-side seq_id must strictly increase: {} <= {}",
                f.seq_id,
                last_seq
            );
            last_seq = f.seq_id;
            if let Some(msg) = p2_reasm.push(*f).expect("reassemble stress frame") {
                match msg.kind {
                    WireFrameKind::DocOpenSnapshot => {
                        assert_eq!(msg.payload, *stress_payload);
                        completed_p2 += 1;
                    }
                    WireFrameKind::RpcJson => {
                        let resp: JsonRpcResponse =
                            serde_json::from_slice(&msg.payload).expect("parse rpc");
                        match resp.id {
                            RequestId::String(_) => observed_p0 += 1,
                            RequestId::Number(_) => observed_p1 += 1,
                        }
                    }
                    other => panic!("unexpected stress kind: {other:?}"),
                }
            }
        }
    }
    assert_eq!(completed_p2, p2_total_msgs);
    assert_eq!(observed_p0, p0_total_msgs);
    assert_eq!(observed_p1, p1_total_msgs);
}

#[tokio::test]
async fn wave_h2a_accept_classification_bounded_shutdown_cas_leases_and_routing_hardening() {
    use lody_app_server::cas::CasStore;
    use lody_app_server::transport::is_transient_accept_error;
    use std::io::{Error, ErrorKind};

    // 1. Transient vs fatal accept error classification.
    assert!(is_transient_accept_error(&Error::from(
        ErrorKind::ConnectionAborted
    )));
    assert!(is_transient_accept_error(&Error::from(
        ErrorKind::WouldBlock
    )));
    #[cfg(unix)]
    {
        assert!(is_transient_accept_error(&Error::from_raw_os_error(24))); // EMFILE
        assert!(is_transient_accept_error(&Error::from_raw_os_error(23))); // ENFILE
    }
    assert!(!is_transient_accept_error(&Error::from(
        ErrorKind::PermissionDenied
    )));

    // 2. CasStore sweeps leftover orphan files on startup while deleting leased blobs on ACK.
    let dir = tempfile::tempdir().expect("tempdir");
    let cas_dir = dir.path().join("cas");
    fs::create_dir_all(&cas_dir).expect("mkdir cas");
    let orphan_blob = cas_dir.join("deadbeef-999-0.blob");
    let keep_subdir = cas_dir.join("nested-dir");
    fs::create_dir_all(&keep_subdir).expect("mkdir subdir");
    fs::write(&orphan_blob, b"stale-temp").expect("write orphan blob");
    let cas = Arc::new(CasStore::new(cas_dir).expect("init cas sweeps orphans"));
    assert!(
        !orphan_blob.exists(),
        "CasStore::new must sweep orphan files on startup"
    );
    assert!(
        keep_subdir.exists(),
        "CasStore::new must not remove subdirectories"
    );
    let (blob_ref, lease) = cas
        .write_blob_leased_async(b"leased-cas-content".to_vec())
        .await
        .expect("write leased blob");
    let leased_path = std::path::PathBuf::from(&blob_ref.path);
    assert!(leased_path.exists());
    // Queue + replay ownership retains CasLease until acked!
    let cas_queue = OutboundQueue::new(OutboundQueueConfig::default());
    cas_queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: WIRE_FLAG_CAS_REF,
            stream_id: None,
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-cas".to_string()),
                stream_key: Some("doc-lease".to_string()),
                cas_ref: Some(blob_ref.clone()),
                ..HybridFrameHeader::default()
            }),
            payload: &[],
            record_in_replay: true,
            cas_lease: Some(lease),
        })
        .expect("enqueue cas leased frame");
    let (popped, _, _) = cas_queue.pop_next_action().expect("pop cas frame");
    let popped_seq = match popped {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => f.seq_id,
        other => panic!("expected Wire, got {other:?}"),
    };
    assert!(
        leased_path.exists(),
        "CAS blob must remain alive in ReplayBuffer until peer ACK"
    );
    cas_queue.ack_peer_seq(popped_seq);
    assert!(
        !leased_path.exists(),
        "CAS blob must be deleted once peer ACKs its logical message"
    );

    // 3. Spin up server for:
    // - preempted old DesktopHost rejected on server/shutdown & DesktopHost resume rejected;
    // - retired DocLocalUpdate rejected with FORBIDDEN;
    // - >16 MiB message returning -32007 PAYLOAD_TOO_LARGE;
    // - slow client bounded server/shutdown within drain_timeout_ms.
    struct HugeMcpPort {
        inner: StubAgentRunnerPort,
        huge_blob: String,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for HugeMcpPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            _params: McpCallToolParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpCallToolResult> {
            Ok(lody_app_protocol::McpCallToolResult {
                is_error: false,
                content: json!({ "huge": self.huge_blob }),
            })
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> lody_ports::PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let sock_path = dir.path().join("run").join("h2a.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    let client_port: Arc<dyn LodyClientPort> = Arc::clone(&stub_client) as Arc<dyn LodyClientPort>;
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(HugeMcpPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            huge_blob: "H".repeat(16 * 1024 * 1024 + 4096),
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-h2a".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // Host 1 connects, then abruptly drops -> verify DesktopHost resume is forbidden!
    let mut host1 = RawPipeClient::connect(&sock_path).await;
    let init_host1 = pipe_handshake(
        &mut host1,
        ClientRole::DesktopHost,
        "host-h2a",
        None,
        "desktop-1",
    )
    .await;
    let host1_conn_id = init_host1.assigned_connection_id.clone();

    // Host 2 connects and preempts Host 1! Send a barrier RPC on Host 2 so `initialized`
    // (`activate_host`) has definitely settled on the server before asserting lease preemption.
    let mut host2 = RawPipeClient::connect(&sock_path).await;
    let init_host2 = pipe_handshake(
        &mut host2,
        ClientRole::DesktopHost,
        "host-h2a",
        None,
        "desktop-2",
    )
    .await;
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let host2_status: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("host2 status barrier");
    assert!(host2_status.error.is_none());

    // HostLease check rejects preempted Host 1's (epoch, connection_id) with Conflict, while Host 2 passes.
    let stale_lease_err = state
        .coordinator
        .require_active_host(init_host1.connection_epoch, &host1_conn_id)
        .expect_err("stale DesktopHost lease must be rejected");
    assert_eq!(stale_lease_err.kind, PortErrorKind::Conflict);
    state
        .coordinator
        .require_active_host(
            init_host2.connection_epoch,
            &init_host2.assigned_connection_id,
        )
        .expect("active Host 2 lease must succeed");

    // Preempted Host 1 cannot trigger server/shutdown either (closed on preempt or rejected with CONFLICT).
    let shutdown_frame = WireFrame::new(
        WireFrameKind::RpcJson,
        host1.alloc_seq(),
        host1.last_ack,
        0,
        None,
        serde_json::to_vec(&JsonRpcRequest::new(
            RequestId::Number(901),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "force": true })),
        ))
        .expect("encode shutdown"),
    )
    .encode()
    .expect("encode wire frame");
    if let Err(err) = host1.stream.write_all(&shutdown_frame).await {
        assert_eq!(err.kind(), std::io::ErrorKind::BrokenPipe);
    }
    let mut saw_host_preempted = false;
    while let Some(msg) = host1.recv_message().await {
        if msg.kind == WireFrameKind::RpcJson {
            if let Ok(note) = serde_json::from_slice::<JsonRpcNotification>(&msg.payload)
                && note.method == METHOD_HOST_PREEMPTED
            {
                saw_host_preempted = true;
            }
            if let Ok(resp) = serde_json::from_slice::<JsonRpcResponse>(&msg.payload)
                && resp.id == RequestId::Number(901)
            {
                assert_eq!(
                    resp.error.as_ref().map(|e| e.code),
                    Some(error_codes::CONFLICT),
                    "preempted DesktopHost must get CONFLICT on server/shutdown"
                );
            }
        }
    }
    assert!(
        saw_host_preempted,
        "preempted Host 1 must see host/preempted"
    );
    assert!(
        state.shutdown.shutdown_params().is_none(),
        "stale Host 1 must never trigger server shutdown"
    );
    drop(host1);

    // DesktopHost cannot resume after disconnect (resume disabled).
    let mut host_resume = RawPipeClient::connect(&sock_path).await;
    host_resume
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::DesktopHost,
                    token: "host-h2a".to_string(),
                    client_instance_id: "desktop-1".to_string(),
                    invocation_token: None,
                    capabilities: vec!["raw-pipe-v1".to_string()],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(host1_conn_id),
                    last_ack_id: Some(0),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let resume_resp: JsonRpcResponse =
        serde_json::from_value(host_resume.recv_text_json().await).expect("resume reject");
    assert_eq!(
        resume_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::CONFLICT)
    );
    drop(host_resume);

    // Mint UiClient tokens for multi-workspace & NeedsResync & >16 MiB tests.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(json!({})),
        ))
        .await;
    let mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host2.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut ui_alpha = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut ui_alpha,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-alpha",
        vec!["raw-pipe-v1".to_string()], // no cas-refs so >16 MiB inline ceiling triggers -32007
        None,
        None,
    )
    .await;

    let mut ui_beta = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui_beta,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-beta",
    )
    .await;

    // 3a. Retired DocLocalUpdate rejected with FORBIDDEN (-32002).
    let retired_seq = ui_alpha.alloc_seq();
    let retired_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        retired_seq,
        ui_alpha.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("retired-h2a".to_string()),
            workspace_id: Some("ws-alpha".to_string()),
            stream_key: Some("shared-doc".to_string()),
            ..HybridFrameHeader::default()
        }),
        b"bad".to_vec(),
    );
    ui_alpha.send_frame(&retired_frame).await;
    let retired_resp: JsonRpcResponse =
        serde_json::from_value(ui_alpha.recv_text_json().await).expect("retired resp");
    assert_eq!(
        retired_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // 3b. >16 MiB message returns non-retryable PAYLOAD_TOO_LARGE (-32007), NOT -32001 BUSY.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_RUNNER_MINT_TOKEN,
            Some(json!({ "workspaceId": "ws-huge", "sessionId": "s-huge", "turnId": "t-huge" })),
        ))
        .await;
    let huge_runner_mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host2.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");
    let mut runner_huge = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner_huge,
        ClientRole::AgentRunner,
        &huge_runner_mint.runner_token,
        huge_runner_mint.invocation_token.as_deref(),
        "runner-huge",
    )
    .await;
    runner_huge
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": "huge" })),
        ))
        .await;
    let huge_resp: JsonRpcResponse =
        serde_json::from_value(runner_huge.recv_text_json().await).expect("huge resp");
    let huge_err = huge_resp.error.expect("16MiB+ must fail");
    assert_eq!(huge_err.code, error_codes::PAYLOAD_TOO_LARGE);

    // Keep ui_beta alive as an idle slow client during bounded server/shutdown below.
    ui_beta
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(13),
            lody_app_protocol::METHOD_DAEMON_DEBUG_SNAPSHOT,
            Some(json!({})),
        ))
        .await;
    let _ = ui_beta.recv_text_json().await;

    // 4. Slow/idle clients still connected do NOT prevent bounded server/shutdown within drain_budget.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(99),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "force": true, "drainTimeoutMs": 150 })),
        ))
        .await;
    let ack_resp: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("shutdown ack");
    assert!(ack_resp.error.is_none());
    tokio::time::timeout(Duration::from_secs(2), server.wait_for_exit())
        .await
        .expect("server must exit within bounded drain_budget despite idle clients");
    assert!(!sock_path.exists());
}

#[tokio::test]
async fn i8_method_catalog_all_client_to_server_methods_dispatch_without_drift() {
    use lody_app_protocol::{METHOD_CATALOG, MethodDirection, is_handshake_method};
    use lody_app_server::router::{ConnectionDirective, ConnectionSession};

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let server = build_default_server_state(
        dir.path().to_path_buf(),
        "host-secret".to_string(),
        None,
        clock.clone(),
        ids.clone(),
        Duration::from_secs(1),
    )
    .expect("server state");

    let (ui_tok, _) = server
        .tokens
        .mint_ui_token(ids.as_ref(), clock.as_ref(), None, None);
    let (runner_tok, _, _) =
        server
            .tokens
            .mint_runner_token(ids.as_ref(), clock.as_ref(), None, None);

    for (role, token) in [
        (ClientRole::DesktopHost, "host-secret".to_string()),
        (ClientRole::UiClient, ui_tok),
        (ClientRole::AgentRunner, runner_tok),
    ] {
        let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
        let mut session = ConnectionSession::new(
            Arc::clone(&server),
            format!("conn-i8-{}", role.as_str()),
            false,
            Arc::clone(&outbound),
        );

        let init_req = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role,
                    token,
                    client_instance_id: format!("inst-{}", role.as_str()),
                    invocation_token: None,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: None,
                    last_ack_id: None,
                })
                .expect("init params"),
            ),
        ))
        .expect("init req json");
        assert_eq!(
            session.handle_text(&init_req).await,
            ConnectionDirective::Continue
        );
        let init_resp = drain_last_rpc_json_response(&outbound);
        assert!(init_resp.error.is_none());

        let initialized_note = serde_json::to_string(&JsonRpcNotification::new(
            METHOD_INITIALIZED,
            Some(
                serde_json::to_value(InitializedNotification::new(APP_PROTOCOL_VERSION, role))
                    .expect("initialized note"),
            ),
        ))
        .expect("initialized json");
        assert_eq!(
            session.handle_text(&initialized_note).await,
            ConnectionDirective::Continue
        );

        let mut req_num = 10i64;
        for desc in METHOD_CATALOG.iter().filter(|d| {
            matches!(d.direction, MethodDirection::ClientToServerRequest)
                && !is_handshake_method(d.method)
                && d.allowed_roles.contains(&role)
        }) {
            req_num += 1;
            let frame = serde_json::to_string(&JsonRpcRequest::new(
                RequestId::Number(req_num),
                desc.method,
                Some(json!({})),
            ))
            .expect("serialize request");
            let _ = session.handle_text(&frame).await;
            let resp = drain_last_rpc_json_response(&outbound);
            assert_eq!(resp.id, RequestId::Number(req_num));
            if lody_app_protocol::is_next_host_method(desc.method) {
                // This standalone server has no negotiated Desktop Next owner.
                assert_eq!(resp.error.unwrap().code, error_codes::FORBIDDEN);
                continue;
            }
            if let Some(err) = resp.error {
                assert_ne!(
                    err.code,
                    error_codes::METHOD_NOT_FOUND,
                    "method '{}' for {role:?} fell through to METHOD_NOT_FOUND",
                    desc.method
                );
                assert_ne!(
                    err.code,
                    error_codes::FORBIDDEN,
                    "catalog method '{}' for {role:?} was unexpectedly FORBIDDEN",
                    desc.method
                );
            }
        }
    }
}

#[tokio::test]
async fn port_error_not_found_and_retry_after_ms_propagate_through_router() {
    use lody_app_server::ports::AgentRunnerPort;
    use lody_app_server::router::{ConnectionDirective, ConnectionSession};
    use lody_ports::{ErrorCode, PortError, PortResult};

    struct ErrorInjectingAgentRunnerPort {
        inner: StubAgentRunnerPort,
    }

    #[async_trait::async_trait]
    impl AgentRunnerPort for ErrorInjectingAgentRunnerPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            params: McpCallToolParams,
        ) -> PortResult<lody_app_protocol::McpCallToolResult> {
            match params.tool_name.as_str() {
                "missing" => Err(PortError::new(PortErrorKind::NotFound, "session not found")),
                "rate_limit" => Err(PortError::with_code(ErrorCode::RateLimited, "slow down")
                    .with_retry_after(2500)),
                "archived" => Err(PortError::session_archived("sess-9")),
                _ => self.inner.mcp_call_tool(params).await,
            }
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(ErrorInjectingAgentRunnerPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
        }),
        clock: clock.clone(),
        ids: ids.clone(),
    });
    let server = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-secret".to_string(),
        None,
        ports,
        Duration::from_secs(1),
    )
    .expect("server state");
    let (runner_token, invocation_token, _) = server.tokens.mint_runner_token(
        ids.as_ref(),
        clock.as_ref(),
        Some(lody_app_protocol::RunnerInvocationScope {
            workspace_id: "ws-1".to_string(),
            session_id: "sess-1".to_string(),
            turn_id: Some("turn-1".to_string()),
        }),
        Some(60_000),
    );

    let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
    let mut session = ConnectionSession::new(
        Arc::clone(&server),
        "conn-err-e2e".to_string(),
        false,
        Arc::clone(&outbound),
    );
    let init_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::AgentRunner,
                token: runner_token,
                client_instance_id: "inst-runner".to_string(),
                invocation_token,
                capabilities: vec![],
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("init params"),
        ),
    ))
    .expect("init json");
    assert_eq!(
        session.handle_text(&init_req).await,
        ConnectionDirective::Continue
    );
    let _ = drain_last_rpc_json_response(&outbound);
    let note = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::AgentRunner,
            ))
            .expect("note"),
        ),
    ))
    .expect("note json");
    assert_eq!(
        session.handle_text(&note).await,
        ConnectionDirective::Continue
    );

    let call = |id: i64, tool_name: &str| {
        serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": tool_name })),
        ))
        .expect("req json")
    };

    let _ = session.handle_text(&call(10, "missing")).await;
    let err10 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err10");
    assert_eq!(err10.code, error_codes::NOT_FOUND);
    assert_ne!(err10.code, error_codes::METHOD_NOT_FOUND);
    assert_eq!(err10.data, Some(json!({ "code": "not_found" })));

    let _ = session.handle_text(&call(11, "rate_limit")).await;
    let err11 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err11");
    assert_eq!(err11.code, error_codes::BUSY);
    assert_eq!(
        err11.data,
        Some(json!({ "code": "rate_limited", "retryAfterMs": 2500 }))
    );

    let _ = session.handle_text(&call(12, "archived")).await;
    let err12 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err12");
    assert_eq!(err12.code, error_codes::CONFLICT);
    assert_eq!(err12.data, Some(json!({ "code": "session_archived" })));
}
