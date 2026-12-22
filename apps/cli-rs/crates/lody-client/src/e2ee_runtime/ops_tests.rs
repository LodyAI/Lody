use super::super::pairing::MachineOfferLifecycle;
use super::*;
use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
use async_trait::async_trait;
use lody_core::e2ee::machine_pairing::{
    LocalE2eePrepareResponseV2, MachineKeyProtection, remote_machine_claim_mac_v1,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId as PortUserId, VirtualClock,
};
use loro_e2ee::MemE2eeStore;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockReadPage, KEYRING_SECRET_FRAME_TAG, RpcResult,
    ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex as SyncMutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
use tokio::sync::Notify;

struct OfferTestBackend(ServerProfile);

#[async_trait]
impl AuthAndAccessPort for OfferTestBackend {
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
    async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
        Ok(Some(PortUserId("user-race-owner".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for OfferTestBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _w: &WorkspaceId,
        _tok: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for OfferTestBackend {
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

#[derive(Default)]
struct TestKekPort {
    wrapped: SyncMutex<BTreeMap<(String, String), Vec<u8>>>,
    unwrap_calls: AtomicUsize,
}

#[async_trait]
impl KekCustodyPort for TestKekPort {
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .wrapped
            .lock()
            .get(&(namespace.to_string(), key_id.to_string()))
            .cloned())
    }

    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.wrapped.lock().insert(
            (namespace.to_string(), key_id.to_string()),
            wrapped_kek.to_vec(),
        );
        Ok(())
    }

    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
        self.wrapped
            .lock()
            .remove(&(namespace.to_string(), key_id.to_string()));
        Ok(())
    }

    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let mut out = vec![0x5Au8];
        out.extend_from_slice(plaintext_kek);
        self.wrapped
            .lock()
            .insert((namespace.to_string(), key_id.to_string()), out.clone());
        Ok(Some(out))
    }

    async fn unwrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        self.unwrap_calls.fetch_add(1, Ordering::SeqCst);
        let key = (namespace.to_string(), key_id.to_string());
        if self.wrapped.lock().get(&key).map(Vec::as_slice) != Some(wrapped_kek)
            || wrapped_kek.first() != Some(&0x5Au8)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "wrapped kek mismatch",
            ));
        }
        Ok(Some(wrapped_kek[1..].to_vec()))
    }
}

struct OfferTestBridge {
    kek: Arc<TestKekPort>,
}

#[async_trait]
impl ClientHostBridge for OfferTestBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("host-tok".to_string()))
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

struct RaceCloudRpc {
    cloud: Arc<SimControlCloud>,
    gid: SyncMutex<Option<[u8; 32]>>,
    expected_offer_id: SyncMutex<Option<String>>,
    fail_next_append_retryable: AtomicBool,
    admit_calls: AtomicUsize,
    admit_started: Arc<Notify>,
    admit_release: Arc<Notify>,
    claimed_reply: SyncMutex<Option<Value>>,
}

#[async_trait]
impl E2eeCloudRpcPort for RaceCloudRpc {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::E2eeMachinePairingBegin { offer, .. } => {
                *self.expected_offer_id.lock() = Some(hex::encode(offer.pairing_session_id));
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeMachinePairingInspect {
                pairing_session_id, ..
            } => {
                assert_eq!(
                    self.expected_offer_id.lock().as_deref(),
                    Some(pairing_session_id.as_str())
                );
                Ok(self
                    .claimed_reply
                    .lock()
                    .clone()
                    .unwrap_or_else(|| json!({ "status": "pending" })))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                request_id,
                record_hex,
                ..
            } => {
                if self
                    .fail_next_append_retryable
                    .swap(false, Ordering::SeqCst)
                {
                    return Err(PortError::retryable("transient network failure", None));
                }
                self.admit_calls.fetch_add(1, Ordering::SeqCst);
                self.admit_started.notify_one();
                self.admit_release.notified().await;
                let gid = self
                    .gid
                    .lock()
                    .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing gid"))?;
                let page = self
                    .cloud
                    .fetch_ledger_events(&gid, 0, 128)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let head_seq = page.events.last().map_or(0, |e| e.seq);
                let raw = hex::decode(&record_hex)
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                let _receipt = self
                    .cloud
                    .append_ledger_event(&gid, head_seq, raw)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                Ok(json!({ "status": "committed", "recordHash": request_id }))
            }
            E2eeConvexEndpoint::E2eeMailboxPut { frame_hex, .. } => {
                Ok(json!({ "frameHex": frame_hex }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unexpected endpoint in RaceCloudRpc: {}", other.path()),
            )),
        }
    }
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-race".to_string(),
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
    }
}

