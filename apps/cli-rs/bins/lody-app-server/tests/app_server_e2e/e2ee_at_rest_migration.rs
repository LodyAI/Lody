#![forbid(unsafe_code)]

use super::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app_protocol::ClientReplyDto;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_client::{ClientHostBridge, HostBridgeKekAdapter, KekCustodyPort};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    CapabilitySet, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId,
    PlatformCapability, PortError, PortResult, StreamsSyncToken, UserId,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::kdf::hkdf_sha256;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind;
use loro_e2ee::{
    CustodyContainer, CustodyScope, KekCustody as _, SimControlCloud, custody_kek_aad,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::task::JoinHandle;

#[path = "../../../../crates/engine/tests/support/legacy_namespace.rs"]
mod legacy_namespace;

const TEST_ACCOUNT_HEX: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const TEST_DATE: &str = "2026-12-26";
const TEST_RECOVERY_PASSWORD: &str = "correct horse battery staple";
const AT_REST_KEY_INFO: &[u8] = b"lody/namespace-at-rest-key/v1\0";

struct MigrationTestAuth;

#[async_trait::async_trait]
impl AuthAndAccessPort for MigrationTestAuth {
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
        Ok(Some(UserId(TEST_ACCOUNT_HEX.to_string())))
    }
}

struct MigrationTestStreams;

#[async_trait::async_trait]
impl StreamsTokenPort for MigrationTestStreams {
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

struct MigrationTestControl {
    relays: IrohRelaySet,
}

#[async_trait::async_trait]
impl E2eeControlPort for MigrationTestControl {
    async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: format!("enc-tok:{}:{credential}", workspace_id.0),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_000_120_000,
        })
    }

    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        Some(&self.relays)
    }
}

struct MigrationTestBackend {
    profile: ServerProfile,
    auth: MigrationTestAuth,
    streams: MigrationTestStreams,
    e2ee: MigrationTestControl,
}

impl MigrationTestBackend {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-e2ee-at-rest".to_string(),
                    control_api_url: "https://api.lody.ai/api".to_string(),
                    auth_issuer_url: "https://lody.ai".to_string(),
                    site_origin: Some("https://lody.ai".to_string()),
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: Some(IrohRelaySet {
                        urls: vec!["https://relay.lody.ai".to_string()],
                        bearer_token: None,
                    }),
                    capabilities: BackendCapabilities {
                        features: CapabilitySet::new([PlatformCapability::CloudSync]),
                        rpc_secret_v2: false,
                    },
                },
                network: BackendNetworkPolicy::default(),
            },
            auth: MigrationTestAuth,
            streams: MigrationTestStreams,
            e2ee: MigrationTestControl {
                relays: IrohRelaySet {
                    urls: vec!["https://relay.lody.ai".to_string()],
                    bearer_token: None,
                },
            },
        })
    }
}

impl LodyControlBackend for MigrationTestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        Some(&self.e2ee)
    }
}

struct MapKekBridge {
    wrapped_to_plain: Arc<StdMutex<BTreeMap<String, String>>>,
}

#[async_trait::async_trait]
impl KekCustodyPort for MapKekBridge {
    async fn load_kek(&self, _ns: &str, _key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }

    async fn store_kek(&self, _ns: &str, _key_id: &str, _wrapped: &[u8]) -> PortResult<()> {
        Ok(())
    }

    async fn delete_kek(&self, _ns: &str, _key_id: &str) -> PortResult<()> {
        Ok(())
    }

    async fn wrap_kek(&self, _ns: &str, _key_id: &str, _pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }

    async fn unwrap_kek(
        &self,
        _ns: &str,
        _key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let wrapped_b64 = BASE64_STANDARD.encode(wrapped_kek);
        let plain_b64 = self
            .wrapped_to_plain
            .lock()
            .expect("kek map")
            .get(&wrapped_b64)
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "unknown wrapped kek"))?;
        let raw = BASE64_STANDARD
            .decode(plain_b64.as_bytes())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(Some(raw))
    }
}

#[async_trait::async_trait]
impl ClientHostBridge for MapKekBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("desktop-bearer-tok".to_string()))
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self)
    }
}

struct RunningServer {
    state: Arc<AppServerState>,
    server: lody_app_server::transport::RunningAppServer,
    host_task: JoinHandle<()>,
    ui: RawPipeClient,
    next_id: i64,
}

