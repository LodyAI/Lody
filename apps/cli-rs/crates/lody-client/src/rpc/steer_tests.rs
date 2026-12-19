use super::*;
use crate::util::random_uuid_v4;

#[test]
fn interrupt_only_targets_current_turn_and_head_or_paused_draft() {
    let mut root = json!({"mq":[
        {"userTurnId":"a","acpSessionConfig":{}},
        {"userTurnId":"b","acpSessionConfig":{}}
    ],"history":[{"id":"old","role":"assistant"},{"id":"current","role":"assistant"}]});
    let mut args: ControlTurnParams = serde_json::from_value(json!({
        "action":"steer","interrupt":true,"turnId":"current","sessionId":"s","machineId":"m","messageId":"a"
    })).unwrap();
    let current = |doc: &Value| {
        super::super::turns_helpers::find_active_assistant_turn_id(
            Some(doc),
            &[],
            &Default::default(),
        )
    };
    assert_eq!(
        interrupt_target(&root, &args, current(&root).as_deref(), "m")
            .unwrap()
            .0,
        0
    );
    assert!(interrupt_target(&root, &args, Some("new"), "m").is_err());
    assert!(interrupt_target(&root, &args, Some("current"), "other").is_err());
    args.message_id = Some("b".into());
    assert!(interrupt_target(&root, &args, Some("current"), "m").is_err());
    root["mq"][1]["paused"] = json!(true);
    assert_eq!(
        interrupt_target(&root, &args, Some("current"), "m")
            .unwrap()
            .0,
        1
    );
    root["mq"][1]["isEditing"] = json!(true);
    assert!(interrupt_target(&root, &args, Some("current"), "m").is_err());
    root["history"][1]["finished"] = json!(true);
    assert_eq!(current(&root), None);
}

#[test]
fn queued_steer_user_row_matches_webview_history_schema() {
    let meta = BTreeMap::from([
        ("cliType".to_string(), json!("builtin")),
        ("agentType".to_string(), json!("claude")),
    ]);
    let input_cfg = json!({
        "prompt": "Steer into the running turn",
        "inputBlocks": [
            { "type": "text", "text": "Steer into the running turn" },
            { "type": "image", "imageId": "img-1", "mimeType": "image/png", "sizeBytes": 123 }
        ],
        "chainDepth": 0
    });
    let row = build_steer_user_row(SteerUserRowInput {
        turn_id: "turn-steer-1",
        user_id: "user-1",
        timestamp: "2026-12-17T00:00:00.000Z",
        input_config: &input_cfg,
        fallback_prompt: "Steer into the running turn",
        author: None,
        user_name: Some("Alice"),
        e2ee_intent: Some("sig-1"),
        derived_from: None,
        meta_fields: &meta,
    });
    assert_eq!(row["id"], "turn-steer-1");
    assert_eq!(row["role"], "user");
    assert_eq!(row["status"], "pending_apply");
    assert_eq!(row["read"], false);
    assert_eq!(row["finished"], true);
    assert_eq!(row["fileDiff"], json!([]));
    assert_eq!(row["e2eeIntent"], "sig-1");
    assert_eq!(
        row["author"],
        json!({ "v": 1, "kind": "human", "userId": "user-1", "name": "Alice" })
    );
    assert_eq!(row["items"].as_array().map(Vec::len), Some(2));
    assert_eq!(row["inputConfig"]["cliType"], "builtin");
    assert_eq!(row["inputConfig"]["agentType"], "claude");
}

#[test]
fn commit_applied_steer_preserves_terminal_status_and_marks_steer_delivery() {
    let input_cfg = json!({ "prompt": "go", "cliType": "custom", "agentType": "scripted-acp" });
    let empty_meta = BTreeMap::new();
    let user_row = build_steer_user_row(SteerUserRowInput {
        turn_id: "steer-1",
        user_id: "user-1",
        timestamp: "2026-12-17T00:00:00.000Z",
        input_config: &input_cfg,
        fallback_prompt: "go",
        author: None,
        user_name: None,
        e2ee_intent: None,
        derived_from: None,
        meta_fields: &empty_meta,
    });
    let root_handled = json!({
        "history": [{ "id": "steer-1", "role": "user", "status": "handled", "read": true, "inputConfig": { "prompt": "go" } }],
        "mq": [{ "userTurnId": "steer-1", "task": "go" }],
        "lodySteerLinks": { "steer-1": { "targetId": "asst-1", "mode": "native" } },
        "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
    });
    let ops = plan_commit_applied_steer_ops(
        &root_handled,
        "steer-1",
        "steer-1",
        "asst-1",
        "user-1",
        &user_row,
        true,
    );
    assert!(
        !ops.iter()
            .any(|op| op["path"] == json!(["history", 0, "status"])),
        "already-handled steer must not regress to processing: {ops:?}"
    );
    assert!(
        ops.iter()
            .any(|op| op["op"] == "arr_splice" && op["path"] == json!(["mq"]))
    );
    assert!(ops.iter().any(|op| {
        op["path"] == json!(["history", 0, "inputConfig", "_lodyDeliveryKind"])
            && op["value"] == "steer"
    }));

    // Paused item mints `queue-resend:{base_id}` while `mq` still carries original `base_id`.
    let paused_root = json!({
        "history": [{ "id": "queue-resend:q-paused", "role": "user", "status": "pending_apply", "inputConfig": { "prompt": "go" } }],
        "mq": [{ "userTurnId": "q-paused", "paused": true, "task": "go" }],
        "lodySteerLinks": { "queue-resend:q-paused": { "targetId": "asst-1", "mode": "native" } },
        "humanInputReceipts": { "queue-resend:q-paused": { "userId": "user-1" } }
    });
    let paused_ops = plan_commit_applied_steer_ops(
        &paused_root,
        "q-paused",
        "queue-resend:q-paused",
        "asst-1",
        "user-1",
        &user_row,
        true,
    );
    assert!(
        paused_ops
            .iter()
            .any(|op| op["op"] == "arr_splice" && op["path"] == json!(["mq"]) && op["at"] == 0),
        "paused steer commit must delete mq item matching original mq_item_id: {paused_ops:?}"
    );
    assert!(
        paused_ops
            .iter()
            .any(|op| op["path"] == json!(["history", 0, "status"]) && op["value"] == "processing"),
        "paused steer commit must promote queue-resend history row: {paused_ops:?}"
    );
}

#[test]
fn rollback_removes_only_unstarted_pending_apply_entries_inserted_by_this_attempt() {
    let pre = SteerDocPreWrite {
        doc_val: Value::Null,
        inserted_history: true,
        inserted_steer_link: true,
        inserted_receipt: true,
    };
    let root_pending = json!({
        "history": [
            { "id": "u-0", "role": "user", "status": "handled" },
            { "id": "steer-1", "role": "user", "status": "pending_apply" }
        ],
        "lodySteerLinks": { "steer-1": { "targetId": "asst-0", "mode": "native" } },
        "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
    });
    let ops = plan_rollback_steer_ops(&root_pending, "steer-1", &pre);
    assert_eq!(ops.len(), 3);
    assert_eq!(ops[0]["op"], "arr_splice");
    assert_eq!(ops[0]["at"], 1);

    let root_already_replied = json!({
        "history": [
            { "id": "steer-1", "role": "user", "status": "pending_apply" },
            { "id": "asst-1", "role": "assistant", "userTurnId": "steer-1" }
        ],
        "lodySteerLinks": { "steer-1": { "targetId": "asst-0", "mode": "native" } },
        "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
    });
    let ops_replied = plan_rollback_steer_ops(&root_already_replied, "steer-1", &pre);
    assert!(
        ops_replied.is_empty(),
        "when inserted history row is preserved due to reply, links and receipts must ALSO be preserved: {ops_replied:?}"
    );

    let root_processing = json!({
        "history": [
            { "id": "steer-1", "role": "user", "status": "processing" }
        ],
        "lodySteerLinks": { "steer-1": { "targetId": "asst-0", "mode": "native" } },
        "humanInputReceipts": { "steer-1": { "userId": "user-1" } }
    });
    let ops_processing = plan_rollback_steer_ops(&root_processing, "steer-1", &pre);
    assert!(
        ops_processing.is_empty(),
        "when inserted history row transitioned out of pending_apply, history/links/receipts must ALL be preserved: {ops_processing:?}"
    );

    let pre_metadata_only = SteerDocPreWrite {
        doc_val: Value::Null,
        inserted_history: false,
        inserted_steer_link: true,
        inserted_receipt: true,
    };
    let ops_meta_only = plan_rollback_steer_ops(&root_pending, "steer-1", &pre_metadata_only);
    assert_eq!(ops_meta_only.len(), 2);
    assert_eq!(ops_meta_only[0]["op"], "unset");
    assert_eq!(
        ops_meta_only[0]["path"],
        json!(["lodySteerLinks", "steer-1"])
    );
    assert_eq!(ops_meta_only[1]["op"], "unset");
    assert_eq!(
        ops_meta_only[1]["path"],
        json!(["humanInputReceipts", "steer-1"])
    );
}

