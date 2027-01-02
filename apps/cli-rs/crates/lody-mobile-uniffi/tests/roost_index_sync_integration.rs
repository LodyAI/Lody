//! Real-`RepoEngine` integration tests for Fix PR-2 Stage 1 (`REQ-E2EE-19..22`, `REQ-CONS-08`,
//! `REQ-SYNC-05`, `REQ-IOS-01`):
//! - Over-128-turn cross-page anti-hijack in encrypted & plaintext Roost streams (`openSession` &
//!   `loadOlderSession`), proving a forged tail duplicate `businessId` on page 1 cannot hijack an
//!   older primary on page 2 or consume a visible slot.
//! - Cross-page `lody_mc_st_v1` state patch and `lody_mc_perm_v1` (keyed by
//!   `sha256(assistant_business_id)`) hydration from page 1 onto page 2 entries.
//! - Over-40 non-user tail turns preserving `composer.mcpServerIds` (`last_known_user_mcp_server_ids`)
//!   and reporting `billableTurnCount: None` while `hasMore: true`.
//! - `MobileLodyClient::set_workspace_read_only_for` per-workspace isolation and `start()` replay.

#![expect(clippy::disallowed_methods, reason = "test helper task")]
mod support;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::ClientHostBridge;
use lody_client::{ClientEventKind, ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_core::{
    AuthAndAccessPort, ExecutionIntentSubject, IntentKind, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, canonical_intent_digest,
};
use lody_mobile_projection::{CheckTurnQuotaResult, EditSessionResult};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientStatus, MobileEventListener, MobileProductionConfig,
    open_mobile_lody_client_production,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, PortError, PortResult, SessionId, StreamsSyncToken,
    UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    FlockKey, FlockOp, RoostBatchWrite, RoostIndexKey, RoostParentRef, RoostQuery, WireValue,
};
use loro_repo_client::{ClientOptions, NamespaceConfig, ReadMode, RoostWriteBatchOpts};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};
use support::{
    encrypted_ns_config, make_temp_dir, session_doc_base as session_doc, session_doc_id,
    session_roost_id, shared_test_runtime, wire_val,
};

struct TestBackend {
    profile: ServerProfile,
}

#[async_trait]
impl AuthAndAccessPort for TestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("u-stage1".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for TestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for TestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct TestHostBridge;

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct StaticE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    owner: [u8; 32],
}

impl StaticE2eeEngine {
    fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            owner,
        }
    }

    fn set_encrypted(&self, ws: &WorkspaceId) {
        self.modes.lock().expect("lock").insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states.lock().expect("lock").insert(
            ws.clone(),
            E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: "aa".repeat(32),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        );
    }

    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
        self.states.lock().expect("lock").insert(
            ws.clone(),
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        );
    }
}

#[async_trait]
impl ClientE2eeEngine for StaticE2eeEngine {
    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(workspace_id).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }
    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.lock().expect("lock").get(workspace_id).cloned())
    }
    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn execute_e2ee_command(
        &self,
        _workspace_id: &WorkspaceId,
        action: &str,
        _payload: Value,
    ) -> PortResult<lody_client::ClientReply> {
        if action == "lodyInternal/roostWriterOwner" {
            return Ok(lody_client::ClientReply::Json {
                schema_version: 1,
                data: json!({ "ownerB64": STANDARD.encode(self.owner) }),
            });
        }
        Err(PortError::capability_unavailable(action))
    }
    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterOwner" {
            return Ok(json!({ "ownerB64": STANDARD.encode(self.owner) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

fn test_profile() -> ServerProfile {
    support::test_profile("inst-stage1-int", None)
}

async fn seal_roost_turn(
    roost: &loro_repo_client::RoostHandle,
    owner: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
) -> (String, String) {
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!([kind, business_id, segment_id])).expect("key json"));
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": kind,
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": payload,
    });
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("envelope json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("atomic create+seal roost turn");
    let tid = res.updates[0].turn_id_hex.clone();
    let wire = roost
        .read(
            RoostQuery::Turns {
                turn_ids: vec![tid.clone()],
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read sealed turn");
    let val = serde_json::to_value(WireValue(wire)).expect("decode turn");
    let root = val.get("data").unwrap_or(&val);
    let owner = root["turns"][0]["turn"]["owner"]
        .as_str()
        .expect("turn owner hex")
        .to_string();
    (tid, owner)
}

async fn wait_for_session_event(
    rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
    target_sid: &str,
) -> Value {
    wait_for_matching_session(rx, target_sid, |snap| {
        snap["status"].as_str() == Some("live") && snap["historyLoading"] != json!(true)
    })
    .await
}

async fn wait_for_matching_session(
    rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
    target_sid: &str,
    matches: impl Fn(&Value) -> bool,
) -> Value {
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let ev = rx.recv().await.expect("broadcast event");
            if let ClientEventKind::Runtime { event_json } = ev.kind {
                let parsed: Value = serde_json::from_str(&event_json).expect("runtime event json");
                if parsed["method"] == "session"
                    && parsed["payload"]["sessionId"].as_str() == Some(target_sid)
                    && let Some(session_str) = parsed["payload"]["session"].as_str()
                {
                    let snap: Value =
                        serde_json::from_str(session_str).expect("session snapshot json");
                    if matches(&snap) {
                        return snap;
                    }
                }
            }
        }
    })
    .await
    .expect("timed out waiting for session event")
}

/// Deliver the first page of headers only after a second connection has committed an
/// approval. The page is now stale and the subscription's initial snapshot is the
/// only notification the reader will get. All reads and writes go to the real engine.
#[tokio::test]
async fn opening_session_delivers_permission_committed_after_first_roost_headers() {
    check_opening_permission(false).await;
}

/// A local observer can finish while the opening refresh is still assembling
/// presence. Publishing that older page must not roll back the permission.
#[tokio::test]
async fn opening_session_keeps_permission_observed_before_refresh_commits() {
    check_opening_permission(true).await;
}

