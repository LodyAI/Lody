use super::*;
use crate::cloud_bridge::agent_rpc::response_target_for_test;
use crate::cloud_bridge::{CloudMachineMonitor, CloudSessionRuntime};
use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
use crate::cloud_link::{SecretString, TokenSnapshot};
use crate::convex_client::ConvexAsyncClient;
use crate::loro_streams::StreamsHttpClient;
use crate::roost_transport::RoostTransportCoordinator;
use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::post;
use ed25519_dalek::{Signer, SigningKey};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, CodeCollabDirEntryKind, CodeCollabErrorCode,
    CodeCollabFileIndexSnapshot, CodeCollabListDirOk, CodeCollabOpenTextOk, CodeCollabRpcError,
    CodeCollabRpcResult, CodeCollabSearchFilesOk, CodeCollabV3Consistency, CodeCollabV3Coverage,
    CodeCollabV3DiffEntry, CodeCollabV3DiffEntryStatus, CodeCollabV3DiffPage,
    CodeCollabV3DiffResponse, CodeCollabV3DirEntry, CodeCollabV3DirPage,
    CodeCollabV3EntryOrTooLarge, CodeCollabV3MessageEncoding, CodeCollabV3OkStatus,
    CodeCollabV3QueryResponse, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, PortError, PortResult, RemoteCatalogBootstrap, RemoteSyncContext,
    RoomChangedNotifier, SequentialIdGenerator, SessionId, VerifiedPrincipal, VirtualClock,
};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const HOST_INSTANCE: &str = "0123456789abcdef0123456789abcdef";
const STALE_HOST_INSTANCE: &str = "fedcba9876543210fedcba9876543210";

struct NoopSyncPort;
impl DataPlaneSyncPort for NoopSyncPort {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            payload: None,
            server_version: None,
        })
    }
    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct NoopSink;
impl DataPlanePushSink for NoopSink {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

struct MockCodeCollabRpc {
    host_instance: String,
    last_budget: Mutex<Option<CodeCollabV3MessageBudget>>,
    last_caller: Mutex<Option<CodeCollabV3VerifiedStreamsCaller>>,
    purged_principals: Mutex<Vec<String>>,
}

impl MockCodeCollabRpc {
    fn new(host_instance: &str) -> Self {
        Self {
            host_instance: host_instance.to_string(),
            last_budget: Mutex::new(None),
            last_caller: Mutex::new(None),
            purged_principals: Mutex::new(Vec::new()),
        }
    }
}

impl CodeCollabRpcPort for MockCodeCollabRpc {
    fn get_file_index(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn list_dir(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
        _: Option<usize>,
        _: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn search_files(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
        _: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn open_text(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }

    fn v3_host_instance(&self) -> Option<String> {
        Some(self.host_instance.clone())
    }

    fn purge_v3_principal_caches(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        principal_key: &str,
    ) {
        self.purged_principals
            .lock()
            .push(principal_key.to_string());
    }

    fn v3_streams_query(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        if req.common.host_instance != self.host_instance
            || req.common.capability_generation != CODE_COLLAB_V3_CAPABILITY_GENERATION
        {
            return Ok(CodeCollabV3QueryResponse::Error(
                CodeCollabV3ErrorResponse::context_mismatch(
                    &self.host_instance,
                    CODE_COLLAB_V3_CAPABILITY_GENERATION,
                    CodeCollabV3Capabilities::streams_list(),
                ),
            ));
        }
        Ok(CodeCollabV3QueryResponse::Dir(CodeCollabV3DirPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: "rev-streams-1".to_string(),
            entries: vec![CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3DirEntry {
                name: "src".to_string(),
                kind: CodeCollabDirEntryKind::Dir,
            })],
            next_cursor: None,
            coverage: CodeCollabV3Coverage::Complete,
            limited_reason: None,
            consistency: CodeCollabV3Consistency::Live,
        }))
    }

    fn v3_streams_diff(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3DiffRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        if req.host_instance != self.host_instance
            || req.capability_generation != CODE_COLLAB_V3_CAPABILITY_GENERATION
        {
            return Ok(CodeCollabV3DiffResponse::Error(
                CodeCollabV3ErrorResponse::context_mismatch(
                    &self.host_instance,
                    CODE_COLLAB_V3_CAPABILITY_GENERATION,
                    CodeCollabV3Capabilities::streams_list(),
                ),
            ));
        }
        Ok(CodeCollabV3DiffResponse::Ok(CodeCollabV3DiffPage {
            focus_detail: None,
            status: CodeCollabV3OkStatus::Ok,
            revision: "diff-rev-1".to_string(),
            comparison_id: "cmp-1".to_string(),
            base: Some("main".to_string()),
            entries: vec![CodeCollabV3EntryOrTooLarge::Entry(CodeCollabV3DiffEntry {
                path: "README.md".to_string(),
                previous_path: None,
                status: CodeCollabV3DiffEntryStatus::Ok,
                add: Some(3),
                del: Some(1),
                version: Some("v1".to_string()),
            })],
            next_cursor: None,
            coverage: CodeCollabV3Coverage::Complete,
            limited_reason: None,
            consistency: CodeCollabV3Consistency::Snapshot,
        }))
    }
}

struct MockStreamsAuth {
    guest_pubkey: [u8; 32],
    owner_pubkey: [u8; 32],
    verify_calls: AtomicUsize,
    revoked_guest: AtomicBool,
    last_intent_digest: Mutex<Option<String>>,
}

impl CodeCollabV3StreamsAuthPort for MockStreamsAuth {
    fn verify(
        &self,
        req: &CodeCollabV3StreamsAuthRequest,
    ) -> PortResult<Option<CodeCollabV3StreamsVerifiedGrant>> {
        self.verify_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_intent_digest.lock() = Some(req.intent_digest.clone());
        match (req.kind, req.grant_token.as_str()) {
            (CodeCollabV3StreamsAuthKind::SessionRead, "guest-grant-1") => {
                Ok(Some(CodeCollabV3StreamsVerifiedGrant {
                    subject_user_id: "u_guest".to_string(),
                    caller_device_id: "dev_guest_1".to_string(),
                    auth_generation: "gen-1".to_string(),
                    pop_public_key: self.guest_pubkey,
                    granted_access: CodeCollabV3StreamsAuthKind::SessionRead,
                    expires_at_ms: 1_900_000_000_000,
                }))
            }
            (CodeCollabV3StreamsAuthKind::MachineWrite, "owner-write-grant-1") => {
                Ok(Some(CodeCollabV3StreamsVerifiedGrant {
                    subject_user_id: "u_owner".to_string(),
                    caller_device_id: "dev_owner_1".to_string(),
                    auth_generation: "gen-w1".to_string(),
                    pop_public_key: self.owner_pubkey,
                    granted_access: CodeCollabV3StreamsAuthKind::MachineWrite,
                    expires_at_ms: 1_900_000_000_000,
                }))
            }
            _ => Ok(None),
        }
    }

