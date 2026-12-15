use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_client::{
    ClientE2eeEngine, ClientEventKind, ClientHostBridge, ClientStartConfig, LodyClientPort,
    LodyClientRuntime, PlaintextStubE2eeEngine, RuntimeEventEnvelope,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ItemDetailResult, SessionCacheEventPayload, SessionEventPayload, SessionLiveReason,
    SessionLiveSource, SessionLiveState, SessionLiveStatusResult, SessionProjectionEnvelope,
    SessionSubscriptionsEventPayload,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventKindV2, MobileClientEventV2,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileProductionConfig,
    open_mobile_lody_client_production,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
    PortResult, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_client::loro_repo_types::{
    ClientRequest, DocRootContainerKind, EncryptionPolicy, FlockKey, FlockOp, RoomKey, RoomKind,
    RoostBatchWrite, WirePatch, WireValue,
};
use loro_repo_engine::{ContentProtector, LodyKeyringProtector, OpenDirOptions, RepoEngine};
use serde_json::{Value, json};
use tokio::time::timeout;

fn wire_val(v: Value) -> WireValue {
    serde_json::from_value(v).expect("WireValue from json")
}

fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("WirePatch from json")
}

fn flock_put(parts: &[Value], value: Value) -> FlockOp {
    let key: FlockKey = parts.iter().cloned().map(wire_val).collect();
    FlockOp::Put {
        key,
        value: wire_val(value),
    }
}

fn create_room(engine: &RepoEngine, ws_id: &str, room: RoomKey) {
    engine
        .execute(ClientRequest::CreateRoom {
            namespace: ws_id.to_string(),
            room,
            encryption: EncryptionPolicy::Plaintext,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        })
        .expect("create room");
}