async fn check_opening_permission(observer_first: bool) {
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, KeyringSecretEnvelope, RoostBatchWriteOp, RoostPathSegment,
        ServerMessage,
    };
    use loro_repo_client::{ClientError, FramedStreamTransport, RepoClient, RepoTransport};

    struct Interleave {
        inner: FramedStreamTransport<tokio::io::DuplexStream>,
        subscribe: Arc<tokio::sync::Notify>,
        resume: Option<Arc<tokio::sync::Notify>>,
        session_doc: String,
        page_read: Arc<tokio::sync::Notify>,
        headers: Mutex<Option<u64>>,
        writer: Mutex<Option<loro_repo_client::RoostHandle>>,
    }

    #[async_trait]
    impl RepoTransport for Interleave {
        async fn send_request(&self, env: &ClientEnvelope) -> Result<(), ClientError> {
            if matches!(&env.request, ClientRequest::EphemeralRead { room, .. } if room.id == self.session_doc)
                && let Some(resume) = &self.resume
            {
                self.page_read.notify_one();
                resume.notified().await;
            }
            if matches!(env.request, ClientRequest::RoostSubscribe { .. }) {
                self.subscribe.notified().await;
            }
            if matches!(
                env.request,
                ClientRequest::RoostRead {
                    query: RoostQuery::Headers { .. },
                    ..
                }
            ) {
                *self.headers.lock().unwrap() = Some(env.req_id);
            }
            self.inner.send_request(env).await
        }

        async fn recv(&self) -> Result<Option<ServerMessage>, ClientError> {
            let frame = self.inner.recv().await?;
            let writer = match &frame {
                Some(ServerMessage::Ok { req_id, .. })
                    if Some(*req_id) == *self.headers.lock().unwrap() =>
                {
                    self.writer.lock().unwrap().take()
                }
                _ => None,
            };
            if let Some(writer) = writer {
                seal_roost_turn(&writer, [0x11; 32], "message", "a-1", "primary", json!({
                    "id": "a-1", "role": "assistant", "userTurnId": "u-1",
                    "status": "processing", "finished": false, "timestamp":"2026-12-18T00:00:02Z", "items": [{
                        "type": "permission_request", "requestId": "during-open",
                        "toolCallId": "tc-1", "title": "Run command",
                        "options": [{"optionId":"allow","name":"Allow","kind":"allow_once"}]
                    }]
                })).await;
            }
            Ok(frame)
        }

        async fn send_keyring_secret(
            &self,
            env: &KeyringSecretEnvelope,
            secret: &[u8],
        ) -> Result<(), ClientError> {
            self.inner.send_keyring_secret(env, secret).await
        }

        async fn close(&self) -> Result<(), ClientError> {
            self.inner.close().await
        }
    }

    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().to_path_buf();
    let engine = RepoEngine::open_dir(&dir).unwrap();
    let ws = WorkspaceId("ws-open".into());
    let sid = SessionId("sess-open".into());
    let peer = engine.connect_in_process(ClientOptions::default());
    let ns = peer.namespace(&ws.0, encrypted_ns_config(&ws));
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    session_doc_id(&sid),
                    "historyBackend",
                    wire_val(&json!("roost")),
                ),
                set_doc_meta_field(session_doc_id(&sid), "machineId", wire_val(&json!("m-1"))),
            ],
            None,
        )
        .await
        .unwrap();
    let writer = ns.roost(session_roost_id(&ws, &sid));
    seal_roost_turn(&writer, [0x11; 32], "message", "u-1", "primary", json!({
        "id":"u-1","role":"user","status":"handled","timestamp":"2026-12-18T00:00:01Z","items":[{"type":"text","text":"hello"}]
    })).await;

    let key = STANDARD.encode(br#"["message","a-1","primary"]"#);
    let opts = || RoostWriteBatchOpts {
        owner_b64: STANDARD.encode([0x11; 32]),
        ..RoostWriteBatchOpts::default()
    };
    if observer_first {
        let content = json!({
            "lodyHistory": {"version":"1","kind":"message","businessId":"a-1","segmentId":"primary"},
            "content": {
                "id":"a-1", "role":"assistant", "userTurnId":"u-1",
                "status":"processing", "finished":false, "timestamp":"2026-12-18T00:00:02Z",
                "items":[]
            }
        });
        let start = RoostBatchWrite::CreateOnce {
            key_b64: key.clone(),
            parents: Vec::new(),
            content_json: content.to_string(),
        };
        writer.write_batch(vec![start], opts()).await.unwrap();
    }
    let (reader, server) = tokio::io::duplex(256 * 1024);
    let server = tokio::spawn(async move { engine.serve_stream(server).await });
    let subscribe = Arc::new(tokio::sync::Notify::new());
    let page_read = Arc::new(tokio::sync::Notify::new());
    let resume = Arc::new(tokio::sync::Notify::new());
    let client = RepoClient::new(
        Box::new(Interleave {
            subscribe: subscribe.clone(),
            inner: FramedStreamTransport::new(reader),
            headers: Mutex::new(None),
            page_read: page_read.clone(),
            session_doc: session_doc_id(&sid),
            resume: observer_first.then(|| resume.clone()),
            writer: Mutex::new((!observer_first).then(|| writer.clone())),
        }),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(StaticE2eeEngine::new([0x33; 32]));
    e2ee.set_encrypted(&ws);
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .unwrap();
    let mobile = client.namespace(&ws.0, encrypted_ns_config(&ws));
    let _doc = session_doc(&mobile, &sid);
    let mut rx = runtime.subscribe_events().await.unwrap();
    let opening = Box::pin(runtime.runtime_call(
        Some(&ws),
        "openSession",
        json!({"workspaceId":ws.0, "sessionId":sid.0}),
    ));
    let next = if observer_first {
        let observe = async {
            // The refresh has read the old page. Make the observer publish the edit
            // before allowing the refresh to commit.
            page_read.notified().await;
            let items = json!([{
                "type":"permission_request", "requestId":"during-open",
                "toolCallId":"tc-1", "title":"Run command",
                "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]
            }]);
            let edit = RoostBatchWrite::EditOnce {
                key_b64: key,
                expected_next_seq: 1,
                ops: vec![RoostBatchWriteOp::Set {
                    path: vec![
                        RoostPathSegment::Key("content".into()),
                        RoostPathSegment::Key("items".into()),
                    ],
                    value_json: items.to_string(),
                }],
            };
            writer.write_batch(vec![edit], opts()).await.unwrap();
            subscribe.notify_one();
            wait_for_matching_session(&mut rx, &sid.0, |snap| {
                snap["entries"][1]["items"][0]["permission"]["requestId"] == "during-open"
            })
            .await;
            resume.notify_one();
        };
        let (opened, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(opening, Box::pin(observe))
        })
        .await
        .expect("observer did not publish the permission");
        opened.unwrap();
        wait_for_session_event(&mut rx, &sid.0).await
    } else {
        opening.await.unwrap();
        let first = wait_for_session_event(&mut rx, &sid.0).await;
        subscribe.notify_one();
        assert_eq!(first["entries"].as_array().unwrap().len(), 1);
        assert_eq!(first["entries"][0]["id"], "u-1");
        wait_for_session_event(&mut rx, &sid.0).await
    };
    let item = &next["entries"][1]["items"][0];
    assert_eq!(item["permission"]["requestId"], "during-open");
    assert_eq!(item["permission"]["pending"], true);
    drop(runtime.stop().await);
    peer.close().await.unwrap();
    server.abort();
}