    fn is_revoked(&self, _: &str, _: &str, subject_user_id: &str, _: &str, _: &str) -> bool {
        subject_user_id == "u_guest" && self.revoked_guest.load(Ordering::SeqCst)
    }
}

struct ReplySink {
    raw_replies: Mutex<Vec<Vec<u8>>>,
    tx: watch::Sender<usize>,
}

async fn build_test_harness(
    rpc: Option<Arc<dyn CodeCollabRpcPort>>,
    auth: Option<Arc<dyn CodeCollabV3StreamsAuthPort>>,
    encrypted_workspace: bool,
) -> (
    Arc<CloudCoordinator>,
    Arc<WorkspaceCloudLink>,
    Arc<ReplySink>,
    watch::Receiver<usize>,
    tokio::task::JoinHandle<()>,
) {
    let (tx, rx) = watch::channel(0usize);
    let sink = Arc::new(ReplySink {
        raw_replies: Mutex::new(Vec::new()),
        tx,
    });
    let app = Router::new()
        .route(
            "/gw/ds/lody/{stream_id}",
            post(
                |State(st): State<Arc<ReplySink>>, body: axum::body::Bytes| async move {
                    let len = {
                        let mut replies = st.raw_replies.lock();
                        replies.push(body.to_vec());
                        replies.len()
                    };
                    st.tx.send(len).expect("response observer");
                    StatusCode::NO_CONTENT
                },
            ),
        )
        .with_state(Arc::clone(&sink));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let gw_origin = format!("http://{addr}");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("test gateway");
    });

    let cfg = CloudSessionConfig {
        auth_base_url: gw_origin.clone(),
        convex_base_url: gw_origin.clone(),
        api_base_url: gw_origin.clone(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: "tok_test".to_string(),
            user_id: Some("u_owner".to_string()),
            machine_id: Some("m_test".to_string()),
            machine_name: None,
        },
        network: BackendNetworkPolicy::default(),
    };
    let sync_port = Arc::new(NoopSyncPort);
    let clock = Arc::new(VirtualClock::new(1_800_000_000_000));
    let notifier: RoomChangedNotifier = Arc::new(|_, _| {});
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let root_cancel = CancellationToken::new();
    let roost = Arc::new(
        RoostTransportCoordinator::new(
            Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            notifier.clone(),
            Arc::new(NoopSink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_test".to_string(),
        )
        .unwrap(),
    );
    let (registration_wakeup_tx, _registration_wakeup_rx) = watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = watch::channel(0_u64);

    struct EncryptedModeProvider;
    #[async_trait::async_trait]
    impl crate::cloud_link::E2eeWorkspaceAccessProvider for EncryptedModeProvider {
        fn workspace_stream_mode(&self, _: &str) -> WorkspaceStreamMode {
            WorkspaceStreamMode::Encrypted
        }
        fn allows_remote_pulls(&self, _: &str) -> PortResult<bool> {
            Ok(false)
        }
        fn allows_remote_writes(&self, _: &str) -> PortResult<bool> {
            Ok(false)
        }
        async fn fetch_e2ee_content_streams_token(
            &self,
            _: &str,
        ) -> PortResult<crate::convex_client::LoroStreamsAuthToken> {
            Err(PortError::capability_unavailable("unused in test"))
        }
    }
    let e2ee_provider: Option<Arc<dyn crate::cloud_link::E2eeWorkspaceAccessProvider>> =
        encrypted_workspace.then(|| Arc::new(EncryptedModeProvider) as _);

    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: rpc,
            code_collab_streams_auth: auth,
            data_dir: PathBuf::from("/nonexistent-v3-streams-test"),
            machine_id: "m_test".to_string(),
            default_machine_name: "TestHost".to_string(),
            cli_version: "0.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "u_owner".to_string(),
                machine_name: None,
                workspaces: Vec::new(),
            },
            sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            local_push_sink: Arc::new(NoopSink),
            room_changed_notifier: notifier,
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: CloudSessionRuntime::new(
            convex,
            cfg,
            None,
            None,
            PathBuf::from("/nonexistent-v3-streams-test"),
        ),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_test".to_string(),
            None,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
        ),
        presence_instance_id: "inst_test".to_string(),
        root_cancel: root_cancel.clone(),
        auth_revoked: Arc::new(AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(e2ee_provider)),
        cloud_user_id: Mutex::new("u_owner".to_string()),
        workspace_links: Mutex::new(BTreeMap::new()),
        sync_machines: Mutex::new(BTreeMap::new()),
        rooms: Mutex::new(BTreeMap::new()),
        synced_schedules: Mutex::new(BTreeSet::new()),
        room_sync_generations: Mutex::new(BTreeMap::new()),
        synced_remote_flocks: Mutex::new(BTreeSet::new()),
        session_watchers: Mutex::new(BTreeMap::new()),
        pending_offline_rooms: Mutex::new(BTreeMap::new()),
        retained_observers: Mutex::new(BTreeMap::new()),
        bootstrap_inflight: Mutex::new(BTreeSet::new()),
        known_cloud_workspaces: Mutex::new(BTreeMap::new()),
        e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
        active_session_presence: Mutex::new(BTreeMap::new()),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    let link = WorkspaceCloudLink::new(
        "ws_test",
        TokenSnapshot {
            token: SecretString::new("tok_test".to_string()),
            gateway_base_url: format!("{gw_origin}/gw"),
            generation: 1,
            exp_ms: 9_999_999_999_999,
        },
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    (coord, link, sink, rx, server)
}

