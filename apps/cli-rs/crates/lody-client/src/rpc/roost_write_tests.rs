#![expect(clippy::disallowed_methods, reason = "test helper task")]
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
    RemoteHealthState, RemoteStatus, RepoError, RoomKey, RoomKind, RoomUploadFailure,
    RoomUploadFailureKind, RpcResult, ServerMessage, TxId, decode_json_body,
    encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use crate::ClientStartConfig;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::{ROOST_WRITER_OWNER, SIGN_MEMBER_TURN, turn_execution_content};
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
    owner_b64: String,
    refresh_calls: AtomicUsize,
}

impl ConfigurableE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            owner_b64: STANDARD.encode([0x42u8; 32]),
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
            ROOST_WRITER_OWNER => Ok(json!({ "ownerB64": self.owner_b64 })),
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
                if let Some(ws_id) = params.get("workspaceId").and_then(Value::as_str) {
                    let ws = WorkspaceId(ws_id.to_string());
                    let mut states = self.states.lock();
                    if matches!(states.get(&ws), Some(E2eeStateV2::AwaitingKeys { .. })) {
                        states.insert(ws.clone(), unlocked_state(&ws));
                    }
                }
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
    UnretiredPrimary,
    PendingOutbox,
    PausedWithUnrelatedBlockedRoom,
    WriteDenied403,
    Unauthorized401,
    Retrying5xx,
    ReceiveHalted,
    MissingKeyThenCatchup,
    UnrelatedRoomBlockedSeal,
    UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
    RemoteStatusError,
    RemoteStatusMissing,
    ProtectionBlockedEmptyNoRefresh,
    ProtectionBlockedEmptyAwaitingKeysThenHeals,
    UnattributedBlockedRooms,
    DirectProtectionBlockedUnknownKey,
    DirectCryptoAuthFailedWhileRetrying,
    /// The engine isolated the target room's upload while a sibling room is key-blocked.
    TargetUploadFailedPlusUnrelatedBlock(RoomUploadFailureKind),
    /// Only another room was refused; the target room uploaded.
    UnrelatedUploadRefused,
}