#[test]
fn real_repo_engine_over_128_turns_cross_page_anti_hijack_state_and_perm_hydration() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("anti-hijack-128");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-hijack-128".to_string());
        let sid = SessionId("sess-hijack-128".to_string());
        let seed_honest = [0x11u8; 32];
        let seed_attacker = [0x22u8; 32];
        let seed_local = [0x33u8; 32];

        let e2ee = Arc::new(StaticE2eeEngine::new(seed_local));
        e2ee.set_encrypted(&ws);

        let profile = test_profile();
        let runtime = Arc::new(LodyClientRuntime::new(
            client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: true,
            })
            .await
            .expect("start runtime");

        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        let roost = ns.roost(session_roost_id(&ws, &sid));
        ns.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "historyBackend",
                        wire_val(&json!("roost")),
                    ),
                    set_doc_meta_field(session_doc_id(&sid), "machineId", wire_val(&json!("m-1"))),
                ],
                None,
            )
            .await
            .expect("seed meta");
        let _doc = session_doc(&ns, &sid);

        // 1. Write honest original primary `u-001` at the very start (will sit >135 turns behind tail).
        let (orig_u1_tid, honest_owner_hex) = seal_roost_turn(
            &roost,
            seed_honest,
            "message",
            "u-001",
            "primary",
            json!({
                "id": "u-001",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "REAL_ORIGINAL_MESSAGE" }]
            }),
        )
        .await;

        // 2. Write an older assistant turn `a-perm-001` with a permission_request on page 2
        //    (explicitly without `outcome` so overlay can be verified non-vacuously).
        let perm_prompt_item = json!({
            "type": "permission_request",
            "requestId": "perm-cross-page-1",
            "toolCallId": "tc-1",
            "title": "Run shell command",
            "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
        });
        assert!(
            perm_prompt_item.get("outcome").is_none(),
            "a-perm-001 permission_request must initially have no outcome"
        );
        let _orig_perm_tid = seal_roost_turn(
            &roost,
            seed_honest,
            "message",
            "a-perm-001",
            "primary",
            json!({
                "id": "a-perm-001",
                "role": "assistant",
                "userTurnId": "u-001",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [perm_prompt_item]
            }),
        )
        .await;

        // 3. Write 135 newer filler turns pushing `u-001` and `a-perm-001` beyond page 1 (>128 raw headers!).
        for idx in 1..=135u32 {
            let biz = format!("m-{idx:03}");
            let _ = seal_roost_turn(
                &roost,
                seed_honest,
                "message",
                &biz,
                "primary",
                json!({
                    "id": biz,
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "timestamp": "2026-12-18T00:01:00Z",
                    "items": [{ "type": "text", "text": format!("filler turn {idx}") }]
                }),
            )
            .await;
        }

        // 4. At the TAIL (page 1), write:
        //    (a) A FORGED duplicate primary for `u-001` by attacker key -> MUST NOT hijack `u-001`
        //        or consume a visible slot on page 1!
        let _forged_u1_tid = seal_roost_turn(
            &roost,
            seed_attacker,
            "message",
            "u-001",
            "primary",
            json!({
                "id": "u-001",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:05:00Z",
                "items": [{ "type": "text", "text": "HIJACKED_TAIL_MESSAGE" }]
            }),
        )
        .await;

        //    (b) A cross-page `state:` patch at the tail updating `orig_u1_tid`'s status to `handled`.
        let _cross_page_state_tid = seal_roost_turn(
            &roost,
            seed_honest,
            "message",
            "u-001",
            &format!("state:{orig_u1_tid}:{honest_owner_hex}:1"),
            json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": orig_u1_tid,
                "patches": [{
                    "kind": "set",
                    "path": [{ "key": "status" }],
                    "contentJson": "\"handled\""
                }]
            }),
        )
        .await;

        //    (c) A cross-page `permission_response` at the tail written by `seed_local` resolving
        //    `perm-cross-page-1` on `a-perm-001`. Derive `local_owner_hex` via a tiny probe turn
        //    on a sibling session so `segmentId == response:<local_owner_hex>` matches `REQ-E2EE-14`.
        let probe_roost = ns.roost(session_roost_id(&ws, &SessionId("probe-local-owner".to_string())));
        let (_, local_owner_hex) = seal_roost_turn(
            &probe_roost,
            seed_local,
            "message",
            "probe-1",
            "primary",
            json!({ "id": "probe-1", "role": "user", "status": "handled", "items": [] }),
        )
        .await;
        let perm_digest = canonical_intent_digest(&json!({
            "v": 1,
            "requestId": "perm-cross-page-1",
            "outcome": { "outcome": "selected", "optionId": "allow" }
        }))
        .expect("canonical perm digest");
        let perm_intent_b64 = ExecutionIntentSubject {
            kind: IntentKind::PermissionResponse,
            genesis: [0x11u8; 32],
            workspace_id: ws.0.clone(),
            target_machine_id: "m-1".to_string(),
            scope: sid.0.clone(),
            message_id: "perm-cross-page-1".to_string(),
            content_digest: perm_digest,
            ledger_position: 1,
            ledger_head: [0x33u8; 32],
        }
        .sign_record_with_device_seed(&seed_local, [0x22u8; 32], &ProtocolProfile::LODY_V1)
        .expect("sign v2 permission ExecutionIntent")
        .encode_base64url()
        .expect("encode v2 permission ExecutionIntent");
        let _cross_page_perm_tid = seal_roost_turn(
            &roost,
            seed_local,
            "permission_response",
            "perm-cross-page-1",
            &format!("response:{local_owner_hex}"),
            json!({
                "assistantBusinessId": "a-perm-001",
                "requestId": "perm-cross-page-1",
                "outcome": {
                    "outcome": "selected",
                    "optionId": "allow",
                    "e2eeIntent": perm_intent_b64
                }
            }),
        )
        .await;

        // Subscribe to runtime events and call `openSession`!
        let mut rx = runtime.subscribe_events().await.expect("subscribe");
        drop(
            runtime
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect("openSession"),
        );
        let page1_payload = wait_for_session_event(&mut rx, &sid.0).await;
        let page1_json = serde_json::to_string(&page1_payload).expect("serialize page1");
        assert!(
            !page1_json.contains("HIJACKED_TAIL_MESSAGE"),
            "forged tail duplicate businessId on page 1 MUST be dropped by 7-table cross-page anti-hijack"
        );
        let page1_entries = page1_payload["entries"]
            .as_array()
            .expect("entries array");
        assert_eq!(
            page1_entries.len(),
            40,
            "dropping forged tail duplicate must NOT consume a visible slot on page 1"
        );
        assert_eq!(
            page1_payload["historyHasMore"],
            json!(true),
            "older turns must remain paginated"
        );

        // Walk back with `loadOlderSession` until `u-001` and `a-perm-001` are loaded!
        let mut latest_payload = page1_payload;
        for _ in 0..10 {
            if latest_payload["historyHasMore"] != json!(true) {
                break;
            }
            let prev_len = latest_payload["entries"].as_array().map_or(0, Vec::len);
            drop(
                runtime
                    .runtime_call(
                        Some(&ws),
                        "loadOlderSession",
                        json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                    )
                    .await
                    .expect("loadOlderSession"),
            );
            loop {
                let next = wait_for_session_event(&mut rx, &sid.0).await;
                let next_len = next["entries"].as_array().map_or(0, Vec::len);
                let done = next["historyHasMore"] != json!(true);
                latest_payload = next;
                if next_len > prev_len || done {
                    break;
                }
            }
        }
        let all_json = serde_json::to_string(&latest_payload).expect("serialize all");
        let entry_ids: Vec<&str> = latest_payload["entries"]
            .as_array()
            .map(|a| a.iter().filter_map(|e| e["id"].as_str()).collect())
            .unwrap_or_default();
        assert!(
            all_json.contains("REAL_ORIGINAL_MESSAGE"),
            "honest original primary on page 2 must surface cleanly; count={}, hasMore={:?}, orig_tid={orig_u1_tid}, forged_tid={}, first_ids={:?}, last_ids={:?}",
            entry_ids.len(),
            latest_payload["historyHasMore"],
            _forged_u1_tid.0,
            &entry_ids[..entry_ids.len().min(5)],
            &entry_ids[entry_ids.len().saturating_sub(5)..]
        );
        assert!(
            !all_json.contains("HIJACKED_TAIL_MESSAGE"),
            "forged duplicate must NEVER appear after loading all older pages"
        );
        // Verify cross-page `lody_mc_st_v1` and `lody_mc_perm_v1` hydrated tail patches onto page-2 entries!
        let all_entries = latest_payload["entries"].as_array().expect("all entries");
        let u1_entries: Vec<&Value> = all_entries
            .iter()
            .filter(|e| e["id"].as_str() == Some("u-001"))
            .collect();
        assert_eq!(u1_entries.len(), 1, "u-001 must appear exactly once");
        assert_eq!(
            u1_entries[0]["status"],
            json!("handled"),
            "cross-page lody_mc_st_v1 state patch must update u-001 status from pending to handled: {:?}",
            u1_entries[0]
        );

        let perm_entry = all_entries
            .iter()
            .find(|e| e["id"].as_str() == Some("a-perm-001"))
            .expect("a-perm-001 loaded");
        let perm_item = perm_entry["items"]
            .as_array()
            .expect("a-perm-001 items array")
            .iter()
            .find(|item| item["permission"]["requestId"].as_str() == Some("perm-cross-page-1"))
            .expect("permission item present on a-perm-001");
        assert_eq!(
            perm_item["permission"]["pending"],
            json!(false),
            "cross-page encrypted lody_mc_perm_v1 must resolve pending permission: {perm_item:?}"
        );
        assert_eq!(
            perm_item["permission"]["chosenOptionId"],
            json!("allow"),
            "cross-page encrypted lody_mc_perm_v1 must overlay chosenOptionId=allow: {perm_item:?}"
        );
        let perm_item_id = perm_item["itemId"].as_str().expect("perm itemId");
        let detail = runtime
            .runtime_call(
                Some(&ws),
                "itemDetail",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-perm-001",
                    "itemId": perm_item_id
                }),
            )
            .await
            .expect("itemDetail for a-perm-001");
        assert_eq!(
            detail["outcome"]["value"]["outcome"],
            json!("selected"),
            "itemDetail must expose overlaid outcome.outcome=selected: {detail:?}"
        );
        assert_eq!(
            detail["outcome"]["value"]["optionId"],
            json!("allow"),
            "itemDetail must expose overlaid outcome.optionId=allow: {detail:?}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_repo_engine_deep_non_user_tail_preserves_composer_mcp_and_withholds_truncated_billable_count()
 {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("deep-mcp-tail");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-deep-mcp".to_string());
        let sid = SessionId("sess-deep-mcp".to_string());
        let owner = [0x44u8; 32];

        let e2ee = Arc::new(StaticE2eeEngine::new(owner));
        e2ee.set_plaintext(&ws);
        let profile = test_profile();
        let runtime = Arc::new(LodyClientRuntime::new(
            client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: true,
            })
            .await
            .expect("start runtime");

        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(session_roost_id(&ws, &sid));
        ns.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "historyBackend",
                        wire_val(&json!("roost")),
                    ),
                    set_doc_meta_field(session_doc_id(&sid), "machineId", wire_val(&json!("m-1"))),
                ],
                None,
            )
            .await
            .expect("seed meta");
        let _doc = session_doc(&ns, &sid);

        // 1 user turn carrying `mcpServerIds: ["mcp-alpha", "mcp-beta"]`, followed by 45 assistant turns!
        let _ = seal_roost_turn(
            &roost,
            owner,
            "message",
            "u-deep-1",
            "primary",
            json!({
                "id": "u-deep-1",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:01Z",
                "inputConfig": { "mcpServerIds": ["mcp-alpha", "mcp-beta"] },
                "items": [{ "type": "text", "text": "first prompt" }]
            }),
        )
        .await;
        for idx in 1..=45u32 {
            let biz = format!("a-tail-{idx:02}");
            let _ = seal_roost_turn(
                &roost,
                owner,
                "message",
                &biz,
                "primary",
                json!({
                    "id": biz,
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "timestamp": "2026-12-18T00:01:00Z",
                    "items": [{ "type": "text", "text": format!("step {idx}") }]
                }),
            )
            .await;
        }

        let mut rx = runtime.subscribe_events().await.expect("subscribe");
        drop(
            runtime
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect("openSession"),
        );
        let payload = wait_for_session_event(&mut rx, &sid.0).await;
        assert_eq!(payload["historyHasMore"], json!(true));
        assert_eq!(
            payload["composer"]["mcpServerIds"],
            json!(["mcp-alpha", "mcp-beta"]),
            "REQ-CONS-08: >40 non-user tail must still preserve last_known_user_mcp_server_ids"
        );
        assert!(
            payload.get("billableTurnCount").is_none() || payload["billableTurnCount"].is_null(),
            "REQ-CONS-08: billableTurnCount must be None when hasMore == true and full total is unknown"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

struct StubMobileAuth;
impl MobileAuthBridge for StubMobileAuth {
    fn current_auth_token(
        &self,
        _server_id: String,
    ) -> Result<Option<String>, lody_mobile_uniffi::MobileClientError> {
        Ok(None)
    }
}

struct NoopMobileListener;
impl MobileEventListener for NoopMobileListener {
    fn on_client_event(&self, _event: lody_mobile_uniffi::MobileClientEvent) {}
}

#[test]
fn mobile_lody_client_set_workspace_read_only_for_isolates_workspaces_and_replays_at_start() {
    let dir = make_temp_dir("uniffi-role-policy");
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-role-isolation".to_string(),
        control_api_url: "http://127.0.0.1:1/api".to_string(),
        auth_issuer_url: "http://127.0.0.1:1".to_string(),
        streams_sync_url: None,
        user_id: Some("u-mobile-role".to_string()),
    })
    .expect("open production mobile client");

    // Set per-workspace read-only policies BEFORE start() -> must replay cleanly at start()!
    client
        .set_workspace_read_only_for("ws-ro-a".to_string(), true)
        .expect("set ws-ro-a read-only");
    client
        .set_workspace_read_only_for("ws-rw-b".to_string(), false)
        .expect("set ws-rw-b read-write");

    client
        .start(
            Box::new(StubMobileAuth),
            None,
            None,
            Box::new(NoopMobileListener),
        )
        .expect("start mobile client");

    client
        .verify_plaintext_workspace("ws-ro-a".to_string())
        .expect("pin ws-ro-a");
    client
        .verify_plaintext_workspace("ws-rw-b".to_string())
        .expect("pin ws-rw-b");

    // Write on ws-ro-a MUST be rejected with `workspace_read_only`.
    let err_a = client
        .runtime_call(
            "renameSession".to_string(),
            json!({ "workspaceId": "ws-ro-a", "sessionId": "s-1", "title": "x" }).to_string(),
        )
        .expect_err("ws-ro-a write must fail closed");
    assert!(
        err_a.to_string().contains("workspace_read_only"),
        "expected workspace_read_only, got {err_a:?}"
    );

    // Write on ws-rw-b MUST NOT be blocked by ws-ro-a's ReadOnlyRole (passes role gate and reaches
    // handler, returning session_not_found rather than workspace_read_only!).
    let err_b = client
        .runtime_call(
            "renameSession".to_string(),
            json!({ "workspaceId": "ws-rw-b", "sessionId": "s-missing", "title": "x" }).to_string(),
        )
        .expect_err("ws-rw-b missing session fails in handler, not role policy");
    assert!(
        !err_b.to_string().contains("workspace_read_only"),
        "ws-ro-a read-only policy must NEVER bleed into sibling ws-rw-b: {err_b:?}"
    );

    // Flipping ws-rw-b to read-only after start() takes effect immediately without mutating ws-ro-a.
    client
        .set_workspace_read_only_for("ws-rw-b".to_string(), true)
        .expect("set ws-rw-b read-only");
    let err_b_after = client
        .runtime_call(
            "renameSession".to_string(),
            json!({ "workspaceId": "ws-rw-b", "sessionId": "s-missing", "title": "x" }).to_string(),
        )
        .expect_err("ws-rw-b now read-only");
    assert!(
        err_b_after.to_string().contains("workspace_read_only"),
        "expected workspace_read_only after flip, got {err_b_after:?}"
    );

    client.stop().expect("stop mobile client");
    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn mobile_lody_client_legacy_set_workspace_read_only_tracks_switched_active_workspace() {
    let dir = make_temp_dir("uniffi-active-ws-switch");
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: Some("ws-init-a".to_string()),
        read_only_offline: false,
        instance_id: "inst-active-ws-switch".to_string(),
        control_api_url: "http://127.0.0.1:1/api".to_string(),
        auth_issuer_url: "http://127.0.0.1:1".to_string(),
        streams_sync_url: None,
        user_id: Some("u-mobile-switch".to_string()),
    })
    .expect("open production mobile client");

    client
        .start(
            Box::new(StubMobileAuth),
            None,
            None,
            Box::new(NoopMobileListener),
        )
        .expect("start mobile client");

    client
        .verify_plaintext_workspace("ws-init-a".to_string())
        .expect("pin ws-init-a");
    client
        .verify_plaintext_workspace("ws-switch-b".to_string())
        .expect("pin ws-switch-b");

    // Switch active workspace from `ws-init-a` -> `ws-switch-b` on the live runtime.
    let switch_to_b = serde_json::to_string(&json!({
        "schemaVersion": 1,
        "command": lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(WorkspaceId("ws-switch-b".to_string())),
            payload: json!({}),
        },
    }))
    .expect("encode set_active ws-switch-b");
    drop(
        client
            .execute_json(switch_to_b)
            .expect("switch active workspace to ws-switch-b"),
    );
    assert_eq!(
        client.status(),
        MobileClientStatus::Ready {
            active_workspace: Some("ws-switch-b".to_string()),
        },
        "status() must resolve active_workspace from live LodyClientRuntime, not stale initial state"
    );

    // Legacy `set_workspace_read_only(true)` MUST target `ws-switch-b`, NOT stale `ws-init-a`!
    client
        .set_workspace_read_only(true)
        .expect("mark switched active workspace read-only");
    assert!(
        client.workspace_read_only(),
        "workspace_read_only() must reflect active ws-switch-b == true"
    );

    let err_b = client
        .runtime_call(
            "renameSession".to_string(),
            json!({ "workspaceId": "ws-switch-b", "sessionId": "s-1", "title": "x" }).to_string(),
        )
        .expect_err("ws-switch-b write must fail closed with workspace_read_only");
    assert!(
        err_b.to_string().contains("workspace_read_only"),
        "expected workspace_read_only on ws-switch-b, got {err_b:?}"
    );

    // `ws-init-a` must remain writable (reaches handler, returning session_not_found instead of workspace_read_only).
    let err_a = client
        .runtime_call(
            "renameSession".to_string(),
            json!({ "workspaceId": "ws-init-a", "sessionId": "s-missing", "title": "x" })
                .to_string(),
        )
        .expect_err("ws-init-a missing session should not hit workspace_read_only");
    assert!(
        !err_a.to_string().contains("workspace_read_only"),
        "ws-init-a must NOT be marked read-only when active workspace is ws-switch-b: {err_a:?}"
    );

    // Switching back to `ws-init-a` makes `workspace_read_only()` reflect `ws-init-a` (`false`).
    let switch_to_a = serde_json::to_string(&json!({
        "schemaVersion": 1,
        "command": lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(WorkspaceId("ws-init-a".to_string())),
            payload: json!({}),
        },
    }))
    .expect("encode set_active ws-init-a");
    drop(
        client
            .execute_json(switch_to_a)
            .expect("switch active workspace back to ws-init-a"),
    );
    assert!(
        !client.workspace_read_only(),
        "workspace_read_only() must reflect ws-init-a == false after switching back"
    );

    client.stop().expect("stop mobile client");
    drop(std::fs::remove_dir_all(&dir));
}

