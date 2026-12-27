use super::RawPipeClient;
use async_trait::async_trait;
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, DaemonStatusResult, DaemonStopParams,
    DaemonStopResult, HostAuthTokenParams, HostAuthTokenResult, HybridFrameHeader,
    InitializeParams, InitializedNotification, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, METHOD_DAEMON_STATUS, METHOD_HOST_AUTH_TOKEN, METHOD_HOST_PREEMPTED,
    METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_PROFILE_SWITCH, METHOD_SERVER_SHUTDOWN,
    ProfileSwitchParams, ProfileSwitchResult, RequestId, ServerShutdownDisposition,
    ServerShutdownParams, ServerShutdownReason, ServerShutdownResult, WireFrame, WireFrameKind,
    error_codes, split_into_wire_chunks,
};
use lody_app_server::auth::DesktopHostCoordinator;
use lody_app_server::ports::{
    AppServerPorts, HostControlPort, RemoteDesktopHostBridge, StubAgentRunnerPort,
    StubLodyClientPort,
};
use lody_app_server::router::AppServerState;
use lody_app_server::transport::{serve_ndjson_stream, start_uds_server};
use lody_app_server::{APP_SERVER_VERSION, build_server_state_with_data_dir_and_ports};
use lody_ports::{PortError, PortErrorKind, PortResult, SequentialIdGenerator, VirtualClock};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};
use tokio::sync::watch;

struct ReverseRpcHostControlPort {
    coordinator: OnceLock<Arc<DesktopHostCoordinator>>,
    active_in_flight: AtomicUsize,
    max_observed_in_flight: AtomicUsize,
    entered_count: AtomicUsize,
    dropped_count: AtomicUsize,
    entered_tx: watch::Sender<usize>,
    dropped_tx: watch::Sender<usize>,
    hold_status_forever: bool,
}

impl ReverseRpcHostControlPort {
    fn new(
        hold_status_forever: bool,
    ) -> (Arc<Self>, watch::Receiver<usize>, watch::Receiver<usize>) {
        let (entered_tx, entered_rx) = watch::channel(0);
        let (dropped_tx, dropped_rx) = watch::channel(0);
        (
            Arc::new(Self {
                coordinator: OnceLock::new(),
                active_in_flight: AtomicUsize::new(0),
                max_observed_in_flight: AtomicUsize::new(0),
                entered_count: AtomicUsize::new(0),
                dropped_count: AtomicUsize::new(0),
                entered_tx,
                dropped_tx,
                hold_status_forever,
            }),
            entered_rx,
            dropped_rx,
        )
    }

    fn attach_coordinator(&self, coordinator: Arc<DesktopHostCoordinator>) {
        self.coordinator
            .set(coordinator)
            .ok()
            .expect("coordinator attached once");
    }

    fn bridge(&self) -> PortResult<RemoteDesktopHostBridge> {
        let coord = self.coordinator.get().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "coordinator not attached to test host control port",
            )
        })?;
        Ok(RemoteDesktopHostBridge::new(Arc::clone(coord)))
    }
}

#[async_trait]
impl HostControlPort for ReverseRpcHostControlPort {
    async fn switch_profile(&self, params: ProfileSwitchParams) -> PortResult<ProfileSwitchResult> {
        let bridge = self.bridge()?;
        let token_res = bridge
            .auth_token(HostAuthTokenParams {
                server_id: params.server_id.clone(),
                force_refresh: false,
                ..Default::default()
            })
            .await?;
        Ok(ProfileSwitchResult {
            server_id: params.server_id,
            scoped_data_dir: format!("token:{}", token_res.token.as_deref().unwrap_or("")),
            active_workspace_id: params.initial_workspace_id,
        })
    }

    async fn start_daemon(
        &self,
        params: DaemonStartParams,
        epoch: u64,
    ) -> PortResult<DaemonStatusResult> {
        Ok(DaemonStatusResult {
            running: true,
            state: "running".to_string(),
            connection_epoch: epoch,
            active_server_id: Some("official-cloud".to_string()),
            active_workspace_id: params.workspace_id,
            pid: Some(std::process::id()),
            active_agent_turns: 0,
            server_version: APP_SERVER_VERSION.to_string(),
            protocol_version: APP_PROTOCOL_VERSION,
        })
    }

    async fn stop_daemon(&self, _params: DaemonStopParams) -> PortResult<DaemonStopResult> {
        Ok(DaemonStopResult {
            stopped: true,
            message: Some("stopped".to_string()),
        })
    }

