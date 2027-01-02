#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::ClientReply;
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId as PortUserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::loro_e2ee_core::content::{
    ContentPurpose, derive_content_key_v1, parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee::loro_e2ee_core::pq_sig::{derive_device_p384_key, device_verify};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{envelope_routing, open_epoch_envelope};
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    DeviceEvidenceFields, sign_device_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, KeyBundle};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    Operation, hash_record_bytes, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::{ProtocolProfile, cbor};
use loro_e2ee::{E2eeStore, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, KEYRING_SECRET_FRAME_TAG, RpcResult, ServerMessage, TxId, decode_json_body,
    decode_keyring_secret_frame, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex as SyncMutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lody-pr2-{label}-{}-{}",
        std::process::id(),
        hex::encode(random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

struct Pr2TestBackend {
    profile: ServerProfile,
    account_id: String,
}

#[async_trait]
impl AuthAndAccessPort for Pr2TestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
        Ok(Some(PortUserId(self.account_id.clone())))
    }
}

#[async_trait]
impl StreamsTokenPort for Pr2TestBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for Pr2TestBackend {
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

#[derive(Default)]
struct Pr2TestKekPort {
    wrapped: SyncMutex<BTreeMap<(String, String), Vec<u8>>>,
    unwrap_calls: AtomicUsize,
    unwrap_gate: SyncMutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
}

#[async_trait]
impl KekCustodyPort for Pr2TestKekPort {
    async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .wrapped
            .lock()
            .get(&(ns.to_string(), key_id.to_string()))
            .cloned())
    }
    async fn store_kek(&self, ns: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.wrapped
            .lock()
            .insert((ns.to_string(), key_id.to_string()), wrapped_kek.to_vec());
        Ok(())
    }
    async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
        self.wrapped
            .lock()
            .remove(&(ns.to_string(), key_id.to_string()));
        Ok(())
    }
    async fn wrap_kek(
        &self,
        ns: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let mut out = vec![0x5Au8];
        out.extend_from_slice(plaintext_kek);
        self.wrapped
            .lock()
            .insert((ns.to_string(), key_id.to_string()), out.clone());
        Ok(Some(out))
    }
    async fn unwrap_kek(
        &self,
        ns: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        self.unwrap_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self.unwrap_gate.lock().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        let key = (ns.to_string(), key_id.to_string());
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

struct Pr2TestHostBridge {
    kek: Arc<Pr2TestKekPort>,
}

#[async_trait]
impl ClientHostBridge for Pr2TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("bearer-pr2-test".to_string()))
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

#[derive(Default)]
struct Pr2CloudRpcStub {
    private_calls: SyncMutex<Vec<Value>>,
    private_state: SyncMutex<Value>,
    token_requests: SyncMutex<Vec<String>>,
    appended_records: SyncMutex<Vec<Value>>,
    mailbox_puts: SyncMutex<Vec<Value>>,
    content_token_override: SyncMutex<Option<Value>>,
}

#[async_trait]
impl E2eeCloudRpcPort for Pr2CloudRpcStub {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::PrivateRead { .. } => Ok(Value::Null),
            E2eeConvexEndpoint::PrivatePut { args, .. } => {
                self.private_calls.lock().push(args.clone());
                Ok(json!({"current":args["version"],"status":"stored"}))
            }
            E2eeConvexEndpoint::PrivatePolicy { .. } => Ok(self.private_state.lock().clone()),
            E2eeConvexEndpoint::PrivateDirectory { .. } => Ok(json!({"heads": [], "next": null})),
            E2eeConvexEndpoint::PrivateChange { args, .. } => {
                *self.private_state.lock() = json!({"policy":args["policy"],"grant":null});
                Ok(json!(true))
            }
            E2eeConvexEndpoint::PrivateRelease { args, .. } => {
                self.private_calls.lock().push(args);
                Ok(json!(true))
            }
            E2eeConvexEndpoint::E2eeContentStreamsToken {
                workspace_id,
                credential,
                ..
            } => {
                assert_eq!(
                    credential.len(),
                    64,
                    "must send 32-byte hex device credential"
                );
                self.token_requests.lock().push(workspace_id);
                if let Some(val) = self.content_token_override.lock().clone() {
                    return Ok(val);
                }
                Ok(json!({
                    "token": "streams-grant-v2",
                    "bucketId": "lody-ec",
                    "gatewayBaseUrl": "https://streams.lody.test",
                    "expiresIn": 300,
                    "expiresAt": 1_800_000_000_000u64,
                    "attachmentToken": "att-grant-v2",
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                workspace_id,
                request_id,
                record_hex,
                credential_hash,
                machine_pairing_session_id,
                evidence_hex,
            } => {
                let raw = hex::decode(&record_hex).expect("record hex");
                let hash = hex::encode(
                    hash_record_bytes(&raw, &ProtocolProfile::LODY_V1).expect("hash record"),
                );
                self.appended_records.lock().push(json!({
                    "workspaceId": workspace_id,
                    "requestId": request_id,
                    "recordHex": record_hex,
                    "recordHash": hash,
                    "credentialHash": credential_hash,
                    "machinePairingSessionId": machine_pairing_session_id,
                    "evidenceHex": evidence_hex,
                }));
                Ok(json!({
                    "status": "committed",
                    "recordHash": hash,
                }))
            }
            E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id,
                id,
                frame_hex,
                ..
            } => {
                self.mailbox_puts.lock().push(json!({
                    "workspaceId": workspace_id,
                    "id": id,
                    "frameHex": frame_hex,
                }));
                Ok(json!({
                    "id": id,
                    "frameHex": frame_hex,
                }))
            }
            other => Err(PortError::capability_unavailable(&format!(
                "unmocked endpoint {:?}",
                other
            ))),
        }
    }
}

fn spawn_pr2_repo_client() -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = duplex(128 * 1024);
    let srv = tokio::spawn(async move {
        let (mut r, mut w) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while r.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if r.read_exact(&mut body).await.is_err() {
                break;
            }
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                if let Ok((k_env, _)) = decode_keyring_secret_frame(&body) {
                    let reply = ServerMessage::Ok {
                        req_id: k_env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                            receiving_held: false,
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (w.write_all(&frame).await.is_err() || w.flush().await.is_err())
                    {
                        break;
                    }
                }
                continue;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (w.write_all(&frame).await.is_err() || w.flush().await.is_err())
            {
                break;
            }
        }
    });
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (repo, srv)
}

fn pr2_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.test".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "pr2-test".to_string(),
            control_api_url: "https://api.lody.test".to_string(),
            auth_issuer_url: "https://api.lody.test".to_string(),
            site_origin: Some("https://api.lody.test".to_string()),
            auth_methods: Vec::new(),
            streams_sync_url: Some("https://streams.lody.test".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

async fn setup_pr2_engine_with_workspace(
    dir: &Path,
    account_id: &str,
    ws: &WorkspaceId,
) -> (
    Arc<LoroE2eeRuntimeEngine>,
    Arc<Pr2CloudRpcStub>,
    String,
    tokio::task::JoinHandle<()>,
) {
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge { kek });
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(dir, ServerId::official_cloud().as_str())
        .expect("bind pins dir");

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr2_content_001",
                "name": "PR2 Vault",
                "slug": "pr2-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("expected json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hex,
                "requestId": "req_pr2_content_001",
            }),
        )
        .await
        .expect("record created");
    engine
        .execute_e2ee_command(
            ws,
            "desktop_open",
            json!({
                "expectedAccountId": account_id,
                "readerOwner": "win-1",
            }),
        )
        .await
        .expect("desktop open");

    (engine, cloud, genesis_hex, srv)
}

