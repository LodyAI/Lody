#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;

/// Frozen cross-language vectors shared with `packages/e2ee-core/test/foundation.test.ts`.
const CROCKFORD_VECTORS: [(&str, &str); 2] = [
    (
        "2w8hg7s65mt3pgj9a1bnwsbcedx48wr",
        "1f1711181f262d343b424950575e656c737a4473000000000000000000000000",
    ),
    (
        "zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj",
        "25ffffffff07a5acb3bac1c8cfd6dde4ebf2f900070e1ca90000000000000000",
    ),
];

#[test]
fn crockford_account_ids_match_ts_golden_vectors_and_reject_non_canonical_input() {
    for (account_id, expected_hex) in CROCKFORD_VECTORS {
        let user_id = ledger_user_id_from_account_id(account_id).expect("canonical id");
        assert_eq!(hex::encode(user_id), expected_hex, "{account_id}");
        assert_eq!(
            account_id_from_ledger_user_id(&user_id).as_deref(),
            Some(account_id)
        );
    }
    let too_long = "0".repeat(50);
    for bad in ["", "2W8HG", "ilou", "abc-d", too_long.as_str()] {
        assert!(ledger_user_id_from_account_id(bad).is_err(), "{bad:?}");
    }
    let mut trailing_bits = ledger_user_id_from_account_id("zz").expect("canonical id");
    trailing_bits[31] = 1;
    assert_eq!(account_id_from_ledger_user_id(&trailing_bits), None);
    assert_eq!(account_id_from_ledger_user_id(&[0u8; 32]), None);
}

#[test]
fn content_grant_is_never_the_raw_credential_empty_or_expired() {
    let credential = "ab".repeat(32);
    let grant = |token: &str, expires_at_epoch_ms| lody_ports::StreamsSyncToken {
        token: token.to_string(),
        sync_url: "https://streams.invalid".to_string(),
        shard_host_suffix: None,
        route_candidates: Vec::new(),
        expires_at_epoch_ms,
    };
    assert!(is_usable_content_grant(
        &grant("grant-1", 2_000),
        &credential,
        1_000
    ));
    for rejected in [
        grant(&credential, 2_000),
        grant(&format!(" {credential}\n"), 2_000),
        grant("  ", 2_000),
        grant("grant-1", 1_000),
    ] {
        assert!(!is_usable_content_grant(&rejected, &credential, 1_000));
    }
}

#[test]
fn e2ee_runtime_reaches_convex_only_through_typed_endpoints() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/e2ee_runtime");
    let mut typed_calls = 0usize;
    for entry in std::fs::read_dir(&dir).expect("read e2ee_runtime") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
            continue;
        }
        let src = std::fs::read_to_string(&path).expect("read source");
        let raw_call = ["call_", "convex("].concat();
        assert!(
            !src.contains(&raw_call),
            "raw Convex call in {}",
            path.display()
        );
        typed_calls += src.matches(&["call_e2ee_", "endpoint("].concat()).count();
    }
    assert!(typed_calls > 0);
}

pub(super) fn spawn_test_repo_client(
    fail_keyring_clear_ns: Option<String>,
) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, KEYRING_SECRET_FRAME_TAG, RepoError, RpcResult,
        ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                if let Ok((k_env, _secret)) = decode_keyring_secret_frame(&body) {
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
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let msg = match &env.request {
                ClientRequest::KeyringClear { namespace }
                    if fail_keyring_clear_ns.as_deref() == Some(namespace.as_str()) =>
                {
                    ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Storage(format!(
                            "injected keyring clear failure for {namespace}"
                        )),
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        receiving_held: false,
                    },
                },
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
    (repo_client, srv)
}