    async fn daemon_status(&self, epoch: u64) -> PortResult<DaemonStatusResult> {
        let prev = self.active_in_flight.fetch_add(1, Ordering::SeqCst);
        let _ = self
            .max_observed_in_flight
            .fetch_max(prev + 1, Ordering::SeqCst);
        let entered = self.entered_count.fetch_add(1, Ordering::SeqCst) + 1;
        self.entered_tx.send_replace(entered);

        struct LocalDropGuard<'a> {
            active: &'a AtomicUsize,
            dropped: &'a AtomicUsize,
            dropped_tx: &'a watch::Sender<usize>,
        }
        impl Drop for LocalDropGuard<'_> {
            fn drop(&mut self) {
                self.active.fetch_sub(1, Ordering::SeqCst);
                let count = self.dropped.fetch_add(1, Ordering::SeqCst) + 1;
                self.dropped_tx.send_replace(count);
            }
        }
        let _guard = LocalDropGuard {
            active: &self.active_in_flight,
            dropped: &self.dropped_count,
            dropped_tx: &self.dropped_tx,
        };

        if self.hold_status_forever {
            std::future::pending::<()>().await;
        }

        let bridge = self.bridge()?;
        let token_res = bridge
            .auth_token(HostAuthTokenParams {
                server_id: "status-check".to_string(),
                force_refresh: false,
                ..Default::default()
            })
            .await?;

        Ok(DaemonStatusResult {
            running: true,
            state: format!("ok:{}", token_res.token.as_deref().unwrap_or("")),
            connection_epoch: epoch,
            active_server_id: Some("official-cloud".to_string()),
            active_workspace_id: None,
            pid: Some(std::process::id()),
            active_agent_turns: 0,
            server_version: APP_SERVER_VERSION.to_string(),
            protocol_version: APP_PROTOCOL_VERSION,
        })
    }
}

fn build_reverse_rpc_test_state(
    dir: &std::path::Path,
    host_secret: &str,
    host_control: Arc<ReverseRpcHostControlPort>,
    max_in_flight_requests: usize,
) -> Arc<AppServerState> {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port = Arc::new(StubLodyClientPort::new(
        Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>
    ));
    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control: Arc::clone(&host_control) as Arc<dyn HostControlPort>,
        agent_port: Arc::new(StubAgentRunnerPort::new(dir.to_path_buf())),
        clock,
        ids,
    });
    let mut state = build_server_state_with_data_dir_and_ports(
        dir.to_path_buf(),
        host_secret.to_string(),
        None,
        ports,
        Duration::from_secs(10),
    )
    .expect("build server state");
    Arc::get_mut(&mut state)
        .expect("unique state")
        .dispatch_config
        .max_in_flight_requests = max_in_flight_requests;
    host_control.attach_coordinator(Arc::clone(&state.coordinator));
    state
}

fn desktop_host_init_request(id: i64, secret: &str, instance_id: &str) -> JsonRpcRequest {
    JsonRpcRequest::new(
        RequestId::Number(id),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::DesktopHost,
                token: secret.to_string(),
                client_instance_id: instance_id.to_string(),
                invocation_token: None,
                capabilities: vec![],
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("serialize init params"),
        ),
    )
}

fn desktop_host_initialized_note() -> JsonRpcNotification {
    JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::DesktopHost,
            ))
            .expect("serialize initialized"),
        ),
    )
}

fn encode_rpc_json_frame(value: &impl serde::Serialize, seq: u32) -> Vec<u8> {
    let payload = serde_json::to_vec(value).expect("serialize JSON-RPC");
    let chunks = split_into_wire_chunks(WireFrameKind::RpcJson, 0, 1, 0, None, &payload, || seq)
        .expect("chunk");
    let mut out = Vec::new();
    for chunk in chunks {
        out.extend_from_slice(&chunk.encode().expect("encode frame"));
    }
    out
}

// ============================================================================
// 1. Same-connection Reverse-RPC during inbound request (Socket & Stdio)
// ============================================================================