#[tokio::test]
async fn confirm_room_upload_bounded_classifies_outcomes_and_retries_e2ee_catchup() {
    let ws = WorkspaceId("ws-upload".to_string());
    let sid = SessionId("55555555-5555-4555-8555-555555555555".to_string());
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));

    async fn run_scenario(
        ws: &WorkspaceId,
        sid: &SessionId,
        roost_room: &RoomKey,
        scenario: WireSyncScenario,
        encrypted: bool,
        initial_e2ee_state: Option<E2eeStateV2>,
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
                    ClientRequest::RoostRead {
                        query: RoostQuery::IndexScan { .. },
                        ..
                    } => {
                        let mut rows = Vec::new();
                        if matches!(scenario_clone, WireSyncScenario::UnretiredPrimary) {
                            let record = json!({
                                "logical_turn_id": "rejected",
                                "physical_turn_id": "11".repeat(16),
                                "sealed_hash": "22".repeat(32),
                                "supersession_sealed": false
                            });
                            rows.push(json!({
                                "key_b64": STANDARD.encode(b"burn:rejected"),
                                "value_b64": STANDARD.encode(record.to_string()),
                            }));
                        }
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: serde_json::from_value(json!({"data":{"rows":rows}}))
                                    .unwrap(),
                            },
                        }
                    }
                    ClientRequest::SyncRooms { .. } => {
                        sync_calls += 1;
                        tx += 1;
                        match &scenario_clone {
                            WireSyncScenario::ConfirmedClean
                            | WireSyncScenario::UnretiredPrimary
                            | WireSyncScenario::PendingOutbox
                            | WireSyncScenario::Unauthorized401
                            | WireSyncScenario::Retrying5xx
                            | WireSyncScenario::UnrelatedRoomBlockedSeal
                            | WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied
                            | WireSyncScenario::RemoteStatusError
                            | WireSyncScenario::RemoteStatusMissing
                            | WireSyncScenario::ProtectionBlockedEmptyNoRefresh
                            | WireSyncScenario::ProtectionBlockedEmptyAwaitingKeysThenHeals => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 1,
                                        pulled_frames: 0,
                                        blocked_rooms: 0,
                                        receiving_held: false,
                                    },
                                }
                            }
                            WireSyncScenario::WriteDenied403
                            | WireSyncScenario::PausedWithUnrelatedBlockedRoom
                            | WireSyncScenario::UnattributedBlockedRooms => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(tx),
                                    pushed_frames: 0,
                                    pulled_frames: 0,
                                    blocked_rooms: 1,
                                    receiving_held: false,
                                },
                            },
                            WireSyncScenario::UnrelatedUploadRefused => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(tx),
                                    pushed_frames: 1,
                                    pulled_frames: 0,
                                    blocked_rooms: 1,
                                    receiving_held: false,
                                },
                            },
                            WireSyncScenario::TargetUploadFailedPlusUnrelatedBlock(_) => {
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::SyncReport {
                                        tx_id: TxId(tx),
                                        pushed_frames: 0,
                                        pulled_frames: 0,
                                        blocked_rooms: 2,
                                        receiving_held: false,
                                    },
                                }
                            }
                            WireSyncScenario::ReceiveHalted => ServerMessage::Err {
                                req_id,
                                error: RepoError::ReceiveHalted {
                                    namespace: ws_name.clone(),
                                },
                            },
                            WireSyncScenario::DirectProtectionBlockedUnknownKey => {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ProtectionBlocked {
                                        kind: ProtectFailureKind::UnknownKey,
                                        message: "missing epoch key".to_string(),
                                    },
                                }
                            }
                            WireSyncScenario::DirectCryptoAuthFailedWhileRetrying => {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::CryptoAuthFailed(
                                        "writer key auth failed".to_string(),
                                    ),
                                }
                            }
                            WireSyncScenario::MissingKeyThenCatchup => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::SyncReport {
                                    tx_id: TxId(tx),
                                    pushed_frames: if sync_calls >= 2 { 1 } else { 0 },
                                    pulled_frames: 0,
                                    blocked_rooms: if sync_calls >= 2 { 0 } else { 1 },
                                    receiving_held: false,
                                },
                            },
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => {
                        match &scenario_clone {
                            WireSyncScenario::RemoteStatusError => ServerMessage::Err {
                                req_id,
                                error: RepoError::Storage("remote status read failed".to_string()),
                            },
                            WireSyncScenario::RemoteStatusMissing => ServerMessage::Ok {
                                req_id,
                                data: RpcResult::RemoteStatusSnapshot {
                                    statuses: Vec::new(),
                                },
                            },
                            _ => {
                                let status = match &scenario_clone {
                                WireSyncScenario::ConfirmedClean
                                | WireSyncScenario::UnretiredPrimary
                                | WireSyncScenario::UnattributedBlockedRooms
                                | WireSyncScenario::DirectProtectionBlockedUnknownKey => {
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
                                        upload_failures: Vec::new(),
                                    }
                                }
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
                                    upload_failures: Vec::new(),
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
                                    upload_failures: Vec::new(),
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
                                    upload_failures: Vec::new(),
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
                                    upload_failures: Vec::new(),
                                },
                                WireSyncScenario::Retrying5xx
                                | WireSyncScenario::DirectCryptoAuthFailedWhileRetrying => {
                                    RemoteStatus {
                                        namespace: ws_name.clone(),
                                        remote_id: DEFAULT_REMOTE_ID.to_string(),
                                        paused: false,
                                        pending_outbox: 1,
                                        unsealed_outbox: 0,
                                        sealed_outbox: 1,
                                        health: RemoteHealthState::Retrying,
                                        last_error: Some("HTTP 503 retrying".to_string()),
                                        blocked_rooms: Vec::new(),
                                        upload_failures: Vec::new(),
                                    }
                                }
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
                                    upload_failures: Vec::new(),
                                },
                                WireSyncScenario::UnrelatedUploadRefused => RemoteStatus {
                                    namespace: ws_name.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 1,
                                    unsealed_outbox: 0,
                                    sealed_outbox: 0,
                                    health: RemoteHealthState::Current,
                                    last_error: None,
                                    blocked_rooms: Vec::new(),
                                    upload_failures: vec![RoomUploadFailure {
                                        room: RoomKey::meta(),
                                        kind: RoomUploadFailureKind::Forbidden,
                                        terminal: false,
                                        message: "injected failure".to_string(),
                                        failures: 1,
                                    }],
                                },
                                WireSyncScenario::TargetUploadFailedPlusUnrelatedBlock(kind) => RemoteStatus {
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
                                    upload_failures: vec![RoomUploadFailure {
                                        room: room_clone.clone(),
                                        kind: *kind,
                                        terminal: false,
                                        message: "injected failure".to_string(),
                                        failures: 1,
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
                                        last_error: Some(
                                            "HTTP 403 workspace write denied".to_string(),
                                        ),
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
                                        upload_failures: Vec::new(),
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
                                    upload_failures: Vec::new(),
                                },
                                WireSyncScenario::ProtectionBlockedEmptyNoRefresh => RemoteStatus {
                                    namespace: ws_name.clone(),
                                    remote_id: DEFAULT_REMOTE_ID.to_string(),
                                    paused: false,
                                    pending_outbox: 1,
                                    unsealed_outbox: 1,
                                    sealed_outbox: 0,
                                    health: RemoteHealthState::ProtectionBlocked,
                                    last_error: Some("protection blocked empty".to_string()),
                                    blocked_rooms: Vec::new(),
                                    upload_failures: Vec::new(),
                                },
                                WireSyncScenario::ProtectionBlockedEmptyAwaitingKeysThenHeals => {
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
                                            upload_failures: Vec::new(),
                                        }
                                    } else {
                                        RemoteStatus {
                                            namespace: ws_name.clone(),
                                            remote_id: DEFAULT_REMOTE_ID.to_string(),
                                            paused: false,
                                            pending_outbox: 1,
                                            unsealed_outbox: 1,
                                            sealed_outbox: 0,
                                            health: RemoteHealthState::ProtectionBlocked,
                                            last_error: Some("awaiting keys".to_string()),
                                            blocked_rooms: Vec::new(),
                                            upload_failures: Vec::new(),
                                        }
                                    }
                                }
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
                                            upload_failures: Vec::new(),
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
                                            upload_failures: Vec::new(),
                                        }
                                    }
                                }
                                WireSyncScenario::RemoteStatusError
                                | WireSyncScenario::RemoteStatusMissing => unreachable!(),
                            };
                                ServerMessage::Ok {
                                    req_id,
                                    data: RpcResult::RemoteStatusSnapshot {
                                        statuses: vec![status],
                                    },
                                }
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
                                receiving_held: false,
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
            e2ee.set_encrypted(ws, initial_e2ee_state.unwrap_or_else(|| unlocked_state(ws)));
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
        let target_rooms = session_roost_and_doc_rooms(ws, sid);
        let outcome =
            confirm_room_upload_bounded(&runtime, &ns, ws, sid, &target_rooms, true, 2_000).await;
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
        None,
    )
    .await;
    assert_eq!(confirmed, RoostUploadOutcome::Confirmed);

    let (held, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnretiredPrimary,
        false,
        None,
    )
    .await;
    assert!(matches!(held, RoostUploadOutcome::OfflineOrTimeout { .. }));

    let (pending, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PendingOutbox,
        false,
        None,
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
        None,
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
        None,
    )
    .await;
    assert!(
        matches!(unauth, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "HTTP 401 must be transient OfflineOrTimeout, never WriteBlocked: {unauth:?}"
    );

    let (retrying, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::Retrying5xx,
        true,
        None,
    )
    .await;
    assert!(
        matches!(retrying, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "Retrying health must fail closed as OfflineOrTimeout: {retrying:?}"
    );

    let (unrelated, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedSeal,
        true,
        None,
    )
    .await;
    assert_eq!(
        unrelated,
        RoostUploadOutcome::Confirmed,
        "unrelated room ProtectionBlocked must not block healthy session upload"
    );

    let (unrelated_refused, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedUploadRefused,
        true,
        None,
    )
    .await;
    assert_eq!(
        unrelated_refused,
        RoostUploadOutcome::Confirmed,
        "another room's refused upload must not hide that this one succeeded"
    );

    let (unrelated_plus_403, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnrelatedRoomBlockedPlusWorkspaceWriteDenied,
        true,
        None,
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

    let (target_refused, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::TargetUploadFailedPlusUnrelatedBlock(RoomUploadFailureKind::Forbidden),
        true,
        None,
    )
    .await;
    assert!(
        matches!(
            target_refused,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "a refused target upload must stay a 403 beside an unrelated blocked room: {target_refused:?}"
    );

    let (target_timed_out, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::TargetUploadFailedPlusUnrelatedBlock(RoomUploadFailureKind::Timeout),
        true,
        None,
    )
    .await;
    assert!(
        matches!(
            target_timed_out,
            RoostUploadOutcome::OfflineOrTimeout { .. }
        ),
        "a timed-out target upload must never be reported as confirmed: {target_timed_out:?}"
    );

    let (paused_other, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::PausedWithUnrelatedBlockedRoom,
        true,
        None,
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
        None,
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
        None,
    )
    .await;
    assert_eq!(healed, RoostUploadOutcome::Confirmed);
    assert_eq!(refreshes, 1, "expected exactly one e2eeRefresh retry");

    // Electron fail-closed checks (REQ-WRITE-22):
    let (status_err, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::RemoteStatusError,
        false,
        None,
    )
    .await;
    assert!(
        matches!(status_err, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "remote_status Err must fail closed as OfflineOrTimeout, never Confirmed: {status_err:?}"
    );

    let (status_missing, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::RemoteStatusMissing,
        false,
        None,
    )
    .await;
    assert_eq!(
        status_missing,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("remote_status_missing".to_string()),
        },
        "missing workspace remote_status must fail closed as OfflineOrTimeout"
    );

    let (prot_empty, prot_refreshes) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ProtectionBlockedEmptyNoRefresh,
        true,
        None,
    )
    .await;
    assert!(
        matches!(prot_empty, RoostUploadOutcome::OfflineOrTimeout { .. }),
        "ProtectionBlocked with empty blocked_rooms must fail closed: {prot_empty:?}"
    );
    assert_eq!(prot_refreshes, 0);

    let awaiting_keys = E2eeStateV2::AwaitingKeys {
        workspace_id: ws.clone(),
        epoch: Some(1),
    };
    let (prot_healed, prot_healed_refreshes) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::ProtectionBlockedEmptyAwaitingKeysThenHeals,
        true,
        Some(awaiting_keys),
    )
    .await;
    assert_eq!(prot_healed, RoostUploadOutcome::Confirmed);
    assert_eq!(
        prot_healed_refreshes, 1,
        "AwaitingKeys + ProtectionBlocked(empty) must trigger bounded 1x e2eeRefresh retry"
    );

    let (unattributed, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::UnattributedBlockedRooms,
        true,
        None,
    )
    .await;
    assert_eq!(
        unattributed,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("roost_upload_blocked_unattributed".to_string()),
        },
        "report.blocked_rooms > 0 with empty status.blocked_rooms must fail closed"
    );

    let (direct_unknown_key, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::DirectProtectionBlockedUnknownKey,
        true,
        None,
    )
    .await;
    assert!(
        matches!(
            direct_unknown_key,
            RoostUploadOutcome::OfflineOrTimeout { .. }
        ),
        "RepoError::ProtectionBlocked(UnknownKey) must map to OfflineOrTimeout, never false 403: {direct_unknown_key:?}"
    );

    let (crypto_auth_err, _) = run_scenario(
        &ws,
        &sid,
        &roost_room,
        WireSyncScenario::DirectCryptoAuthFailedWhileRetrying,
        true,
        None,
    )
    .await;
    assert!(
        matches!(
            crypto_auth_err,
            RoostUploadOutcome::WriteBlocked {
                http_status: Some(403),
                ..
            }
        ),
        "RepoError::CryptoAuthFailed must return WriteBlocked(403) even if remote_status is Retrying: {crypto_auth_err:?}"
    );

    // Plaintext stub engine must also provide a stable Roost owner across calls.
    let stub = PlaintextStubE2eeEngine::new();
    let s1 = stub
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("owner 1");
    let s2 = stub
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("owner 2");
    assert_eq!(s1["ownerB64"], s2["ownerB64"]);
    let owner = roost_owner_hex(s1["ownerB64"].as_str().expect("str")).expect("owner");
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
fn queue_edit_preserves_the_native_selection_and_new_uploads() {
    use crate::rpc::turns::plan_mq_mutation;

    let image =
        |id: &str| json!({"type":"image","imageId":id,"mimeType":"image/png","sizeBytes":128});
    let mq = vec![json!({"id":"row","acpSessionConfig":{"inputBlocks":[
        {"type":"text","text":"old"},image("one"),image("two")
    ]}})];
    let edit = |ids: &[&str], field: &str| {
        let raw = json!({"action":"save","sessionId":"s","itemId":"row","userId":"u","text":"new",
            "configChanged":false, "retainedIds":ids, (field):[image("added")]});
        let args = serde_json::from_value(raw).unwrap();
        plan_mq_mutation(&args, &mq, 1_000, &json!({"mq":mq}))
            .map(|(ops, ..)| ops[1]["value"]["inputBlocks"].clone())
    };
    let text = json!({"type":"text","text":"new"});
    assert_eq!(
        edit(&["kept:1", "kept:0"], "attachmentBlocks").unwrap(),
        json!([text, image("two"), image("one"), image("added")])
    );
    assert_eq!(
        edit(&["original:1"], "attachments").unwrap(),
        json!([text, image("two"), image("added")])
    );
    assert!(edit(&["original:1", "kept:1"], "attachmentBlocks").is_err());
    assert!(edit(&["kept:2"], "attachmentBlocks").is_err());
}

#[test]
fn plan_mq_save_strips_stale_agent_role_revision_and_snapshot_when_role_changes_or_clears() {
    use crate::rpc::turns::plan_mq_mutation;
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
        plan_mq_mutation(&params_clear, &base_mq, 1_000, &root).expect("clear role save");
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
    let (ops_change, _, _, _) =
        plan_mq_mutation(&params_change, &base_mq, 1_000, &root).expect("change role save");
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
        plan_mq_mutation(&params_same, &base_mq, 1_000, &root).expect("same role save");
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
        plan_mq_mutation(&params_keep, &dirty_mq, 1_000, &dirty_root).expect("dirty save");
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
        plan_mq_mutation(&params_nel, &dirty_mq, 1_000, &dirty_root).expect("nel save");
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
        plan_mq_mutation(&params_bom, &dirty_mq, 1_000, &dirty_root).expect("bom save");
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

    // 5 retained + 4 added = 9 images -> MUST fail with attachment_limit!
    let add_4_imgs: Vec<Value> = (0..4).map(|i| make_img(&format!("add-img-{i}"))).collect();
    let params_9_imgs: ManageMessageQueueParams = serde_json::from_value(json!({
        "action": "save",
        "workspaceId": "ws-1",
        "sessionId": "s-1",
        "itemId": "q-cap",
        "userId": "u-1",
        "text": "too many images",
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_4_imgs
    }))
    .expect("parse 9 imgs");
    let err_9_imgs = plan_mq_mutation(&params_9_imgs, &cap_mq, 1_000, &cap_root)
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
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_3_imgs
    }))
    .expect("parse 8 imgs");
    let (ops_8_imgs, _, _, _) = plan_mq_mutation(&params_8_imgs, &cap_mq, 1_000, &cap_root)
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
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_4_files
    }))
    .expect("parse 9 files");
    let err_9_files = plan_mq_mutation(&params_9_files, &file_cap_mq, 1_000, &file_cap_root)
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
    let err_bad_width = plan_mq_mutation(&params_bad_width, &cap_mq, 1_000, &cap_root)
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
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_4_imgs
    }))
    .expect("parse local 9 imgs");
    let err_local_9 = plan_mq_mutation(&params_local_9_imgs, &local_img_mq, 1_000, &local_img_root)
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
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_3_imgs
    }))
    .expect("parse local 8 imgs");
    plan_mq_mutation(&params_local_8_imgs, &local_img_mq, 1_000, &local_img_root)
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
        "retainedIds": retained_ids_5,
        "attachmentBlocks": add_4_files
    }))
    .expect("parse local 9 files");
    let err_local_9_files = plan_mq_mutation(
        &params_local_9_files,
        &local_file_mq,
        1_000,
        &local_file_root,
    )
    .expect_err("5 retained local_attachment(file) + 4 added file = 9 must fail");
    assert_eq!(err_local_9_files.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_local_9_files.message, "attachment_limit");
}