#[tokio::test]
async fn next_personal_reader_reopens_retained_custody_and_isolates_leases_without_supply() {
    use crate::e2ee::DesktopPersonalState;
    use loro_e2ee::E2eeBackend;
    let dir = make_temp_dir("next-reader");
    let ws = WorkspaceId("ws-next".to_owned());
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let request_id = "req_next_reader_001";
    let backend = Arc::new(Pr2TestBackend {
        profile: pr2_profile(),
        account_id: account.into(),
    });
    let bridge = Arc::new(Pr2TestHostBridge {
        kek: Arc::new(Pr2TestKekPort::default()),
    });
    let sim = Arc::new(loro_e2ee::SimControlCloud::default());
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let (repo, server) = spawn_pr2_repo_client();
    let make_engine = || {
        let engine = LoroE2eeRuntimeEngine::new(
            repo.clone(),
            backend.clone(),
            bridge.clone(),
            Arc::new(SqliteE2eeStore::open(dir.join("reader.sqlite3")).unwrap()),
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_blind_backend(sim.clone())
        .with_cloud_rpc(cloud.clone());
        engine
            .pins
            .load_and_bind(&dir, ServerId::official_cloud().as_str())
            .unwrap();
        engine
    };
    let original = make_engine();
    let ClientReply::Json { data, .. } = original.execute_e2ee_command(
        &WorkspaceId("__account__".into()), "desktop_prepare_creation",
        json!({"accountId":account,"name":"Next Reader","slug":"next-reader","requestId":request_id}),
    ).await.expect("prepare the personal workspace") else { panic!("missing genesis") };
    let genesis = data["genesisHashHex"].as_str().unwrap();
    let gid: [u8; 32] = hex::decode(genesis).unwrap().try_into().unwrap();
    sim.append_ledger_event(
        &gid,
        0,
        hex::decode(data["genesisRecordHex"].as_str().unwrap()).unwrap(),
    )
    .await
    .unwrap();
    original
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({"workspaceId":ws.0,"genesisHash":genesis,"requestId":request_id}),
        )
        .await
        .expect("bind the new workspace");
    drop(original);
    let engine = make_engine();
    assert!(
        engine
            .desktop_personal_state(&ws, "other-account")
            .await
            .is_err()
    );
    assert_eq!(
        engine.desktop_personal_state(&ws, account).await.unwrap(),
        DesktopPersonalState::Locked
    );
    assert!(!engine.workspaces.read().contains_key(&ws));
    assert!(!engine.is_workspace_unlocked(&ws));
    assert!(
        engine
            .desktop_personal_read(&ws, "other-account", "one", true)
            .await
            .is_err()
    );
    assert!(!engine.has_open_desktop_reader(&ws));
    let first = engine
        .desktop_personal_read(&ws, account, "one", true)
        .await
        .unwrap();
    assert_eq!(
        engine.desktop_personal_state(&ws, account).await.unwrap(),
        DesktopPersonalState::Ready
    );
    let second = engine
        .desktop_personal_read(&ws, account, "two", true)
        .await
        .unwrap();
    assert!(first == second);
    assert_eq!(first.genesis, genesis);
    assert_eq!(first.ledger_head, genesis);
    assert!(engine.owns_desktop_reader(&ws, account, "one", first.generation));
    assert!(!engine.owns_desktop_reader(&ws, account, "forged", first.generation));
    assert!(
        engine
            .desktop_personal_read(&ws, account, "forged", false)
            .await
            .is_err()
    );
    engine.release_desktop_reader(&ws, "one");
    assert!(
        engine
            .desktop_personal_read(&ws, account, "one", false)
            .await
            .is_err()
    );
    assert!(
        engine
            .desktop_personal_read(&ws, account, "two", false)
            .await
            .unwrap()
            == second
    );
    assert!(cloud.appended_records.lock().is_empty());
    assert!(cloud.mailbox_puts.lock().is_empty());
    let device: [u8; 32] = hex::decode(&second.device).unwrap().try_into().unwrap();
    let mut ledger = engine
        .load_retained_ledger_view(gid)
        .await
        .unwrap()
        .inspect_state();
    ledger.devices.get_mut(&device).unwrap().kind = DeviceKind::Machine;
    assert!(LoroE2eeRuntimeEngine::personal_membership(&ledger, &device, account).is_err());
    ledger.devices.remove(&device);
    assert!(LoroE2eeRuntimeEngine::personal_membership(&ledger, &device, account).is_err());
    engine.clear_runtime_secrets().await;
    assert!(!engine.owns_desktop_reader(&ws, account, "two", second.generation));
    assert!(
        engine
            .desktop_personal_read(&ws, account, "two", false)
            .await
            .is_err()
    );
    drop(engine);
    // A native unwrap can finish after a reset. The old operation must not
    // publish a lease or claim that the replacement workspace is unlocked.
    let reopened = make_engine();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *bridge.kek.unwrap_gate.lock() = Some((entered.clone(), release.clone()));
    let mut opening = Box::pin(reopened.desktop_personal_read(&ws, account, "late", true));
    tokio::select! {
        () = entered.notified() => {}
        _ = &mut opening => panic!("open skipped the native unwrap"),
    }
    reopened.private_rings.lock().reset_workspace(&ws);
    release.notify_one();
    assert!(opening.await.is_err());
    assert!(!reopened.has_open_desktop_reader(&ws));
    assert!(!reopened.is_workspace_unlocked(&ws));
    drop(reopened);
    // A retained pending wipe wins over an otherwise valid device. Looking
    // at its state or reconnecting must not acknowledge or reset that wipe.
    let revoked = make_engine();
    let scope = revoked.custody_scope(gid);
    let mut row = revoked.store.load(&scope).await.unwrap().unwrap();
    row.safety_flags.pending_wipe = Some(loro_e2ee::PendingWipe {
        reason: loro_e2ee::WipeReason::DeviceRevoked,
        detected_at_ms: 1,
        ledger_position: 1,
        ledger_head: gid,
    });
    let rev = revoked
        .store
        .save_atomic(&scope, Some(row.rev), &row)
        .await
        .unwrap();
    assert_eq!(
        revoked.desktop_personal_state(&ws, account).await.unwrap(),
        DesktopPersonalState::AccessLost
    );
    assert!(
        revoked
            .desktop_personal_read(&ws, account, "revoked", true)
            .await
            .is_err()
    );
    assert!(!revoked.has_open_desktop_reader(&ws));
    assert!(!revoked.is_workspace_unlocked(&ws));
    let after = revoked.store.load(&scope).await.unwrap().unwrap();
    assert_eq!(after.rev, rev);
    assert!(after.safety_flags.pending_wipe.is_some());
    drop(revoked);
    server.abort();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn e2ee_pr2_content_crypto_seal_open_and_streams_token() {
    let dir = make_temp_dir("content");
    let ws = WorkspaceId("ws-pr2-content".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, cloud, _genesis, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;

    // 1. contentStreamsToken passes device credential + rejectedToken + rpcOnly
    let ClientReply::Json { data: tok, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_content_streams_token",
            json!({ "rejectedToken": "stale-tok", "rpcOnly": true }),
        )
        .await
        .expect("desktop_content_streams_token must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(tok["token"], "streams-grant-v2");
    assert_eq!(tok["bucketId"], "lody-ec");
    assert_eq!(*cloud.token_requests.lock(), vec![ws.0.clone()]);

    // 2. seal + openContent round-trip across meta, doc, flock, and roost (update_batch + snapshot)
    let rooms = vec![
        (json!({ "kind": "meta" }), "update_batch", None),
        (json!({ "kind": "meta" }), "snapshot", Some("0")),
        (
            json!({ "kind": "doc", "docId": "today:2026-12-22" }),
            "update_batch",
            None,
        ),
        (
            json!({ "kind": "flock", "flockDocId": format!("{}:fl:main", ws.0) }),
            "update_batch",
            None,
        ),
        (
            json!({ "kind": "roost", "streamId": format!("{}:sh:sess-1", ws.0) }),
            "update_batch",
            None,
        ),
    ];
    for (room, kind, offset) in rooms {
        let plaintext = format!("secret-payload-{kind}-{room}").into_bytes();
        let aad = b"streams-envelope-aad".to_vec();
        let mut ctx = json!({
            "protocol": "loro-streams-crdt-payload-protection",
            "version": 2,
            "kind": kind,
        });
        if let Some(off) = offset {
            ctx["continuationOffset"] = json!(off);
        }
        let ClientReply::Json { data: sealed, .. } = engine
            .execute_e2ee_command(
                &ws,
                "desktop_seal",
                json!({
                    "epoch": 0,
                    "room": room,
                    "context": ctx,
                    "plaintextB64": B64_STD.encode(&plaintext),
                    "additionalDataB64": B64_STD.encode(&aad),
                }),
            )
            .await
            .expect("desktop_seal must succeed")
        else {
            panic!("expected json");
        };
        let header = B64_STD
            .decode(sealed["headerB64"].as_str().unwrap())
            .unwrap();
        assert_eq!(header, if kind == "snapshot" { vec![4] } else { vec![3] });

        let ClientReply::Json { data: opened, .. } = engine
            .execute_e2ee_command(
                &ws,
                "desktop_open_content",
                json!({
                    "room": room,
                    "context": ctx,
                    "headerB64": sealed["headerB64"],
                    "sealedB64": sealed["sealedB64"],
                    "additionalDataB64": B64_STD.encode(&aad),
                }),
            )
            .await
            .expect("desktop_open_content must succeed")
        else {
            panic!("expected json");
        };
        let roundtrip = B64_STD
            .decode(opened["plaintextB64"].as_str().unwrap())
            .unwrap();
        assert_eq!(roundtrip, plaintext);

        // Tampering with AAD must fail
        let tamper_err = engine
            .execute_e2ee_command(
                &ws,
                "desktop_open_content",
                json!({
                    "room": room,
                    "context": ctx,
                    "headerB64": sealed["headerB64"],
                    "sealedB64": sealed["sealedB64"],
                    "additionalDataB64": B64_STD.encode(b"tampered-aad"),
                }),
            )
            .await
            .expect_err("tampered AAD must fail openContent");
        assert!(tamper_err.message.contains("e2ee_"));
    }

    // 3. Roost snapshot must reject with e2ee_invalid-input
    let roost_snap_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_seal",
            json!({
                "epoch": 0,
                "room": { "kind": "roost", "streamId": format!("{}:sh:sess-1", ws.0) },
                "context": {
                    "protocol": "loro-streams-crdt-payload-protection",
                    "version": 2,
                    "kind": "snapshot",
                },
                "plaintextB64": B64_STD.encode(b"bad"),
                "additionalDataB64": B64_STD.encode(b"aad"),
            }),
        )
        .await
        .expect_err("roost snapshot must reject");
    assert!(roost_snap_err.message.contains("e2ee_invalid-input"));

    // 4. Future epoch hint on seal must reject
    let future_epoch_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_seal",
            json!({
                "epoch": 99,
                "room": { "kind": "meta" },
                "context": {
                    "protocol": "loro-streams-crdt-payload-protection",
                    "version": 2,
                    "kind": "update_batch",
                },
                "plaintextB64": B64_STD.encode(b"bad"),
                "additionalDataB64": B64_STD.encode(b"aad"),
            }),
        )
        .await
        .expect_err("future epoch must reject");
    assert!(future_epoch_err.message.contains("e2ee_"));

    // 5. Closing reader causes subsequent seal/token to fail with e2ee_not_open
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_close",
            json!({ "expectedAccountId": account_id, "readerOwner": "win-1" }),
        )
        .await
        .expect("close reader");
    let closed_err = engine
        .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
        .await
        .expect_err("closed workspace must fail with e2ee_not_open");
    assert!(closed_err.message.contains("e2ee_not_open"));

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_signed_rpc_dispatch_feature_and_intents() {
    let dir = make_temp_dir("rpc");
    let ws = WorkspaceId("ws-pr2-rpc".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, _cloud, genesis_hex, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let machine_id = "machine-pr2-1";

    let (machine_secrets, admit_hash) =
        admit_test_machine(&engine, &ws, &genesis_hex, machine_id).await;
    let profile = ProtocolProfile::LODY_V1;
    let machine_ident = machine_secrets.derive_identity(&profile).unwrap();
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    // 1. prepareDispatch -> verify original reuse -> machine seals ACK -> acceptDispatchResponse
    let dispatch_input = json!({
        "sessionId": "sess-pr2-1",
        "userTurnId": "turn-pr2-1",
        "userId": account_id,
        "timestamp": "2026-12-22T00:00:00.000Z",
        "inputConfig": {
            "prompt": "hello encrypted world",
            "cliType": "builtin",
            "agentType": "claude-code",
        }
    });
    let ClientReply::Json { data: prep1, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_dispatch",
            json!({
                "targetMachineId": machine_id,
                "input": dispatch_input,
            }),
        )
        .await
        .expect("desktop_prepare_dispatch must succeed")
    else {
        panic!("expected json");
    };
    let ClientReply::Json { data: prep2, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_dispatch",
            json!({
                "targetMachineId": machine_id,
                "input": dispatch_input,
            }),
        )
        .await
        .expect("second prepareDispatch must reuse original")
    else {
        panic!("expected json");
    };
    assert_eq!(prep1["requestId"], prep2["requestId"]);
    assert_eq!(prep1["frameHex"], prep2["frameHex"]);
    assert_eq!(prep1["e2eeIntent"].as_str().unwrap().len(), 227);

    // Machine opens request frame and seals ACK response frame
    let req_frame = hex::decode(prep1["frameHex"].as_str().unwrap()).unwrap();
    let req_id_bytes = hex::decode(prep1["requestId"].as_str().unwrap()).unwrap();
    let epoch_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let resource = format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()));
    let resp_key = derive_content_key_v1(
        &epoch_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
    )
    .unwrap();
    let machine_p384 = derive_device_p384_key(&machine_secrets.signature_seed, &profile);
    let (machine_signer, _) = parse_p384_signing_key(machine_p384.private_scalar()).unwrap();
    let req_digest: [u8; 32] = Sha256::digest(&req_frame).into();
    let ack_json = serde_json::to_vec(&json!({
        "type": "session/dispatch-turn_response",
        "sessionId": "sess-pr2-1",
        "userTurnId": "turn-pr2-1",
        "accepted": true,
        "disposition": "accepted",
    }))
    .unwrap();
    let mut resp_body = vec![0u8];
    resp_body.extend_from_slice(&req_id_bytes);
    resp_body.extend_from_slice(&req_digest);
    resp_body.push(0u8); // kind = progress
    resp_body.extend_from_slice(&0u32.to_be_bytes());
    resp_body.extend_from_slice(&(ack_json.len() as u32).to_be_bytes());
    resp_body.extend_from_slice(&ack_json);
    let resp_frame = seal_content_v1_with_nonce(
        &resp_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
        None,
        &machine_ident.device_id,
        &machine_signer,
        &[],
        &resp_body,
        &[0x77; 24],
    )
    .unwrap();

    let ClientReply::Json { data: ack, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_dispatch_response",
            json!({
                "targetMachineId": machine_id,
                "input": dispatch_input,
                "frameHex": hex::encode(&resp_frame),
            }),
        )
        .await
        .expect("acceptDispatchResponse must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(ack["accepted"], true);
    assert_eq!(ack["disposition"], "accepted");

    // 2. prepareFeatureRpc + multi-page acceptFeatureRpcResponse
    let feat_req_id = "ab".repeat(16);
    let feature_input = json!({
        "requestId": feat_req_id,
        "request": {
            "workspaceId": ws.0,
            "machineId": machine_id,
            "method": "machine/ping",
            "params": {},
        }
    });
    let ClientReply::Json {
        data: feat_prep, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_feature_rpc",
            json!({ "input": feature_input }),
        )
        .await
        .expect("prepareFeatureRpc must succeed")
    else {
        panic!("expected json");
    };
    let feat_frames: Vec<Vec<u8>> = feat_prep["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| hex::decode(v.as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(feat_frames.len(), 1);
    let mut feat_hasher = Sha256::new();
    for f in &feat_frames {
        feat_hasher.update((f.len() as u32).to_be_bytes());
        feat_hasher.update(f);
    }
    let feat_digest: [u8; 32] = feat_hasher.finalize().into();
    let outcome_bytes =
        serde_json::to_vec(&json!({ "ok": true, "result": { "pong": 42 } })).unwrap();
    let split = outcome_bytes.len() / 2;
    let pages = [&outcome_bytes[..split], &outcome_bytes[split..]];
    let feat_req_id_bytes = hex::decode(&feat_req_id).unwrap();
    let mut sealed_pages = Vec::new();
    for (seq, chunk) in pages.iter().enumerate() {
        let mut p_payload = Vec::new();
        p_payload.extend_from_slice(&(pages.len() as u32).to_be_bytes());
        p_payload.extend_from_slice(&(outcome_bytes.len() as u32).to_be_bytes());
        p_payload.extend_from_slice(chunk);
        let mut body = vec![0u8];
        body.extend_from_slice(&feat_req_id_bytes);
        body.extend_from_slice(&feat_digest);
        body.push(if seq + 1 == pages.len() { 1u8 } else { 0u8 });
        body.extend_from_slice(&(seq as u32).to_be_bytes());
        body.extend_from_slice(&(p_payload.len() as u32).to_be_bytes());
        body.extend_from_slice(&p_payload);
        let frame = seal_content_v1_with_nonce(
            &resp_key,
            &genesis,
            0,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &machine_ident.device_id,
            &machine_signer,
            &[],
            &body,
            &[0x80 + seq as u8; 24],
        )
        .unwrap();
        sealed_pages.push(hex::encode(frame));
    }
    let ClientReply::Json { data: r0, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": sealed_pages[0] }),
        )
        .await
        .expect("page 0 accept")
    else {
        panic!("expected json");
    };
    assert!(
        r0["response"].is_null(),
        "page 0 must return null until page 1 arrives"
    );
    let ClientReply::Json { data: r1, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": sealed_pages[1] }),
        )
        .await
        .expect("page 1 accept")
    else {
        panic!("expected json");
    };
    assert_eq!(
        r1["response"],
        json!({ "ok": true, "result": { "pong": 42 } })
    );
    assert_eq!(
        engine
            .desktop_rpc_originals
            .read()
            .get(&ws)
            .map_or(0, |o| o.features.len()),
        0,
        "completed feature RPC entry must be freed after full response assembly"
    );

    // Also verify an authenticated error frame (kind == 2) frees its feature RPC entry.
    let err_req_id = "22".repeat(16);
    let err_feature_input = json!({
        "requestId": err_req_id,
        "request": {
            "workspaceId": ws.0,
            "machineId": machine_id,
            "method": "machine/ping",
            "params": { "fail": true },
        }
    });
    let ClientReply::Json { data: err_prep, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_feature_rpc",
            json!({ "input": err_feature_input }),
        )
        .await
        .expect("prepare error feature rpc")
    else {
        panic!("expected json");
    };
    let mut err_req_digest = Sha256::new();
    for fhex in err_prep["frames"].as_array().unwrap() {
        let fb = hex::decode(fhex.as_str().unwrap()).unwrap();
        err_req_digest.update((fb.len() as u32).to_be_bytes());
        err_req_digest.update(&fb);
    }
    let err_req_digest_bytes: [u8; 32] = err_req_digest.finalize().into();
    let mut err_payload = Vec::new();
    let code = b"e2ee_rpc_denied";
    let msg = b"denied";
    err_payload.extend_from_slice(&(code.len() as u16).to_be_bytes());
    err_payload.extend_from_slice(code);
    err_payload.extend_from_slice(&(msg.len() as u32).to_be_bytes());
    err_payload.extend_from_slice(msg);
    let mut err_body = vec![0u8];
    err_body.extend_from_slice(&hex::decode(&err_req_id).unwrap());
    err_body.extend_from_slice(&err_req_digest_bytes);
    err_body.push(2u8);
    err_body.extend_from_slice(&0u32.to_be_bytes());
    err_body.extend_from_slice(&(err_payload.len() as u32).to_be_bytes());
    err_body.extend_from_slice(&err_payload);
    let err_frame = seal_content_v1_with_nonce(
        &resp_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
        None,
        &machine_ident.device_id,
        &machine_signer,
        &[],
        &err_body,
        &[0x89; 24],
    )
    .unwrap();
    let ClientReply::Json { data: err_r, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": err_feature_input, "frameHex": hex::encode(err_frame) }),
        )
        .await
        .expect("error frame accept")
    else {
        panic!("expected json");
    };
    assert_eq!(err_r["response"]["ok"], false);
    assert_eq!(err_r["response"]["error"]["code"], "e2ee_rpc_denied");
    assert_eq!(
        engine
            .desktop_rpc_originals
            .read()
            .get(&ws)
            .map_or(0, |o| o.features.len()),
        0,
        "feature RPC entry must be freed after authenticated error frame"
    );

    // 3. signPermissionResponse, signScheduleDeclaration, signForkClaimResolution
    let ClientReply::Json { data: perm, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_sign_permission_response",
            json!({
                "input": {
                    "targetMachineId": machine_id,
                    "sessionId": "sess-pr2-1",
                    "requestId": "perm-req-1",
                    "outcome": { "outcome": "selected", "optionId": "allow" },
                    "prompt": {
                        "toolCallId": "tc-1",
                        "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }],
                    }
                }
            }),
        )
        .await
        .expect("signPermissionResponse")
    else {
        panic!("expected json");
    };
    assert_eq!(perm["e2eeIntent"].as_str().unwrap().len(), 227);

    let ClientReply::Json { data: sched, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_sign_schedule_declaration",
            json!({
                "document": {
                    "definition": {
                        "scheduleId": "sched-1",
                        "machineId": machine_id,
                        "title": "Cosmetic",
                        "enabled": true,
                        "destination": { "kind": "new_session" },
                    },
                    "prompt": "Run daily check",
                },
                "manualRunKey": "run-1",
            }),
        )
        .await
        .expect("signScheduleDeclaration")
    else {
        panic!("expected json");
    };
    assert_eq!(sched["e2eeIntent"].as_str().unwrap().len(), 227);

    let ClientReply::Json { data: fork, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_sign_fork_claim_resolution",
            json!({
                "input": {
                    "targetMachineDeviceIdHex": hex::encode(machine_ident.device_id),
                    "conflictSignerDeviceIdHex": "55".repeat(32),
                    "conflictPosition": 1,
                    "localHeadHex": hex::encode(admit_hash),
                    "claimedHeadHex": "66".repeat(32),
                    "requestIdHex": "77".repeat(16),
                }
            }),
        )
        .await
        .expect("signForkClaimResolution")
    else {
        panic!("expected json");
    };
    let env_bytes = hex::decode(fork["envelopeHex"].as_str().unwrap()).unwrap();
    let decoded = cbor::decode_bounded(&env_bytes, &cbor::CborLimits::default()).unwrap();
    let cbor::CborValue::Array(items) = decoded else {
        panic!("expected 2-element CBOR array");
    };
    assert_eq!(items.len(), 2);
    let cbor::CborValue::Bytes(body_bytes) = &items[0] else {
        panic!("body bytes");
    };
    let cbor::CborValue::Bytes(sig_bytes) = &items[1] else {
        panic!("sig bytes");
    };
    assert_eq!(sig_bytes.len(), 96);
    let personal_ident = custody.secrets.derive_identity(&profile).unwrap();
    device_verify(
        &personal_ident.signing_public_key,
        b"lody-e2ee/fork-resolution/v1\0",
        body_bytes,
        sig_bytes,
    )
    .expect("fork resolution P-384 signature must verify");

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_local_agent_prepare_admit_and_reset() {
    use super::super::desktop_local_agent::LocalAgentE2eeControlPort;
    use lody_core::e2ee::machine_pairing::{
        LocalE2eePairingRequestV2, LocalE2eePrepareReplyV2, LocalE2eePrepareResponseV2,
        LocalE2eePrepareSupersededResponse, MachineKeyProtection,
    };
    use loro_e2ee::E2eeBackend;
    use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
    use loro_e2ee::loro_e2ee_core::protocol::pairing::{
        DeviceCredentialBinding, sign_device_credential_binding,
    };

    struct MockLocalAgentControl {
        machine_id: String,
        secrets: NodeDeviceSecrets,
        fail_first_superseded: std::sync::atomic::AtomicBool,
        activated: SyncMutex<Vec<Value>>,
        resets: SyncMutex<Vec<Value>>,
    }

    #[async_trait]
    impl LocalAgentE2eeControlPort for MockLocalAgentControl {
        async fn local_machine_id(&self) -> PortResult<String> {
            Ok(self.machine_id.clone())
        }

        async fn local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
            let req: LocalE2eePairingRequestV2 = serde_json::from_value(payload).unwrap();
            match req {
                LocalE2eePairingRequestV2::Prepare(prep) => {
                    if self
                        .fail_first_superseded
                        .swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        return Ok(serde_json::to_value(LocalE2eePrepareReplyV2::Superseded(
                            LocalE2eePrepareSupersededResponse {
                                machine_id: self.machine_id.clone(),
                                pairing_session_id: prep.pairing_session_id,
                            },
                        ))
                        .unwrap());
                    }
                    let profile = ProtocolProfile::LODY_V1;
                    let ident = self.secrets.derive_identity(&profile).unwrap();
                    let kb = KeyBundle::from_parts(
                        &ident.control_public_key,
                        &ident.signing_public_key,
                        &ident.encryption_public_key,
                        &ident.transport_public_key,
                    )
                    .unwrap();
                    let ev_fields = DeviceEvidenceFields {
                        genesis: prep.genesis_hash,
                        kind: DeviceKind::Machine,
                        target_membership_id: prep.membership_id,
                        machine_id: Some(self.machine_id.clone()),
                        key_bundle: kb,
                    };
                    let (ev_bytes, _) = sign_device_evidence_with_rnd(
                        &self.secrets.signature_seed,
                        &ev_fields,
                        &[0x91; 32],
                        &profile,
                    )
                    .unwrap();
                    let cred_hash: [u8; 32] = Sha256::digest(b"machine-cred-pr2").into();
                    let binding = DeviceCredentialBinding {
                        genesis: prep.genesis_hash,
                        pairing_session_id: prep.pairing_session_id,
                        device_id: ident.device_id,
                        credential_hash: cred_hash,
                    };
                    let sig_seed = SignatureSeed::from_bytes(self.secrets.signature_seed);
                    let sig =
                        sign_device_credential_binding(&binding, &sig_seed, &profile).unwrap();
                    let resp = LocalE2eePrepareResponseV2 {
                        machine_id: self.machine_id.clone(),
                        pairing_session_id: prep.pairing_session_id,
                        device_id: ident.device_id,
                        possession_evidence: ev_bytes,
                        credential_hash: cred_hash,
                        binding_signature: sig,
                        protection: MachineKeyProtection::OsKeystore,
                    };
                    Ok(serde_json::to_value(LocalE2eePrepareReplyV2::Prepare(resp)).unwrap())
                }
                LocalE2eePairingRequestV2::Activate(act) => {
                    self.activated
                        .lock()
                        .push(serde_json::to_value(&act).unwrap());
                    Ok(json!({ "ok": true }))
                }
            }
        }

        async fn local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
            let reset_id = payload["resetId"].as_str().unwrap_or_default().to_string();
            self.resets.lock().push(payload);
            Ok(json!({ "resetId": reset_id, "archive": "/tmp/machine-reset-archive" }))
        }
    }

    let dir = make_temp_dir("local-agent");
    let ws = WorkspaceId("ws-pr2-local-agent".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";

    // Use SimControlCloud as the blind backend so rt.sync_ledger() observes the appended AdmitDevice record!
    let sim_cloud = Arc::new(loro_e2ee::SimControlCloud::default());
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge { kek });
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));

    struct SimCloudRpcAdapter {
        sim: Arc<loro_e2ee::SimControlCloud>,
        gid: SyncMutex<Option<[u8; 32]>>,
        appended: SyncMutex<Vec<Value>>,
        mailbox_puts: SyncMutex<Vec<Value>>,
    }

    #[async_trait]
    impl E2eeCloudRpcPort for SimCloudRpcAdapter {
        async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
            match endpoint {
                E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id,
                    request_id,
                    record_hex,
                    credential_hash,
                    machine_pairing_session_id,
                    evidence_hex,
                } => {
                    let raw = hex::decode(&record_hex).unwrap();
                    let hash =
                        hash_record_bytes(&raw, &ProtocolProfile::LODY_V1).expect("hash record");
                    let gid = self.gid.lock().expect("gid set");
                    let page = self
                        .sim
                        .fetch_ledger_events(&gid, 0, 128)
                        .await
                        .expect("fetch sim");
                    let head_seq = page.events.len() as u64;
                    let _res = self
                        .sim
                        .append_ledger_event(&gid, head_seq, raw)
                        .await
                        .expect("sim append");
                    let hash_hex = hex::encode(hash);
                    self.appended.lock().push(json!({
                        "workspaceId": workspace_id,
                        "requestId": request_id,
                        "recordHash": hash_hex,
                        "credentialHash": credential_hash,
                        "machinePairingSessionId": machine_pairing_session_id,
                        "evidenceHex": evidence_hex,
                    }));
                    Ok(json!({ "status": "committed", "recordHash": hash_hex }))
                }
                E2eeConvexEndpoint::E2eeMailboxPut {
                    workspace_id,
                    id,
                    frame_hex,
                    ..
                } => {
                    self.mailbox_puts.lock().push(json!({
                        "workspaceId": workspace_id,
                        "id": id,
                        "frameHex": frame_hex,
                    }));
                    Ok(json!({ "id": id, "frameHex": frame_hex }))
                }
                other => Err(PortError::capability_unavailable(&format!(
                    "unmocked {:?}",
                    other
                ))),
            }
        }
    }

    let cloud_adapter = Arc::new(SimCloudRpcAdapter {
        sim: Arc::clone(&sim_cloud),
        gid: SyncMutex::new(None),
        appended: SyncMutex::new(Vec::new()),
        mailbox_puts: SyncMutex::new(Vec::new()),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn loro_e2ee::E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&cloud_adapter) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins");

    // Create + seed genesis into SimControlCloud + record + open
    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr2_local_agent_001",
                "name": "Local Agent Vault",
                "slug": "local-agent-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    let gid: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    *cloud_adapter.gid.lock() = Some(gid);
    let genesis_rec = hex::decode(prep["genesisRecordHex"].as_str().unwrap()).unwrap();
    let _res = sim_cloud
        .append_ledger_event(&gid, 0, genesis_rec)
        .await
        .unwrap();
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hex,
                "requestId": "req_pr2_local_agent_001",
            }),
        )
        .await
        .expect("record created");
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": account_id, "readerOwner": "win-1" }),
        )
        .await
        .expect("desktop open");

    // Before attaching local_agent_control -> fails cleanly with e2ee_local_agent_unavailable
    let unavail = engine
        .execute_e2ee_command(&ws, "desktop_prepare_local_agent", json!({}))
        .await
        .expect_err("must reject when local agent is unavailable");
    assert!(unavail.message.contains("e2ee_local_agent_unavailable"));

    let mock_agent = Arc::new(MockLocalAgentControl {
        machine_id: "machine-embedded-1".to_string(),
        secrets: NodeDeviceSecrets {
            transport_seed: [0xA1; 32],
            encryption_seed: [0xA2; 32],
            signature_seed: [0xA3; 32],
        },
        fail_first_superseded: std::sync::atomic::AtomicBool::new(true),
        activated: SyncMutex::new(Vec::new()),
        resets: SyncMutex::new(Vec::new()),
    });
    engine.set_local_agent_control(Some(
        Arc::clone(&mock_agent) as Arc<dyn LocalAgentE2eeControlPort>
    ));

    // 1. prepareLocalAgent handles prepare-superseded by rotating session ID and succeeding
    let ClientReply::Json {
        data: prep_agent, ..
    } = engine
        .execute_e2ee_command(&ws, "desktop_prepare_local_agent", json!({}))
        .await
        .expect("desktop_prepare_local_agent must succeed after superseded retry")
    else {
        panic!("json");
    };
    let psid = prep_agent["pairingSessionId"].as_str().unwrap().to_string();
    assert_eq!(psid.len(), 32);
    assert_eq!(prep_agent["protection"], "os-keystore");
    assert_eq!(prep_agent["admitted"], false);

    // 2. admitLocalAgent appends AdmitDevice, delivers mailbox envelope, and activates embedded daemon
    let ClientReply::Json {
        data: admit_res, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_admit_local_agent",
            json!({ "pairingSessionId": psid }),
        )
        .await
        .expect("desktop_admit_local_agent must succeed")
    else {
        panic!("json");
    };
    assert_eq!(admit_res["admitted"], true);
    assert_eq!(admit_res["ready"], true);
    assert_eq!(cloud_adapter.appended.lock().len(), 2); // DeclareCapabilities([1, 2]) + AdmitDevice
    assert_eq!(cloud_adapter.mailbox_puts.lock().len(), 1);
    assert_eq!(mock_agent.activated.lock().len(), 1);

    // 3. resetLocalAgent resets ONLY the embedded machine identity while personal desktop stays openable
    let reset_id = "11111111-2222-4333-8444-555555555555";
    let ClientReply::Json {
        data: reset_res, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_reset_local_agent",
            json!({ "workspaceId": ws.0, "resetId": reset_id, "confirm": true }),
        )
        .await
        .expect("desktop_reset_local_agent must succeed")
    else {
        panic!("json");
    };
    assert_eq!(reset_res["ok"], true);
    assert_eq!(mock_agent.resets.lock().len(), 1);
    assert_eq!(mock_agent.resets.lock()[0]["resetId"], reset_id);

    // Desktop personal workspace status must still report unlocked/hasCurrentKey=true!
    let ClientReply::Json { data: st, .. } = engine
        .execute_e2ee_command(&ws, "desktop_status", json!({}))
        .await
        .expect("desktop personal workspace must remain intact after resetLocalAgent")
    else {
        panic!("json");
    };
    assert_eq!(st["hasCurrentKey"], true);

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_open_content_accepts_removed_or_replaced_device() {
    let dir = make_temp_dir("hist-signer");
    let ws = WorkspaceId("ws-pr2-hist-signer".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, _cloud, genesis_hex, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let profile = ProtocolProfile::LODY_V1;
    let machine_id = "machine-hist-1";

    // Admit machine M1, seal content signed by M1 under epoch 0.
    let m1_secrets = NodeDeviceSecrets {
        transport_seed: [0x21; 32],
        encryption_seed: [0x22; 32],
        signature_seed: [0x23; 32],
    };
    let m1_ident = m1_secrets.derive_identity(&profile).unwrap();
    let m1_kb = KeyBundle::from_parts(
        &m1_ident.control_public_key,
        &m1_ident.signing_public_key,
        &m1_ident.encryption_public_key,
        &m1_ident.transport_public_key,
    )
    .unwrap();
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    let (head, len) = custody.checkpoint.unwrap();
    let m1_ev_fields = DeviceEvidenceFields {
        genesis,
        kind: DeviceKind::Machine,
        target_membership_id: custody.member_id,
        machine_id: Some(machine_id.to_string()),
        key_bundle: m1_kb.clone(),
    };
    let (_ev, m1_digest) = sign_device_evidence_with_rnd(
        &m1_secrets.signature_seed,
        &m1_ev_fields,
        &[0x45; 32],
        &profile,
    )
    .unwrap();
    let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &head,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2],
        },
        &mut loro_e2ee::clock::OsCryptoRng,
        &profile,
    )
    .unwrap();
    let (admit1_rec, admit1_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &caps_hash,
        &Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: m1_kb,
            possession_digest: m1_digest,
            machine_id: Some(machine_id.to_string()),
            replaces: None,
        },
        &mut loro_e2ee::clock::OsCryptoRng,
        &profile,
    )
    .unwrap();

    // Now replace M1 with M2 (removing M1 from active ledger.devices).
    let m2_secrets = NodeDeviceSecrets {
        transport_seed: [0x31; 32],
        encryption_seed: [0x32; 32],
        signature_seed: [0x33; 32],
    };
    let m2_ident = m2_secrets.derive_identity(&profile).unwrap();
    let m2_kb = KeyBundle::from_parts(
        &m2_ident.control_public_key,
        &m2_ident.signing_public_key,
        &m2_ident.encryption_public_key,
        &m2_ident.transport_public_key,
    )
    .unwrap();
    let m2_ev_fields = DeviceEvidenceFields {
        genesis,
        kind: DeviceKind::Machine,
        target_membership_id: custody.member_id,
        machine_id: Some(machine_id.to_string()),
        key_bundle: m2_kb.clone(),
    };
    let (_ev2, m2_digest) = sign_device_evidence_with_rnd(
        &m2_secrets.signature_seed,
        &m2_ev_fields,
        &[0x46; 32],
        &profile,
    )
    .unwrap();
    let (admit2_rec, admit2_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &admit1_hash,
        &Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: m2_kb,
            possession_digest: m2_digest,
            machine_id: Some(machine_id.to_string()),
            replaces: Some(m1_ident.device_id),
        },
        &mut loro_e2ee::clock::OsCryptoRng,
        &profile,
    )
    .unwrap();

    engine
        .execute_e2ee_command(
            &ws,
            "desktop_ingest_ledger_records",
            json!({
                "page": {
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "startIndex": len,
                    "recordsHex": [
                        hex::encode(&caps_rec),
                        hex::encode(&admit1_rec),
                        hex::encode(&admit2_rec),
                    ],
                    "checkpoint": {
                        "length": len + 3,
                        "headHash": hex::encode(admit2_hash),
                    },
                    "position": format!("p1:{}:{}:{}", ws.0, len + 3, hex::encode(admit2_hash)),
                }
            }),
        )
        .await
        .expect("ingest admit + replace records");

    // Verify M1 is no longer active on the ledger snapshot.
    let (ledger_snap, _, _) = engine
        .load_verified_ledger_for_desktop(&ws, genesis)
        .await
        .expect("load ledger");
    assert!(
        !ledger_snap.devices.contains_key(&m1_ident.device_id),
        "M1 must be replaced/removed from active devices"
    );

    // Seal a roost content frame signed by removed device M1 under epoch 0.
    let stream_id = format!("{}:sh:sess-hist", ws.0);
    let resource = format!("roost:{stream_id}");
    let epoch0_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let content_key = derive_content_key_v1(
        &epoch0_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RoostUpdate,
    )
    .unwrap();
    let m1_p384 = derive_device_p384_key(&m1_secrets.signature_seed, &profile);
    let (m1_signer, _) = parse_p384_signing_key(m1_p384.private_scalar()).unwrap();
    let plaintext = b"turn written by replaced local agent";
    let aad = b"streams-hist-aad";
    let sealed = seal_content_v1_with_nonce(
        &content_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RoostUpdate,
        None,
        &m1_ident.device_id,
        &m1_signer,
        aad,
        plaintext,
        &[0x5A; 24],
    )
    .unwrap();

    let ClientReply::Json { data: opened, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open_content",
            json!({
                "room": { "kind": "roost", "streamId": stream_id },
                "context": {
                    "protocol": "loro-streams-crdt-payload-protection",
                    "version": 2,
                    "kind": "update_batch",
                },
                "headerB64": B64_STD.encode([3u8]),
                "sealedB64": B64_STD.encode(&sealed),
                "additionalDataB64": B64_STD.encode(aad),
            }),
        )
        .await
        .expect("content signed by a removed/replaced device must still open")
    else {
        panic!("expected json");
    };
    let decoded = B64_STD
        .decode(opened["plaintextB64"].as_str().unwrap())
        .unwrap();
    assert_eq!(decoded, plaintext);

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_open_content_unknown_signer_returns_key_pending() {
    let dir = make_temp_dir("unknown-signer");
    let ws = WorkspaceId("ws-pr2-unknown-signer".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, _cloud, genesis_hex, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let profile = ProtocolProfile::LODY_V1;
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();

    // Seal a frame signed by a just-paired device not yet in our local ledger.
    let unknown_secrets = NodeDeviceSecrets {
        transport_seed: [0x61; 32],
        encryption_seed: [0x62; 32],
        signature_seed: [0x63; 32],
    };
    let unknown_ident = unknown_secrets.derive_identity(&profile).unwrap();
    let doc_id = "today:2026-12-22";
    let resource = format!("doc:{doc_id}");
    let epoch0_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let content_key = derive_content_key_v1(
        &epoch0_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::DocUpdate,
    )
    .unwrap();
    let unknown_p384 = derive_device_p384_key(&unknown_secrets.signature_seed, &profile);
    let (unknown_signer, _) = parse_p384_signing_key(unknown_p384.private_scalar()).unwrap();
    let aad = b"streams-unknown-aad";
    let sealed = seal_content_v1_with_nonce(
        &content_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::DocUpdate,
        None,
        &unknown_ident.device_id,
        &unknown_signer,
        aad,
        b"from just-paired phone",
        &[0x6B; 24],
    )
    .unwrap();

    let err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open_content",
            json!({
                "room": { "kind": "doc", "docId": doc_id },
                "context": {
                    "protocol": "loro-streams-crdt-payload-protection",
                    "version": 2,
                    "kind": "update_batch",
                },
                "headerB64": B64_STD.encode([3u8]),
                "sealedB64": B64_STD.encode(&sealed),
                "additionalDataB64": B64_STD.encode(aad),
            }),
        )
        .await
        .expect_err("unknown signer must return e2ee_key-pending");
    assert_eq!(
        err.message(),
        "e2ee_key-pending",
        "renderer refreshes and retries only on exact e2ee_key-pending"
    );

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_local_agent_admit_retries_after_head_advance_and_post_admit_drop() {
    use super::super::desktop_local_agent::LocalAgentE2eeControlPort;
    use lody_core::e2ee::machine_pairing::{
        LocalE2eePairingRequestV2, LocalE2eePrepareReplyV2, LocalE2eePrepareResponseV2,
        MachineKeyProtection,
    };
    use loro_e2ee::E2eeBackend;
    use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{RecordBody, decode_record};
    use loro_e2ee::loro_e2ee_core::protocol::pairing::{
        DeviceCredentialBinding, sign_device_credential_binding,
    };

    struct SwappableMockAgent {
        machine_id: String,
        secrets: SyncMutex<NodeDeviceSecrets>,
        activated: SyncMutex<Vec<Value>>,
    }

    #[async_trait]
    impl LocalAgentE2eeControlPort for SwappableMockAgent {
        async fn local_machine_id(&self) -> PortResult<String> {
            Ok(self.machine_id.clone())
        }

        async fn local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
            let req: LocalE2eePairingRequestV2 = serde_json::from_value(payload).unwrap();
            match req {
                LocalE2eePairingRequestV2::Prepare(prep) => {
                    let secrets = self.secrets.lock().clone();
                    let profile = ProtocolProfile::LODY_V1;
                    let ident = secrets.derive_identity(&profile).unwrap();
                    let kb = KeyBundle::from_parts(
                        &ident.control_public_key,
                        &ident.signing_public_key,
                        &ident.encryption_public_key,
                        &ident.transport_public_key,
                    )
                    .unwrap();
                    let ev_fields = DeviceEvidenceFields {
                        genesis: prep.genesis_hash,
                        kind: DeviceKind::Machine,
                        target_membership_id: prep.membership_id,
                        machine_id: Some(self.machine_id.clone()),
                        key_bundle: kb,
                    };
                    let (ev_bytes, _) = sign_device_evidence_with_rnd(
                        &secrets.signature_seed,
                        &ev_fields,
                        &[0x92; 32],
                        &profile,
                    )
                    .unwrap();
                    let cred_hash: [u8; 32] = Sha256::digest(&secrets.signature_seed).into();
                    let binding = DeviceCredentialBinding {
                        genesis: prep.genesis_hash,
                        pairing_session_id: prep.pairing_session_id,
                        device_id: ident.device_id,
                        credential_hash: cred_hash,
                    };
                    let sig = sign_device_credential_binding(
                        &binding,
                        &SignatureSeed::from_bytes(secrets.signature_seed),
                        &profile,
                    )
                    .unwrap();
                    Ok(serde_json::to_value(LocalE2eePrepareReplyV2::Prepare(
                        LocalE2eePrepareResponseV2 {
                            machine_id: self.machine_id.clone(),
                            pairing_session_id: prep.pairing_session_id,
                            device_id: ident.device_id,
                            possession_evidence: ev_bytes,
                            credential_hash: cred_hash,
                            binding_signature: sig,
                            protection: MachineKeyProtection::OsKeystore,
                        },
                    ))
                    .unwrap())
                }
                LocalE2eePairingRequestV2::Activate(act) => {
                    self.activated
                        .lock()
                        .push(serde_json::to_value(&act).unwrap());
                    Ok(json!({ "ok": true }))
                }
            }
        }

        async fn local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
            Ok(json!({ "resetId": payload["resetId"], "archive": Value::Null }))
        }
    }

    // Strict SimControlCloud wrapper that rejects stale parent_hash on append (matching Convex),
    // plus fault switches for (a) failing first AdmitDevice before commit, (b) dropping the
    // network right after a replacement AdmitDevice commits (failing PublishEpoch once) and
    // (c) losing the reply after the mailbox stored a key envelope.
    struct StrictCloudAdapter {
        sim: Arc<loro_e2ee::SimControlCloud>,
        gid: SyncMutex<Option<[u8; 32]>>,
        fail_next_admit: std::sync::atomic::AtomicBool,
        drop_after_next_admit_commit: std::sync::atomic::AtomicBool,
        mailbox: SyncMutex<Vec<(String, String)>>,
        lose_next_mailbox_reply: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl E2eeCloudRpcPort for StrictCloudAdapter {
        async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
            match endpoint {
                E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    record_hex,
                    evidence_hex,
                    ..
                } => {
                    let is_admit = evidence_hex.is_some();
                    if is_admit
                        && self
                            .fail_next_admit
                            .swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        return Err(PortError::retryable("transient_append_drop", None));
                    }
                    let raw = hex::decode(&record_hex).unwrap();
                    let decoded =
                        decode_record(&raw, &ProtocolProfile::LODY_V1).expect("decode record");
                    let gid = self.gid.lock().expect("gid set");
                    let page = self
                        .sim
                        .fetch_ledger_events(&gid, 0, 128)
                        .await
                        .expect("fetch sim");
                    let current_head = hash_record_bytes(
                        &page
                            .events
                            .last()
                            .expect("genesis present")
                            .signed_event_cbor,
                        &ProtocolProfile::LODY_V1,
                    )
                    .expect("hash head");
                    if let RecordBody::Ordinary { previous_hash, .. } = &decoded.body
                        && *previous_hash != current_head
                    {
                        return Err(PortError::new(PortErrorKind::Conflict, "stale_ledger_head"));
                    }
                    let hash =
                        hash_record_bytes(&raw, &ProtocolProfile::LODY_V1).expect("hash record");
                    let _res = self
                        .sim
                        .append_ledger_event(&gid, page.events.len() as u64, raw)
                        .await
                        .expect("sim append");
                    if is_admit
                        && self
                            .drop_after_next_admit_commit
                            .swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        // Simulate network drop after server committed AdmitDevice (before response).
                        return Err(PortError::retryable("network_drop_after_commit", None));
                    }
                    Ok(json!({ "status": "committed", "recordHash": hex::encode(hash) }))
                }
                E2eeConvexEndpoint::E2eeMailboxPut { id, frame_hex, .. } => {
                    {
                        let mut mailbox = self.mailbox.lock();
                        // The reference mailbox refuses a different envelope under a used id.
                        if mailbox.iter().any(|(i, f)| *i == id && *f != frame_hex) {
                            return Err(PortError::new(PortErrorKind::Conflict, "replay"));
                        }
                        mailbox.push((id.clone(), frame_hex.clone()));
                    }
                    if self
                        .lose_next_mailbox_reply
                        .swap(false, std::sync::atomic::Ordering::SeqCst)
                    {
                        return Err(PortError::retryable("network_drop_after_store", None));
                    }
                    Ok(json!({ "id": id, "frameHex": frame_hex }))
                }
                other => Err(PortError::capability_unavailable(&format!(
                    "unmocked {:?}",
                    other
                ))),
            }
        }
    }

    let dir = make_temp_dir("local-agent-retries");
    let ws = WorkspaceId("ws-pr2-local-agent-retries".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let sim_cloud = Arc::new(loro_e2ee::SimControlCloud::default());
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge { kek });
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let cloud_adapter = Arc::new(StrictCloudAdapter {
        sim: Arc::clone(&sim_cloud),
        gid: SyncMutex::new(None),
        fail_next_admit: std::sync::atomic::AtomicBool::new(true),
        drop_after_next_admit_commit: std::sync::atomic::AtomicBool::new(false),
        mailbox: SyncMutex::new(Vec::new()),
        lose_next_mailbox_reply: std::sync::atomic::AtomicBool::new(false),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn loro_e2ee::E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&cloud_adapter) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins");

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr2_retry_001",
                "name": "Retry Vault",
                "slug": "retry-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    let gid: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    *cloud_adapter.gid.lock() = Some(gid);
    let genesis_rec = hex::decode(prep["genesisRecordHex"].as_str().unwrap()).unwrap();
    let _res = sim_cloud
        .append_ledger_event(&gid, 0, genesis_rec)
        .await
        .unwrap();
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hex,
                "requestId": "req_pr2_retry_001",
            }),
        )
        .await
        .expect("record created");
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": account_id, "readerOwner": "win-1" }),
        )
        .await
        .expect("desktop open");

    let mock_agent = Arc::new(SwappableMockAgent {
        machine_id: "machine-retry-1".to_string(),
        secrets: SyncMutex::new(NodeDeviceSecrets {
            transport_seed: [0xB1; 32],
            encryption_seed: [0xB2; 32],
            signature_seed: [0xB3; 32],
        }),
        activated: SyncMutex::new(Vec::new()),
    });
    engine.set_local_agent_control(Some(
        Arc::clone(&mock_agent) as Arc<dyn LocalAgentE2eeControlPort>
    ));

    // Part A (Item 3): first admit fails transiently; another record advances the ledger head;
    // retrying desktop_admit_local_agent must sign afresh against the new head and commit.
    let ClientReply::Json { data: prep1, .. } = engine
        .execute_e2ee_command(&ws, "desktop_prepare_local_agent", json!({}))
        .await
        .expect("prepare M1")
    else {
        panic!("json");
    };
    let psid1 = prep1["pairingSessionId"].as_str().unwrap().to_string();
    let first_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_admit_local_agent",
            json!({ "pairingSessionId": psid1 }),
        )
        .await
        .expect_err("first admit must fail transiently");
    assert!(first_err.message().contains("transient_append_drop"));

    // Advance the ledger head (simulating another device admitting a phone in between).
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    let page = sim_cloud.fetch_ledger_events(&gid, 0, 128).await.unwrap();
    let cur_head = hash_record_bytes(
        &page.events.last().unwrap().signed_event_cbor,
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let phone_secrets = NodeDeviceSecrets {
        transport_seed: [0xD1; 32],
        encryption_seed: [0xD2; 32],
        signature_seed: [0xD3; 32],
    };
    let phone_ident = phone_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .unwrap();
    let phone_kb = KeyBundle::from_parts(
        &phone_ident.control_public_key,
        &phone_ident.signing_public_key,
        &phone_ident.encryption_public_key,
        &phone_ident.transport_public_key,
    )
    .unwrap();
    let phone_ev = DeviceEvidenceFields {
        genesis: gid,
        kind: DeviceKind::Personal,
        target_membership_id: custody.member_id,
        machine_id: None,
        key_bundle: phone_kb.clone(),
    };
    let (_, phone_digest) = sign_device_evidence_with_rnd(
        &phone_secrets.signature_seed,
        &phone_ev,
        &[0xD4; 32],
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let (other_rec, _) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &cur_head,
        &Operation::AdmitDevice {
            kind: DeviceKind::Personal,
            key_bundle: phone_kb,
            possession_digest: phone_digest,
            machine_id: None,
            replaces: None,
        },
        &mut loro_e2ee::clock::OsCryptoRng,
        &ProtocolProfile::LODY_V1,
    )
    .unwrap();
    let _res = sim_cloud
        .append_ledger_event(&gid, page.events.len() as u64, other_rec)
        .await
        .unwrap();

    // Retry admit: must NOT resend stale cached signed_record_hex; must sign afresh and succeed.
    let ClientReply::Json { data: admit1, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_admit_local_agent",
            json!({ "pairingSessionId": psid1 }),
        )
        .await
        .expect("retry admit after concurrent head advance must succeed")
    else {
        panic!("json");
    };
    assert_eq!(admit1["admitted"], true);
    assert_eq!(admit1["ready"], true);

    // Part B (Item 4): reset/swap machine to M2 (replaces M1 => rotation_required=true on commit).
    // Drop network right after AdmitDevice(M2) commits, then retry desktop_admit_local_agent:
    // retry must still run rotate_epoch instead of skipping rotation and failing e2ee_key-update-required.
    *mock_agent.secrets.lock() = NodeDeviceSecrets {
        transport_seed: [0xC1; 32],
        encryption_seed: [0xC2; 32],
        signature_seed: [0xC3; 32],
    };
    let ClientReply::Json { data: prep2, .. } = engine
        .execute_e2ee_command(&ws, "desktop_prepare_local_agent", json!({}))
        .await
        .expect("prepare M2 must rotate to a fresh session after M1 was admitted")
    else {
        panic!("json");
    };
    let psid2 = prep2["pairingSessionId"].as_str().unwrap().to_string();
    assert_ne!(psid2, psid1);

    cloud_adapter
        .drop_after_next_admit_commit
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let drop_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_admit_local_agent",
            json!({ "pairingSessionId": psid2 }),
        )
        .await
        .expect_err("simulated network drop after admit commit");
    assert!(drop_err.message().contains("network_drop_after_commit"));

    // Retry with same psid2: M2 is already admitted on ledger with rotation_required=true.
    let ClientReply::Json { data: admit2, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_admit_local_agent",
            json!({ "pairingSessionId": psid2 }),
        )
        .await
        .expect("retry after post-admit drop must rotate epoch and succeed")
    else {
        panic!("json");
    };
    assert_eq!(admit2["admitted"], true);
    assert_eq!(admit2["ready"], true);

    // Part C: the mailbox stores the key envelope but the reply is lost. The repair dialog's
    // "Try again" admits the same session again, and the machine must end up with the key.
    let machine = NodeDeviceSecrets {
        transport_seed: [0xE1; 32],
        encryption_seed: [0xE2; 32],
        signature_seed: [0xE3; 32],
    };
    *mock_agent.secrets.lock() = machine.clone();
    let ClientReply::Json { data: prep3, .. } = engine
        .execute_e2ee_command(&ws, "desktop_prepare_local_agent", json!({}))
        .await
        .expect("prepare M3")
    else {
        panic!("json");
    };
    let retry = json!({ "pairingSessionId": prep3["pairingSessionId"] });
    cloud_adapter
        .lose_next_mailbox_reply
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let lost = engine
        .execute_e2ee_command(&ws, "desktop_admit_local_agent", retry.clone())
        .await
        .expect_err("the key send was not confirmed");
    assert!(lost.message().contains("network_drop_after_store"));
    let ClientReply::Json { data: admit3, .. } = engine
        .execute_e2ee_command(&ws, "desktop_admit_local_agent", retry)
        .await
        .expect("retrying the same session must deliver the key")
    else {
        panic!("json");
    };
    assert_eq!(admit3, json!({ "admitted": true, "ready": true }));

    let view = engine
        .resolve_desktop_runtime_for_command(&ws, Some(gid))
        .await
        .unwrap()
        .sync_ledger()
        .await
        .unwrap();
    let approver = engine
        .unseal_workspace_custody(&ws)
        .await
        .unwrap()
        .device_id;
    let approver_key: [u8; 97] = view.devices[&approver]
        .key_bundle
        .signing_public_key()
        .try_into()
        .unwrap();
    let machine_id = hex::decode(prep3["deviceId"].as_str().unwrap()).unwrap();
    assert!(cloud_adapter.mailbox.lock().iter().any(|(_, frame)| {
        let frame = hex::decode(frame).unwrap();
        let routing = envelope_routing(&frame).unwrap();
        routing.recipient_device_id.as_slice() == machine_id
            && routing.epoch == view.epoch
            && open_epoch_envelope(
                &routing,
                &ProtocolProfile::LODY_V1,
                &approver_key,
                &machine.encryption_seed,
                &view.epoch_commitment,
                &frame,
            )
            .is_ok()
    }));

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

