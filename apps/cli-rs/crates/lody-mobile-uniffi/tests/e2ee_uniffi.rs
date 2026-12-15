use async_trait::async_trait;
use lody_client::{
    ClientE2eeEngine, ClientHostBridge, ClientStartConfig, LodyClientPort, LodyClientRuntime,
    LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientConfig, MobileClientError, MobileClientEvent,
    MobileClientEventKind, MobileClientEventKindV2, MobileClientEventV2, MobileE2eeState,
    MobileE2eeStateV2, MobileEventListener, MobileEventListenerV2, MobileExternalDocUpdate,
    MobileKekCustodyBridge, MobileLoroKekCustody, MobilePasskeyAssertionOutcome,
    MobilePasskeyBridge, MobilePasskeyBridgeV2, MobilePasskeyRegistrationOutcome,
    create_mobile_lody_client,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortResult, StreamsSyncToken,
    UserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::{E2eeBackend, KekCustody, MemE2eeStore, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, KEYRING_SECRET_FRAME_TAG, RpcResult, ServerMessage, TxId,
    decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

struct MockAuth;
impl MobileAuthBridge for MockAuth {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some("mobile-auth-tok".to_string()))
    }
}

#[derive(Default)]
struct MockMobileKek {
    deleted: Mutex<Vec<(String, String)>>,
    last_wrapped_len: Mutex<Option<usize>>,
}

impl MobileKekCustodyBridge for MockMobileKek {
    fn wrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        plaintext_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        let mut out = vec![0xCC];
        out.extend_from_slice(&plaintext_kek);
        *self.last_wrapped_len.lock().expect("lock") = Some(out.len());
        Ok(out)
    }

    fn unwrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        wrapped_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        if wrapped_kek.first() != Some(&0xCC) {
            return Err(MobileClientError::invalid_input("invalid wrapped frame"));
        }
        Ok(wrapped_kek[1..].to_vec())
    }

    fn delete_kek(&self, namespace: String, key_id: String) -> Result<(), MobileClientError> {
        self.deleted
            .lock()
            .expect("deleted")
            .push((namespace, key_id));
        Ok(())
    }
}

struct MockPasskey;
impl MobilePasskeyBridge for MockPasskey {
    fn create_credential(
        &self,
        challenge: Vec<u8>,
        _rp_id: String,
        _user_id: String,
    ) -> Result<Vec<u8>, MobileClientError> {
        Ok(challenge)
    }

    fn get_assertion(
        &self,
        challenge: Vec<u8>,
        _rp_id: String,
        _allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<Vec<u8>, MobileClientError> {
        Ok(challenge)
    }
}

#[derive(Default)]
struct RecordingListener {
    events: Mutex<Vec<MobileClientEvent>>,
    notify: Condvar,
}

impl RecordingListener {
    fn snapshot(&self) -> Vec<MobileClientEvent> {
        self.events.lock().expect("events").clone()
    }