#[tokio::test]
async fn roost_writer_seed_is_deleted_only_on_logout_lock_and_preserved_on_single_workspace_lock() {
    use crate::e2ee::ClientE2eeEngine;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use serde_json::json;

    struct NoopBackend(ServerProfile);
    #[async_trait]
    impl AuthAndAccessPort for NoopBackend {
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
            Ok(Some(UserId("u-logout-test".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for NoopBackend {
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
    impl LodyControlBackend for NoopBackend {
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
    struct NoopBridge;
    #[async_trait]
    impl ClientHostBridge for NoopBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "lody-e2ee-seed-logout-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-seed-logout".to_string(),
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
    let (repo_client, _srv) = spawn_test_repo_client(None);
    let engine = LoroE2eeRuntimeEngine::new(
        repo_client,
        Arc::new(NoopBackend(profile)),
        Arc::new(NoopBridge),
        Arc::new(MemE2eeStore::default()),
        Arc::new(VirtualClock::new(1_000)),
    );
    engine.set_legacy_ts_data_dir(&dir);

    // Mount an encrypted workspace and attach an event sink to verify logout emits
    // `E2eeState::Locked` (triggering `SessionSyncHub` cache purge + `local_owner_hex` reset).
    let ws_enc = WorkspaceId("ws-enc-logout".to_string());
    engine
        .verify_and_pin_mode(
            &ws_enc,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: "aa".repeat(32),
            },
        )
        .expect("pin encrypted workspace");
    drop(
        engine
            .resolve_runtime_for_command(&ws_enc, Some([0xaa; 32]))
            .await
            .expect("mount encrypted runtime"),
    );
    let locked_events: Arc<std::sync::Mutex<Vec<WorkspaceId>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let pre_logout_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let pre_logout_hook_counter = Arc::clone(&pre_logout_count);
    engine.attach_pre_logout_hook(Arc::new(move || {
        pre_logout_hook_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));

    let seed_path = dir.join(intent::scoped_roost_writer_seed_filename(
        ServerId::official_cloud().as_str(),
        "u-logout-test",
    ));
    let in_logout_phase = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let locked_sink = Arc::clone(&locked_events);
    let seed_path_for_sink = seed_path.clone();
    let pre_logout_for_sink = Arc::clone(&pre_logout_count);
    let in_logout_for_sink = Arc::clone(&in_logout_phase);
    *engine.event_sink.write() = Some(Arc::new(move |ev| {
        if let E2eeState::Locked { workspace_id } = ev {
            if in_logout_for_sink.load(std::sync::atomic::Ordering::SeqCst) {
                assert!(
                    !seed_path_for_sink.exists(),
                    "scoped roost_writer_seed MUST be deleted strictly before E2eeState::Locked fires"
                );
                assert!(
                    pre_logout_for_sink.load(std::sync::atomic::Ordering::SeqCst) > 0,
                    "pre_logout_hook MUST execute strictly before E2eeState::Locked fires"
                );
            }
            locked_sink.lock().expect("lock").push(workspace_id);
        }
    }));

    let first_owner = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("create roost owner")["ownerB64"]
        .as_str()
        .expect("ownerB64")
        .to_string();
    // Frames publish the owner: it must be the public key wire v1 derived, never the seed.
    let stored = std::fs::read(&seed_path).expect("read stored seed");
    assert_eq!(
        crate::rpc::roost_owner_hex(&first_owner).unwrap(),
        hex::encode(crate::rpc::legacy_roost_owner(&stored.try_into().unwrap()))
    );

    // Single-workspace lock / revocation reasons must NOT wipe the installation writer seed.
    let ws = WorkspaceId("ws-plain".to_string());
    for non_logout_reason in [
        "device_revoked",
        "member_removed",
        "account_switch",
        "user_explicit_lock",
    ] {
        drop(
            engine
                .execute_e2ee_command(&ws, "lock", json!({ "reason": non_logout_reason }))
                .await,
        );
        assert!(
            seed_path.exists(),
            "lock reason '{non_logout_reason}' must preserve scoped roost_writer_seed"
        );
    }

    // Logout with empty workspaceId succeeds, removes scoped seed, and emits
    // `E2eeState::Locked` for every mounted encrypted workspace.
    in_logout_phase.store(true, std::sync::atomic::Ordering::SeqCst);
    locked_events.lock().expect("lock").clear();
    let reply = engine
        .execute_e2ee_command(
            &WorkspaceId(String::new()),
            "lock",
            json!({ "reason": "logout" }),
        )
        .await
        .expect("logout lock succeeds even with empty workspaceId");
    assert!(matches!(reply, ClientReply::Json { .. }));
    assert!(
        !seed_path.exists(),
        "logout lock must remove scoped roost_writer_seed"
    );
    assert!(
        locked_events.lock().expect("lock").contains(&ws_enc),
        "logout must emit E2eeState::Locked for mounted encrypted workspaces"
    );

    // Next Roost write generates a fresh writer seed; `sign_out` also wipes it on plaintext ws
    // and emits `E2eeState::Locked` for mounted encrypted sibling workspaces.
    let second_owner = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("recreate roost owner")["ownerB64"]
        .as_str()
        .expect("ownerB64")
        .to_string();
    assert_ne!(first_owner, second_owner);
    assert!(seed_path.exists());

    locked_events.lock().expect("lock").clear();
    engine
        .execute_e2ee_command(&ws, "lock", json!({ "reason": "sign_out" }))
        .await
        .expect("sign_out lock succeeds on plaintext workspace");
    assert!(
        !seed_path.exists(),
        "sign_out lock must remove scoped roost_writer_seed"
    );
    assert!(
        locked_events.lock().expect("lock").contains(&ws_enc),
        "sign_out on plaintext workspace must still emit E2eeState::Locked for encrypted siblings"
    );

    // Logout targeting an encrypted workspace directly must emit `E2eeState::Locked` for BOTH
    // the target and every mounted encrypted sibling AND delete scoped seed.
    let ws_enc_2 = WorkspaceId("ws-enc-logout-2".to_string());
    engine
        .verify_and_pin_mode(
            &ws_enc_2,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: "bb".repeat(32),
            },
        )
        .expect("pin second encrypted workspace");
    drop(
        engine
            .resolve_runtime_for_command(&ws_enc_2, Some([0xbb; 32]))
            .await
            .expect("mount second encrypted runtime"),
    );
    drop(
        engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("recreate roost writer seed for encrypted logout"),
    );
    assert!(seed_path.exists());

    locked_events.lock().expect("lock").clear();
    engine
        .execute_e2ee_command(&ws_enc, "lock", json!({ "reason": "logout" }))
        .await
        .expect("encrypted-target logout succeeds when keyring clears cleanly");
    assert!(
        !seed_path.exists(),
        "encrypted-target logout must delete scoped roost_writer_seed"
    );
    let emitted = locked_events.lock().expect("lock").clone();
    assert!(
        emitted.contains(&ws_enc) && emitted.contains(&ws_enc_2),
        "encrypted-target logout must emit E2eeState::Locked for both target and sibling workspaces"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn roost_writer_seed_isolation_fail_closed_and_pre_cleared_token_logout_ordering() {
    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::{CustodyScope, E2eeStore as _, GroupLocalState, MemE2eeStore};
    use loro_repo_client::{ClientOptions, FramedStreamTransport};
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct SwitchableBackend {
        profile: ServerProfile,
        current_user: RwLock<Option<String>>,
    }
    #[async_trait]
    impl AuthAndAccessPort for SwitchableBackend {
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
            Ok(self.current_user.read().clone().map(UserId))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for SwitchableBackend {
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
    impl LodyControlBackend for SwitchableBackend {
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
    struct TokenBridge(RwLock<Option<String>>);
    #[async_trait]
    impl ClientHostBridge for TokenBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(self.0.read().clone())
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "lody-e2ee-seed-iso-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let make_profile = |with_remote_url: bool| ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-seed-iso".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: with_remote_url.then(|| "https://streams.lody.ai".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };

    // 1. Remote authenticated context with missing account_id MUST fail closed (REQ-E2EE-10)
    let (repo_client, _srv_iso) = spawn_test_repo_client(None);
    let remote_backend = Arc::new(SwitchableBackend {
        profile: make_profile(true),
        current_user: RwLock::new(None),
    });
    let remote_bridge = Arc::new(TokenBridge(RwLock::new(Some("tok-present".to_string()))));
    let store = Arc::new(MemE2eeStore::default());
    let engine = LoroE2eeRuntimeEngine::new(
        repo_client,
        Arc::clone(&remote_backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&remote_bridge) as Arc<dyn ClientHostBridge>,
        Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
        Arc::new(VirtualClock::new(1_000)),
    );
    engine.set_legacy_ts_data_dir(&dir);

    let unavail_err = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect_err("authenticated remote context missing account_id must fail closed");
    assert!(
        unavail_err
            .message
            .contains("roost_writer_seed_unavailable"),
        "unexpected error: {}",
        unavail_err.message
    );

    // 2. Cross-account isolation: user-alpha and user-beta get distinct files & distinct seeds
    *remote_backend.current_user.write() = Some("user-alpha".to_string());
    let seed_alpha = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("seed alpha")["ownerB64"]
        .as_str()
        .unwrap()
        .to_string();
    *remote_backend.current_user.write() = Some("user-beta".to_string());
    let seed_beta = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("seed beta")["ownerB64"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(seed_alpha, seed_beta);

    let srv = ServerId::official_cloud();
    let path_alpha = dir.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "user-alpha",
    ));
    let path_beta = dir.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "user-beta",
    ));
    let legacy_path = dir.join("roost_writer_seed.bin");
    let stray_tmp = dir.join("roost_writer_seed.stray.tmp");
    std::fs::write(&legacy_path, [0x11u8; 32]).unwrap();
    std::fs::write(&stray_tmp, [0x22u8; 32]).unwrap();
    assert!(path_alpha.exists() && path_beta.exists());

    // Seed custody record in MemE2eeStore so we verify REQ-E2EE-12 custody preservation
    let ws_enc = WorkspaceId("ws-enc-iso".to_string());
    let group_id = [0xccu8; 32];
    let scope = CustodyScope {
        server_id: srv.as_str().to_string(),
        group_id,
    };
    let _saved = store
        .save_atomic(
            &scope,
            None,
            &GroupLocalState {
                rev: 1,
                upgrade_required: false,
                custody_blob: vec![1, 2, 3, 4],
                ledger_checkpoint_cbor: Vec::new(),
                member_id: Some("aa".repeat(16)),
                safety_flags: Default::default(),
            },
        )
        .await
        .expect("save custody");
    engine
        .verify_and_pin_mode(
            &ws_enc,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: hex::encode(group_id),
            },
        )
        .expect("pin encrypted ws");
    drop(
        engine
            .resolve_runtime_for_command(&ws_enc, Some(group_id))
            .await
            .expect("mount encrypted runtime"),
    );

    // 3. Pre-cleared auth token scenario (REQ-E2EE-11):
    // Host clears auth token & current_user_id BEFORE calling `e2ee.lock(logout)`!
    // `last_bound_account_id` holds "user-beta", and `payload["accountId"]` carries "user-alpha".
    *remote_backend.current_user.write() = None;
    *remote_bridge.0.write() = None;

    let pre_hook_ran = Arc::new(AtomicBool::new(false));
    let pre_hook_flag = Arc::clone(&pre_hook_ran);
    engine.attach_pre_logout_hook(Arc::new(move || {
        pre_hook_flag.store(true, Ordering::SeqCst);
    }));

    let v2_locked_observed = Arc::new(AtomicBool::new(false));
    let v2_flag = Arc::clone(&v2_locked_observed);
    let p_alpha_sink = path_alpha.clone();
    let p_beta_sink = path_beta.clone();
    let p_legacy_sink = legacy_path.clone();
    let p_tmp_sink = stray_tmp.clone();
    let pre_flag_sink = Arc::clone(&pre_hook_ran);
    *engine.event_sink_v2.write() = Some(Arc::new(move |ev| {
        if matches!(ev, E2eeStateV2::Locked { .. }) {
            assert!(
                pre_flag_sink.load(Ordering::SeqCst),
                "pre_logout_hook must finish before E2eeStateV2::Locked"
            );
            assert!(
                !p_alpha_sink.exists(),
                "payload accountId seed deleted before Locked"
            );
            assert!(
                !p_beta_sink.exists(),
                "last_bound_account_id seed deleted before Locked"
            );
            assert!(!p_legacy_sink.exists(), "legacy seed deleted before Locked");
            assert!(!p_tmp_sink.exists(), "stray tmp deleted before Locked");
            v2_flag.store(true, Ordering::SeqCst);
        }
    }));

    engine
        .execute_e2ee_command(
            &WorkspaceId(String::new()),
            "lock",
            json!({ "reason": "logout", "accountId": "user-alpha" }),
        )
        .await
        .expect("logout with pre-cleared token succeeds");

    assert!(v2_locked_observed.load(Ordering::SeqCst));
    assert!(!path_alpha.exists());
    assert!(!path_beta.exists());
    assert!(!legacy_path.exists());
    assert!(!stray_tmp.exists());
    // REQ-E2EE-12: E2EE custody in store MUST survive logout intact!
    let preserved = store
        .load(&scope)
        .await
        .expect("load custody")
        .expect("custody must NOT be deleted on logout");
    assert_eq!(preserved.custody_blob, vec![1, 2, 3, 4]);

    // 4. Pure local unauthenticated mode uses independent `"anonymous"` scope (REQ-E2EE-10)
    let (c_io2, s_io2) = tokio::io::duplex(1024);
    drop(s_io2);
    let local_backend = Arc::new(SwitchableBackend {
        profile: make_profile(false),
        current_user: RwLock::new(None),
    });
    let local_bridge = Arc::new(TokenBridge(RwLock::new(None)));
    let local_engine = LoroE2eeRuntimeEngine::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(c_io2)),
            ClientOptions::default(),
        ),
        local_backend,
        local_bridge,
        Arc::new(MemE2eeStore::default()),
        Arc::new(VirtualClock::new(2_000)),
    );
    local_engine.set_legacy_ts_data_dir(&dir);
    let anon_seed = local_engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect("pure local anonymous seed")["ownerB64"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!anon_seed.is_empty());
    let anon_path = dir.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "anonymous",
    ));
    assert!(anon_path.exists());

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn sign_rpc_intent_strips_both_camel_and_snake_e2ee_intent_keys() {
    use crate::KekCustodyPort;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ExecutionIntentSubject,
        ExecutionIntentV2, IntentKind, ServerId, ServerProfile, StreamsTokenPort,
        WellKnownDiscoveryDoc, canonical_intent_digest,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::clock::OsCryptoRng;
    use loro_e2ee::custody;
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
    use loro_e2ee::{
        CustodyContainer, CustodyScope, E2eeStore as _, GroupLocalState, KekCustody as _,
        LedgerCheckpointPayload, MemE2eeStore,
    };
    use serde_json::json;
    use std::collections::BTreeMap;
    use zeroize::Zeroizing;

    struct StaticBackend {
        profile: ServerProfile,
        user: RwLock<Option<String>>,
    }
    #[async_trait]
    impl AuthAndAccessPort for StaticBackend {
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
            Ok(self.user.read().clone().map(UserId))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            self.user.read().clone().map(UserId)
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StaticBackend {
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
    impl LodyControlBackend for StaticBackend {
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
    struct MemKek(parking_lot::Mutex<BTreeMap<(String, String), Vec<u8>>>);
    #[async_trait]
    impl KekCustodyPort for MemKek {
        async fn load_kek(&self, ns: &str, id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .cloned())
        }
        async fn store_kek(&self, ns: &str, id: &str, data: &[u8]) -> PortResult<()> {
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), data.to_vec());
            Ok(())
        }
        async fn delete_kek(&self, ns: &str, id: &str) -> PortResult<()> {
            self.0.lock().remove(&(ns.to_string(), id.to_string()));
            Ok(())
        }
        async fn wrap_kek(&self, ns: &str, id: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
            let mut out = vec![0x5Au8];
            out.extend_from_slice(pt);
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), out.clone());
            Ok(Some(out))
        }
        async fn unwrap_kek(&self, ns: &str, id: &str, ct: &[u8]) -> PortResult<Option<Vec<u8>>> {
            if self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .map(Vec::as_slice)
                != Some(ct)
                || ct.first() != Some(&0x5Au8)
            {
                return Err(PortError::new(PortErrorKind::Forbidden, "kek mismatch"));
            }
            Ok(Some(ct[1..].to_vec()))
        }
    }
    struct KekBridge(Arc<MemKek>);
    #[async_trait]
    impl ClientHostBridge for KekBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.0.as_ref())
        }
    }

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-rpc-intent".to_string(),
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
    let (repo_client, _srv_sign) = spawn_test_repo_client(None);
    let store = Arc::new(MemE2eeStore::default());
    let kek = Arc::new(MemKek::default());
    let static_backend = Arc::new(StaticBackend {
        profile: profile.clone(),
        user: RwLock::new(Some("u-rpc-intent".to_string())),
    });
    let engine = LoroE2eeRuntimeEngine::new(
        repo_client,
        Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
        Arc::new(KekBridge(Arc::clone(&kek))),
        Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
        Arc::new(VirtualClock::new(1_000)),
    );

    let ws = WorkspaceId("ws-rpc-sign".to_string());
    let genesis = [0x21u8; 32];
    let head = [0x34u8; 32];
    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id: genesis,
    };
    engine
        .verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: hex::encode(genesis),
            },
        )
        .expect("pin encrypted ws");
    let _rt = engine
        .resolve_runtime_for_command(&ws, Some(genesis))
        .await
        .expect("mount runtime");
    if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = engine.workspaces.write().get_mut(&ws) {
        slot.unlocked = true;
    }

    let mut rng = OsCryptoRng;
    let secrets = NodeDeviceSecrets {
        transport_seed: [0x11; 32],
        encryption_seed: [0x22; 32],
        signature_seed: [0x33; 32],
    };
    let proto = ProtocolProfile::LODY_V1;
    let dek = Zeroizing::new([0x77u8; 32]);
    let (ident, enc_dev) = custody::seal_device_secrets(
        &dek,
        &genesis,
        NodeDeviceKind::Personal,
        &secrets,
        &proto,
        &mut rng,
    )
    .expect("seal device secrets");
    let enc_cred =
        custody::seal_device_credential(&dek, &genesis, &ident.device_id, &[0x88u8; 32], &mut rng)
            .expect("seal cred");
    let key_id = custody::scoped_kek_key_id(DEFAULT_KEK_ID, &scope);
    let kek_aad = loro_e2ee::custody_kek_aad(&scope, &ident.device_id).expect("aad");
    let wrapped_dek = engine
        .kek_adapter(&ws, "lody-host-kek")
        .wrap_kek(&key_id, &kek_aad, &dek)
        .await
        .expect("wrap dek");
    let container = CustodyContainer {
        version: 1,
        wiped: false,
        key_id,
        wrapped_dek,
        device_id: ident.device_id,
        member_id: [0x99u8; 16],
        user_id: [0x44u8; 32],
        encrypted_device_blob: enc_dev,
        installed_epochs: Vec::new(),
        encrypted_credential_blob: Some(enc_cred),
    };
    let ckpt = LedgerCheckpointPayload {
        genesis,
        head,
        length: 5,
        state_digest: [0x55u8; 32],
        retained_state_v7: Vec::new(),
    };
    let _saved = store
        .save_atomic(
            &scope,
            None,
            &GroupLocalState {
                rev: 1,
                upgrade_required: false,
                custody_blob: container.encode().expect("encode container"),
                ledger_checkpoint_cbor: ckpt.encode().expect("encode ckpt"),
                member_id: Some(hex::encode([0x99u8; 16])),
                safety_flags: Default::default(),
            },
        )
        .await
        .expect("save custody");

    let clean_params = json!({
        "sessionId": "sess-1",
        "title": "Renamed Session"
    });
    let camel_params = json!({
        "sessionId": "sess-1",
        "title": "Renamed Session",
        "e2eeIntent": "stale-camel"
    });
    let snake_params = json!({
        "sessionId": "sess-1",
        "title": "Renamed Session",
        "e2ee_intent": "stale-snake"
    });
    let both_params = json!({
        "sessionId": "sess-1",
        "title": "Renamed Session",
        "e2eeIntent": "stale-camel",
        "e2ee_intent": "stale-snake"
    });

    // Verify write-lane RPC signs over clean params after stripping BOTH `e2eeIntent` and `e2ee_intent`
    let method = "session/fork";
    let expected_digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": clean_params,
    }))
    .expect("digest");
    let p384 = derive_device_p384_key(&secrets.signature_seed, &proto);
    let signing_pk = p384.public_key();

    assert!(engine.last_bound_account_id.read().is_none());
    for (label, params) in [
        ("clean", &clean_params),
        ("camel", &camel_params),
        ("snake", &snake_params),
        ("both", &both_params),
    ] {
        let b64 = engine
            .sign_rpc_intent(&ws, "m-target", "req-99", method, params)
            .await
            .unwrap_or_else(|e| panic!("sign_rpc_intent({label}) failed: {e}"))
            .expect("write-lane method must produce intent");
        let record = ExecutionIntentV2::decode_base64url(&b64).expect("decode v2");
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: "m-target".to_string(),
            scope: "sess-1".to_string(),
            message_id: "req-99".to_string(),
            content_digest: expected_digest,
            ledger_position: 4,
            ledger_head: head,
        };
        subject
            .verify_signature(signing_pk, &record.signature)
            .unwrap_or_else(|e| {
                panic!("ExecutionIntentSubject::verify_signature({label}) failed: {e}")
            });
    }
    // C3-4: sign_execution_intent caches `last_bound_account_id`.
    assert_eq!(
        engine.last_bound_account_id.read().as_deref(),
        Some("u-rpc-intent")
    );

    // C3-4: Cold-start `handle_unlock` (without ever calling ROOST_WRITER_OWNER or signing)
    // binds `last_bound_account_id`, so pre-cleared-token logout without payload accountId
    // still deletes a pre-existing on-disk seed from a prior launch!
    let cold_dir = std::env::temp_dir().join(format!(
        "lody-c34-unlock-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&cold_dir).unwrap();
    let cold_seed = cold_dir.join(intent::scoped_roost_writer_seed_filename(
        ServerId::official_cloud().as_str(),
        "u-rpc-intent",
    ));
    std::fs::write(&cold_seed, [0x66u8; 32]).unwrap();

    let cold_ws = WorkspaceId("ws-c34-cold-unlock".to_string());
    let cold_cloud = Arc::new(loro_e2ee::SimControlCloud::default());
    let cold_store = Arc::new(MemE2eeStore::default());
    let (repo_init, _srv_init) = spawn_test_repo_client(None);
    let init_engine = LoroE2eeRuntimeEngine::new(
        repo_init,
        Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
        Arc::new(KekBridge(Arc::clone(&kek))),
        Arc::clone(&cold_store) as Arc<dyn loro_e2ee::E2eeStore>,
        Arc::new(VirtualClock::new(1_500)),
    )
    .with_blind_backend(Arc::clone(&cold_cloud) as Arc<dyn E2eeBackend>);
    let created = init_engine
        .handle_create_group(
            &cold_ws,
            &json!({
                "userId": "0123456789abcdefghjkmnpqrstvwxyz",
                "membershipId": hex::encode([0x55u8; 16]),
            }),
        )
        .await
        .expect("create real encrypted group");
    let cold_genesis_hex = created["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();

    // Simulate app restart: fresh engine sharing persisted custody store + KEK, `last_bound_account_id == None`.
    let (repo_unlock, _srv_unlock) = spawn_test_repo_client(None);
    let cold_engine = LoroE2eeRuntimeEngine::new(
        repo_unlock,
        Arc::clone(&static_backend) as Arc<dyn LodyControlBackend>,
        Arc::new(KekBridge(kek)),
        cold_store,
        Arc::new(VirtualClock::new(2_000)),
    )
    .with_blind_backend(cold_cloud as Arc<dyn E2eeBackend>);
    cold_engine.set_legacy_ts_data_dir(&cold_dir);
    cold_engine
        .verify_and_pin_mode(
            &cold_ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: cold_genesis_hex,
            },
        )
        .expect("pin cold ws");
    assert!(cold_engine.last_bound_account_id.read().is_none());
    cold_engine
        .execute_e2ee_command(&cold_ws, "unlock", json!({}))
        .await
        .expect("cold-start unlock succeeds");
    assert_eq!(
        cold_engine.last_bound_account_id.read().as_deref(),
        Some("u-rpc-intent"),
        "C3-4: handle_unlock must bind last_bound_account_id on cold start"
    );
    // Clear auth token before logout and omit payload["accountId"].
    *static_backend.user.write() = None;
    cold_engine
        .execute_e2ee_command(&cold_ws, "lock", json!({ "reason": "logout" }))
        .await
        .expect("tokenless logout succeeds after cold unlock");
    assert!(
        !cold_seed.exists(),
        "C3-4: pre-existing seed must be deleted on tokenless logout after cold unlock"
    );
    drop(std::fs::remove_dir_all(&cold_dir));
}

#[tokio::test]
async fn logout_seed_cleanup_failure_injection_preserves_retry_state_does_not_short_circuit_and_surfaces_sibling_keyring_error()
 {
    use crate::e2ee::ClientE2eeEngine;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MutableUserBackend {
        profile: ServerProfile,
        user: RwLock<Option<String>>,
    }
    #[async_trait]
    impl AuthAndAccessPort for MutableUserBackend {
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
            Ok(self.user.read().clone().map(UserId))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            self.user.read().clone().map(UserId)
        }
    }
    #[async_trait]
    impl StreamsTokenPort for MutableUserBackend {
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
    impl LodyControlBackend for MutableUserBackend {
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
    struct NoopBridge;
    #[async_trait]
    impl ClientHostBridge for NoopBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    let dir_primary = std::env::temp_dir().join(format!(
        "lody-c3-primary-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    let dir_legacy = std::env::temp_dir().join(format!(
        "lody-c3-legacy-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir_primary).unwrap();
    std::fs::create_dir_all(&dir_legacy).unwrap();

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-c3-fi".to_string(),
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
    let srv = ServerId::official_cloud();

    // --- Part 1 (C3-1a, C3-1b, C3-2): Real I/O failure on acct-fail must NOT short-circuit
    // remaining files/dirs AND must retain last_bound_account_id + pending_seed_delete_accounts!
    let (repo_ok, _srv_ok) = spawn_test_repo_client(None);
    let backend = Arc::new(MutableUserBackend {
        profile: profile.clone(),
        user: RwLock::new(Some("acct-bound".to_string())),
    });
    let engine = LoroE2eeRuntimeEngine::new(
        repo_ok,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::new(NoopBridge),
        Arc::new(MemE2eeStore::default()),
        Arc::new(VirtualClock::new(1_000)),
    );
    // Set legacy dir directly and test sweeping distinct dirs via `legacy_ts_data_dir` + `pins` dir.
    engine.set_legacy_ts_data_dir(&dir_legacy);
    let bound_seed_legacy = dir_legacy.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "acct-bound",
    ));
    let fail_seed_legacy = dir_legacy.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "acct-fail",
    ));
    let legacy_bin = dir_legacy.join("roost_writer_seed.bin");
    let stray_tmp = dir_legacy.join("roost_writer_seed.stray.tmp");

    // Create real seed for acct-bound, then place a DIRECTORY at acct-fail's path so
    // `std::fs::remove_file` fails with real OS I/O error (EISDIR/EPERM)!
    drop(
        engine
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .expect("create acct-bound seed"),
    );
    assert!(bound_seed_legacy.exists());
    std::fs::create_dir_all(&fail_seed_legacy).unwrap();
    std::fs::write(&legacy_bin, [0x11u8; 32]).unwrap();
    std::fs::write(&stray_tmp, [0x22u8; 32]).unwrap();

    // Clear auth token before logout; supply "acct-fail" only in payload["accountId"].
    *backend.user.write() = None;
    let err = engine
        .execute_e2ee_command(
            &WorkspaceId(String::new()),
            "lock",
            json!({ "reason": "logout", "accountId": "acct-fail" }),
        )
        .await
        .expect_err("directory at seed path must surface I/O error");
    assert!(err.message.contains("roost_writer_seed_io"));
    // Non-short-circuit (C3-2): acct-bound, legacy, and .tmp MUST still have been deleted!
    assert!(
        !bound_seed_legacy.exists(),
        "must not short-circuit acct-bound"
    );
    assert!(!legacy_bin.exists(), "must not short-circuit legacy seed");
    assert!(!stray_tmp.exists(), "must not short-circuit .tmp cleanup");
    // C3-1a + C3-1b: last_bound_account_id AND pending_seed_delete_accounts MUST be retained!
    assert_eq!(
        engine.last_bound_account_id.read().as_deref(),
        Some("acct-bound")
    );
    assert!(
        engine
            .pending_seed_delete_accounts
            .read()
            .contains("acct-fail")
    );

    // Unblock I/O: remove directory and put a real seed file at acct-fail's path.
    // Retry logout with NO token AND NO payload["accountId"] — retry MUST delete acct-fail
    // and clear both tracking structures!
    std::fs::remove_dir(&fail_seed_legacy).unwrap();
    std::fs::write(&fail_seed_legacy, [0x33u8; 32]).unwrap();
    engine
        .execute_e2ee_command(
            &WorkspaceId(String::new()),
            "lock",
            json!({ "reason": "logout" }),
        )
        .await
        .expect("retry logout succeeds once unblocked");
    assert!(
        !fail_seed_legacy.exists(),
        "retained pending_seed_delete_accounts must delete acct-fail on tokenless retry"
    );
    assert!(engine.last_bound_account_id.read().is_none());
    assert!(engine.pending_seed_delete_accounts.read().is_empty());

    // --- Part 2 (C3-3): Sibling encrypted workspace keyring failure MUST surface on logout
    // while still executing pre_logout_hook, seed deletion, and broadcasts!
    let ws_target = WorkspaceId("ws-target-ok".to_string());
    let ws_sibling = WorkspaceId("ws-sibling-fail".to_string());
    let (repo_fail_sib, _srv_fail_sib) = spawn_test_repo_client(Some(ws_sibling.0.clone()));
    let backend_sib = Arc::new(MutableUserBackend {
        profile: profile.clone(),
        user: RwLock::new(Some("acct-sib".to_string())),
    });
    let engine_sib = LoroE2eeRuntimeEngine::new(
        repo_fail_sib,
        Arc::clone(&backend_sib) as Arc<dyn LodyControlBackend>,
        Arc::new(NoopBridge),
        Arc::new(MemE2eeStore::default()),
        Arc::new(VirtualClock::new(2_000)),
    );
    engine_sib.set_legacy_ts_data_dir(&dir_primary);
    for (ws, byte) in [(&ws_target, 0xaa_u8), (&ws_sibling, 0xbb_u8)] {
        engine_sib
            .verify_and_pin_mode(
                ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: hex::encode([byte; 32]),
                },
            )
            .unwrap();
        drop(
            engine_sib
                .resolve_runtime_for_command(ws, Some([byte; 32]))
                .await
                .unwrap(),
        );
    }
    let sib_seed = dir_primary.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "acct-sib",
    ));
    drop(
        engine_sib
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
            .unwrap(),
    );
    assert!(sib_seed.exists());
    let hook_hits = Arc::new(AtomicUsize::new(0));
    let hook_hits_c = Arc::clone(&hook_hits);
    engine_sib.attach_pre_logout_hook(Arc::new(move || {
        hook_hits_c.fetch_add(1, Ordering::SeqCst);
    }));
    let locked_seen: Arc<std::sync::Mutex<Vec<WorkspaceId>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let locked_seen_c = Arc::clone(&locked_seen);
    *engine_sib.event_sink.write() = Some(Arc::new(move |ev| {
        if let E2eeState::Locked { workspace_id } = ev {
            locked_seen_c.lock().unwrap().push(workspace_id);
        }
    }));

    let sib_err = engine_sib
        .execute_e2ee_command(&ws_target, "lock", json!({ "reason": "logout" }))
        .await
        .expect_err("sibling keyring failure MUST NOT be swallowed on logout");
    assert!(
        sib_err.message.contains("injected keyring clear failure"),
        "unexpected err: {}",
        sib_err.message
    );
    assert_eq!(
        hook_hits.load(Ordering::SeqCst),
        1,
        "pre_logout_hook still ran"
    );
    assert!(
        !sib_seed.exists(),
        "seed deletion still ran despite sibling keyring error"
    );
    let seen = locked_seen.lock().unwrap().clone();
    assert!(seen.contains(&ws_target) && seen.contains(&ws_sibling));

    // --- Part 3 (C3-4): Cold-start `refresh_bound_account_id` (via sign_execution_intent /
    // handle_unlock) binds account without calling ROOST_WRITER_OWNER so pre-cleared-token
    // logout without payload["accountId"] still deletes pre-existing on-disk seed!
    let cold_seed = dir_primary.join(intent::scoped_roost_writer_seed_filename(
        srv.as_str(),
        "acct-cold",
    ));
    std::fs::write(&cold_seed, [0x77u8; 32]).unwrap();
    let (repo_cold, _srv_cold) = spawn_test_repo_client(None);
    let backend_cold = Arc::new(MutableUserBackend {
        profile,
        user: RwLock::new(Some("acct-cold".to_string())),
    });
    let engine_cold = LoroE2eeRuntimeEngine::new(
        repo_cold,
        Arc::clone(&backend_cold) as Arc<dyn LodyControlBackend>,
        Arc::new(NoopBridge),
        Arc::new(MemE2eeStore::default()),
        Arc::new(VirtualClock::new(3_000)),
    );
    engine_cold.set_legacy_ts_data_dir(&dir_primary);
    assert!(engine_cold.last_bound_account_id.read().is_none());
    engine_cold.refresh_bound_account_id();
    assert_eq!(
        engine_cold.last_bound_account_id.read().as_deref(),
        Some("acct-cold")
    );
    *backend_cold.user.write() = None;
    engine_cold
        .execute_e2ee_command(
            &WorkspaceId(String::new()),
            "lock",
            json!({ "reason": "logout" }),
        )
        .await
        .expect("cold-start logout deletes pre-existing seed without payload accountId");
    assert!(
        !cold_seed.exists(),
        "cold-start seed must be deleted on tokenless logout"
    );

    drop(std::fs::remove_dir_all(&dir_primary));
    drop(std::fs::remove_dir_all(&dir_legacy));
}