#[tokio::test]
async fn same_connection_reverse_rpc_resolves_without_deadlock_over_socket() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, _, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(dir.path(), "host-sec-rrpc-uds", host_control, 8);
    let sock = dir.path().join("rrpc-uds.sock");
    let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

    let mut client = RawPipeClient::connect(&sock).await;
    client
        .send_json(&desktop_host_init_request(1, "host-sec-rrpc-uds", "host-1"))
        .await;
    let init_resp: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("init resp");
    assert!(init_resp.error.is_none());
    client.send_json(&desktop_host_initialized_note()).await;

    // Trigger profile/switch which synchronously invokes a 10s-timeout reverse RPC back to THIS connection.
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_PROFILE_SWITCH,
            Some(
                serde_json::to_value(ProfileSwitchParams {
                    server_id: "official-cloud".to_string(),
                    server_origin: None,
                    discovery_json: None,
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .expect("ser profile/switch"),
            ),
        ))
        .await;

    let reverse_val = tokio::time::timeout(Duration::from_secs(2), client.recv_text_json())
        .await
        .expect("server must send reverse RPC without deadlocking");
    let reverse_req: JsonRpcRequest =
        serde_json::from_value(reverse_val).expect("parse reverse request");
    assert_eq!(reverse_req.method, METHOD_HOST_AUTH_TOKEN);

    client
        .send_json(&JsonRpcResponse::ok(
            reverse_req.id,
            serde_json::to_value(HostAuthTokenResult {
                token: Some("uds-same-conn-tok".to_string()),
                ..Default::default()
            })
            .expect("ser token"),
        ))
        .await;

    let switch_val = tokio::time::timeout(Duration::from_secs(2), client.recv_text_json())
        .await
        .expect("profile/switch must complete well below 10s reverse-RPC timeout");
    let switch_resp: JsonRpcResponse =
        serde_json::from_value(switch_val).expect("parse switch response");
    assert_eq!(switch_resp.id, RequestId::Number(10));
    assert!(
        switch_resp.error.is_none(),
        "error: {:?}",
        switch_resp.error
    );
    let result: ProfileSwitchResult =
        serde_json::from_value(switch_resp.result.expect("result")).expect("parse result");
    assert_eq!(result.scoped_data_dir, "token:uds-same-conn-tok");

    drop(client);
    server.shutdown().await;
}

#[tokio::test]
async fn same_connection_reverse_rpc_resolves_without_deadlock_over_stdio() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, _, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(dir.path(), "host-sec-rrpc-stdio", host_control, 8);

    let (client_io, server_io) = tokio::io::duplex(32 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, state, "stdio-rrpc".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let init_line = serde_json::to_string(&desktop_host_init_request(
        1,
        "host-sec-rrpc-stdio",
        "stdio-host-1",
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{init_line}\n").as_bytes())
        .await
        .expect("write init");
    cli_write.flush().await.expect("flush");
    let init_reply: JsonRpcResponse =
        serde_json::from_str(&lines.next_line().await.expect("read").expect("line"))
            .expect("parse");
    assert!(init_reply.error.is_none());

    let done_line = serde_json::to_string(&desktop_host_initialized_note()).expect("ser");
    let switch_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_PROFILE_SWITCH,
        Some(
            serde_json::to_value(ProfileSwitchParams {
                server_id: "official-cloud".to_string(),
                server_origin: None,
                discovery_json: None,
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .expect("ser"),
        ),
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{done_line}\n{switch_line}\n").as_bytes())
        .await
        .expect("write initialized + switch");
    cli_write.flush().await.expect("flush");

    let reverse_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
        .await
        .expect("stdio must emit reverse RPC request without deadlocking")
        .expect("read")
        .expect("line");
    let reverse_req: JsonRpcRequest =
        serde_json::from_str(&reverse_line).expect("parse reverse request");
    assert_eq!(reverse_req.method, METHOD_HOST_AUTH_TOKEN);

    let reverse_resp = serde_json::to_string(&JsonRpcResponse::ok(
        reverse_req.id,
        serde_json::to_value(HostAuthTokenResult {
            token: Some("stdio-same-conn-tok".to_string()),
            ..Default::default()
        })
        .expect("ser token"),
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{reverse_resp}\n").as_bytes())
        .await
        .expect("write reverse resp");
    cli_write.flush().await.expect("flush");

    let switch_reply_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
        .await
        .expect("stdio profile/switch must finish well below 10s timeout")
        .expect("read")
        .expect("line");
    let switch_resp: JsonRpcResponse =
        serde_json::from_str(&switch_reply_line).expect("parse switch resp");
    assert_eq!(switch_resp.id, RequestId::Number(10));
    assert!(switch_resp.error.is_none());
    let result: ProfileSwitchResult =
        serde_json::from_value(switch_resp.result.expect("result")).expect("parse result");
    assert_eq!(result.scoped_data_dir, "token:stdio-same-conn-tok");

    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}

// ============================================================================
// 2. Strict serial handshake ordering: pre-handshake business frames rejected (Socket & Stdio)
// ============================================================================

#[tokio::test]
async fn pre_handshake_out_of_order_business_frames_rejected_over_socket() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, _, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(dir.path(), "host-sec-order-uds", host_control, 8);
    let sock = dir.path().join("order-uds.sock");
    let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

    let mut client = RawPipeClient::connect(&sock).await;

    // Pipeline in ONE single write:
    //  1) early business request BEFORE initialize -> NOT_INITIALIZED
    //  2) early binary frame BEFORE initialize -> NOT_INITIALIZED
    //  3) initialize -> Ok
    //  4) business request AFTER initialize but BEFORE initialized -> NOT_INITIALIZED
    let mut batch = Vec::new();
    batch.extend_from_slice(&encode_rpc_json_frame(
        &JsonRpcRequest::new(RequestId::Number(1), METHOD_DAEMON_STATUS, Some(json!({}))),
        1,
    ));
    let bin_frame = WireFrame::new(
        WireFrameKind::EncryptedAttachmentChunk,
        0,
        2,
        0,
        Some(HybridFrameHeader {
            correlation_id: Some("bin-early".to_string()),
            workspace_id: Some("ws-1".to_string()),
            stream_key: Some("doc-1".to_string()),
            ..HybridFrameHeader::default()
        }),
        vec![1, 2, 3],
    );
    batch.extend_from_slice(&bin_frame.encode().expect("encode binary"));
    batch.extend_from_slice(&encode_rpc_json_frame(
        &desktop_host_init_request(2, "host-sec-order-uds", "order-host"),
        3,
    ));
    batch.extend_from_slice(&encode_rpc_json_frame(
        &JsonRpcRequest::new(RequestId::Number(3), METHOD_DAEMON_STATUS, Some(json!({}))),
        4,
    ));
    client.stream.write_all(&batch).await.expect("write batch");
    client.stream.flush().await.expect("flush batch");

    let r1: JsonRpcResponse = serde_json::from_value(client.recv_text_json().await).expect("r1");
    assert_eq!(r1.id, RequestId::Number(1));
    assert_eq!(
        r1.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_INITIALIZED)
    );

    let r_bin: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("r_bin");
    assert_eq!(
        r_bin.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_INITIALIZED)
    );

    let r2: JsonRpcResponse = serde_json::from_value(client.recv_text_json().await).expect("r2");
    assert_eq!(r2.id, RequestId::Number(2));
    assert!(r2.error.is_none());

    let r3: JsonRpcResponse = serde_json::from_value(client.recv_text_json().await).expect("r3");
    assert_eq!(r3.id, RequestId::Number(3));
    assert_eq!(
        r3.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_INITIALIZED),
        "request pipelined after initialize but before initialized must fail with NOT_INITIALIZED"
    );

    // Now pipeline initialized + daemon/start in a single write: must transition to Ready and succeed.
    let mut ready_batch = Vec::new();
    ready_batch.extend_from_slice(&encode_rpc_json_frame(&desktop_host_initialized_note(), 5));
    ready_batch.extend_from_slice(&encode_rpc_json_frame(
        &JsonRpcRequest::new(
            RequestId::Number(4),
            lody_app_protocol::METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: None,
                    read_only_offline: false,
                    ..Default::default()
                })
                .expect("ser"),
            ),
        ),
        6,
    ));
    client
        .stream
        .write_all(&ready_batch)
        .await
        .expect("write ready batch");
    client.stream.flush().await.expect("flush");

    let r4: JsonRpcResponse = serde_json::from_value(client.recv_text_json().await).expect("r4");
    assert_eq!(r4.id, RequestId::Number(4));
    assert!(r4.error.is_none(), "error: {:?}", r4.error);

    drop(client);
    server.shutdown().await;
}