async fn admit_test_machine(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    genesis_hex: &str,
    machine_id: &str,
) -> (NodeDeviceSecrets, [u8; 32]) {
    let genesis: [u8; 32] = hex::decode(genesis_hex).unwrap().try_into().unwrap();
    // Admit a synthetic machine device directly into the verified ledger via desktop_ingest_ledger_records
    let machine_secrets = NodeDeviceSecrets {
        transport_seed: [0x11; 32],
        encryption_seed: [0x22; 32],
        signature_seed: [0x33; 32],
    };
    let profile = ProtocolProfile::LODY_V1;
    let machine_ident = machine_secrets.derive_identity(&profile).unwrap();
    let machine_kb = KeyBundle::from_parts(
        &machine_ident.control_public_key,
        &machine_ident.signing_public_key,
        &machine_ident.encryption_public_key,
        &machine_ident.transport_public_key,
    )
    .unwrap();
    let custody = engine.unseal_workspace_custody(ws).await.unwrap();
    let (head, len) = custody.checkpoint.unwrap();
    let ev_fields = DeviceEvidenceFields {
        genesis,
        kind: DeviceKind::Machine,
        target_membership_id: custody.member_id,
        machine_id: Some(machine_id.to_string()),
        key_bundle: machine_kb.clone(),
    };
    let (_ev_bytes, ev_digest) = sign_device_evidence_with_rnd(
        &machine_secrets.signature_seed,
        &ev_fields,
        &[0x44; 32],
        &profile,
    )
    .unwrap();
    let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &head,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2],
        },
        &mut loro_e2ee::clock::OsCryptoRng,
        &profile,
    )
    .unwrap();
    let op = Operation::AdmitDevice {
        kind: DeviceKind::Machine,
        key_bundle: machine_kb,
        possession_digest: ev_digest,
        machine_id: Some(machine_id.to_string()),
        replaces: None,
    };
    let (admit_rec, admit_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &caps_hash,
        &op,
        &mut loro_e2ee::clock::OsCryptoRng,
        &profile,
    )
    .unwrap();
    engine
        .execute_e2ee_command(
            ws,
            "desktop_ingest_ledger_records",
            json!({
                "page": {
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "startIndex": len,
                    "recordsHex": [hex::encode(&caps_rec), hex::encode(&admit_rec)],
                    "checkpoint": {
                        "length": len + 2,
                        "headHash": hex::encode(admit_hash),
                    },
                    "position": format!("p1:{}:{}:{}", ws.0, len + 2, hex::encode(admit_hash)),
                }
            }),
        )
        .await
        .expect("ingest machine admission record");

    (machine_secrets, admit_hash)
}
#[tokio::test]
async fn private_desktop_and_machine_share_history_but_not_controls_and_rotate_without_rewriting() {
    use lody_core::e2ee::private_session::{FrameScope, MachineBranch, PairScope, Personal};
    use lody_ports::{PrivateFrame, PrivateFrameError, PrivateRoomKeys};
    use loro_e2ee_core::content::open_content_v1;
    let dir = make_temp_dir("private");
    let ws = WorkspaceId("ws-private".to_string());
    let (engine, cloud, genesis, srv) =
        setup_pr2_engine_with_workspace(&dir, "2w8hg7s65mt3pgj9a1bnwsbcedx48wr", &ws).await;
    let (machine, _) = admit_test_machine(&engine, &ws, &genesis, "m-1").await;
    let c = engine.unseal_workspace_custody(&ws).await.unwrap();
    let view = engine
        .load_verified_ledger_view_for_desktop(&ws, c.scope.group_id)
        .await
        .unwrap();
    let exec = async |op: &str, cmd: Value| {
        let ClientReply::Json { data, .. } =
            engine.execute_e2ee_command(&ws, op, cmd).await.unwrap()
        else {
            panic!("no response")
        };
        data
    };
    let id = exec("desktop_private", json!({"op":"prepare","machineId":"m-1"}))
        .await
        .as_str()
        .unwrap()
        .to_string();
    let scope = PairScope::parse(c.scope.group_id, &id).unwrap();
    for _ in 0..2 {
        exec("desktop_private", json!({"op":"deliver","session":id})).await;
    }
    let packet = cloud.private_calls.lock()[1].clone();
    assert_eq!(cloud.private_calls.lock().len(), 2);
    let branch = MachineBranch::receive(
        &view,
        scope,
        &c.device_id,
        &scope.machine,
        &machine.encryption_seed,
        &hex::decode(packet["frameHex"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    let initial = branch.history(&id, None).unwrap();
    let w = c.open_epoch_by_number(0).unwrap().unwrap();
    let ctx = json!({"protocol":"loro-streams-crdt-payload-protection","version":2,"kind":"update_batch"});
    let roost = json!({"kind":"roost","streamId":format!("{}:sh:{id}",ws.0)});
    let control = json!({"kind":"doc","docId":format!("session-{id}")});
    let seal = async |room: &Value| {
        exec("desktop_seal",json!({"room":room,"epoch":0,"plaintextB64":B64_STD.encode(b"private"),"context":ctx,"additionalDataB64":""})).await
    };
    let open = async |room: &Value, data: &Value| {
        exec("desktop_open_content",json!({"room":room,"context":ctx,"headerB64":data["headerB64"],"sealedB64":data["sealedB64"],"additionalDataB64":""})).await
    };
    let resource = format!("roost:{}:sh:{id}", ws.0);
    let inner = |data: &Value, resource: &str, purpose| {
        let wire = B64_STD.decode(data["sealedB64"].as_str().unwrap()).unwrap();
        open_content_v1(
            &wire,
            &scope.genesis,
            resource,
            purpose,
            None,
            &[],
            |_, dev| {
                Ok(view
                    .historical_device_signing_key(dev)
                    .unwrap()
                    .try_into()
                    .unwrap())
            },
            |n| derive_content_key_v1(&w, &scope.genesis, n, resource, purpose),
        )
        .unwrap()
        .0
    };
    let frame = FrameScope {
        genesis: &scope.genesis,
        epoch: 0,
        resource: &resource,
        purpose: ContentPurpose::RoostUpdate,
    };
    let old = seal(&roost).await;
    let original = inner(&old, &resource, frame.purpose);
    assert_eq!(&*initial.open(frame, &w, &original).unwrap(), b"private");
    let queue = seal(&control).await;
    let doc = format!("doc:session-{id}");
    // The shared engine borrows the same keys once they are loaded.
    let shared_frame = |resource| PrivateFrame {
        workspace_id: &ws,
        session_id: &id,
        resource,
        snapshot: false,
        genesis: &scope.genesis,
        epoch: 0,
        epoch_key: &w,
    };
    let keys: &dyn PrivateRoomKeys = &*engine;
    assert_eq!(
        keys.seal(&shared_frame(&resource), b"private"),
        Err(PrivateFrameError::MissingKey)
    );
    keys.load(&ws, &id).await.unwrap();
    let from_window = keys.seal(&shared_frame(&resource), b"private").unwrap();
    assert_eq!(&*initial.open(frame, &w, &from_window).unwrap(), b"private");
    let doc_frame = FrameScope {
        resource: &doc,
        purpose: ContentPurpose::DocUpdate,
        ..frame
    };
    let queued = inner(&queue, &doc, doc_frame.purpose);
    assert!(initial.open(doc_frame, &w, &queued).is_err());
    let shared = exec(
        "desktop_private",
        json!({"op":"save","session":id,"expected":"0".repeat(32),"audience":["workspace"]}),
    )
    .await;
    let publication = cloud.private_calls.lock()[2].clone();
    // The server lists nothing, as for a reader whose access ended. Synced history stays listed.
    let listed = exec("desktop_private", json!({"op":"directory"})).await;
    assert_eq!(listed["sessions"], json!([id]));
    let reader = Personal {
        view: &view,
        device: &c.device_id,
        encryption: &c.secrets.encryption_seed,
        signature: &c.secrets.signature_seed,
    };
    let grant = reader
        .read_publication(
            &id,
            [0; 16],
            &hex::decode(publication["frames"][0].as_str().unwrap()).unwrap(),
            |_| Some(w.clone()),
        )
        .unwrap();
    let reader_ring = lody_core::e2ee::private_session::Keyring::new(grant, 0);
    assert_eq!(
        &*reader_ring.open(frame, &w, &original).unwrap(),
        b"private"
    );
    exec(
        "desktop_private",
        json!({"op":"save","session":id,"expected":shared,"audience":[]}),
    )
    .await;
    let policy = serde_json::from_value(cloud.private_state.lock()["policy"].clone()).unwrap();
    let rotated = branch.history(&id, Some(&policy)).unwrap();
    let next = seal(&roost).await;
    let later = inner(&next, &resource, frame.purpose);
    assert!(reader_ring.open(frame, &w, &later).is_err());
    let unshared = keys.seal(&shared_frame(&resource), b"private").unwrap();
    assert!(reader_ring.open(frame, &w, &unshared).is_err());
    assert_eq!(&*rotated.open(frame, &w, &unshared).unwrap(), b"private");
    let author = c.device_id;
    assert_eq!(
        keys.open(&shared_frame(&resource), &author, &unshared)
            .unwrap(),
        b"private"
    );
    let queued_frame = keys.seal(&shared_frame(&doc), b"private").unwrap();
    assert!(rotated.open(doc_frame, &w, &queued_frame).is_err());
    assert_eq!(&*rotated.open(frame, &w, &later).unwrap(), b"private");
    for data in [&old, &next] {
        assert_eq!(
            open(&roost, data).await["plaintextB64"],
            B64_STD.encode(b"private")
        );
    }
    assert_eq!(
        open(&control, &queue).await["plaintextB64"],
        B64_STD.encode(b"private")
    );
    srv.abort();
    drop(std::fs::remove_dir_all(dir));
}

#[tokio::test]
async fn e2ee_pr2_content_streams_token_enforces_lody_ec_bucket() {
    let dir = make_temp_dir("content-bucket");
    let ws = WorkspaceId("ws-pr2-content-bucket".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, cloud, _genesis, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;

    let base_ok = json!({
        "token": "streams-grant-v2",
        "bucketId": "lody-ec",
        "gatewayBaseUrl": "https://streams.lody.test",
        "expiresIn": 300,
        "expiresAt": 1_800_000_000_000u64,
        "attachmentToken": "att-grant-v2",
    });

    *cloud.content_token_override.lock() = Some(base_ok.clone());
    let ClientReply::Json { data: tok, .. } = engine
        .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
        .await
        .expect("lody-ec must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(tok["bucketId"], "lody-ec");

    let invalid_cases = vec![
        ("legacy", json!("lody-e2ee-content")),
        ("plaintext", json!("lody")),
        ("empty", json!("")),
        ("null", Value::Null),
        ("number", json!(123)),
    ];
    for (case, bad_bucket) in invalid_cases {
        let mut bad = base_ok.clone();
        bad["bucketId"] = bad_bucket;
        *cloud.content_token_override.lock() = Some(bad);
        let err = engine
            .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
            .await
            .expect_err("invalid bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{case}");
        assert_eq!(err.message, "invalid encrypted content bucket", "{case}");
    }

    let mut missing = base_ok.clone();
    missing.as_object_mut().unwrap().remove("bucketId");
    *cloud.content_token_override.lock() = Some(missing);
    let err = engine
        .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
        .await
        .expect_err("missing bucketId must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden, "missing");
    assert_eq!(err.message, "invalid encrypted content bucket", "missing");

    // INV-3 and usability enforcement: reject raw credential, empty token, zero expiresIn, and expired token.
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    for (case, mut bad) in [
        ("raw credential", base_ok.clone()),
        ("empty token", base_ok.clone()),
        ("zero expiresIn", base_ok.clone()),
        ("expired", base_ok.clone()),
    ] {
        match case {
            "raw credential" => {
                bad["token"] = json!(custody.credential_hex.as_str());
            }
            "empty token" => {
                bad["token"] = json!("   ");
            }
            "zero expiresIn" => {
                bad["expiresIn"] = json!(0);
            }
            "expired" => {
                bad.as_object_mut().unwrap().remove("expiresIn");
                bad["expiresAt"] = json!(1_700_000_000_000u64);
            }
            _ => unreachable!(),
        }
        *cloud.content_token_override.lock() = Some(bad);
        let err = engine
            .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
            .await
            .expect_err("unusable content grant must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{case}");
        assert_eq!(err.message, "invalid encrypted content grant", "{case}");
    }

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_feature_response_allows_16mib_and_rejects_over_cap() {
    let dir = make_temp_dir("feature-cap");
    let ws = WorkspaceId("ws-pr2-feature-cap".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, _cloud, genesis_hex, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let machine_id = "machine-cap-1";
    let (machine_secrets, _) = admit_test_machine(&engine, &ws, &genesis_hex, machine_id).await;
    let profile = ProtocolProfile::LODY_V1;
    let machine_ident = machine_secrets.derive_identity(&profile).unwrap();
    let machine_p384 = derive_device_p384_key(&machine_secrets.signature_seed, &profile);
    let (machine_signer, _) = parse_p384_signing_key(machine_p384.private_scalar()).unwrap();
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    let epoch_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let resource = format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()));
    let resp_key = derive_content_key_v1(
        &epoch_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
    )
    .unwrap();

    let feat_req_id = "cd".repeat(16);
    let feature_input = json!({
        "requestId": feat_req_id,
        "request": {
            "workspaceId": ws.0,
            "machineId": machine_id,
            "method": "machine/ping",
            "params": {},
        }
    });
    let ClientReply::Json {
        data: feat_prep, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_feature_rpc",
            json!({ "input": feature_input }),
        )
        .await
        .expect("prepareFeatureRpc")
    else {
        panic!("expected json");
    };
    let feat_frames: Vec<Vec<u8>> = feat_prep["frames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| hex::decode(v.as_str().unwrap()).unwrap())
        .collect();
    let mut feat_hasher = Sha256::new();
    for f in &feat_frames {
        feat_hasher.update((f.len() as u32).to_be_bytes());
        feat_hasher.update(f);
    }
    let feat_digest: [u8; 32] = feat_hasher.finalize().into();
    let feat_req_id_bytes = hex::decode(&feat_req_id).unwrap();

    let seal_page = |total_pages: u32, total_bytes: u32, nonce_byte: u8| {
        let mut p_payload = Vec::new();
        p_payload.extend_from_slice(&total_pages.to_be_bytes());
        p_payload.extend_from_slice(&total_bytes.to_be_bytes());
        p_payload.extend_from_slice(b"{\"ok\":true}");
        let mut body = vec![0u8];
        body.extend_from_slice(&feat_req_id_bytes);
        body.extend_from_slice(&feat_digest);
        body.push(0u8);
        body.extend_from_slice(&0u32.to_be_bytes());
        body.extend_from_slice(&(p_payload.len() as u32).to_be_bytes());
        body.extend_from_slice(&p_payload);
        let frame = seal_content_v1_with_nonce(
            &resp_key,
            &genesis,
            0,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &machine_ident.device_id,
            &machine_signer,
            &[],
            &body,
            &[nonce_byte; 24],
        )
        .unwrap();
        hex::encode(frame)
    };

    // Over 16 MiB must fail closed with e2ee_feature_page.
    let over_cap = seal_page(86, (16 * 1024 * 1024 + 1) as u32, 0x91);
    let err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": over_cap }),
        )
        .await
        .expect_err("over 16 MiB must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "e2ee_feature_page");

    // Exactly 16 MiB (exceeds old 8 MiB limit) is accepted as a valid pending page.
    let at_cap = seal_page(86, (16 * 1024 * 1024) as u32, 0x92);
    let ClientReply::Json { data: ok_page, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": at_cap }),
        )
        .await
        .expect("16 MiB feature response cap must be accepted")
    else {
        panic!("expected json");
    };
    assert!(ok_page["response"].is_null());

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn private_rings_scrubbed_on_stop_and_isolated_on_single_workspace_reset() {
    use lody_ports::{PrivateFrame, PrivateFrameError, PrivateRoomKeys};
    use std::sync::atomic::Ordering;

    let dir = make_temp_dir("priv-reset");
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let ws_a = WorkspaceId("ws-priv-reset-a".to_string());
    let ws_b = WorkspaceId("ws-priv-reset-b".to_string());

    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge { kek });
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins dir");

    let mut sessions = Vec::new();
    for (idx, ws) in [&ws_a, &ws_b].iter().enumerate() {
        let req_id = format!("req_priv_reset_{idx:03}");
        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_prepare_creation",
                json!({
                    "accountId": account_id,
                    "requestId": req_id,
                    "name": format!("Priv Vault {idx}"),
                    "slug": format!("priv-vault-{idx}"),
                }),
            )
            .await
            .expect("prepare")
        else {
            panic!("json");
        };
        let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
        engine
            .execute_e2ee_command(
                ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "requestId": req_id,
                }),
            )
            .await
            .expect("record");
        engine
            .execute_e2ee_command(
                ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "win-1" }),
            )
            .await
            .expect("open");
        let _ = admit_test_machine(&engine, ws, &genesis_hex, "m-1").await;
        let ClientReply::Json { data: sess, .. } = engine
            .execute_e2ee_command(
                ws,
                "desktop_private",
                json!({ "op": "prepare", "machineId": "m-1" }),
            )
            .await
            .expect("prepare private")
        else {
            panic!("json");
        };
        let sid = sess.as_str().unwrap().to_owned();
        let keys: &dyn PrivateRoomKeys = &*engine;
        keys.load(ws, &sid).await.expect("load private ring");
        let custody = engine.unseal_workspace_custody(ws).await.unwrap();
        let genesis = custody.scope.group_id;
        let epoch_key = custody.open_epoch_by_number(0).unwrap().unwrap();
        sessions.push(((*ws).clone(), sid, genesis, epoch_key));
    }

    let (ws_a_id, sid_a, gen_a, w_a) = &sessions[0];
    let (ws_b_id, sid_b, gen_b, w_b) = &sessions[1];
    let keys: &dyn PrivateRoomKeys = &*engine;
    let frame_a = PrivateFrame {
        workspace_id: ws_a_id,
        session_id: sid_a,
        resource: &format!("roost:{}:sh:{sid_a}", ws_a_id.0),
        snapshot: false,
        genesis: gen_a,
        epoch: 0,
        epoch_key: w_a,
    };
    let frame_b = PrivateFrame {
        workspace_id: ws_b_id,
        session_id: sid_b,
        resource: &format!("roost:{}:sh:{sid_b}", ws_b_id.0),
        snapshot: false,
        genesis: gen_b,
        epoch: 0,
        epoch_key: w_b,
    };
    assert!(keys.seal(&frame_a, b"hi").is_ok());
    assert!(keys.seal(&frame_b, b"hi").is_ok());

    // Single-workspace reset clears ws_a's private rings and cancels open_key_rounds
    // without bumping global logout_gen or disturbing ws_b's loaded rings.
    let logout_gen_before = engine.logout_gen.load(Ordering::SeqCst);
    engine
        .execute_e2ee_command(
            ws_a_id,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws_a_id.0,
                "resetId": "11111111-2222-4333-8444-555555555559",
                "confirm": true,
            }),
        )
        .await
        .expect("reset ws_a");
    assert_eq!(
        engine.logout_gen.load(Ordering::SeqCst),
        logout_gen_before,
        "single-workspace reset must not bump global logout_gen"
    );
    assert_eq!(
        keys.seal(&frame_a, b"hi"),
        Err(PrivateFrameError::MissingKey)
    );
    assert!(
        keys.seal(&frame_b, b"hi").is_ok(),
        "sibling workspace private ring must stay intact"
    );

    // clear_runtime_secrets() bumps logout_gen first and clears remaining private_rings.
    engine.clear_runtime_secrets().await;
    assert_eq!(
        engine.logout_gen.load(Ordering::SeqCst),
        logout_gen_before + 1
    );
    assert_eq!(
        keys.seal(&frame_b, b"hi"),
        Err(PrivateFrameError::MissingKey)
    );

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_content_streams_token_prefers_relative_expires_in_under_clock_skew() {
    let dir = make_temp_dir("content-clock-skew");
    let ws = WorkspaceId("ws-pr2-clock-skew".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, cloud, _genesis, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;

    // Local clock is 1_700_000_000_000, i.e., 10 minutes ahead of server time
    // (server_now = 1_699_999_400_000, so server expiresAt = server_now + 300_000 = 1_699_999_700_000
    // is in the past relative to local clock, while expiresIn = 300 is still valid).
    *cloud.content_token_override.lock() = Some(json!({
        "token": "streams-grant-skewed",
        "bucketId": "lody-ec",
        "gatewayBaseUrl": "https://streams.lody.test",
        "expiresIn": 300,
        "expiresAt": 1_699_999_700_000u64,
    }));
    let ClientReply::Json { data: tok, .. } = engine
        .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
        .await
        .expect("relative expiresIn must keep valid token usable when local clock is fast")
    else {
        panic!("expected json");
    };
    assert_eq!(tok["token"], "streams-grant-skewed");

    // When expiresIn is missing, fall back to server expiresAt and reject if expired.
    *cloud.content_token_override.lock() = Some(json!({
        "token": "streams-grant-fallback-expired",
        "bucketId": "lody-ec",
        "gatewayBaseUrl": "https://streams.lody.test",
        "expiresAt": 1_699_999_700_000u64,
    }));
    let err = engine
        .execute_e2ee_command(&ws, "desktop_content_streams_token", json!({}))
        .await
        .expect_err("missing expiresIn must fall back to expiresAt and reject expired grant");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "invalid encrypted content grant");

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr2_feature_response_rejects_conflicting_duplicate_page_and_guest_scope_drift() {
    use crate::streams_remote_rpc::e2ee_wire::{RpcAuthRejection, authorize_rpc_ledger_peers};
    use lody_core::e2ee::rpc_secret::e2ee_rpc_policy;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::types::Role;

    let dir = make_temp_dir("dup-page-guest");
    let ws = WorkspaceId("ws-pr2-dup-page".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (engine, _cloud, genesis_hex, srv) =
        setup_pr2_engine_with_workspace(&dir, account_id, &ws).await;
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let machine_id = "machine-dup-1";
    let (machine_secrets, _) = admit_test_machine(&engine, &ws, &genesis_hex, machine_id).await;
    let profile = ProtocolProfile::LODY_V1;
    let machine_ident = machine_secrets.derive_identity(&profile).unwrap();
    let machine_p384 = derive_device_p384_key(&machine_secrets.signature_seed, &profile);
    let (machine_signer, _) = parse_p384_signing_key(machine_p384.private_scalar()).unwrap();
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    let (mut guest_ledger, _, _) = engine
        .load_verified_ledger_for_desktop(&ws, genesis)
        .await
        .unwrap();

    // 1. Guest authorization parity: Guest may ONLY call SessionRead Read RPCs, never Project/Machine/Write.
    guest_ledger
        .members
        .get_mut(&custody.member_id)
        .expect("custody member present")
        .role = Role::Guest;
    for allowed_method in [
        "session/live-status",
        "code-collab/open-diff-manifest",
        "code-collab/read-blob",
        "code-collab/v3-diff",
        "code-collab/v3-diff-read",
    ] {
        let policy = e2ee_rpc_policy(allowed_method).unwrap();
        assert!(
            authorize_rpc_ledger_peers(
                &guest_ledger,
                &custody.device_id,
                machine_id,
                allowed_method,
                &json!({ "sessionId": "s1" }),
                Some(policy),
            )
            .is_ok(),
            "guest SessionRead '{allowed_method}' must be allowed"
        );
    }
    for denied_method in [
        "local-project/list-branches",
        "local-project/git-state",
        "project/probe-local-member",
        "machine/ping",
        "file/list-dir",
        "code-collab/v3-query",
        "code-collab/v3-read",
        "session/cancel",
    ] {
        let policy = e2ee_rpc_policy(denied_method).unwrap();
        assert_eq!(
            authorize_rpc_ledger_peers(
                &guest_ledger,
                &custody.device_id,
                machine_id,
                denied_method,
                &json!({ "localProjectId": "p1", "sessionId": "s1" }),
                Some(policy),
            )
            .err(),
            Some(RpcAuthRejection::GuestDenied),
            "guest '{denied_method}' must be denied"
        );
    }
    assert_eq!(
        authorize_rpc_ledger_peers(
            &guest_ledger,
            &custody.device_id,
            machine_id,
            "session/dispatch-turn",
            &json!({ "sessionId": "s1" }),
            None,
        )
        .err(),
        Some(RpcAuthRejection::GuestDenied),
        "guest direct dispatch must be denied"
    );

    // 2. Duplicate page byte conflict must be rejected instead of silently keeping first page.
    let epoch_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let resource = format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()));
    let resp_key = derive_content_key_v1(
        &epoch_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
    )
    .unwrap();
    let feat_req_id = "ef".repeat(16);
    let feature_input = json!({
        "requestId": feat_req_id,
        "request": {
            "workspaceId": ws.0,
            "machineId": machine_id,
            "method": "machine/ping",
            "params": {},
        }
    });
    let ClientReply::Json {
        data: feat_prep, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_feature_rpc",
            json!({ "input": feature_input }),
        )
        .await
        .expect("prepareFeatureRpc")
    else {
        panic!("expected json");
    };
    let mut feat_hasher = Sha256::new();
    for v in feat_prep["frames"].as_array().unwrap() {
        let fb = hex::decode(v.as_str().unwrap()).unwrap();
        feat_hasher.update((fb.len() as u32).to_be_bytes());
        feat_hasher.update(&fb);
    }
    let feat_digest: [u8; 32] = feat_hasher.finalize().into();
    let req_id_bytes = hex::decode(&feat_req_id).unwrap();

    let outcome_bytes =
        serde_json::to_vec(&json!({ "ok": true, "result": { "pong": 99 } })).unwrap();
    let split = outcome_bytes.len() / 2;
    let page0 = &outcome_bytes[..split];
    let page1 = &outcome_bytes[split..];
    let mut alt_page0 = page0.to_vec();
    alt_page0[0] ^= b' '; // different bytes, same length

    let seal_page = |seq: u32, chunk: &[u8], nonce_byte: u8| {
        let mut p_payload = Vec::new();
        p_payload.extend_from_slice(&2u32.to_be_bytes());
        p_payload.extend_from_slice(&(outcome_bytes.len() as u32).to_be_bytes());
        p_payload.extend_from_slice(chunk);
        let mut body = vec![0u8];
        body.extend_from_slice(&req_id_bytes);
        body.extend_from_slice(&feat_digest);
        body.push(if seq + 1 == 2 { 1u8 } else { 0u8 });
        body.extend_from_slice(&seq.to_be_bytes());
        body.extend_from_slice(&(p_payload.len() as u32).to_be_bytes());
        body.extend_from_slice(&p_payload);
        let frame = seal_content_v1_with_nonce(
            &resp_key,
            &genesis,
            0,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &machine_ident.device_id,
            &machine_signer,
            &[],
            &body,
            &[nonce_byte; 24],
        )
        .unwrap();
        hex::encode(frame)
    };

    // First page 0 succeeds (pending).
    let ClientReply::Json { data: r0, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": seal_page(0, page0, 0xA1) }),
        )
        .await
        .expect("initial page 0 must succeed")
    else {
        panic!("expected json");
    };
    assert!(r0["response"].is_null());

    // Exact idempotent duplicate of page 0 is accepted cleanly.
    let ClientReply::Json { data: r0_dup, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": seal_page(0, page0, 0xA2) }),
        )
        .await
        .expect("identical duplicate page 0 must remain idempotent")
    else {
        panic!("expected json");
    };
    assert!(r0_dup["response"].is_null());

    // Conflicting duplicate of page 0 MUST be rejected!
    let conflict_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": seal_page(0, &alt_page0, 0xA3) }),
        )
        .await
        .expect_err("conflicting duplicate page 0 must fail");
    assert_eq!(conflict_err.kind, PortErrorKind::Forbidden);
    assert_eq!(conflict_err.message, "e2ee_feature_page");

    // Page 1 completes the valid original pages.
    let ClientReply::Json { data: r1, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_accept_feature_rpc_response",
            json!({ "input": feature_input, "frameHex": seal_page(1, page1, 0xA4) }),
        )
        .await
        .expect("page 1 must complete original reassembly")
    else {
        panic!("expected json");
    };
    assert_eq!(
        r1["response"],
        json!({ "ok": true, "result": { "pong": 99 } })
    );

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

fn dummy_dispatch(
    epoch: u32,
    id: &str,
) -> crate::e2ee_runtime::desktop_content_rpc::RetainedDispatchOriginal {
    crate::e2ee_runtime::desktop_content_rpc::RetainedDispatchOriginal {
        target_machine_id: "m-1".to_string(),
        target_device_id: [1u8; 32],
        target_signing_pk: [2u8; 97],
        epoch,
        request_id: id.to_string(),
        request_digest: [3u8; 32],
        requester_device: "dev".to_string(),
        requester_device_id: "dev-id".to_string(),
        e2ee_intent: "intent".to_string(),
        args_canonical: "{}".to_string(),
        frame: vec![0u8],
        acknowledged: false,
        created_at_ms: 0,
        last_touched_seq: 0,
    }
}

fn dummy_feature(
    epoch: u32,
    id: &str,
    expires_at: u64,
) -> crate::e2ee_runtime::desktop_content_rpc::RetainedFeatureOriginal {
    crate::e2ee_runtime::desktop_content_rpc::RetainedFeatureOriginal {
        target_machine_id: "m-1".to_string(),
        target_device_id: [1u8; 32],
        target_signing_pk: [2u8; 97],
        epoch,
        request_id: id.to_string(),
        request_digest: [3u8; 32],
        expires_at,
        requester_device: "dev".to_string(),
        requester_device_id: "dev-id".to_string(),
        input_canonical: "{}".to_string(),
        frames: vec![vec![0u8]],
        response_pages: crate::streams_remote_rpc::e2ee_wire::FeatureResponseReassembler::default(),
        created_at_ms: 0,
    }
}

#[test]
fn desktop_rpc_originals_never_evicts_fresh_inflight_dispatches_and_caps_acked() {
    use crate::e2ee_runtime::desktop_content_rpc::{
        DISPATCH_UNACKED_TTL_MS, DesktopRpcOriginals, MAX_RETAINED_ACKED_DISPATCH_ORIGINALS,
    };

    let base_now = 1_700_000_000_000_u64;
    let mut orig = DesktopRpcOriginals::default();

    // Prepare Dispatch 0 (in-flight, unacknowledged), then prepare 265 more dispatches
    // (mix of unacknowledged and acknowledged) within TTL.
    let inflight_key = ("s-inflight-0".to_string(), "t-1".to_string());
    orig.insert_dispatch(
        inflight_key.clone(),
        dummy_dispatch(0, "req-inflight-0"),
        0,
        base_now,
    );
    for i in 0..(MAX_RETAINED_ACKED_DISPATCH_ORIGINALS + 5) {
        let key = (format!("s-acked-{i}"), "t-1".to_string());
        let req_id = format!("req-acked-{i}");
        orig.insert_dispatch(key.clone(), dummy_dispatch(0, &req_id), 0, base_now + 1);
        orig.mark_dispatch_acknowledged(&key, &req_id, base_now + 1);
    }
    for i in 0..10 {
        let key = (format!("s-inflight-extra-{i}"), "t-1".to_string());
        orig.insert_dispatch(
            key,
            dummy_dispatch(0, &format!("req-inflight-extra-{i}")),
            0,
            base_now + 2,
        );
    }

    // Touch acked-5 (cache hit) so acked-6 becomes the oldest evicted entry when one more ack arrives.
    orig.touch_dispatch(&("s-acked-5".to_string(), "t-1".to_string()));
    let extra_key = ("s-acked-new".to_string(), "t-1".to_string());
    orig.insert_dispatch(
        extra_key.clone(),
        dummy_dispatch(0, "req-acked-new"),
        0,
        base_now + 3,
    );
    orig.mark_dispatch_acknowledged(&extra_key, "req-acked-new", base_now + 3);

    // Fresh in-flight Dispatch 0 and all 10 extra unacked dispatches remain intact.
    assert!(orig.dispatches.contains_key(&inflight_key));
    for i in 0..10 {
        assert!(
            orig.dispatches
                .contains_key(&(format!("s-inflight-extra-{i}"), "t-1".to_string()))
        );
    }
    // Acknowledged dispatches are capped at MAX_RETAINED_ACKED_DISPATCH_ORIGINALS;
    // acked-0..=4 and acked-6 were evicted while touched acked-5 survived.
    let acked_count = orig.dispatches.values().filter(|e| e.acknowledged).count();
    assert_eq!(acked_count, MAX_RETAINED_ACKED_DISPATCH_ORIGINALS);
    assert!(
        orig.dispatches
            .contains_key(&("s-acked-5".to_string(), "t-1".to_string()))
    );
    assert!(
        !orig
            .dispatches
            .contains_key(&("s-acked-6".to_string(), "t-1".to_string()))
    );

    // Acknowledging Dispatch 0 with wrong request_id does not flip acknowledged;
    // matching request_id succeeds.
    orig.mark_dispatch_acknowledged(&inflight_key, "wrong-req", base_now + 4);
    assert!(!orig.dispatches[&inflight_key].acknowledged);
    orig.mark_dispatch_acknowledged(&inflight_key, "req-inflight-0", base_now + 4);
    assert!(orig.dispatches[&inflight_key].acknowledged);

    // Abandoned unacknowledged dispatches survive at exact TTL boundary and prune 1ms past it.
    let boundary_key = ("s-boundary".to_string(), "t-1".to_string());
    orig.insert_dispatch(
        boundary_key.clone(),
        dummy_dispatch(0, "req-boundary"),
        0,
        base_now + 10,
    );
    orig.prune_dispatches(base_now + 10 + DISPATCH_UNACKED_TTL_MS);
    assert!(orig.dispatches.contains_key(&boundary_key));
    // All extra unacked dispatches created at base_now + 2 are past TTL and pruned.
    for i in 0..10 {
        assert!(
            !orig
                .dispatches
                .contains_key(&(format!("s-inflight-extra-{i}"), "t-1".to_string()))
        );
    }
    orig.prune_dispatches(base_now + 10 + DISPATCH_UNACKED_TTL_MS + 1);
    assert!(!orig.dispatches.contains_key(&boundary_key));
}

#[test]
fn desktop_rpc_originals_keeps_unexpired_multipage_features_and_prunes_expired() {
    use crate::e2ee_runtime::desktop_content_rpc::DesktopRpcOriginals;

    const SKEW_MS: u64 = 10 * 60_000;
    let base_now = 1_700_000_000_000_u64;
    let mut orig = DesktopRpcOriginals::default();

    // Insert Feature 0 with page 0 buffered (simulating an in-flight multi-page RPC).
    let mut f0 = dummy_feature(0, "f-multipage-0", base_now + 60_000);
    assert!(
        f0.response_pages
            .push_page(0, 2, 10, vec![1, 2, 3, 4, 5])
            .expect("push page 0")
            .is_none()
    );
    orig.insert_feature("f-multipage-0".to_string(), f0, 0, base_now);

    // Prepare 135 more unexpired Feature RPCs while Feature 0 is awaiting page 2.
    for i in 0..135 {
        let id = format!("f-burst-{i}");
        orig.insert_feature(
            id.clone(),
            dummy_feature(0, &id, base_now + 60_000),
            0,
            base_now + 1,
        );
    }
    // Feature 0 and its buffered page 0 MUST remain intact for page 2 reassembly.
    let mut saved_f0 = orig
        .features
        .get("f-multipage-0")
        .expect("in-flight multipage feature must not be evicted")
        .clone();
    let combined = saved_f0
        .response_pages
        .push_page(1, 2, 10, vec![6, 7, 8, 9, 10])
        .expect("push page 1")
        .expect("page 1 completes multipage response");
    assert_eq!(combined.as_slice(), &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert_eq!(orig.features.len(), 136);

    // Entry with expires_at == 0 uses created_at_ms + CLOCK_SKEW_TOLERANCE_MS as deadline.
    orig.insert_feature(
        "f-zero-exp".to_string(),
        dummy_feature(0, "f-zero-exp", 0),
        0,
        base_now,
    );
    // At exact deadline for f-zero-exp (base_now + SKEW_MS), it stays alive.
    orig.prune_expired_features(base_now + SKEW_MS);
    assert!(orig.features.contains_key("f-zero-exp"));
    assert!(orig.features.contains_key("f-multipage-0"));

    // 1ms past f-zero-exp deadline prunes f-zero-exp while f-multipage-0 still has 60s left.
    orig.prune_expired_features(base_now + SKEW_MS + 1);
    assert!(!orig.features.contains_key("f-zero-exp"));
    assert!(orig.features.contains_key("f-multipage-0"));

    // At exact deadline for f-multipage-0 and burst entries, they stay alive;
    // 1ms past deadline, inserting a new feature prunes all expired abandoned entries.
    orig.prune_expired_features(base_now + 60_000 + SKEW_MS);
    assert_eq!(orig.features.len(), 136);
    orig.insert_feature(
        "f-fresh".to_string(),
        dummy_feature(0, "f-fresh", base_now + 60_000 + SKEW_MS + 60_000),
        0,
        base_now + 60_000 + SKEW_MS + 1,
    );
    assert_eq!(orig.features.len(), 1);
    assert!(orig.features.contains_key("f-fresh"));
}

#[tokio::test]
async fn e2ee_pr5_dek_cache_reuses_unwrap_and_fences_evictions() {
    let dir = make_temp_dir("pr5-dek-cache");
    let ws = WorkspaceId("ws-pr5-dek-cache".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge {
        kek: Arc::clone(&kek),
    });
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            Arc::clone(&store),
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins dir");

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr5_dek_cache_001",
                "name": "PR5 Vault",
                "slug": "pr5-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("expected json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "requestId": "req_pr5_dek_cache_001",
                }),
            )
            .await
            .expect("record created"),
    );

    // Open two desktop readers so we can test closing one vs closing the last.
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-1" }),
            )
            .await
            .expect("open reader-1"),
    );
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-2" }),
            )
            .await
            .expect("open reader-2"),
    );

    let machine_id = "machine-pr5-dek";
    let (machine_secrets, _) = admit_test_machine(&engine, &ws, &genesis_hex, machine_id).await;
    let profile = ProtocolProfile::LODY_V1;
    let machine_ident = machine_secrets.derive_identity(&profile).unwrap();
    let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
    let custody = engine.unseal_workspace_custody(&ws).await.unwrap();
    let epoch_key = custody.open_epoch_by_number(0).unwrap().unwrap();
    let resource = format!("rpc:{}", URL_SAFE_NO_PAD.encode(machine_id.as_bytes()));
    let resp_key = derive_content_key_v1(
        &epoch_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
    )
    .unwrap();
    let machine_p384 = derive_device_p384_key(&machine_secrets.signature_seed, &profile);
    let (machine_signer, _) = parse_p384_signing_key(machine_p384.private_scalar()).unwrap();

    // Evict any warmup entry and assert an entire hot data-plane burst calls unwrap_kek ONCE.
    engine.unsealed_deks.write().clear();
    kek.unwrap_calls.store(0, Ordering::SeqCst);

    // 1. desktop_prepare_dispatch
    let dispatch_input = json!({
        "sessionId": "sess-pr5-1",
        "userTurnId": "turn-pr5-1",
        "userId": account_id,
        "timestamp": "2026-12-22T00:00:00.000Z",
        "inputConfig": {
            "prompt": "hello pr5",
            "cliType": "builtin",
            "agentType": "claude-code",
        },
    });
    let ClientReply::Json {
        data: disp_prep, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_dispatch",
            json!({
                "targetMachineId": machine_id,
                "input": dispatch_input,
            }),
        )
        .await
        .expect("prepare dispatch")
    else {
        panic!("expected json");
    };
    let req_frame = hex::decode(disp_prep["frameHex"].as_str().unwrap()).unwrap();
    let req_id_bytes = hex::decode(disp_prep["requestId"].as_str().unwrap()).unwrap();
    let req_digest: [u8; 32] = Sha256::digest(&req_frame).into();
    let ack_json = serde_json::to_vec(&json!({
        "type": "session/dispatch-turn_response",
        "sessionId": "sess-pr5-1",
        "userTurnId": "turn-pr5-1",
        "accepted": true,
        "disposition": "accepted",
    }))
    .unwrap();
    let mut resp_body = vec![0u8];
    resp_body.extend_from_slice(&req_id_bytes);
    resp_body.extend_from_slice(&req_digest);
    resp_body.push(0u8);
    resp_body.extend_from_slice(&0u32.to_be_bytes());
    resp_body.extend_from_slice(&(ack_json.len() as u32).to_be_bytes());
    resp_body.extend_from_slice(&ack_json);
    let resp_frame = seal_content_v1_with_nonce(
        &resp_key,
        &genesis,
        0,
        &resource,
        ContentPurpose::RpcResponse,
        None,
        &machine_ident.device_id,
        &machine_signer,
        &[],
        &resp_body,
        &[0x61; 24],
    )
    .unwrap();

    // 2. desktop_accept_dispatch_response
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_accept_dispatch_response",
                json!({
                    "targetMachineId": machine_id,
                    "input": dispatch_input,
                    "frameHex": hex::encode(&resp_frame),
                }),
            )
            .await
            .expect("accept dispatch"),
    );

    // 3. desktop_prepare_feature_rpc + 2-page desktop_accept_feature_rpc_response
    let feat_req_id = "cd".repeat(16);
    let feature_input = json!({
        "requestId": feat_req_id,
        "request": {
            "workspaceId": ws.0,
            "machineId": machine_id,
            "method": "machine/ping",
            "params": {},
        }
    });
    let ClientReply::Json {
        data: feat_prep, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_prepare_feature_rpc",
            json!({ "input": feature_input }),
        )
        .await
        .expect("prepare feature rpc")
    else {
        panic!("expected json");
    };
    let mut feat_hasher = Sha256::new();
    for v in feat_prep["frames"].as_array().unwrap() {
        let fb = hex::decode(v.as_str().unwrap()).unwrap();
        feat_hasher.update((fb.len() as u32).to_be_bytes());
        feat_hasher.update(&fb);
    }
    let feat_digest: [u8; 32] = feat_hasher.finalize().into();
    let feat_req_id_bytes = hex::decode(&feat_req_id).unwrap();
    let outcome_bytes =
        serde_json::to_vec(&json!({ "ok": true, "result": { "pong": 7 } })).unwrap();
    let split = outcome_bytes.len() / 2;
    let pages = [&outcome_bytes[..split], &outcome_bytes[split..]];
    for (seq, chunk) in pages.iter().enumerate() {
        let mut p_payload = Vec::new();
        p_payload.extend_from_slice(&(pages.len() as u32).to_be_bytes());
        p_payload.extend_from_slice(&(outcome_bytes.len() as u32).to_be_bytes());
        p_payload.extend_from_slice(chunk);
        let mut body = vec![0u8];
        body.extend_from_slice(&feat_req_id_bytes);
        body.extend_from_slice(&feat_digest);
        body.push(if seq + 1 == pages.len() { 1u8 } else { 0u8 });
        body.extend_from_slice(&(seq as u32).to_be_bytes());
        body.extend_from_slice(&(p_payload.len() as u32).to_be_bytes());
        body.extend_from_slice(&p_payload);
        let frame = seal_content_v1_with_nonce(
            &resp_key,
            &genesis,
            0,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &machine_ident.device_id,
            &machine_signer,
            &[],
            &body,
            &[0x62 + seq as u8; 24],
        )
        .unwrap();
        drop(
            engine
                .execute_e2ee_command(
                    &ws,
                    "desktop_accept_feature_rpc_response",
                    json!({ "input": feature_input, "frameHex": hex::encode(frame) }),
                )
                .await
                .expect("accept feature page"),
        );
    }

    // 4. desktop_seal
    let seal_payload = json!({
        "epoch": 0,
        "room": { "kind": "meta" },
        "context": {
            "protocol": "loro-streams-crdt-payload-protection",
            "version": 2,
            "kind": "update_batch",
        },
        "plaintextB64": B64_STD.encode(b"cached dek payload"),
        "additionalDataB64": "",
    });
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("desktop seal"),
    );

    assert_eq!(
        kek.unwrap_calls.load(Ordering::SeqCst),
        1,
        "entire hot data-plane burst must call unwrap_kek only once"
    );

    // Closing one of two readers keeps DEK cached.
    engine.release_desktop_reader_lease(&ws, Some("reader-1"));
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal with reader-2 still open"),
    );
    assert_eq!(kek.unwrap_calls.load(Ordering::SeqCst), 1);

    // Closing the last desktop reader evicts DEK -> next unseal after reopening calls unwrap_kek.
    engine.release_desktop_reader_lease(&ws, Some("reader-2"));
    assert!(engine.unsealed_deks.read().get(&ws).is_none());
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-3" }),
            )
            .await
            .expect("reopen reader-3"),
    );
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal after reopening"),
    );
    assert_eq!(kek.unwrap_calls.load(Ordering::SeqCst), 2);

    // Locking the workspace evicts DEK.
    engine.mark_workspace_unlocked(&ws, false);
    assert!(engine.unsealed_deks.read().get(&ws).is_none());
    engine.mark_workspace_unlocked(&ws, true);
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal after re-unlock"),
    );
    assert_eq!(kek.unwrap_calls.load(Ordering::SeqCst), 3);

    // Bumping logout_gen / clear_runtime_secrets evicts DEK.
    engine.logout_gen.fetch_add(1, Ordering::SeqCst);
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal after logout_gen bump"),
    );
    assert_eq!(kek.unwrap_calls.load(Ordering::SeqCst), 4);
    engine.clear_runtime_secrets().await;
    assert!(engine.unsealed_deks.read().is_empty());

    // Re-unlock and reopen desktop reader to populate cache, then verify wrapped_dek change forces fresh unwrap.
    engine.mark_workspace_unlocked(&ws, true);
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-4" }),
            )
            .await
            .expect("reopen reader-4"),
    );
    kek.unwrap_calls.store(0, Ordering::SeqCst);
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal populates cache"),
    );
    assert_eq!(kek.unwrap_calls.load(Ordering::SeqCst), 1);
    let scope = engine.custody_scope(genesis);
    let mut loaded = store.load(&scope).await.unwrap().unwrap();
    let mut container = CustodyContainer::decode(&loaded.custody_blob).unwrap();
    container.wrapped_dek.ciphertext.push(0xFF);
    loaded.custody_blob = container.encode().unwrap();
    let prev_rev = loaded.rev;
    store
        .save_atomic(&scope, Some(prev_rev), &loaded)
        .await
        .expect("persist mutated wrapped_dek");
    let err = engine
        .unseal_workspace_custody(&ws)
        .await
        .err()
        .expect("mutated wrapped_dek must miss cache and fail unwrap");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        kek.unwrap_calls.load(Ordering::SeqCst),
        2,
        "changed wrapped_dek must bypass cache and call unwrap_kek"
    );
    assert!(
        engine.unsealed_deks.read().get(&ws).is_none(),
        "stale cached DEK must be evicted on wrapped_dek mismatch"
    );

    // Restore original wrapped_dek for concurrent logout_in_progress fencing test.
    container.wrapped_dek.ciphertext.pop();
    loaded.custody_blob = container.encode().unwrap();
    let prev_rev = store.load(&scope).await.unwrap().unwrap().rev;
    store
        .save_atomic(&scope, Some(prev_rev), &loaded)
        .await
        .expect("restore wrapped_dek");

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *kek.unwrap_gate.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
    let eng_task = Arc::clone(&engine);
    let ws_task = ws.clone();
    let inflight = tokio::spawn(async move { eng_task.unseal_workspace_custody(&ws_task).await });
    entered.notified().await;
    engine.logout_in_progress.fetch_add(1, Ordering::SeqCst);
    release.notify_one();
    drop(inflight.await.expect("join").expect("unseal ok"));
    engine.logout_in_progress.fetch_sub(1, Ordering::SeqCst);
    assert!(
        engine.unsealed_deks.read().get(&ws).is_none(),
        "concurrent logout_in_progress > 0 must prevent populating DEK cache after await"
    );

    // Reset workspace evicts any cached DEK.
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload)
            .await
            .expect("re-populate cache before reset"),
    );
    assert!(engine.unsealed_deks.read().get(&ws).is_some());
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_reset_identity",
                json!({
                    "confirm": true,
                    "resetId": "22222222-2222-4222-8222-222222222222",
                    "workspaceId": ws.0,
                    "expectedAccountId": account_id,
                }),
            )
            .await
            .expect("reset workspace"),
    );
    assert!(engine.unsealed_deks.read().get(&ws).is_none());

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_pr5_inflight_unwrap_does_not_repopulate_after_last_reader_close() {
    let dir = make_temp_dir("pr5-dek-race");
    let ws = WorkspaceId("ws-pr5-dek-race".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge {
        kek: Arc::clone(&kek),
    });
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins dir");

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr5_dek_race_001",
                "name": "PR5 Race Vault",
                "slug": "pr5-race-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("expected json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "requestId": "req_pr5_dek_race_001",
                }),
            )
            .await
            .expect("record created"),
    );
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-1" }),
            )
            .await
            .expect("open reader-1"),
    );

    let seal_payload = json!({
        "epoch": 0,
        "room": { "kind": "meta" },
        "context": {
            "protocol": "loro-streams-crdt-payload-protection",
            "version": 2,
            "kind": "update_batch",
        },
        "plaintextB64": B64_STD.encode(b"race payload"),
        "additionalDataB64": "",
    });

    // Scenario A: last desktop reader closes while desktop_seal is awaiting unwrap_kek.
    engine.unsealed_deks.write().clear();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *kek.unwrap_gate.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
    let eng_task = Arc::clone(&engine);
    let ws_task = ws.clone();
    let payload_task = seal_payload.clone();
    let inflight = tokio::spawn(async move {
        eng_task
            .execute_e2ee_command(&ws_task, "desktop_seal", payload_task)
            .await
    });
    entered.notified().await;
    engine.release_desktop_reader_lease(&ws, Some("reader-1"));
    release.notify_one();
    drop(inflight.await.expect("join"));
    assert!(
        engine.unsealed_deks.read().get(&ws).is_none(),
        "in-flight unwrap_kek must not repopulate unsealed_deks after last desktop reader closed"
    );

    // Reopening and sealing must perform a fresh unwrap_kek.
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-2" }),
            )
            .await
            .expect("reopen reader-2"),
    );
    kek.unwrap_calls.store(0, Ordering::SeqCst);
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload.clone())
            .await
            .expect("seal after reopen"),
    );
    assert_eq!(
        kek.unwrap_calls.load(Ordering::SeqCst),
        1,
        "reopen + seal must unwrap freshly instead of reusing pre-close in-flight DEK"
    );

    // Scenario B: cache clear() while unwrap_kek is in flight also prevents repopulation.
    engine.unsealed_deks.write().clear();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *kek.unwrap_gate.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
    let eng_task = Arc::clone(&engine);
    let ws_task = ws.clone();
    let inflight = tokio::spawn(async move {
        eng_task
            .execute_e2ee_command(&ws_task, "desktop_seal", seal_payload)
            .await
    });
    entered.notified().await;
    engine.unsealed_deks.write().clear();
    release.notify_one();
    drop(inflight.await.expect("join").expect("seal ok"));
    assert!(
        engine.unsealed_deks.read().is_empty(),
        "in-flight unwrap_kek must not repopulate unsealed_deks after clear()"
    );

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