impl RunningServer {
    async fn boot(
        data_dir: &Path,
        cloud: Arc<SimControlCloud>,
        kek_map: Arc<StdMutex<BTreeMap<String, String>>>,
        reject_unwrap: bool,
    ) -> Self {
        let sock_path = data_dir.join("run").join("at-rest.sock");
        if sock_path.exists() {
            drop(fs::remove_file(&sock_path));
        }
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            data_dir.to_path_buf(),
            "host-at-rest-sec".to_string(),
            None,
            clock,
            ids,
        );
        cfg.control_backend = Some(MigrationTestBackend::new());
        cfg.e2ee_blind_backend = Some(cloud);
        cfg.initial_agent_subsystem_enabled = false;

        let state = build_assembled_server_state(cfg)
            .await
            .expect("build assembled server state");
        let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds server");

        let mut host = RawPipeClient::connect(&sock_path).await;
        pipe_handshake(
            &mut host,
            ClientRole::DesktopHost,
            "host-at-rest-sec",
            None,
            "desktop-host-at-rest",
        )
        .await;

        host.send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: None,
                    read_only_offline: false,
                    ..Default::default()
                })
                .expect("ser"),
            ),
        ))
        .await;
        let _ = host.recv_text_json().await;

        host.send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(
                serde_json::to_value(UiMintTokenParams {
                    window_label: Some("at-rest-window".to_string()),
                    ttl_ms: Some(60_000),
                })
                .expect("ser"),
            ),
        ))
        .await;
        let minted: UiMintTokenResult = serde_json::from_value(
            serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
                .expect("mint")
                .result
                .expect("mint res"),
        )
        .expect("decode");

        let reject = Arc::new(AtomicBool::new(reject_unwrap));
        let host_task = tokio::spawn(async move {
            while let Some(msg) = host.recv_message().await {
                if msg.kind != WireFrameKind::RpcJson {
                    continue;
                }
                let Ok(req) = serde_json::from_slice::<JsonRpcRequest>(&msg.payload) else {
                    continue;
                };
                let resp = match req.method.as_str() {
                    METHOD_HOST_KEK_WRAP => {
                        let params: HostKekWrapParams =
                            serde_json::from_value(req.params.unwrap_or_default()).expect("wrap p");
                        let raw = BASE64_STANDARD
                            .decode(params.plaintext_kek_b64.as_bytes())
                            .expect("decode plain kek");
                        let mut wrapped = vec![0x5Au8];
                        wrapped.extend_from_slice(&raw);
                        let wrapped_b64 = BASE64_STANDARD.encode(&wrapped);
                        kek_map
                            .lock()
                            .expect("kek map")
                            .insert(wrapped_b64.clone(), params.plaintext_kek_b64);
                        JsonRpcResponse::ok(
                            req.id,
                            json!({
                                "keyId": params.key_id,
                                "wrappedKekB64": wrapped_b64,
                            }),
                        )
                    }
                    METHOD_HOST_KEK_UNWRAP => {
                        let params: HostKekUnwrapParams =
                            serde_json::from_value(req.params.unwrap_or_default())
                                .expect("unwrap p");
                        if reject.load(Ordering::SeqCst) {
                            JsonRpcResponse::err(
                                req.id,
                                error_codes::FORBIDDEN,
                                "host kek unwrap rejected",
                                None,
                            )
                        } else {
                            match params.wrapped_kek_b64 {
                                Some(w) => {
                                    match kek_map.lock().expect("kek map").get(&w).cloned() {
                                        Some(plain_b64) => JsonRpcResponse::ok(
                                            req.id,
                                            json!({ "plaintextKekB64": plain_b64 }),
                                        ),
                                        None => JsonRpcResponse::err(
                                            req.id,
                                            error_codes::FORBIDDEN,
                                            "unknown wrapped kek",
                                            None,
                                        ),
                                    }
                                }
                                None => JsonRpcResponse::err(
                                    req.id,
                                    error_codes::METHOD_NOT_FOUND,
                                    "not found",
                                    Some(json!({ "code": "not_found" })),
                                ),
                            }
                        }
                    }
                    METHOD_HOST_AUTH_TOKEN => {
                        let _params: HostAuthTokenParams =
                            serde_json::from_value(req.params.unwrap_or_default()).expect("auth p");
                        JsonRpcResponse::ok(req.id, json!({ "token": "desktop-bearer-tok" }))
                    }
                    other => panic!("unexpected DesktopHost reverse RPC: {other}"),
                };
                host.send_json(&resp).await;
            }
        });

        let mut ui = RawPipeClient::connect(&sock_path).await;
        pipe_handshake(
            &mut ui,
            ClientRole::UiClient,
            &minted.ui_token,
            None,
            "ui-at-rest",
        )
        .await;

        Self {
            state,
            server,
            host_task,
            ui,
            next_id: 10,
        }
    }

    async fn exec(&mut self, command: ClientCommandDto) -> JsonRpcResponse {
        let id = self.next_id;
        self.next_id += 1;
        self.ui
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_CLIENT_EXECUTE,
                Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
            ))
            .await;
        loop {
            let val = self.ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_CLIENT_EVENT) {
                continue;
            }
            return serde_json::from_value(val).expect("rpc response");
        }
    }

    async fn exec_json(&mut self, command: ClientCommandDto) -> Value {
        let resp = self.exec(command).await;
        assert!(
            resp.error.is_none(),
            "unexpected RPC error: {:?}",
            resp.error
        );
        let ClientReplyDto::Json { data, .. } = serde_json::from_value::<
            lody_app_protocol::ClientExecuteResult,
        >(resp.result.expect("result"))
        .expect("decode ClientExecuteResult")
        .reply
        else {
            panic!("expected ClientReplyDto::Json");
        };
        data
    }

    async fn shutdown(self) {
        let weak = Arc::downgrade(&self.state);
        drop(self.ui);
        self.host_task.abort();
        drop(self.host_task.await);
        self.state.shutdown_storage().await;
        self.state.agent_subsystem.shutdown().await;
        self.server.shutdown().await;
        drop(self.state);
        tokio::time::timeout(Duration::from_secs(5), async {
            while weak.strong_count() > 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("AppServerState did not release storage lease on shutdown");
    }
}

async fn derive_workspace_at_rest_key(
    data_dir: &Path,
    ws: &WorkspaceId,
    kek_map: Arc<StdMutex<BTreeMap<String, String>>>,
) -> loro_repo_engine::AtRestKey {
    let db = rusqlite::Connection::open_with_flags(
        data_dir.join("e2ee.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open e2ee.sqlite3");
    let (server_id, group_id, blob): (String, Vec<u8>, Vec<u8>) = db
        .query_row(
            "SELECT server_id, group_id, custody_blob FROM e2ee_group_state",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("query e2ee_group_state");
    drop(db);
    let group_id: [u8; 32] = group_id.try_into().expect("32-byte group_id");
    let scope = CustodyScope {
        server_id,
        group_id,
    };
    let container = CustodyContainer::decode(&blob).expect("decode custody container");
    let aad = custody_kek_aad(&scope, &container.device_id).expect("aad");
    let bridge: Arc<dyn ClientHostBridge> = Arc::new(MapKekBridge {
        wrapped_to_plain: kek_map,
    });
    let kek = HostBridgeKekAdapter::new(bridge, ws.0.clone(), "lody-host-kek");
    let dek = kek
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .expect("unwrap dek");
    let (secrets, identity) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .expect("open device secrets");
    let mut info = Vec::with_capacity(AT_REST_KEY_INFO.len() + scope.server_id.len() + 1 + 32);
    info.extend_from_slice(AT_REST_KEY_INFO);
    info.extend_from_slice(scope.server_id.as_bytes());
    info.push(0);
    info.extend_from_slice(&identity.device_id);
    loro_repo_engine::AtRestKey::from_zeroizing(
        hkdf_sha256::<32>(&secrets.encryption_seed, Some(&scope.group_id), &info)
            .expect("derive at-rest key"),
    )
}

fn ns_files_contain_canary(loro_dir: &Path, ws: &WorkspaceId, canary: &str) -> bool {
    let base = format!("ns_{}.sqlite3", hex::encode(&ws.0));
    let needle = canary.as_bytes();
    for suffix in ["", "-wal", "-shm"] {
        let path = loro_dir.join("namespaces").join(format!("{base}{suffix}"));
        if let Ok(bytes) = fs::read(path)
            && bytes.windows(needle.len()).any(|window| window == needle)
        {
            return true;
        }
    }
    false
}

fn e2ee_cmd(action: &str, ws: &WorkspaceId, payload: Value) -> ClientCommandDto {
    ClientCommandDto::E2ee {
        action: action.to_string(),
        workspace_id: ws.clone(),
        payload,
    }
}

fn today_open_cmd(ws: &WorkspaceId) -> ClientCommandDto {
    ClientCommandDto::Extended {
        namespace: "today".to_string(),
        action: "open_page".to_string(),
        schema_version: 1,
        payload: json!({
            "workspaceId": ws.0,
            "userId": TEST_ACCOUNT_HEX,
            "date": TEST_DATE,
        }),
    }
}

fn today_insert_cmd(ws: &WorkspaceId, canary: &str) -> ClientCommandDto {
    ClientCommandDto::Extended {
        namespace: "today".to_string(),
        action: "command".to_string(),
        schema_version: 1,
        payload: json!({
            "workspaceId": ws.0,
            "userId": TEST_ACCOUNT_HEX,
            "date": TEST_DATE,
            "command": {
                "type": "insertFirst",
                "text": canary,
            },
        }),
    }
}

#[tokio::test]
async fn e2ee_schema_v2_migrates_to_v1_on_unlock_and_fails_closed_on_wrong_kek() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loro_dir = dir.path().join("loro");
    let ws = WorkspaceId("ws-at-rest-unlock".to_string());
    let canary = "BUG021_UNLOCK_CANARY_9821";
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::lody_v1()));
    let kek_map = Arc::new(StdMutex::new(BTreeMap::new()));

    // Boot 1: create workspace, write Today canary, shut down cleanly.
    let mut srv1 = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let created = srv1
        .exec_json(e2ee_cmd(
            "create_group",
            &ws,
            json!({ "userIdHex": TEST_ACCOUNT_HEX }),
        ))
        .await;
    assert_eq!(created["state"]["phase"], json!("unlocked"));
    drop(srv1.exec_json(today_open_cmd(&ws)).await);
    drop(srv1.exec_json(today_insert_cmd(&ws, canary)).await);
    srv1.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Seal namespace database to genuine schema_version = 2.
    let at_rest_key = derive_workspace_at_rest_key(dir.path(), &ws, Arc::clone(&kek_map)).await;
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key);
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(
        !ns_files_contain_canary(&loro_dir, &ws, canary),
        "canary must not appear in plaintext inside sealed schema_version = 2 database"
    );

    // Boot 2: wrong KEK must fail closed without exposing plaintext or mutating schema_version = 2.
    let mut srv_wrong = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        true,
    ))
    .await;
    let wrong_unlock = srv_wrong.exec(e2ee_cmd("unlock", &ws, json!({}))).await;
    assert!(
        wrong_unlock.error.is_some(),
        "wrong KEK unlock must fail closed"
    );
    let wrong_state = srv_wrong
        .exec_json(e2ee_cmd("get_state", &ws, json!({})))
        .await;
    assert_eq!(wrong_state["phase"], json!("locked"));
    assert_eq!(wrong_state["canSealWrites"], json!(false));
    let wrong_page = srv_wrong.exec(today_open_cmd(&ws)).await;
    assert!(
        wrong_page.error.is_some(),
        "locked workspace today/open_page must fail closed"
    );
    assert!(
        !serde_json::to_string(&wrong_page)
            .expect("ser")
            .contains(canary),
        "wrong KEK response must not expose canary"
    );
    srv_wrong.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(!ns_files_contain_canary(&loro_dir, &ws, canary));

    // Boot 3: valid KEK must install at-rest key before KeyringSync::apply and migrate 2 -> 1.
    let mut srv_right = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let unlocked = srv_right
        .exec_json(e2ee_cmd("unlock", &ws, json!({})))
        .await;
    assert_eq!(unlocked["state"]["phase"], json!("unlocked"));
    assert_eq!(unlocked["state"]["canSealWrites"], json!(true));
    let page = srv_right.exec_json(today_open_cmd(&ws)).await;
    assert!(
        serde_json::to_string(&page).expect("ser").contains(canary),
        "canary must survive schema_version 2 -> 1 migration: {page}"
    );
    srv_right.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Boot 4: post-migration reopen continues to work with schema_version = 1.
    let mut srv_reopen = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let reopened_unlock = srv_reopen
        .exec_json(e2ee_cmd("unlock", &ws, json!({})))
        .await;
    assert_eq!(reopened_unlock["state"]["phase"], json!("unlocked"));
    let reopened_page = srv_reopen.exec_json(today_open_cmd(&ws)).await;
    assert!(
        serde_json::to_string(&reopened_page)
            .expect("ser")
            .contains(canary),
        "canary must remain readable after post-migration reopen"
    );
    srv_reopen.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);
}