#[test]
fn promote_loro_steer_to_pending_strips_delivery_kind_and_obeys_progressed_rows() {
    let root_pending_apply = json!({
        "history": [{
            "id": "steer-p1",
            "role": "user",
            "status": "pending_apply",
            "read": true,
            "inputConfig": { "prompt": "go", "_lodyDeliveryKind": "steer" }
        }]
    });
    let ops = plan_promote_loro_steer_to_pending_ops(&root_pending_apply, "steer-p1")
        .expect("pending_apply must promote");
    assert!(
        ops.iter()
            .any(|op| op["path"] == json!(["history", 0, "status"]) && op["value"] == "pending")
    );
    assert!(
        ops.iter()
            .any(|op| op["path"] == json!(["history", 0, "read"]) && op["value"] == false)
    );
    assert!(ops.iter().any(|op| {
        op["op"] == "unset"
            && op["path"] == json!(["history", 0, "inputConfig", "_lodyDeliveryKind"])
    }));

    let root_processing = json!({
        "history": [{ "id": "steer-p1", "role": "user", "status": "processing" }]
    });
    assert_eq!(
        plan_promote_loro_steer_to_pending_ops(&root_processing, "steer-p1"),
        Err(Some((Some("processing".to_string()), false)))
    );

    let root_replied = json!({
        "history": [
            { "id": "steer-p1", "role": "user", "status": "pending_apply" },
            { "id": "asst-1", "role": "assistant", "userTurnId": "steer-p1" }
        ]
    });
    assert_eq!(
        plan_promote_loro_steer_to_pending_ops(&root_replied, "steer-p1"),
        Err(Some((Some("pending_apply".to_string()), true)))
    );

    let root_missing = json!({ "history": [] });
    assert_eq!(
        plan_promote_loro_steer_to_pending_ops(&root_missing, "steer-p1"),
        Err(None)
    );
}