fn seed_s2_meta_and_sessions(engine: &RepoEngine, ws_id: &str, sid_main: &str, sid_bg: &str) {
    let writer_seed = STANDARD.encode([7u8; 32]);

    create_room(engine, ws_id, RoomKey::meta());
    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: RoomKey::meta(),
            ops: vec![
                flock_put(
                    &[json!("workspace"), json!("name")],
                    json!("S2 Test Workspace"),
                ),
                flock_put(
                    &[json!("machine"), json!("m1"), json!("name")],
                    json!("Studio Mac"),
                ),
                flock_put(
                    &[json!("e"), json!(format!("session-{sid_main}"))],
                    json!(true),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_main}")),
                        json!("title"),
                    ],
                    json!("S2 Main Session"),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_main}")),
                        json!("machineId"),
                    ],
                    json!("m1"),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_main}")),
                        json!("createdAt"),
                    ],
                    json!("2026-12-15T10:00:00Z"),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_main}")),
                        json!("lastModel"),
                    ],
                    json!({ "modelId": "claude-sonnet-4", "name": "Claude Sonnet 4" }),
                ),
                flock_put(
                    &[json!("e"), json!(format!("session-{sid_bg}"))],
                    json!(true),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_bg}")),
                        json!("title"),
                    ],
                    json!("S2 Background Session"),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!(format!("session-{sid_bg}")),
                        json!("machineId"),
                    ],
                    json!("m1"),
                ),
            ],
            precondition: None,
            writer: None,
        })
        .expect("seed meta flock");

    // Seed Session Doc (`session-{sid_main}`) with runtime config & awaitingUserSince
    let doc_room = RoomKey::doc(format!("session-{sid_main}"));
    engine
        .execute(ClientRequest::CreateRoom {
            namespace: ws_id.to_string(),
            room: doc_room.clone(),
            encryption: EncryptionPolicy::Plaintext,
            root_containers: BTreeMap::from([
                ("session".to_string(), DocRootContainerKind::Map),
                ("history".to_string(), DocRootContainerKind::List),
                ("mq".to_string(), DocRootContainerKind::MovableList),
                ("acpRuntimeConfig".to_string(), DocRootContainerKind::Map),
            ]),
            doc_schema: None,
        })
        .expect("create session doc room");
    engine
        .execute(ClientRequest::DocApplyPatch {
            namespace: ws_id.to_string(),
            room: doc_room,
            patch: wire_patch(json!([
                {
                    "op": "set",
                    "path": ["acpRuntimeConfig", "acpSessionId"],
                    "value": "acp-44"
                },
                {
                    "op": "set",
                    "path": ["acpRuntimeConfig", "basedOnUserTurnId"],
                    "value": "u-44"
                },
                {
                    "op": "set",
                    "path": ["acpRuntimeConfig", "revision"],
                    "value": 1
                },
                {
                    "op": "set",
                    "path": ["acpRuntimeConfig", "modelId"],
                    "value": "claude-sonnet-4"
                },
                {
                    "op": "set",
                    "path": ["session", "awaitingUserSince"],
                    "value": 1_765_800_123_000i64
                }
            ])),
            writer: None,
            precondition: None,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        })
        .expect("seed session doc");

    // Seed `{ws}:sh:{sid_main}` Roost stream with 44 turns (> DEFAULT_ROOST_WINDOW = 40)
    // so initial openSession loads newest 40 and `loadOlderSession` pages back to older turns.
    let roost_room = RoomKey::new(RoomKind::RoostStream, format!("{ws_id}:sh:{sid_main}"));
    create_room(engine, ws_id, roost_room.clone());

    let mut writes = Vec::new();
    for i in 1..=43 {
        let rec = json!({
            "id": format!("turn-{i:02}"),
            "lodyTurnId": format!("turn-{i:02}"),
            "userPrompt": format!("Question #{i:02}"),
            "assistantBlocks": [
                { "kind": "text", "text": format!("Echo: Answer #{i:02}") }
            ],
            "outcome": "completed"
        });
        writes.push(RoostBatchWrite::Create {
            parents: Vec::new(),
            content_json: rec.to_string(),
        });
    }

    // Turn 44: latest completed user prompt + streaming assistant reply with tool_call + pending permission
    let user_44 = json!({
        "id": "u-44",
        "role": "user",
        "status": "complete",
        "finished": true,
        "timestamp": "2026-12-15T10:44:00Z",
        "items": [
            { "type": "text", "text": "Inspect cargo build please" }
        ]
    });
    writes.push(RoostBatchWrite::Create {
        parents: Vec::new(),
        content_json: user_44.to_string(),
    });

    let asst_44 = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-44",
            "segmentId": "primary"
        },
        "content": {
            "id": "asst-44",
            "role": "assistant",
            "userTurnId": "u-44",
            "status": "streaming",
            "finished": false,
            "items": [
                { "type": "thought", "text": "Checking workspace crate..." },
                { "type": "text", "text": "Echo: running check..." },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-44",
                    "kind": "execute",
                    "title": "cargo check",
                    "status": "in_progress",
                    "rawInput": { "command": "cargo check" },
                    "rawOutput": { "stdout": "Checking lody-client v0.1.0\nFull detail line" },
                    "content": [
                        { "type": "text", "text": "Checking lody-client v0.1.0" },
                        { "type": "text", "text": "Finished detail line" }
                    ],
                    "permissionRequest": {
                        "requestId": "perm-44",
                        "kind": "permission",
                        "title": "Run cargo check?",
                        "options": [
                            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                        ],
                        "outcome": null
                    }
                }
            ]
        }
    });
    writes.push(RoostBatchWrite::Create {
        parents: Vec::new(),
        content_json: asst_44.to_string(),
    });

    engine
        .execute(ClientRequest::RoostWriteBatch {
            namespace: ws_id.to_string(),
            room: roost_room,
            writer_seed_b64: writer_seed.clone(),
            writes,
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .expect("seed main roost history");

    // Seed background session Roost stream (`sid_bg`)
    let roost_bg = RoomKey::new(RoomKind::RoostStream, format!("{ws_id}:sh:{sid_bg}"));
    create_room(engine, ws_id, roost_bg.clone());
    engine
        .execute(ClientRequest::RoostWriteBatch {
            namespace: ws_id.to_string(),
            room: roost_bg,
            writer_seed_b64: writer_seed,
            writes: vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json: json!({
                    "id": "bg-1",
                    "role": "assistant",
                    "status": "streaming",
                    "finished": false,
                    "items": [{ "type": "text", "text": "Echo: working in background" }]
                })
                .to_string(),
            }],
            index_puts: Vec::new(),
            expected_event_cursor: None,
            expected_indexes: Vec::new(),
            receipt_checks: Vec::new(),
            commit_metadata: None,
            derived_indexes: None,
            exclusive: false,
            writer: None,
        })
        .expect("seed bg roost");
}