    fn wait_until<F>(&self, timeout: std::time::Duration, mut pred: F) -> bool
    where
        F: FnMut(&[MobileClientEvent]) -> bool,
    {
        let guard = self.events.lock().expect("events");
        let (final_guard, _res) = self
            .notify
            .wait_timeout_while(guard, timeout, |events| !pred(events))
            .expect("condvar");
        pred(&final_guard)
    }
}

impl MobileEventListener for RecordingListener {
    fn on_client_event(&self, event: MobileClientEvent) {
        self.events.lock().expect("events").push(event);
        self.notify.notify_all();
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct BackendAuth;
#[async_trait]
impl AuthAndAccessPort for BackendAuth {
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
        Ok(Some(UserId("mobile-u1".to_string())))
    }
}

struct BackendStreams;
#[async_trait]
impl StreamsTokenPort for BackendStreams {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

struct TestControlBackend {
    profile: ServerProfile,
    auth: BackendAuth,
    streams: BackendStreams,
}

impl LodyControlBackend for TestControlBackend {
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

fn spawn_repo_client(
    rt: &tokio::runtime::Runtime,
) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    rt.block_on(async {
        let (client_io, server_io) = duplex(128 * 1024);
        let task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            let mut tx = 1u64;
            let mut docs_raw: BTreeMap<(String, String), String> = BTreeMap::new();
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                    let Ok((k_env, _)) = decode_keyring_secret_frame(&body) else {
                        continue;
                    };
                    tx += 1;
                    let msg = ServerMessage::Ok {
                        req_id: k_env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                    continue;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                tx += 1;
                let data = match env.request {
                    ClientRequest::LoroExportRaw { namespace, room } => {
                        let bytes_b64 = docs_raw
                            .get(&(namespace, room.id))
                            .cloned()
                            .unwrap_or_default();
                        RpcResult::RawBytes {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            bytes_b64,
                        }
                    }
                    ClientRequest::LoroImportRaw {
                        namespace,
                        room,
                        bytes_b64,
                        ..
                    } => {
                        docs_raw.insert((namespace, room.id), bytes_b64);
                        RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        }
                    }
                    ClientRequest::FlockSubscribeChanges { .. }
                    | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                        sub_id: tx,
                        tx_id: TxId(tx),
                        room_tx_id: TxId(0),
                        snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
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
        let client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (client, task)
    })
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-mobile-e2ee".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://lody.ai".to_string(),
            site_origin: Some("https://lody.ai".to_string()),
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

fn exec_mobile_e2ee(
    client: &lody_mobile_uniffi::MobileLodyClient,
    ws: &str,
    action: &str,
    payload: Value,
) -> Result<Value, MobileClientError> {
    let cmd = json!({
        "schemaVersion": 1,
        "command": {
            "domain": "e2ee",
            "action": action,
            "workspace_id": ws,
            "payload": payload,
        }
    });
    let raw = client.execute_json(cmd.to_string())?;
    let parsed: Value = serde_json::from_str(&raw)?;
    Ok(parsed["reply"]["data"].clone())
}

#[test]
fn mobile_loro_kek_custody_bridges_directly_to_loro_e2ee_kek_custody() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("rt");
    let bridge = Arc::new(MockMobileKek::default());
    let custody = MobileLoroKekCustody::new(
        Arc::clone(&bridge) as Arc<dyn MobileKekCustodyBridge>,
        "ws-m",
        "mobile-keychain",
    );
    let dek = [0x99u8; 32];
    let blob = rt
        .block_on(custody.wrap_kek("k-mobile", b"scope-aad-1", &dek))
        .expect("wrap");
    let unwrapped = rt
        .block_on(custody.unwrap_kek("k-mobile", b"scope-aad-1", &blob))
        .expect("unwrap");
    assert_eq!(*unwrapped, dek);

    let bad_aad = rt
        .block_on(custody.unwrap_kek("k-mobile", b"scope-aad-2", &blob))
        .expect_err("aad mismatch must fail");
    assert!(matches!(bad_aad, loro_e2ee::KekError::UnwrapFailed(_)));

    rt.block_on(custody.delete_kek("k-mobile")).expect("delete");
    assert_eq!(
        bridge.deleted.lock().expect("deleted").as_slice(),
        &[("ws-m".to_string(), "k-mobile".to_string())]
    );
}

#[test]
fn mobile_lody_client_drives_real_e2ee_pairing_rotation_lock_unlock_and_events() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("rt");
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = test_profile();

    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_E2EE_DIR: AtomicU64 = AtomicU64::new(1);
    let seq = NEXT_E2EE_DIR.fetch_add(1, Ordering::Relaxed);
    let dir_a =
        std::env::temp_dir().join(format!("lody-mobile-e2ee-a-{}-{seq}", std::process::id()));
    let dir_b =
        std::env::temp_dir().join(format!("lody-mobile-e2ee-b-{}-{seq}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
    std::fs::create_dir_all(&dir_a).expect("create dir_a");
    std::fs::create_dir_all(&dir_b).expect("create dir_b");

    // Setup Mobile Client A (Admin) and Mobile Client B (Peer) with real MobileKekCustodyBridge.
    let (repo_a, task_a) = spawn_repo_client(&rt);
    let (repo_b, task_b) = spawn_repo_client(&rt);

    let mobile_a = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: dir_a.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("create mobile A");
    let mobile_b = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: dir_b.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("create mobile B");

    let events_a = Arc::new(RecordingListener::default());
    let events_b = Arc::new(RecordingListener::default());

    struct ArcListener(Arc<RecordingListener>);
    impl MobileEventListener for ArcListener {
        fn on_client_event(&self, event: MobileClientEvent) {
            self.0.on_client_event(event);
        }
        fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
            self.0.on_external_doc_update(update);
        }
    }

    mobile_a
        .start(
            Box::new(MockAuth),
            Some(Box::new(MockMobileKek::default())),
            Some(Box::new(MockPasskey)),
            Box::new(ArcListener(Arc::clone(&events_a))),
        )
        .expect("start mobile A");
    mobile_b
        .start(
            Box::new(MockAuth),
            Some(Box::new(MockMobileKek::default())),
            Some(Box::new(MockPasskey)),
            Box::new(ArcListener(Arc::clone(&events_b))),
        )
        .expect("start mobile B");

    let attach_runtime =
        |mobile: &lody_mobile_uniffi::MobileLodyClient, repo: Arc<RepoClient>, rt_dir: PathBuf| {
            let host_bridge = mobile
                .host_bridge_adapter()
                .expect("lock")
                .expect("host bridge");
            let backend = Arc::new(TestControlBackend {
                profile: profile.clone(),
                auth: BackendAuth,
                streams: BackendStreams,
            });
            let engine = Arc::new(
                LoroE2eeRuntimeEngine::new(
                    Arc::clone(&repo),
                    Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                    Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
                    Arc::new(MemE2eeStore::new()),
                    Arc::clone(&clock) as Arc<dyn ClockPort>,
                )
                .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
            );
            let runtime = Arc::new(LodyClientRuntime::new(
                repo,
                backend,
                host_bridge,
                engine as Arc<dyn ClientE2eeEngine>,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            ));
            rt.block_on(runtime.start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: rt_dir,
                initial_workspace_id: None,
                read_only_offline: true,
            }))
            .expect("runtime start");
            mobile
                .attach_client_port(runtime as Arc<dyn LodyClientPort>)
                .expect("attach");
        };