#[allow(clippy::too_many_arguments)]
fn make_pop_request(
    cipher: &OwnerEnvelopeCipher,
    signing_key: &SigningKey,
    id: &str,
    method: &str,
    kind: CodeCollabV3StreamsAuthKind,
    caller_device_id: &str,
    auth_generation: &str,
    grant_token: &str,
    reply_to: &str,
    params: Value,
) -> (Value, usize) {
    let expires_at = 1_800_000_060_000u64;
    let session_id = params["sessionId"].as_str().unwrap_or("sess-1");
    let intent_digest = compute_v3_intent_digest(&params);
    let signing_input = build_pop_signing_input(
        kind,
        caller_device_id,
        "ws_test",
        "m_test",
        session_id,
        cipher.owner_session_id(),
        auth_generation,
        id,
        method,
        reply_to,
        expires_at,
        &intent_digest,
    );
    let sig = signing_key.sign(&signing_input);
    let proof = StreamsV3RequestProof {
        version: 1,
        kind,
        caller_device_id: caller_device_id.to_string(),
        auth_generation: auth_generation.to_string(),
        request_id: id.to_string(),
        reply_to: reply_to.to_string(),
        expires_at,
        intent_digest,
        grant_token: grant_token.to_string(),
        pop_signature: URL_SAFE_NO_PAD.encode(sig.to_bytes()),
    };
    let env = cipher
        .seal_value(&json!({
            "v3Proof": proof,
            "params": params,
        }))
        .unwrap();
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "rpcVersion": "1",
        "workspaceId": "ws_test",
        "machineId": "m_test",
        "expiresAt": expires_at,
        "replyTo": reply_to,
        "params": env,
    });
    let raw_len = serde_json::to_vec(&req).unwrap().len();
    (req, raw_len)
}

#[test]
fn exact_plain_streams_envelope_budget_formula_matches_sealed_bytes_around_limit() {
    let cipher = OwnerEnvelopeCipher::new("owner-session-1").unwrap();
    let id = "req-budget-1";
    let method = "code-collab/v3-query";
    let mid = "m_test";
    let h = plain_streams_response_fixed_overhead_bytes(
        id,
        method,
        mid,
        cipher.owner_session_id(),
        cipher.key_id(),
    )
    .unwrap();
    let budget = CodeCollabV3MessageBudget::plain_streams(h);
    assert_eq!(
        budget.encoding,
        CodeCollabV3MessageEncoding::ContentEnvelopeAesGcmBase64Url
    );

    for filler_len in [0usize, 1, 2, 3, 17, 64, 513, 4096] {
        let payload = json!({
            "status": "ok",
            "pad": "中".repeat(filler_len / 3) + &"a".repeat(filler_len % 3)
        });
        let inner_len = serde_json::to_vec(&payload).unwrap().len();
        let predicted = budget.encoded_bytes(inner_len).unwrap();
        let sealed =
            seal_plain_streams_v3_response_bytes(&cipher, id, method, mid, &payload).unwrap();
        assert_eq!(sealed.len(), predicted);
    }

    let mut p_max = 0usize;
    for p in 190_000..200_000 {
        if budget.encoded_bytes(p).unwrap() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES {
            p_max = p;
        }
    }
    let template_len = serde_json::to_vec(&json!({ "s": "" })).unwrap().len();
    let exact_fit = json!({ "s": "a".repeat(p_max - template_len) });
    assert!(budget.fits(&exact_fit));
    let sealed_fit =
        seal_plain_streams_v3_response_bytes(&cipher, id, method, mid, &exact_fit).unwrap();
    assert!(sealed_fit.len() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES);

    let over_by_one = json!({ "s": "a".repeat(p_max - template_len + 1) });
    assert!(!budget.fits(&over_by_one));
    assert!(seal_plain_streams_v3_response_bytes(&cipher, id, method, mid, &over_by_one).is_none());
}

