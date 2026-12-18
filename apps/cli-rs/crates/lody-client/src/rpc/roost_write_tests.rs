use super::*;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, BlockedRoomStatus, ClientEnvelope, ClientRequest, ProtectFailureKind,
    RemoteHealthState, RemoteStatus, RepoError, RoomKey, RoomKind, RpcResult, ServerMessage, TxId,
    decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use crate::ClientStartConfig;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::{ROOST_WRITER_SEED, SIGN_MEMBER_TURN, turn_execution_content};
use crate::host_bridge::ClientHostBridge;
use crate::port::LodyClientPort;
use crate::rooms::{DEFAULT_REMOTE_ID, session_roost_id};
use crate::rpc::roost_access::assert_roost_write_allowed;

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
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-1".to_string())))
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
        Ok(Some("tok-test".to_string()))
    }
}

struct ConfigurableE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    writer_seed_b64: String,
    refresh_calls: AtomicUsize,
}

impl ConfigurableE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            writer_seed_b64: STANDARD.encode([0x42u8; 32]),
            refresh_calls: AtomicUsize::new(0),
        }
    }

    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
        self.states.lock().insert(
            ws.clone(),
            E2eeStateV2::Plaintext {
                workspace_id: ws.clone(),
            },
        );
    }

    fn set_encrypted(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.modes.lock().insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        );
        self.states.lock().insert(ws.clone(), state);
    }

    fn refresh_count(&self) -> usize {
        self.refresh_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ClientE2eeEngine for ConfigurableE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.lock().get(workspace_id).cloned())
    }

    async fn seal_outbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        ciphertext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(ciphertext.to_vec())
    }

    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            ROOST_WRITER_SEED => Ok(json!({ "seedB64": self.writer_seed_b64 })),
            SIGN_MEMBER_TURN => {
                let ws = WorkspaceId(
                    params["workspaceId"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                );
                let sid = params["sessionId"].as_str().unwrap_or_default();
                let mid = params["messageId"].as_str().unwrap_or_default();
                let target = params["targetMachineId"].as_str().unwrap_or_default();
                let canon = turn_execution_content(&params["inputConfig"])?;
                Ok(json!({
                    "e2eeIntent": format!("sig:{}:{}:{}:{}:{}", ws.0, target, sid, mid, canon),
                }))
            }
            "e2eeRefresh" => {
                self.refresh_calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({ "ok": true }))
            }
            _ => Err(PortError::capability_unavailable("e2ee_engine")),
        }
    }
}

fn unlocked_state(ws: &WorkspaceId) -> E2eeStateV2 {
    E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    }
}