    attach_runtime(&mobile_a, repo_a, dir_a.join("rt"));
    attach_runtime(&mobile_b, repo_b, dir_b.join("rt"));

    let ws = "ws-mobile-e2ee";
    let member_id_hex = "aa".repeat(16);

    // 1. Admin creates encrypted group via MobileLodyClient::execute_json.
    let created = exec_mobile_e2ee(
        &mobile_a,
        ws,
        "create_group",
        json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
    )
    .expect("mobile create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesis")
        .to_string();

    assert!(matches!(
        mobile_a
            .e2ee_state_v2(ws.to_string())
            .expect("fresh Rust state"),
        Some(MobileE2eeStateV2::Unlocked { epoch: Some(0), .. })
    ));

    // Active workspace + raw external doc bridge & Today engine work on unlocked encrypted workspace!
    mobile_a
        .execute_json(format!(
            r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"set_active","workspace_id":"{ws}","payload":{{}}}}}}"#
        ))
        .expect("set_active");
    let opened = mobile_a
        .open_external_doc(ws.to_string(), "today-mobile-u1-2026-12-11".to_string())
        .expect("open encrypted external doc");
    mobile_a
        .apply_external_doc_update(opened.handle_id.clone(), vec![0x01, 0x02, 0x03])
        .expect("apply encrypted external doc update");
    mobile_a
        .close_external_doc(opened.handle_id)
        .expect("close external doc");

    mobile_b
        .execute_json(format!(
            r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"{ws}","payload":{{"mode":"encrypted","genesis_hash":"{genesis_hash}"}}}}}}"#
        ))
        .expect("pin peer encrypted workspace");
    mobile_b
        .mark_legacy_ts_e2ee_workspace(ws.to_string())
        .expect("supply the host marker");
    assert!(matches!(
        mobile_b.e2ee_state_v2(ws.to_string()).expect("legacy state"),
        Some(MobileE2eeStateV2::LocalDataIncompatible { workspace_id, reason })
            if workspace_id == ws && reason.contains("Recovery Vault")
    ));
    let blocked = exec_mobile_e2ee(&mobile_b, ws, "unlock", json!({}))
        .expect("unlock returns the recovery state");
    assert_eq!(blocked["state"]["phase"], "local-data-incompatible");
    assert_eq!(blocked["locked"], true);

    // 2. Peer initiates pairing -> Admin approves -> Peer completes.
    let pair_init = exec_mobile_e2ee(
        &mobile_b,
        ws,
        "pair_initiate",
        json!({
            "genesisHash": genesis_hash,
            "account": "alice@lody",
            "deviceName": "iPad",
            "memberId": member_id_hex,
        }),
    )
    .expect("mobile pair_initiate");
    let code = pair_init["pairingCode"].as_str().expect("code");
    let peer_dev = pair_init["deviceId"].as_str().expect("deviceId");

    let _approved = exec_mobile_e2ee(
        &mobile_a,
        ws,
        "pair_approve",
        json!({ "pairingCode": code }),
    )
    .expect("mobile pair_approve");
    let completed = exec_mobile_e2ee(
        &mobile_b,
        ws,
        "pair_complete",
        json!({ "userId": "alice@lody", "memberId": member_id_hex }),
    )
    .expect("mobile pair_complete");
    assert_eq!(completed["genesisHash"], genesis_hash);
    assert!(matches!(
        mobile_b
            .e2ee_state_v2(ws.to_string())
            .expect("paired Rust state"),
        Some(MobileE2eeStateV2::Unlocked { epoch: Some(0), .. })
    ));

    // 3. Rotate epoch, lock, unlock, rewrap KEK, and revoke device!
    let rot =
        exec_mobile_e2ee(&mobile_a, ws, "rotate_epoch", json!({})).expect("mobile rotate_epoch");
    assert_eq!(rot["epoch"], 1);
    let _synced = exec_mobile_e2ee(&mobile_b, ws, "sync_envelopes", json!({}))
        .expect("mobile sync_envelopes");

    let _rewrap = exec_mobile_e2ee(
        &mobile_b,
        ws,
        "rewrap_kek",
        json!({ "newKeyId": "mobile-k2" }),
    )
    .expect("mobile rewrap_kek");

    let _locked = exec_mobile_e2ee(&mobile_b, ws, "lock", json!({})).expect("mobile lock");
    let locked_doc = mobile_b
        .open_external_doc(ws.to_string(), "today-mobile-u1-2026-12-11".to_string())
        .expect_err("locked mobile workspace must block external doc");
    assert!(matches!(
        locked_doc,
        MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
    ));

    let unlocked = exec_mobile_e2ee(&mobile_b, ws, "unlock", json!({})).expect("mobile unlock");
    assert_eq!(unlocked["locked"], false);

    let _revoked = exec_mobile_e2ee(
        &mobile_a,
        ws,
        "revoke_device",
        json!({ "targetDeviceId": peer_dev }),
    )
    .expect("mobile revoke_device");
    let wipe_err = exec_mobile_e2ee(&mobile_b, ws, "sync_ledger", json!({}))
        .expect_err("revoked peer triggers pending_wipe");
    assert!(matches!(
        wipe_err,
        MobileClientError::Failed { ref code, .. } if code == "forbidden"
    ));

    let has_all_states = |ev_list: &[MobileClientEvent]| {
        let mut saw_unlocked = false;
        let mut saw_locked = false;
        let mut saw_pending_wipe = false;
        for ev in ev_list {
            if let MobileClientEventKind::E2ee { state } = &ev.kind {
                match state {
                    MobileE2eeState::Unlocked { .. } => saw_unlocked = true,
                    MobileE2eeState::Locked { .. } => saw_locked = true,
                    MobileE2eeState::PinRejected { reason, .. }
                        if reason.starts_with("pending_wipe:") =>
                    {
                        saw_pending_wipe = true;
                    }
                    _ => {}
                }
            }
        }
        saw_unlocked && saw_locked && saw_pending_wipe
    };
    assert!(
        events_b.wait_until(std::time::Duration::from_secs(2), has_all_states),
        "mobile listener must see Unlocked, Locked, and pending_wipe, saw: {:?}",
        events_b.snapshot()
    );
    drop(events_a);

    mobile_a.stop().expect("stop A");
    mobile_b.stop().expect("stop B");
    task_a.abort();
    task_b.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[test]