fn spawn_dummy_wire() -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = duplex(64 * 1024);
    let wire_srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut payload = vec![0u8; len];
            if reader.read_exact(&mut payload).await.is_err() {
                break;
            }
            if payload.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                if let Ok((k_env, _secret)) = decode_keyring_secret_frame(&payload) {
                    let reply = ServerMessage::Ok {
                        req_id: k_env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                            receiving_held: false,
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
                continue;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::SyncRooms { .. } | ClientRequest::SyncNamespace { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(0),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                ClientRequest::FlockScan { .. } | ClientRequest::FlockReadMany { .. } => {
                    RpcResult::FlockEntries {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        entries: Vec::new(),
                    }
                }
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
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
    (repo_client, wire_srv)
}

#[tokio::test]
async fn recovery_export_unseals_custody_once() {
    let (repo_client, wire_srv) = spawn_dummy_wire();
    let cloud = Arc::new(SimControlCloud::default());
    let kek = Arc::new(TestKekPort::default());
    let ws = WorkspaceId("ws-export-once".to_string());
    let membership_id = [0x44u8; 16];
    let engine = LoroE2eeRuntimeEngine::new(
        repo_client,
        Arc::new(OfferTestBackend(test_profile())),
        Arc::new(OfferTestBridge {
            kek: Arc::clone(&kek),
        }),
        Arc::new(MemE2eeStore::new()),
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    )
    .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>);

    drop(
        engine
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "user-race-owner",
                    "membershipId": hex::encode(membership_id)
                }),
            )
            .await
            .expect("create group"),
    );

    kek.unwrap_calls.store(0, Ordering::SeqCst);
    let exported = engine
        .handle_s5_rpc(
            "e2eeRecovery",
            json!({
                "operation": "export",
                "workspaceId": ws.0,
                "password": "correct horse battery staple"
            }),
        )
        .await
        .expect("export bundle");
    assert_eq!(exported["ok"], true);
    assert_eq!(
        kek.unwrap_calls.load(Ordering::SeqCst),
        1,
        "recovery export must unseal Keychain KEK strictly once"
    );
    wire_srv.abort();
}

#[tokio::test]
async fn e2ee_machine_offer_concurrent_double_approve_allows_only_one_after_retryable_rollback() {
    let (repo_client, wire_srv) = spawn_dummy_wire();
    let cloud = Arc::new(SimControlCloud::default());
    let race_cloud = Arc::new(RaceCloudRpc {
        cloud: Arc::clone(&cloud),
        gid: SyncMutex::new(None),
        expected_offer_id: SyncMutex::new(None),
        fail_next_append_retryable: AtomicBool::new(true),
        admit_calls: AtomicUsize::new(0),
        admit_started: Arc::new(Notify::new()),
        admit_release: Arc::new(Notify::new()),
        claimed_reply: SyncMutex::new(None),
    });
    let ws = WorkspaceId("ws-offer-race".to_string());
    let membership_id = [0x33u8; 16];
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(OfferTestBackend(test_profile())),
            Arc::new(OfferTestBridge {
                kek: Arc::new(TestKekPort::default()),
            }),
            Arc::new(MemE2eeStore::new()),
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&race_cloud) as Arc<dyn E2eeCloudRpcPort>),
    );

    let created_group = engine
        .handle_create_group(
            &ws,
            &json!({
                "userId": "user-race-owner",
                "membershipId": hex::encode(membership_id)
            }),
        )
        .await
        .expect("create group");
    let gid_hex = created_group["genesisHash"].as_str().expect("genesisHash");
    let gid: [u8; 32] = hex::decode(gid_hex)
        .expect("hex")
        .try_into()
        .expect("32B gid");
    *race_cloud.gid.lock() = Some(gid);

    let created = engine
        .handle_s5_rpc(
            "e2eeMachineOffer",
            json!({
                "operation": "create",
                "workspaceId": ws.0,
                "machineId": "m-race"
            }),
        )
        .await
        .expect("create offer");
    let offer_id = created["offerId"].as_str().expect("offerId").to_string();
    let claim_secret_hex = created["claimSecret"].as_str().expect("claimSecret");
    let claim_secret: [u8; 32] = hex::decode(claim_secret_hex)
        .expect("secret hex")
        .try_into()
        .expect("32B claim secret");
    let psid: [u8; 16] = hex::decode(&offer_id)
        .expect("offer hex")
        .try_into()
        .expect("16B psid");

    let machine_secrets = NodeDeviceSecrets {
        transport_seed: [0x11; 32],
        encryption_seed: [0x22; 32],
        signature_seed: [0x33; 32],
    };
    let machine_profile = ProtocolProfile::LODY_V1;
    let machine_identity = machine_secrets
        .derive_identity(&machine_profile)
        .expect("derive identity");
    let material = LocalE2eePrepareResponseV2::build_signed(
        "m-race".to_string(),
        gid,
        membership_id,
        psid,
        lody_core::e2ee::machine_pairing::KeyBundle {
            control_public_key: machine_identity.control_public_key,
            signing_public_key: machine_identity.signing_public_key,
            encryption_public_key: machine_identity.encryption_public_key,
            transport_public_key: machine_identity.transport_public_key,
        },
        [0x42u8; 32],
        MachineKeyProtection::OsKeystore,
        &SignatureSeed::from_bytes(machine_secrets.signature_seed),
        &machine_profile,
    )
    .expect("build signed prepare material");
    let claim_mac =
        remote_machine_claim_mac_v1(&claim_secret, &psid, &gid, &material).expect("claim mac");
    *race_cloud.claimed_reply.lock() = Some(json!({
        "status": "claimed",
        "machineId": "m-race",
        "claimMac": hex::encode(claim_mac),
        "material": material,
        "expiresAt": 1_760_000_600_000u64,
    }));

    let polled = engine
        .handle_s5_rpc(
            "e2eeMachineOffer",
            json!({
                "operation": "poll",
                "workspaceId": ws.0,
                "offerId": offer_id
            }),
        )
        .await
        .expect("poll offer");
    assert_eq!(polled["status"], "claimed");
    assert_eq!(polled["autoApproved"], false);
    let summary = polled["confirmationSummary"]
        .as_str()
        .expect("confirmationSummary")
        .to_string();

    let retry_err = engine
        .handle_s5_rpc(
            "e2eeMachineOffer",
            json!({
                "operation": "approve",
                "workspaceId": ws.0,
                "offerId": offer_id,
                "machineId": "m-race",
                "confirmationSummary": summary
            }),
        )
        .await
        .expect_err("transient append error should fail first approve");
    assert_eq!(retry_err.kind, PortErrorKind::Unavailable);
    {
        let offers = engine.pending_machine_offers.lock().await;
        let state = offers
            .get(&offer_id)
            .expect("offer kept after retryable error");
        assert!(matches!(
            state.lifecycle,
            MachineOfferLifecycle::ClaimVerified { .. }
        ));
    }

    let engine1 = Arc::clone(&engine);
    let approve_params = json!({
        "operation": "approve",
        "workspaceId": ws.0,
        "offerId": offer_id,
        "machineId": "m-race",
        "confirmationSummary": summary
    });
    let p1 = approve_params.clone();
    let mut t1 = tokio::spawn(async move { engine1.handle_s5_rpc("e2eeMachineOffer", p1).await });
    tokio::select! {
        () = race_cloud.admit_started.notified() => {}
        res = &mut t1 => panic!("first approve exited before reaching admit stage: {res:?}"),
    }

    let second_err = engine
        .handle_s5_rpc("e2eeMachineOffer", approve_params)
        .await
        .expect_err("second concurrent approve must fail closed");
    assert_eq!(second_err.kind, PortErrorKind::Conflict);
    assert!(second_err.message.contains("already in progress"));

    race_cloud.admit_release.notify_one();
    let first_ok = t1
        .await
        .expect("join approve task 1")
        .expect("first approve should succeed");
    assert_eq!(first_ok["status"], "approved");
    assert_eq!(first_ok["autoApproved"], false);
    assert_eq!(race_cloud.admit_calls.load(Ordering::SeqCst), 1);
    assert!(engine.pending_machine_offers.lock().await.is_empty());
    wire_srv.abort();
}