struct StubAuthBridge;
impl MobileAuthBridge for StubAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(None)
    }
}

struct StubHostBridge;
#[async_trait]
impl ClientHostBridge for StubHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct StubAuthAccess;
#[async_trait]
impl AuthAndAccessPort for StubAuthAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-s2".to_string())))
    }
}

struct StubStreamsTokens;
#[async_trait]
impl StreamsTokenPort for StubStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "offline test",
        ))
    }
}

struct StubControlBackend {
    profile: ServerProfile,
    auth: StubAuthAccess,
    streams: StubStreamsTokens,
}

impl StubControlBackend {
    fn new_local() -> Self {
        Self {
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-s2-stream".to_string(),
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
            },
            auth: StubAuthAccess,
            streams: StubStreamsTokens,
        }
    }
}

impl LodyControlBackend for StubControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }
}

#[derive(Default)]
struct CapturingListenerV2 {
    events: Mutex<Vec<MobileClientEventV2>>,
    notify: Condvar,
}

impl CapturingListenerV2 {
    fn wait_for_envelopes<F>(
        &self,
        wait_timeout: Duration,
        mut predicate: F,
    ) -> Vec<RuntimeEventEnvelope>
    where
        F: FnMut(&[RuntimeEventEnvelope]) -> bool,
    {
        let mut guard = self.events.lock().expect("events lock");
        loop {
            let envs: Vec<RuntimeEventEnvelope> = guard
                .iter()
                .filter_map(|ev| match &ev.kind {
                    MobileClientEventKindV2::Runtime { event_json } => {
                        serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                    }
                    _ => None,
                })
                .collect();
            if predicate(&envs) {
                return envs;
            }
            let (next_guard, wait_res) = self
                .notify
                .wait_timeout(guard, wait_timeout)
                .expect("wait_timeout lock");
            guard = next_guard;
            if wait_res.timed_out() {
                let envs_after: Vec<RuntimeEventEnvelope> = guard
                    .iter()
                    .filter_map(|ev| match &ev.kind {
                        MobileClientEventKindV2::Runtime { event_json } => {
                            serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                        }
                        _ => None,
                    })
                    .collect();
                assert!(
                    predicate(&envs_after),
                    "timed out waiting for expected runtime envelopes; captured: {envs_after:#?}"
                );
                return envs_after;
            }
        }
    }
}

impl MobileEventListenerV2 for CapturingListenerV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.events.lock().expect("events lock").push(event);
        self.notify.notify_all();
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct ListenerAdapter(Arc<CapturingListenerV2>);
impl MobileEventListenerV2 for ListenerAdapter {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.0.on_client_event_v2(event);
    }

    fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
        self.0.on_external_doc_update(update);
    }
}

fn call_uniffi(
    client: &lody_mobile_uniffi::MobileLodyClient,
    method: &str,
    params: Value,
) -> Value {
    let raw = client
        .runtime_call(method.to_string(), params.to_string())
        .unwrap_or_else(|err| panic!("runtime_call {method} failed: {err:?}"));
    serde_json::from_str(&raw).expect("parse runtime_call json result")
}

