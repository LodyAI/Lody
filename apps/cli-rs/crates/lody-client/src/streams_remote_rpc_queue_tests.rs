use super::*;

#[tokio::test(start_paused = true)]
#[expect(
    clippy::disallowed_methods,
    reason = "asserts exact deadlines on tokio's paused virtual clock"
)]
async fn queue_enqueue_waits_for_slow_grant_and_ensure_then_times_out_reply_at_3s() {
    use crate::host_bridge::ClientHostBridge;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::sync::Mutex;

    struct DelayedGrantBackend {
        grant_delay: Duration,
    }
    #[async_trait]
    impl AuthAndAccessPort for DelayedGrantBackend {
        async fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-1".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for DelayedGrantBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            if !self.grant_delay.is_zero() {
                tokio::time::sleep(self.grant_delay).await;
            }
            Ok(StreamsSyncToken {
                token: "tok-1".to_string(),
                sync_url: "http://127.0.0.1:9999".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: 9_999_999_999_999,
            })
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            ws: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.mint_streams_sync_token(ws).await
        }
    }
    impl LodyControlBackend for DelayedGrantBackend {
        fn profile(&self) -> &ServerProfile {
            static PROFILE: std::sync::OnceLock<ServerProfile> = std::sync::OnceLock::new();
            PROFILE.get_or_init(|| ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-test".to_string(),
                    control_api_url: "https://api.lody.ai/api".to_string(),
                    auth_issuer_url: "https://api.lody.ai".to_string(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: Some("http://127.0.0.1:9999".to_string()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: BackendCapabilities::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            })
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct Bridge;
    #[async_trait]
    impl ClientHostBridge for Bridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-auth".to_string()))
        }
    }

    #[derive(Default)]
    struct QueueTestHttp {
        ensure_delay: Duration,
        ensure_err: Mutex<Option<PortError>>,
        hang_read: bool,
        reply_id: Mutex<Option<String>>,
        appended_frames: Mutex<Vec<Vec<u8>>>,
    }
    impl RpcStreamsHttp for QueueTestHttp {
        fn ensure<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
            Box::pin(async move {
                if !self.ensure_delay.is_zero() {
                    tokio::time::sleep(self.ensure_delay).await;
                }
                if let Some(err) = self.ensure_err.lock().expect("lock").take() {
                    return Err(err);
                }
                Ok(())
            })
        }
        fn tail<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, String> {
            Box::pin(async move { Ok("-1".to_string()) })
        }
        fn append<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            frame: Vec<u8>,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
            Box::pin(async move {
                self.appended_frames.lock().expect("lock").push(frame);
                Ok(())
            })
        }
        fn read<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
            _: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, (String, Vec<u8>)> {
            Box::pin(async move {
                if self.hang_read {
                    std::future::pending::<()>().await;
                }
                let req_id = self
                    .reply_id
                    .lock()
                    .expect("lock")
                    .clone()
                    .unwrap_or_default();
                let reply = json!({
                    "jsonrpc": "2.0",
                    "rpcVersion": "1",
                    "id": req_id,
                    "machineId": "m-1",
                    "method": "session/queue-operation",
                    "result": { "receipt": { "state": "queued" } }
                });
                let encoded = serde_json::to_vec(&vec![reply]).expect("encode reply batch");
                Ok(("next-1".to_string(), encoded))
            })
        }
    }

    let make_engine = |grant_delay: Duration| {
        let (client_io, _server_io) = tokio::io::duplex(4096);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let now_ms = 1_700_000_000_000_u64;
        let engine = Arc::new(LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(DelayedGrantBackend { grant_delay }),
            Arc::new(Bridge),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(now_ms)),
        ));
        let ws = WorkspaceId("ws-q-timeout".to_string());
        engine
            .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext");
        (engine, ws, now_ms)
    };
    let enqueue_params = json!({
        "sessionId": "s-1",
        "machineId": "m-1",
        "userId": "u-1",
        "operationId": "enqueue:in-1",
        "command": {
            "action": "enqueue",
            "inputId": "in-1",
            "body": { "task": "hello", "acpSessionConfig": { "prompt": "hello" } }
        }
    });
    let mid = MachineId("m-1".to_string());

    // 1. Slow grant (5s) + slow ensure (4s) > 3s, < 30s -> still appends ONCE, keeps 30s expiresAt, succeeds.
    let (engine, ws, now_ms) = make_engine(Duration::from_secs(5));
    let http = Arc::new(QueueTestHttp {
        ensure_delay: Duration::from_secs(2), // 2x ensure = 4s
        reply_id: Mutex::new(Some("req-slow-ok".to_string())),
        ..Default::default()
    });
    let rpc =
        StreamsRemoteMachineRpc::new(&engine, http.clone()).with_timeout(Duration::from_secs(30));
    let start = tokio::time::Instant::now();
    let reply = rpc
        .send_feature_rpc(
            &ws,
            &mid,
            "req-slow-ok",
            "session/queue-operation",
            enqueue_params.clone(),
            None,
        )
        .await
        .expect("slow grant + ensure must still persist and succeed");
    assert_eq!(start.elapsed(), Duration::from_secs(9));
    assert_eq!(reply.result["receipt"]["state"], "queued");
    {
        let frames = http.appended_frames.lock().expect("lock");
        assert_eq!(frames.len(), 1);
        let env: Value = serde_json::from_slice(&frames[0]).expect("decode envelope");
        assert_eq!(env["expiresAt"].as_u64(), Some(now_ms + 30_000));
    }

    // 2. Slow grant (5s) + slow ensure (4s) + reply hangs -> appends at t=9s, times out reply at t=12s (3s after append).
    let (engine, ws, _) = make_engine(Duration::from_secs(5));
    let http = Arc::new(QueueTestHttp {
        ensure_delay: Duration::from_secs(2),
        hang_read: true,
        ..Default::default()
    });
    let rpc =
        StreamsRemoteMachineRpc::new(&engine, http.clone()).with_timeout(Duration::from_secs(30));
    let start = tokio::time::Instant::now();
    let err = rpc
        .send_feature_rpc(
            &ws,
            &mid,
            "req-reply-hang",
            "session/queue-operation",
            enqueue_params.clone(),
            None,
        )
        .await
        .expect_err("hanging reply must time out 3s after append");
    assert_eq!(start.elapsed(), Duration::from_secs(12));
    assert_eq!(err.kind, PortErrorKind::Timeout);
    assert_eq!(err.message, "rpc_timeout");
    assert_eq!(http.appended_frames.lock().expect("lock").len(), 1);

    // 3. Pre-send failure (`ensure` returns Unavailable) -> no append, returns retryable `rpc_unavailable`.
    let (engine, ws, _) = make_engine(Duration::ZERO);
    let http = Arc::new(QueueTestHttp {
        ensure_err: Mutex::new(Some(PortError::new(PortErrorKind::Unavailable, "http_503"))),
        ..Default::default()
    });
    let rpc =
        StreamsRemoteMachineRpc::new(&engine, http.clone()).with_timeout(Duration::from_secs(30));
    let err = rpc
        .send_feature_rpc(
            &ws,
            &mid,
            "req-pre-fail",
            "session/queue-operation",
            enqueue_params.clone(),
            None,
        )
        .await
        .expect_err("pre-send error");
    assert_eq!(err.kind, PortErrorKind::Unavailable);
    assert_eq!(err.message, "rpc_unavailable");
    assert_eq!(http.appended_frames.lock().expect("lock").len(), 0);

    // 4. `session/dispatch-turn` keeps the 3s overall deadline (slow grant cancels pre-send).
    let (engine, ws, _) = make_engine(Duration::from_secs(5));
    let http = Arc::new(QueueTestHttp::default());
    let rpc =
        StreamsRemoteMachineRpc::new(&engine, http.clone()).with_timeout(Duration::from_secs(30));
    let start = tokio::time::Instant::now();
    let err = rpc
        .send_feature_rpc(
            &ws,
            &mid,
            "req-dispatch",
            "session/dispatch-turn",
            json!({
                "sessionId": "s-1",
                "userTurnId": "u-1",
                "userId": "u-1",
                "timestamp": "2027-01-01T00:00:00.000Z",
                "inputConfig": { "prompt": "go" }
            }),
            None,
        )
        .await
        .expect_err("dispatch-turn must still abort at 3s");
    assert_eq!(start.elapsed(), Duration::from_secs(3));
    assert_eq!(err.kind, PortErrorKind::Timeout);
    assert_eq!(err.message, "rpc_pre_send_timeout");
    assert_eq!(http.appended_frames.lock().expect("lock").len(), 0);
}