#[test]
fn raw_batch_parser_preserves_pre_parse_byte_lengths_and_enforces_strict_reply_to() {
    let raw = r#"  [ { "id" : "1" , "pad" : "   " } , {"id":"2","text":"\"中\""} ]  "#.as_bytes();
    let parsed = parse_rpc_request_batch_with_raw_sizes(raw).unwrap();
    assert_eq!(parsed.len(), 2);
    let re_encoded_0 = serde_json::to_vec(&parsed[0].0).unwrap().len();
    assert!(parsed[0].1 > re_encoded_0);
    assert_eq!(parsed[0].1, br#"{ "id" : "1" , "pad" : "   " }"#.len());
    assert_eq!(parsed[1].1, r#"{"id":"2","text":"\"中\""}"#.len());

    let now = 1_800_000_000_000u64;
    // Local-only v3-context is rejected on plain Streams.
    let ctx_req = json!({
        "jsonrpc": "2.0",
        "rpcVersion": "1",
        "id": "req-ctx",
        "method": "code-collab/v3-context",
        "machineId": "m_test",
        "workspaceId": "ws_test",
        "expiresAt": now + 60_000,
        "replyTo": "ws_test:rpc:res:client-1",
        "params": { "sessionId": "s1" }
    });
    assert_eq!(
        response_target_for_test(&ctx_req, "ws_test", "m_test", now),
        None
    );

    // Bare broadcast `{ws}:rpc:res` is rejected for Code Collab v3!
    let mut bare_reply_req = ctx_req.clone();
    bare_reply_req["method"] = json!("code-collab/v3-query");
    bare_reply_req["replyTo"] = json!("ws_test:rpc:res");
    assert_eq!(
        response_target_for_test(&bare_reply_req, "ws_test", "m_test", now),
        None
    );

    // Strict per-client nonce replyTo is accepted for all 5 remote v3 methods.
    for method in CODE_COLLAB_V3_REMOTE_METHODS {
        let mut req = ctx_req.clone();
        req["method"] = json!(method);
        assert_eq!(
            response_target_for_test(&req, "ws_test", "m_test", now),
            Some("ws_test:rpc:res:client-1")
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_streams_v3_enforces_ed25519_pop_replay_protection_list_allowlist_and_principal_scoped_purge()
 {
    let guest_sk = SigningKey::from_bytes(&[7u8; 32]);
    let owner_sk = SigningKey::from_bytes(&[9u8; 32]);
    let attacker_sk = SigningKey::from_bytes(&[13u8; 32]);

    let rpc = Arc::new(MockCodeCollabRpc::new(HOST_INSTANCE));
    let auth = Arc::new(MockStreamsAuth {
        guest_pubkey: guest_sk.verifying_key().to_bytes(),
        owner_pubkey: owner_sk.verifying_key().to_bytes(),
        verify_calls: AtomicUsize::new(0),
        revoked_guest: AtomicBool::new(false),
        last_intent_digest: Mutex::new(None),
    });
    let (coord, link, sink, mut rx, server) = build_test_harness(
        Some(Arc::clone(&rpc) as Arc<dyn CodeCollabRpcPort>),
        Some(Arc::clone(&auth) as Arc<dyn CodeCollabV3StreamsAuthPort>),
        false,
    )
    .await;

    let cipher = OwnerEnvelopeCipher::new("owner-1").unwrap();
    let auth_cache = Arc::new(CodeCollabV3StreamsAuthCache::default());
    let reply_to = "ws_test:rpc:res:client-1";

    // 1. Plaintext Guest with valid Ed25519 PoP succeeds on v3-query(dir).
    let (req1, raw1) = make_pop_request(
        &cipher,
        &guest_sk,
        "r1",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            req1.clone(),
            raw1,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 1).await.unwrap();
    let reply1: Value = serde_json::from_slice(&sink.raw_replies.lock()[0]).unwrap();
    let env1 = CodeCollabV2ContentEnvelope::deserialize(&reply1["result"]).unwrap();
    assert_eq!(cipher.open_envelope(&env1).unwrap()["status"], "ok");
    assert_eq!(
        rpc.last_caller.lock().as_ref().unwrap().principal_key(),
        "streams-pop:u_guest:dev_guest_1:gen-1"
    );
    assert_eq!(auth.verify_calls.load(Ordering::SeqCst), 1);

    let owner_key = auth_cache.entries.lock().keys().next().unwrap().clone();
    assert_eq!(owner_key.owner_session_id, "owner-1");
    let other_key = AuthCacheKey {
        owner_session_id: "owner-2".into(),
        ..owner_key
    };
    assert!(
        auth_cache
            .get_valid(
                &other_key,
                coord.ctx.clock.now_epoch_ms().as_u64(),
                auth.as_ref()
            )
            .is_none()
    );
    let mut caller = rpc.last_caller.lock().clone().unwrap();
    caller.subject_user_id = UserId("ab:c".into());
    caller.caller_device_id = "d".into();
    let first = caller.principal_key();
    caller.subject_user_id = UserId("ab".into());
    caller.caller_device_id = "c:d".into();
    assert_ne!(first, caller.principal_key());

    // 2. Exact replay of `r1` is rejected with permission_denied AND does NOT purge cursors!
    coord
        .handle_code_collab_v3_streams_request(&link, &auth_cache, req1, raw1, reply_to.to_string())
        .await;
    rx.wait_for(|&n| n >= 2).await.unwrap();
    let reply2: Value = serde_json::from_slice(&sink.raw_replies.lock()[1]).unwrap();
    let env2 = CodeCollabV2ContentEnvelope::deserialize(&reply2["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env2).unwrap(),
        json!({ "status": "error", "code": "permission_denied" })
    );
    assert!(rpc.purged_principals.lock().is_empty());

    // 3. Attacker who observed `guest-grant-1` under bootstrap key signs with wrong key -> rejected, NO purge!
    let (stolen_req, stolen_raw) = make_pop_request(
        &cipher,
        &attacker_sk,
        "r-stolen",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            stolen_req,
            stolen_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 3).await.unwrap();
    let reply3: Value = serde_json::from_slice(&sink.raw_replies.lock()[2]).unwrap();
    let env3 = CodeCollabV2ContentEnvelope::deserialize(&reply3["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env3).unwrap(),
        json!({ "status": "error", "code": "permission_denied" })
    );
    assert!(rpc.purged_principals.lock().is_empty());

    // 4. Strict list-only allowlist: `kind: "file"` on v3-query, `path`/`paths`/`focusPath` on v3-diff -> unsupported_before_dispatch; `deltaFrom` -> invalid_request.
    let (file_req, file_raw) = make_pop_request(
        &cipher,
        &guest_sk,
        "r-file",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "file",
            "path": "README.md"
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            file_req,
            file_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 4).await.unwrap();
    let reply4: Value = serde_json::from_slice(&sink.raw_replies.lock()[3]).unwrap();
    let env4 = CodeCollabV2ContentEnvelope::deserialize(&reply4["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env4).unwrap(),
        json!({ "status": "error", "code": "unsupported_before_dispatch" })
    );

    let (diff_detail_req, diff_detail_raw) = make_pop_request(
        &cipher,
        &guest_sk,
        "r-diff-detail",
        "code-collab/v3-diff",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "focusPath": "README.md"
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            diff_detail_req,
            diff_detail_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 5).await.unwrap();
    let reply5: Value = serde_json::from_slice(&sink.raw_replies.lock()[4]).unwrap();
    let env5 = CodeCollabV2ContentEnvelope::deserialize(&reply5["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env5).unwrap(),
        json!({ "status": "error", "code": "unsupported_before_dispatch" })
    );

    let (delta_req, delta_raw) = make_pop_request(
        &cipher,
        &guest_sk,
        "r-delta",
        "code-collab/v3-diff",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "deltaFrom": "old-turn"
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            delta_req,
            delta_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 6).await.unwrap();
    let reply6: Value = serde_json::from_slice(&sink.raw_replies.lock()[5]).unwrap();
    let env6 = CodeCollabV2ContentEnvelope::deserialize(&reply6["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env6).unwrap(),
        json!({ "status": "error", "code": "invalid_request" })
    );

    // 5. Revocation of Guest purges ONLY Guest's principal_key!
    auth.revoked_guest.store(true, Ordering::SeqCst);
    let (revoked_req, revoked_raw) = make_pop_request(
        &cipher,
        &guest_sk,
        "r-revoked",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            revoked_req,
            revoked_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 7).await.unwrap();
    let reply7: Value = serde_json::from_slice(&sink.raw_replies.lock()[6]).unwrap();
    let env7 = CodeCollabV2ContentEnvelope::deserialize(&reply7["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env7).unwrap(),
        json!({ "status": "error", "code": "permission_denied" })
    );
    assert_eq!(
        rpc.purged_principals.lock().as_slice(),
        ["streams-pop:u_guest:dev_guest_1:gen-1"]
    );

    // 6. Stale hostInstance with valid owner write PoP on v3-save returns context_mismatch with streams capabilities.
    let (stale_save, stale_save_raw) = make_pop_request(
        &cipher,
        &owner_sk,
        "r-save-stale",
        "code-collab/v3-save",
        CodeCollabV3StreamsAuthKind::MachineWrite,
        "dev_owner_1",
        "gen-w1",
        "owner-write-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": STALE_HOST_INSTANCE,
            "capabilityGeneration": 1,
            "op": "status",
            "saveId": HOST_INSTANCE
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            stale_save,
            stale_save_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 8).await.unwrap();
    let reply8: Value = serde_json::from_slice(&sink.raw_replies.lock()[7]).unwrap();
    let env8 = CodeCollabV2ContentEnvelope::deserialize(&reply8["result"]).unwrap();
    let inner8 = cipher.open_envelope(&env8).unwrap();
    assert_eq!(inner8["code"], "context_mismatch");
    assert_eq!(inner8["hostInstance"], HOST_INSTANCE);

    server.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_streams_v3_fails_closed_without_auth_verifier_and_on_e2ee_workspaces() {
    let guest_sk = SigningKey::from_bytes(&[7u8; 32]);
    let cipher = OwnerEnvelopeCipher::new("owner-1").unwrap();
    let auth_cache = Arc::new(CodeCollabV3StreamsAuthCache::default());
    let reply_to = "ws_test:rpc:res:client-1";

    let rpc_a = Arc::new(MockCodeCollabRpc::new(HOST_INSTANCE));
    let (coord_a, link_a, sink_a, mut rx_a, server_a) = build_test_harness(
        Some(Arc::clone(&rpc_a) as Arc<dyn CodeCollabRpcPort>),
        None,
        false,
    )
    .await;
    assert!(coord_a.code_collab_v3_streams_context().is_none());

    let (req_a, raw_a) = make_pop_request(
        &cipher,
        &guest_sk,
        "ra",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    coord_a
        .handle_code_collab_v3_streams_request(
            &link_a,
            &auth_cache,
            req_a,
            raw_a,
            reply_to.to_string(),
        )
        .await;
    rx_a.wait_for(|&n| n >= 1).await.unwrap();
    let reply_a: Value = serde_json::from_slice(&sink_a.raw_replies.lock()[0]).unwrap();
    let env_a = CodeCollabV2ContentEnvelope::deserialize(&reply_a["result"]).unwrap();
    assert_eq!(
        cipher.open_envelope(&env_a).unwrap(),
        json!({ "status": "error", "code": "permission_denied" })
    );
    assert!(rpc_a.purged_principals.lock().is_empty());
    server_a.abort();

    let rpc_b = Arc::new(MockCodeCollabRpc::new(HOST_INSTANCE));
    let auth_b = Arc::new(MockStreamsAuth {
        guest_pubkey: guest_sk.verifying_key().to_bytes(),
        owner_pubkey: guest_sk.verifying_key().to_bytes(),
        verify_calls: AtomicUsize::new(0),
        revoked_guest: AtomicBool::new(false),
        last_intent_digest: Mutex::new(None),
    });
    let (coord_b, link_b, sink_b, mut rx_b, server_b) = build_test_harness(
        Some(Arc::clone(&rpc_b) as Arc<dyn CodeCollabRpcPort>),
        Some(Arc::clone(&auth_b) as Arc<dyn CodeCollabV3StreamsAuthPort>),
        true,
    )
    .await;
    let (req_b, raw_b) = make_pop_request(
        &cipher,
        &guest_sk,
        "rb",
        "code-collab/v3-query",
        CodeCollabV3StreamsAuthKind::SessionRead,
        "dev_guest_1",
        "gen-1",
        "guest-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        }),
    );
    coord_b
        .handle_code_collab_v3_streams_request(
            &link_b,
            &auth_cache,
            req_b,
            raw_b,
            reply_to.to_string(),
        )
        .await;
    rx_b.wait_for(|&n| n >= 1).await.unwrap();
    let reply_b: Value = serde_json::from_slice(&sink_b.raw_replies.lock()[0]).unwrap();
    assert_eq!(reply_b["error"]["code"], "permission_denied");
    assert_eq!(auth_b.verify_calls.load(Ordering::SeqCst), 0);
    server_b.abort();
}

struct MockBodyReadCodeCollabRpc {
    host_instance: String,
    capabilities: CodeCollabV3Capabilities,
    last_budget: Mutex<Option<CodeCollabV3MessageBudget>>,
    last_caller: Mutex<Option<CodeCollabV3VerifiedStreamsCaller>>,
    read_calls: AtomicUsize,
    diff_read_calls: AtomicUsize,
    purged_principals: Mutex<Vec<String>>,
    revoke_during_diff_read: Option<Arc<AtomicBool>>,
}

impl CodeCollabRpcPort for MockBodyReadCodeCollabRpc {
    fn get_file_index(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn list_dir(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
        _: Option<usize>,
        _: Option<&str>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn search_files(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
        _: Option<usize>,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }
    fn open_text(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        _: &SessionId,
        _: Option<&str>,
        _: Option<&str>,
        _: &str,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
        Ok(Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "unused",
        )))
    }

    fn v3_host_instance(&self) -> Option<String> {
        Some(self.host_instance.clone())
    }

    fn v3_streams_capabilities(&self) -> CodeCollabV3Capabilities {
        self.capabilities.clone()
    }

    fn purge_v3_principal_caches(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &str,
        principal_key: &str,
    ) {
        self.purged_principals
            .lock()
            .push(principal_key.to_string());
    }

    fn v3_streams_query(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        use base64::engine::general_purpose::STANDARD;
        use lody_ports::{
            CodeCollabV3BlockEncoding, CodeCollabV3DataBlock, CodeCollabV3FileDescriptor,
            CodeCollabV3FileKind, CodeCollabV3FileOk,
        };

        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        match &req.kind {
            lody_ports::CodeCollabV3QueryKind::File(file_req) => {
                let raw = b"hello streams v3";
                let digest = format!("sha256:{}", hex::encode(Sha256::digest(raw)));
                let block = CodeCollabV3DataBlock {
                    version: "ver-1".to_string(),
                    offset: 0,
                    raw_length: raw.len(),
                    total_bytes: raw.len() as u64,
                    encoding: CodeCollabV3BlockEncoding::Raw,
                    encoded_length: raw.len(),
                    block_digest: digest.clone(),
                    data: STANDARD.encode(raw),
                };
                let inline_blocks = file_req
                    .inline_budget_bytes
                    .filter(|&b| b > 0)
                    .map(|_| vec![block]);
                let resp = CodeCollabV3QueryResponse::FileOk(CodeCollabV3FileOk {
                    status: CodeCollabV3OkStatus::Ok,
                    file: CodeCollabV3FileDescriptor {
                        handle: format!("fh:{}", file_req.path),
                        version: "ver-1".to_string(),
                        raw_bytes: raw.len() as u64,
                        kind: CodeCollabV3FileKind::Text,
                        format: None,
                        digest: Some(digest),
                        block_bytes: 65_536,
                    },
                    inline_blocks,
                    next_offset: None,
                });
                assert!(budget.fits(&resp));
                Ok(resp)
            }
            _ => Ok(CodeCollabV3QueryResponse::Dir(CodeCollabV3DirPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: "rev-1".to_string(),
                entries: vec![],
                next_cursor: None,
                coverage: CodeCollabV3Coverage::Complete,
                limited_reason: None,
                consistency: CodeCollabV3Consistency::Live,
            })),
        }
    }

    fn v3_streams_read(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<lody_ports::CodeCollabV3ReadResponse> {
        use base64::engine::general_purpose::STANDARD;
        use lody_ports::{
            CodeCollabV3BlockEncoding, CodeCollabV3DataBlock, CodeCollabV3ReadResponse,
        };

        self.read_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        let raw = b"chunk-body-bytes";
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(raw)));
        let block = CodeCollabV3DataBlock {
            version: "ver-1".to_string(),
            offset: req.offset,
            raw_length: raw.len(),
            total_bytes: req.offset + raw.len() as u64,
            encoding: CodeCollabV3BlockEncoding::Raw,
            encoded_length: raw.len(),
            block_digest: digest,
            data: STANDARD.encode(raw),
        };
        let resp = CodeCollabV3ReadResponse::ok(vec![block], None);
        assert!(budget.fits(&resp));
        Ok(resp)
    }

    fn v3_streams_diff(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3DiffRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        use base64::engine::general_purpose::STANDARD;
        use lody_ports::{
            CodeCollabV3BlockEncoding, CodeCollabV3DataBlock, CodeCollabV3DiffBlobDescriptor,
            CodeCollabV3DiffDetail, CodeCollabV3DiffDetailStatus, CodeCollabV3DiffDetailsOk,
            CodeCollabV3DiffInlinePatch, CodeCollabV3DiffPatchDescriptor,
            CodeCollabV3PatchSegmentDescriptor, CodeCollabV3PatchStatus,
        };

        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        let target_paths: Vec<String> = if let Some(p) = &req.path {
            vec![p.clone()]
        } else if let Some(ps) = &req.paths {
            ps.clone()
        } else {
            return Ok(CodeCollabV3DiffResponse::Ok(CodeCollabV3DiffPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: "rev-diff-1".to_string(),
                comparison_id: "cmp_1".to_string(),
                base: Some("HEAD".to_string()),
                entries: vec![],
                next_cursor: None,
                coverage: CodeCollabV3Coverage::Complete,
                limited_reason: None,
                consistency: CodeCollabV3Consistency::Snapshot,
                focus_detail: None,
            }));
        };
        let patch_raw = b"@@ -1 +1 @@\n-old\n+new\n";
        let patch_digest = format!("sha256:{}", hex::encode(Sha256::digest(patch_raw)));
        let details: Vec<CodeCollabV3DiffDetail> = target_paths
            .into_iter()
            .map(|path| {
                let seg = CodeCollabV3PatchSegmentDescriptor {
                    comparison_id: req
                        .comparison_id
                        .clone()
                        .unwrap_or_else(|| "cmp_1".to_string()),
                    path: path.clone(),
                    segment_index: 0,
                    handle: format!("ph:{path}"),
                    version: "pver-1".to_string(),
                    raw_bytes: patch_raw.len() as u64,
                    digest: patch_digest.clone(),
                    block_bytes: 65_536,
                    old_start_line: 1,
                    old_line_count: 1,
                    new_start_line: 1,
                    new_line_count: 1,
                    skipped_lines: 0,
                    continued: false,
                };
                let inline_patch = req.inline_budget_bytes.filter(|&b| b > 0).map(|_| {
                    CodeCollabV3DiffInlinePatch {
                        segment: seg.clone(),
                        blocks: vec![CodeCollabV3DataBlock {
                            version: "pver-1".to_string(),
                            offset: 0,
                            raw_length: patch_raw.len(),
                            total_bytes: patch_raw.len() as u64,
                            encoding: CodeCollabV3BlockEncoding::Raw,
                            encoded_length: patch_raw.len(),
                            block_digest: patch_digest.clone(),
                            data: STANDARD.encode(patch_raw),
                        }],
                    }
                });
                CodeCollabV3DiffDetail {
                    path: path.clone(),
                    previous_path: None,
                    status: CodeCollabV3DiffDetailStatus::Ok,
                    base: None,
                    head: Some(CodeCollabV3DiffBlobDescriptor {
                        handle: format!("dh:{path}"),
                        version: "hver-1".to_string(),
                        raw_bytes: 4,
                        digest: format!("sha256:{}", hex::encode(Sha256::digest(b"new\n"))),
                        block_bytes: 65_536,
                        format: None,
                    }),
                    patch: Some(CodeCollabV3DiffPatchDescriptor {
                        status: CodeCollabV3PatchStatus::Available,
                        segments: vec![seg],
                        next_cursor: None,
                    }),
                    inline_blocks: None,
                    inline_patch,
                }
            })
            .collect();
        let resp = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
            status: CodeCollabV3OkStatus::Ok,
            comparison_id: req
                .comparison_id
                .clone()
                .unwrap_or_else(|| "cmp_1".to_string()),
            base: Some("HEAD".to_string()),
            details,
            next_cursor: None,
        });
        assert!(budget.fits(&resp));
        Ok(resp)
    }

    fn v3_streams_diff_read(
        &self,
        caller: &CodeCollabV3VerifiedStreamsCaller,
        req: &lody_ports::CodeCollabV3DiffReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<lody_ports::CodeCollabV3DiffReadResponse> {
        use base64::engine::general_purpose::STANDARD;
        use lody_ports::{
            CodeCollabV3BlockEncoding, CodeCollabV3DataBlock, CodeCollabV3DiffReadItemOk,
            CodeCollabV3DiffReadItemResult, CodeCollabV3DiffReadResponse,
        };

        self.diff_read_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_budget.lock() = Some(budget);
        *self.last_caller.lock() = Some(caller.clone());
        if let Some(flag) = &self.revoke_during_diff_read {
            flag.store(true, Ordering::SeqCst);
        }
        let raw = b"part";
        let digest = format!("sha256:{}", hex::encode(Sha256::digest(raw)));
        let resp = CodeCollabV3DiffReadResponse::ok(
            vec![CodeCollabV3DiffReadItemResult::Ok(
                CodeCollabV3DiffReadItemOk {
                    index: 0,
                    blocks: vec![CodeCollabV3DataBlock {
                        version: "hver-1".to_string(),
                        offset: req.reads[0].offset,
                        raw_length: raw.len(),
                        total_bytes: 16,
                        encoding: CodeCollabV3BlockEncoding::Raw,
                        encoded_length: raw.len(),
                        block_digest: digest,
                        data: STANDARD.encode(raw),
                    }],
                    next_offset: Some(req.reads[0].offset + raw.len() as u64),
                },
            )],
            Some(0),
        );
        assert!(budget.fits(&resp));
        Ok(resp)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn plain_streams_v3_body_read_adapter_supports_query_file_read_diff_detail_diff_read_and_gates_save()
 {
    let guest_sk = SigningKey::from_bytes(&[31u8; 32]);
    let owner_sk = SigningKey::from_bytes(&[32u8; 32]);
    let mut requested_caps = CodeCollabV3Capabilities::streams_read_only();
    // Deliberately try to include Save + Local flags to verify transport sanitizes them off.
    requested_caps.code_collab_v3_streams_save = Some(1);
    requested_caps.code_collab_v3_local_files = Some(1);

    let rpc = Arc::new(MockBodyReadCodeCollabRpc {
        host_instance: HOST_INSTANCE.to_string(),
        capabilities: requested_caps,
        last_budget: Mutex::new(None),
        last_caller: Mutex::new(None),
        read_calls: AtomicUsize::new(0),
        diff_read_calls: AtomicUsize::new(0),
        purged_principals: Mutex::new(Vec::new()),
        revoke_during_diff_read: None,
    });
    let auth = Arc::new(MockStreamsAuth {
        guest_pubkey: guest_sk.verifying_key().to_bytes(),
        owner_pubkey: owner_sk.verifying_key().to_bytes(),
        verify_calls: AtomicUsize::new(0),
        revoked_guest: AtomicBool::new(false),
        last_intent_digest: Mutex::new(None),
    });
    let (coord, link, sink, mut rx, server) = build_test_harness(
        Some(Arc::clone(&rpc) as Arc<dyn CodeCollabRpcPort>),
        Some(Arc::clone(&auth) as Arc<dyn CodeCollabV3StreamsAuthPort>),
        false,
    )
    .await;

    // 1. Context advertises streams read-only capabilities and sanitizes off Save & Local.
    let ctx_snap = coord
        .code_collab_v3_streams_context()
        .expect("streams context");
    assert_eq!(ctx_snap.capabilities.code_collab_v3_streams_browse, Some(1));
    assert_eq!(
        ctx_snap.capabilities.code_collab_v3_streams_diff_list,
        Some(1)
    );
    assert_eq!(ctx_snap.capabilities.code_collab_v3_streams_files, Some(1));
    assert_eq!(ctx_snap.capabilities.code_collab_v3_streams_diff, Some(1));
    assert_eq!(ctx_snap.capabilities.code_collab_v3_streams_save, None);
    assert_eq!(ctx_snap.capabilities.code_collab_v3_local_files, None);

    let cipher = OwnerEnvelopeCipher::new("owner-1").unwrap();
    let auth_cache = Arc::new(CodeCollabV3StreamsAuthCache::default());
    let reply_to = "ws_test:rpc:res:guest-body-1";

    let send_and_open = |id: &str, method: &str, params: Value| {
        make_pop_request(
            &cipher,
            &guest_sk,
            id,
            method,
            CodeCollabV3StreamsAuthKind::SessionRead,
            "dev_guest_1",
            "gen-1",
            "guest-grant-1",
            reply_to,
            params,
        )
    };

    // 2. Guest query(kind: "file") with inlineBudgetBytes + acceptEncodings succeeds.
    let (qfile_req, qfile_raw) = send_and_open(
        "br-1",
        "code-collab/v3-query",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "kind": "file",
            "path": "src/app.rs",
            "inlineBudgetBytes": 4096,
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            qfile_req,
            qfile_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 1).await.unwrap();
    let r1_raw = sink.raw_replies.lock()[0].clone();
    assert!(r1_raw.len() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES);
    let r1: Value = serde_json::from_slice(&r1_raw).unwrap();
    let inner1 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r1["result"]).unwrap())
        .unwrap();
    assert_eq!(inner1["status"], "ok");
    assert_eq!(inner1["file"]["handle"], "fh:src/app.rs");
    assert_eq!(inner1["inlineBlocks"].as_array().unwrap().len(), 1);
    assert_eq!(
        rpc.last_caller.lock().as_ref().unwrap().subject_user_id.0,
        "u_guest"
    );
    assert_eq!(
        rpc.last_budget.lock().unwrap().encoding,
        CodeCollabV3MessageEncoding::ContentEnvelopeAesGcmBase64Url
    );

    // 3. Guest v3-read succeeds with verified caller and exact budget.
    let (read_req, read_raw) = send_and_open(
        "br-2",
        "code-collab/v3-read",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "handle": "fh:src/app.rs",
            "offset": 0,
            "length": 65536,
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            read_req,
            read_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 2).await.unwrap();
    let r2: Value = serde_json::from_slice(&sink.raw_replies.lock()[1]).unwrap();
    let inner2 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r2["result"]).unwrap())
        .unwrap();
    assert_eq!(inner2["status"], "ok");
    assert_eq!(inner2["blocks"].as_array().unwrap().len(), 1);
    assert!(inner2["nextOffset"].is_null());
    assert_eq!(rpc.read_calls.load(Ordering::SeqCst), 1);

    // 4. Guest v3-diff detail (path + inlineBudgetBytes + knownKeys) and viewport batch (paths) succeed.
    let (diff_req, diff_raw) = send_and_open(
        "br-3",
        "code-collab/v3-diff",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "path": "src/app.rs",
            "inlineBudgetBytes": 4096,
            "knownKeys": ["k1"],
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            diff_req,
            diff_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 3).await.unwrap();
    let r3: Value = serde_json::from_slice(&sink.raw_replies.lock()[2]).unwrap();
    let inner3 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r3["result"]).unwrap())
        .unwrap();
    assert_eq!(inner3["status"], "ok");
    assert_eq!(inner3["comparisonId"], "cmp_1");
    assert_eq!(inner3["details"][0]["path"], "src/app.rs");
    assert!(inner3["details"][0]["inlinePatch"].is_object());

    let (batch_diff_req, batch_diff_raw) = send_and_open(
        "br-4",
        "code-collab/v3-diff",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "comparisonId": "cmp_1",
            "paths": ["src/app.rs", "src/lib.rs"]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            batch_diff_req,
            batch_diff_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 4).await.unwrap();
    let r4: Value = serde_json::from_slice(&sink.raw_replies.lock()[3]).unwrap();
    let inner4 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r4["result"]).unwrap())
        .unwrap();
    assert_eq!(inner4["status"], "ok");
    assert_eq!(inner4["details"].as_array().unwrap().len(), 2);

    // 5. Guest v3-diff-read batch succeeds and preserves short-read nextIndex + nextOffset.
    let (dread_req, dread_raw) = send_and_open(
        "br-5",
        "code-collab/v3-diff-read",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [
                { "handle": "dh:src/app.rs", "offset": 0, "length": 16 }
            ],
            "acceptEncodings": ["raw", "gzip"]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            dread_req,
            dread_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 5).await.unwrap();
    let r5: Value = serde_json::from_slice(&sink.raw_replies.lock()[4]).unwrap();
    let inner5 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r5["result"]).unwrap())
        .unwrap();
    assert_eq!(inner5["status"], "ok");
    assert_eq!(inner5["nextIndex"], 0);
    assert_eq!(inner5["results"][0]["nextOffset"], 4);
    assert_eq!(rpc.diff_read_calls.load(Ordering::SeqCst), 1);

    // 6. Local-only responseFormat=binary on v3-read and oversized diff-read sum -> invalid_request (never dispatched).
    let (bin_req, bin_raw) = send_and_open(
        "br-6",
        "code-collab/v3-read",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "handle": "fh:src/app.rs",
            "offset": 0,
            "length": 16,
            "responseFormat": "binary"
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            bin_req,
            bin_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 6).await.unwrap();
    let r6: Value = serde_json::from_slice(&sink.raw_replies.lock()[5]).unwrap();
    let inner6 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r6["result"]).unwrap())
        .unwrap();
    assert_eq!(inner6["code"], "invalid_request");
    assert_eq!(rpc.read_calls.load(Ordering::SeqCst), 1);

    let (oversum_req, oversum_raw) = send_and_open(
        "br-7",
        "code-collab/v3-diff-read",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [
                { "handle": "dh:src/app.rs", "offset": 0, "length": 131072 },
                { "handle": "dh:src/lib.rs", "offset": 0, "length": 131073 }
            ]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            oversum_req,
            oversum_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 7).await.unwrap();
    let r7: Value = serde_json::from_slice(&sink.raw_replies.lock()[6]).unwrap();
    let inner7 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r7["result"]).unwrap())
        .unwrap();
    assert_eq!(inner7["code"], "invalid_request");
    assert_eq!(rpc.diff_read_calls.load(Ordering::SeqCst), 1);

    // 7. Save stays strictly disabled even with valid owner MachineWrite PoP.
    let (save_req, save_raw) = make_pop_request(
        &cipher,
        &owner_sk,
        "br-8",
        "code-collab/v3-save",
        CodeCollabV3StreamsAuthKind::MachineWrite,
        "dev_owner_1",
        "gen-w1",
        "owner-write-grant-1",
        reply_to,
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "op": "status",
            "saveId": HOST_INSTANCE
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            save_req,
            save_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 8).await.unwrap();
    let r8: Value = serde_json::from_slice(&sink.raw_replies.lock()[7]).unwrap();
    let inner8 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r8["result"]).unwrap())
        .unwrap();
    assert_eq!(inner8["code"], "unsupported_before_dispatch");

    // 8. Revocation blocks delivery on v3-diff-read and purges ONLY the revoked principal.
    auth.revoked_guest.store(true, Ordering::SeqCst);
    let (revoked_req, revoked_raw) = send_and_open(
        "br-9",
        "code-collab/v3-diff-read",
        json!({
            "sessionId": "sess-1",
            "rootId": "main",
            "hostInstance": HOST_INSTANCE,
            "capabilityGeneration": 1,
            "comparisonId": "cmp_1",
            "reads": [{ "handle": "dh:src/app.rs", "offset": 0, "length": 16 }]
        }),
    );
    coord
        .handle_code_collab_v3_streams_request(
            &link,
            &auth_cache,
            revoked_req,
            revoked_raw,
            reply_to.to_string(),
        )
        .await;
    rx.wait_for(|&n| n >= 9).await.unwrap();
    let r9: Value = serde_json::from_slice(&sink.raw_replies.lock()[8]).unwrap();
    let inner9 = cipher
        .open_envelope(&CodeCollabV2ContentEnvelope::deserialize(&r9["result"]).unwrap())
        .unwrap();
    assert_eq!(inner9["code"], "permission_denied");
    assert_eq!(rpc.diff_read_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        rpc.purged_principals.lock().as_slice(),
        &["streams-pop:u_guest:dev_guest_1:gen-1".to_string()]
    );

    server.abort();
}

#[test]
fn replay_window_survives_grant_reset_and_rejects_overflow() {
    let cache = CodeCollabV3StreamsAuthCache::default();
    assert!(cache.claim_request_id("ws", "first", 20, 1));
    cache
        .seen_proofs
        .lock()
        .extend((1..REPLAY_CACHE_MAX_ENTRIES).map(|i| (("ws".to_string(), i.to_string()), 30)));
    assert!(!cache.claim_request_id("ws", "extra", 40, 2));
    cache.purge_workspace("ws");
    assert!(!cache.claim_request_id("ws", "first", 20, 3));
    assert!(!cache.claim_request_id("ws", "expired", 20, 20));
    assert!(cache.claim_request_id("ws", "extra", 40, 20));
    assert!(!cache.claim_request_id("ws", "1", 30, 21));
}