#[tokio::test]
async fn pre_handshake_out_of_order_business_frames_rejected_over_stdio() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, _, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(dir.path(), "host-sec-order-stdio", host_control, 8);

    let (client_io, server_io) = tokio::io::duplex(32 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, state, "stdio-order".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let l1 = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .expect("ser");
    let l2 = serde_json::to_string(&desktop_host_init_request(
        2,
        "host-sec-order-stdio",
        "stdio-order-host",
    ))
    .expect("ser");
    let l3 = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .expect("ser");
    let l4 = serde_json::to_string(&desktop_host_initialized_note()).expect("ser");
    let l5 = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(4),
        lody_app_protocol::METHOD_DAEMON_START,
        Some(
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: false,
                ..Default::default()
            })
            .expect("ser"),
        ),
    ))
    .expect("ser");

    cli_write
        .write_all(format!("{l1}\n{l2}\n{l3}\n{l4}\n{l5}\n").as_bytes())
        .await
        .expect("write pipelined lines");
    cli_write.flush().await.expect("flush");

    let mut responses = HashMap::new();
    for _ in 0..4 {
        let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .expect("timeout")
            .expect("read")
            .expect("line");
        let resp: JsonRpcResponse = serde_json::from_str(&line).expect("parse");
        responses.insert(resp.id.clone(), resp);
    }

    assert_eq!(
        responses[&RequestId::Number(1)]
            .error
            .as_ref()
            .map(|e| e.code),
        Some(error_codes::NOT_INITIALIZED)
    );
    assert!(responses[&RequestId::Number(2)].error.is_none());
    assert_eq!(
        responses[&RequestId::Number(3)]
            .error
            .as_ref()
            .map(|e| e.code),
        Some(error_codes::NOT_INITIALIZED)
    );
    assert!(responses[&RequestId::Number(4)].error.is_none());

    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}