#[tokio::test]
async fn hung_current_user_id_never_blocks_logout_unlock_or_signing_and_sign_member_turn_rejects_unsignable_inputs()
 {
    use crate::KekCustodyPort;
    use crate::e2ee::ClientE2eeEngine;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ExecutionIntentSubject,
        ExecutionIntentV2, IntentKind, ServerId, ServerProfile, StreamsTokenPort,
        WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
    use serde_json::json;
    use sha2::Digest as _;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::sync::Notify;

    struct GatedHangingBackend {
        profile: ServerProfile,
        cached: RwLock<Option<String>>,
        current_user_calls: AtomicUsize,
        entered: Arc<Notify>,
        release: Arc<Notify>,
        release_value: RwLock<Option<String>>,
    }
    #[async_trait]
    impl AuthAndAccessPort for GatedHangingBackend {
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
            self.current_user_calls.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_one();
            self.release.notified().await;
            Ok(self.release_value.read().clone().map(UserId))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            self.cached.read().clone().map(UserId)
        }
    }
    #[async_trait]
    impl StreamsTokenPort for GatedHangingBackend {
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
    impl LodyControlBackend for GatedHangingBackend {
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
    struct MemKek(parking_lot::Mutex<BTreeMap<(String, String), Vec<u8>>>);
    #[async_trait]
    impl KekCustodyPort for MemKek {
        async fn load_kek(&self, ns: &str, id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .cloned())
        }
        async fn store_kek(&self, ns: &str, id: &str, data: &[u8]) -> PortResult<()> {
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), data.to_vec());
            Ok(())
        }
        async fn delete_kek(&self, ns: &str, id: &str) -> PortResult<()> {
            self.0.lock().remove(&(ns.to_string(), id.to_string()));
            Ok(())
        }
        async fn wrap_kek(&self, ns: &str, id: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
            let mut out = vec![0x5Au8];
            out.extend_from_slice(pt);
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), out.clone());
            Ok(Some(out))
        }
        async fn unwrap_kek(&self, ns: &str, id: &str, ct: &[u8]) -> PortResult<Option<Vec<u8>>> {
            if self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .map(Vec::as_slice)
                != Some(ct)
                || ct.first() != Some(&0x5Au8)
            {
                return Err(PortError::new(PortErrorKind::Forbidden, "kek mismatch"));
            }
            Ok(Some(ct[1..].to_vec()))
        }
    }
    struct FixedKekBridge(Arc<MemKek>);
    #[async_trait]
    impl ClientHostBridge for FixedKekBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.0.as_ref())
        }
    }

    let dir = std::env::temp_dir().join(format!(
        "lody-p1-3-hang-{}",
        hex::encode(crate::util::random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-hang".to_string(),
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

    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let backend = Arc::new(GatedHangingBackend {
        profile: profile.clone(),
        cached: RwLock::new(Some("acct-hang".to_string())),
        current_user_calls: AtomicUsize::new(0),
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        release_value: RwLock::new(Some("acct-hang".to_string())),
    });
    let cloud = Arc::new(loro_e2ee::SimControlCloud::default());
    let store = Arc::new(MemE2eeStore::default());
    let kek = Arc::new(MemKek::default());
    let ws = WorkspaceId("ws-p1-3-hang".to_string());

    // Create a real encrypted workspace group in shared store.
    let (repo_init, _srv_init) = spawn_test_repo_client(None);
    let init_engine = LoroE2eeRuntimeEngine::new(
        repo_init,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::new(FixedKekBridge(Arc::clone(&kek))),
        Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
        Arc::new(VirtualClock::new(1_000)),
    )
    .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>);
    let created = init_engine
        .handle_create_group(
            &ws,
            &json!({
                "userId": "0123456789abcdefghjkmnpqrstvwxyz",
                "membershipId": hex::encode([0x66u8; 16]),
            }),
        )
        .await
        .expect("create encrypted group");
    let genesis_hex = created["genesisHash"].as_str().unwrap().to_string();

    // Pre-create an on-disk seed for acct-hang.
    let seed_path = dir.join(intent::scoped_roost_writer_seed_filename(
        ServerId::official_cloud().as_str(),
        "acct-hang",
    ));
    std::fs::write(&seed_path, [0x99u8; 32]).unwrap();
    assert!(seed_path.exists());

    // Fresh engine simulating cold start while network current_user_id() would hang forever.
    let (repo_live, _srv_live) = spawn_test_repo_client(None);
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo_live,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::new(FixedKekBridge(kek)),
            store,
            Arc::new(VirtualClock::new(2_000)),
        )
        .with_blind_backend(cloud as Arc<dyn E2eeBackend>),
    );
    engine.set_legacy_ts_data_dir(&dir);
    engine
        .verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hex.clone(),
            },
        )
        .expect("pin ws");

    // (b) handle_unlock and SIGN_MEMBER_TURN MUST complete immediately without ever calling
    // current_user_id() (which would hang forever waiting on `release`!).
    engine
        .execute_e2ee_command(&ws, "unlock", json!({}))
        .await
        .expect("unlock must not block on hung current_user_id");
    assert_eq!(
        backend.current_user_calls.load(Ordering::SeqCst),
        0,
        "handle_unlock must never invoke current_user_id()"
    );
    assert_eq!(
        engine.last_bound_account_id.read().as_deref(),
        Some("acct-hang")
    );

    // Reset last_bound_account_id to verify sign_execution_intent also uses cached_user_id only.
    *engine.last_bound_account_id.write() = None;
    let valid_input = json!({
        "cliType": "builtin",
        "agentType": "claude",
        "prompt": "hello offline",
        "inputBlocks": [{ "type": "text", "text": "hello offline" }]
    });
    let signed = engine
        .execute_s5_rpc(
            SIGN_MEMBER_TURN,
            json!({
                "workspaceId": ws.0,
                "targetMachineId": "m-1",
                "sessionId": "s-1",
                "messageId": "turn-1",
                "inputConfig": valid_input,
                // P1-4: untrusted derivedFrom / scheduleRun MUST NOT be forwarded into MemberMessage
                "derivedFrom": { "sessionId": "evil", "turnId": "t0" },
                "scheduleRun": { "scheduleId": "sch-evil", "runId": "r0" }
            }),
        )
        .await
        .expect("SIGN_MEMBER_TURN must complete without calling current_user_id");
    assert_eq!(
        backend.current_user_calls.load(Ordering::SeqCst),
        0,
        "sign_execution_intent must never invoke current_user_id()"
    );
    assert_eq!(
        engine.last_bound_account_id.read().as_deref(),
        Some("acct-hang")
    );

    // Verify signed intent digest equals turn_execution_content(&valid_input, None, None)
    // (proving derivedFrom & scheduleRun were NOT signed into MemberMessage).
    let intent_b64 = signed["e2eeIntent"].as_str().expect("e2eeIntent");
    let decoded = ExecutionIntentV2::decode_base64url(intent_b64).expect("decode v2");
    let expected_content =
        lody_core::turn_execution_content(&valid_input, None, None).expect("content");
    let expected_digest: [u8; 32] = sha2::Sha256::digest(expected_content.as_bytes()).into();
    let custody = engine.unseal_workspace_custody(&ws).await.expect("custody");
    let (head, length) = custody.checkpoint.expect("checkpoint");
    let genesis = lody_core::GenesisHash::parse_lowercase_hex(&genesis_hex)
        .unwrap()
        .into_bytes();
    let p384 = derive_device_p384_key(&custody.signature_seed(), &ProtocolProfile::LODY_V1);
    let subj = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: "m-1".to_string(),
        scope: "s-1".to_string(),
        message_id: "turn-1".to_string(),
        content_digest: expected_digest,
        ledger_position: length.saturating_sub(1),
        ledger_head: head,
    };
    subj.verify_signature(p384.public_key(), &decoded.signature)
        .expect("MemberMessage must ignore untrusted derivedFrom/scheduleRun");

    // P1-4 Counterexample B: SIGN_MEMBER_TURN MUST reject non-signable inputs (e.g. empty
    // text + image with width: 0, or >8 images) instead of signing raw unnormalized inputConfig.
    for bad_input in [
        json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "",
            "inputBlocks": [{
                "type": "image",
                "imageId": "img-bad",
                "mimeType": "image/png",
                "sizeBytes": 128,
                "width": 0,
                "height": 0
            }]
        }),
        json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "",
            "inputBlocks": (0..9).map(|i| json!({
                "type": "image",
                "imageId": format!("img-{i}"),
                "mimeType": "image/png",
                "sizeBytes": 128
            })).collect::<Vec<_>>()
        }),
    ] {
        let err = engine
            .execute_s5_rpc(
                SIGN_MEMBER_TURN,
                json!({
                    "workspaceId": ws.0,
                    "targetMachineId": "m-1",
                    "sessionId": "s-1",
                    "messageId": "turn-bad",
                    "inputConfig": bad_input,
                }),
            )
            .await
            .expect_err("non-signable member input must be rejected before signing");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }

    // (a) Spawn concurrent ROOST_WRITER_OWNER that hangs inside current_user_id().await.
    // Logout MUST complete immediately (Step 1 lock/purge -> Step 2 seed_lock -> Step 3
    // delete seed -> Step 4 emit Locked) WITHOUT waiting on `release`, AND when the hung
    // ROOST_WRITER_OWNER later resumes it MUST see `logout_gen` bumped and NOT recreate seed!
    let hook_ran = Arc::new(AtomicBool::new(false));
    let hook_flag = Arc::clone(&hook_ran);
    engine.attach_pre_logout_hook(Arc::new(move || {
        hook_flag.store(true, Ordering::SeqCst);
    }));
    let locked_emitted = Arc::new(AtomicBool::new(false));
    let locked_flag = Arc::clone(&locked_emitted);
    *engine.event_sink.write() = Some(Arc::new(move |ev| {
        if matches!(ev, E2eeState::Locked { .. }) {
            locked_flag.store(true, Ordering::SeqCst);
        }
    }));

    let engine_for_seed = Arc::clone(&engine);
    let seed_task = tokio::spawn(async move {
        engine_for_seed
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
    });
    // Deterministically wait until ROOST_WRITER_OWNER is suspended inside current_user_id().
    entered.notified().await;
    assert_eq!(backend.current_user_calls.load(Ordering::SeqCst), 1);

    // Logout runs while ROOST_WRITER_OWNER is STILL hung in current_user_id().
    engine
        .execute_e2ee_command(&ws, "lock", json!({ "reason": "logout" }))
        .await
        .expect("logout must complete immediately while ROOST_WRITER_OWNER is hung on network");
    assert!(
        hook_ran.load(Ordering::SeqCst),
        "Step 1 pre_logout_hook ran"
    );
    assert!(!seed_path.exists(), "Step 3 deleted on-disk seed");
    assert!(
        locked_emitted.load(Ordering::SeqCst),
        "Step 4 emitted Locked"
    );
    assert_eq!(
        backend.current_user_calls.load(Ordering::SeqCst),
        1,
        "logout must never invoke current_user_id()"
    );
    assert!(engine.last_bound_account_id.read().is_none());

    // Now resume the hung ROOST_WRITER_OWNER; it must detect logout_gen change and refuse
    // to recreate the deleted seed or re-populate last_bound_account_id.
    release.notify_one();
    let seed_err = seed_task
        .await
        .expect("join seed task")
        .expect_err("resumed ROOST_WRITER_OWNER after logout must fail closed");
    assert_eq!(seed_err.kind, PortErrorKind::Forbidden);
    assert_eq!(seed_err.message, "e2ee_workspace_locked");
    assert!(
        !seed_path.exists(),
        "stale ROOST_WRITER_OWNER resuming after logout must NEVER recreate deleted seed"
    );
    assert!(
        engine.last_bound_account_id.read().is_none(),
        "stale ROOST_WRITER_OWNER resuming after logout must NEVER re-populate last_bound_account_id"
    );

    // (c) Mid-Step-1 TOCTOU test: hold `cached_recovery_vault` so `handle_lock(logout)`
    // pauses inside Step 1 AFTER `LogoutFenceGuard::enter` has bumped `logout_gen` and
    // BEFORE `pre_logout_hook` / `seed_lock`. A concurrent `ROOST_WRITER_OWNER` entering
    // mid-Step-1 MUST fail closed immediately AND cannot recreate the seed after logout
    // finishes! Also verifies post-logout fresh login succeeds (not wedged) and cancelling
    // a logout future cleanly drops `logout_in_progress` back to 0.
    std::fs::write(&seed_path, [0x88u8; 32]).unwrap();
    *engine.last_bound_account_id.write() = Some("acct-hang".to_string());
    let gen_before_mid = engine.logout_gen.load(Ordering::SeqCst);

    // Spawn an in-flight ROOST_WRITER_OWNER BEFORE logout starts, pausing it inside
    // `current_user_id().await` with `captured_gen == gen_before_mid`.
    let engine_inflight = Arc::clone(&engine);
    let inflight_seed_task = tokio::spawn(async move {
        engine_inflight
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
    });
    entered.notified().await;
    let calls_before_mid = backend.current_user_calls.load(Ordering::SeqCst);

    let vault_hold = engine.cached_recovery_vault.lock().await;
    let engine_for_logout = Arc::clone(&engine);
    let ws_for_logout = ws.clone();
    let logout_task = tokio::spawn(async move {
        engine_for_logout
            .execute_e2ee_command(&ws_for_logout, "lock", json!({ "reason": "logout" }))
            .await
    });
    // Deterministically wait until `handle_lock(logout)` has entered `LogoutFenceGuard`
    // and paused on `cached_recovery_vault.lock().await` inside Step 1.
    while engine.logout_in_progress.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        engine.logout_gen.load(Ordering::SeqCst),
        gen_before_mid + 1,
        "LogoutFenceGuard::enter must bump logout_gen on Step 1 entry"
    );

    // (c1) Resume the pre-logout in-flight ROOST_WRITER_OWNER while logout is paused mid-Step-1
    // (BEFORE logout even acquires `seed_lock`): under `_guard` it MUST observe
    // `logout_in_progress > 0 || logout_gen != captured_gen` and fail closed!
    release.notify_one();
    let inflight_err = inflight_seed_task
        .await
        .expect("join inflight seed task")
        .expect_err("in-flight ROOST_WRITER_OWNER waking mid-Step-1 must fail closed");
    assert_eq!(inflight_err.kind, PortErrorKind::Forbidden);
    assert_eq!(inflight_err.message, "e2ee_workspace_locked");

    // (c2) Concurrent ROOST_WRITER_OWNER entering mid-Step-1 MUST fail closed immediately
    // without invoking current_user_id() or recreating the seed after logout completes.
    let mid_err = engine
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await
        .expect_err("mid-Step-1 ROOST_WRITER_OWNER must fail closed");
    assert_eq!(mid_err.kind, PortErrorKind::Forbidden);
    assert_eq!(mid_err.message, "e2ee_workspace_locked");
    assert_eq!(
        backend.current_user_calls.load(Ordering::SeqCst),
        calls_before_mid,
        "mid-Step-1 ROOST_WRITER_OWNER must fail before invoking current_user_id()"
    );

    // Release Step 1 pause; logout finishes Steps 1-4, deletes seed, bumps logout_gen a
    // second time under `_seed_guard`, and decrements `logout_in_progress` back to 0.
    drop(vault_hold);
    logout_task
        .await
        .expect("join mid-Step-1 logout task")
        .expect("mid-Step-1 logout succeeds");
    assert_eq!(engine.logout_in_progress.load(Ordering::SeqCst), 0);
    assert_eq!(engine.logout_gen.load(Ordering::SeqCst), gen_before_mid + 2);
    assert!(!seed_path.exists());
    assert!(engine.last_bound_account_id.read().is_none());

    // Verify cancelled logout future drops `LogoutFenceGuard` cleanly (never wedges).
    {
        let vault_hold_cancel = engine.cached_recovery_vault.lock().await;
        let engine_cancel = Arc::clone(&engine);
        let ws_cancel = ws.clone();
        let cancel_task = tokio::spawn(async move {
            engine_cancel
                .execute_e2ee_command(&ws_cancel, "lock", json!({ "reason": "logout" }))
                .await
        });
        while engine.logout_in_progress.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        cancel_task.abort();
        drop(cancel_task.await);
        drop(vault_hold_cancel);
    }
    assert_eq!(
        engine.logout_in_progress.load(Ordering::SeqCst),
        0,
        "aborted logout future must release logout_in_progress via RAII Drop guard"
    );

    // Post-logout fresh account login succeeds (proves fence is not wedged).
    *backend.cached.write() = Some("acct-after".to_string());
    *backend.release_value.write() = Some("acct-after".to_string());
    let engine_after = Arc::clone(&engine);
    let after_task = tokio::spawn(async move {
        engine_after
            .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
            .await
    });
    entered.notified().await;
    release.notify_one();
    let after_res = after_task
        .await
        .expect("join post-logout seed task")
        .expect("post-logout ROOST_WRITER_OWNER for new account must succeed");
    assert!(after_res["ownerB64"].is_string());
    assert_eq!(
        engine.last_bound_account_id.read().as_deref(),
        Some("acct-after")
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn clear_runtime_secrets_scrubs_sync_state_and_bounds_contended_async_locks() {
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };

    struct StubBackend(ServerProfile);
    #[async_trait]
    impl AuthAndAccessPort for StubBackend {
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
            Ok(None)
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StubBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for StubBackend {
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
    struct StubBridge;
    #[async_trait]
    impl ClientHostBridge for StubBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-clear".to_string(),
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
    let ws = WorkspaceId("ws-clear-bounded".to_string());
    let genesis_hex = "ab".repeat(32);

    // Mount onto an engine whose RepoClient transport never replies (simulating a
    // `Reconnecting` or wedged RepoClient where `KeyringClear` would block forever).
    let (client_io, _silent_server_io) = tokio::io::duplex(16 * 1024);
    let wedged_repo = RepoClient::new(
        Box::new(loro_repo_client::FramedStreamTransport::new(client_io)),
        loro_repo_client::ClientOptions::default(),
    );
    let at_rest = AtRestKeyRing::new();
    at_rest.install(&ws.0, zeroize::Zeroizing::new([0x5Au8; 32]));
    let engine = LoroE2eeRuntimeEngine::new(
        wedged_repo,
        Arc::new(StubBackend(profile)) as Arc<dyn LodyControlBackend>,
        Arc::new(StubBridge),
        Arc::new(loro_e2ee::MemE2eeStore::default()) as Arc<dyn loro_e2ee::E2eeStore>,
        Arc::new(VirtualClock::new(2_000)),
    )
    .with_at_rest_key_ring(Arc::clone(&at_rest));
    engine
        .verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hex,
            },
        )
        .expect("pin encrypted ws");
    let _ = lifecycle::resolve_runtime_for_command(&engine, &ws, None)
        .await
        .expect("mount encrypted workspace slot");
    engine.mark_workspace_unlocked(&ws, true);
    engine.set_slot_content_remote_ready(&ws, true);

    // Hold `cached_recovery_vault` across `clear_runtime_secrets()` too so BOTH async tasks
    // (vault clear + wedged `rt.lock()`) block past the 500ms teardown budget.
    let _vault_hold = engine.cached_recovery_vault.lock().await;
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        engine.clear_runtime_secrets(),
    )
    .await
    .expect("clear_runtime_secrets must respect bounded teardown budget");

    assert!(
        at_rest.key_for(&ws.0).is_none(),
        "at_rest_keys must be scrubbed synchronously even when async locks time out"
    );
    assert!(
        !engine.is_workspace_unlocked(&ws),
        "mounted workspace must be marked locked synchronously up front"
    );
    drop(_vault_hold);
}

