#![expect(clippy::disallowed_methods, reason = "test helper task")]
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
use loro_e2ee::{MemE2eeStore, SimControlCloud};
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
    submitted: SyncMutex<Value>,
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
                let request = json!({
                    "workspaceId": workspace_id,
                    "accountId": "0123456789abcdefghjk",
                    "keyPackageHex": key_package_hex,
                    "requestId": req_id,
                    "state": "pending",
                });
                *self.submitted.lock() = request.clone();
                Ok(request)
            }
            E2eeConvexEndpoint::E2eeMembersClaim {
                workspace_id,
                request_id,
            } => {
                self.claim_calls.fetch_add(1, Ordering::SeqCst);
                let request = self.submitted.lock();
                assert_eq!(request["workspaceId"], workspace_id);
                assert_eq!(request["requestId"], request_id);
                Ok(request.clone())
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
        submitted: SyncMutex::new(Value::Null),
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
        submitted: SyncMutex::new(Value::Null),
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
        submitted: SyncMutex::new(Value::Null),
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
        submitted: SyncMutex::new(Value::Null),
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
        submitted: SyncMutex::new(Value::Null),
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

/// Switchable-account control backend for multi-account desktop E2EE regression tests.
struct SwitchableAccountBackend {
    profile: ServerProfile,
    current_user: Arc<parking_lot::RwLock<Option<String>>>,
}

#[async_trait]
impl AuthAndAccessPort for SwitchableAccountBackend {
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
        Ok(self.current_user.read().clone().map(PortUserId))
    }
    fn cached_user_id(&self) -> Option<PortUserId> {
        self.current_user.read().clone().map(PortUserId)
    }
}

#[async_trait]
impl StreamsTokenPort for SwitchableAccountBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _w: &WorkspaceId,
        _host_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for SwitchableAccountBackend {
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

/// Host KEK port whose unwrap can transiently fail to test P2 retryable errors.
struct FlakyKekPort {
    inner: Arc<TestKekPort>,
    fail_unwrap_transient: Arc<AtomicBool>,
}

#[async_trait]
impl KekCustodyPort for FlakyKekPort {
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        self.inner.load_kek(namespace, key_id).await
    }
    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.inner.store_kek(namespace, key_id, wrapped_kek).await
    }
    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
        self.inner.delete_kek(namespace, key_id).await
    }
    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        self.inner.wrap_kek(namespace, key_id, plaintext_kek).await
    }
    async fn unwrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        if self.fail_unwrap_transient.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "keychain temporarily locked",
            ));
        }
        self.inner.unwrap_kek(namespace, key_id, wrapped_kek).await
    }
}

struct FlakyKekBridge {
    kek: Arc<FlakyKekPort>,
}

#[async_trait]
impl ClientHostBridge for FlakyKekBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("host-tok".to_string()))
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