#[tokio::test]
async fn atomic_write_and_seal_roost_turn_extracts_sealed_hash_fresh_replay_and_halts() {
    use loro_repo_client::loro_repo_types::RoostUpdateRef;

    let ws = WorkspaceId("ws-sealed-hash-unit".to_string());
    let sid = SessionId("66666666-6666-4666-8666-666666666601".to_string());
    let expected_tid = "019000000000000000000000000000aa".to_string();
    let expected_hash_upper = "AB".repeat(32);
    let expected_hash_lower = expected_hash_upper.to_ascii_lowercase();

    async fn run_case(
        ws: &WorkspaceId,
        sid: &SessionId,
        replay: bool,
        halt_header: bool,
        expected_tid: &str,
        expected_hash: &str,
    ) -> PortResult<AtomicRoostWriteResult> {
        let (client_io, server_io) = duplex(64 * 1024);
        let ws_name = ws.0.clone();
        let tid = expected_tid.to_string();
        let hash = expected_hash.to_string();
        let srv = tokio::spawn(async move {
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
                let snap = |val: Value| ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: serde_json::from_value(val).expect("wire"),
                    },
                };
                let reply = match env.request {
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Headers { .. } => snap(json!({ "data": { "headers": [] } })),
                        RoostQuery::IndexRead { .. } => {
                            let tid_bytes = hex::decode(&tid).expect("hex tid");
                            snap(json!({
                                "data": {
                                    "values_b64": [STANDARD.encode(tid_bytes)],
                                }
                            }))
                        }
                        RoostQuery::Header { .. } => {
                            if halt_header {
                                ServerMessage::Err {
                                    req_id,
                                    error: RepoError::ReceiveHalted {
                                        namespace: ws_name.clone(),
                                    },
                                }
                            } else {
                                snap(json!({
                                    "data": {
                                        "status": "found",
                                        "header": {
                                            "turn_id": tid,
                                            "sealed": true,
                                            "sealed_hash": hash,
                                        }
                                    }
                                }))
                            }
                        }
                        _ => snap(json!({ "data": {} })),
                    },
                    ClientRequest::RoostWriteBatch { .. } => {
                        tx += 1;
                        let updates = if replay {
                            Vec::new()
                        } else {
                            vec![
                                RoostUpdateRef {
                                    turn_id_hex: tid.to_ascii_uppercase(),
                                    seq: 0,
                                },
                                RoostUpdateRef {
                                    turn_id_hex: tid.to_ascii_uppercase(),
                                    seq: 1,
                                },
                            ]
                        };
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::RoostBatch {
                                tx_id: TxId(tx),
                                updates,
                                before: "0".to_string(),
                                through: "1".to_string(),
                                metadata_attached: false,
                                derived_indexes_applied: false,
                                replayed: Vec::new(),
                                once_results: Vec::new(),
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
                                receiving_held: false,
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
        let ns = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
        let owner_b64 = STANDARD.encode([0x42u8; 32]);
        let key_b64 = roost_binding_key_b64("message", "u-1", "primary");
        let env = build_lody_message_envelope("u-1", "primary", &json!({ "id": "u-1" }));
        let res = atomic_write_and_seal_roost_turn(&ns, ws, sid, &owner_b64, &key_b64, &env).await;
        srv.abort();
        res
    }

    let fresh = run_case(&ws, &sid, false, false, &expected_tid, &expected_hash_upper)
        .await
        .expect("fresh write");
    assert!(!fresh.replayed);
    assert_eq!(fresh.turn_id_hex.as_deref(), Some(expected_tid.as_str()));
    assert_eq!(
        fresh.sealed_hash.as_deref(),
        Some(expected_hash_lower.as_str())
    );

    let replayed = run_case(&ws, &sid, true, false, &expected_tid, &expected_hash_upper)
        .await
        .expect("replayed write");
    assert!(replayed.replayed);
    assert_eq!(replayed.turn_id_hex.as_deref(), Some(expected_tid.as_str()));
    assert_eq!(
        replayed.sealed_hash.as_deref(),
        Some(expected_hash_lower.as_str())
    );

    let halted = run_case(&ws, &sid, false, true, &expected_tid, &expected_hash_upper)
        .await
        .expect("secondary Header ReceiveHalted after write_batch must not return Err/NotSent");
    assert!(!halted.replayed);
    assert_eq!(halted.turn_id_hex.as_deref(), Some(expected_tid.as_str()));
    assert_eq!(halted.sealed_hash, None);
}

#[tokio::test]
async fn publish_roost_latest_user_msg_cas_exhausts_8_retries_and_preserves_unknown_on_pull_fail() {
    use loro_repo_client::loro_repo_types::{FlockEntry, FlockKey, FlockReadPage, FlockStateEntry};

    let ws = WorkspaceId("ws-cas-unit".to_string());
    let sid = SessionId("66666666-6666-4666-8666-666666666602".to_string());
    let doc_id = session_doc_id(&sid);

    async fn run_cas(
        ws: &WorkspaceId,
        sid: &SessionId,
        doc_id: &str,
        always_conflict: bool,
        cur_latest: Option<&str>,
        cur_activity: u64,
        now_ms: u64,
    ) -> (PortResult<bool>, usize, Vec<Value>) {
        let (client_io, server_io) = duplex(64 * 1024);
        let ws_name = ws.0.clone();
        let doc_id_owned = doc_id.to_string();
        let cur_latest_owned = cur_latest.map(ToOwned::to_owned);
        let cas_attempts = Arc::new(AtomicUsize::new(0));
        let cas_attempts_srv = Arc::clone(&cas_attempts);
        let written_ops: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let written_ops_srv = Arc::clone(&written_ops);

        let srv = tokio::spawn(async move {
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
                let snap = |val: Value| ServerMessage::Ok {
                    req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: serde_json::from_value(val).expect("wire"),
                    },
                };
                let build_entries = || {
                    let fk = |parts: &[&str]| -> FlockKey {
                        serde_json::from_value(json!(parts)).expect("fk")
                    };
                    let mut entries = vec![
                        FlockEntry {
                            key: fk(&["e", &doc_id_owned]),
                            value: serde_json::from_value(json!(true)).expect("val"),
                        },
                        FlockEntry {
                            key: fk(&["m", &doc_id_owned, "lastUserActivityAt"]),
                            value: serde_json::from_value(json!(cur_activity)).expect("val"),
                        },
                    ];
                    if let Some(ref latest) = cur_latest_owned {
                        entries.push(FlockEntry {
                            key: fk(&["m", &doc_id_owned, "latestUserMsgId"]),
                            value: serde_json::from_value(json!(latest)).expect("val"),
                        });
                    }
                    entries
                };
                let reply = match env.request {
                    ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries: build_entries(),
                        },
                    },
                    ClientRequest::FlockScanPage { .. } => {
                        let entries: Vec<FlockStateEntry> = build_entries()
                            .into_iter()
                            .map(|e| FlockStateEntry {
                                key: e.key,
                                value: e.value,
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = entries.len();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                page: FlockReadPage {
                                    entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 0,
                                },
                            },
                        }
                    }
                    ClientRequest::FlockBatch { ops, .. } => {
                        cas_attempts_srv.fetch_add(1, Ordering::SeqCst);
                        if always_conflict {
                            tx += 1;
                            ServerMessage::Err {
                                req_id,
                                error: RepoError::PreconditionFailed {
                                    expected: TxId(tx - 1),
                                    actual: TxId(tx),
                                },
                            }
                        } else {
                            let ops_json = serde_json::to_value(&ops).expect("encode ops");
                            if let Some(arr) = ops_json.as_array() {
                                written_ops_srv.lock().extend(arr.iter().cloned());
                            }
                            tx += 1;
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::Ack {
                                    tx_id: TxId(tx),
                                    room_tx_id: TxId(tx),
                                    receiving_held: false,
                                },
                            }
                        }
                    }
                    ClientRequest::SyncRooms { .. } => ServerMessage::Err {
                        req_id,
                        error: RepoError::Protocol("HTTP 503 temporary outage".to_string()),
                    },
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Events { .. } => snap(json!({
                            "data": {
                                "events": [],
                                "next_cursor": "0",
                                "has_more": false,
                            }
                        })),
                        RoostQuery::IndexRead { keys } => {
                            let vals: Vec<Value> = keys.iter().map(|_| Value::Null).collect();
                            snap(json!({ "data": { "values_b64": vals } }))
                        }
                        RoostQuery::IndexScan { .. } => snap(json!({ "data": { "rows": [] } })),
                        _ => snap(json!({ "data": { "headers": [] } })),
                    },
                    ClientRequest::RoostCompareAndWriteIndex { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::RoostIndexCas {
                            tx_id: TxId(tx),
                            committed: true,
                        },
                    },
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
                                health: RemoteHealthState::Retrying,
                                last_error: Some("503".to_string()),
                                blocked_rooms: Vec::new(),
                                upload_failures: Vec::new(),
                            }],
                        },
                    },
                    _ => {
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                receiving_held: false,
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
        e2ee.set_plaintext(ws);
        let profile = test_profile(true);
        let runtime = LodyClientRuntime::new(
            repo_client.clone(),
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(now_ms)),
        );
        let dir = make_temp_dir("cas-wire");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        let ns = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
        let res = publish_roost_latest_user_msg_cas(
            &runtime,
            ws,
            &ns,
            sid,
            "u-1",
            Some("01900000000000000000000000000001"),
            now_ms,
            true,
            false,
            None,
        )
        .await;
        let attempts = cas_attempts.load(Ordering::SeqCst);
        let ops = written_ops.lock().clone();
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
        (res, attempts, ops)
    }

    // 1. 8 consecutive CAS conflicts -> Err(Conflict("session_meta_latest_user_msg_cas_conflict")).
    let (conflict_res, attempts, _) = run_cas(&ws, &sid, &doc_id, true, None, 1_000, 2_000).await;
    let err = conflict_res.expect_err("8 CAS retries exhausted must fail with Conflict");
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert_eq!(err.message, "session_meta_latest_user_msg_cas_conflict");
    assert_eq!(attempts, S3_S4_CAS_RETRIES);

    // 2. Remote pull fails when `cur_latest = "u-remote-only"` is missing locally -> MUST NOT
    //    overwrite `latestUserMsgId`, and `lastUserActivityAt` MUST stay monotonic `max(5000, 2000)`.
    let (pull_fail_res, _, ops) = run_cas(
        &ws,
        &sid,
        &doc_id,
        false,
        Some("u-remote-only"),
        5_000,
        2_000,
    )
    .await;
    assert!(
        !pull_fail_res.expect("CAS succeeds preserving pointer"),
        "failed pull of unknown cur_latest must preserve existing latestUserMsgId"
    );
    let ops_str = Value::Array(ops).to_string();
    assert!(
        !ops_str.contains("latestUserMsgId"),
        "must not write latestUserMsgId when pull failed to verify cur_latest: {ops_str}"
    );
    assert!(
        ops_str.contains("5000"),
        "lastUserActivityAt must keep monotonic max(5000, 2000): {ops_str}"
    );
}