// ============================================================================
// 3. Bounded concurrency under burst + Reverse-RPC & control frames never starved (Socket & Stdio)
// ============================================================================

#[tokio::test]
async fn bounded_concurrency_burst_rejects_excess_without_starving_reverse_rpc_or_ping_over_socket()
{
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, mut entered_rx, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(
        dir.path(),
        "host-sec-burst-uds",
        Arc::clone(&host_control),
        2,
    );
    let sock = dir.path().join("burst-uds.sock");
    let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

    let mut client = RawPipeClient::connect(&sock).await;
    client
        .send_json(&desktop_host_init_request(
            1,
            "host-sec-burst-uds",
            "burst-host",
        ))
        .await;
    let _ = client.recv_text_json().await;
    client.send_json(&desktop_host_initialized_note()).await;

    // Burst 6 concurrent daemon/status requests (limit = 2) + a Ping control frame in one burst.
    for id in 101..=106 {
        client
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_DAEMON_STATUS,
                Some(json!({})),
            ))
            .await;
    }
    let ping = WireFrame::control(WireFrameKind::Ping, client.last_ack, None).expect("ping");
    client.send_frame(&ping).await;

    // Wait for the 2 admitted tasks to enter daemon_status.
    tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n >= 2))
        .await
        .expect("2 admitted requests must enter")
        .expect("watch ok");

    // Collect: 4 immediate BUSY responses + 2 reverse-RPC requests + 1 Pong frame.
    let mut busy_ids = Vec::new();
    let mut reverse_reqs = Vec::new();
    let mut saw_pong = false;
    while busy_ids.len() < 4 || reverse_reqs.len() < 2 || !saw_pong {
        let msg = tokio::time::timeout(Duration::from_secs(2), client.recv_message())
            .await
            .expect("must receive BUSY, reverse RPCs, and Pong without starvation")
            .expect("stream open");
        match msg.kind {
            WireFrameKind::Pong => {
                saw_pong = true;
            }
            WireFrameKind::RpcJson => {
                let val: Value = serde_json::from_slice(&msg.payload).expect("json");
                if val.get("method").is_some() {
                    let req: JsonRpcRequest = serde_json::from_value(val).expect("reverse req");
                    assert_eq!(req.method, METHOD_HOST_AUTH_TOKEN);
                    reverse_reqs.push(req);
                } else {
                    let resp: JsonRpcResponse = serde_json::from_value(val).expect("resp");
                    let err = resp.error.expect("excess burst request must return BUSY");
                    assert_eq!(err.code, error_codes::BUSY);
                    assert_eq!(
                        err.data.as_ref().and_then(|d| d.get("maxInFlight")),
                        Some(&json!(2))
                    );
                    busy_ids.push(resp.id);
                }
            }
            other => panic!("unexpected frame kind: {other:?}"),
        }
    }

    assert!(saw_pong, "Ping control frame must not be starved");
    assert_eq!(busy_ids.len(), 4);
    assert_eq!(reverse_reqs.len(), 2);
    assert_eq!(
        host_control.max_observed_in_flight.load(Ordering::SeqCst),
        2,
        "in-flight concurrency must never exceed configured cap"
    );

    // Reply to both reverse RPCs; both admitted requests must complete promptly.
    for (idx, req) in reverse_reqs.into_iter().enumerate() {
        client
            .send_json(&JsonRpcResponse::ok(
                req.id,
                serde_json::to_value(HostAuthTokenResult {
                    token: Some(format!("tok-{idx}")),
                    ..Default::default()
                })
                .expect("ser"),
            ))
            .await;
    }

    let mut ok_count = 0;
    while ok_count < 2 {
        let val = tokio::time::timeout(Duration::from_secs(2), client.recv_text_json())
            .await
            .expect("admitted requests must complete once reverse RPC replies arrive");
        let resp: JsonRpcResponse = serde_json::from_value(val).expect("parse resp");
        assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
        ok_count += 1;
    }

    // Verify permits were released by executing a follow-up request.
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(200),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let follow_rev: JsonRpcRequest =
        serde_json::from_value(client.recv_text_json().await).expect("follow-up reverse req");
    client
        .send_json(&JsonRpcResponse::ok(
            follow_rev.id,
            serde_json::to_value(HostAuthTokenResult {
                token: Some("tok-followup".to_string()),
                ..Default::default()
            })
            .expect("ser"),
        ))
        .await;
    let follow_resp: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("follow-up resp");
    assert_eq!(follow_resp.id, RequestId::Number(200));
    assert!(follow_resp.error.is_none());

    drop(client);
    server.shutdown().await;
}