#[tokio::test]
async fn p0_1_desktop_reset_scopes_to_current_account_archives_full_keys_and_retries_idempotently()
{
    use crate::ClientReply;
    use loro_e2ee::E2eeStore;
    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-p0-1-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let (wire, wire_srv) = spawn_dummy_wire();
    let active_user = Arc::new(parking_lot::RwLock::new(Some("acct-alpha".to_string())));
    let backend = Arc::new(SwitchableAccountBackend {
        profile: test_profile(),
        current_user: Arc::clone(&active_user),
    });
    let kek = Arc::new(TestKekPort::default());
    let bridge = Arc::new(OfferTestBridge {
        kek: Arc::clone(&kek),
    });
    let store = Arc::new(MemE2eeStore::new());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let sim_cloud = Arc::new(SimControlCloud::default());
    let engine = LoroE2eeRuntimeEngine::new(
        wire,
        backend,
        bridge,
        Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
        clock,
    )
    .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>);
    let server_id = test_profile().server_id.as_str().to_string();
    engine
        .pins
        .load_and_bind(&dir, &server_id)
        .expect("bind pins");

    // Account A creates ws-a
    let ws_a = WorkspaceId("ws-alpha-1".to_string());
    let ClientReply::Json { data: prep_a, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-alpha",
                "requestId": "req_p0_1_alpha_00001",
                "name": "Alpha Vault",
                "slug": "alpha-vault",
            }),
        )
        .await
        .expect("prepare A")
    else {
        panic!("json");
    };
    let gh_a = prep_a["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a.0,
                "genesisHash": gh_a,
                "requestId": "req_p0_1_alpha_00001",
            }),
        )
        .await
        .expect("record A");
    let gid_a = crate::util::decode_hex_32(&gh_a, "gh_a").unwrap();
    let orig_stored_a = store
        .load(&loro_e2ee::CustodyScope {
            server_id: server_id.clone(),
            group_id: gid_a,
        })
        .await
        .unwrap()
        .expect("stored A exists");

    // Switch to Account B and create ws-b on the same device
    *active_user.write() = Some("acct-beta".to_string());
    let ws_b = WorkspaceId("ws-beta-1".to_string());
    let ClientReply::Json { data: prep_b, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-beta",
                "requestId": "req_p0_1_beta_000001",
                "name": "Beta Vault",
                "slug": "beta-vault",
            }),
        )
        .await
        .expect("prepare B")
    else {
        panic!("json");
    };
    let gh_b = prep_b["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_b,
            "desktop_record_created",
            json!({
                "workspaceId": ws_b.0,
                "genesisHash": gh_b,
                "requestId": "req_p0_1_beta_000001",
            }),
        )
        .await
        .expect("record B");
    let gid_b = crate::util::decode_hex_32(&gh_b, "gh_b").unwrap();

    // Switch back to Account A and run account-level resetIdentity
    *active_user.write() = Some("acct-alpha".to_string());
    let reset_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let ClientReply::Json { data: reset_1, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_reset_identity",
            json!({ "resetId": reset_id, "confirm": true }),
        )
        .await
        .expect("account reset A")
    else {
        panic!("json");
    };
    let archive_path = std::path::PathBuf::from(
        reset_1["archive"]
            .as_str()
            .expect("archive path must be returned"),
    );
    assert!(archive_path.exists(), "archive directory must exist");

    // Archive MUST contain A's complete key material (`custodyBlob` matching original bytes)
    let ws_a_archive = archive_path.join(format!("ws-{}.json", hex::encode(ws_a.0.as_bytes())));
    assert!(ws_a_archive.exists(), "archived A file must exist");
    let archived_json: Value =
        serde_json::from_slice(&std::fs::read(&ws_a_archive).expect("read archived A")).unwrap();
    assert_eq!(
        archived_json["custodyBlobHex"].as_str(),
        Some(hex::encode(&orig_stored_a.custody_blob).as_str()),
        "archive must preserve complete wrapped key material before deleting active custody"
    );
    assert_eq!(
        archived_json["ledgerCheckpointCborHex"].as_str(),
        Some(hex::encode(&orig_stored_a.ledger_checkpoint_cbor).as_str()),
        "archive must preserve ledger checkpoint"
    );

    // A's active binding must be removed
    assert!(
        store
            .load(&loro_e2ee::CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_a,
            })
            .await
            .unwrap()
            .is_none(),
        "A's active store record should be removed after archiving"
    );

    // Account B's key record, pin, and open MUST remain completely intact!
    assert!(
        store
            .load(&loro_e2ee::CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_b,
            })
            .await
            .unwrap()
            .is_some(),
        "B's custody record must NOT be deleted by A's account reset"
    );
    *active_user.write() = Some("acct-beta".to_string());
    let ClientReply::Json { data: open_b, .. } = engine
        .execute_e2ee_command(
            &ws_b,
            "desktop_open",
            json!({ "expectedAccountId": "acct-beta" }),
        )
        .await
        .expect("B must still open ws-b cleanly after A's account reset")
    else {
        panic!("json");
    };
    assert_eq!(open_b["hasCurrentKey"], true);
    assert_eq!(open_b["memberRole"], "owner");

    // Account A creates a brand-new workspace ws-a2, then retries the SAME resetId:
    // MUST return the original archive path and MUST NOT delete ws-a2!
    *active_user.write() = Some("acct-alpha".to_string());
    let ws_a2 = WorkspaceId("ws-alpha-2".to_string());
    let ClientReply::Json { data: prep_a2, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-alpha",
                "requestId": "req_p0_1_alpha_00002",
                "name": "Alpha Vault 2",
                "slug": "alpha-vault-2",
            }),
        )
        .await
        .expect("prepare A2")
    else {
        panic!("json");
    };
    let gh_a2 = prep_a2["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_a2,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a2.0,
                "genesisHash": gh_a2,
                "requestId": "req_p0_1_alpha_00002",
            }),
        )
        .await
        .expect("record A2");

    let ClientReply::Json {
        data: reset_retry, ..
    } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_reset_identity",
            json!({ "resetId": reset_id, "confirm": true }),
        )
        .await
        .expect("idempotent retry with same resetId")
    else {
        panic!("json");
    };
    assert_eq!(
        reset_retry["archive"], reset_1["archive"],
        "retry with same resetId must return original archive result"
    );
    // ws-a2 must STILL be openable!
    engine
        .execute_e2ee_command(
            &ws_a2,
            "desktop_open",
            json!({ "expectedAccountId": "acct-alpha" }),
        )
        .await
        .expect("idempotent resetId retry must not delete newly created ws-a2");

    // Single-workspace reset for ws-a2 must ALSO archive key material before removing active binding
    let single_reset_id = "11111111-2222-4333-8444-555555555556";
    let gid_a2 = crate::util::decode_hex_32(&gh_a2, "gh_a2").unwrap();
    let orig_stored_a2 = store
        .load(&loro_e2ee::CustodyScope {
            server_id: server_id.clone(),
            group_id: gid_a2,
        })
        .await
        .unwrap()
        .expect("stored A2");
    let ClientReply::Json {
        data: single_res, ..
    } = engine
        .execute_e2ee_command(
            &ws_a2,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws_a2.0,
                "resetId": single_reset_id,
                "confirm": true,
            }),
        )
        .await
        .expect("single-workspace reset")
    else {
        panic!("json");
    };
    let single_arch = std::path::PathBuf::from(single_res["archive"].as_str().unwrap());
    let ws_a2_file = single_arch.join(format!("ws-{}.json", hex::encode(ws_a2.0.as_bytes())));
    assert!(ws_a2_file.exists(), "archived A2 file must exist");
    let ws_a2_archive: Value =
        serde_json::from_slice(&std::fs::read(&ws_a2_file).expect("read archived A2")).unwrap();
    assert_eq!(
        ws_a2_archive["custodyBlobHex"].as_str(),
        Some(hex::encode(&orig_stored_a2.custody_blob).as_str()),
        "single-workspace reset must preserve complete wrapped key material"
    );

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn p0_2_and_p2_mid_creation_crash_recovery_corrupt_creations_preservation_and_transient_unwrap()
 {
    use crate::ClientReply;

    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-p0-2-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let store = Arc::new(MemE2eeStore::new());
    let kek = Arc::new(TestKekPort::default());
    let fail_unwrap = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let sim_cloud = Arc::new(SimControlCloud::default());
    let make_engine = || {
        let (wire, wire_srv) = spawn_dummy_wire();
        let backend = Arc::new(OfferTestBackend(test_profile()));
        let bridge = Arc::new(FlakyKekBridge {
            kek: Arc::new(FlakyKekPort {
                inner: Arc::clone(&kek),
                fail_unwrap_transient: Arc::clone(&fail_unwrap),
            }),
        });
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let engine = LoroE2eeRuntimeEngine::new(
            wire,
            backend,
            bridge,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            clock,
        )
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>);
        engine
            .pins
            .load_and_bind(&dir, test_profile().server_id.as_str())
            .expect("bind pins");
        (engine, wire_srv)
    };

    let account_id = "user-race-owner";

    // --- Failure point 1: pin write fails AFTER KEK rebind ---
    let (engine1, srv1) = make_engine();
    let req1 = "req_p0_2_pin_fail_001";
    let ws1 = WorkspaceId("ws-p0-2-pin-fail".to_string());
    let ClientReply::Json { data: prep1, .. } = engine1
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": req1,
                "name": "Pin Fail Vault",
                "slug": "pin-fail-vault",
            }),
        )
        .await
        .expect("prepare1")
    else {
        panic!("json");
    };
    let gh1 = prep1["genesisHashHex"].as_str().unwrap().to_string();

    // P2 optional: transient unwrap error on prepareCreation retry must be retryable (not incomplete-local)
    fail_unwrap.store(true, std::sync::atomic::Ordering::SeqCst);
    let transient_err = engine1
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": req1,
                "name": "Pin Fail Vault",
                "slug": "pin-fail-vault",
            }),
        )
        .await
        .expect_err("transient unwrap failure should surface");
    assert_eq!(
        transient_err.kind,
        PortErrorKind::Unavailable,
        "transient unwrap failure must map to retryable Unavailable, not incomplete-local: {transient_err}"
    );
    assert!(
        !transient_err.message.contains("e2ee_incomplete-local"),
        "transient unwrap failure must not report e2ee_incomplete-local: {transient_err}"
    );
    fail_unwrap.store(false, std::sync::atomic::Ordering::SeqCst);

    // Block pin file write by placing a directory at `workspace_mode_pins.json`
    // so `recordCreated` persists pre-rebind target, rebinds KEK, then fails writing pin!
    let pin_path = dir.join("workspace_mode_pins.json");
    std::fs::create_dir_all(&pin_path).unwrap();
    let pin_fail = engine1
        .execute_e2ee_command(
            &ws1,
            "desktop_record_created",
            json!({ "workspaceId": ws1.0, "genesisHash": gh1, "requestId": req1 }),
        )
        .await;
    assert!(
        pin_fail.is_err(),
        "pin write must fail while pin path is blocked"
    );

    // Restore filesystem & simulate restart with a fresh engine
    std::fs::remove_dir_all(&pin_path).unwrap();
    srv1.abort();
    let (engine2, srv2) = make_engine();

    // Retrying prepareCreation after mid-creation crash MUST NOT fail with e2ee_incomplete-local!
    let ClientReply::Json {
        data: prep1_retry, ..
    } = engine2
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": req1,
                "name": "Pin Fail Vault",
                "slug": "pin-fail-vault",
            }),
        )
        .await
        .expect("prepareCreation retry after rebind must succeed")
    else {
        panic!("json");
    };
    assert_eq!(prep1_retry["genesisHashHex"], gh1);

    // Retrying recordCreated must detect already-rebound KEK and finish remaining steps!
    engine2
        .execute_e2ee_command(
            &ws1,
            "desktop_record_created",
            json!({ "workspaceId": ws1.0, "genesisHash": gh1, "requestId": req1 }),
        )
        .await
        .expect("recordCreated retry after pin failure must succeed");

    let ClientReply::Json { data: open1, .. } = engine2
        .execute_e2ee_command(
            &ws1,
            "desktop_open",
            json!({ "expectedAccountId": account_id }),
        )
        .await
        .expect("open1 must succeed after crash recovery")
    else {
        panic!("json");
    };
    assert_eq!(open1["hasCurrentKey"], true);

    // --- Failure point 2: ledger records write fails AFTER pin write ---
    let req2 = "req_p0_2_rec_fail_002";
    let ws2 = WorkspaceId("ws-p0-2-rec-fail".to_string());
    let ClientReply::Json { data: prep2, .. } = engine2
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": req2,
                "name": "Records Fail Vault",
                "slug": "records-fail-vault",
            }),
        )
        .await
        .expect("prepare2")
    else {
        panic!("json");
    };
    let gh2 = prep2["genesisHashHex"].as_str().unwrap().to_string();
    let rec_dir = dir.join("e2ee_ledger_records");
    std::fs::create_dir_all(&rec_dir).unwrap();
    let ws2_rec_path = rec_dir.join(format!("{}.json", hex::encode(ws2.0.as_bytes())));
    std::fs::create_dir_all(&ws2_rec_path).unwrap();
    let rec_fail = engine2
        .execute_e2ee_command(
            &ws2,
            "desktop_record_created",
            json!({ "workspaceId": ws2.0, "genesisHash": gh2, "requestId": req2 }),
        )
        .await;
    assert!(
        rec_fail.is_err(),
        "recordCreated must fail when ledger records path is blocked"
    );
    std::fs::remove_dir_all(&ws2_rec_path).unwrap();
    srv2.abort();

    // Restart and retry recordCreated -> must finish persisting records + open cleanly!
    let (engine3, srv3) = make_engine();
    engine3
        .execute_e2ee_command(
            &ws2,
            "desktop_record_created",
            json!({ "workspaceId": ws2.0, "genesisHash": gh2, "requestId": req2 }),
        )
        .await
        .expect("recordCreated retry after ledger records failure must succeed");
    let ClientReply::Json { data: lv2, .. } = engine3
        .execute_e2ee_command(&ws2, "desktop_ledger_view", json!({}))
        .await
        .expect("ledgerView must have persisted genesis record after retry")
    else {
        panic!("json");
    };
    assert_eq!(lv2["recordsHex"].as_array().unwrap().len(), 1);
    engine3
        .execute_e2ee_command(
            &ws2,
            "desktop_open",
            json!({ "expectedAccountId": account_id }),
        )
        .await
        .expect("open2 must succeed");
    srv3.abort();

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn p1_1_clear_runtime_secrets_clears_desktop_readers_and_status_verifies_current_account() {
    use crate::ClientReply;
    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-p1-1-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let (wire, wire_srv) = spawn_dummy_wire();
    let active_user = Arc::new(parking_lot::RwLock::new(Some("acct-a".to_string())));
    let backend = Arc::new(SwitchableAccountBackend {
        profile: test_profile(),
        current_user: Arc::clone(&active_user),
    });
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
        .load_and_bind(&dir, test_profile().server_id.as_str())
        .expect("bind pins");

    // Account A creates & opens ws-a
    let ws_a = WorkspaceId("ws-p1-1-alpha".to_string());
    let ClientReply::Json { data: prep_a, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_p1_1_alpha_00001",
                "name": "P1-1 Vault",
                "slug": "p1-1-vault",
            }),
        )
        .await
        .expect("prepare A")
    else {
        panic!("json");
    };
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a.0,
                "genesisHash": prep_a["genesisHashHex"],
                "requestId": "req_p1_1_alpha_00001",
            }),
        )
        .await
        .expect("record A");
    let ClientReply::Json { data: open_a, .. } = engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("open A")
    else {
        panic!("json");
    };
    assert_eq!(open_a["hasCurrentKey"], true);
    assert_eq!(open_a["memberRole"], "owner");

    // 1. Direct account switch A -> B (even before stop) must NOT leak A's status to B!
    *active_user.write() = Some("acct-b".to_string());
    let b_status_before_stop = engine
        .execute_e2ee_command(&ws_a, "desktop_status", json!({}))
        .await;
    assert!(
        b_status_before_stop.is_err(),
        "Account B must never observe Account A's desktop_status: {b_status_before_stop:?}"
    );

    // 2. Re-open as A, then run real desktop stop path (`clear_runtime_secrets()`), switch to B:
    *active_user.write() = Some("acct-a".to_string());
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("reopen A");
    engine.clear_runtime_secrets().await;
    assert!(
        engine.desktop_readers.read().is_empty(),
        "clear_runtime_secrets() (daemon/stop) must clear desktop_readers"
    );

    *active_user.write() = Some("acct-b".to_string());
    let b_status_after_stop = engine
        .execute_e2ee_command(&ws_a, "desktop_status", json!({}))
        .await;
    assert!(
        b_status_after_stop.is_err(),
        "Account B must not observe Account A's desktop_status after stop(): {b_status_after_stop:?}"
    );

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Control backend whose `current_user_id()` can inject transient network errors (P0-2).
struct FlakyAccountBackend {
    profile: ServerProfile,
    current_user: Arc<parking_lot::RwLock<Option<String>>>,
    cached_user: Arc<parking_lot::RwLock<Option<String>>>,
    fail_transient: Arc<AtomicBool>,
}