async fn write_unsealed_roost_turn(
    roost: &loro_repo_client::RoostHandle,
    owner: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
) -> String {
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!([kind, business_id, segment_id])).expect("key json"));
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": kind,
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": payload,
    });
    let res = roost
        .write_batch(
            vec![RoostBatchWrite::CreateOnce {
                key_b64,
                parents: Vec::new(),
                content_json: serde_json::to_string(&envelope).expect("envelope json"),
            }],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("create unsealed roost turn");
    res.updates[0].turn_id_hex.to_ascii_lowercase()
}

fn flock_key_str(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

#[test]
fn encrypted_roost_unsealed_foreign_turns_visible_in_edit_quota_and_latest_user() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("inv3-unsealed-foreign");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-inv3-enc".to_string());
        let seed_mobile = [0x61u8; 32];
        let seed_daemon = [0x62u8; 32]; // Foreign writer != mobile `local_owner_hex`!

        let e2ee = Arc::new(StaticE2eeEngine::new(seed_mobile));
        e2ee.set_encrypted(&ws);

        let profile = test_profile();
        let runtime = Arc::new(LodyClientRuntime::new(
            client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");

        let ns = client.namespace(&ws.0, encrypted_ns_config(&ws));
        let seed_session_meta = |sid: &SessionId| {
            let sdoc = session_doc_id(sid);
            vec![
                FlockOp::Put {
                    key: flock_key_str(&["e", &sdoc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&sdoc, "id", wire_val(&json!(sid.0))),
                set_doc_meta_field(&sdoc, "machineId", wire_val(&json!("m-daemon"))),
                set_doc_meta_field(&sdoc, "agentConfigId", wire_val(&json!("cfg-codex"))),
                set_doc_meta_field(&sdoc, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&sdoc, "agentType", wire_val(&json!("codex"))),
                set_doc_meta_field(&sdoc, "historyBackend", wire_val(&json!("roost"))),
            ]
        };

        let mut meta_ops = vec![
            FlockOp::Put {
                key: flock_key_str(&["e", "machine-m-daemon"]),
                value: wire_val(&json!(true)),
            },
            set_doc_meta_field("machine-m-daemon", "id", wire_val(&json!("m-daemon"))),
            set_doc_meta_field(
                "machine-m-daemon",
                "ownerUserId",
                wire_val(&json!("u-stage1")),
            ),
            set_doc_meta_field(
                "machine-m-daemon",
                "protocolCapabilities",
                wire_val(&json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
            ),
        ];

        let sid_goal = SessionId("sess-inv3-goal".to_string());
        let sid_preceding = SessionId("sess-inv3-preceding".to_string());
        let sid_user = SessionId("sess-inv3-user".to_string());
        meta_ops.extend(seed_session_meta(&sid_goal));
        meta_ops.extend(seed_session_meta(&sid_preceding));
        meta_ops.extend(seed_session_meta(&sid_user));
        ns.meta().batch(meta_ops, None).await.expect("seed meta");
        ns.flock(format!("{}:mf:m-daemon", ws.0))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key_str(&["acpCapability", "cfg-codex"]),
                    value: wire_val(&json!({
                        "provenance": "runtime",
                        "sessionFork": true,
                    })),
                }],
                None,
            )
            .await
            .expect("seed machine flock capability");

        // (a) Unsealed foreign daemon turn with `{ type: "goal", status: "active" }` after `user_2`
        //     MUST block `editSession(read, expectedUserTurnId: "user_2")`!
        let roost_goal = ns.roost(session_roost_id(&ws, &sid_goal));
        let _ = seal_roost_turn(
            &roost_goal,
            seed_daemon,
            "message",
            "asst_1",
            "primary",
            json!({
                "id": "asst_1",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-1",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "done 1" }]
            }),
        )
        .await;
        let _ = seal_roost_turn(
            &roost_goal,
            seed_mobile,
            "message",
            "user_2",
            "primary",
            json!({
                "id": "user_2",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{ "type": "text", "text": "prompt 2" }]
            }),
        )
        .await;
        // Sanity: BEFORE the unsealed foreign goal turn arrives, `user_2` IS editable (`Ready`).
        let before_goal: EditSessionResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "editSession",
                    json!({
                        "workspaceId": ws.0,
                        "sessionId": sid_goal.0,
                        "action": "read",
                        "userId": "u-stage1",
                        "expectedUserTurnId": "user_2"
                    }),
                )
                .await
                .expect("editSession before active goal"),
        )
        .expect("decode before_goal");
        assert!(
            matches!(before_goal, EditSessionResult::Ready { ref id, .. } if id == "user_2"),
            "user_2 should be Ready before unsealed foreign goal turn, got {before_goal:?}"
        );

        // Daemon (`seed_daemon != seed_mobile`) streams an UNSEALED assistant turn carrying an active goal.
        let _ = write_unsealed_roost_turn(
            &roost_goal,
            seed_daemon,
            "message",
            "asst_2_live_goal",
            "primary",
            json!({
                "id": "asst_2_live_goal",
                "role": "assistant",
                "status": "handled",
                "finished": false,
                "timestamp": "2026-12-18T00:00:03Z",
                "items": [{ "type": "goal", "status": "active", "title": "Streaming goal" }]
            }),
        )
        .await;
        let after_goal_err = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_goal.0,
                    "action": "read",
                    "userId": "u-stage1",
                    "expectedUserTurnId": "user_2"
                }),
            )
            .await
            .expect_err("unsealed foreign daemon active goal MUST block editSession");
        assert_eq!(after_goal_err.kind, lody_ports::PortErrorKind::NotFound);
        assert_eq!(after_goal_err.message, "turn_not_editable");

        // (b) Unsealed foreign assistant turn (`finished: false`, no `acpTurnId`) preceding `user_2`
        //     MUST NOT be skipped by `read_roost_tail_for_edit` (so `editSession` does NOT jump
        //     past it to an older finished `asst_0` and falsely allow editing `user_2`)!
        let roost_prec = ns.roost(session_roost_id(&ws, &sid_preceding));
        let _ = seal_roost_turn(
            &roost_prec,
            seed_daemon,
            "message",
            "asst_0_finished",
            "primary",
            json!({
                "id": "asst_0_finished",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-0",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "older finished" }]
            }),
        )
        .await;
        let _ = write_unsealed_roost_turn(
            &roost_prec,
            seed_daemon,
            "message",
            "asst_1_unsealed_streaming",
            "primary",
            json!({
                "id": "asst_1_unsealed_streaming",
                "role": "assistant",
                "status": "handled",
                "finished": false,
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{ "type": "text", "text": "still streaming" }]
            }),
        )
        .await;
        let _ = seal_roost_turn(
            &roost_prec,
            seed_mobile,
            "message",
            "user_2",
            "primary",
            json!({
                "id": "user_2",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:03Z",
                "items": [{ "type": "text", "text": "follow-up prompt" }]
            }),
        )
        .await;
        let prec_err = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_preceding.0,
                    "action": "read",
                    "userId": "u-stage1",
                    "expectedUserTurnId": "user_2"
                }),
            )
            .await
            .expect_err(
                "unsealed foreign unfinished assistant preceding user_2 must NOT be skipped",
            );
        assert_eq!(prec_err.kind, lody_ports::PortErrorKind::NotFound);
        assert_eq!(prec_err.message, "turn_not_editable");

        // (c) Unsealed foreign user turn IS seen by `find_latest_roost_user_turn` (composer.mcpServerIds fallback
        //     when >40 non-user tail turns push user turns out of the 40-turn UI window)!
        let roost_user = ns.roost(session_roost_id(&ws, &sid_user));
        for i in 1..=29u32 {
            let _ = seal_roost_turn(
                &roost_user,
                seed_mobile,
                "message",
                &format!("u-sealed-{i:02}"),
                "primary",
                json!({
                    "id": format!("u-sealed-{i:02}"),
                    "role": "user",
                    "status": "handled",
                    "timestamp": format!("2026-12-18T00:00:{i:02}Z"),
                    "items": [{ "type": "text", "text": format!("turn {i}") }],
                    "inputConfig": { "mcpServerIds": ["mcp-older"] }
                }),
            )
            .await;
        }
        // 30th user turn is written UNSEALED by foreign peer `seed_daemon != seed_mobile`,
        // carrying a distinct `mcpServerIds: ["mcp-foreign-unsealed"]`.
        let _ = write_unsealed_roost_turn(
            &roost_user,
            seed_daemon,
            "message",
            "u-foreign-unsealed-30",
            "primary",
            json!({
                "id": "u-foreign-unsealed-30",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:01:00Z",
                "items": [{ "type": "text", "text": "foreign unsealed turn 30" }],
                "inputConfig": { "mcpServerIds": ["mcp-foreign-unsealed"] }
            }),
        )
        .await;
        // Push 45 non-user turns after it so `openSession` MUST call `find_latest_roost_user_turn`!
        for j in 1..=45u32 {
            let _ = seal_roost_turn(
                &roost_user,
                seed_daemon,
                "message",
                &format!("a-tail-{j:02}"),
                "primary",
                json!({
                    "id": format!("a-tail-{j:02}"),
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "timestamp": format!("2026-12-18T00:02:{j:02}Z"),
                    "items": [{ "type": "text", "text": format!("tail {j}") }]
                }),
            )
            .await;
        }

        // Verify free-tier `checkTurnQuota` has no per-session 30-turn cap.
        let quota_val = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_user.0,
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("checkTurnQuota free tier");
        let quota: CheckTurnQuotaResult = serde_json::from_value(quota_val).expect("decode quota");
        assert_eq!(
            quota,
            CheckTurnQuotaResult::Allowed,
            "free-tier sessions have no 30-turn cap"
        );

        // Verify `find_latest_roost_user_turn` (via `openSession` >40 non-user tail fallback)
        // sees `u-foreign-unsealed-30` and projects `["mcp-foreign-unsealed"]` (NOT `["mcp-older"]`)!
        let mut rx = runtime.subscribe_events().await.expect("subscribe events");
        let _ = runtime
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_user.0 }),
            )
            .await
            .expect("openSession");
        let snap = wait_for_session_event(&mut rx, &sid_user.0).await;
        assert_eq!(
            snap["composer"]["mcpServerIds"],
            json!(["mcp-foreign-unsealed"]),
            "find_latest_roost_user_turn must see unsealed foreign user turn, got snap={snap}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

async fn read_mc_index_meta_json(roost: &loro_repo_client::RoostHandle) -> Option<Value> {
    let wire = roost
        .read(
            RoostQuery::IndexRead {
                keys: vec![RoostIndexKey {
                    table: "lody_mc_meta_v1".to_string(),
                    key_b64: STANDARD.encode(b"state"),
                }],
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read lody_mc_meta_v1");
    let val = serde_json::to_value(WireValue(wire)).expect("decode meta response");
    let root = val.get("data").unwrap_or(&val);
    let b64 = root["values_b64"][0].as_str()?;
    let bytes = STANDARD.decode(b64).expect("decode meta bytes");
    Some(serde_json::from_slice(&bytes).expect("parse McIndexMeta json"))
}

async fn seed_n_sealed_other_turns(
    roost: &loro_repo_client::RoostHandle,
    owner: [u8; 32],
    prefix: &str,
    count: usize,
) -> Vec<(String, String)> {
    let mut writes = Vec::with_capacity(count * 2);
    for i in 0..count {
        let key_b64 = STANDARD
            .encode(serde_json::to_vec(&json!(["other", prefix, i])).expect("other key json"));
        let content_json = serde_json::to_string(&json!({ "note": format!("{prefix}-{i}") }))
            .expect("other content json");
        writes.push(RoostBatchWrite::CreateOnce {
            key_b64: key_b64.clone(),
            parents: Vec::new(),
            content_json,
        });
        writes.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    let batch = roost
        .write_batch(
            writes,
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("batch-seed sealed turns");
    let mut ids: Vec<String> = batch
        .updates
        .iter()
        .map(|u| u.turn_id_hex.to_ascii_lowercase())
        .collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), count);

    let mut targets = Vec::with_capacity(count);
    for chunk in ids.chunks(128) {
        let wire = roost
            .read(
                RoostQuery::Turns {
                    turn_ids: chunk.to_vec(),
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read sealed turns for hashes");
        let val = serde_json::to_value(WireValue(wire)).expect("decode turns");
        let root = val.get("data").unwrap_or(&val);
        for item in root["turns"].as_array().expect("turns array") {
            let turn = &item["turn"];
            let id = turn["turn_id"]
                .as_str()
                .expect("turn_id")
                .to_ascii_lowercase();
            let hash = turn["hash"]
                .as_str()
                .or_else(|| turn["sealed_hash"].as_str())
                .expect("turn hash")
                .to_ascii_lowercase();
            targets.push((id, hash));
        }
    }
    targets.sort_by(|a, b| a.0.cmp(&b.0));
    targets
}

async fn seal_supersession_for_targets(
    roost: &loro_repo_client::RoostHandle,
    owner: [u8; 32],
    business_id: &str,
    targets: &[(String, String)],
) {
    let parents: Vec<RoostParentRef> = targets
        .iter()
        .map(|(id, hash)| RoostParentRef {
            id: id.clone(),
            hash_hex: hash.clone(),
        })
        .collect();
    let supersedes: Vec<&str> = targets.iter().map(|(id, _)| id.as_str()).collect();
    let key_b64 = STANDARD.encode(
        serde_json::to_vec(&json!(["supersession", business_id, "supersession"]))
            .expect("key json"),
    );
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": business_id,
            "segmentId": "supersession",
        },
        "content": {
            "version": "1",
            "supersedes": supersedes,
        },
        "attachments": [],
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents,
                    content_json: serde_json::to_string(&envelope).expect("envelope json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal mega-supersession turn");
}

#[test]
fn real_repo_engine_exact_500_key_chunked_cas_commits_mc_meta_for_tail_and_multipage() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("exact-500-cas-meta");
        let engine = RepoEngine::open_dir(&dir).expect("open real RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let ws = WorkspaceId("ws-cas-500".to_string());
        let sid_tail = SessionId("sess-cas-500-tail".to_string());
        let sid_multi = SessionId("sess-cas-500-multi".to_string());
        let owner = [0x61u8; 32];

        let e2ee = Arc::new(StaticE2eeEngine::new(owner));
        e2ee.set_plaintext(&ws);
        let profile = test_profile();
        let runtime = Arc::new(LodyClientRuntime::new(
            client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: true,
            })
            .await
            .expect("start runtime");

        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        for sid in [&sid_tail, &sid_multi] {
            ns.meta()
                .batch(
                    vec![
                        set_doc_meta_field(
                            session_doc_id(sid),
                            "historyBackend",
                            wire_val(&json!("roost")),
                        ),
                        set_doc_meta_field(session_doc_id(sid), "machineId", wire_val(&json!("m-1"))),
                    ],
                    None,
                )
                .await
                .expect("seed meta");
            let _doc = session_doc(&ns, sid);
        }

        // Case 1 (`!has_more`): seed 499 sealed turns, catch up index, then append a single
        // 499-target supersession -> 1 turn + 499 superseded flips = EXACTLY 500 data keys!
        let roost_tail = ns.roost(session_roost_id(&ws, &sid_tail));
        let tail_targets = seed_n_sealed_other_turns(&roost_tail, owner, "tail", 499).await;
        let _ = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_tail.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("baseline index catch-up before 499-target supersession");
        let meta_tail_before = read_mc_index_meta_json(&roost_tail)
            .await
            .expect("baseline lody_mc_meta_v1");
        let cursor_tail_before = meta_tail_before["event_cursor"]
            .as_u64()
            .expect("baseline event_cursor");
        let gen_tail_before = meta_tail_before["generation"]
            .as_u64()
            .expect("baseline generation");

        seal_supersession_for_targets(&roost_tail, owner, "sup-tail-499", &tail_targets).await;

        let _ = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_tail.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("conversationMarkdown on 499-target tail supersession");

        let meta_tail_after = read_mc_index_meta_json(&roost_tail)
            .await
            .expect("lody_mc_meta_v1 MUST be persisted in SQLite for exact-500 !has_more CAS");
        let cursor_tail_after = meta_tail_after["event_cursor"]
            .as_u64()
            .expect("after event_cursor");
        let gen_tail_after = meta_tail_after["generation"]
            .as_u64()
            .expect("after generation");
        assert!(
            cursor_tail_after > cursor_tail_before,
            "event_cursor must advance past exact-500 tail supersession: before={cursor_tail_before}, after={cursor_tail_after}"
        );
        assert_eq!(
            gen_tail_after, gen_tail_before,
            "generation must stay stable across exact-500 CAS commit (no rebuild churn)"
        );

        // Case 2 (`has_more == true`): seed 499 + 999 sealed turns, catch up baseline index, then
        // append a 499-target supersession (500 keys), a 999-target supersession (1000 keys), and
        // 30 user turns before catching up so `has_more == true` runs consecutive exact-500 and
        // exact-1000 chunked CAS batches without CAS retry exhaustion!
        let roost_multi = ns.roost(session_roost_id(&ws, &sid_multi));
        let multi_targets_499 = seed_n_sealed_other_turns(&roost_multi, owner, "multi-a", 499).await;
        let multi_targets_999 = seed_n_sealed_other_turns(&roost_multi, owner, "multi-b", 999).await;
        let _ = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_multi.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("baseline index catch-up before multipage mega-supersessions");
        let meta_multi_before = read_mc_index_meta_json(&roost_multi)
            .await
            .expect("baseline multi lody_mc_meta_v1");
        let cursor_multi_before = meta_multi_before["event_cursor"]
            .as_u64()
            .expect("baseline multi cursor");
        let gen_multi_before = meta_multi_before["generation"]
            .as_u64()
            .expect("baseline multi gen");

        seal_supersession_for_targets(&roost_multi, owner, "sup-multi-499", &multi_targets_499)
            .await;
        seal_supersession_for_targets(&roost_multi, owner, "sup-multi-999", &multi_targets_999)
            .await;
        for i in 1..=30u32 {
            let _ = seal_roost_turn(
                &roost_multi,
                owner,
                "message",
                &format!("u-after-mega-{i:02}"),
                "primary",
                json!({
                    "id": format!("u-after-mega-{i:02}"),
                    "role": "user",
                    "status": "handled",
                    "timestamp": format!("2026-12-18T00:00:{i:02}Z"),
                    "items": [{ "type": "text", "text": format!("after mega {i}") }]
                }),
            )
            .await;
        }

        let md_multi = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_multi.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("conversationMarkdown across has_more exact-500 & exact-1000 CAS batches");
        assert!(
            md_multi["markdown"]
                .as_str()
                .is_some_and(|s| s.contains("after mega 30")),
            "all 30 post-supersession user turns must be indexed after has_more 500/1000 CAS batches"
        );
        let meta_multi_after = read_mc_index_meta_json(&roost_multi)
            .await
            .expect("lody_mc_meta_v1 MUST persist after has_more exact-500 & exact-1000 batches");
        let cursor_multi_after = meta_multi_after["event_cursor"]
            .as_u64()
            .expect("after multi cursor");
        assert!(
            cursor_multi_after >= cursor_multi_before + 32,
            "event_cursor must advance past 2 supersessions + 30 user turns: before={cursor_multi_before}, after={cursor_multi_after}"
        );
        assert_eq!(
            meta_multi_after["generation"].as_u64(),
            Some(gen_multi_before)
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_repo_engine_partial_ancestor_chain_projects_restarts_syncs_and_stays_strict_when_encrypted()
{
    use loro_repo_client::loro_repo_types::{ClientRequest, EncryptionPolicy, RoomKey, RoomKind};

    shared_test_runtime().block_on(async {
        let ws_plain = WorkspaceId("ws-partial-plain".to_string());
        let ws_enc = WorkspaceId("ws-partial-enc".to_string());
        let sid = SessionId("sess-partial-chain".to_string());
        let owner = [0x71u8; 32];

        let build_fixture = |ws: &WorkspaceId| {
            let ws = ws.clone();
            let sid = sid.clone();
            async move {
                let canon_dir = make_temp_dir("partial-fixture-canon");
                let canon_eng = RepoEngine::open_dir(&canon_dir).expect("open canon engine");
                let canon_client = canon_eng.connect_in_process(ClientOptions::default());
                let canon_ns = canon_client.namespace(&ws.0, NamespaceConfig::default());
                let canon_roost = canon_ns.roost(session_roost_id(&ws, &sid));
                let (t0_id, _) = seal_roost_turn(
                    &canon_roost,
                    owner,
                    "message",
                    "u-legacy-bad-seal",
                    "primary",
                    json!({
                        "id": "u-legacy-bad-seal",
                        "role": "user",
                        "status": "handled",
                        "timestamp": "2026-12-01T00:00:00Z",
                        "items": [{ "type": "text", "text": "PARTIAL_FIXTURE_PARENT_0" }]
                    }),
                )
                .await;
                let t0_read = serde_json::to_value(WireValue(
                    canon_roost
                        .read(
                            RoostQuery::Turns {
                                turn_ids: vec![t0_id.clone()],
                            },
                            ReadMode::LocalOnly,
                        )
                        .await
                        .expect("read t0"),
                ))
                .expect("decode t0");
                let t0_root = t0_read.get("data").unwrap_or(&t0_read);
                let t0_hash = t0_root["turns"][0]["turn"]["sealed_hash"]
                    .as_str()
                    .expect("t0 sealed_hash")
                    .to_string();
                let t0_seq0_wire = serde_json::to_value(WireValue(
                    canon_roost
                        .read(
                            RoostQuery::ExportUpdates {
                                turn_id: t0_id.clone(),
                                from: "0".to_string(),
                                limit: 1,
                            },
                            ReadMode::LocalOnly,
                        )
                        .await
                        .expect("export t0 create only"),
                ))
                .expect("decode t0 export");
                let t0_create_b64 = t0_seq0_wire.get("data").unwrap_or(&t0_seq0_wire)["batch_b64"]
                    .as_str()
                    .expect("t0 create batch_b64")
                    .to_string();
                async fn write_with_parent(
                    roost: &loro_repo_client::RoostHandle,
                    owner: [u8; 32],
                    bid: &str,
                    role: &'static str,
                    text: &'static str,
                    ts: &'static str,
                    parent: (String, String),
                ) -> (String, String, String) {
                    let key_b64 = STANDARD.encode(
                        serde_json::to_vec(&json!(["message", bid, "primary"])).expect("key"),
                    );
                    let content = if role == "user" {
                        json!({
                            "id": bid,
                            "role": "user",
                            "status": "handled",
                            "timestamp": ts,
                            "items": [{ "type": "text", "text": text }]
                        })
                    } else {
                        json!({
                            "id": bid,
                            "role": "assistant",
                            "userTurnId": "u-legacy-bad-seal",
                            "finished": true,
                            "timestamp": ts,
                            "items": [{ "type": "text", "text": text }]
                        })
                    };
                    let envelope = json!({
                        "lodyHistory": {
                            "version": "1",
                            "kind": "message",
                            "businessId": bid,
                            "segmentId": "primary",
                        },
                        "content": content,
                    });
                    let res = roost
                        .write_batch(
                            vec![
                                RoostBatchWrite::CreateOnce {
                                    key_b64: key_b64.clone(),
                                    parents: vec![RoostParentRef {
                                        id: parent.0,
                                        hash_hex: parent.1,
                                    }],
                                    content_json: serde_json::to_string(&envelope)
                                        .expect("envelope"),
                                },
                                RoostBatchWrite::SealOnce {
                                    key_b64,
                                    expected_next_seq: 1,
                                },
                            ],
                            RoostWriteBatchOpts {
                                owner_b64: STANDARD.encode(owner),
                                ..RoostWriteBatchOpts::default()
                            },
                        )
                        .await
                        .expect("write chained turn");
                    let tid = res.updates[0].turn_id_hex.clone();
                    let read = serde_json::to_value(WireValue(
                        roost
                            .read(
                                RoostQuery::Turns {
                                    turn_ids: vec![tid.clone()],
                                },
                                ReadMode::LocalOnly,
                            )
                            .await
                            .expect("read chained turn"),
                    ))
                    .expect("decode chained");
                    let hash = read.get("data").unwrap_or(&read)["turns"][0]["turn"]["sealed_hash"]
                        .as_str()
                        .expect("sealed_hash")
                        .to_string();
                    let exp = serde_json::to_value(WireValue(
                        roost
                            .read(
                                RoostQuery::ExportUpdates {
                                    turn_id: tid.clone(),
                                    from: "0".to_string(),
                                    limit: 2,
                                },
                                ReadMode::LocalOnly,
                            )
                            .await
                            .expect("export chained turn"),
                    ))
                    .expect("decode export");
                    let batch_b64 = exp.get("data").unwrap_or(&exp)["batch_b64"]
                        .as_str()
                        .expect("batch_b64")
                        .to_string();
                    (tid, hash, batch_b64)
                }

                let (t1_id, t1_hash, t1_b64) = write_with_parent(
                    &canon_roost,
                    owner,
                    "a-partial-child",
                    "assistant",
                    "PARTIAL_FIXTURE_CHILD_1",
                    "2026-12-06T00:00:01Z",
                    (t0_id.clone(), t0_hash),
                )
                .await;
                let (t2_id, t2_hash, t2_b64) = write_with_parent(
                    &canon_roost,
                    owner,
                    "u-partial-grandchild",
                    "user",
                    "PARTIAL_FIXTURE_GRANDCHILD_2",
                    "2026-12-06T00:00:02Z",
                    (t1_id.clone(), t1_hash),
                )
                .await;
                let (t3_id, _, t3_b64) = write_with_parent(
                    &canon_roost,
                    owner,
                    "a-partial-incremental",
                    "assistant",
                    "PARTIAL_FIXTURE_INCREMENTAL_3",
                    "2026-12-06T00:00:03Z",
                    (t2_id.clone(), t2_hash),
                )
                .await;

                drop(canon_client);
                drop(canon_eng);
                drop(std::fs::remove_dir_all(&canon_dir));
                (
                    t0_id,
                    t1_id,
                    t2_id,
                    t3_id,
                    t0_create_b64,
                    t1_b64,
                    t2_b64,
                    t3_b64,
                )
            }
        };

        // 1. Plaintext workspace: full projection + 7-table index + cold restart + incremental sync
        let (t0_id, t1_id, t2_id, t3_id, t0_b64, t1_b64, t2_b64, t3_b64) =
            build_fixture(&ws_plain).await;
        let plain_dir = make_temp_dir("partial-chain-plain-runtime");
        let room_plain = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_plain, &sid));
        {
            let engine = RepoEngine::open_dir(&plain_dir).expect("open plain engine");
            let client = engine.connect_in_process(ClientOptions::default());
            let e2ee = Arc::new(StaticE2eeEngine::new(owner));
            e2ee.set_plaintext(&ws_plain);
            let profile = test_profile();
            let runtime = Arc::new(LodyClientRuntime::new(
                client.clone(),
                Arc::new(TestBackend {
                    profile: profile.clone(),
                }),
                Arc::new(TestHostBridge),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            ));
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: plain_dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("start plain runtime");

            let ns = client.namespace(&ws_plain.0, NamespaceConfig::default());
            ns.meta()
                .batch(
                    vec![
                        set_doc_meta_field(
                            session_doc_id(&sid),
                            "historyBackend",
                            wire_val(&json!("roost")),
                        ),
                        set_doc_meta_field(
                            session_doc_id(&sid),
                            "machineId",
                            wire_val(&json!("m-1")),
                        ),
                    ],
                    None,
                )
                .await
                .expect("seed plain meta");
            let _doc = session_doc(&ns, &sid);
            let roost = ns.roost(room_plain.id.clone());
            let _ = engine
                .execute(ClientRequest::CreateRoom {
                    namespace: ws_plain.0.clone(),
                    room: room_plain.clone(),
                    encryption: EncryptionPolicy::Plaintext,
                    root_containers: BTreeMap::new(),
                    doc_schema: None,
                })
                .expect("create plain roost room");
            let _ = engine
                .execute(ClientRequest::ImportRoomState {
                    namespace: ws_plain.0.clone(),
                    room: room_plain.clone(),
                    snapshot_b64: None,
                    updates_b64: vec![t0_b64, t1_b64, t2_b64],
                    enqueue_outbox: false,
                    writer: None,
                })
                .expect("import partial chain");

            // Underlying store must keep honest verification flags (`hash_verified = false`).
            let raw = serde_json::to_value(WireValue(
                roost
                    .read(
                        RoostQuery::Turns {
                            turn_ids: vec![t0_id.clone(), t1_id.clone(), t2_id.clone()],
                        },
                        ReadMode::LocalOnly,
                    )
                    .await
                    .expect("read raw turns"),
            ))
            .expect("decode raw turns");
            let rows = raw.get("data").unwrap_or(&raw)["turns"]
                .as_array()
                .expect("turns array");
            let find_turn = |tid: &str| {
                rows.iter()
                    .find(|r| r["turn"]["turn_id"].as_str() == Some(tid))
                    .expect("turn row")["turn"]
                    .clone()
            };
            assert_eq!(find_turn(&t0_id)["sealed"], json!(false));
            assert_eq!(find_turn(&t0_id)["hash_verified"], json!(false));
            assert_eq!(find_turn(&t1_id)["sealed"], json!(true));
            assert_eq!(find_turn(&t1_id)["body_verified"], json!(true));
            assert_eq!(find_turn(&t1_id)["hash_verified"], json!(false));
            assert_eq!(find_turn(&t2_id)["sealed"], json!(true));
            assert_eq!(find_turn(&t2_id)["body_verified"], json!(true));
            assert_eq!(find_turn(&t2_id)["hash_verified"], json!(false));

            let md = runtime
                .runtime_call(
                    Some(&ws_plain),
                    "conversationMarkdown",
                    json!({
                        "workspaceId": ws_plain.0,
                        "sessionId": sid.0,
                        "incompleteNotice": ""
                    }),
                )
                .await
                .expect("conversationMarkdown plaintext");
            let text = md["markdown"].as_str().expect("markdown string");
            let p0 = text
                .find("PARTIAL_FIXTURE_PARENT_0")
                .expect("parent visible");
            let p1 = text.find("PARTIAL_FIXTURE_CHILD_1").expect("child visible");
            let p2 = text
                .find("PARTIAL_FIXTURE_GRANDCHILD_2")
                .expect("grandchild visible");
            assert!(p0 < p1 && p1 < p2, "turns must stay in exact order");
            assert!(
                read_mc_index_meta_json(&roost).await.is_some(),
                "7-table index meta must be persisted"
            );

            drop(runtime.stop().await);
            drop(client);
            drop(engine);
        }

        // Cold restart + incremental arrival on the same persisted directory
        {
            let engine = RepoEngine::open_dir(&plain_dir).expect("reopen plain engine");
            let client = engine.connect_in_process(ClientOptions::default());
            let e2ee = Arc::new(StaticE2eeEngine::new(owner));
            e2ee.set_plaintext(&ws_plain);
            let profile = test_profile();
            let runtime = Arc::new(LodyClientRuntime::new(
                client.clone(),
                Arc::new(TestBackend {
                    profile: profile.clone(),
                }),
                Arc::new(TestHostBridge),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_001_000)),
            ));
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: plain_dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("restart plain runtime");

            let md_restart = runtime
                .runtime_call(
                    Some(&ws_plain),
                    "conversationMarkdown",
                    json!({
                        "workspaceId": ws_plain.0,
                        "sessionId": sid.0,
                        "incompleteNotice": ""
                    }),
                )
                .await
                .expect("conversationMarkdown after restart");
            let text_restart = md_restart["markdown"].as_str().expect("markdown restart");
            let p0 = text_restart
                .find("PARTIAL_FIXTURE_PARENT_0")
                .expect("parent after restart");
            let p1 = text_restart
                .find("PARTIAL_FIXTURE_CHILD_1")
                .expect("child after restart");
            let p2 = text_restart
                .find("PARTIAL_FIXTURE_GRANDCHILD_2")
                .expect("grandchild after restart");
            assert!(p0 < p1 && p1 < p2);

            // Incremental arrival of `t3` chaining onto `t2`
            let _ = engine
                .execute(ClientRequest::ImportRoomState {
                    namespace: ws_plain.0.clone(),
                    room: room_plain.clone(),
                    snapshot_b64: None,
                    updates_b64: vec![t3_b64],
                    enqueue_outbox: false,
                    writer: None,
                })
                .expect("import incremental t3");
            let ns = client.namespace(&ws_plain.0, NamespaceConfig::default());
            let roost = ns.roost(room_plain.id.clone());
            let t3_raw = serde_json::to_value(WireValue(
                roost
                    .read(
                        RoostQuery::Turns {
                            turn_ids: vec![t3_id.clone()],
                        },
                        ReadMode::LocalOnly,
                    )
                    .await
                    .expect("read t3"),
            ))
            .expect("decode t3");
            let t3_turn = &t3_raw.get("data").unwrap_or(&t3_raw)["turns"][0]["turn"];
            assert_eq!(t3_turn["sealed"], json!(true));
            assert_eq!(t3_turn["body_verified"], json!(true));
            assert_eq!(t3_turn["hash_verified"], json!(false));

            let md_inc = runtime
                .runtime_call(
                    Some(&ws_plain),
                    "conversationMarkdown",
                    json!({
                        "workspaceId": ws_plain.0,
                        "sessionId": sid.0,
                        "incompleteNotice": ""
                    }),
                )
                .await
                .expect("conversationMarkdown after incremental t3");
            let text_inc = md_inc["markdown"].as_str().expect("markdown inc");
            let p2_inc = text_inc
                .find("PARTIAL_FIXTURE_GRANDCHILD_2")
                .expect("t2 after inc");
            let p3_inc = text_inc
                .find("PARTIAL_FIXTURE_INCREMENTAL_3")
                .expect("t3 after inc");
            assert!(p2_inc < p3_inc);

            drop(runtime.stop().await);
            drop(client);
            drop(engine);
        }
        drop(std::fs::remove_dir_all(&plain_dir));

        // 2. Encrypted workspace: partial-ancestor sealed child/grandchild (`hash_verified=false`)
        //    MUST stay strictly rejected.
        let (_, _, _, _, enc_t0_b64, enc_t1_b64, enc_t2_b64, _) = build_fixture(&ws_enc).await;
        let enc_dir = make_temp_dir("partial-chain-enc-runtime");
        let room_enc = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_enc, &sid));
        {
            let engine = RepoEngine::open_dir(&enc_dir).expect("open enc engine");
            let client = engine.connect_in_process(ClientOptions::default());
            let e2ee = Arc::new(StaticE2eeEngine::new(owner));
            e2ee.set_encrypted(&ws_enc);
            let profile = test_profile();
            let runtime = Arc::new(LodyClientRuntime::new(
                client.clone(),
                Arc::new(TestBackend {
                    profile: profile.clone(),
                }),
                Arc::new(TestHostBridge),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_002_000)),
            ));
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: enc_dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("start enc runtime");

            let ns = client.namespace(&ws_enc.0, encrypted_ns_config(&ws_enc));
            ns.meta()
                .batch(
                    vec![
                        set_doc_meta_field(
                            session_doc_id(&sid),
                            "historyBackend",
                            wire_val(&json!("roost")),
                        ),
                        set_doc_meta_field(
                            session_doc_id(&sid),
                            "machineId",
                            wire_val(&json!("m-1")),
                        ),
                    ],
                    None,
                )
                .await
                .expect("seed enc meta");
            let _doc = session_doc(&ns, &sid);
            let _ = engine
                .execute(ClientRequest::CreateRoom {
                    namespace: ws_enc.0.clone(),
                    room: room_enc.clone(),
                    encryption: encrypted_ns_config(&ws_enc).encryption,
                    root_containers: BTreeMap::new(),
                    doc_schema: None,
                })
                .expect("create enc roost room");
            let _ = engine
                .execute(ClientRequest::ImportRoomState {
                    namespace: ws_enc.0.clone(),
                    room: room_enc.clone(),
                    snapshot_b64: None,
                    updates_b64: vec![enc_t0_b64, enc_t1_b64, enc_t2_b64],
                    enqueue_outbox: false,
                    writer: None,
                })
                .expect("import enc partial chain");

            let md_enc = runtime
                .runtime_call(
                    Some(&ws_enc),
                    "conversationMarkdown",
                    json!({
                        "workspaceId": ws_enc.0,
                        "sessionId": sid.0,
                        "incompleteNotice": ""
                    }),
                )
                .await
                .expect("conversationMarkdown encrypted");
            let text_enc = md_enc["markdown"].as_str().unwrap_or("");
            assert!(
                !text_enc.contains("PARTIAL_FIXTURE_CHILD_1"),
                "encrypted workspace must reject sealed child with hash_verified=false"
            );
            assert!(
                !text_enc.contains("PARTIAL_FIXTURE_GRANDCHILD_2"),
                "encrypted workspace must reject sealed grandchild with hash_verified=false"
            );

            drop(runtime.stop().await);
            drop(client);
            drop(engine);
        }
        drop(std::fs::remove_dir_all(&enc_dir));
    });
}