#[test]
fn real_repo_engine_s2_uniffi_session_projection_paging_detail_and_lifecycle() {
    let dir = tempfile::tempdir().expect("tempdir");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    let ws_id = "ws-s2-uniffi";
    let sid_main = "sess-main";
    let sid_bg = "sess-bg";

    {
        let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
        let engine = RepoEngine::open_dir_with(
            &repo_dir,
            OpenDirOptions {
                lock_directory: true,
                protector: Some(protector),
                default_streams_url: None,
            },
        )
        .expect("open seed engine");
        seed_s2_meta_and_sessions(&engine, ws_id, sid_main, sid_bg);
    }

    let config = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: true,
        instance_id: "inst-s2-e2e".to_string(),
        control_api_url: "https://control.invalid/api".to_string(),
        auth_issuer_url: "https://auth.invalid".to_string(),
        streams_sync_url: None,
        user_id: Some("user-s2".to_string()),
    };
    let client = open_mobile_lody_client_production(config).expect("open client");
    let listener = Arc::new(CapturingListenerV2::default());
    client
        .start_v2(
            Box::new(StubAuthBridge),
            None,
            None,
            Box::new(ListenerAdapter(Arc::clone(&listener))),
        )
        .expect("start_v2");
    client
        .verify_plaintext_workspace(ws_id.to_string())
        .expect("pin plaintext");

    let hello = call_uniffi(
        &client,
        "hello",
        json!({ "protocol": 1, "gen": 9, "workspaceId": ws_id }),
    );
    assert!(
        hello["supportedMethods"]
            .as_array()
            .unwrap()
            .contains(&json!("openSession"))
    );

    // 1. openSession on `sess-main` -> immediate `session` & `sessionSubscriptions` envelopes
    assert_eq!(
        call_uniffi(&client, "openSession", json!({ "sessionId": sid_main })),
        json!({})
    );

    let envs = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter().any(|e| {
            e.method == "session"
                && e.payload["sessionId"] == sid_main
                && e.payload["synced"] == true
        }) && all.iter().any(|e| e.method == "sessionSubscriptions")
    });

    let sess_env = envs
        .iter()
        .rev()
        .find(|e| e.method == "session" && e.payload["sessionId"] == sid_main)
        .expect("session envelope");
    assert_eq!(sess_env.generation, 9);
    assert_eq!(sess_env.workspace_id.as_deref(), Some(ws_id));
    let payload: SessionEventPayload =
        serde_json::from_value(sess_env.payload.clone()).expect("decode SessionEvent");
    assert!(payload.synced);
    let inner: SessionProjectionEnvelope =
        serde_json::from_str(&payload.session).expect("decode SessionProjectionEnvelope");
    assert_eq!(inner.status, "live");
    assert_eq!(inner.history_has_more, Some(true));
    assert_eq!(inner.awaiting_user_since, Some(1_765_800_123_000));
    assert_eq!(inner.usage.model_id.as_deref(), Some("claude-sonnet-4"));

    let asst = inner
        .entries
        .iter()
        .find(|e| e["id"] == "asst-44")
        .expect("assistant entry asst-44 present");
    assert_eq!(asst["userTurnId"], json!("u-44"));
    assert_eq!(asst["finished"], json!(false));
    assert_eq!(asst["items"][0]["type"], json!("thought"));
    assert_eq!(asst["items"][1]["text"], json!("Echo: running check..."));
    assert_eq!(asst["items"][2]["type"], json!("tool_call"));
    assert_eq!(asst["items"][2]["hasDetail"], json!(true));
    assert_eq!(asst["items"][2]["permission"]["pending"], json!(true));
    assert_eq!(
        asst["items"][2]["permission"]["requestId"],
        json!("perm-44")
    );

    // 2. loadOlderSession pages back to earlier turns (< turn 05)
    let count_before_page = inner.entries.len();
    assert_eq!(
        call_uniffi(
            &client,
            "loadOlderSession",
            json!({ "sessionId": sid_main })
        ),
        json!({})
    );
    let envs_after_older = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter().rev().any(|e| {
            e.method == "session"
                && e.payload["sessionId"] == sid_main
                && serde_json::from_str::<SessionProjectionEnvelope>(
                    e.payload["session"].as_str().unwrap_or("{}"),
                )
                .is_ok_and(|env| {
                    env.entries.len() > count_before_page && env.history_has_more == Some(false)
                })
        })
    });
    let older_sess_env = envs_after_older
        .iter()
        .rev()
        .find(|e| e.method == "session" && e.payload["sessionId"] == sid_main)
        .unwrap();
    let older_payload: SessionEventPayload =
        serde_json::from_value(older_sess_env.payload.clone()).unwrap();
    let older_inner: SessionProjectionEnvelope =
        serde_json::from_str(&older_payload.session).unwrap();
    assert!(older_inner.entries.iter().any(|e| e["id"] == "turn-01"));
    assert_eq!(older_inner.history_has_more, Some(false));

    // 3. itemDetail retrieves full tool_call output, rawInput, rawOutput, options
    let detail_val = call_uniffi(
        &client,
        "itemDetail",
        json!({
            "sessionId": sid_main,
            "entryId": "asst-44",
            "itemId": "tc-44"
        }),
    );
    let detail: ItemDetailResult =
        serde_json::from_value(detail_val).expect("decode ItemDetailResult");
    assert_eq!(detail.item_id, "tc-44");
    assert_eq!(detail.blocks.len(), 2);
    assert_eq!(
        detail.raw_output.as_ref().map(|d| &d.value["stdout"]),
        Some(&json!("Checking lody-client v0.1.0\nFull detail line"))
    );
    assert_eq!(detail.options.as_ref().map(Vec::len), Some(2));

    // 4. ensureSession + releaseReserve + closeSession + restoreSessions
    assert_eq!(
        call_uniffi(&client, "ensureSession", json!({ "sessionId": sid_bg })),
        json!({})
    );
    let envs_with_reserve = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter().any(|e| {
            e.method == "sessionSubscriptions"
                && e.payload["reserved"]
                    .as_array()
                    .is_some_and(|arr| arr.contains(&json!(sid_bg)))
        })
    });
    let sub_ev: SessionSubscriptionsEventPayload = serde_json::from_value(
        envs_with_reserve
            .iter()
            .rev()
            .find(|e| e.method == "sessionSubscriptions")
            .unwrap()
            .payload
            .clone(),
    )
    .unwrap();
    assert!(sub_ev.ids.contains(&sid_main.to_string()));
    assert!(sub_ev.ids.contains(&sid_bg.to_string()));

    assert_eq!(
        call_uniffi(&client, "releaseReserve", json!({ "sessionId": sid_bg })),
        json!({})
    );
    let envs_after_release = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter()
            .rev()
            .find(|e| e.method == "sessionSubscriptions")
            .is_some_and(|e| {
                !e.payload["reserved"]
                    .as_array()
                    .is_some_and(|arr| arr.contains(&json!(sid_bg)))
            })
    });
    assert!(
        envs_after_release
            .iter()
            .rev()
            .find(|e| e.method == "sessionSubscriptions")
            .unwrap()
            .payload["reserved"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    assert_eq!(call_uniffi(&client, "closeSession", json!({})), json!({}));

    assert_eq!(
        call_uniffi(
            &client,
            "restoreSessions",
            json!({
                "ids": [sid_main, sid_bg],
                "current": sid_main,
                "reserved": [sid_bg]
            }),
        ),
        json!({})
    );
    listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter()
            .rev()
            .find(|e| e.method == "sessionSubscriptions")
            .is_some_and(|e| {
                let ids = e.payload["ids"].as_array().unwrap();
                let res = e.payload["reserved"].as_array().unwrap();
                ids.contains(&json!(sid_main)) && res.contains(&json!(sid_bg))
            })
    });

    // 5. sessionLiveStatus with offline machine -> Unknown / machine_offline
    let live_res: SessionLiveStatusResult = serde_json::from_value(call_uniffi(
        &client,
        "sessionLiveStatus",
        json!({ "workspaceId": ws_id, "sessionId": sid_main }),
    ))
    .expect("decode SessionLiveStatusResult");
    assert_eq!(live_res.session_id, sid_main);
    assert_eq!(live_res.state, SessionLiveState::Unknown);
    assert_eq!(live_res.reason, Some(SessionLiveReason::MachineOffline));

    // 6. Verify unsupported non-mobile host methods remain strictly fail-closed
    for unsupported in [
        "androidEmulatorControl",
        "iosSimulatorControl",
        "decideProposal",
        "inspectProposal",
    ] {
        let err = client
            .runtime_call(unsupported.to_string(), "{}".to_string())
            .expect_err("unsupported host method must remain fail closed");
        assert!(
            matches!(err, MobileClientError::Failed { ref code, .. } if code == "unsupported_method"),
            "expected unsupported_method for {unsupported}, got {err:?}"
        );
    }

    client.stop().expect("stop client");
}