#[tokio::test]
async fn bounded_concurrency_burst_rejects_excess_without_starving_reverse_rpc_over_stdio() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, mut entered_rx, _) = ReverseRpcHostControlPort::new(false);
    let state = build_reverse_rpc_test_state(
        dir.path(),
        "host-sec-burst-stdio",
        Arc::clone(&host_control),
        2,
    );

    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, state, "stdio-burst".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let init_line = serde_json::to_string(&desktop_host_init_request(
        1,
        "host-sec-burst-stdio",
        "stdio-burst-host",
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{init_line}\n").as_bytes())
        .await
        .expect("write init");
    cli_write.flush().await.expect("flush");
    let _ = lines.next_line().await.expect("read").expect("line");

    let mut burst = String::new();
    burst.push_str(&serde_json::to_string(&desktop_host_initialized_note()).expect("ser"));
    burst.push('\n');
    for id in 101..=106 {
        burst.push_str(
            &serde_json::to_string(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_DAEMON_STATUS,
                Some(json!({})),
            ))
            .expect("ser"),
        );
        burst.push('\n');
    }
    cli_write
        .write_all(burst.as_bytes())
        .await
        .expect("write burst");
    cli_write.flush().await.expect("flush");

    tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n >= 2))
        .await
        .expect("2 admitted requests must enter")
        .expect("watch ok");

    let mut busy_count = 0;
    let mut reverse_reqs = Vec::new();
    while busy_count < 4 || reverse_reqs.len() < 2 {
        let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .expect("stdio must emit BUSY and reverse RPCs without starvation")
            .expect("read")
            .expect("line");
        let val: Value = serde_json::from_str(&line).expect("json");
        if val.get("method").is_some() {
            let req: JsonRpcRequest = serde_json::from_value(val).expect("reverse req");
            assert_eq!(req.method, METHOD_HOST_AUTH_TOKEN);
            reverse_reqs.push(req);
        } else {
            let resp: JsonRpcResponse = serde_json::from_value(val).expect("resp");
            let err = resp.error.expect("excess burst request must return BUSY");
            assert_eq!(err.code, error_codes::BUSY);
            assert_eq!(
                err.data.as_ref().and_then(|d| d.get("maxInFlight")),
                Some(&json!(2))
            );
            busy_count += 1;
        }
    }

    assert_eq!(
        host_control.max_observed_in_flight.load(Ordering::SeqCst),
        2
    );

    for (idx, req) in reverse_reqs.into_iter().enumerate() {
        let reply = serde_json::to_string(&JsonRpcResponse::ok(
            req.id,
            serde_json::to_value(HostAuthTokenResult {
                token: Some(format!("stdio-tok-{idx}")),
                ..Default::default()
            })
            .expect("ser"),
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .expect("write reverse reply");
    }
    cli_write.flush().await.expect("flush");

    for _ in 0..2 {
        let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .expect("admitted stdio requests must finish promptly")
            .expect("read")
            .expect("line");
        let resp: JsonRpcResponse = serde_json::from_str(&line).expect("parse resp");
        assert!(resp.error.is_none());
    }

    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}

// ============================================================================
// 4. Cancellation & cleanup on disconnect, server/shutdown, and epoch preemption (Socket & Stdio)
// ============================================================================

#[tokio::test]
async fn disconnect_cancels_in_flight_tasks_over_socket_and_stdio() {
    // 4A-1: Socket disconnect
    {
        let dir = tempfile::tempdir().expect("tempdir");
        let (host_control, mut entered_rx, mut dropped_rx) = ReverseRpcHostControlPort::new(true);
        let state = build_reverse_rpc_test_state(
            dir.path(),
            "host-sec-disc-uds",
            Arc::clone(&host_control),
            4,
        );
        let sock = dir.path().join("disc-uds.sock");
        let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

        let mut client = RawPipeClient::connect(&sock).await;
        client
            .send_json(&desktop_host_init_request(
                1,
                "host-sec-disc-uds",
                "disc-host",
            ))
            .await;
        let _ = client.recv_text_json().await;
        client.send_json(&desktop_host_initialized_note()).await;

        for id in [10, 11] {
            client
                .send_json(&JsonRpcRequest::new(
                    RequestId::Number(id),
                    METHOD_DAEMON_STATUS,
                    Some(json!({})),
                ))
                .await;
        }
        tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n == 2))
            .await
            .expect("both tasks must enter")
            .expect("watch ok");

        // Abruptly drop client socket -> server must cancel and drop both in-flight tasks.
        drop(client);
        tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|&n| n == 2))
            .await
            .expect("disconnect must cancel all in-flight tasks on socket")
            .expect("watch ok");
        assert_eq!(host_control.active_in_flight.load(Ordering::SeqCst), 0);

        server.shutdown().await;
    }

    // 4A-2: Stdio disconnect
    {
        let dir = tempfile::tempdir().expect("tempdir");
        let (host_control, mut entered_rx, mut dropped_rx) = ReverseRpcHostControlPort::new(true);
        let state = build_reverse_rpc_test_state(
            dir.path(),
            "host-sec-disc-stdio",
            Arc::clone(&host_control),
            4,
        );

        let (client_io, server_io) = tokio::io::duplex(32 * 1024);
        let (srv_read, srv_write) = tokio::io::split(server_io);
        let srv_task = tokio::spawn(async move {
            serve_ndjson_stream(srv_read, srv_write, state, "stdio-disc".to_string()).await
        });

        let (cli_read, mut cli_write) = tokio::io::split(client_io);
        let mut lines = TokioBufReader::new(cli_read).lines();

        let init_line = serde_json::to_string(&desktop_host_init_request(
            1,
            "host-sec-disc-stdio",
            "stdio-disc-host",
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{init_line}\n").as_bytes())
            .await
            .expect("write init");
        cli_write.flush().await.expect("flush");
        let _ = lines.next_line().await.expect("read").expect("line");

        let done_line = serde_json::to_string(&desktop_host_initialized_note()).expect("ser");
        let r1 = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .expect("ser");
        let r2 = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(11),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{done_line}\n{r1}\n{r2}\n").as_bytes())
            .await
            .expect("write");
        cli_write.flush().await.expect("flush");

        tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n == 2))
            .await
            .expect("both stdio tasks must enter")
            .expect("watch ok");

        drop(cli_write);
        drop(lines);

        tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|&n| n == 2))
            .await
            .expect("stdio disconnect must cancel all in-flight tasks")
            .expect("watch ok");
        tokio::time::timeout(Duration::from_secs(2), srv_task)
            .await
            .expect("serve_ndjson_stream must exit promptly on disconnect")
            .expect("join")
            .expect("ok");
        assert_eq!(host_control.active_in_flight.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test]