struct InviteTestCloudRpc {
    preview_calls: AtomicUsize,
    submit_calls: AtomicUsize,
    claim_calls: AtomicUsize,
    history_calls: AtomicUsize,
    preview_reply: SyncMutex<Value>,
    pending_reply: SyncMutex<Value>,
    created_genesis_hex: SyncMutex<Option<String>>,
}

#[async_trait]
impl E2eeCloudRpcPort for InviteTestCloudRpc {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::E2eeWorkspacesCreate {
                slug,
                genesis_record_hex,
                ..
            } => {
                *self.created_genesis_hex.lock() = Some(genesis_record_hex);
                Ok(json!({ "workspaceId": slug }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord { request_id, .. } => {
                Ok(json!({ "status": "committed", "recordHash": request_id }))
            }
            E2eeConvexEndpoint::E2eeMailboxPut { frame_hex, .. } => {
                Ok(json!({ "frameHex": frame_hex }))
            }
            E2eeConvexEndpoint::E2eeMembersPreview { .. } => {
                self.preview_calls.fetch_add(1, Ordering::SeqCst);
                Ok(self.preview_reply.lock().clone())
            }
            E2eeConvexEndpoint::E2eeMembersSubmit {
                workspace_id,
                key_package_hex,
                ..
            } => {
                self.submit_calls.fetch_add(1, Ordering::SeqCst);
                let req_id = hex::encode(
                    decode_v2_member_key_package(&key_package_hex)?
                        .fields
                        .request_id,
                );
                Ok(json!({
                    "workspaceId": workspace_id,
                    "requestId": req_id,
                    "state": "pending",
                }))
            }
            E2eeConvexEndpoint::E2eeMembersClaim {
                workspace_id,
                request_id,
            } => {
                self.claim_calls.fetch_add(1, Ordering::SeqCst);
                Ok(json!({
                    "workspaceId": workspace_id,
                    "requestId": request_id,
                    "state": "pending",
                }))
            }
            E2eeConvexEndpoint::E2eeMembersPending { .. } => Ok(self.pending_reply.lock().clone()),
            E2eeConvexEndpoint::E2eeWorkspacesHistory { .. } => {
                self.history_calls.fetch_add(1, Ordering::SeqCst);
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "member_only_ledger_rejected",
                ))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unexpected endpoint in InviteTestCloudRpc: {}",
                    other.path()
                ),
            )),
        }
    }
}

struct InviteTestBackend(ServerProfile);