#[tokio::test]
async fn e2ee_schema_v2_migrates_to_v1_on_recovery_restore_and_desktop_open() {
    let dir = tempfile::tempdir().expect("tempdir");
    let loro_dir = dir.path().join("loro");
    let ws = WorkspaceId("ws-at-rest-recovery".to_string());
    let canary = "BUG021_RECOVERY_CANARY_4719";
    let cloud = Arc::new(SimControlCloud::new(ProtocolProfile::lody_v1()));
    let kek_map = Arc::new(StdMutex::new(BTreeMap::new()));

    // Boot 1: create workspace, write Today canary, export v2 recovery bundle.
    let mut srv1 = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let created = srv1
        .exec_json(e2ee_cmd(
            "create_group",
            &ws,
            json!({ "userIdHex": TEST_ACCOUNT_HEX }),
        ))
        .await;
    assert_eq!(created["state"]["phase"], json!("unlocked"));
    drop(srv1.exec_json(today_open_cmd(&ws)).await);
    drop(srv1.exec_json(today_insert_cmd(&ws, canary)).await);
    let exported = srv1
        .exec_json(ClientCommandDto::Extended {
            namespace: "runtime".to_string(),
            action: "e2eeRecovery".to_string(),
            schema_version: 1,
            payload: json!({
                "operation": "export",
                "workspaceId": ws.0,
                "password": TEST_RECOVERY_PASSWORD,
            }),
        })
        .await;
    let bundle_json = exported["bundleJson"]
        .as_str()
        .expect("exported bundleJson")
        .to_string();
    srv1.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Seal namespace database to genuine schema_version = 2.
    let at_rest_key = derive_workspace_at_rest_key(dir.path(), &ws, Arc::clone(&kek_map)).await;
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key.clone());
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);
    assert!(!ns_files_contain_canary(&loro_dir, &ws, canary));

    // Boot 2: recovery restore (existing-custody unlock path) migrates 2 -> 1.
    let mut srv_restore = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let restored = srv_restore
        .exec_json(ClientCommandDto::Extended {
            namespace: "runtime".to_string(),
            action: "e2eeRecovery".to_string(),
            schema_version: 1,
            payload: json!({
                "operation": "restore",
                "workspaceId": ws.0,
                "bundleJson": bundle_json,
                "password": TEST_RECOVERY_PASSWORD,
            }),
        })
        .await;
    assert_eq!(restored["workspaceId"], json!(ws.0));
    let restored_page = srv_restore.exec_json(today_open_cmd(&ws)).await;
    assert!(
        serde_json::to_string(&restored_page)
            .expect("ser")
            .contains(canary),
        "canary must survive recovery restore migration: {restored_page}"
    );
    srv_restore.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);

    // Re-seal namespace database to schema_version = 2 and verify desktop_open path.
    legacy_namespace::seal_legacy(&loro_dir, &ws.0, at_rest_key);
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 2);

    // Boot 3: e2ee/desktop_open migrates 2 -> 1.
    let mut srv_open = Box::pin(RunningServer::boot(
        dir.path(),
        Arc::clone(&cloud),
        Arc::clone(&kek_map),
        false,
    ))
    .await;
    let opened = srv_open
        .exec_json(e2ee_cmd("desktop_open", &ws, json!({})))
        .await;
    assert_eq!(opened["workspaceId"], json!(ws.0));
    assert_eq!(opened["hasCurrentKey"], json!(true));
    let opened_page = srv_open.exec_json(today_open_cmd(&ws)).await;
    assert!(
        serde_json::to_string(&opened_page)
            .expect("ser")
            .contains(canary),
        "canary must survive desktop_open migration: {opened_page}"
    );
    srv_open.shutdown().await;
    assert_eq!(legacy_namespace::schema(&loro_dir, &ws.0), 1);
}