async fn server_shutdown_bypasses_saturated_business_lane_and_cancels_in_flight_socket_and_stdio() {
    // 4B-1: Socket server/shutdown under full business saturation
    {
        let dir = tempfile::tempdir().expect("tempdir");
        let (host_control, mut entered_rx, mut dropped_rx) = ReverseRpcHostControlPort::new(true);
        let state = build_reverse_rpc_test_state(
            dir.path(),
            "host-sec-shut-uds",
            Arc::clone(&host_control),
            2,
        );
        let sock = dir.path().join("shut-uds.sock");
        let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

        let mut client = RawPipeClient::connect(&sock).await;
        client
            .send_json(&desktop_host_init_request(
                1,
                "host-sec-shut-uds",
                "shut-host",
            ))
            .await;
        let _ = client.recv_text_json().await;
        client.send_json(&desktop_host_initialized_note()).await;

        // Saturate all 2 business permits with hanging requests.
        for id in [10, 11] {
            client
                .send_json(&JsonRpcRequest::new(
                    RequestId::Number(id),
                    METHOD_DAEMON_STATUS,
                    Some(json!({})),
                ))
                .await;
        }
        tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n == 2))
            .await
            .expect("2 business tasks must saturate slots")
            .expect("watch ok");

        // Send server/shutdown on the SAME connection while business slots are 100% saturated!
        client
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(99),
                METHOD_SERVER_SHUTDOWN,
                Some(
                    serde_json::to_value(ServerShutdownParams {
                        reason: ServerShutdownReason::UserExit,
                        force: true,
                        drain_timeout_ms: Some(500),
                    })
                    .expect("ser"),
                ),
            ))
            .await;

        let ack_val = tokio::time::timeout(Duration::from_secs(2), client.recv_text_json())
            .await
            .expect("server/shutdown must not be starved by saturated business slots");
        let ack_resp: JsonRpcResponse = serde_json::from_value(ack_val).expect("parse ack");
        assert_eq!(ack_resp.id, RequestId::Number(99));
        assert!(ack_resp.error.is_none());
        let ack: ServerShutdownResult =
            serde_json::from_value(ack_resp.result.expect("result")).expect("parse result");
        assert_eq!(ack.disposition, ServerShutdownDisposition::Ack);

        tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|&n| n == 2))
            .await
            .expect("server/shutdown must cancel all in-flight business tasks")
            .expect("watch ok");

        tokio::time::timeout(Duration::from_secs(2), server.wait_for_exit())
            .await
            .expect("server listener must exit cleanly after shutdown");
    }

    // 4B-2: Stdio server/shutdown under full business saturation
    {
        let dir = tempfile::tempdir().expect("tempdir");
        let (host_control, mut entered_rx, mut dropped_rx) = ReverseRpcHostControlPort::new(true);
        let state = build_reverse_rpc_test_state(
            dir.path(),
            "host-sec-shut-stdio",
            Arc::clone(&host_control),
            2,
        );

        let (client_io, server_io) = tokio::io::duplex(32 * 1024);
        let (srv_read, srv_write) = tokio::io::split(server_io);
        let srv_task = tokio::spawn(async move {
            serve_ndjson_stream(srv_read, srv_write, state, "stdio-shut".to_string()).await
        });

        let (cli_read, mut cli_write) = tokio::io::split(client_io);
        let mut lines = TokioBufReader::new(cli_read).lines();

        let init_line = serde_json::to_string(&desktop_host_init_request(
            1,
            "host-sec-shut-stdio",
            "stdio-shut-host",
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{init_line}\n").as_bytes())
            .await
            .expect("write init");
        cli_write.flush().await.expect("flush");
        let _ = lines.next_line().await.expect("read").expect("line");

        let done_line = serde_json::to_string(&desktop_host_initialized_note()).expect("ser");
        let r1 = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .expect("ser");
        let r2 = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(11),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{done_line}\n{r1}\n{r2}\n").as_bytes())
            .await
            .expect("write");
        cli_write.flush().await.expect("flush");

        tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n == 2))
            .await
            .expect("2 stdio business tasks must saturate slots")
            .expect("watch ok");

        let shut_line = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(99),
            METHOD_SERVER_SHUTDOWN,
            Some(
                serde_json::to_value(ServerShutdownParams {
                    reason: ServerShutdownReason::UserExit,
                    force: true,
                    drain_timeout_ms: Some(500),
                })
                .expect("ser"),
            ),
        ))
        .expect("ser");
        cli_write
            .write_all(format!("{shut_line}\n").as_bytes())
            .await
            .expect("write shutdown");
        cli_write.flush().await.expect("flush");

        let ack_line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
            .await
            .expect("stdio server/shutdown must not be starved")
            .expect("read")
            .expect("line");
        let ack_resp: JsonRpcResponse = serde_json::from_str(&ack_line).expect("parse ack");
        assert_eq!(ack_resp.id, RequestId::Number(99));
        assert!(ack_resp.error.is_none());

        tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|&n| n == 2))
            .await
            .expect("stdio server/shutdown must cancel all in-flight tasks")
            .expect("watch ok");
        tokio::time::timeout(Duration::from_secs(2), srv_task)
            .await
            .expect("serve_ndjson_stream must exit after shutdown close")
            .expect("join")
            .expect("ok");
    }
}