#[tokio::test]
async fn rollback_steer_turn_doc_cas_never_returns_ok_true_while_history_contains_turn_id() {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock, WorkspaceId,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use parking_lot::{Mutex, RwLock};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
    use crate::event_bus::ClientEventBus;
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{session_doc, wire_value_from_json};

    struct RbBackend(ServerProfile);
    #[async_trait::async_trait]
    impl AuthAndAccessPort for RbBackend {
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
            Ok(Some(UserId("user-1".to_string())))
        }
    }
    #[async_trait::async_trait]
    impl StreamsTokenPort for RbBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for RbBackend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }
    struct RbBridge;
    #[async_trait::async_trait]
    impl ClientHostBridge for RbBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-rb".to_string()))
        }
    }

    let doc_state = Arc::new(Mutex::new(json!({
        "history": [{ "id": "q-pre", "role": "user", "status": "pending_apply" }],
        "lodySteerLinks": { "q-pre": { "targetId": "asst-1", "mode": "native" } },
        "humanInputReceipts": { "q-pre": { "userId": "user-1" } }
    })));
    let force_conflict = Arc::new(AtomicBool::new(false));
    let state_srv = Arc::clone(&doc_state);
    let conflict_srv = Arc::clone(&force_conflict);

    let (client_io, server_io) = duplex(64 * 1024);
    let server = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut tx = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&state_srv.lock()).expect("wire value"),
                    },
                },
                ClientRequest::DocApplyPatch { patch, .. } => {
                    if conflict_srv.load(Ordering::SeqCst) {
                        tx += 1;
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::PreconditionFailed {
                                expected: TxId(tx - 1),
                                actual: TxId(tx),
                            },
                        }
                    } else {
                        let ops_json = serde_json::to_value(patch).expect("encode patch");
                        let mut cur = state_srv.lock();
                        if let Some(arr) = ops_json.as_array() {
                            for op in arr {
                                match op["op"].as_str() {
                                    Some("arr_splice") if op["path"] == json!(["history"]) => {
                                        if let Some(idx) =
                                            op["at"].as_u64().and_then(|v| usize::try_from(v).ok())
                                            && let Some(h) = cur["history"].as_array_mut()
                                            && idx < h.len()
                                        {
                                            h.remove(idx);
                                        }
                                    }
                                    Some("unset") => {
                                        if let Some(path) = op["path"].as_array()
                                            && path.len() == 2
                                            && let (Some(root_k), Some(entry_k)) =
                                                (path[0].as_str(), path[1].as_str())
                                            && let Some(map) = cur[root_k].as_object_mut()
                                        {
                                            map.remove(entry_k);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                }
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-rb-unit".to_string());
    let sid = SessionId("56565656-5656-4565-8565-565656565601".to_string());
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-rb".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let runtime = LodyClientRuntime::new(
        repo_client.clone(),
        Arc::new(RbBackend(profile.clone())),
        Arc::new(RbBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock),
    );
    let dir = std::env::temp_dir().join(format!(
        "lody-rb-unit-{}",
        crate::util::random_uuid_v4().expect("uuid")
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let doc = session_doc(&ns, &sid);
    let session_coord = Arc::new(WorkspaceSessionCoordinator::new(
        ws.clone(),
        ns,
        crate::session_sync_recovery::NamespaceOpenMeta::default(),
        Arc::clone(&clock),
        Arc::new(ClientEventBus::new(clock, 16)),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(RwLock::new(BTreeMap::new())),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
        Arc::new(Mutex::new(1)),
        None,
        false,
        Arc::new(Mutex::new(std::collections::HashSet::new())),
    ));

    // 1. `!inserted_history && !inserted_steer_link && !inserted_receipt` while history still
    // contains `q-pre` MUST return `Ok(false)` (NEVER `Ok(true)`!).
    let pre_none = SteerDocPreWrite {
        doc_val: Value::Null,
        inserted_history: false,
        inserted_steer_link: false,
        inserted_receipt: false,
    };
    let rb_none = rollback_steer_turn_doc_cas(
        &runtime,
        &ws,
        &doc,
        ReadMode::LocalOnly,
        &sid,
        "q-pre",
        &pre_none,
        &session_coord,
    )
    .await
    .expect("rollback with no inserted flags");
    assert!(
        !rb_none,
        "rollback must return Ok(false) when history still contains turn_id"
    );

    // 2. `!inserted_history` with metadata flags set still leaves `history("q-pre")` in place, so
    // it MUST ALSO return `Ok(false)`!
    let pre_meta_only = SteerDocPreWrite {
        doc_val: Value::Null,
        inserted_history: false,
        inserted_steer_link: true,
        inserted_receipt: true,
    };
    let rb_meta = rollback_steer_turn_doc_cas(
        &runtime,
        &ws,
        &doc,
        ReadMode::LocalOnly,
        &sid,
        "q-pre",
        &pre_meta_only,
        &session_coord,
    )
    .await
    .expect("rollback with metadata-only flags");
    assert!(
        !rb_meta,
        "rollback must return Ok(false) whenever history still contains turn_id after metadata unset"
    );

    // 3. `inserted_history: true` when CAS repeatedly conflicts returns `Err(Conflict)`.
    force_conflict.store(true, Ordering::SeqCst);
    let pre_ins = SteerDocPreWrite {
        doc_val: Value::Null,
        inserted_history: true,
        inserted_steer_link: false,
        inserted_receipt: false,
    };
    let rb_conflict = rollback_steer_turn_doc_cas(
        &runtime,
        &ws,
        &doc,
        ReadMode::LocalOnly,
        &sid,
        "q-pre",
        &pre_ins,
        &session_coord,
    )
    .await
    .expect_err("persistent CAS conflict must return Err(Conflict)");
    assert_eq!(rb_conflict.kind, PortErrorKind::Conflict);

    // 4. `inserted_history: true` with healthy CAS removes `history("q-pre")` and returns `Ok(true)`.
    force_conflict.store(false, Ordering::SeqCst);
    let rb_ok = rollback_steer_turn_doc_cas(
        &runtime,
        &ws,
        &doc,
        ReadMode::LocalOnly,
        &sid,
        "q-pre",
        &pre_ins,
        &session_coord,
    )
    .await
    .expect("clean rollback of inserted pending_apply");
    assert!(
        rb_ok,
        "rollback that genuinely removes history must return Ok(true)"
    );
    assert!(!history_contains_user_turn(&doc_state.lock(), "q-pre"));

    server.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn steer_interrupt_queued_input_guards_cur_paused_cas_race_missing_userid_and_derived_from() {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock, WorkspaceId,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockEntry, FlockStateEntry, RpcResult, ServerMessage, TxId,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::{Mutex, RwLock};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
    use crate::event_bus::ClientEventBus;
    use crate::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{flock_key, session_doc, session_doc_id, wire_value_from_json};

    struct UnitBackend {
        profile: ServerProfile,
        user_id: String,
    }
    #[async_trait]
    impl AuthAndAccessPort for UnitBackend {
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
            Ok(Some(UserId(self.user_id.clone())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for UnitBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for UnitBackend {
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

    struct CountingRpc {
        cancel_calls: Arc<AtomicUsize>,
    }
    #[async_trait]
    impl RemoteMachineRpcPort for CountingRpc {
        async fn send_feature_rpc(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &str,
            method: &str,
            _: Value,
            _: Option<String>,
        ) -> PortResult<RemoteFeatureRpcReply> {
            if method == "session/cancel" {
                self.cancel_calls.fetch_add(1, Ordering::SeqCst);
            }
            Ok(RemoteFeatureRpcReply {
                result: json!({ "success": true }),
                responder_device_id: "dev-1".to_string(),
            })
        }
    }
    struct UnitHostBridge {
        rpc: Arc<CountingRpc>,
    }
    #[async_trait]
    impl ClientHostBridge for UnitHostBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-unit".to_string()))
        }
        fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
            Some(self.rpc.as_ref())
        }
    }

    let doc_state = Arc::new(Mutex::new(json!({
        "mq": [{
            "userTurnId": "m1",
            "userId": "user-a",
            "paused": true,
            "task": "hello",
            "acpSessionConfig": { "prompt": "hello" }
        }],
        "humanInputReceipts": {}
    })));
    let patch_calls = Arc::new(AtomicUsize::new(0));
    let state_srv = Arc::clone(&doc_state);
    let patch_srv = Arc::clone(&patch_calls);
    let sid = SessionId("57575757-5757-4575-8575-575757575701".to_string());
    let doc_id = session_doc_id(&sid);
    let meta_entries = vec![
        FlockEntry {
            key: flock_key(&["e", &doc_id]),
            value: wire_value_from_json(&json!(true)).expect("wv"),
        },
        FlockEntry {
            key: flock_key(&["m", &doc_id, "id"]),
            value: wire_value_from_json(&json!(sid.0)).expect("wv"),
        },
        FlockEntry {
            key: flock_key(&["m", &doc_id, "machineId"]),
            value: wire_value_from_json(&json!("m-1")).expect("wv"),
        },
    ];

    let (client_io, server_io) = duplex(64 * 1024);
    let server = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut tx = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&state_srv.lock()).expect("wire value"),
                    },
                },
                ClientRequest::DocApplyPatch { patch, .. } => {
                    patch_srv.fetch_add(1, Ordering::SeqCst);
                    let ops_json = serde_json::to_value(patch).expect("encode patch");
                    let mut cur = state_srv.lock();
                    if let Some(arr) = ops_json.as_array() {
                        for op in arr {
                            let path = op["path"].as_array();
                            match op["op"].as_str() {
                                Some("set") => {
                                    if let Some(p) = path {
                                        if p.len() == 3
                                            && p[0] == "mq"
                                            && let Some(idx) =
                                                p[1].as_u64().and_then(|v| usize::try_from(v).ok())
                                            && let Some(field) = p[2].as_str()
                                            && let Some(obj) = cur["mq"]
                                                .get_mut(idx)
                                                .and_then(Value::as_object_mut)
                                        {
                                            obj.insert(field.to_string(), op["value"].clone());
                                        } else if p.len() == 2
                                            && let (Some(root_k), Some(entry_k)) =
                                                (p[0].as_str(), p[1].as_str())
                                            && let Some(map) = cur[root_k].as_object_mut()
                                        {
                                            map.insert(entry_k.to_string(), op["value"].clone());
                                        } else if p.len() == 1
                                            && let Some(root_k) = p[0].as_str()
                                            && let Some(root_obj) = cur.as_object_mut()
                                        {
                                            root_obj
                                                .insert(root_k.to_string(), op["value"].clone());
                                        }
                                    }
                                }
                                Some("unset") => {
                                    if let Some(p) = path
                                        && p.len() == 3
                                        && p[0] == "mq"
                                        && let Some(idx) =
                                            p[1].as_u64().and_then(|v| usize::try_from(v).ok())
                                        && let Some(field) = p[2].as_str()
                                        && let Some(obj) =
                                            cur["mq"].get_mut(idx).and_then(Value::as_object_mut)
                                    {
                                        obj.remove(field);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    tx += 1;
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        },
                    }
                }
                ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::FlockEntries {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        entries: meta_entries.clone(),
                    },
                },
                ClientRequest::FlockScanPage { .. } => {
                    let page_entries: Vec<FlockStateEntry> = meta_entries
                        .iter()
                        .map(|e| FlockStateEntry {
                            key: e.key.clone(),
                            value: e.value.clone(),
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = page_entries.len();
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: page_entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 256,
                            },
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-interrupt-unit".to_string());
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-unit".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let cancel_calls = Arc::new(AtomicUsize::new(0));
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let runtime = LodyClientRuntime::new(
        repo_client.clone(),
        Arc::new(UnitBackend {
            profile: profile.clone(),
            user_id: "user-b".to_string(),
        }),
        Arc::new(UnitHostBridge {
            rpc: Arc::new(CountingRpc {
                cancel_calls: Arc::clone(&cancel_calls),
            }),
        }),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock),
    );
    let dir =
        std::env::temp_dir().join(format!("lody-steer-unit-interrupt-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("mkdir");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let (_, ns, catalog_coord) = runtime
        .ensure_s1_workspace(&ws)
        .await
        .expect("ensure s1 workspace");
    let doc = session_doc(&ns, &sid);
    let session_coord = Arc::new(WorkspaceSessionCoordinator::new(
        ws.clone(),
        ns.clone(),
        crate::session_sync_recovery::NamespaceOpenMeta::default(),
        Arc::clone(&clock),
        Arc::new(ClientEventBus::new(clock, 16)),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(RwLock::new(BTreeMap::new())),
        Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
        Arc::new(Mutex::new(1)),
        Some(Arc::clone(&catalog_coord)),
        false,
        Arc::new(Mutex::new(std::collections::HashSet::new())),
    ));
    let meta_with_machine = BTreeMap::from([("machineId".to_string(), json!("m-1"))]);
    let mk_interrupt_params = |msg_id: &str| ControlTurnParams {
        workspace_id: Some(ws.0.clone()),
        session_id: sid.0.clone(),
        action: lody_mobile_projection::ControlTurnAction::Steer,
        machine_id: "m-1".to_string(),
        turn_id: "asst-1".to_string(),
        message_id: Some(msg_id.to_string()),
        request_id: None,
        pause_inbox: None,
        interrupt: Some(true),
    };

    // 1. Concurrent Stop CAS race: initial snapshot saw `paused: false`, but CAS read sees
    // `cur_paused == true` -> MUST abort cleanly with `steer_unconfirmed` (0 doc patches, 0 cancel
    // RPCs), NEVER clearing `paused` with an unprefixed `m1`!
    let stale_unpaused_item = json!({
        "userTurnId": "m1",
        "userId": "user-a",
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello" }
    });
    let stale_root = json!({
        "mq": [stale_unpaused_item.clone()],
        "humanInputReceipts": {}
    });
    let res_race = steer_interrupt_queued_input(
        &runtime,
        &ws,
        &ns,
        &sid,
        &doc,
        &stale_root,
        &meta_with_machine,
        &catalog_coord,
        &session_coord,
        false,
        &mk_interrupt_params("m1"),
        Some("asst-1"),
    )
    .await
    .expect("CAS race returns Ok(NotApplied)");
    assert_eq!(
        res_race,
        ControlTurnResult::NotApplied {
            reason: Some("steer_unconfirmed".to_string()),
        }
    );
    assert_eq!(patch_calls.load(Ordering::SeqCst), 0);
    assert_eq!(cancel_calls.load(Ordering::SeqCst), 0);
    assert_eq!(doc_state.lock()["mq"][0]["paused"], json!(true));
    assert_eq!(doc_state.lock()["mq"][0]["userTurnId"], json!("m1"));

    // 2. Missing `userId` with stale `author`/`userName` MUST trigger caller authorship takeover:
    // populate `mq[0].userId = "user-b"`, unset stale `author`/`userName`, and write caller receipt.
    let no_uid_item = json!({
        "userTurnId": "m-noid",
        "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
        "userName": "Alice",
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello", "inputBlocks": [{ "type": "text", "text": "hello" }] }
    });
    let no_uid_root = json!({
        "mq": [no_uid_item.clone()],
        "humanInputReceipts": { "m-noid": { "userId": "user-b" } }
    });
    *doc_state.lock() = no_uid_root.clone();
    let res_noid = steer_interrupt_queued_input(
        &runtime,
        &ws,
        &ns,
        &sid,
        &doc,
        &no_uid_root,
        &meta_with_machine,
        &catalog_coord,
        &session_coord,
        false,
        &mk_interrupt_params("m-noid"),
        Some("asst-1"),
    )
    .await
    .expect("missing userId interrupt succeeds");
    assert_eq!(res_noid, ControlTurnResult::Applied);
    assert_eq!(doc_state.lock()["mq"][0]["userId"], json!("user-b"));
    assert!(doc_state.lock()["mq"][0].get("author").is_none());
    assert!(doc_state.lock()["mq"][0].get("userName").is_none());
    assert_eq!(
        doc_state.lock()["humanInputReceipts"]["m-noid"]["userId"],
        json!("user-b")
    );

    // 3. Unpaused item carrying `derivedFrom` + Member A attribution MUST take caller authorship:
    // `mq[0].userId == "user-b"`, `humanInputReceipts["m-der"].userId == "user-b"`, and
    // `derivedFrom`/`author`/`userName` all unset (`#497` P1-1).
    let derived_item = json!({
        "userTurnId": "m-der",
        "userId": "user-a",
        "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
        "userName": "Alice",
        "derivedFrom": { "sessionId": "s-prev", "userTurnId": "u-prev" },
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello", "inputBlocks": [{ "type": "text", "text": "hello" }] }
    });
    let derived_root = json!({
        "mq": [derived_item.clone()],
        "humanInputReceipts": { "m-der": { "userId": "user-a" } }
    });
    *doc_state.lock() = derived_root.clone();
    let res_der = steer_interrupt_queued_input(
        &runtime,
        &ws,
        &ns,
        &sid,
        &doc,
        &derived_root,
        &meta_with_machine,
        &catalog_coord,
        &session_coord,
        false,
        &mk_interrupt_params("m-der"),
        Some("asst-1"),
    )
    .await
    .expect("derivedFrom interrupt succeeds");
    assert_eq!(res_der, ControlTurnResult::Applied);
    assert_eq!(doc_state.lock()["mq"][0]["userId"], json!("user-b"));
    assert_eq!(
        doc_state.lock()["humanInputReceipts"]["m-der"]["userId"],
        json!("user-b")
    );
    assert!(doc_state.lock()["mq"][0].get("derivedFrom").is_none());
    assert!(doc_state.lock()["mq"][0].get("author").is_none());
    assert!(doc_state.lock()["mq"][0].get("userName").is_none());

    // 4. Unpaused Member A item with NO matching `humanInputReceipts[id]` MUST take caller
    // authorship (`user-b`) instead of forging Member A's human receipt (`#497` P1-1).
    let unreceipted_item = json!({
        "userTurnId": "m-unrec",
        "userId": "user-a",
        "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
        "userName": "Alice",
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello" }
    });
    let unreceipted_root = json!({
        "mq": [unreceipted_item.clone()],
        "humanInputReceipts": {}
    });
    *doc_state.lock() = unreceipted_root.clone();
    let res_unrec = steer_interrupt_queued_input(
        &runtime,
        &ws,
        &ns,
        &sid,
        &doc,
        &unreceipted_root,
        &meta_with_machine,
        &catalog_coord,
        &session_coord,
        false,
        &mk_interrupt_params("m-unrec"),
        Some("asst-1"),
    )
    .await
    .expect("unreceipted item interrupt succeeds");
    assert_eq!(res_unrec, ControlTurnResult::Applied);
    assert_eq!(doc_state.lock()["mq"][0]["userId"], json!("user-b"));
    assert_eq!(
        doc_state.lock()["humanInputReceipts"]["m-unrec"]["userId"],
        json!("user-b")
    );
    assert!(doc_state.lock()["mq"][0].get("author").is_none());
    assert!(doc_state.lock()["mq"][0].get("userName").is_none());

    // 5. Unpaused, unburned, non-`derivedFrom` Member A item WITH matching
    // `humanInputReceipts[id].userId == "user-a"` preserves Member A attribution untouched.
    let valid_a_item = json!({
        "userTurnId": "m-valid-a",
        "userId": "user-a",
        "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
        "userName": "Alice",
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello" }
    });
    let valid_a_root = json!({
        "mq": [valid_a_item.clone()],
        "humanInputReceipts": { "m-valid-a": { "userId": "user-a" } }
    });
    *doc_state.lock() = valid_a_root.clone();
    let patches_before_valid = patch_calls.load(Ordering::SeqCst);
    let res_valid = steer_interrupt_queued_input(
        &runtime,
        &ws,
        &ns,
        &sid,
        &doc,
        &valid_a_root,
        &meta_with_machine,
        &catalog_coord,
        &session_coord,
        false,
        &mk_interrupt_params("m-valid-a"),
        Some("asst-1"),
    )
    .await
    .expect("valid receipted Member A interrupt succeeds");
    assert_eq!(res_valid, ControlTurnResult::Applied);
    assert_eq!(patch_calls.load(Ordering::SeqCst), patches_before_valid);
    assert_eq!(doc_state.lock()["mq"][0]["userId"], json!("user-a"));
    assert_eq!(doc_state.lock()["mq"][0]["userName"], json!("Alice"));
    assert_eq!(
        doc_state.lock()["mq"][0]["author"]["userId"],
        json!("user-a")
    );
    assert_eq!(
        doc_state.lock()["humanInputReceipts"]["m-valid-a"]["userId"],
        json!("user-a")
    );

    // 6. CAS concurrency guards (`#497` P1-2): concurrent `acpSessionConfig` edit, concurrent
    // `derivedFrom` flip, or concurrent `userId` change between initial snapshot and CAS read
    // MUST abort cleanly with `steer_unconfirmed` and 0 doc patches / 0 cancel RPCs.
    let snap_item = json!({
        "userTurnId": "m-cas",
        "userId": "user-a",
        "task": "old",
        "acpSessionConfig": { "prompt": "old" }
    });
    let snap_root = json!({
        "mq": [snap_item.clone()],
        "humanInputReceipts": {}
    });
    for (label, mutated_item) in [
        (
            "concurrent_cfg_edit",
            json!({
                "userTurnId": "m-cas",
                "userId": "user-a",
                "task": "new",
                "acpSessionConfig": { "prompt": "new" }
            }),
        ),
        (
            "concurrent_derived_from_flip",
            json!({
                "userTurnId": "m-cas",
                "userId": "user-a",
                "derivedFrom": { "sessionId": "s-2", "userTurnId": "u-2" },
                "task": "old",
                "acpSessionConfig": { "prompt": "old" }
            }),
        ),
        (
            "concurrent_user_id_change",
            json!({
                "userTurnId": "m-cas",
                "userId": "user-c",
                "task": "old",
                "acpSessionConfig": { "prompt": "old" }
            }),
        ),
    ] {
        let mutated_root = json!({
            "mq": [mutated_item.clone()],
            "humanInputReceipts": {}
        });
        *doc_state.lock() = mutated_root.clone();
        let patches_before = patch_calls.load(Ordering::SeqCst);
        let cancels_before = cancel_calls.load(Ordering::SeqCst);
        let res_cas = steer_interrupt_queued_input(
            &runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            &snap_root,
            &meta_with_machine,
            &catalog_coord,
            &session_coord,
            false,
            &mk_interrupt_params("m-cas"),
            Some("asst-1"),
        )
        .await
        .expect("CAS race must return Ok(NotApplied)");
        assert_eq!(
            res_cas,
            ControlTurnResult::NotApplied {
                reason: Some("steer_unconfirmed".to_string()),
            },
            "{label} must abort with steer_unconfirmed"
        );
        assert_eq!(
            patch_calls.load(Ordering::SeqCst),
            patches_before,
            "{label} must perform 0 doc patches"
        );
        assert_eq!(
            cancel_calls.load(Ordering::SeqCst),
            cancels_before,
            "{label} must perform 0 cancel RPCs"
        );
        assert_eq!(
            *doc_state.lock(),
            mutated_root,
            "{label} must not clobber concurrent edit"
        );
    }

    server.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn r8_loro_control_steer_cas_exhaustion_on_applied_and_recovery_owned_never_propagates_conflict()
 {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_mobile_projection::ControlTurnAction;
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock, WorkspaceId,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::{Mutex, RwLock};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
    use crate::event_bus::ClientEventBus;
    use crate::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{session_doc, wire_value_from_json};

    struct CasBackend {
        profile: ServerProfile,
    }
    #[async_trait]
    impl AuthAndAccessPort for CasBackend {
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
            Ok(Some(UserId("user-1".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for CasBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for CasBackend {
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

    struct FixedSteerRpc {
        reply: Mutex<Value>,
    }
    #[async_trait]
    impl RemoteMachineRpcPort for FixedSteerRpc {
        async fn send_feature_rpc(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &str,
            _: &str,
            _: Value,
            _: Option<String>,
        ) -> PortResult<RemoteFeatureRpcReply> {
            Ok(RemoteFeatureRpcReply {
                result: self.reply.lock().clone(),
                responder_device_id: "dev-1".to_string(),
            })
        }
    }
    struct CasBridge {
        rpc: Arc<FixedSteerRpc>,
    }
    #[async_trait]
    impl ClientHostBridge for CasBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-cas".to_string()))
        }
        fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
            Some(self.rpc.as_ref())
        }
    }

    for (
        label,
        rpc_reply,
        expected_result,
        expected_receipt,
        expect_delivered,
        expect_uncertain,
        expected_patches,
    ) in [
        (
            "applied_cas_exhaustion",
            json!({ "ok": true, "applied": true }),
            ControlTurnResult::Applied,
            "accepted",
            true,
            true,
            1 + S3_S4_CAS_RETRIES,
        ),
        (
            "eligible_for_promotion_cas_exhaustion",
            json!({ "ok": true, "applied": false, "recoveryOwned": false, "disposition": "no-active-turn" }),
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            "unknown",
            false,
            true,
            1 + S3_S4_CAS_RETRIES,
        ),
        (
            "recovery_owned_zero_post_rpc_cas",
            json!({ "ok": true, "applied": false, "recoveryOwned": true, "disposition": "busy" }),
            ControlTurnResult::NotApplied {
                reason: Some("busy".to_string()),
            },
            "waiting",
            false,
            false,
            1,
        ),
    ] {
        let initial_doc = json!({
            "history": [{ "id": "asst-1", "role": "assistant", "status": "processing", "finished": false, "items": [] }],
            "mq": [{ "userTurnId": "q-cas", "userId": "user-1", "task": "cas steer", "acpSessionConfig": { "prompt": "cas steer" } }],
            "humanInputReceipts": { "q-cas": { "userId": "user-1" } }
        });
        let doc_state = Arc::new(Mutex::new(initial_doc.clone()));
        let patch_attempts = Arc::new(AtomicUsize::new(0));
        let doc_srv = Arc::clone(&doc_state);
        let attempts_srv = Arc::clone(&patch_attempts);

        let (client_io, server_io) = duplex(64 * 1024);
        let server = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut tx = 10u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::DocRead { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wire_value_from_json(&doc_srv.lock()).expect("wire value"),
                        },
                    },
                    ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wire_value_from_json(&json!({ "data": { "headers": [] } }))
                                .expect("wire roost"),
                        },
                    },
                    ClientRequest::FlockScan { .. } => {
                        let doc_id = "session-81818181-8181-4818-8818-818181818101";
                        let mk =
                            |k: Value, v: Value| loro_repo_client::loro_repo_types::FlockEntry {
                                key: serde_json::from_value(k).expect("key"),
                                value: wire_value_from_json(&v).expect("val"),
                            };
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockEntries {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                entries: vec![
                                    mk(json!(["e", doc_id]), json!(true)),
                                    mk(
                                        json!(["m", doc_id, "id"]),
                                        json!("81818181-8181-4818-8818-818181818101"),
                                    ),
                                    mk(json!(["m", doc_id, "machineId"]), json!("m-1")),
                                    mk(json!(["m", doc_id, "historyBackend"]), json!("loro")),
                                ],
                            },
                        }
                    }
                    ClientRequest::FlockScanPage { .. } => {
                        let doc_id = "session-81818181-8181-4818-8818-818181818101";
                        let mk = |k: Value, v: Value| {
                            loro_repo_client::loro_repo_types::FlockStateEntry {
                                key: serde_json::from_value(k).expect("key"),
                                value: wire_value_from_json(&v).expect("val"),
                                deleted: false,
                            }
                        };
                        let entries = vec![
                            mk(json!(["e", doc_id]), json!(true)),
                            mk(
                                json!(["m", doc_id, "id"]),
                                json!("81818181-8181-4818-8818-818181818101"),
                            ),
                            mk(json!(["m", doc_id, "machineId"]), json!("m-1")),
                            mk(json!(["m", doc_id, "historyBackend"]), json!("loro")),
                        ];
                        let examined_rows = entries.len();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                page: loro_repo_client::loro_repo_types::FlockReadPage {
                                    entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 128,
                                },
                            },
                        }
                    }
                    ClientRequest::DocApplyPatch { .. } => {
                        let n = attempts_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        if n == 0 {
                            // First patch (`move_mq_item_to_steer_history_doc_cas`) succeeds and
                            // transfers `q-cas` from `mq` into `history` (`pending_apply`).
                            let mut cur = doc_srv.lock();
                            cur["mq"] = json!([]);
                            if let Some(hist) = cur["history"].as_array_mut() {
                                hist.push(json!({
                                    "id": "q-cas",
                                    "role": "user",
                                    "status": "pending_apply",
                                    "inputConfig": { "prompt": "cas steer" }
                                }));
                            }
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                },
                            }
                        } else {
                            // Post-RPC CAS patches exhaust all `S3_S4_CAS_RETRIES`.
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::PreconditionFailed {
                                    expected: TxId(tx - 1),
                                    actual: TxId(tx),
                                },
                            }
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        },
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: format!("inst-{label}"),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let rpc = Arc::new(FixedSteerRpc {
            reply: Mutex::new(rpc_reply),
        });
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        let ws = WorkspaceId(format!("ws-{label}"));
        let sid = SessionId("81818181-8181-4818-8818-818181818101".to_string());
        e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext");
        let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let runtime = LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(CasBackend {
                profile: profile.clone(),
            }),
            Arc::new(CasBridge { rpc }),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock),
        );
        let dir = std::env::temp_dir().join(format!(
            "lody-steer-cas-{label}-{}",
            random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");

        let (_, ns, catalog_coord) = runtime
            .ensure_s1_workspace(&ws)
            .await
            .expect("ensure s1 workspace");
        let doc = session_doc(&ns, &sid);
        let session_coord = Arc::new(WorkspaceSessionCoordinator::new(
            ws.clone(),
            ns.clone(),
            crate::session_sync_recovery::NamespaceOpenMeta::default(),
            Arc::clone(&clock),
            Arc::new(ClientEventBus::new(clock, 16)),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(RwLock::new(BTreeMap::new())),
            Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            Arc::new(Mutex::new(1)),
            None,
            false,
            Arc::new(Mutex::new(std::collections::HashSet::new())),
        ));
        session_coord
            .open_session(
                lody_mobile_projection::OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                false,
            )
            .await
            .expect("open session");

        let parsed = ControlTurnParams {
            workspace_id: Some(ws.0.clone()),
            session_id: sid.0.clone(),
            action: ControlTurnAction::Steer,
            machine_id: "m-1".to_string(),
            turn_id: "asst-1".to_string(),
            message_id: Some("q-cas".to_string()),
            request_id: None,
            pause_inbox: None,
            interrupt: None,
        };
        let empty_meta = BTreeMap::new();
        let res = steer_queued_input(
            &runtime,
            &ws,
            &ns,
            &sid,
            &doc,
            &initial_doc,
            &empty_meta,
            &catalog_coord,
            &session_coord,
            &parsed,
            Some("asst-1"),
        )
        .await
        .unwrap_or_else(|err| panic!("{label}: post-RPC CAS conflict must not propagate: {err:?}"));

        assert_eq!(res, expected_result, "{label}: unexpected result");
        assert_eq!(
            patch_attempts.load(Ordering::SeqCst),
            expected_patches,
            "{label}: expected {expected_patches} doc patch attempts"
        );
        let (receipts, delivered, uncertain) = session_coord
            .session_steer_tracking_snapshot(&sid)
            .expect("tracked session state");
        assert_eq!(
            receipts.get("q-cas").map(String::as_str),
            Some(expected_receipt),
            "{label}: steer receipt mismatch"
        );
        assert_eq!(
            delivered.contains("q-cas"),
            expect_delivered,
            "{label}: rpc_delivered mismatch"
        );
        assert_eq!(
            uncertain.contains("q-cas"),
            expect_uncertain,
            "{label}: uncertain_input mismatch"
        );

        server.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}

#[tokio::test]
async fn r8_confirm_room_upload_bounded_custody_precedence_over_offline_and_zero_frame_gate() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock, WorkspaceId,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RemoteHealthState, RemoteStatus, RpcResult, ServerMessage,
        TxId, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use parking_lot::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::DEFAULT_REMOTE_ID;

    struct DummyBackend {
        profile: ServerProfile,
    }
    #[async_trait]
    impl AuthAndAccessPort for DummyBackend {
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
            Ok(Some(UserId("user-1".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for DummyBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for DummyBackend {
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
    struct DummyBridge;
    #[async_trait]
    impl ClientHostBridge for DummyBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-r8".to_string()))
        }
    }

    struct FlippingE2ee {
        mode: Mutex<WorkspaceSecurityMode>,
        state: Mutex<Option<E2eeStateV2>>,
        next_after_sync: Mutex<Option<E2eeStateV2>>,
        refresh_calls: AtomicUsize,
    }
    impl FlippingE2ee {
        fn new(mode: WorkspaceSecurityMode, state: Option<E2eeStateV2>) -> Self {
            Self {
                mode: Mutex::new(mode),
                state: Mutex::new(state),
                next_after_sync: Mutex::new(None),
                refresh_calls: AtomicUsize::new(0),
            }
        }
        fn apply_mid_sync_flip(&self) {
            if let Some(next) = self.next_after_sync.lock().take() {
                *self.state.lock() = Some(next);
            }
        }
    }
    #[async_trait]
    impl ClientE2eeEngine for FlippingE2ee {
        fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.mode.lock().clone())
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            m: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            *self.mode.lock() = m.clone();
            Ok(())
        }
        async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            Ok(self.state.lock().clone())
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
            if method == "e2eeRefresh" {
                self.refresh_calls.fetch_add(1, Ordering::SeqCst);
                return Ok(json!({ "ok": true }));
            }
            Err(PortError::capability_unavailable(method))
        }
    }

    let ws = WorkspaceId("ws-r8-upload-gate".to_string());
    let sid = SessionId("82828282-8282-4828-8828-828282828201".to_string());
    let doc_room = RoomKey::doc(session_doc_id(&sid));
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: "aa".repeat(32),
    };
    let unlocked = E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    };

    let run_case = |mode: WorkspaceSecurityMode,
                    initial: Option<E2eeStateV2>,
                    mid_sync: Option<E2eeStateV2>,
                    offline_initial: bool,
                    stop_mid_sync: bool,
                    role_policy: WorkspaceRolePolicy| {
        let ws = ws.clone();
        let sid = sid.clone();
        let doc_room = doc_room.clone();
        async move {
            let e2ee = Arc::new(FlippingE2ee::new(mode, initial));
            *e2ee.next_after_sync.lock() = mid_sync;
            let stop_flag = Arc::new(AtomicBool::new(stop_mid_sync));

            let (client_io, server_io) = duplex(64 * 1024);
            let ws_name = ws.0.clone();
            let e2ee_srv = Arc::clone(&e2ee);
            let stop_srv = Arc::clone(&stop_flag);
            let runtime_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> =
                Arc::new(Mutex::new(None));
            let rt_srv = Arc::clone(&runtime_slot);

            let server = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    let req_id = env.req_id;
                    let reply = match env.request {
                        ClientRequest::SyncRooms { .. } => {
                            e2ee_srv.apply_mid_sync_flip();
                            if stop_srv.swap(false, Ordering::SeqCst) {
                                let rt_opt = rt_srv.lock().clone();
                                if let Some(rt) = rt_opt {
                                    drop(rt.stop().await);
                                }
                            }
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(1),
                                    pushed_frames: 0,
                                    pulled_frames: 0,
                                    blocked_rooms: 0,
                                },
                            }
                        }
                        ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RemoteStatusSnapshot {
                                statuses: vec![RemoteStatus {
                                    namespace: ws_name.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 0,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 0,
                                    health: RemoteHealthState::Current,
                                    last_error: None,
                                    blocked_rooms: Vec::new(),
                                }],
                            },
                        },
                        _ => ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                            },
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });

            let repo_client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let profile = ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-r8-upload".to_string(),
                    control_api_url: "https://api.lody.ai/api".to_string(),
                    auth_issuer_url: "https://api.lody.ai".to_string(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: Some("https://streams.lody.ai".to_string()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: BackendCapabilities::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            };
            let runtime = Arc::new(LodyClientRuntime::new(
                repo_client.clone(),
                Arc::new(DummyBackend {
                    profile: profile.clone(),
                }),
                Arc::new(DummyBridge),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            ));
            *runtime_slot.lock() = Some(Arc::clone(&runtime));
            let dir = std::env::temp_dir().join(format!(
                "lody-r8-upload-{}",
                random_uuid_v4().expect("uuid")
            ));
            std::fs::create_dir_all(&dir).expect("mkdir");
            runtime
                .start(ClientStartConfig {
                    server_profile: profile,
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: offline_initial,
                })
                .await
                .expect("start runtime");
            runtime.set_workspace_role_policy(&ws, role_policy);
            let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
            let outcome = confirm_room_upload_bounded(
                &runtime,
                &ns,
                &ws,
                &sid,
                std::slice::from_ref(&doc_room),
                true,
                2_000,
            )
            .await;
            let refreshes = e2ee.refresh_calls.load(Ordering::SeqCst);
            server.abort();
            drop(std::fs::remove_dir_all(&dir));
            (outcome, refreshes)
        }
    };

    // 1. Precedence: BOTH `read_only_offline()` AND `Locked`/`PendingWipe`/`UpgradeRequired`/
    //    `AwaitingKeys` MUST return `Terminal("e2ee_*")`, NEVER `OfflineOrTimeout("offline")`.
    for (state, expected_reason) in [
        (
            E2eeStateV2::Locked {
                workspace_id: ws.clone(),
                genesis_hash: Some("aa".repeat(32)),
            },
            "e2ee_workspace_locked",
        ),
        (
            E2eeStateV2::PendingWipe {
                workspace_id: ws.clone(),
                wiped_reason: "revoked".to_string(),
            },
            "e2ee_device_revoked",
        ),
        (
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws.clone(),
                upgrade_required: "upgrade".to_string(),
            },
            "e2ee_upgrade_required",
        ),
        (
            E2eeStateV2::AwaitingKeys {
                workspace_id: ws.clone(),
                epoch: Some(1),
            },
            "e2ee_workspace_locked",
        ),
    ] {
        let (out, refreshes) = run_case(
            enc_mode.clone(),
            Some(state),
            None,
            true,
            false,
            WorkspaceRolePolicy::ReadWrite,
        )
        .await;
        assert_eq!(
            out,
            RoostUploadOutcome::Terminal {
                reason: expected_reason.to_string(),
            },
            "offline + E2EE terminal/AwaitingKeys must not downgrade to OfflineOrTimeout"
        );
        assert_eq!(refreshes, 0);
    }

    // 2. 0-outbox-byte `verify_remote_upload_confirmed` custody & role/offline fail-closed checks.
    let (locked_0, _) = run_case(
        enc_mode.clone(),
        Some(unlocked.clone()),
        Some(E2eeStateV2::Locked {
            workspace_id: ws.clone(),
            genesis_hash: Some("aa".repeat(32)),
        }),
        false,
        false,
        WorkspaceRolePolicy::ReadWrite,
    )
    .await;
    assert_eq!(
        locked_0,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_workspace_locked".to_string(),
        }
    );

    let (awaiting_0, awaiting_refreshes) = run_case(
        enc_mode.clone(),
        Some(E2eeStateV2::AwaitingKeys {
            workspace_id: ws.clone(),
            epoch: Some(1),
        }),
        None,
        false,
        false,
        WorkspaceRolePolicy::ReadWrite,
    )
    .await;
    assert_eq!(
        awaiting_0,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_workspace_locked".to_string(),
        },
        "persistent AwaitingKeys on 0-frame sync must fail closed after 1x refresh"
    );
    assert_eq!(awaiting_refreshes, 1);

    let (sealing_writer, sealing_refreshes) = run_case(
        enc_mode.clone(),
        Some(E2eeStateV2::SealingHeld {
            workspace_id: ws.clone(),
            epoch: Some(1),
        }),
        None,
        false,
        false,
        WorkspaceRolePolicy::ReadWrite,
    )
    .await;
    assert_eq!(
        sealing_writer,
        RoostUploadOutcome::WriteBlocked {
            reason: "e2ee_sealing_held".to_string(),
            http_status: None,
        }
    );
    assert_eq!(sealing_refreshes, 1);

    let (sealing_guest, guest_refreshes) = run_case(
        enc_mode,
        Some(E2eeStateV2::SealingHeld {
            workspace_id: ws.clone(),
            epoch: Some(1),
        }),
        None,
        false,
        false,
        WorkspaceRolePolicy::ReadOnlyRole,
    )
    .await;
    assert_eq!(
        sealing_guest,
        RoostUploadOutcome::WriteBlocked {
            reason: "workspace_read_only".to_string(),
            http_status: Some(403),
        }
    );
    assert_eq!(guest_refreshes, 0);

    let (ro_plain, _) = run_case(
        WorkspaceSecurityMode::Plaintext,
        None,
        None,
        false,
        false,
        WorkspaceRolePolicy::ReadOnlyRole,
    )
    .await;
    assert_eq!(
        ro_plain,
        RoostUploadOutcome::WriteBlocked {
            reason: "workspace_read_only".to_string(),
            http_status: Some(403),
        }
    );

    let (stopped_0, _) = run_case(
        WorkspaceSecurityMode::Plaintext,
        None,
        None,
        false,
        true,
        WorkspaceRolePolicy::ReadWrite,
    )
    .await;
    assert_eq!(
        stopped_0,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("offline".to_string()),
        }
    );
}