#[async_trait]
impl AuthAndAccessPort for InviteTestBackend {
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
    async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
        Ok(Some(PortUserId("0123456789abcdefghjk".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for InviteTestBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _w: &WorkspaceId,
        _tok: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for InviteTestBackend {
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

fn build_test_engine(
    cloud_rpc: Arc<dyn E2eeCloudRpcPort>,
    now_ms: u64,
) -> (Arc<LoroE2eeRuntimeEngine>, tokio::task::JoinHandle<()>) {
    let profile = test_profile();
    let backend: Arc<dyn LodyControlBackend> = Arc::new(InviteTestBackend(profile));
    let bridge: Arc<dyn ClientHostBridge> = Arc::new(OfferTestBridge {
        kek: Arc::new(TestKekPort::default()),
    });
    let sim_cloud = Arc::new(SimControlCloud::default());
    let (wire, wire_srv) = spawn_dummy_wire();
    let clock = Arc::new(VirtualClock::new(now_ms));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(wire, backend, bridge, Arc::new(MemE2eeStore::new()), clock)
            .with_blind_backend(sim_cloud)
            .with_cloud_rpc(cloud_rpc),
    );
    (engine, wire_srv)
}

#[tokio::test]
async fn invite_join_without_genesis_record_uses_preview_and_skips_member_only_ledger() {
    let now_ms = 1_700_000_000_000_u64;
    let creator_rpc = Arc::new(InviteTestCloudRpc {
        preview_calls: AtomicUsize::new(0),
        submit_calls: AtomicUsize::new(0),
        claim_calls: AtomicUsize::new(0),
        history_calls: AtomicUsize::new(0),
        preview_reply: SyncMutex::new(json!({})),
        pending_reply: SyncMutex::new(json!({})),
        created_genesis_hex: SyncMutex::new(None),
    });
    let (creator_engine, creator_wire) = build_test_engine(creator_rpc.clone(), now_ms);
    let created = creator_engine
        .handle_s5_rpc(
            "e2eeCreateWorkspace",
            json!({
                "name": "Invite Team",
                "slug": "ws-invite-p12",
            }),
        )
        .await
        .expect("create workspace for canonical genesis");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis_record_hex = creator_rpc
        .created_genesis_hex
        .lock()
        .clone()
        .expect("captured genesisRecordHex");
    creator_wire.abort();

    let token = "ab".repeat(32);
    let expires_at = now_ms + 3_600_000;
    // Standard invite link offer omits genesisRecordHex.
    let standard_offer = json!({
        "version": 2,
        "workspaceId": "ws-invite-p12",
        "genesisHash": genesis_hash,
        "endorser": "cd".repeat(32),
        "token": token,
        "mode": "link",
        "expiresAt": expires_at,
        "checkpointPosition": 0,
        "checkpointHash": genesis_hash,
    });

    let joiner_rpc = Arc::new(InviteTestCloudRpc {
        preview_calls: AtomicUsize::new(0),
        submit_calls: AtomicUsize::new(0),
        claim_calls: AtomicUsize::new(0),
        history_calls: AtomicUsize::new(0),
        preview_reply: SyncMutex::new(json!({
            "status": "available",
            "offer": standard_offer,
            "genesisRecordHex": genesis_record_hex,
        })),
        pending_reply: SyncMutex::new(json!({})),
        created_genesis_hex: SyncMutex::new(None),
    });
    let (joiner_engine, joiner_wire) = build_test_engine(joiner_rpc.clone(), now_ms);

    let standard_offer_str = standard_offer.to_string();
    let joined = joiner_engine
        .handle_s5_rpc(
            "e2eeInviteJoin",
            json!({
                "workspaceId": "ws-invite-p12",
                "memberOffer": standard_offer_str,
            }),
        )
        .await
        .expect("invite join without genesisRecordHex should use preview and succeed");
    assert_eq!(joined["workspaceId"], "ws-invite-p12");
    assert_eq!(joined["status"], "pending");
    assert!(joined["requestId"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(
        joined["safetyNumber"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert_eq!(joiner_rpc.preview_calls.load(Ordering::SeqCst), 1);
    assert_eq!(joiner_rpc.submit_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        joiner_rpc.history_calls.load(Ordering::SeqCst),
        0,
        "member-only workspace ledger must never be called before admission"
    );

    // Re-checking while still pending must also never read the member-only ledger.
    let rechecked = joiner_engine
        .handle_s5_rpc(
            "e2eeInviteJoin",
            json!({
                "workspaceId": "ws-invite-p12",
                "memberOffer": standard_offer_str,
            }),
        )
        .await
        .expect("rechecking pending join should stay pending without reading ledger");
    assert_eq!(rechecked["status"], "pending");
    assert_eq!(joiner_rpc.claim_calls.load(Ordering::SeqCst), 1);
    assert_eq!(joiner_rpc.history_calls.load(Ordering::SeqCst), 0);

    // P1-3: e2eeRefresh while awaiting approval must return awaiting_approval and never read member-only ledger.
    let refreshed = joiner_engine
        .handle_s5_rpc("e2eeRefresh", json!({ "workspaceId": "ws-invite-p12" }))
        .await
        .expect(
            "e2eeRefresh while awaiting approval should not fall through to member-only ledger",
        );
    assert_eq!(refreshed["state"], "awaiting_approval");
    assert_eq!(joiner_rpc.claim_calls.load(Ordering::SeqCst), 2);
    assert_eq!(joiner_rpc.history_calls.load(Ordering::SeqCst), 0);

    // P1-4: Once an email invite is consumed, preview returns unavailable, but calling
    // e2eeInviteJoin without workspaceId (offer-only or token-only) must recover via claim.
    *joiner_rpc.preview_reply.lock() = json!({ "status": "unavailable" });
    let preview_before = joiner_rpc.preview_calls.load(Ordering::SeqCst);
    let resumed_offer_only = joiner_engine
        .handle_s5_rpc(
            "e2eeInviteJoin",
            json!({ "memberOffer": standard_offer_str }),
        )
        .await
        .expect("offer-only e2eeInviteJoin should resume saved pending join before preview");
    assert_eq!(resumed_offer_only["workspaceId"], "ws-invite-p12");
    assert_eq!(resumed_offer_only["status"], "pending");
    let resumed_token_only = joiner_engine
        .handle_s5_rpc("e2eeInviteJoin", json!({ "inviteToken": token }))
        .await
        .expect("token-only e2eeInviteJoin should resume saved pending join before preview");
    assert_eq!(resumed_token_only["workspaceId"], "ws-invite-p12");
    assert_eq!(resumed_token_only["status"], "pending");
    assert_eq!(
        joiner_rpc.preview_calls.load(Ordering::SeqCst),
        preview_before,
        "resuming a saved pending join must not call preview"
    );
    assert_eq!(joiner_rpc.claim_calls.load(Ordering::SeqCst), 4);
    assert_eq!(joiner_rpc.history_calls.load(Ordering::SeqCst), 0);

    // Lost-ACK symmetric edge case: server_request_id == None (initial submit ACK lost)
    // AND preview returns unavailable (email invite already consumed). Must idempotently
    // resubmit the exact saved join material without calling preview.
    {
        let mut saved = load_pending_join_for_workspace(&joiner_engine, "ws-invite-p12")
            .await
            .expect("load saved")
            .expect("saved pending join exists");
        let original_req_id = saved.request_id_hex.clone();
        saved.server_request_id = None;
        save_pending_join_for_workspace(&joiner_engine, saved)
            .await
            .expect("persist lost-ack pending join");
        let submit_before = joiner_rpc.submit_calls.load(Ordering::SeqCst);
        let recovered = joiner_engine
            .handle_s5_rpc(
                "e2eeInviteJoin",
                json!({ "memberOffer": standard_offer_str }),
            )
            .await
            .expect("lost-ack pending join must recover without calling preview");
        assert_eq!(recovered["workspaceId"], "ws-invite-p12");
        assert_eq!(recovered["requestId"], original_req_id);
        assert_eq!(recovered["status"], "pending");
        assert_eq!(
            joiner_rpc.preview_calls.load(Ordering::SeqCst),
            preview_before,
            "lost-ack recovery must not call preview"
        );
        assert_eq!(
            joiner_rpc.submit_calls.load(Ordering::SeqCst),
            submit_before + 1
        );
        assert_eq!(joiner_rpc.history_calls.load(Ordering::SeqCst), 0);
    }
    joiner_wire.abort();

    // P1-4: Fresh preview omitting genesisRecordHex must fail closed instead of skipping verification.
    let missing_genesis_rpc = Arc::new(InviteTestCloudRpc {
        preview_calls: AtomicUsize::new(0),
        submit_calls: AtomicUsize::new(0),
        claim_calls: AtomicUsize::new(0),
        history_calls: AtomicUsize::new(0),
        preview_reply: SyncMutex::new(json!({
            "status": "available",
            "offer": standard_offer,
        })),
        pending_reply: SyncMutex::new(json!({})),
        created_genesis_hex: SyncMutex::new(None),
    });
    let (missing_genesis_engine, missing_genesis_wire) =
        build_test_engine(missing_genesis_rpc.clone(), now_ms);
    let missing_err = missing_genesis_engine
        .handle_s5_rpc(
            "e2eeInviteJoin",
            json!({ "memberOffer": standard_offer_str }),
        )
        .await
        .expect_err("preview without genesisRecordHex must fail closed");
    assert_eq!(missing_err.kind, PortErrorKind::Forbidden);
    assert_eq!(missing_genesis_rpc.preview_calls.load(Ordering::SeqCst), 1);
    assert_eq!(missing_genesis_rpc.submit_calls.load(Ordering::SeqCst), 0);
    missing_genesis_wire.abort();

    // Tampered preview pin must fail closed before submitting.
    let mut bad_offer = standard_offer.clone();
    bad_offer["genesisHash"] = json!("ff".repeat(32));
    let bad_rpc = Arc::new(InviteTestCloudRpc {
        preview_calls: AtomicUsize::new(0),
        submit_calls: AtomicUsize::new(0),
        claim_calls: AtomicUsize::new(0),
        history_calls: AtomicUsize::new(0),
        preview_reply: SyncMutex::new(json!({
            "status": "available",
            "offer": bad_offer,
            "genesisRecordHex": genesis_record_hex,
        })),
        pending_reply: SyncMutex::new(json!({})),
        created_genesis_hex: SyncMutex::new(None),
    });
    let (bad_engine, bad_wire) = build_test_engine(bad_rpc.clone(), now_ms);
    let err = bad_engine
        .handle_s5_rpc(
            "e2eeInviteJoin",
            json!({
                "workspaceId": "ws-invite-p12",
                "memberOffer": standard_offer_str,
            }),
        )
        .await
        .expect_err("mismatched preview pin must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(bad_rpc.preview_calls.load(Ordering::SeqCst), 1);
    assert_eq!(bad_rpc.submit_calls.load(Ordering::SeqCst), 0);
    assert_eq!(bad_rpc.history_calls.load(Ordering::SeqCst), 0);
    bad_wire.abort();
}

#[tokio::test]
async fn invite_list_pending_preserves_seat_preview_and_handles_absence() {
    let now_ms = 1_700_000_000_000_u64;
    let rpc = Arc::new(InviteTestCloudRpc {
        preview_calls: AtomicUsize::new(0),
        submit_calls: AtomicUsize::new(0),
        claim_calls: AtomicUsize::new(0),
        history_calls: AtomicUsize::new(0),
        preview_reply: SyncMutex::new(json!({})),
        pending_reply: SyncMutex::new(json!({})),
        created_genesis_hex: SyncMutex::new(None),
    });
    let (engine, wire_srv) = build_test_engine(rpc.clone(), now_ms);

    let created = engine
        .handle_s5_rpc(
            "e2eeCreateWorkspace",
            json!({
                "name": "Seat Preview Team",
                "slug": "ws-seat-p13",
            }),
        )
        .await
        .expect("create workspace");
    let genesis_hash = created["genesisHash"].as_str().expect("genesisHash");
    let genesis_bytes = decode_hex_32(genesis_hash, "genesisHash").expect("decode genesis");

    // Build a valid v2 member key package for the pending request item.
    let profile = ProtocolProfile::LODY_V1;
    let sig_seed_raw = [0x42u8; 32];
    let node_secrets = NodeDeviceSecrets {
        transport_seed: [0x11u8; 32],
        encryption_seed: [0x22u8; 32],
        signature_seed: sig_seed_raw,
    };
    let ident = node_secrets.derive_identity(&profile).expect("identity");
    let key_bundle = KeyBundle::from_parts(
        &ident.control_public_key,
        &ident.signing_public_key,
        &ident.encryption_public_key,
        &ident.transport_public_key,
    )
    .expect("key bundle");
    let request_id_bytes = [0x99u8; 16];
    let request_id_hex = hex::encode(request_id_bytes);
    let (evidence_cbor, _) = sign_member_evidence_with_rnd(
        &sig_seed_raw,
        &MemberEvidenceFields {
            genesis: genesis_bytes,
            request_id: request_id_bytes,
            user_id: user_id_from_account("0123456789abcdefghjk").expect("user id"),
            key_bundle,
            expires_at: Some(now_ms + 3_600_000),
        },
        &[0x55u8; 32],
        &profile,
    )
    .expect("sign evidence");
    let cred_hash: [u8; 32] = Sha256::digest([0x77u8; 32]).into();
    let binding_sig = sign_device_credential_binding(
        &DeviceCredentialBinding {
            genesis: genesis_bytes,
            pairing_session_id: request_id_bytes,
            device_id: ident.device_id,
            credential_hash: cred_hash,
        },
        &SignatureSeed::from_bytes(sig_seed_raw),
        &profile,
    )
    .expect("sign binding");
    let key_package_hex = serde_json::to_string(&json!({
        "version": 2,
        "evidenceHex": hex::encode(evidence_cbor),
        "credentialHash": hex::encode(cred_hash),
        "bindingSignature": hex::encode(binding_sig),
    }))
    .expect("encode key package");

    let billed_preview = json!({
        "status": "billed",
        "interval": "month",
        "unitAmount": 2000,
        "proratedAmount": 1250,
        "currentPeriodEnd": 1_702_592_000_000_i64,
        "seatCount": 3,
        "nextSeatCount": 4,
        "nextRenewalAmount": 8000,
        "currency": "usd",
        "addedSeats": 1,
        "paymentAction": "payment_required",
        "promoDiscountPercent": 20,
        "promoName": "Launch Promo",
        "regularProratedAmount": 1563,
    });
    *rpc.pending_reply.lock() = json!({
        "items": [{
            "requestId": request_id_hex,
            "accountId": "applicant-1",
            "applicantName": "Ada",
            "applicantEmail": "ada@synthetic.test",
            "keyPackageHex": key_package_hex,
            "offer": { "token": "ee".repeat(32) },
            "createdAt": now_ms as i64,
            "expiresAt": (now_ms + 3_600_000) as i64,
            "memberLimitReached": true,
        }],
        "seatPreview": billed_preview,
    });

    let listed = engine
        .handle_s5_rpc(
            "e2eeInviteListPending",
            json!({ "workspaceId": "ws-seat-p13" }),
        )
        .await
        .expect("list pending with billed seatPreview");
    assert_eq!(listed["requests"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed["requests"][0]["memberLimitReached"], json!(true));
    assert_eq!(listed["seatPreview"]["status"], "billed");
    assert_eq!(listed["seatPreview"]["interval"], "month");
    assert_eq!(listed["seatPreview"]["unitAmount"], 2000);
    assert_eq!(listed["seatPreview"]["proratedAmount"], 1250);
    assert_eq!(listed["seatPreview"]["seatCount"], 3);
    assert_eq!(listed["seatPreview"]["nextSeatCount"], 4);
    assert_eq!(listed["seatPreview"]["nextRenewalAmount"], 8000);
    assert_eq!(listed["seatPreview"]["currency"], "usd");
    assert_eq!(listed["seatPreview"]["paymentAction"], "payment_required");
    assert_eq!(listed["seatPreview"]["promoName"], "Launch Promo");

    // Older backend/mock omitting seatPreview remains backward-compatible.
    *rpc.pending_reply.lock() = json!({
        "items": [],
    });
    let listed_legacy = engine
        .handle_s5_rpc(
            "e2eeInviteListPending",
            json!({ "workspaceId": "ws-seat-p13" }),
        )
        .await
        .expect("list pending without seatPreview");
    assert_eq!(listed_legacy["requests"], json!([]));
    assert!(listed_legacy.get("seatPreview").is_none());

    wire_srv.abort();
}

#[tokio::test]
async fn desktop_e2ee_lifecycle_prepare_record_open_status_ledger_view_read_identity_and_reset() {
    use crate::ClientReply;
    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-lifecycle-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let (wire, wire_srv) = spawn_dummy_wire();
    let backend = Arc::new(OfferTestBackend(test_profile()));
    let kek = Arc::new(TestKekPort::default());
    let bridge = Arc::new(OfferTestBridge {
        kek: Arc::clone(&kek),
    });
    let store = Arc::new(MemE2eeStore::new());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let sim_cloud = Arc::new(SimControlCloud::default());
    let engine = LoroE2eeRuntimeEngine::new(wire, backend, bridge, store, clock)
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>);
    engine
        .pins
        .load_and_bind(&dir, "official-cloud")
        .expect("bind pins");
    engine.set_legacy_ts_data_dir(&dir);

    let account_id = "user-race-owner";
    let request_id = "req_desktop_e2ee_000001";
    let ws_id = WorkspaceId("ws-desktop-e2ee-1".to_string());

    // Even if a legacy TS `<dataDir>/e2ee/<account-hash>/<ws>/binding.json` exists,
    // full-mode desktop lifecycle must treat missing SQLite custody as `e2ee_missing-binding`
    // (fresh device offering pairing/recovery), never `local_data_incompatible`.
    let legacy_dir = dir
        .join("e2ee")
        .join("a".repeat(64))
        .join("ws-legacy-existing");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    std::fs::write(legacy_dir.join("binding.json"), b"{}").unwrap();

    let legacy_open_err = engine
        .execute_e2ee_command(
            &WorkspaceId("ws-legacy-existing".to_string()),
            "desktop_open",
            json!({ "expectedAccountId": account_id }),
        )
        .await
        .expect_err("legacy-only workspace without app-server custody must return missing-binding");
    assert!(
        legacy_open_err.message.contains("e2ee_missing-binding"),
        "expected e2ee_missing-binding, got: {}",
        legacy_open_err.message
    );

    let legacy_read_err = engine
        .execute_e2ee_command(
            &WorkspaceId("ws-legacy-existing".to_string()),
            "desktop_read_identity",
            json!({ "accountId": account_id, "workspaceId": "ws-legacy-existing" }),
        )
        .await
        .expect_err("readIdentity without app-server custody must return missing-binding");
    assert!(
        legacy_read_err.message.contains("e2ee_missing-binding"),
        "expected e2ee_missing-binding, got: {}",
        legacy_read_err.message
    );

    // 1. desktop_prepare_creation produces public signed genesis + credential hash and is idempotent.
    let prepared_reply = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": request_id,
                "name": "Vault Alpha",
                "slug": "vault-alpha",
            }),
        )
        .await
        .expect("prepare creation");
    let ClientReply::Json { data: prepared, .. } = prepared_reply else {
        panic!("expected json reply");
    };
    assert_eq!(prepared["accountId"], account_id);
    assert_eq!(prepared["requestId"], request_id);
    assert_eq!(prepared["name"], "Vault Alpha");
    assert_eq!(prepared["slug"], "vault-alpha");
    let genesis_hash = prepared["genesisHashHex"]
        .as_str()
        .expect("genesisHashHex")
        .to_string();
    let genesis_record_hex = prepared["genesisRecordHex"]
        .as_str()
        .expect("genesisRecordHex")
        .to_string();
    let cred_hash = prepared["deviceCredentialHash"]
        .as_str()
        .expect("deviceCredentialHash")
        .to_string();
    assert_eq!(genesis_hash.len(), 64);
    assert!(!genesis_record_hex.is_empty());
    assert_eq!(cred_hash.len(), 64);

    // Exact retry returns the exact same genesis & credential hash.
    let prepared_retry = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": request_id,
                "name": "Vault Alpha",
                "slug": "vault-alpha",
            }),
        )
        .await
        .expect("idempotent prepare creation");
    let ClientReply::Json {
        data: prepared_again,
        ..
    } = prepared_retry
    else {
        panic!("expected json reply");
    };
    assert_eq!(prepared_again, prepared);

    // Mutating name/slug under the same requestId fails with e2ee_conflict.
    let conflict_err = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": request_id,
                "name": "Mutated Name",
                "slug": "vault-alpha",
            }),
        )
        .await
        .expect_err("changed intent for same requestId must fail");
    assert!(
        conflict_err.message.contains("e2ee_conflict"),
        "expected e2ee_conflict, got: {}",
        conflict_err.message
    );