#[tokio::test]
async fn desktop_host_epoch_preemption_cancels_superseded_in_flight_tasks() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (host_control, mut entered_rx, mut dropped_rx) = ReverseRpcHostControlPort::new(true);
    let state =
        build_reverse_rpc_test_state(dir.path(), "host-sec-preempt", Arc::clone(&host_control), 4);
    let sock = dir.path().join("preempt-cancel.sock");
    let server = start_uds_server(&sock, Arc::clone(&state)).expect("start uds");

    // Host A connects (epoch 1) and starts an in-flight request that blocks.
    let mut host_a = RawPipeClient::connect(&sock).await;
    host_a
        .send_json(&desktop_host_init_request(1, "host-sec-preempt", "host-a"))
        .await;
    let _ = host_a.recv_text_json().await;
    host_a.send_json(&desktop_host_initialized_note()).await;
    host_a
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    tokio::time::timeout(Duration::from_secs(2), entered_rx.wait_for(|&n| n == 1))
        .await
        .expect("Host A task must enter")
        .expect("watch ok");

    // Host B connects (epoch 2) and preempts Host A.
    let mut host_b = RawPipeClient::connect(&sock).await;
    host_b
        .send_json(&desktop_host_init_request(1, "host-sec-preempt", "host-b"))
        .await;
    let _ = host_b.recv_text_json().await;
    host_b.send_json(&desktop_host_initialized_note()).await;

    // Host A's in-flight task must be immediately fenced and cancelled!
    tokio::time::timeout(Duration::from_secs(2), dropped_rx.wait_for(|&n| n == 1))
        .await
        .expect("epoch preemption must cancel superseded host's in-flight tasks")
        .expect("watch ok");
    assert_eq!(host_control.active_in_flight.load(Ordering::SeqCst), 0);

    // Host A still receives the graceful host/preempted notification cleanly.
    let preempt_val = tokio::time::timeout(Duration::from_secs(2), host_a.recv_text_json())
        .await
        .expect("Host A must still receive host/preempted notice");
    let preempt_note: JsonRpcNotification =
        serde_json::from_value(preempt_val).expect("parse preempt note");
    assert_eq!(preempt_note.method, METHOD_HOST_PREEMPTED);

    drop(host_a);
    drop(host_b);
    server.shutdown().await;
}