#[tokio::test]
async fn pairing_session_store_isolated_between_engines_and_cleared_on_logout() {
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
        VirtualClock,
    };
    use loro_e2ee::CustodyScope;

    struct StubBackend(ServerProfile);
    #[async_trait]
    impl AuthAndAccessPort for StubBackend {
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
            Ok(None)
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StubBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for StubBackend {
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
    struct StubBridge;
    #[async_trait]
    impl ClientHostBridge for StubBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    let make_engine = || {
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-pair-iso".to_string(),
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
        let (client_io, _server_io) = tokio::io::duplex(4 * 1024);
        let repo = RepoClient::new(
            Box::new(loro_repo_client::FramedStreamTransport::new(client_io)),
            loro_repo_client::ClientOptions::default(),
        );
        LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(StubBackend(profile)) as Arc<dyn LodyControlBackend>,
            Arc::new(StubBridge),
            Arc::new(loro_e2ee::MemE2eeStore::default()) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::new(VirtualClock::new(10_000)),
        )
    };

    let engine_a = make_engine();
    let engine_b = make_engine();
    let ws = WorkspaceId("ws-pair-isolation".to_string());

    let started = engine_a
        .handle_s5_rpc(
            "e2eePairStart",
            serde_json::json!({
                "mode": "approver",
                "workspaceId": ws.0,
            }),
        )
        .await
        .expect("start approver pairing on engine_a");
    let session_a = started["pairingSessionId"]
        .as_str()
        .expect("pairingSessionId")
        .to_string();

    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id: [0x22u8; 32],
    };
    engine_a
        .pairing_sessions
        .insert_approver_shows_requester_for_test(
            "req-secret-a".to_string(),
            ws.clone(),
            scope.clone(),
        );

    assert!(!engine_a.pairing_sessions.is_empty());
    assert!(
        engine_b.pairing_sessions.is_empty(),
        "two LoroE2eeRuntimeEngine instances must never share pairing state"
    );
    let poll_on_b = engine_b
        .handle_s5_rpc(
            "e2eePairPoll",
            serde_json::json!({ "pairingSessionId": session_a }),
        )
        .await
        .expect_err("engine_b must not observe engine_a's pairing session");
    assert_eq!(poll_on_b.kind, PortErrorKind::InvalidInput);

    engine_a.clear_runtime_secrets().await;
    assert!(
        engine_a.pairing_sessions.is_empty(),
        "clear_runtime_secrets must clear all in-flight pairing state"
    );
    assert!(
        !engine_a
            .pairing_sessions
            .has_approver_shows_requester("req-secret-a")
    );
    let poll_after_clear = engine_a
        .handle_s5_rpc(
            "e2eePairPoll",
            serde_json::json!({ "pairingSessionId": session_a }),
        )
        .await
        .expect_err("cleared engine_a must not retain pairing session");
    assert_eq!(poll_after_clear.kind, PortErrorKind::InvalidInput);

    engine_b
        .pairing_sessions
        .insert_approver_shows_requester_for_test("req-secret-b".to_string(), ws.clone(), scope);
    assert!(!engine_b.pairing_sessions.is_empty());
    engine_b
        .execute_e2ee_command(&ws, "lock", serde_json::json!({ "reason": "logout" }))
        .await
        .expect("logout lock succeeds");
    assert!(
        engine_b.pairing_sessions.is_empty(),
        "logout path must clear PairingSessionStore"
    );
}