    // 2. desktop_record_created binds real workspaceId, rewraps KEK, commits pin, and is idempotent.
    engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_record_created",
            json!({
                "workspaceId": ws_id.0,
                "genesisHash": genesis_hash,
                "requestId": request_id,
            }),
        )
        .await
        .expect("record created");
    engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_record_created",
            json!({
                "workspaceId": ws_id.0,
                "genesisHash": genesis_hash,
                "requestId": request_id,
            }),
        )
        .await
        .expect("idempotent record created");

    // 3. desktop_read_identity returns { workspaceId, genesisHash } without opening a reader lease.
    let read_id_reply = engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_read_identity",
            json!({ "accountId": account_id, "workspaceId": ws_id.0 }),
        )
        .await
        .expect("readIdentity for recorded workspace");
    let ClientReply::Json { data: read_id, .. } = read_id_reply else {
        panic!("expected json reply");
    };
    assert_eq!(read_id["workspaceId"], ws_id.0);
    assert_eq!(read_id["genesisHash"], genesis_hash);

    // Account mismatch is rejected.
    let mismatch_err = engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_read_identity",
            json!({ "accountId": "other-account", "workspaceId": ws_id.0 }),
        )
        .await
        .expect_err("mismatched accountId must fail");
    assert!(mismatch_err.message.contains("e2ee_account_mismatch"));

    // 4. desktop_open returns full Desktop E2eeRuntimeStatus with readerOwner.
    let open_reply = engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_open",
            json!({ "expectedAccountId": account_id }),
        )
        .await
        .expect("desktop_open");
    let ClientReply::Json { data: status, .. } = open_reply else {
        panic!("expected json reply");
    };
    assert_eq!(status["workspaceId"], ws_id.0);
    assert_eq!(status["genesisHash"], genesis_hash);
    assert_eq!(status["length"], 1);
    assert_eq!(status["headHash"], genesis_hash);
    assert_eq!(status["stateDigest"].as_str().map(str::len), Some(64));
    assert_eq!(status["epoch"], 0);
    assert_eq!(status["rotationRequired"], false);
    assert_eq!(status["signingPublicKey"].as_str().map(str::len), Some(64));
    assert_eq!(status["deviceId"].as_str().map(str::len), Some(64));
    assert_eq!(status["membershipId"].as_str().map(str::len), Some(32));
    assert_eq!(status["memberRole"], "owner");
    assert_eq!(status["deviceKind"], "personal");
    assert_eq!(status["hasCurrentKey"], true);
    assert_eq!(status["writeEpoch"], 0);
    assert_eq!(status["hasDeviceCredential"], true);
    assert_eq!(status["continuityPending"], false);
    let reader_owner = status["readerOwner"]
        .as_str()
        .expect("readerOwner")
        .to_string();
    assert!(!reader_owner.is_empty());

    // 5. desktop_status, desktop_upgrade_halt, desktop_ledger_view, and desktop_ingest_ledger_records.
    let status_reply = engine
        .execute_e2ee_command(&ws_id, "desktop_status", json!({}))
        .await
        .expect("desktop_status");
    let ClientReply::Json {
        data: status_again, ..
    } = status_reply
    else {
        panic!("expected json reply");
    };
    assert_eq!(status_again["genesisHash"], genesis_hash);
    assert_eq!(status_again["hasCurrentKey"], true);

    // Regular `status` also remains a backward-compatible superset.
    let legacy_status_reply = engine
        .execute_e2ee_command(&ws_id, "status", json!({}))
        .await
        .expect("e2ee status");
    let ClientReply::Json {
        data: legacy_status,
        ..
    } = legacy_status_reply
    else {
        panic!("expected json reply");
    };
    assert_eq!(legacy_status["phase"], "unlocked");
    assert_eq!(legacy_status["canSealWrites"], true);
    assert_eq!(legacy_status["hasCurrentKey"], true);
    assert_eq!(legacy_status["length"], 1);
    assert_eq!(legacy_status["memberRole"], "owner");

    let halt_reply = engine
        .execute_e2ee_command(&ws_id, "desktop_upgrade_halt", json!({}))
        .await
        .expect("desktop_upgrade_halt");
    let ClientReply::Json {
        data: halt_data, ..
    } = halt_reply
    else {
        panic!("expected json reply");
    };
    assert!(halt_data["upgradeRequiredAt"].is_null());

    let view_reply = engine
        .execute_e2ee_command(&ws_id, "desktop_ledger_view", json!({}))
        .await
        .expect("desktop_ledger_view");
    let ClientReply::Json { data: view, .. } = view_reply else {
        panic!("expected json reply");
    };
    assert_eq!(view["status"]["genesisHash"], genesis_hash);
    assert!(!view["stateHex"].as_str().unwrap_or_default().is_empty());
    assert_eq!(view["recordsHex"], json!([genesis_record_hex]));
    assert_eq!(view["recordPositions"], json!([0]));

    // Re-ingesting the same genesis page succeeds idempotently.
    let ingested = engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_ingest_ledger_records",
            json!({
                "page": {
                    "workspaceId": ws_id.0,
                    "genesisHash": genesis_hash,
                    "startIndex": 0,
                    "recordsHex": [genesis_record_hex],
                    "checkpoint": { "headHash": genesis_hash, "length": 1 },
                    "nextCursor": null,
                    "position": format!("p1:{}:1:genesis", ws_id.0),
                }
            }),
        )
        .await
        .expect("idempotent ingest genesis page");
    let ClientReply::Json {
        data: ingested_status,
        ..
    } = ingested
    else {
        panic!("expected json reply");
    };
    assert_eq!(ingested_status["length"], 1);

    // 6. desktop_close releases the reader lease, and desktop_reset_identity wipes custody + pin.
    engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_close",
            json!({ "expectedAccountId": account_id, "readerOwner": reader_owner }),
        )
        .await
        .expect("desktop_close");

    engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws_id.0,
                "resetId": "11111111-2222-4333-8444-555555555555",
                "confirm": true,
            }),
        )
        .await
        .expect("desktop_reset_identity");

    let post_reset_err = engine
        .execute_e2ee_command(
            &ws_id,
            "desktop_read_identity",
            json!({ "accountId": account_id, "workspaceId": ws_id.0 }),
        )
        .await
        .expect_err("readIdentity after reset must return missing-binding");
    assert!(post_reset_err.message.contains("e2ee_missing-binding"));

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}