#[test]
fn real_repo_engine_live_roost_and_doc_streaming_and_background_cache() {
    let tokio_rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let dir = tempfile::tempdir().expect("tempdir");
    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    let ws_id = "ws-s2-stream";
    let sid_main = "sess-live";
    let sid_bg = "sess-bg-work";

    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with(
        &repo_dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            default_streams_url: None,
        },
    )
    .expect("open live engine");
    seed_s2_meta_and_sessions(&engine, ws_id, sid_main, sid_bg);

    let repo_client = {
        let _guard = tokio_rt.enter();
        engine.connect_in_process(ClientOptions::default())
    };
    let now_ms = 1_765_800_000_000u64;
    let clock = Arc::new(VirtualClock::new(now_ms));
    let control = Arc::new(StubControlBackend::new_local());
    let e2ee: Arc<dyn ClientE2eeEngine> = Arc::new(PlaintextStubE2eeEngine::new());
    let ws = WorkspaceId(ws_id.to_string());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");

    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        control.clone(),
        Arc::new(StubHostBridge),
        e2ee,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));

    let base_data_dir = dir.path().to_path_buf();
    tokio_rt.block_on(async move {
        let mut events_rx = runtime.subscribe_events().await.expect("subscribe");
        let cfg = ClientStartConfig {
            server_profile: control.profile().clone(),
            base_data_dir,
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: true,
        };
        runtime.start(cfg).await.expect("start");

        runtime
            .runtime_call(
                Some(&ws),
                "hello",
                json!({ "protocol": 1, "gen": 3, "workspaceId": ws_id }),
            )
            .await
            .expect("hello");

        // 1. Open `sess-bg-work` first (streaming), then switch to `sess-live` so `sess-bg-work` stays retained!
        runtime
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_bg }))
            .await
            .expect("open bg");
        runtime
            .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_main }))
            .await
            .expect("open main");

        async fn recv_matching<F>(
            rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
            mut pred: F,
        ) -> RuntimeEventEnvelope
        where
            F: FnMut(&RuntimeEventEnvelope) -> bool,
        {
            timeout(Duration::from_secs(3), async {
                loop {
                    match rx.recv().await {
                        Ok(ev) => {
                            if let ClientEventKind::Runtime { event_json } = ev.kind
                                && let Ok(env) =
                                    serde_json::from_str::<RuntimeEventEnvelope>(&event_json)
                                && pred(&env)
                            {
                                return env;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(e) => panic!("event bus closed: {e}"),
                    }
                }
            })
            .await
            .expect("timed out waiting for runtime event")
        }

        let initial_main = recv_matching(&mut events_rx, |env| {
            env.method == "session" && env.payload["sessionId"] == sid_main
        })
        .await;
        let init_payload: SessionEventPayload =
            serde_json::from_value(initial_main.payload.clone()).unwrap();
        let init_inner: SessionProjectionEnvelope =
            serde_json::from_str(&init_payload.session).unwrap();
        let initial_rev = init_inner.revision;

        // 2. Append live Roost turn (`Echo: streamed final answer`) + completion to `sess-live`
        let writer_seed = STANDARD.encode([7u8; 32]);
        let roost_main = RoomKey::new(RoomKind::RoostStream, format!("{ws_id}:sh:{sid_main}"));
        engine
            .execute(ClientRequest::RoostWriteBatch {
                namespace: ws_id.to_string(),
                room: roost_main,
                writer_seed_b64: writer_seed.clone(),
                writes: vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: json!({
                        "id": "asst-45",
                        "role": "assistant",
                        "userTurnId": "u-44",
                        "status": "complete",
                        "finished": true,
                        "items": [
                            { "type": "text", "text": "Echo: streamed final answer" }
                        ]
                    })
                    .to_string(),
                }],
                index_puts: Vec::new(),
                expected_event_cursor: None,
                expected_indexes: Vec::new(),
                receipt_checks: Vec::new(),
                commit_metadata: None,
                derived_indexes: None,
                exclusive: false,
                writer: None,
            })
            .expect("append streaming delta to main roost");

        let updated_main = recv_matching(&mut events_rx, |env| {
            env.method == "session"
                && env.payload["sessionId"] == sid_main
                && serde_json::from_str::<SessionProjectionEnvelope>(
                    env.payload["session"].as_str().unwrap_or("{}"),
                )
                .is_ok_and(|p| p.entries.iter().any(|e| e["id"] == "asst-45"))
        })
        .await;
        let upd_payload: SessionEventPayload =
            serde_json::from_value(updated_main.payload.clone()).unwrap();
        let upd_inner: SessionProjectionEnvelope =
            serde_json::from_str(&upd_payload.session).unwrap();
        assert!(upd_inner.revision > initial_rev);
        let asst_45 = upd_inner
            .entries
            .iter()
            .find(|e| e["id"] == "asst-45")
            .unwrap();
        assert_eq!(
            asst_45["items"][0]["text"],
            json!("Echo: streamed final answer")
        );
        assert_eq!(asst_45["finished"], json!(true));

        // 3. Append Roost update to background retained `sess-bg-work` -> emits `sessionCache`!
        let roost_bg = RoomKey::new(RoomKind::RoostStream, format!("{ws_id}:sh:{sid_bg}"));
        engine
            .execute(ClientRequest::RoostWriteBatch {
                namespace: ws_id.to_string(),
                room: roost_bg,
                writer_seed_b64: writer_seed,
                writes: vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: json!({
                        "id": "bg-2",
                        "role": "assistant",
                        "status": "complete",
                        "finished": true,
                        "items": [{ "type": "text", "text": "Echo: bg complete" }]
                    })
                    .to_string(),
                }],
                index_puts: Vec::new(),
                expected_event_cursor: None,
                expected_indexes: Vec::new(),
                receipt_checks: Vec::new(),
                commit_metadata: None,
                derived_indexes: None,
                exclusive: false,
                writer: None,
            })
            .expect("append bg roost update");

        let bg_cache_ev = recv_matching(&mut events_rx, |env| {
            env.method == "sessionCache"
                && env.payload["sessionId"] == sid_bg
                && serde_json::from_str::<SessionProjectionEnvelope>(
                    env.payload["session"].as_str().unwrap_or("{}"),
                )
                .is_ok_and(|p| p.entries.iter().any(|e| e["id"] == "bg-2"))
        })
        .await;
        let cache_payload: SessionCacheEventPayload =
            serde_json::from_value(bg_cache_ev.payload.clone()).unwrap();
        let cache_inner: SessionProjectionEnvelope =
            serde_json::from_str(cache_payload.session.as_deref().unwrap()).unwrap();
        assert!(cache_inner.entries.iter().any(|e| e["id"] == "bg-2"));

        // 4. Online machine presence -> Idle, then session running presence -> Busy/running!
        engine
            .execute(ClientRequest::EphemeralSet {
                namespace: ws_id.to_string(),
                room: RoomKey::meta(),
                channel: "presence".to_string(),
                key: "machine:m1:inst-1".to_string(),
                value: Some(wire_val(json!({
                    "kind": "machine",
                    "machineId": "m1",
                    "instanceId": "inst-1",
                    "updatedAt": now_ms as f64
                }))),
                connection_bound: false,
                ttl_ms: 90_000,
            })
            .expect("set machine presence");

        let _mach_ev = recv_matching(&mut events_rx, |env| {
            env.method == "machinePresence" && env.payload["onlineMachineIds"] == json!(["m1"])
        })
        .await;

        let idle_live: SessionLiveStatusResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sessionLiveStatus",
                    json!({ "workspaceId": ws_id, "sessionId": sid_main }),
                )
                .await
                .expect("idle sessionLiveStatus"),
        )
        .unwrap();
        assert_eq!(idle_live.state, SessionLiveState::Idle);
        assert_eq!(idle_live.source, Some(SessionLiveSource::Presence));

        // Now push live session ephemeral presence onto Meta room -> `sessionLiveStatus` reports busy running!
        engine
            .execute(ClientRequest::EphemeralSet {
                namespace: ws_id.to_string(),
                room: RoomKey::meta(),
                channel: "presence".to_string(),
                key: format!("session:{sid_main}"),
                value: Some(wire_val(json!({
                    "kind": "session",
                    "sessionId": sid_main,
                    "status": "running",
                    "updatedAt": now_ms as f64
                }))),
                connection_bound: false,
                ttl_ms: 90_000,
            })
            .expect("set session presence");

        let _pres_ev = recv_matching(&mut events_rx, |env| {
            env.method == "session"
                && env.payload["sessionId"] == sid_main
                && serde_json::from_str::<SessionProjectionEnvelope>(
                    env.payload["session"].as_str().unwrap_or("{}"),
                )
                .is_ok_and(|p| {
                    p.live_status
                        .as_ref()
                        .is_some_and(|l| l.status_type == "running")
                })
        })
        .await;

        let live: SessionLiveStatusResult = serde_json::from_value(
            runtime
                .runtime_call(
                    Some(&ws),
                    "sessionLiveStatus",
                    json!({ "workspaceId": ws_id, "sessionId": sid_main }),
                )
                .await
                .expect("sessionLiveStatus"),
        )
        .unwrap();
        assert_eq!(live.state, SessionLiveState::Busy);

        runtime.stop().await.expect("stop runtime");
    });
}