#[tokio::test]
async fn local_only_offline_backend_rejects_remote_calls_and_captures_bootstrap_only() {
    use super::custody::LocalOnlyOfflineBackend;
    use loro_e2ee::{BackendError, E2eeBackend as _};

    let gid = [0x99u8; 32];
    let offline = LocalOnlyOfflineBackend::offline();
    assert!(matches!(
        offline.fetch_ledger_events(&gid, 0, 4).await,
        Err(BackendError::Unsupported("local_only_offline"))
    ));
    assert!(matches!(
        offline.append_ledger_event(&gid, 0, vec![1, 2]).await,
        Err(BackendError::Unsupported("local_only_offline"))
    ));
    assert!(matches!(
        offline.fetch_latest_snapshot(&gid).await,
        Err(BackendError::Unsupported("local_only_offline"))
    ));

    let capture = LocalOnlyOfflineBackend::local_create_capture();
    let rec0 = vec![10u8, 20, 30];
    let rec1 = vec![40u8, 50];
    assert!(matches!(
        capture.append_ledger_event(&gid, 1, rec0.clone()).await,
        Err(BackendError::Conflict)
    ));
    let r0 = capture
        .append_ledger_event(&gid, 0, rec0.clone())
        .await
        .expect("append seq 0");
    assert_eq!(r0.seq, 1);
    let r1 = capture
        .append_ledger_event(&gid, 1, rec1.clone())
        .await
        .expect("append seq 1");
    assert_eq!(r1.seq, 2);
    let page = capture
        .fetch_ledger_events(&gid, 0, 4)
        .await
        .expect("fetch captured bootstrap events");
    assert_eq!(page.events.len(), 2);
    assert_eq!(page.events[0].signed_event_cbor, rec0);
    assert_eq!(page.events[1].signed_event_cbor, rec1);
    assert!(matches!(
        capture.fetch_latest_snapshot(&gid).await,
        Err(BackendError::Unsupported("local_only_offline"))
    ));
}