#[test]
fn malformed_response_frames_never_panic_on_overflow_truncation_or_zero_page_size() {
    use loro_e2ee_core::content::{self, ContentPurpose};
    use zeroize::Zeroizing;

    let (signer, pk) = content::parse_p384_signing_key(&[9; 48]).expect("signer");
    let seal = |kind: u8, payload: &[u8]| {
        let mut body = vec![0u8];
        body.extend([5u8; 16]);
        body.extend([7u8; 32]);
        body.push(kind);
        body.extend(0u32.to_be_bytes());
        body.extend((payload.len() as u32).to_be_bytes());
        body.extend(payload);
        content::seal_content_v1_with_nonce(
            &[4; 32],
            &[1; 32],
            3,
            "rpc:bQ",
            ContentPurpose::RpcResponse,
            None,
            &[3; 32],
            &signer,
            &[],
            &body,
            &[2; content::CONTENT_NONCE_BYTES],
        )
        .expect("seal")
    };
    let open = |frame: &[u8], direct: bool, page_size: Option<usize>| {
        super::e2ee_wire::open_and_verify_response_frame(
            frame,
            &[1; 32],
            "rpc:bQ",
            3,
            &[3; 32],
            &pk,
            &Zeroizing::new([4; 32]),
            &[5; 16],
            &[7; 32],
            direct,
            None,
            false,
            page_size,
        )
    };

    // Overflowing msg_len in kind=2 falls back safely to `code` without panic.
    let mut overflow_payload = Vec::new();
    overflow_payload.extend((11u16).to_be_bytes());
    overflow_payload.extend(b"peer_denied");
    overflow_payload.extend(u32::MAX.to_be_bytes());
    assert!(matches!(
        open(&seal(2, &overflow_payload), true, None),
        Ok(super::e2ee_wire::OpenedResponseFrame::AuthenticatedError { code, message })
            if code == "peer_denied" && message == "peer_denied"
    ));

    // Truncated kind=2 payload (code_len > available bytes) is rejected cleanly.
    assert!(matches!(
        open(&seal(2, &[0u8, 20u8, b'a']), true, None),
        Err(super::e2ee_wire::ResponseOpenFailure::FrameFormat)
    ));

    // Truncated feature page header (< 8 bytes) is rejected cleanly.
    assert!(matches!(
        open(&seal(1, &[1u8, 2u8, 3u8]), false, None),
        Err(super::e2ee_wire::ResponseOpenFailure::FrameFormat)
    ));

    // Zero expected_page_size returns FrameFormat instead of panicking on div_ceil(0).
    let mut page_payload = Vec::new();
    page_payload.extend(1u32.to_be_bytes());
    page_payload.extend(1u32.to_be_bytes());
    page_payload.push(b'x');
    assert!(matches!(
        open(&seal(1, &page_payload), false, Some(0)),
        Err(super::e2ee_wire::ResponseOpenFailure::FrameFormat)
    ));
}