fn sqlite_store_cold_start_encrypted_pin_reports_locked_and_v2_exports_work() {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "lody-mobile-sqlite-cold-{}-{id}",
        std::process::id()
    ));
    if dir.exists() {
        let _rm = std::fs::remove_dir_all(&dir);
    }
    std::fs::create_dir_all(&dir).expect("temp dir");
    let db_path = dir.join("e2ee.sqlite3");

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("rt");
    let cloud = Arc::new(SimControlCloud::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let mut profile = test_profile();
    profile.discovery.capabilities = BackendCapabilities::local_only();
    profile.discovery.capabilities.rpc_secret_v2 = true;
    let ws = "ws-sqlite-cold";
    let member_id_hex = "55".repeat(16);

    let kek = Arc::new(MockMobileKek::default());
    struct ArcKek(Arc<MockMobileKek>);
    impl MobileKekCustodyBridge for ArcKek {
        fn wrap_kek(
            &self,
            ns: String,
            kid: String,
            p: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            self.0.wrap_kek(ns, kid, p)
        }
        fn unwrap_kek(
            &self,
            ns: String,
            kid: String,
            w: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            self.0.unwrap_kek(ns, kid, w)
        }
        fn delete_kek(&self, ns: String, kid: String) -> Result<(), MobileClientError> {
            self.0.delete_kek(ns, kid)
        }
    }

    struct V2Passkey;
    impl MobilePasskeyBridgeV2 for V2Passkey {
        fn create_credential_v2(
            &self,
            challenge: Vec<u8>,
            _rp_id: String,
            _user_id: String,
        ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError> {
            Ok(MobilePasskeyRegistrationOutcome {
                credential_id: challenge,
                user_verified: true,
                prf_enabled: true,
                prf_output: Some(vec![0x77u8; 32]),
                attestation_object: None,
                client_data_json: None,
            })
        }

        fn get_assertion_v2(
            &self,
            _challenge: Vec<u8>,
            _rp_id: String,
            allow_credential_ids: Vec<Vec<u8>>,
        ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError> {
            Ok(MobilePasskeyAssertionOutcome {
                credential_id: allow_credential_ids.into_iter().next().unwrap_or_default(),
                user_verified: true,
                prf_enabled: true,
                prf_output: Some(vec![0x77u8; 32]),
                authenticator_data: None,
                client_data_json: None,
                signature: None,
            })
        }
    }

    #[derive(Default)]
    struct V2Listener {
        events: Mutex<Vec<MobileClientEventV2>>,
    }
    impl MobileEventListenerV2 for V2Listener {
        fn on_client_event_v2(&self, event: MobileClientEventV2) {
            self.events.lock().expect("v2").push(event);
        }
        fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
    }

    // Boot 1: Create encrypted group on real SqliteE2eeStore.
    let (repo_1, task_1) = spawn_repo_client(&rt);
    let mobile_1 = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("create mobile_1");
    let listener_1 = Arc::new(V2Listener::default());
    struct ArcV2(Arc<V2Listener>);
    impl MobileEventListenerV2 for ArcV2 {
        fn on_client_event_v2(&self, ev: MobileClientEventV2) {
            self.0.on_client_event_v2(ev);
        }
        fn on_external_doc_update(&self, u: MobileExternalDocUpdate) {
            self.0.on_external_doc_update(u);
        }
    }
    mobile_1
        .start_v2(
            Box::new(MockAuth),
            Some(Box::new(ArcKek(Arc::clone(&kek)))),
            Some(Box::new(V2Passkey)),
            Box::new(ArcV2(Arc::clone(&listener_1))),
        )
        .expect("start_v2");
    let store_1 = Arc::new(SqliteE2eeStore::open(&db_path).expect("sqlite open 1"));
    let host_1 = mobile_1
        .host_bridge_adapter()
        .expect("lock")
        .expect("host 1");
    let backend_1 = Arc::new(TestControlBackend {
        profile: profile.clone(),
        auth: BackendAuth,
        streams: BackendStreams,
    });
    let engine_1 = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_1),
            Arc::clone(&backend_1) as Arc<dyn LodyControlBackend>,
            host_1,
            store_1,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
    );
    let rt_1 = Arc::new(LodyClientRuntime::new(
        repo_1,
        backend_1,
        mobile_1.host_bridge_adapter().expect("lock").expect("host"),
        Arc::clone(&engine_1) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    rt.block_on(rt_1.start(ClientStartConfig {
        server_profile: profile.clone(),
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    }))
    .expect("rt_1 start");
    mobile_1
        .attach_client_port(Arc::clone(&rt_1) as Arc<dyn LodyClientPort>)
        .expect("attach 1");

    let created = exec_mobile_e2ee(
        &mobile_1,
        ws,
        "create_group",
        json!({ "userId": "alice@lody", "membershipId": member_id_hex }),
    )
    .expect("create_group");
    let genesis_hash = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let subkeys = mobile_1
        .export_notification_keys(ws.to_string(), Some(3))
        .expect("export_notification_keys");
    assert_eq!(subkeys.len(), 1);
    assert_eq!(subkeys[0].epoch, 0);
    assert_eq!(subkeys[0].subkey_hex.len(), 64);

    let devices = mobile_1
        .list_devices_v2(ws.to_string())
        .expect("list_devices_v2");
    assert_eq!(devices.len(), 1);
    let v2_state = mobile_1
        .e2ee_state_v2(ws.to_string())
        .expect("state_v2")
        .expect("some state");
    assert!(matches!(
        v2_state,
        MobileE2eeStateV2::Unlocked { epoch: Some(0), .. }
    ));
    assert!(
        listener_1
            .events
            .lock()
            .expect("v2")
            .iter()
            .any(|e| matches!(
                e.kind,
                MobileClientEventKindV2::E2ee {
                    state: MobileE2eeStateV2::Unlocked { epoch: Some(0), .. }
                }
            ))
    );
    mobile_1.stop().expect("stop 1");
    drop(engine_1);
    drop(rt_1);
    task_1.abort();

    // Boot 2: Cold restart against the SAME SqliteE2eeStore MUST report `Locked` (not `Unlocked`!) until unlocked!
    let (repo_2, task_2) = spawn_repo_client(&rt);
    let mobile_2 = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("create mobile_2");
    let listener_2 = Arc::new(V2Listener::default());
    mobile_2
        .start_v2(
            Box::new(MockAuth),
            Some(Box::new(ArcKek(Arc::clone(&kek)))),
            Some(Box::new(V2Passkey)),
            Box::new(ArcV2(Arc::clone(&listener_2))),
        )
        .expect("start_v2 2");
    let store_2 = Arc::new(SqliteE2eeStore::open(&db_path).expect("sqlite open 2"));
    let host_2 = mobile_2
        .host_bridge_adapter()
        .expect("lock")
        .expect("host 2");
    let backend_2 = Arc::new(TestControlBackend {
        profile: profile.clone(),
        auth: BackendAuth,
        streams: BackendStreams,
    });
    let engine_2 = Arc::new(
        LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_2),
            Arc::clone(&backend_2) as Arc<dyn LodyControlBackend>,
            Arc::clone(&host_2),
            store_2,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>),
    );
    let rt_2 = Arc::new(LodyClientRuntime::new(
        repo_2,
        backend_2,
        host_2,
        Arc::clone(&engine_2) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    rt.block_on(rt_2.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    }))
    .expect("rt_2 start");
    mobile_2
        .attach_client_port(Arc::clone(&rt_2) as Arc<dyn LodyClientPort>)
        .expect("attach 2");

    let legacy_ws = "ws-sqlite-legacy";
    let legacy_genesis = "c1".repeat(32);
    mobile_2
        .execute_json(format!(
            r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"{legacy_ws}","payload":{{"mode":"encrypted","genesis_hash":"{legacy_genesis}"}}}}}}"#
        ))
        .expect("pin legacy workspace");
    mobile_2
        .mark_legacy_ts_e2ee_workspace(legacy_ws.to_string())
        .expect("supply legacy marker");
    exec_mobile_e2ee(&mobile_2, legacy_ws, "status", json!({})).expect("legacy status");
    assert!(listener_2.events.lock().expect("v2").iter().any(|event| {
        matches!(
            &event.kind,
            MobileClientEventKindV2::E2ee {
                state: MobileE2eeStateV2::LocalDataIncompatible { workspace_id, .. },
            } if workspace_id == legacy_ws
        )
    }));

    // Re-seed persisted encrypted workspace pin on cold start (as catalog metadata does on boot).
    mobile_2
        .execute_json(format!(
            r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"{ws}","payload":{{"mode":"encrypted","genesis_hash":"{genesis_hash}"}}}}}}"#,
        ))
        .expect("pin encrypted mode on cold start");

    mobile_2
        .mark_legacy_ts_e2ee_workspace(ws.to_string())
        .expect("supply legacy marker on cold start");
    let cold_state = mobile_2
        .e2ee_state_v2(ws.to_string())
        .expect("cold state_v2")
        .expect("some cold state");
    assert!(
        matches!(
            cold_state,
            MobileE2eeStateV2::Locked {
                genesis_hash: Some(ref g),
                ..
            } if g == &genesis_hash
        ),
        "cold start on persisted SqliteE2eeStore with encrypted workspace pin must be Locked, got {cold_state:?}"
    );
    let _unlocked =
        exec_mobile_e2ee(&mobile_2, ws, "unlock", json!({})).expect("unlock after cold boot");
    let unlocked_v2 = mobile_2
        .e2ee_state_v2(ws.to_string())
        .expect("unlocked state_v2")
        .expect("some unlocked state");
    assert!(matches!(
        unlocked_v2,
        MobileE2eeStateV2::Unlocked { epoch: Some(0), .. }
    ));

    let pending = mobile_2
        .pair_list_pending(ws.to_string())
        .expect("pair_list_pending");
    assert!(pending.is_empty());

    mobile_2.stop().expect("stop 2");
    task_2.abort();
    let _rm = std::fs::remove_dir_all(&dir);
}