#[async_trait]
impl AuthAndAccessPort for FlakyAccountBackend {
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
        if self.fail_transient.load(Ordering::SeqCst) {
            return Err(PortError::retryable("transient auth network error", None));
        }
        Ok(self.current_user.read().clone().map(PortUserId))
    }
    fn cached_user_id(&self) -> Option<PortUserId> {
        self.cached_user.read().clone().map(PortUserId)
    }
}

#[async_trait]
impl StreamsTokenPort for FlakyAccountBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _w: &WorkspaceId,
        _host_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for FlakyAccountBackend {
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

#[tokio::test]
async fn p0_2_r2_transient_identity_error_after_switch_blocks_reset_and_allows_offline_open_recovery()
 {
    use crate::ClientReply;
    use loro_e2ee::E2eeStore;

    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-p0-2-r2-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let (wire, wire_srv) = spawn_dummy_wire();
    let current_user = Arc::new(parking_lot::RwLock::new(Some("acct-a".to_string())));
    let cached_user = Arc::new(parking_lot::RwLock::new(Some("acct-a".to_string())));
    let fail_transient = Arc::new(AtomicBool::new(false));
    let backend = Arc::new(FlakyAccountBackend {
        profile: test_profile(),
        current_user: Arc::clone(&current_user),
        cached_user: Arc::clone(&cached_user),
        fail_transient: Arc::clone(&fail_transient),
    });
    let kek = Arc::new(TestKekPort::default());
    let bridge = Arc::new(OfferTestBridge {
        kek: Arc::clone(&kek),
    });
    let store = Arc::new(MemE2eeStore::new());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let sim_cloud = Arc::new(SimControlCloud::default());
    let server_id = test_profile().server_id.as_str().to_string();
    let engine = LoroE2eeRuntimeEngine::new(
        wire,
        backend,
        bridge,
        Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
        clock,
    )
    .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>);
    engine
        .pins
        .load_and_bind(&dir, &server_id)
        .expect("bind pins");

    // 1. Account A creates & opens ws-a
    let ws_a = WorkspaceId("ws-r2-a".to_string());
    let ClientReply::Json { data: prep_a, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r2_p0_2_a_000001",
                "name": "Vault A",
                "slug": "vault-a",
            }),
        )
        .await
        .expect("prepare A")
    else {
        panic!("json");
    };
    let gh_a = prep_a["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a.0,
                "genesisHash": gh_a,
                "requestId": "req_r2_p0_2_a_000001",
            }),
        )
        .await
        .expect("record A");
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("open A");
    let gid_a = crate::util::decode_hex_32(&gh_a, "gh_a").unwrap();

    // 2. Account B creates ws-b while online
    *current_user.write() = Some("acct-b".to_string());
    *cached_user.write() = Some("acct-b".to_string());
    let ws_b = WorkspaceId("ws-r2-b".to_string());
    let ClientReply::Json { data: prep_b, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-b",
                "requestId": "req_r2_p0_2_b_000001",
                "name": "Vault B",
                "slug": "vault-b",
            }),
        )
        .await
        .expect("prepare B")
    else {
        panic!("json");
    };
    let gh_b = prep_b["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_b,
            "desktop_record_created",
            json!({
                "workspaceId": ws_b.0,
                "genesisHash": gh_b,
                "requestId": "req_r2_p0_2_b_000001",
            }),
        )
        .await
        .expect("record B");

    // Re-open as A so `last_bound_account_id` is A, then run stop (`clear_runtime_secrets`) -> switch to B
    *current_user.write() = Some("acct-a".to_string());
    *cached_user.write() = Some("acct-a".to_string());
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("reopen A");
    engine.clear_runtime_secrets().await;

    // Now B starts, but B's `current_user_id()` fails with a transient network error and cached_user is None!
    *current_user.write() = Some("acct-b".to_string());
    *cached_user.write() = None;
    fail_transient.store(true, Ordering::SeqCst);

    // 3. B triggers account-level reset -> MUST fail retryably, NEVER resetting A's keys!
    let reset_err = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_reset_identity",
            json!({
                "resetId": "bbbb1111-2222-4333-8444-555555555551",
                "confirm": true,
            }),
        )
        .await
        .expect_err("unconfirmed account must fail reset retryably");
    assert_eq!(
        reset_err.kind,
        PortErrorKind::Unavailable,
        "unconfirmed reset must return retryable Unavailable, got {reset_err}"
    );
    assert!(
        store
            .load(&loro_e2ee::CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_a,
            })
            .await
            .unwrap()
            .is_some(),
        "A's custody must NOT be deleted when B's identity lookup fails"
    );
    assert!(
        engine.pinned_mode(&ws_a).is_some(),
        "A's pin must stay intact"
    );

    // 4. B's non-destructive open(ws_b, expectedAccountId: "acct-b") MUST succeed offline
    //    without a spurious `e2ee_account_mismatch`, and continue working once identity resolves!
    let ClientReply::Json {
        data: open_b_offline,
        ..
    } = engine
        .execute_e2ee_command(
            &ws_b,
            "desktop_open",
            json!({ "expectedAccountId": "acct-b" }),
        )
        .await
        .expect("B's offline open must succeed when custody matches expectedAccountId")
    else {
        panic!("json");
    };
    assert_eq!(open_b_offline["hasCurrentKey"], true);
    assert_eq!(open_b_offline["memberRole"], "owner");

    fail_transient.store(false, Ordering::SeqCst);
    *cached_user.write() = Some("acct-b".to_string());
    let ClientReply::Json {
        data: status_b_online,
        ..
    } = engine
        .execute_e2ee_command(&ws_b, "desktop_status", json!({}))
        .await
        .expect("status after identity recovery")
    else {
        panic!("json");
    };
    assert_eq!(status_b_online["hasCurrentKey"], true);

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn p1_1_r2_concurrent_prepare_same_request_returns_identical_genesis() {
    use crate::ClientReply;

    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-p1-1-r2-{}",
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
    let server_id = test_profile().server_id.as_str().to_string();
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(wire, backend, bridge, store, clock)
            .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>),
    );
    engine
        .pins
        .load_and_bind(&dir, &server_id)
        .expect("bind pins");

    let payload = json!({
        "accountId": "user-race-owner",
        "requestId": "req_r2_p1_1_race_001",
        "name": "Concurrent Vault",
        "slug": "concurrent-vault",
    });
    let account_ws = WorkspaceId("__account__".to_string());
    let (r1, r2) = tokio::join!(
        engine.execute_e2ee_command(&account_ws, "desktop_prepare_creation", payload.clone()),
        engine.execute_e2ee_command(&account_ws, "desktop_prepare_creation", payload),
    );
    let ClientReply::Json { data: d1, .. } = r1.expect("prepare 1") else {
        panic!("json");
    };
    let ClientReply::Json { data: d2, .. } = r2.expect("prepare 2") else {
        panic!("json");
    };
    assert_eq!(
        d1["genesisHashHex"], d2["genesisHashHex"],
        "concurrent prepares for the same (accountId, requestId) must return the exact same genesis"
    );
    assert_eq!(d1["genesisRecordHex"], d2["genesisRecordHex"]);
    assert_eq!(d1["deviceCredentialHash"], d2["deviceCredentialHash"]);

    let ws = WorkspaceId("ws-r2-concurrent".to_string());
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": d1["genesisHashHex"],
                "requestId": "req_r2_p1_1_race_001",
            }),
        )
        .await
        .expect("recordCreated after concurrent prepares must succeed");

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn reset_returns_error_and_deletes_nothing_when_archive_custody_load_fails() {
    use crate::ClientReply;
    use loro_e2ee::{CustodyScope, E2eeStore, GroupLocalState, StoreError};

    struct FailNthLoadStore {
        inner: MemE2eeStore,
        fail_on_load: AtomicUsize,
        loads: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl E2eeStore for FailNthLoadStore {
        async fn load(&self, scope: &CustodyScope) -> Result<Option<GroupLocalState>, StoreError> {
            let n = self.loads.fetch_add(1, Ordering::SeqCst) + 1;
            let target = self.fail_on_load.load(Ordering::SeqCst);
            if target != 0 && n == target {
                return Err(StoreError::Storage("simulated custody load failure".into()));
            }
            self.inner.load(scope).await
        }
        async fn save_atomic(
            &self,
            scope: &CustodyScope,
            expected_rev: Option<u64>,
            state: &GroupLocalState,
        ) -> Result<u64, StoreError> {
            self.inner.save_atomic(scope, expected_rev, state).await
        }
        async fn delete(&self, scope: &CustodyScope) -> Result<(), StoreError> {
            self.inner.delete(scope).await
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-e2ee-reset-load-err-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let (wire, wire_srv) = spawn_dummy_wire();
    let backend = Arc::new(OfferTestBackend(test_profile()));
    let kek = Arc::new(TestKekPort::default());
    let bridge = Arc::new(OfferTestBridge {
        kek: Arc::clone(&kek),
    });
    let store = Arc::new(FailNthLoadStore {
        inner: MemE2eeStore::new(),
        fail_on_load: AtomicUsize::new(0),
        loads: AtomicUsize::new(0),
    });
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let sim_cloud = Arc::new(SimControlCloud::default());
    let server_id = test_profile().server_id.as_str().to_string();
    let engine = LoroE2eeRuntimeEngine::new(
        wire,
        backend,
        bridge,
        Arc::clone(&store) as Arc<dyn E2eeStore>,
        clock,
    )
    .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>);
    engine
        .pins
        .load_and_bind(&dir, &server_id)
        .expect("bind pins");

    let ws = WorkspaceId("ws-load-fail".to_string());
    let account_ws = WorkspaceId("__account__".to_string());
    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &account_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "user-race-owner",
                "requestId": "req_reset_load_fail_0001",
                "name": "Vault",
                "slug": "vault",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("json");
    };
    let genesis_hash = prep["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hash,
                "requestId": "req_reset_load_fail_0001",
            }),
        )
        .await
        .expect("record");

    // Fail the 2nd load during reset (1st is scope ownership check, 2nd is archive read).
    store.loads.store(0, Ordering::SeqCst);
    store.fail_on_load.store(2, Ordering::SeqCst);
    let err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws.0,
                "resetId": "11111111-2222-4333-8444-555555555555",
                "confirm": true,
                "expectedAccountId": "user-race-owner",
            }),
        )
        .await
        .expect_err("archive custody load failure must return an error");
    assert_eq!(err.kind, PortErrorKind::Internal);

    // Clear fault: custody, pin, and open must still be intact.
    store.fail_on_load.store(0, Ordering::SeqCst);
    let ClientReply::Json { data: opened, .. } = engine
        .execute_e2ee_command(&ws, "desktop_open", json!({}))
        .await
        .expect("workspace must remain openable when reset failed before delete")
    else {
        panic!("json");
    };
    assert_eq!(opened["hasCurrentKey"], true);
    assert_eq!(opened["memberRole"], "owner");

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn s5_ledger_history_supports_sparse_local_and_verified_audit_without_mutation() {
    use crate::ClientReply;
    use crate::runtime_rpc_method::RuntimeRpcMethod;
    use std::sync::atomic::AtomicBool;

    assert!(lody_mobile_projection::is_s5_supported_method(
        "e2eeLedgerHistory"
    ));
    assert!(
        lody_mobile_projection::s5_supported_methods()
            .iter()
            .any(|m| m == "e2eeLedgerHistory"),
        "capabilities must advertise e2eeLedgerHistory"
    );
    assert_eq!(
        RuntimeRpcMethod::parse("e2eeLedgerHistory"),
        Some(RuntimeRpcMethod::E2eeLedgerHistory)
    );

    struct AuditHistoryCloudRpc {
        records_hex: parking_lot::Mutex<Vec<String>>,
        genesis_hash: parking_lot::Mutex<String>,
        head_hash: parking_lot::Mutex<String>,
        conflict_mode: AtomicBool,
    }

    #[async_trait]
    impl E2eeCloudRpcPort for AuditHistoryCloudRpc {
        async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
            match endpoint {
                E2eeConvexEndpoint::E2eeWorkspacesHistoryAudit {
                    workspace_id,
                    checkpoint_length,
                    checkpoint_head_hash,
                    ..
                } => {
                    let records = self.records_hex.lock().clone();
                    let genesis = self.genesis_hash.lock().clone();
                    let head = self.head_hash.lock().clone();
                    let conflict = self.conflict_mode.load(Ordering::SeqCst);
                    assert_eq!(checkpoint_length, records.len() as u64);
                    assert_eq!(checkpoint_head_hash, head);
                    Ok(json!({
                        "workspaceId": workspace_id,
                        "genesisHash": genesis,
                        "checkpoint": {
                            "length": if conflict { records.len() as u64 + 1 } else { records.len() as u64 },
                            "headHash": head,
                        },
                        "recordsHex": records,
                        "nextCursor": Value::Null,
                    }))
                }
                _ => Err(PortError::new(PortErrorKind::NotFound, "not_mocked")),
            }
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "lody-s5-ledger-history-{}",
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
    let server_id = test_profile().server_id.as_str().to_string();
    let cloud = Arc::new(AuditHistoryCloudRpc {
        records_hex: parking_lot::Mutex::new(Vec::new()),
        genesis_hash: parking_lot::Mutex::new(String::new()),
        head_hash: parking_lot::Mutex::new(String::new()),
        conflict_mode: AtomicBool::new(false),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            wire,
            backend,
            bridge,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            clock,
        )
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine.pins.load_and_bind(&dir, &server_id).unwrap();

    // Create workspace via mobile create_group + sync_ledger path.
    // `sync_ledger` does not issue unverified secondary fetches; when local raw records
    // are absent/sparse, `local` reports `records.len() < totalLength` and `audit`
    // performs the full verified replay from genesis on demand.
    let ws = WorkspaceId("ws-s5-ledger-history".to_string());
    let ClientReply::Json { data: created, .. } = engine
        .execute_e2ee_command(&ws, "create_group", json!({}))
        .await
        .expect("create_group")
    else {
        panic!("json");
    };
    let genesis_hash = created["genesisHash"].as_str().unwrap().to_string();
    let gid = crate::util::decode_hex_32(&genesis_hash, "genesisHash").unwrap();
    engine
        .execute_e2ee_command(&ws, "sync_ledger", json!({ "genesisHash": genesis_hash }))
        .await
        .expect("sync_ledger");

    // Fetch canonical events from SimControlCloud so our audit mock serves the exact ledger.
    let sim_page = sim_cloud
        .fetch_ledger_events(&gid, 0, 129)
        .await
        .expect("sim events");
    let full_records: Vec<String> = sim_page
        .events
        .iter()
        .map(|ev| hex::encode(&ev.signed_event_cbor))
        .collect();
    assert!(!full_records.is_empty());

    let local_before_audit = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "local" }),
        )
        .await
        .expect("local e2eeLedgerHistory");
    let head_hash = local_before_audit["headHash"].as_str().unwrap().to_string();
    assert_eq!(local_before_audit["totalLength"], full_records.len() as u64);
    assert_eq!(local_before_audit["auditedFullHistory"], false);
    let genesis_record_hex = full_records[0].clone();

    *cloud.records_hex.lock() = full_records.clone();
    *cloud.genesis_hash.lock() = genesis_hash.clone();
    *cloud.head_hash.lock() = head_hash.clone();

    // Simulate sparse snapshot-joined local records: retain only genesis (index 0).
    let mut sparse_map = std::collections::BTreeMap::new();
    sparse_map.insert(0u64, genesis_record_hex);
    engine
        .desktop_ledger_records
        .write()
        .insert(ws.clone(), sparse_map);

    let local = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "local" }),
        )
        .await
        .expect("local e2eeLedgerHistory");
    assert_eq!(local["workspaceId"], ws.0);
    assert_eq!(local["genesisHash"], genesis_hash);
    assert_eq!(local["headHash"], head_hash);
    assert_eq!(local["totalLength"], full_records.len() as u64);
    let local_records = local["records"].as_array().unwrap();
    assert_eq!(local_records.len(), 1);
    assert_eq!(local_records[0]["index"], 0);
    assert_eq!(local_records[0]["operationType"], "genesis");

    // Audit mode replays from genesis, verifies stateDigest, returns full records,
    // and leaves local sparse records untouched.
    let audited = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "audit" }),
        )
        .await
        .expect("audit e2eeLedgerHistory");
    assert_eq!(audited["auditedFullHistory"], true);
    assert_eq!(
        audited["records"].as_array().unwrap().len(),
        full_records.len()
    );
    assert_eq!(
        engine.load_workspace_records_and_position(&ws).0.len(),
        1,
        "audit mode must never mutate local sparse records"
    );

    // Endpoint conflict is rejected fail-closed.
    cloud.conflict_mode.store(true, Ordering::SeqCst);
    let err = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "audit" }),
        )
        .await
        .expect_err("endpoint conflict must fail audit");
    assert!(
        err.to_string().contains("e2ee_audit_endpoint_conflict"),
        "expected e2ee_audit_endpoint_conflict, got {err}"
    );

    // Losing access to the device key must not turn a device audit into an
    // account-only request. The local verified history stays readable.
    cloud.conflict_mode.store(false, Ordering::SeqCst);
    kek.wrapped.lock().clear();
    let audit_error = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "audit" }),
        )
        .await
        .expect_err("audit needs the bound device credential");
    assert_eq!(audit_error.kind, PortErrorKind::Forbidden);
    let retained = engine
        .execute_s5_rpc(
            "e2eeLedgerHistory",
            json!({ "workspaceId": ws.0, "mode": "local" }),
        )
        .await
        .expect("read local history without unwrapping the device credential");
    assert_eq!(retained["records"], local["records"]);

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn desktop_close_blocks_status_and_refresh_without_dropping_at_rest_key() {
    use crate::ClientReply;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as B64;

    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-close-align-{}",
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
    let at_rest = crate::AtRestKeyRing::new();
    let engine = LoroE2eeRuntimeEngine::new(wire, backend, bridge, store, clock)
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn E2eeBackend>)
        .with_at_rest_key_ring(Arc::clone(&at_rest));
    engine
        .pins
        .load_and_bind(&dir, test_profile().server_id.as_str())
        .expect("bind pins");

    let ws = WorkspaceId("ws-close-align".to_string());
    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": "user-race-owner",
                "requestId": "req_close_align_0001",
                "name": "Close Align",
                "slug": "close-align",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("json");
    };
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": prep["genesisHashHex"],
                "requestId": "req_close_align_0001",
            }),
        )
        .await
        .expect("record");
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "user-race-owner", "readerOwner": "win-1" }),
        )
        .await
        .expect("open");

    assert!(at_rest.key_for(&ws.0).is_some());
    assert!(engine.is_workspace_unlocked(&ws));
    engine
        .execute_e2ee_command(&ws, "desktop_status", json!({}))
        .await
        .expect("status while open");
    engine
        .execute_e2ee_command(&ws, "desktop_refresh", json!({}))
        .await
        .expect("refresh while open");

    engine
        .execute_e2ee_command(
            &ws,
            "desktop_close",
            json!({ "expectedAccountId": "user-race-owner", "readerOwner": "win-1" }),
        )
        .await
        .expect("close");

    let status_err = engine
        .execute_e2ee_command(&ws, "desktop_status", json!({}))
        .await
        .expect_err("desktop_status after close must fail");
    assert_eq!(status_err.message, "e2ee_not_open");

    let refresh_err = engine
        .execute_e2ee_command(&ws, "desktop_refresh", json!({}))
        .await
        .expect_err("desktop_refresh after close must fail");
    assert_eq!(refresh_err.message, "e2ee_not_open");

    let seal_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_seal",
            json!({
                "epoch": 0,
                "room": { "kind": "meta" },
                "context": {
                    "protocol": "loro-streams-crdt-payload-protection",
                    "version": 2,
                    "kind": "update_batch",
                },
                "plaintextB64": B64.encode(b"x"),
                "additionalDataB64": B64.encode(b"aad"),
            }),
        )
        .await
        .expect_err("desktop_seal after close must fail");
    assert_eq!(seal_err.message, "e2ee_not_open");

    // Closing the reader must not lock E2eeRuntime or wipe the at-rest key for syncing rooms.
    assert!(engine.is_workspace_unlocked(&ws));
    assert!(at_rest.key_for(&ws.0).is_some());

    wire_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}