mod rotate_epoch_staging_tests {
    use super::*;
    use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
    use crate::util::decode_hex_32;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken,
        UserId as PortUserId, VirtualClock,
    };
    use loro_e2ee::clock::OsCryptoRng;
    use loro_e2ee::custody::seal_device_secrets;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::NodeDeviceKind;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::staging::{
        EpochPublicationOperation, parse_epoch_publication_record,
    };
    use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
        MemberEvidenceFields, sign_member_evidence_with_rnd,
    };
    use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::records::{
        Operation, sign_ordinary_record_with_rng,
    };
    use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, LedgerTip};
    use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId, ProtocolProfile};
    use loro_e2ee::{
        AppendLedgerEventMetadata, AppendLedgerReceipt, BackendError, CoreLedgerVerifier,
        CustodyContainer, CustodyScope, E2eeBackend, E2eeStore, EnvelopePage, EpochStagedGroupDto,
        GroupLocalState, KekCustody as _, LedgerPage, LedgerVerifier, MemE2eeStore,
        RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto,
        SignedSnapshotRecord, SimControlCloud, StageToken, StagedEpochBundle, scoped_kek_key_id,
    };
    use parking_lot::Mutex;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use zeroize::Zeroizing;

    struct TestControlBackend(ServerProfile);

    #[async_trait]
    impl AuthAndAccessPort for TestControlBackend {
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
            Ok(Some(PortUserId("user-owner".to_string())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for TestControlBackend {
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

    impl LodyControlBackend for TestControlBackend {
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
    struct TestKek(Mutex<BTreeMap<(String, String), Vec<u8>>>);

    #[async_trait]
    impl KekCustodyPort for TestKek {
        async fn load_kek(&self, ns: &str, id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .cloned())
        }
        async fn store_kek(&self, ns: &str, id: &str, ct: &[u8]) -> PortResult<()> {
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), ct.to_vec());
            Ok(())
        }
        async fn delete_kek(&self, ns: &str, id: &str) -> PortResult<()> {
            self.0.lock().remove(&(ns.to_string(), id.to_string()));
            Ok(())
        }
        async fn wrap_kek(&self, ns: &str, id: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
            let mut out = vec![0x5Au8];
            out.extend_from_slice(pt);
            self.0
                .lock()
                .insert((ns.to_string(), id.to_string()), out.clone());
            Ok(Some(out))
        }
        async fn unwrap_kek(&self, ns: &str, id: &str, ct: &[u8]) -> PortResult<Option<Vec<u8>>> {
            if self
                .0
                .lock()
                .get(&(ns.to_string(), id.to_string()))
                .map(Vec::as_slice)
                != Some(ct)
                || ct.first() != Some(&0x5Au8)
            {
                return Err(PortError::new(PortErrorKind::Forbidden, "kek mismatch"));
            }
            Ok(Some(ct[1..].to_vec()))
        }
    }

    struct TestBridge(Arc<TestKek>);

    #[async_trait]
    impl ClientHostBridge for TestBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.0.as_ref())
        }
    }

    /// Mirrors the `e2eeEpochStaging:stageGroup` contract rejecting tag-7 `publishEpoch`
    /// unless `rotationRequired === true`, plus injectable staging faults.
    struct StrictStagingBackend {
        inner: Arc<SimControlCloud>,
        enforce_tag7_rotation_required: bool,
        stage_calls: AtomicUsize,
        fail_stage_network_once: AtomicBool,
        force_stage_unauthorized_once: AtomicBool,
        fail_fetch_ledger_unauthorized_once: AtomicBool,
    }

    impl StrictStagingBackend {
        fn new(inner: Arc<SimControlCloud>) -> Self {
            Self {
                inner,
                enforce_tag7_rotation_required: true,
                stage_calls: AtomicUsize::new(0),
                fail_stage_network_once: AtomicBool::new(false),
                force_stage_unauthorized_once: AtomicBool::new(false),
                fail_fetch_ledger_unauthorized_once: AtomicBool::new(false),
            }
        }
    }

    #[async_trait]
    impl E2eeBackend for StrictStagingBackend {
        async fn fetch_ledger_events(
            &self,
            group: &GroupId,
            after_seq: u64,
            limit: u32,
        ) -> Result<LedgerPage, BackendError> {
            if self
                .fail_fetch_ledger_unauthorized_once
                .swap(false, Ordering::SeqCst)
            {
                return Err(BackendError::Unauthorized(
                    "e2eeWorkspaces:history HTTP 401 Unauthorized".to_string(),
                ));
            }
            self.inner
                .fetch_ledger_events(group, after_seq, limit)
                .await
        }
        async fn append_ledger_event(
            &self,
            group: &GroupId,
            expected_head_seq: u64,
            signed_event_cbor: Vec<u8>,
        ) -> Result<AppendLedgerReceipt, BackendError> {
            self.inner
                .append_ledger_event(group, expected_head_seq, signed_event_cbor)
                .await
        }
        async fn append_ledger_event_with_metadata(
            &self,
            group: &GroupId,
            expected_head_seq: u64,
            signed_event_cbor: Vec<u8>,
            metadata: AppendLedgerEventMetadata,
        ) -> Result<AppendLedgerReceipt, BackendError> {
            self.inner
                .append_ledger_event_with_metadata(
                    group,
                    expected_head_seq,
                    signed_event_cbor,
                    metadata,
                )
                .await
        }
        async fn fetch_latest_snapshot(
            &self,
            group: &GroupId,
        ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
            self.inner.fetch_latest_snapshot(group).await
        }
        async fn publish_snapshot(
            &self,
            group: &GroupId,
            snapshot: SignedSnapshotRecord,
        ) -> Result<(), BackendError> {
            self.inner.publish_snapshot(group, snapshot).await
        }
        async fn fetch_envelopes(
            &self,
            group: &GroupId,
            recipient: &DeviceId,
            cursor: Option<&str>,
        ) -> Result<EnvelopePage, BackendError> {
            self.inner.fetch_envelopes(group, recipient, cursor).await
        }
        async fn fetch_recovery_envelopes(
            &self,
            group: &GroupId,
            recovery_device_id: &DeviceId,
            access_credential: &[u8; 32],
            cursor: Option<&str>,
        ) -> Result<EnvelopePage, BackendError> {
            self.inner
                .fetch_recovery_envelopes(group, recovery_device_id, access_credential, cursor)
                .await
        }
        async fn ack_envelopes(
            &self,
            group: &GroupId,
            recipient: &DeviceId,
            ids: &[String],
        ) -> Result<(), BackendError> {
            self.inner.ack_envelopes(group, recipient, ids).await
        }
        async fn deliver_envelope(
            &self,
            group: &GroupId,
            recipient: &DeviceId,
            epoch: u32,
            envelope_cbor: Vec<u8>,
        ) -> Result<(), BackendError> {
            self.inner
                .deliver_envelope(group, recipient, epoch, envelope_cbor)
                .await
        }
        async fn stage_epoch(
            &self,
            group: &GroupId,
            staged: StagedEpochBundle,
        ) -> Result<StageToken, BackendError> {
            self.inner.stage_epoch(group, staged).await
        }
        async fn stage_epoch_group(
            &self,
            group: &GroupId,
            staged: EpochStagedGroupDto,
        ) -> Result<StageToken, BackendError> {
            self.stage_calls.fetch_add(1, Ordering::SeqCst);
            if self
                .force_stage_unauthorized_once
                .swap(false, Ordering::SeqCst)
            {
                return Err(BackendError::Unauthorized(
                    "e2ee_staging_unauthorized".to_string(),
                ));
            }
            if self.fail_stage_network_once.swap(false, Ordering::SeqCst) {
                return Err(BackendError::Network(
                    "simulated transient staging failure".to_string(),
                ));
            }
            if self.enforce_tag7_rotation_required {
                let page = self.inner.fetch_ledger_events(group, 0, 1024).await?;
                let raw_events: Vec<&[u8]> = page
                    .events
                    .iter()
                    .map(|e| e.signed_event_cbor.as_slice())
                    .collect();
                let last = raw_events
                    .last()
                    .ok_or_else(|| BackendError::Protocol("empty ledger".to_string()))?;
                let tip = LedgerTip {
                    head: hash_record_bytes(last, &ProtocolProfile::LODY_V1)
                        .map_err(|e| BackendError::Protocol(e.to_string()))?,
                    length: raw_events.len() as u64,
                };
                let view = CoreLedgerVerifier::default()
                    .verify_ledger(*group, &raw_events, tip, &ProtocolProfile::LODY_V1)
                    .map_err(|e| BackendError::Protocol(e.to_string()))?;
                let rec = hex::decode(&staged.record_hex)
                    .map_err(|e| BackendError::Protocol(e.to_string()))?;
                let parsed = parse_epoch_publication_record(&rec)
                    .map_err(|e| BackendError::Protocol(e.to_string()))?;
                if matches!(
                    parsed.operation,
                    EpochPublicationOperation::PublishEpoch { .. }
                ) && !view.inspect_state().rotation_required
                {
                    return Err(BackendError::Unauthorized(
                        "e2ee_staging_unauthorized".to_string(),
                    ));
                }
            }
            self.inner.stage_epoch_group(group, staged).await
        }
        async fn commit_staged_epoch(
            &self,
            group: &GroupId,
            stage_token: &StageToken,
            signed_commit_event_cbor: Vec<u8>,
        ) -> Result<AppendLedgerReceipt, BackendError> {
            self.inner
                .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
                .await
        }
        async fn abort_staged_epoch(
            &self,
            group: &GroupId,
            stage_token: &StageToken,
        ) -> Result<(), BackendError> {
            self.inner.abort_staged_epoch(group, stage_token).await
        }
        async fn vault_put_entry(
            &self,
            vault_id: &str,
            entry: RecoveryVaultCiphertextDto,
        ) -> Result<(), BackendError> {
            self.inner.vault_put_entry(vault_id, entry).await
        }
        async fn vault_read_entry(
            &self,
            vault_id: &str,
            entry_id: &str,
        ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
            self.inner.vault_read_entry(vault_id, entry_id).await
        }
        async fn vault_read_index(
            &self,
            vault_id: &str,
        ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
            self.inner.vault_read_index(vault_id).await
        }
        async fn vault_cas_index(
            &self,
            vault_id: &str,
            expected: Option<RecoveryVaultIndexVersionDto>,
            next: RecoveryVaultCiphertextDto,
            referenced_entry_ids: Vec<String>,
        ) -> Result<RecoveryVaultCasOutcome, BackendError> {
            self.inner
                .vault_cas_index(vault_id, expected, next, referenced_entry_ids)
                .await
        }
        async fn vault_delete_entry(
            &self,
            vault_id: &str,
            entry_id: &str,
            expected_index: RecoveryVaultIndexVersionDto,
        ) -> Result<(), BackendError> {
            self.inner
                .vault_delete_entry(vault_id, entry_id, expected_index)
                .await
        }
    }

    fn test_profile() -> ServerProfile {
        ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-rotate-staging".to_string(),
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

    fn make_engine(
        backend: Arc<StrictStagingBackend>,
        store: Arc<MemE2eeStore>,
    ) -> (LoroE2eeRuntimeEngine, tokio::task::JoinHandle<()>) {
        let (wire, srv) = spawn_test_repo_client(None);
        let kek = Arc::new(TestKek::default());
        let engine = LoroE2eeRuntimeEngine::new(
            wire,
            Arc::new(TestControlBackend(test_profile())),
            Arc::new(TestBridge(kek)),
            store,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(backend);
        (engine, srv)
    }

    async fn admit_synthetic_member(
        owner: &LoroE2eeRuntimeEngine,
        ws: &WorkspaceId,
        gid: GroupId,
        member_id: [u8; 16],
        user_id: [u8; 32],
        req_id: [u8; 16],
        seed_byte: u8,
    ) -> NodeDeviceSecrets {
        let secrets = NodeDeviceSecrets {
            transport_seed: [seed_byte; 32],
            encryption_seed: [seed_byte.wrapping_add(1); 32],
            signature_seed: [seed_byte.wrapping_add(2); 32],
        };
        let proto = ProtocolProfile::LODY_V1;
        let ident = secrets.derive_identity(&proto).expect("derive identity");
        let kb = KeyBundle::from_parts(
            &ident.control_public_key,
            &ident.signing_public_key,
            &ident.encryption_public_key,
            &ident.transport_public_key,
        )
        .expect("key bundle");
        let (evidence, _) = sign_member_evidence_with_rnd(
            &secrets.signature_seed,
            &MemberEvidenceFields {
                genesis: gid,
                request_id: req_id,
                user_id,
                key_bundle: kb.clone(),
                expires_at: None,
            },
            &[seed_byte.wrapping_add(3); 32],
            &proto,
        )
        .expect("sign evidence");
        let kb_cbor = custody::encode_key_bundle_cbor(&kb).expect("encode key bundle");
        drop(
            owner
                .execute_e2ee_command(
                    ws,
                    "admit_member",
                    json!({
                        "membershipId": hex::encode(member_id),
                        "userId": hex::encode(user_id),
                        "requestId": hex::encode(req_id),
                        "keyBundleCborB64": BASE64_STANDARD.encode(kb_cbor),
                        "evidenceCborB64": BASE64_STANDARD.encode(evidence),
                    }),
                )
                .await
                .expect("admit member"),
        );
        secrets
    }

    async fn append_plain_remove_member(
        owner: &LoroE2eeRuntimeEngine,
        cloud: &SimControlCloud,
        ws: &WorkspaceId,
        gid: GroupId,
        target_member: [u8; 16],
    ) {
        let page = cloud
            .fetch_ledger_events(&gid, 0, 1024)
            .await
            .expect("ledger");
        let last = page.events.last().expect("non-empty ledger");
        let head = hash_record_bytes(&last.signed_event_cbor, &ProtocolProfile::LODY_V1)
            .expect("hash head");
        let unsealed = owner
            .unseal_workspace_custody(ws)
            .await
            .expect("unseal owner");
        let (rec, _) = sign_ordinary_record_with_rng(
            &unsealed.signature_seed(),
            &unsealed.device_id,
            &head,
            &Operation::RemoveMember {
                membership_id: target_member,
            },
            &mut OsCryptoRng,
            &ProtocolProfile::LODY_V1,
        )
        .expect("sign RemoveMember");
        let _receipt = cloud
            .append_ledger_event(&gid, last.seq, rec)
            .await
            .expect("append RemoveMember");
    }

    async fn seal_vault_exclusive(
        engine: &LoroE2eeRuntimeEngine,
        cloud: &SimControlCloud,
        ws: &WorkspaceId,
        gid: GroupId,
    ) {
        let page = cloud
            .fetch_ledger_events(&gid, 0, 1)
            .await
            .expect("genesis");
        let genesis_b64 = BASE64_STANDARD.encode(&page.events[0].signed_event_cbor);
        let ClientReply::Json { data: created, .. } = engine
            .execute_e2ee_command(ws, "vault_create", json!({ "kind": "file" }))
            .await
            .expect("vault_create must not be wedged")
        else {
            panic!("expected json");
        };
        drop(
            engine
                .execute_e2ee_command(
                    ws,
                    "vault_unlock",
                    json!({
                        "vaultId": created["vaultId"],
                        "recoveryFileB64": created["recoveryFileB64"],
                        "sealGroup": true,
                        "genesisRecordB64": genesis_b64,
                    }),
                )
                .await
                .expect("vault_unlock sealGroup must not be wedged"),
        );
    }

    #[tokio::test]
    async fn s5_manage_action_rotate_epoch_matches_staging_contract_and_checks_role() {
        let cloud = Arc::new(SimControlCloud::default());
        let strict = Arc::new(StrictStagingBackend::new(Arc::clone(&cloud)));
        let store = Arc::new(MemE2eeStore::new());
        let (owner, owner_srv) = make_engine(Arc::clone(&strict), Arc::clone(&store));
        let ws = WorkspaceId("ws-s5-rotate".to_string());

        let created = owner
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "user-owner",
                    "membershipId": hex::encode([0x10u8; 16]),
                }),
            )
            .await
            .expect("create group");
        let gid = decode_hex_32(created["genesisHash"].as_str().unwrap(), "gid").unwrap();
        let scope = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id: gid,
        };

        let not_req = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect("not_required should succeed without staging");
        assert_eq!(not_req["ok"], true);
        assert_eq!(not_req["epoch"], 0);
        assert_eq!(not_req["status"], "not_required");
        assert_eq!(strict.stage_calls.load(Ordering::SeqCst), 0);
        assert!(
            store
                .load(&scope)
                .await
                .unwrap()
                .unwrap()
                .safety_flags
                .staged_candidates
                .is_empty()
        );
        seal_vault_exclusive(&owner, &cloud, &ws, gid).await;

        let member_mid = [0x20u8; 16];
        let member_uid = [0x21u8; 32];
        let member_secrets =
            admit_synthetic_member(&owner, &ws, gid, member_mid, member_uid, [0x22u8; 16], 0x41)
                .await;

        let member_store = Arc::new(MemE2eeStore::new());
        let (member_engine, member_srv) =
            make_engine(Arc::clone(&strict), Arc::clone(&member_store));
        member_engine
            .verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: hex::encode(gid),
                },
            )
            .expect("pin member ws");
        let dek = Zeroizing::new([0x61u8; 32]);
        let mut rng = OsCryptoRng;
        let (member_ident, enc_dev) = seal_device_secrets(
            &dek,
            &gid,
            NodeDeviceKind::Personal,
            &member_secrets,
            &ProtocolProfile::LODY_V1,
            &mut rng,
        )
        .expect("seal member device");
        let key_id = scoped_kek_key_id(DEFAULT_KEK_ID, &scope);
        let kek_aad = loro_e2ee::custody_kek_aad(&scope, &member_ident.device_id).expect("aad");
        let wrapped_dek = member_engine
            .kek_adapter(&ws, "lody-host-kek")
            .wrap_kek(&key_id, &kek_aad, &dek)
            .await
            .expect("wrap member dek");
        let member_container = CustodyContainer {
            version: 1,
            wiped: false,
            key_id,
            wrapped_dek,
            device_id: member_ident.device_id,
            member_id: member_mid,
            user_id: member_uid,
            encrypted_device_blob: enc_dev,
            installed_epochs: Vec::new(),
            encrypted_credential_blob: None,
        };
        let _saved = member_store
            .save_atomic(
                &scope,
                None,
                &GroupLocalState {
                    rev: 1,
                    upgrade_required: false,
                    custody_blob: member_container.encode().expect("encode"),
                    ledger_checkpoint_cbor: Vec::new(),
                    member_id: Some(hex::encode(member_mid)),
                    safety_flags: Default::default(),
                },
            )
            .await
            .expect("save member custody");
        drop(
            member_engine
                .execute_e2ee_command(&ws, "unlock", json!({}))
                .await
                .expect("unlock member"),
        );
        let member_err = member_engine
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect_err("non-manager member must be denied rotate_epoch");
        assert_eq!(member_err.kind, PortErrorKind::Forbidden);
        assert_eq!(member_err.message, "e2ee_management_unauthorized");
        assert_eq!(strict.stage_calls.load(Ordering::SeqCst), 0);

        append_plain_remove_member(&owner, &cloud, &ws, gid, member_mid).await;
        let rotated = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect("rotate_epoch when rotationRequired=true");
        assert_eq!(rotated["ok"], true);
        assert_eq!(rotated["epoch"], 1);
        assert_eq!(rotated["status"], "rotated");
        assert_eq!(strict.stage_calls.load(Ordering::SeqCst), 1);

        let rt = owner
            .resolve_runtime_for_command(&ws, Some(gid))
            .await
            .expect("owner rt");
        assert!(!rt.sync_ledger().await.expect("sync").rotation_required);

        let repeat = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect("repeat rotate_epoch after rotation");
        assert_eq!(repeat["ok"], true);
        assert_eq!(repeat["epoch"], 1);
        assert_eq!(repeat["status"], "not_required");
        assert_eq!(strict.stage_calls.load(Ordering::SeqCst), 1);

        member_srv.abort();
        owner_srv.abort();
    }

    #[tokio::test]
    async fn definitive_staging_unauthorized_clears_unstaged_candidate_without_wedging_exclusive_ops()
     {
        let cloud = Arc::new(SimControlCloud::default());
        let strict = Arc::new(StrictStagingBackend::new(Arc::clone(&cloud)));
        let store = Arc::new(MemE2eeStore::new());
        let (owner, srv) = make_engine(Arc::clone(&strict), Arc::clone(&store));
        let ws = WorkspaceId("ws-unauth-cleanup".to_string());

        let created = owner
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "user-owner",
                    "membershipId": hex::encode([0x30u8; 16]),
                }),
            )
            .await
            .expect("create group");
        let gid = decode_hex_32(created["genesisHash"].as_str().unwrap(), "gid").unwrap();
        let scope = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id: gid,
        };

        let assert_forbidden_staging_err = |e: &PortError| {
            assert_eq!(e.code, lody_ports::ErrorCode::Forbidden);
            assert_eq!(e.kind, PortErrorKind::Forbidden);
            assert!(!e.disposition.is_auth_revoked());
            assert!(!e.disposition.is_retryable());
            assert!(e.message.contains("e2ee_staging_unauthorized"));
        };
        let load_cands = |s: Arc<MemE2eeStore>, sc: CustodyScope| async move {
            s.load(&sc)
                .await
                .unwrap()
                .unwrap()
                .safety_flags
                .staged_candidates
        };

        // (a) Direct low-level rotate_epoch while rotationRequired=false hits e2ee_staging_unauthorized.
        let err = owner
            .execute_e2ee_command(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
            .await
            .expect_err("strict staging must reject tag-7 publishEpoch");
        assert_forbidden_staging_err(&err);
        assert!(
            load_cands(Arc::clone(&store), scope.clone())
                .await
                .is_empty()
        );
        seal_vault_exclusive(&owner, &cloud, &ws, gid).await;
        drop(
            owner
                .execute_e2ee_command(&ws, "rewrap_kek", json!({ "newKeyId": "kek-after-reject" }))
                .await
                .expect("rewrap_kek must not be wedged"),
        );

        // (b) Transient Network failure preserves the candidate; a session 401 during resume must
        // keep that exact record_hash so the next retry commits it.
        let member1 = [0x31u8; 16];
        let _ = admit_synthetic_member(&owner, &ws, gid, member1, [0x32u8; 32], [0x33u8; 16], 0x51)
            .await;
        append_plain_remove_member(&owner, &cloud, &ws, gid, member1).await;

        strict.fail_stage_network_once.store(true, Ordering::SeqCst);
        let net_err = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect_err("transient network failure must propagate");
        assert!(
            net_err.disposition.is_retryable(),
            "expected retryable err: {net_err:?}"
        );
        let pending = load_cands(Arc::clone(&store), scope.clone()).await;
        assert_eq!(pending.len(), 1);
        assert!(pending[0].stage_token.is_none());
        let saved_record_hash = pending[0].record_hash;

        strict
            .fail_fetch_ledger_unauthorized_once
            .store(true, Ordering::SeqCst);
        let session_err = owner
            .execute_e2ee_command(&ws, "resume_pending_rotations", json!({}))
            .await
            .expect_err("expired session during ledger sync must fail");
        assert_eq!(session_err.code, lody_ports::ErrorCode::Unauthorized);
        assert!(session_err.disposition.is_auth_revoked());
        let kept = load_cands(Arc::clone(&store), scope.clone()).await;
        assert_eq!(kept.len(), 1);
        assert!(kept[0].stage_token.is_none());
        assert_eq!(kept[0].record_hash, saved_record_hash);

        let resumed = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect("retry resumes exact candidate");
        assert_eq!(resumed["status"], "rotated");
        assert_eq!(resumed["epoch"], 1);
        let rt = owner
            .resolve_runtime_for_command(&ws, Some(gid))
            .await
            .expect("owner rt");
        let page = cloud
            .fetch_ledger_events(&gid, 0, 1024)
            .await
            .expect("ledger");
        assert!(page.events.iter().any(|e| {
            hash_record_bytes(&e.signed_event_cbor, &ProtocolProfile::LODY_V1)
                == Ok(saved_record_hash)
        }));
        assert!(!rt.sync_ledger().await.expect("sync").rotation_required);

        // (c) Definitive e2ee_staging_unauthorized during resume_pending_rotations clears it.
        let member2 = [0x34u8; 16];
        let _ = admit_synthetic_member(&owner, &ws, gid, member2, [0x35u8; 32], [0x36u8; 16], 0x71)
            .await;
        append_plain_remove_member(&owner, &cloud, &ws, gid, member2).await;

        strict.fail_stage_network_once.store(true, Ordering::SeqCst);
        let _ = owner
            .handle_s5_rpc(
                "e2eeManageAction",
                json!({ "workspaceId": ws.0, "action": "rotate_epoch" }),
            )
            .await
            .expect_err("transient network failure leaves candidate");
        assert_eq!(load_cands(Arc::clone(&store), scope.clone()).await.len(), 1);

        strict
            .force_stage_unauthorized_once
            .store(true, Ordering::SeqCst);
        let resume_err = owner
            .execute_e2ee_command(&ws, "resume_pending_rotations", json!({}))
            .await
            .expect_err("resume must propagate definitive unauthorized");
        assert_forbidden_staging_err(&resume_err);
        assert!(load_cands(Arc::clone(&store), scope).await.is_empty());
        drop(
            owner
                .execute_e2ee_command(
                    &ws,
                    "rewrap_kek",
                    json!({ "newKeyId": "kek-after-resume-reject" }),
                )
                .await
                .expect("rewrap_kek after resume rejection must succeed"),
        );

        srv.abort();
    }

    #[tokio::test]
    async fn discard_rejected_unstaged_candidates_preinstalls_at_rest_key_before_reload() {
        let cloud = Arc::new(SimControlCloud::default());
        let strict = Arc::new(StrictStagingBackend::new(Arc::clone(&cloud)));
        let store = Arc::new(MemE2eeStore::new());
        let (wire, srv) = spawn_test_repo_client(None);
        let kek = Arc::new(TestKek::default());
        let at_rest = AtRestKeyRing::new();
        let owner = LoroE2eeRuntimeEngine::new(
            wire,
            Arc::new(TestControlBackend(test_profile())),
            Arc::new(TestBridge(kek)),
            Arc::clone(&store) as Arc<dyn E2eeStore>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::clone(&strict) as Arc<dyn E2eeBackend>)
        .with_at_rest_key_ring(Arc::clone(&at_rest));

        let ws = WorkspaceId("ws-discard-at-rest".to_string());
        owner
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "user-owner",
                    "membershipId": hex::encode([0x40u8; 16]),
                }),
            )
            .await
            .expect("create group");
        assert!(at_rest.key_for(&ws.0).is_some());

        // Simulate missing at-rest key before discard_rejected_unstaged_candidates reloads rt.
        owner.mark_workspace_unlocked(&ws, false);
        assert!(at_rest.key_for(&ws.0).is_none());

        let err = owner
            .execute_e2ee_command(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
            .await
            .expect_err("strict staging rejects unrequired publish_epoch");
        assert!(err.message.contains("e2ee_staging_unauthorized"));
        assert!(
            at_rest.key_for(&ws.0).is_some(),
            "discard_rejected_unstaged_candidates must install at-rest key when reloading runtime"
        );
        assert!(owner.is_workspace_unlocked(&ws));

        srv.abort();
    }
}