struct GatedE2eeStore {
    inner: SqliteE2eeStore,
    load_gate: SyncMutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
}

#[async_trait]
impl E2eeStore for GatedE2eeStore {
    async fn load(
        &self,
        scope: &loro_e2ee::CustodyScope,
    ) -> Result<Option<loro_e2ee::GroupLocalState>, loro_e2ee::StoreError> {
        let gate = self.load_gate.lock().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        self.inner.load(scope).await
    }

    async fn save_atomic(
        &self,
        scope: &loro_e2ee::CustodyScope,
        expected_rev: Option<u64>,
        state: &loro_e2ee::GroupLocalState,
    ) -> Result<u64, loro_e2ee::StoreError> {
        self.inner.save_atomic(scope, expected_rev, state).await
    }

    async fn delete(&self, scope: &loro_e2ee::CustodyScope) -> Result<(), loro_e2ee::StoreError> {
        self.inner.delete(scope).await
    }
}

#[tokio::test]
async fn e2ee_pr5_store_load_race_does_not_repopulate_after_last_reader_close() {
    let dir = make_temp_dir("pr5-dek-store-race");
    let ws = WorkspaceId("ws-pr5-dek-store-race".to_string());
    let account_id = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let (repo, srv) = spawn_pr2_repo_client();
    let kek = Arc::new(Pr2TestKekPort::default());
    let bridge = Arc::new(Pr2TestHostBridge {
        kek: Arc::clone(&kek),
    });
    let cloud = Arc::new(Pr2CloudRpcStub::default());
    let gated_store = Arc::new(GatedE2eeStore {
        inner: SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open sqlite"),
        load_gate: SyncMutex::new(None),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(Pr2TestBackend {
                profile: pr2_profile(),
                account_id: account_id.to_string(),
            }),
            bridge,
            Arc::clone(&gated_store) as Arc<dyn E2eeStore>,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    engine
        .pins
        .load_and_bind(&dir, ServerId::official_cloud().as_str())
        .expect("bind pins dir");

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("__account__".to_string()),
            "desktop_prepare_creation",
            json!({
                "accountId": account_id,
                "requestId": "req_pr5_store_race_001",
                "name": "PR5 Store Race Vault",
                "slug": "pr5-store-race-vault",
            }),
        )
        .await
        .expect("prepare creation")
    else {
        panic!("expected json");
    };
    let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "requestId": "req_pr5_store_race_001",
                }),
            )
            .await
            .expect("record created"),
    );
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-1" }),
            )
            .await
            .expect("open reader-1"),
    );

    let seal_payload = json!({
        "epoch": 0,
        "room": { "kind": "meta" },
        "context": {
            "protocol": "loro-streams-crdt-payload-protection",
            "version": 2,
            "kind": "update_batch",
        },
        "plaintextB64": B64_STD.encode(b"store race payload"),
        "additionalDataB64": "",
    });

    // Pause desktop_seal inside E2eeStore::load(), close the last desktop reader, then resume.
    engine.unsealed_deks.write().clear();
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *gated_store.load_gate.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
    let eng_task = Arc::clone(&engine);
    let ws_task = ws.clone();
    let payload_task = seal_payload.clone();
    let inflight = tokio::spawn(async move {
        eng_task
            .execute_e2ee_command(&ws_task, "desktop_seal", payload_task)
            .await
    });
    entered.notified().await;
    engine.release_desktop_reader_lease(&ws, Some("reader-1"));
    release.notify_one();
    drop(inflight.await.expect("join"));
    assert!(
        engine.unsealed_deks.read().get(&ws).is_none(),
        "desktop_seal suspended in store.load() must not populate unsealed_deks after last reader closed"
    );

    // Reopening and sealing must perform a fresh unwrap_kek.
    drop(
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": account_id, "readerOwner": "reader-2" }),
            )
            .await
            .expect("reopen reader-2"),
    );
    kek.unwrap_calls.store(0, Ordering::SeqCst);
    drop(
        engine
            .execute_e2ee_command(&ws, "desktop_seal", seal_payload)
            .await
            .expect("seal after reopen"),
    );
    assert_eq!(
        kek.unwrap_calls.load(Ordering::SeqCst),
        1,
        "reopen + seal must unwrap freshly after store.load() raced with last reader close"
    );

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}