#[tokio::test]
async fn r9_p1_2_burned_writer_seed_cas_retry_and_meta_cas_fencing() {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_mobile_projection::{
        ControlTurnAction, ManageMessageQueueResult, ManageMessageQueueResultState,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
        StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockEntry, FlockStateEntry, RepoError, RoostQuery,
        RpcResult, ServerMessage, TxId, WireValue, decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::{Mutex, RwLock};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    use crate::e2ee::ClientE2eeEngine;
    use crate::e2ee_runtime::ROOST_WRITER_SEED;
    use crate::event_bus::ClientEventBus;
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
    use crate::rooms::{flock_key, session_doc, session_doc_id, wire_value_from_json};
    use crate::rpc::upsert_meta_fields_cas;

    struct R9Backend {
        profile: ServerProfile,
    }
    #[async_trait]
    impl AuthAndAccessPort for R9Backend {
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
            Ok(Some(UserId("user-1".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for R9Backend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for R9Backend {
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
    struct R9Bridge;
    #[async_trait]
    impl ClientHostBridge for R9Bridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-r9".to_string()))
        }
    }

    struct HookedSeedE2ee {
        ws: WorkspaceId,
        flip_ro_on_seed: AtomicBool,
        runtime_slot: Mutex<Option<Arc<LodyClientRuntime>>>,
    }
    #[async_trait]
    impl ClientE2eeEngine for HookedSeedE2ee {
        fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(WorkspaceSecurityMode::Plaintext)
        }
        fn verify_and_pin_mode(
            &self,
            _: &WorkspaceId,
            _: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<crate::e2ee::E2eeStateV2>> {
            Ok(None)
        }
        async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
            Ok(b.to_vec())
        }
        async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
            if method == ROOST_WRITER_SEED {
                if self.flip_ro_on_seed.swap(false, Ordering::SeqCst)
                    && let Some(rt) = self.runtime_slot.lock().clone()
                {
                    rt.set_workspace_role_policy(&self.ws, WorkspaceRolePolicy::ReadOnlyRole);
                }
                return Ok(json!({ "seedB64": STANDARD.encode([0x92u8; 32]) }));
            }
            Err(PortError::capability_unavailable(method))
        }
    }

    #[derive(Clone, Copy)]
    enum FaultMode {
        FlipOnWriterSeed,
        ConflictDocPatchAndFlipRo,
        FlipRoAfterDocPatchBeforeMeta,
        ConflictMetaBatchAndFlipRo,
    }

    let run_wire_case = |label: &'static str, mode: FaultMode| async move {
        let ws = WorkspaceId(format!("ws-r9-p1-2-{label}"));
        let sid = SessionId("92929292-9292-4929-8929-929292929201".to_string());
        let doc_id = session_doc_id(&sid);
        let doc_val = json!({
            "meta": { "sessionId": sid.0, "queuePaused": false },
            "history": [],
            "mq": [{
                "userTurnId": "q-burn",
                "operationId": "queue:q-burn",
                "userId": "user-1",
                "task": "original text",
                "timestamp": "2026-12-19T00:00:00.000Z",
                "acpSessionConfig": {
                    "prompt": "original text",
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }
            }],
            "humanInputReceipts": { "q-burn": { "userId": "user-1" } }
        });
        let burn_record = json!({
            "logical_turn_id": "q-burn",
            "physical_turn_id": "aa".repeat(16),
            "owner_hex": "bb".repeat(32),
            "sealed_hash": "cc".repeat(32),
            "burned_at_ms": 1_760_000_000_000u64,
        });
        let meta_entries = vec![
            FlockEntry {
                key: flock_key(&["e", &doc_id]),
                value: wire_value_from_json(&json!(true)).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "id"]),
                value: wire_value_from_json(&json!(sid.0)).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "historyBackend"]),
                value: wire_value_from_json(&json!("roost")).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "machineId"]),
                value: wire_value_from_json(&json!("m-r9")).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "agentConfigId"]),
                value: wire_value_from_json(&json!("cfg-1")).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["e", "machine-m-r9"]),
                value: wire_value_from_json(&json!(true)).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", "machine-m-r9", "protocolCapabilities"]),
                value: wire_value_from_json(&json!({ "sessionHistory": 5 })).expect("wv"),
            },
        ];

        let roost_writes = Arc::new(AtomicUsize::new(0));
        let doc_patches = Arc::new(AtomicUsize::new(0));
        let meta_batches = Arc::new(AtomicUsize::new(0));

        let (client_io, server_io) = duplex(64 * 1024);
        let e2ee = Arc::new(HookedSeedE2ee {
            ws: ws.clone(),
            flip_ro_on_seed: AtomicBool::new(matches!(mode, FaultMode::FlipOnWriterSeed)),
            runtime_slot: Mutex::new(None),
        });
        let rt_slot: Arc<Mutex<Option<Arc<LodyClientRuntime>>>> = Arc::new(Mutex::new(None));

        let ws_srv = ws.clone();
        let rt_srv = Arc::clone(&rt_slot);
        let rw_srv = Arc::clone(&roost_writes);
        let dp_srv = Arc::clone(&doc_patches);
        let mb_srv = Arc::clone(&meta_batches);

        let server = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut tx = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::DocRead { .. } => {
                        let wv: WireValue =
                            serde_json::from_value(doc_val.clone()).expect("wire doc");
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            },
                        }
                    }
                    ClientRequest::RoostRead { query, .. } => {
                        let payload = match query {
                            RoostQuery::Headers { .. } => json!({ "data": { "headers": [] } }),
                            RoostQuery::IndexRead { keys } => {
                                let vals: Vec<Value> = keys
                                    .iter()
                                    .map(|k| {
                                        if k.table == "lody_mc_supp_v1" {
                                            Value::String(
                                                STANDARD.encode(burn_record.to_string().as_bytes()),
                                            )
                                        } else {
                                            Value::Null
                                        }
                                    })
                                    .collect();
                                json!({ "data": { "values_b64": vals } })
                            }
                            _ => json!({ "data": { "rows": [] } }),
                        };
                        let wv: WireValue = serde_json::from_value(payload).expect("wire roost");
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            },
                        }
                    }
                    ClientRequest::RoostWriteBatch { .. } => {
                        rw_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostBatch {
                                tx_id: TxId(tx),
                                updates: Vec::new(),
                                before: "0".to_string(),
                                through: "1".to_string(),
                                metadata_attached: false,
                                derived_indexes_applied: false,
                                replayed: Vec::new(),
                                once_results: Vec::new(),
                            },
                        }
                    }
                    ClientRequest::RoostCompareAndWriteIndex { .. } => {
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostIndexCas {
                                tx_id: TxId(tx),
                                committed: true,
                            },
                        }
                    }
                    ClientRequest::DocApplyPatch { .. } => {
                        dp_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        match mode {
                            FaultMode::ConflictDocPatchAndFlipRo => {
                                if let Some(rt) = rt_srv.lock().clone() {
                                    rt.set_workspace_role_policy(
                                        &ws_srv,
                                        WorkspaceRolePolicy::ReadOnlyRole,
                                    );
                                }
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::PreconditionFailed {
                                        expected: TxId(tx - 1),
                                        actual: TxId(tx),
                                    },
                                }
                            }
                            FaultMode::FlipRoAfterDocPatchBeforeMeta => {
                                if let Some(rt) = rt_srv.lock().clone() {
                                    rt.set_workspace_role_policy(
                                        &ws_srv,
                                        WorkspaceRolePolicy::ReadOnlyRole,
                                    );
                                }
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::Ack {
                                        tx_id: TxId(tx),
                                        room_tx_id: TxId(tx),
                                    },
                                }
                            }
                            _ => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                },
                            },
                        }
                    }
                    ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries: meta_entries.clone(),
                        },
                    },
                    ClientRequest::FlockScanPage { .. } => {
                        let page_entries: Vec<FlockStateEntry> = meta_entries
                            .iter()
                            .map(|e| FlockStateEntry {
                                key: e.key.clone(),
                                value: e.value.clone(),
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = page_entries.len();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                page: loro_repo_client::loro_repo_types::FlockReadPage {
                                    entries: page_entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 256,
                                },
                            },
                        }
                    }
                    ClientRequest::FlockBatch { .. } => {
                        mb_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        if matches!(mode, FaultMode::ConflictMetaBatchAndFlipRo) {
                            if let Some(rt) = rt_srv.lock().clone() {
                                rt.set_workspace_role_policy(
                                    &ws_srv,
                                    WorkspaceRolePolicy::ReadOnlyRole,
                                );
                            }
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::PreconditionFailed {
                                    expected: TxId(tx - 1),
                                    actual: TxId(tx),
                                },
                            }
                        } else {
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                },
                            }
                        }
                    }
                    _ => {
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: format!("inst-r9-{label}"),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(R9Backend {
                profile: profile.clone(),
            }),
            Arc::new(R9Bridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock),
        ));
        *e2ee.runtime_slot.lock() = Some(Arc::clone(&runtime));
        *rt_slot.lock() = Some(Arc::clone(&runtime));

        let dir = std::env::temp_dir().join(format!(
            "lody-r9-p1-2-{label}-{}",
            random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start");
        let (_, ns, catalog_coord) = runtime
            .ensure_s1_workspace(&ws)
            .await
            .expect("ensure s1 workspace");
        let doc = session_doc(&ns, &sid);
        let session_coord = Arc::new(WorkspaceSessionCoordinator::new(
            ws.clone(),
            ns.clone(),
            crate::session_sync_recovery::NamespaceOpenMeta::default(),
            Arc::clone(&clock),
            Arc::new(ClientEventBus::new(clock, 16)),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(RwLock::new(BTreeMap::new())),
            Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite)),
            Arc::new(Mutex::new(1)),
            None,
            false,
            Arc::new(Mutex::new(std::collections::HashSet::new())),
        ));
        (
            ws,
            sid,
            ns,
            doc,
            runtime,
            catalog_coord,
            session_coord,
            roost_writes,
            doc_patches,
            meta_batches,
            server,
            dir,
        )
    };

    // 1. Burned `manageMessageQueue(save)`: ReadOnlyRole flipped during `load_roost_writer_identity`
    //    MUST fence BEFORE `retire_burned_primary_supersession` (`0` Roost writes, `0` doc patches).
    {
        let (ws, sid, _, _, rt, _, _, rw, dp, mb, srv, dir) =
            run_wire_case("mq-seed", FaultMode::FlipOnWriterSeed).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-r9",
                    "userId": "user-1",
                    "action": "save",
                    "itemId": "q-burn",
                    "text": "edited"
                }),
            )
            .await
            .expect("manageMessageQueue result");
        let res: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
        assert_eq!(
            res,
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some("workspace_read_only".to_string()),
            }
        );
        assert_eq!(rw.load(Ordering::SeqCst), 0, "0 Roost supersession writes");
        assert_eq!(dp.load(Ordering::SeqCst), 0, "0 doc patches");
        assert_eq!(mb.load(Ordering::SeqCst), 0, "0 meta batches");
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // 2. Burned `manageMessageQueue(save)`: CAS retry after `supersession_written = true` MUST
    //    still enforce `check_mid_call_local_write_block_reason` and return `Unknown`.
    {
        let (ws, sid, _, _, rt, _, _, rw, dp, mb, srv, dir) =
            run_wire_case("mq-cas-retry", FaultMode::ConflictDocPatchAndFlipRo).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-r9",
                    "userId": "user-1",
                    "action": "save",
                    "itemId": "q-burn",
                    "text": "edited"
                }),
            )
            .await
            .expect("manageMessageQueue result");
        let res: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
        assert_eq!(
            res,
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some("workspace_read_only".to_string()),
            }
        );
        assert_eq!(
            rw.load(Ordering::SeqCst),
            1,
            "only initial supersession wrote"
        );
        assert_eq!(
            dp.load(Ordering::SeqCst),
            1,
            "retry #2 blocked before DocApplyPatch"
        );
        assert_eq!(mb.load(Ordering::SeqCst), 0, "0 meta batches");
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // 3. `manageMessageQueue(save)`: ReadOnlyRole flipped right after `:s:<sid>` CAS MUST fence
    //    before `:meta` CAS (`0` MetaBatch) and return `Unknown`.
    {
        let (ws, sid, _, _, rt, _, _, _, dp, mb, srv, dir) =
            run_wire_case("mq-pre-meta", FaultMode::FlipRoAfterDocPatchBeforeMeta).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-r9",
                    "userId": "user-1",
                    "action": "save",
                    "itemId": "q-burn",
                    "text": "edited"
                }),
            )
            .await
            .expect("manageMessageQueue result");
        let res: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
        assert_eq!(
            res,
            ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some("workspace_read_only".to_string()),
            }
        );
        assert_eq!(dp.load(Ordering::SeqCst), 1);
        assert_eq!(
            mb.load(Ordering::SeqCst),
            0,
            "0 meta batches after post-doc fence"
        );
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // 4. Burned `steer_interrupt_queued_input`: ReadOnlyRole flipped during `load_roost_writer_identity`
    //    AND on CAS retry after `supersession_written = true`.
    for (label, mode, expected_rw, expected_dp) in [
        ("int-seed", FaultMode::FlipOnWriterSeed, 0, 0),
        ("int-cas-retry", FaultMode::ConflictDocPatchAndFlipRo, 1, 1),
    ] {
        let (ws, sid, ns, doc, rt, catalog_coord, session_coord, rw, dp, _, srv, dir) =
            run_wire_case(label, mode).await;
        let root_val = json!({
            "meta": { "sessionId": sid.0, "queuePaused": false },
            "history": [],
            "mq": [{
                "userTurnId": "q-burn",
                "operationId": "queue:q-burn",
                "userId": "user-1",
                "task": "original text",
                "timestamp": "2026-12-19T00:00:00.000Z",
                "acpSessionConfig": {
                    "prompt": "original text",
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }
            }],
            "humanInputReceipts": { "q-burn": { "userId": "user-1" } }
        });
        let meta_fields = BTreeMap::from([
            ("historyBackend".to_string(), json!("roost")),
            ("machineId".to_string(), json!("m-r9")),
            ("agentConfigId".to_string(), json!("cfg-1")),
        ]);
        let parsed = ControlTurnParams {
            workspace_id: Some(ws.0.clone()),
            session_id: sid.0.clone(),
            action: ControlTurnAction::Steer,
            machine_id: "m-r9".to_string(),
            turn_id: "asst-1".to_string(),
            message_id: Some("q-burn".to_string()),
            request_id: None,
            pause_inbox: None,
            interrupt: Some(true),
        };
        let res = steer_queued_input(
            &rt,
            &ws,
            &ns,
            &sid,
            &doc,
            &root_val,
            &meta_fields,
            &catalog_coord,
            &session_coord,
            &parsed,
            Some("asst-1"),
        )
        .await
        .expect("interrupt steer result");
        assert_eq!(
            res,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".to_string()),
            },
            "{label}"
        );
        assert_eq!(
            rw.load(Ordering::SeqCst),
            expected_rw,
            "{label} roost writes"
        );
        assert_eq!(
            dp.load(Ordering::SeqCst),
            expected_dp,
            "{label} doc patches"
        );
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // 5. `:meta` CAS helpers (`publish_send_meta_cas` & `upsert_meta_fields_cas`) fence inside
    //    their CAS retry loops on retry #2 after a conflict + mid-call ReadOnlyRole flip.
    for is_publish in [true, false] {
        let label = if is_publish {
            "meta-publish-cas"
        } else {
            "meta-upsert-cas"
        };
        let (ws, sid, ns, _, rt, _, _, _, _, mb, srv, dir) =
            run_wire_case(label, FaultMode::ConflictMetaBatchAndFlipRo).await;
        let err = if is_publish {
            publish_send_meta_cas(&rt, &ws, &ns, &sid, "u-1", 1_760_000_000_001, true)
                .await
                .expect_err("publish_send_meta_cas must fence retry #2")
        } else {
            upsert_meta_fields_cas(
                &rt,
                &ws,
                &ns,
                &sid,
                vec![("messageQueueUpdatedAt", json!(1_760_000_000_001u64))],
            )
            .await
            .expect_err("upsert_meta_fields_cas must fence retry #2")
        };
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}");
        assert_eq!(err.message, "workspace_read_only", "{label}");
        assert_eq!(
            mb.load(Ordering::SeqCst),
            1,
            "{label}: retry #2 must stop before MetaBatch"
        );
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}