fn test_profile(with_streams_url: bool) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-roost-write-test".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: with_streams_url.then(|| "https://streams.lody.ai".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let id = crate::util::random_uuid_v4().expect("uuid");
    let dir = std::env::temp_dir().join(format!("lody-roost-write-test-{label}-{id}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[derive(Clone)]
enum WireSyncScenario {
    ConfirmedClean,
    PendingOutbox,
    PausedWithUnrelatedBlockedRoom,
    WriteDenied403,
    Unauthorized401,
    ReceiveHalted,
    MissingKeyThenCatchup,
    UnrelatedRoomBlockedSeal,
    UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
}

#[tokio::test]
async fn sync_roost_upload_bounded_classifies_outcomes_and_retries_e2ee_catchup() {
    let ws = WorkspaceId("ws-upload".to_string());
    let sid = SessionId("55555555-5555-4555-8555-555555555555".to_string());
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));

    async fn run_scenario(
        ws: &WorkspaceId,
        sid: &SessionId,
        roost_room: &RoomKey,
        scenario: WireSyncScenario,
        encrypted: bool,
    ) -> (RoostUploadOutcome, usize) {
        let (client_io, server_io) = duplex(64 * 1024);
        let ws_name = ws.0.clone();
        let room_clone = roost_room.clone();
        let scenario_clone = scenario.clone();

        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut sync_calls = 0usize;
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
                    ClientRequest::SyncRooms { .. } => {
                        sync_calls += 1;
                        tx += 1;
                        match &scenario_clone {
                            WireSyncScenario::ConfirmedClean
                            | WireSyncScenario::PendingOutbox
                            | WireSyncScenario::Unauthorized401
                            | WireSyncScenario::UnrelatedRoomBlockedSeal
                            | WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 1,
                                        pulled_frames: 0,
                                        blocked_rooms: 0,
                                    },
                                }
                            }
                            WireSyncScenario::WriteDenied403
                            | WireSyncScenario::PausedWithUnrelatedBlockedRoom => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 0,
                                        pulled_frames: 0,
                                        blocked_rooms: 1,
                                    },
                                }
                            }
                            WireSyncScenario::ReceiveHalted => ServerMessage::Err {
                                req_id,
                                error: RepoError::ReceiveHalted {
                                    namespace: ws_name.clone(),
                                },
                            },
                            WireSyncScenario::MissingKeyThenCatchup => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(tx),
                                    pushed_frames: if sync_calls >= 2 { 1 } else { 0 },
                                    pulled_frames: 0,
                                    blocked_rooms: if sync_calls >= 2 { 0 } else { 1 },
                                },
                            },
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => {
                        let status = match &scenario_clone {
                            WireSyncScenario::ConfirmedClean => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 0,
                                unsealed_outbox: 0,
                                sealed_outbox: 0,
                                health: RemoteHealthState::Current,
                                last_error: None,
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::PendingOutbox => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 2,
                                unsealed_outbox: 0,
                                sealed_outbox: 2,
                                health: RemoteHealthState::Idle,
                                last_error: Some("offline_paused".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::PausedWithUnrelatedBlockedRoom => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::Paused,
                                last_error: Some("key rotation drain".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: RoomKey::new(
                                        RoomKind::RoostStream,
                                        format!("{ws_name}:sh:other-session"),
                                    ),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::UnknownKey,
                                    message: "other session key pending".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::WriteDenied403 => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::WriteDenied,
                                last_error: Some("HTTP 403 Forbidden".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: room_clone.clone(),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::Unauthorized,
                                    message: "HTTP 403 write denied".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::Unauthorized401 => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::AuthRequired,
                                last_error: Some("HTTP 401 unauthorized".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::UnrelatedRoomBlockedSeal => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: false,
                                pending_outbox: 1,
                                unsealed_outbox: 1,
                                sealed_outbox: 0,
                                health: RemoteHealthState::ProtectionBlocked,
                                last_error: Some("other session missing seal key".to_string()),
                                blocked_rooms: vec![BlockedRoomStatus {
                                    room: RoomKey::new(
                                        RoomKind::RoostStream,
                                        format!("{ws_name}:sh:other-session"),
                                    ),
                                    direction: BlockedDirection::Seal,
                                    writer: None,
                                    kind: ProtectFailureKind::UnknownKey,
                                    message: "other session key pending".to_string(),
                                    open_failures: 0,
                                }],
                            },
                            WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied => {
                                RemoteStatus {
                                    namespace: ws_name.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 1,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 1,
                                    health: RemoteHealthState::WriteDenied,
                                    last_error: Some("HTTP 403 workspace write denied".to_string()),
                                    blocked_rooms: vec![BlockedRoomStatus {
                                        room: RoomKey::new(
                                            RoomKind::RoostStream,
                                            format!("{ws_name}:sh:other-session"),
                                        ),
                                        direction: BlockedDirection::Open,
                                        writer: None,
                                        kind: ProtectFailureKind::UnknownKey,
                                        message: "other session key pending".to_string(),
                                        open_failures: 1,
                                    }],
                                }
                            }
                            WireSyncScenario::ReceiveHalted => RemoteStatus {
                                namespace: ws_name.clone(),
                                remote_id: DEFAULT_REMOTE_ID.to_string(),
                                paused: true,
                                pending_outbox: 1,
                                unsealed_outbox: 0,
                                sealed_outbox: 1,
                                health: RemoteHealthState::Retrying,
                                last_error: Some("receive_halted".to_string()),
                                blocked_rooms: Vec::new(),
                            },
                            WireSyncScenario::MissingKeyThenCatchup => {
                                if sync_calls >= 2 {
                                    RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 0,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 0,
                                        health: RemoteHealthState::Current,
                                        last_error: None,
                                        blocked_rooms: Vec::new(),
                                    }
                                } else {
                                    RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 1,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 1,
                                        health: RemoteHealthState::ProtectionBlocked,
                                        last_error: Some(
                                            "missing read key for epoch 2".to_string(),
                                        ),
                                        blocked_rooms: vec![BlockedRoomStatus {
                                            room: room_clone.clone(),
                                            direction: BlockedDirection::Open,
                                            writer: None,
                                            kind: ProtectFailureKind::UnknownKey,
                                            message: "missing read key".to_string(),
                                            open_failures: 1,
                                        }],
                                    }
                                }
                            }
                        };
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RemoteStatusSnapshot {
                                statuses: vec![status],
                            },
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
        let e2ee = Arc::new(ConfigurableE2eeEngine::new());
        if encrypted {
            e2ee.set_encrypted(ws, unlocked_state(ws));
        } else {
            e2ee.set_plaintext(ws);
        }
        let profile = test_profile(true);
        let runtime = LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        );
        let dir = make_temp_dir("upload-wire");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start wire runtime");
        let ns = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
        let outcome = sync_roost_upload_bounded(&runtime, &ns, ws, sid, true, 2_000, false).await;
        let refreshes = e2ee.refresh_count();
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
        (outcome, refreshes)
    }

    let (confirmed, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ConfirmedClean,
        false,
    )
    .await;
    assert_eq!(confirmed, RoostUploadOutcome::Confirmed);

    let (pending, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PendingOutbox,
        false,
    )
    .await;
    assert!(
        matches!(pending, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "paused remote with pending_outbox must not report Confirmed: {pending:?}"
    );

    let (denied, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::WriteDenied403,
        false,
    )
    .await;
    assert!(
        matches!(
            denied,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "expected WriteBlocked(403), got {denied:?}"
    );

    let (unauth, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::Unauthorized401,
        true,
    )
    .await;
    assert!(
        matches!(unauth, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "HTTP 401 must be transient OfflineOrTimeout, never WriteBlocked: {unauth:?}"
    );

    let (unrelated, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedSeal,
        true,
    )
    .await;
    assert_eq!(
        unrelated,
        RoostUploadOutcome::Confirmed,
        "unrelated room ProtectionBlocked must not block healthy session upload"
    );

    let (unrelated_plus_403, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
        true,
    )
    .await;
    assert!(
        matches!(
            unrelated_plus_403,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "workspace-wide WriteDenied must not be masked by an unrelated blocked room: {unrelated_plus_403:?}"
    );

    let (paused_other, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PausedWithUnrelatedBlockedRoom,
        true,
    )
    .await;
    assert!(
        matches!(paused_other, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "paused remote (`health == Paused`) with unrelated blocked room must be OfflineOrTimeout, never WriteBlocked: {paused_other:?}"
    );

    let (halted, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ReceiveHalted,
        true,
    )
    .await;
    assert_eq!(
        halted,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_upgrade_required".to_string(),
        }
    );

    let (healed, refreshes) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::MissingKeyThenCatchup,
        true,
    )
    .await;
    assert_eq!(healed, RoostUploadOutcome::Confirmed);
    assert_eq!(refreshes, 1, "expected exactly one e2eeRefresh retry");

    // Plaintext stub engine must also provide a stable Roost writer seed across calls.
    let stub = PlaintextStubE2eeEngine::new();
    let s1 = stub
        .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
        .await
        .expect("seed 1");
    let s2 = stub
        .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
        .await
        .expect("seed 2");
    assert_eq!(s1["seedB64"], s2["seedB64"]);
    let owner = derive_owner_hex_from_seed(s1["seedB64"].as_str().expect("str")).expect("owner");
    assert_eq!(owner.len(), 64);
}

#[tokio::test]
async fn assert_roost_write_allowed_fails_closed_when_machine_metadata_missing() {
    let (client_io, server_io) = duplex(1024);
    drop(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    let ws = WorkspaceId("ws-missing-machine".to_string());
    e2ee.set_plaintext(&ws);
    let profile = test_profile(false);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = make_temp_dir("missing-machine");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let unknown_meta = BTreeMap::from([
        ("historyBackend".to_string(), json!("roost")),
        ("machineId".to_string(), json!("m-nonexistent")),
    ]);
    let missing_err = assert_roost_write_allowed(&runtime, &ws, &unknown_meta, Some(&[]))
        .await
        .expect_err("missing machine metadata must fail closed");
    assert_eq!(missing_err.kind, PortErrorKind::CapabilityUnavailable);
    assert_eq!(missing_err.message, "roost_input_unsupported");

    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn plan_mq_save_strips_stale_agent_role_revision_and_snapshot_when_role_changes_or_clears() {
    use crate::rpc::turns::{SaveExtras, plan_mq_mutation};
    use lody_mobile_projection::ManageMessageQueueParams;

    let base_mq = vec![json!({
        "id": "q-1",
        "task": "old task",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "old task",
            "inputBlocks": [{ "type": "text", "text": "old task" }],
            "agentRoleId": "role-old",
            "agentRoleRevision": 4,
            "agentRoleSnapshot": {
                "id": "role-old",
                "revision": 4,
                "name": "Old Role",
                "emoji": "🤖"
            }
        }
    })];
    let root = json!({ "mq": base_mq });
    let extras = SaveExtras::default();

    let params_clear: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-1",
        "userId": "u-1",
        "text": "updated task",
        "agentRoleId": { "value": null }
    }))
    .expect("parse clear save params");
    let (ops_clear, _, _, _) =
        plan_mq_mutation(&params_clear, &extras, &base_mq, 1_000, &root).expect("clear role save");
    let cleared_cfg = &ops_clear[1]["value"];
    assert_eq!(cleared_cfg["agentRoleId"], Value::Null);
    assert!(cleared_cfg.get("agentRoleRevision").is_none());
    assert!(cleared_cfg.get("agentRoleSnapshot").is_none());

    let params_change: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-1",
        "userId": "u-1",
        "text": "updated task",
        "agentRoleId": "role-new"
    }))
    .expect("parse change save params");
    let (ops_change, _, _, _) = plan_mq_mutation(&params_change, &extras, &base_mq, 1_000, &root)
        .expect("change role save");
    let changed_cfg = &ops_change[1]["value"];
    assert_eq!(changed_cfg["agentRoleId"], json!("role-new"));
    assert!(changed_cfg.get("agentRoleRevision").is_none());
    assert!(changed_cfg.get("agentRoleSnapshot").is_none());

    let params_same: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-1",
        "userId": "u-1",
        "text": "updated task",
        "agentRoleId": "role-old"
    }))
    .expect("parse same save params");
    let (ops_same, _, _, _) =
        plan_mq_mutation(&params_same, &extras, &base_mq, 1_000, &root).expect("same role save");
    let same_cfg = &ops_same[1]["value"];
    assert_eq!(same_cfg["agentRoleId"], json!("role-old"));
    assert_eq!(same_cfg["agentRoleRevision"], json!(4));
    assert_eq!(same_cfg["agentRoleSnapshot"]["id"], json!("role-old"));

    // C2-1b, C4-10, C4-11: retained attachments strip optional null keys, configOptionValues
    // strips "$cid", orphan revision/snapshot cleared when agentRoleId is already null,
    // and js_trim preserves U+0085 NEL while clearing U+FEFF BOM.
    let dirty_mq = vec![json!({
        "id": "q-dirty",
        "task": "dirty task",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "dirty task",
            "agentRoleId": null,
            "agentRoleRevision": 9,
            "agentRoleSnapshot": { "id": "orphan", "revision": 9, "name": "Orphan", "emoji": "!" },
            "configOptionValues": { "$cid": "loro:cid:1" },
            "inputBlocks": [
                { "type": "text", "text": "dirty task" },
                {
                    "type": "image",
                    "imageId": "img-ret",
                    "mimeType": "image/png",
                    "sizeBytes": 128,
                    "fileName": null,
                    "width": null,
                    "height": null,
                    "machineId": null
                },
                {
                    "type": "file",
                    "fileId": "file-ret",
                    "fileName": "a.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 0,
                    "sha256": "abc",
                    "textPreview": false,
                    "transport": "r2",
                    "uploadedAt": 1_700_000_000,
                    "machineId": null,
                    "sourcePath": null
                }
            ]
        }
    })];
    let dirty_root = json!({ "mq": dirty_mq });
    let params_keep: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-dirty",
        "userId": "u-1",
        "text": "updated dirty task"
    }))
    .expect("parse dirty save");
    let (ops_dirty, _, _, _) =
        plan_mq_mutation(&params_keep, &extras, &dirty_mq, 1_000, &dirty_root).expect("dirty save");
    let clean_cfg = &ops_dirty[1]["value"];
    assert!(
        clean_cfg.get("configOptionValues").is_none(),
        "$cid-only configOptionValues omitted"
    );
    assert!(
        clean_cfg.get("agentRoleRevision").is_none(),
        "orphan revision cleared when role is null"
    );
    assert!(
        clean_cfg.get("agentRoleSnapshot").is_none(),
        "orphan snapshot cleared when role is null"
    );
    let blocks = clean_cfg["inputBlocks"].as_array().unwrap();
    let ret_img = blocks.iter().find(|b| b["type"] == "image").unwrap();
    for k in ["fileName", "width", "height", "machineId"] {
        assert!(ret_img.get(k).is_none(), "retained image null {k} stripped");
    }
    let ret_file = blocks.iter().find(|b| b["type"] == "file").unwrap();
    for k in ["machineId", "sourcePath"] {
        assert!(ret_file.get(k).is_none(), "retained file null {k} stripped");
    }

    let params_nel: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-dirty",
        "userId": "u-1",
        "text": "nel role",
        "agentRoleId": "\u{0085}"
    }))
    .expect("parse nel role");
    let (ops_nel, _, _, _) =
        plan_mq_mutation(&params_nel, &extras, &dirty_mq, 1_000, &dirty_root).expect("nel save");
    assert_eq!(ops_nel[1]["value"]["agentRoleId"], json!("\u{0085}"));

    let params_bom: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-dirty",
        "userId": "u-1",
        "text": "bom role",
        "agentRoleId": "\u{FEFF}"
    }))
    .expect("parse bom role");
    let (ops_bom, _, _, _) =
        plan_mq_mutation(&params_bom, &extras, &dirty_mq, 1_000, &dirty_root).expect("bom save");
    assert_eq!(ops_bom[1]["value"]["agentRoleId"], Value::Null);

    // P1-4: plan_mq_mutation(Save) MUST enforce combined 8-image / 8-file / 16-total caps across
    // retained + newly added attachments AND reject invalid newly added attachments.
    let make_img = |id: &str| {
        json!({
            "type": "image",
            "imageId": id,
            "mimeType": "image/png",
            "sizeBytes": 128
        })
    };
    let make_file = |id: &str| {
        json!({
            "type": "file",
            "fileId": id,
            "fileName": format!("{id}.txt"),
            "mimeType": "text/plain",
            "sizeBytes": 64,
            "sha256": "abc",
            "textPreview": true,
            "transport": "r2",
            "uploadedAt": 1_700_000_000
        })
    };
    let retained_5_imgs: Vec<Value> = (0..5).map(|i| make_img(&format!("ret-img-{i}"))).collect();
    let cap_mq = vec![json!({
        "id": "q-cap",
        "task": "cap task",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "cap task",
            "inputBlocks": retained_5_imgs
        }
    })];
    let cap_root = json!({ "mq": cap_mq });
    let retained_ids_5: Vec<String> = (0..5).map(|i| format!("original:{i}")).collect();
    let save_extras_5: SaveExtras =
        serde_json::from_value(json!({ "retainedIds": retained_ids_5 })).expect("parse SaveExtras");

    // 5 retained + 4 added = 9 images -> MUST fail with attachment_limit!
    let add_4_imgs: Vec<Value> = (0..4).map(|i| make_img(&format!("add-img-{i}"))).collect();
    let params_9_imgs: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-cap",
        "userId": "u-1",
        "text": "too many images",
        "attachmentBlocks": add_4_imgs
    }))
    .expect("parse 9 imgs");
    let err_9_imgs = plan_mq_mutation(&params_9_imgs, &save_extras_5, &cap_mq, 1_000, &cap_root)
        .expect_err("5 retained + 4 added = 9 images must be rejected");
    assert_eq!(err_9_imgs.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_9_imgs.message, "attachment_limit");

    // 5 retained + 3 added = 8 images -> MUST succeed!
    let add_3_imgs: Vec<Value> = (0..3).map(|i| make_img(&format!("add-img-{i}"))).collect();
    let params_8_imgs: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-cap",
        "userId": "u-1",
        "text": "exact cap images",
        "attachmentBlocks": add_3_imgs
    }))
    .expect("parse 8 imgs");
    let (ops_8_imgs, _, _, _) =
        plan_mq_mutation(&params_8_imgs, &save_extras_5, &cap_mq, 1_000, &cap_root)
            .expect("5 retained + 3 added = 8 images must succeed");
    assert_eq!(
        ops_8_imgs[1]["value"]["inputBlocks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|b| b["type"] == "image")
            .count(),
        8
    );

    // 5 retained files + 4 added files = 9 files -> MUST fail with attachment_limit!
    let retained_5_files: Vec<Value> = (0..5)
        .map(|i| make_file(&format!("ret-file-{i}")))
        .collect();
    let file_cap_mq = vec![json!({
        "id": "q-fcap",
        "task": "file cap",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "file cap",
            "inputBlocks": retained_5_files
        }
    })];
    let file_cap_root = json!({ "mq": file_cap_mq });
    let add_4_files: Vec<Value> = (0..4)
        .map(|i| make_file(&format!("add-file-{i}")))
        .collect();
    let params_9_files: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-fcap",
        "userId": "u-1",
        "text": "too many files",
        "attachmentBlocks": add_4_files
    }))
    .expect("parse 9 files");
    let err_9_files = plan_mq_mutation(
        &params_9_files,
        &save_extras_5,
        &file_cap_mq,
        1_000,
        &file_cap_root,
    )
    .expect_err("5 retained + 4 added = 9 files must be rejected");
    assert_eq!(err_9_files.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_9_files.message, "attachment_limit");

    // Counterexample A via plan_mq_mutation(Save): newly added image with width: 0 MUST fail!
    let params_bad_width: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-cap",
        "userId": "u-1",
        "text": "Look at screenshot",
        "attachmentBlocks": [{
            "type": "image",
            "imageId": "img-w0",
            "mimeType": "image/png",
            "sizeBytes": 128,
            "width": 0,
            "height": 0
        }]
    }))
    .expect("parse bad width");
    let err_bad_width = plan_mq_mutation(&params_bad_width, &extras, &cap_mq, 1_000, &cap_root)
        .expect_err("width: 0 image must be rejected on Save");
    assert_eq!(err_bad_width.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_bad_width.message, "invalid_attachment");

    // Round-5 P1: retained desktop `local_attachment` blocks MUST count toward the 8-image and
    // 8-file caps in `plan_mq_mutation(Save)` (matching `SessionInputBlocksSchema:417-420`).
    let retained_5_local_imgs: Vec<Value> = (0..5)
        .map(|i| {
            json!({
                "type": "local_attachment",
                "machineId": "m-1",
                "path": format!("/tmp/local-img-{i}.png"),
                "kind": "image",
                "fileName": format!("local-img-{i}.png"),
                "mimeType": "image/png",
                "sizeBytes": 128
            })
        })
        .collect();
    let local_img_mq = vec![json!({
        "id": "q-local-img",
        "task": "local img task",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "local img task",
            "inputBlocks": retained_5_local_imgs
        }
    })];
    let local_img_root = json!({ "mq": local_img_mq });
    let params_local_9_imgs: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-local-img",
        "userId": "u-1",
        "text": "5 local imgs + 4 added imgs",
        "attachmentBlocks": add_4_imgs
    }))
    .expect("parse local 9 imgs");
    let err_local_9 = plan_mq_mutation(
        &params_local_9_imgs,
        &save_extras_5,
        &local_img_mq,
        1_000,
        &local_img_root,
    )
    .expect_err("5 retained local_attachment(image) + 4 added image = 9 must fail");
    assert_eq!(err_local_9.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_local_9.message, "attachment_limit");

    let params_local_8_imgs: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-local-img",
        "userId": "u-1",
        "text": "5 local imgs + 3 added imgs",
        "attachmentBlocks": add_3_imgs
    }))
    .expect("parse local 8 imgs");
    plan_mq_mutation(
        &params_local_8_imgs,
        &save_extras_5,
        &local_img_mq,
        1_000,
        &local_img_root,
    )
    .expect("5 retained local_attachment(image) + 3 added image = 8 must succeed");

    let retained_5_local_files: Vec<Value> = (0..5)
        .map(|i| {
            json!({
                "type": "local_attachment",
                "machineId": "m-1",
                "path": format!("/tmp/local-file-{i}.txt"),
                "kind": "file",
                "fileName": format!("local-file-{i}.txt"),
                "mimeType": "text/plain",
                "sizeBytes": 64
            })
        })
        .collect();
    let local_file_mq = vec![json!({
        "id": "q-local-file",
        "task": "local file task",
        "acpSessionConfig": {
            "cliType": "builtin",
            "agentType": "claude-code",
            "prompt": "local file task",
            "inputBlocks": retained_5_local_files
        }
    })];
    let local_file_root = json!({ "mq": local_file_mq });
    let params_local_9_files: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-local-file",
        "userId": "u-1",
        "text": "5 local files + 4 added files",
        "attachmentBlocks": add_4_files
    }))
    .expect("parse local 9 files");
    let err_local_9_files = plan_mq_mutation(
        &params_local_9_files,
        &save_extras_5,
        &local_file_mq,
        1_000,
        &local_file_root,
    )
    .expect_err("5 retained local_attachment(file) + 4 added file = 9 must fail");
    assert_eq!(err_local_9_files.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_local_9_files.message, "attachment_limit");
}