/// Regression: `confirm_room_upload_bounded(..., remote_configured = false, ...)` MUST evaluate
/// `ReceiveHalted`, `Stopped`, `OfflineLocalOnly`, live E2EE custody, and `ReadOnlyRole` strictly
/// BEFORE `!runtime.remote_streams_configured()` so stopped/offline/read-only/halted states fail
/// closed instead of falsely returning `Confirmed`.
#[tokio::test]
async fn pr3b1_p1_1_confirm_room_upload_bounded_fails_closed_on_offline_stopped_readonly_and_halted()
 {
    let ws = WorkspaceId("ws-upload-local-gates".to_string());
    let sid = SessionId("sid-upload-local-gates".to_string());
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
    let target_rooms = [roost_room];
    let dir = make_temp_dir("upload-local-gates");

    let (client_io, _server_io) = duplex(16 * 1024);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ConfigurableE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    let runtime = LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::new(TestBackend {
            profile: test_profile(false),
        }),
        Arc::new(TestHostBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let ns = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());

    // 1. Stopped runtime (not started yet) -> fails closed (`client_stopped`), NOT Confirmed.
    let stopped =
        confirm_room_upload_bounded(&runtime, &ns, &ws, &sid, &target_rooms, false, 500).await;
    assert_eq!(
        stopped,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("client_stopped".to_string())
        }
    );

    // 2. OfflineLocalOnly runtime -> fails closed (`offline`), NOT Confirmed.
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(false),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline");
    let offline =
        confirm_room_upload_bounded(&runtime, &ns, &ws, &sid, &target_rooms, false, 500).await;
    assert_eq!(
        offline,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("offline".to_string())
        }
    );

    // 3. Running local-only writable runtime with ReadOnlyRole -> WriteBlocked(workspace_read_only).
    runtime.stop().await.expect("stop offline");
    runtime
        .start(ClientStartConfig {
            server_profile: test_profile(false),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start local-only");
    runtime.set_workspace_read_only_for(&ws, true);
    let ro = confirm_room_upload_bounded(&runtime, &ns, &ws, &sid, &target_rooms, false, 500).await;
    assert_eq!(
        ro,
        RoostUploadOutcome::WriteBlocked {
            reason: "workspace_read_only".to_string(),
            http_status: Some(403),
        }
    );

    // 4. ReceiveHalted outranks ReadOnlyRole and local-only -> Terminal(e2ee_upgrade_required).
    ns.set_receive_halted(true);
    let halted =
        confirm_room_upload_bounded(&runtime, &ns, &ws, &sid, &target_rooms, false, 500).await;
    assert_eq!(
        halted,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_upgrade_required".to_string()
        }
    );
    ns.set_receive_halted(false);

    // 5. Running local-only writable runtime with no remote configured -> Confirmed.
    runtime.set_workspace_read_only_for(&ws, false);
    let local_ok =
        confirm_room_upload_bounded(&runtime, &ns, &ws, &sid, &target_rooms, false, 500).await;
    assert_eq!(local_ok, RoostUploadOutcome::Confirmed);

    runtime.stop().await.expect("stop");
    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn roost_dispatch_turn_params_marks_human_origin_only_for_non_automation_turns() {
    let human = build_roost_dispatch_turn_params(
        "sess-1",
        "turn-1",
        "user-1",
        "2027-01-01T00:00:00.000Z",
        &json!({ "prompt": "hi" }),
        None,
    );
    assert_eq!(human["inputOrigin"], json!("human"));

    let automated = build_roost_dispatch_turn_params(
        "sess-1",
        "turn-2",
        "user-1",
        "2027-01-01T00:00:00.000Z",
        &json!({ "prompt": "auto", "_lodyAutomation": { "id": "a1" } }),
        None,
    );
    assert!(automated.get("inputOrigin").is_none());

    let background = build_roost_dispatch_turn_params(
        "sess-1",
        "turn-3",
        "user-1",
        "2027-01-01T00:00:00.000Z",
        &json!({ "prompt": "bg" }),
        Some("bg-task-1"),
    );
    assert!(background.get("inputOrigin").is_none());
}
