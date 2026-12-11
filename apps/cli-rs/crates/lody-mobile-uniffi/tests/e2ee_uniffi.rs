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
    MobileClientEventKind, MobileE2eeState, MobileEventListener, MobileExternalDocUpdate,
    MobileKekCustodyBridge, MobileLoroKekCustody, MobilePasskeyBridge, create_mobile_lody_client,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortResult, StreamsSyncToken,
    UserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::{E2eeBackend, KekCustody, MemE2eeStore, SimControlCloud};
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

    // Setup Mobile Client A (Admin) and Mobile Client B (Peer) with real MobileKekCustodyBridge.
    let (repo_a, task_a) = spawn_repo_client(&rt);
    let (repo_b, task_b) = spawn_repo_client(&rt);

    let mobile_a = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: "/tmp/lody-mobile-e2ee-a".to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("create mobile A");
    let mobile_b = create_mobile_lody_client(MobileClientConfig {
        server_id: String::new(),
        base_data_dir: "/tmp/lody-mobile-e2ee-b".to_string(),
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

    let attach_runtime = |mobile: &lody_mobile_uniffi::MobileLodyClient, repo: Arc<RepoClient>| {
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
            base_data_dir: PathBuf::from("/tmp/lody-mobile-rt"),
            initial_workspace_id: None,
            read_only_offline: true,
        }))
        .expect("runtime start");
        mobile
            .attach_client_port(runtime as Arc<dyn LodyClientPort>)
            .expect("attach");
    };

    attach_runtime(&mobile_a, repo_a);
    attach_runtime(&mobile_b, repo_b);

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
}
