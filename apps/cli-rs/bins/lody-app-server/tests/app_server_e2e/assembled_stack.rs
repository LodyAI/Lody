#![forbid(unsafe_code)]

use super::*;

struct SmokeControlBackend {
    profile: lody_core::ServerProfile,
    auth: SmokeAuthPort,
    streams: SmokeStreamsPort,
}

struct SmokeAuthPort;

#[async_trait::async_trait]
impl lody_core::AuthAndAccessPort for SmokeAuthPort {
    async fn verify_machine_access(
        &self,
        _check: &lody_ports::MachineAccessCheck,
    ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
        Ok(lody_ports::MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> lody_ports::PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
        Ok(Some(lody_ports::UserId("desktop-u1".to_string())))
    }
}

struct SmokeStreamsPort;

#[async_trait::async_trait]
impl lody_core::StreamsTokenPort for SmokeStreamsPort {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
        Ok(lody_ports::StreamsSyncToken {
            token: "desktop-streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

impl lody_core::LodyControlBackend for SmokeControlBackend {
    fn profile(&self) -> &lody_core::ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
        &self.streams
    }
}

struct SmokeHostBridge;

#[async_trait::async_trait]
impl lody_client::ClientHostBridge for SmokeHostBridge {
    async fn current_auth_token(
        &self,
        _server_id: &lody_core::ServerId,
    ) -> lody_ports::PortResult<Option<String>> {
        Ok(Some("desktop-host-tok".to_string()))
    }
}

#[tokio::test]
async fn lody_client_runtime_integrates_into_app_server_ports_smoke() {
    use base64::Engine as _;
    use lody_app_server::build_server_state_with_data_dir_and_ports;
    use lody_client::LodyClientRuntime;
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile, WellKnownDiscoveryDoc,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use tokio::io::duplex;

    let (client_io, server_io) = duplex(64 * 1024);
    let repo_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        let mut tx = 1u64;
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            tx += 1;
            let data = match env.request {
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    bytes_b64: base64::engine::general_purpose::STANDARD.encode([0x10, 0x20, 0x30]),
                },
                ClientRequest::FlockSubscribeChanges { .. }
                | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                    sub_id: tx,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    snapshot: WireValue::default(),
                },
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-app-server-smoke".to_string(),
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

    let client_port: Arc<dyn LodyClientPort> = Arc::new(LodyClientRuntime::with_plaintext_stub(
        repo_client,
        Arc::new(SmokeControlBackend {
            profile,
            auth: SmokeAuthPort,
            streams: SmokeStreamsPort,
        }),
        Arc::new(SmokeHostBridge),
        clock.clone(),
    ));

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("client-runtime.sock");
    let host_control = Arc::new(DefaultHostControlPort::new(
        dir.path().to_path_buf(),
        Arc::clone(&client_port),
    ));
    let agent_port = Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf()));
    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control,
        agent_port,
        clock,
        ids,
    });
    let state = build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-sec".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build server state with LodyClientRuntime");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-sec",
        None,
        "desktop-host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_DAEMON_START,
        Some(
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: true,
                ..Default::default()
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let start_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("start resp");
    assert!(start_resp.error.is_none());

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("smoke-window".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("mint result")).expect("decode");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-smoke",
    )
    .await;

    let state_port = state.ports.client_port.clone();
    state_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext mode");
    state_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
            payload: json!({}),
        })
        .await
        .expect("set active workspace");

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "available".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": "ws-desktop" }),
                },
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let avail_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("avail resp");
    assert!(
        avail_resp.error.is_none(),
        "available err: {:?}",
        avail_resp.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(4),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": "ws-desktop",
                        "docId": "today-u1-2026-12-11",
                        "observationId": "11111111-1111-4111-8111-111111111111"
                    }),
                },
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mut got_doc_event = false;
    let mut got_open_ok = false;
    while !got_doc_event || !got_open_ok {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                assert_eq!(
                    val["params"]["payload"]["event"]["file"]["$bytes"].as_str(),
                    Some(
                        base64::engine::general_purpose::STANDARD
                            .encode([0x10, 0x20, 0x30])
                            .as_str()
                    )
                );
                got_doc_event = true;
            }
            continue;
        }
        let resp: JsonRpcResponse = serde_json::from_value(val).expect("json resp");
        assert!(resp.error.is_none(), "openDoc err: {:?}", resp.error);
        got_open_ok = true;
    }

    server.shutdown().await;
    repo_task.abort();
}

#[tokio::test]
async fn assembled_four_layer_agent_subsystem_toggle_and_t10_sorbet_gateway_e2e() {
    use base64::Engine as _;
    use lody_agent::{
        SorbetAvailableModel, SorbetControlCommand, SorbetControlPort, SorbetControlResult,
        SorbetCredentialSummary, SorbetCustomProvider, SorbetHostSettings, SorbetStoreMirror,
        StoreMirrorSink, StoreMirrorSubscription,
    };
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_app_server::{
        AgentSubsystemStatusResult, AppServerAssemblyConfig, DaemonSubsystemConfig,
        METHOD_AGENT_SUBSYSTEM_DISABLE, METHOD_AGENT_SUBSYSTEM_ENABLE,
        METHOD_AGENT_SUBSYSTEM_STATUS, build_assembled_server_state,
    };
    use lody_core::{
        ExecutionIntentSubject, IntentKind, RpcSecretRecipientV2, canonical_intent_digest,
        encrypt_rpc_secret_v2,
    };
    use lody_engine::LoroEngineHub;
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, MachineId, PortResult, UserId};
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
        sorbet_rpc_secret_context,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::{
        derive_control_public_key, derive_device_id, derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee::loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::sync::Mutex as StdMutex;
    use tokio::io::duplex;
    use zeroize::Zeroizing;

    #[derive(Default)]
    struct TestSorbetControl {
        commands: StdMutex<Vec<SorbetControlCommand>>,
        mirror: StdMutex<Option<SorbetStoreMirror>>,
        sinks: StdMutex<Vec<Arc<dyn StoreMirrorSink>>>,
    }

    #[async_trait::async_trait]
    impl SorbetControlPort for TestSorbetControl {
        async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            self.commands
                .lock()
                .expect("cmd lock")
                .push(command.clone());
            match command {
                SorbetControlCommand::ProvidersCreate { provider } => {
                    let created = SorbetCustomProvider {
                        id: "custom-proxy-1".to_string(),
                        name: provider.name,
                        protocol: provider.protocol,
                        base_url: provider.base_url,
                        auth_mode: provider.auth_mode,
                        kind: provider.kind,
                        preset_id: provider.preset_id,
                        models: provider.models,
                    };
                    let snapshot = SorbetStoreMirror {
                        credentials: vec![SorbetCredentialSummary {
                            provider_id: "custom-proxy-1".to_string(),
                            credential_type: "api_key".to_string(),
                        }],
                        providers: vec![created.clone()],
                        models: vec![SorbetAvailableModel {
                            selector: "custom-proxy-1/gpt-5".to_string(),
                            provider_id: "custom-proxy-1".to_string(),
                            model_id: "gpt-5".to_string(),
                            display_name: "GPT-5".to_string(),
                        }],
                    };
                    *self.mirror.lock().expect("mirror lock") = Some(snapshot.clone());
                    let sinks = self.sinks.lock().expect("sinks lock").clone();
                    for sink in sinks {
                        sink.on_store_mirror_changed(snapshot.clone());
                    }
                    Ok(SorbetControlResult::ProvidersCreate { provider: created })
                }
                SorbetControlCommand::HostSettingsGet { .. } => {
                    Ok(SorbetControlResult::HostSettingsGet {
                        settings: SorbetHostSettings::default(),
                    })
                }
                other => Ok(SorbetControlResult::ProvidersList {
                    providers: vec![SorbetCustomProvider {
                        id: format!("{other:?}"),
                        name: "noop".to_string(),
                        protocol: lody_agent::SorbetCustomProviderProtocol::OpenaiResponses,
                        base_url: String::new(),
                        auth_mode: None,
                        kind: None,
                        preset_id: None,
                        models: Vec::new(),
                    }],
                }),
            }
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(self.mirror.lock().expect("mirror lock").clone())
        }

        async fn subscribe_store_mirror(
            &self,
            sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            self.sinks.lock().expect("sinks lock").push(sink);
            Ok(StoreMirrorSubscription::noop())
        }
    }

    let (client_io, server_io) = duplex(64 * 1024);
    let repo_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        let mut tx = 1u64;
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            tx += 1;
            let data = match env.request {
                // The plaintext Today workspace has no stored history yet; DocBridge reads of the
                // encrypted workspace get opaque bytes it must forward untouched.
                ClientRequest::LoroExportRaw { namespace, .. } if namespace == "ws-m1b-today" => {
                    RpcResult::RawBytes {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(1),
                        bytes_b64: String::new(),
                    }
                }
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    bytes_b64: base64::engine::general_purpose::STANDARD.encode([0xAA, 0xBB, 0xCC]),
                },
                ClientRequest::FlockSubscribeChanges { .. }
                | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                    sub_id: tx,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    snapshot: WireValue::default(),
                },
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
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

    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(dir.path().join("notes.txt"), b"local note content").expect("write notes.txt");
    let sock_path = dir.path().join("run").join("assembled.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));

    let workspace_id = WorkspaceId("ws-m1b-t10".to_string());
    let machine_id = MachineId("machine-m1b-1".to_string());
    let hub = LoroEngineHub::open_dir(dir.path(), machine_id.clone()).expect("open hub");
    let genesis = [0x11u8; 32];
    hub.configure_workspace_e2ee(&workspace_id, genesis, [0x09u8; 32], &[])
        .expect("configure workspace e2ee");

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    let profile = ProtocolProfile::lody_v1();
    let owner_seed = [0x01u8; 32];
    let enc_seed = [0x41u8; 32];
    let tr_seed = [0x81u8; 32];
    let ctrl_pk = derive_control_public_key(&owner_seed, &profile);
    let dev_p384 = derive_device_p384_key(&owner_seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let owner_device_id =
        derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);
    let owner_membership_id = hex::encode([0x22u8; 16]);
    let generation = hex::encode([0xAAu8; 32]);
    let ledger_position = 7u64;
    let ledger_head = [0x77u8; 32];

    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: workspace_id.clone(),
        genesis,
        owner_membership_id: owner_membership_id.clone(),
        generation: generation.clone(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.upsert_device(
        workspace_id.clone(),
        E2eeLedgerDeviceRecord {
            device_id: owner_device_id,
            membership_id: owner_membership_id,
            user_id: UserId("u_owner".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: dev_p384.public_key().to_vec(),
        },
    );
    trust.insert_ledger_head(workspace_id.clone(), ledger_position, ledger_head);
    let recipient_seed = [0x55u8; 32];
    let recipient =
        RpcSecretRecipientV2::from_seed_and_key_id(recipient_seed, "rpc-key-v2-1".to_string())
            .expect("create recipient");
    trust.insert_rpc_secret_seed(
        workspace_id.clone(),
        recipient.public_key().key_id.clone(),
        Zeroizing::new(recipient_seed),
    );

    let sorbet = Arc::new(TestSorbetControl::default());

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let mut daemon_cfg =
        DaemonSubsystemConfig::new(dir.path().to_path_buf(), clock.clone(), ids.clone());
    daemon_cfg.use_storage_lease = false;
    daemon_cfg.in_memory_hub = Some(Arc::clone(&hub));
    daemon_cfg.sorbet_control = Some(Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>);
    daemon_cfg.e2ee_trust =
        Some(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);
    daemon_cfg.mirror_workspaces = vec![workspace_id.clone()];

    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-m1b-secret".to_string(),
        None,
        clock.clone(),
        ids.clone(),
    );
    cfg.repo_client = Some(repo_client);
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config = daemon_cfg;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects and verifies initial agentSubsystem is disabled (`Run local agent` off).
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-m1b-secret",
        None,
        "electron-main",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_AGENT_SUBSYSTEM_STATUS,
        Some(json!({})),
    ))
    .await;
    let init_sub_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("status resp");
    let init_sub: AgentSubsystemStatusResult =
        serde_json::from_value(init_sub_resp.result.expect("status result")).expect("decode");
    assert!(!init_sub.enabled);
    assert_eq!(init_sub.state, "stopped");
    assert!(!init_sub.e2ee_gateway_active);

    // Start client_port (`LodyClientRuntime`) and mint UiClient & AgentRunner tokens.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_DAEMON_START,
        Some(
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: true,
                ..Default::default()
            })
            .expect("ser"),
        ),
    ))
    .await;
    let _ = host.recv_text_json().await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("main".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let ui_mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("ui mint")
            .result
            .expect("ui mint result"),
    )
    .expect("decode ui mint");

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(4),
        METHOD_RUNNER_MINT_TOKEN,
        Some(
            serde_json::to_value(RunnerMintTokenParams {
                workspace_id: Some(workspace_id.0.clone()),
                session_id: Some("sess-m1b".to_string()),
                turn_id: Some("turn-m1b".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let runner_mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("runner mint")
            .result
            .expect("runner mint result"),
    )
    .expect("decode runner mint");

    // 2. Connect UiClient & AgentRunner.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &ui_mint.ui_token,
        None,
        "ui-1",
    )
    .await;

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &runner_mint.runner_token,
        runner_mint.invocation_token.as_deref(),
        "runner-1",
    )
    .await;

    // 3. UiClient and AgentRunner MUST get -32002 FORBIDDEN on agentSubsystem/enable|disable|status.
    for method in [
        METHOD_AGENT_SUBSYSTEM_ENABLE,
        METHOD_AGENT_SUBSYSTEM_DISABLE,
        METHOD_AGENT_SUBSYSTEM_STATUS,
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            method,
            Some(json!({})),
        ))
        .await;
        let ui_err: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("ui err");
        assert_eq!(
            ui_err.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "UiClient calling {method} must return -32002 FORBIDDEN"
        );

        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(11),
                method,
                Some(json!({})),
            ))
            .await;
        let run_err: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("runner err");
        assert_eq!(
            run_err.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "AgentRunner calling {method} must return -32002 FORBIDDEN"
        );
    }

    // 4. While agentSubsystem is disabled, ALL AgentRunner methods fail-closed with -32005 UNAVAILABLE.
    for (idx, (method, params)) in [
        ("mcp/initialize", json!({})),
        (METHOD_MCP_LIST_TOOLS, json!({})),
        (
            METHOD_MACHINE_RPC,
            json!({ "method": "machine/ping", "params": { "requestId": "p1" } }),
        ),
        (
            METHOD_FILE_RESOLVE_LOCAL,
            json!({ "workspaceId": workspace_id.0, "sessionId": "sess-m1b", "path": "notes.txt" }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(20 + idx as i64),
                method,
                Some(params),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("unavail resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::UNAVAILABLE),
            "AgentRunner '{method}' must return -32005 UNAVAILABLE when disabled"
        );
    }

    // 5. While agentSubsystem is disabled, DesktopWindow (`desktopWorkspace`) works uninterrupted!
    let today_ws = WorkspaceId("ws-m1b-today".to_string());
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(workspace_id.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin main ws");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(workspace_id.clone()),
            payload: json!({}),
        })
        .await
        .expect("set active");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(today_ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin today ws");

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(31),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "available".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": today_ws.0 }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let dw_avail: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("dw avail");
    assert!(
        dw_avail.error.is_none(),
        "dw avail err: {:?}",
        dw_avail.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(32),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": today_ws.0,
                        "docId": "today-u1-2026-12-11",
                        "observationId": "22222222-2222-4222-8222-222222222222"
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut got_dw_snapshot = false;
    let mut got_dw_open = false;
    while !got_dw_snapshot || !got_dw_open {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                let bytes_b64 = val["params"]["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .expect("doc bytes");
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(bytes_b64)
                    .expect("decode doc bytes");
                let _ = raw;
                assert_eq!(val["params"]["payload"]["event"]["kind"], json!("snapshot"));
                got_dw_snapshot = true;
            }
            continue;
        }
        let resp: JsonRpcResponse = serde_json::from_value(val).expect("openDoc resp");
        assert!(resp.error.is_none(), "openDoc err: {:?}", resp.error);
        got_dw_open = true;
    }

    // 6. DesktopHost enables agentSubsystem -> starts DaemonRuntime + T10 gateway + Sorbet mirror.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(40),
        METHOD_AGENT_SUBSYSTEM_ENABLE,
        Some(json!({})),
    ))
    .await;
    let enable_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("enable resp");
    assert!(
        enable_resp.error.is_none(),
        "enable err: {:?}",
        enable_resp.error
    );
    let enabled_st: AgentSubsystemStatusResult =
        serde_json::from_value(enable_resp.result.expect("enable result")).expect("decode");
    assert!(enabled_st.enabled);
    assert_eq!(enabled_st.state, "running");
    assert!(enabled_st.sorbet_mirror_active);
    assert!(enabled_st.e2ee_gateway_active);

    // 7. AgentRunner now succeeds on allowed runner/session/machine/MCP/preview calls!
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(41),
            METHOD_MACHINE_RPC,
            Some(
                serde_json::to_value(MachineRpcParams {
                    machine_id: Some(machine_id.0.clone()),
                    workspace_id: Some(workspace_id.0.clone()),
                    session_id: Some("sess-m1b".to_string()),
                    turn_id: Some("turn-m1b".to_string()),
                    method: "machine/ping".to_string(),
                    params: json!({ "requestId": "ping-m1b" }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let ping_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("ping resp");
    assert!(ping_resp.error.is_none(), "ping err: {:?}", ping_resp.error);
    let ping_res = ping_resp.result.as_ref().expect("res");
    assert_eq!(ping_res["data"]["machineId"], json!(machine_id.0));
    assert_eq!(ping_res["data"]["type"], json!("machine/ping_response"));
    assert_eq!(ping_res["data"]["success"], json!(true));

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(42),
            METHOD_MCP_LIST_TOOLS,
            Some(json!({ "workspaceId": workspace_id.0, "sessionId": "sess-m1b" })),
        ))
        .await;
    let list_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("list resp");
    assert!(list_resp.error.is_none());

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(43),
            METHOD_FILE_RESOLVE_LOCAL,
            Some(
                serde_json::to_value(FileResolveLocalParams {
                    workspace_id: workspace_id.0.clone(),
                    session_id: "sess-m1b".to_string(),
                    path: "notes.txt".to_string(),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let file_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("file resp");
    assert!(file_resp.error.is_none());
    assert_eq!(file_resp.result.expect("res")["exists"], json!(true));

    // 8. Verify live T10 E2eeRemoteRpcGateway + rpc-secret v2 unseal inside AppServerState!
    // Save cfg-sorbet-1 into the encrypted workspace's private machine Agent store.
    let saved_sorbet = hub
        .control_machine_agents(
            &workspace_id,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000901",
                "expectedRevision": null,
                "_now": 1_000,
                "config": {
                    "id": "cfg-sorbet-1",
                    "machineId": machine_id.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                    "env": {},
                },
            }),
        )
        .expect("seed cfg-sorbet-1 in private store");
    assert_eq!(saved_sorbet["ok"], json!(true), "{saved_sorbet}");

    let req_id = "req-m1b-sorbet-1";
    let method = "sorbet/providers-create";
    let secret_ctx =
        sorbet_rpc_secret_context(&workspace_id.0, &machine_id.0, method, req_id).expect("ctx");
    let api_key_env =
        encrypt_rpc_secret_v2(recipient.public_key(), "sk-ant-m1b-secret-42", &secret_ctx)
            .expect("encrypt secret");
    let sorbet_params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "M1b Gateway",
            "protocol": "openai-responses",
            "baseUrl": "http://127.0.0.1:4000/v1",
            "models": [{ "id": "gpt-5", "name": "GPT-5" }]
        },
        "apiKey": api_key_env,
    });
    let digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": sorbet_params,
    }))
    .expect("digest");
    let intent = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: machine_id.0.clone(),
        scope: machine_id.0.clone(),
        message_id: req_id.to_string(),
        content_digest: digest,
        ledger_position,
        ledger_head,
    }
    .sign_record_with_device_seed(&owner_seed, owner_device_id, &profile)
    .expect("sign intent")
    .encode_base64url()
    .expect("encode intent");

    let sorbet_out = state
        .agent_subsystem
        .execute_remote_e2ee_rpc(RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.to_string(),
            params: sorbet_params,
            requester_device_id_hex: hex::encode(owner_device_id),
            e2ee_intent: Some(intent),
        })
        .await
        .expect("sorbet/providers-create via AppServerState DaemonRuntime");
    assert_eq!(sorbet_out["type"], json!("sorbet/providers-create"));
    assert_eq!(sorbet_out["provider"]["name"], json!("M1b Gateway"));
    let recorded = sorbet.commands.lock().expect("cmd lock").clone();
    assert!(matches!(
        recorded.last(),
        Some(SorbetControlCommand::ProvidersCreate { provider })
            if provider.name == "M1b Gateway"
    ));

    // Verify DaemonStoreMirrorSink wrote sanitized sorbetStore without secrets to Machine Flock.
    let exported = hub
        .export_room_delta(
            &workspace_id,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
            },
            None,
        )
        .expect("export mf");
    let serialized_mf = serde_json::to_string(&exported).expect("ser mf");
    assert!(!serialized_mf.contains("sk-ant-m1b-secret-42"));

    // 9. DesktopHost disables agentSubsystem in-place -> AgentRunner fails closed (-32005), UiClient unaffected!
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(50),
        METHOD_AGENT_SUBSYSTEM_DISABLE,
        Some(json!({})),
    ))
    .await;
    let disable_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("disable resp");
    let disabled_st: AgentSubsystemStatusResult =
        serde_json::from_value(disable_resp.result.expect("disable result")).expect("decode");
    assert!(!disabled_st.enabled);
    assert_eq!(disabled_st.state, "stopped");
    assert!(!disabled_st.e2ee_gateway_active);

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(51),
            METHOD_MCP_LIST_TOOLS,
            Some(json!({})),
        ))
        .await;
    let runner_after_disable: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("after disable");
    assert_eq!(
        runner_after_disable.error.as_ref().map(|e| e.code),
        Some(error_codes::UNAVAILABLE)
    );

    // UiClient desktopWorkspace continues uninterrupted after agentSubsystem disable!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(52),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": today_ws.0,
                        "docId": "today-u1-2026-12-11",
                        "observationId": "33333333-3333-4333-8333-333333333333",
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut got_bin = false;
    let mut got_ok = false;
    while !got_bin || !got_ok {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                let bytes_b64 = val["params"]["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .expect("doc bytes");
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(bytes_b64)
                    .expect("decode doc bytes");
                let _ = raw;
                assert_eq!(val["params"]["payload"]["event"]["kind"], json!("snapshot"));
                got_bin = true;
            }
            continue;
        }
        let r: JsonRpcResponse = serde_json::from_value(val).expect("json");
        assert!(
            r.error.is_none(),
            "openDoc after disable failed: {:?}",
            r.error
        );
        got_ok = true;
    }

    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    repo_task.abort();
}

#[tokio::test]
async fn ui_client_18b_pipe_drives_real_loro_e2ee_runtime_with_reverse_kek_rpc() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use lody_app_protocol::ClientReplyDto;
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
        LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        CapabilitySet, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId,
        PlatformCapability, PortResult, StreamsSyncToken, UserId,
    };
    use loro_e2ee::{MemE2eeStore, SimControlCloud};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, KEYRING_SECRET_FRAME_TAG, RpcResult,
        ServerMessage, TxId, WireValue, decode_json_body, decode_keyring_secret_frame,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::duplex;

    struct E2eeTestAuth;
    #[async_trait::async_trait]
    impl AuthAndAccessPort for E2eeTestAuth {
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
            Ok(Some(UserId("user-e2ee-1".to_string())))
        }
    }

    struct E2eeTestStreams;
    #[async_trait::async_trait]
    impl StreamsTokenPort for E2eeTestStreams {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: "streams-tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: 1_760_000_060_000,
            })
        }
    }

    struct E2eeTestControl {
        relays: IrohRelaySet,
    }
    #[async_trait::async_trait]
    impl E2eeControlPort for E2eeTestControl {
        async fn mint_encrypted_content_token(
            &self,
            workspace_id: &WorkspaceId,
            credential: &str,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: format!("enc-tok:{}:{credential}", workspace_id.0),
                sync_url: "https://streams.invalid".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: 1_760_000_120_000,
            })
        }
        fn iroh_relays(&self) -> Option<&IrohRelaySet> {
            Some(&self.relays)
        }
    }

    struct E2eeTestBackend {
        profile: ServerProfile,
        auth: E2eeTestAuth,
        streams: E2eeTestStreams,
        e2ee: E2eeTestControl,
    }
    impl LodyControlBackend for E2eeTestBackend {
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

    let (client_io, server_io) = duplex(256 * 1024);
    let repo_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        let mut tx = 1u64;
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                let Ok((k_env, _secret)) = decode_keyring_secret_frame(&body) else {
                    continue;
                };
                tx += 1;
                let reply = ServerMessage::Ok {
                    req_id: k_env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        receiving_held: false,
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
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
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
                    bytes_b64: BASE64_STANDARD.encode([0x11, 0x22, 0x33]),
                },
                ClientRequest::FlockSubscribeChanges { .. }
                | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                    sub_id: tx,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    snapshot: WireValue::default(),
                },
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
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

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("e2ee-real.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let cloud = Arc::new(SimControlCloud::new(
        loro_e2ee::loro_e2ee_core::ProtocolProfile::lody_v1(),
    ));
    let mem_store = Arc::new(MemE2eeStore::new());
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let backend = Arc::new(E2eeTestBackend {
        profile: ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-e2ee-m1b".to_string(),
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
        auth: E2eeTestAuth,
        streams: E2eeTestStreams,
        e2ee: E2eeTestControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
        },
    });

    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-e2ee-sec".to_string(),
        None,
        clock.clone(),
        ids.clone(),
    );
    cfg.repo_client = Some(repo_client);
    cfg.control_backend = Some(backend);
    cfg.e2ee_store = Some(mem_store);
    cfg.e2ee_blind_backend = Some(Arc::clone(&cloud) as Arc<dyn loro_e2ee::E2eeBackend>);
    cfg.initial_agent_subsystem_enabled = false;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects, starts runtime, mints ui_token, then enters reverse-RPC custody loop.
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-e2ee-sec",
        None,
        "desktop-host-custody",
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
                window_label: Some("e2ee-window".to_string()),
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

    let wrap_calls = Arc::new(AtomicUsize::new(0));
    let unwrap_calls = Arc::new(AtomicUsize::new(0));
    let seen_plain_keks = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let wrap_calls_bg = Arc::clone(&wrap_calls);
    let unwrap_calls_bg = Arc::clone(&unwrap_calls);
    let seen_keks_bg = Arc::clone(&seen_plain_keks);

    let host_responder = tokio::spawn(async move {
        let mut stored_by_wrapped: BTreeMap<String, String> = BTreeMap::new();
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
                    wrap_calls_bg.fetch_add(1, Ordering::SeqCst);
                    seen_keks_bg
                        .lock()
                        .expect("kek log")
                        .push(params.plaintext_kek_b64.clone());
                    let raw = BASE64_STANDARD
                        .decode(params.plaintext_kek_b64.as_bytes())
                        .expect("decode plain kek");
                    let mut wrapped = vec![0x5Au8];
                    wrapped.extend_from_slice(&raw);
                    let wrapped_b64 = BASE64_STANDARD.encode(&wrapped);
                    stored_by_wrapped.insert(wrapped_b64.clone(), params.plaintext_kek_b64);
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
                        serde_json::from_value(req.params.unwrap_or_default()).expect("unwrap p");
                    unwrap_calls_bg.fetch_add(1, Ordering::SeqCst);
                    match params.wrapped_kek_b64 {
                        Some(w) => match stored_by_wrapped.get(&w) {
                            Some(plain_b64) => {
                                JsonRpcResponse::ok(req.id, json!({ "plaintextKekB64": plain_b64 }))
                            }
                            None => JsonRpcResponse::err(
                                req.id,
                                error_codes::FORBIDDEN,
                                "unknown wrapped kek",
                                None,
                            ),
                        },
                        None => JsonRpcResponse::err(
                            req.id,
                            error_codes::METHOD_NOT_FOUND,
                            "not found",
                            Some(json!({ "code": "not_found" })),
                        ),
                    }
                }
                METHOD_HOST_PASSKEY_ASSERT => {
                    let params: HostPasskeyAssertParams =
                        serde_json::from_value(req.params.unwrap_or_default()).expect("pk p");
                    JsonRpcResponse::ok(req.id, json!({ "assertionB64": params.challenge_b64 }))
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

    // 2. UiClient connects over 18B pipe and receives E2EE push via desktop-workspace/event.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-e2ee",
    )
    .await;

    let ws = WorkspaceId("ws-e2ee-real".to_string());

    async fn ui_exec(
        ui: &mut RawPipeClient,
        id: i64,
        command: ClientCommandDto,
        seen_events: &mut Vec<Value>,
    ) -> JsonRpcResponse {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_CLIENT_EXECUTE,
            Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
        ))
        .await;
        loop {
            let val = ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
                seen_events.push(val["params"].clone());
                continue;
            }
            return serde_json::from_value(val).expect("resp");
        }
    }

    let mut events = Vec::new();

    // Step A: desktop_status before creation -> fail closed with e2ee_missing-binding (-32008).
    let st_resp = ui_exec(
        &mut ui,
        10,
        ClientCommandDto::E2ee {
            action: "desktop_status".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert_eq!(
        st_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_FOUND),
        "expected NOT_FOUND before creation, got: {:?}",
        st_resp.error
    );

    // Step B: desktop_prepare_creation + desktop_record_created -> triggers host/kek-wrap, zero raw KEK leaked!
    let prep_resp = ui_exec(
        &mut ui,
        11,
        ClientCommandDto::E2ee {
            action: "desktop_prepare_creation".to_string(),
            workspace_id: ws.clone(),
            payload: json!({
                "accountId": "user-e2ee-1",
                "requestId": "req-e2ee-real-01",
                "name": "Real Vault",
                "slug": ws.0,
            }),
        },
        &mut events,
    )
    .await;
    assert!(prep_resp.error.is_none(), "prep err: {:?}", prep_resp.error);
    let ClientReplyDto::Json {
        data: prep_data, ..
    } = serde_json::from_value::<lody_app_protocol::ClientExecuteResult>(
        prep_resp.result.expect("prep"),
    )
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    let genesis_hash_hex = prep_data["genesisHashHex"]
        .as_str()
        .expect("genesisHashHex")
        .to_string();
    let genesis_rec_hex = prep_data["genesisRecordHex"]
        .as_str()
        .expect("genesisRecordHex");
    let decode_hex_bytes = |s: &str| -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex byte"))
            .collect()
    };
    let gid: [u8; 32] = decode_hex_bytes(&genesis_hash_hex)
        .try_into()
        .expect("32-byte gid");
    let genesis_rec = decode_hex_bytes(genesis_rec_hex);
    loro_e2ee::E2eeBackend::append_ledger_event(cloud.as_ref(), &gid, 0, genesis_rec)
        .await
        .expect("append genesis event to sim cloud");

    let create_resp = ui_exec(
        &mut ui,
        12,
        ClientCommandDto::E2ee {
            action: "desktop_record_created".to_string(),
            workspace_id: ws.clone(),
            payload: json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hash_hex,
                "requestId": "req-e2ee-real-01",
            }),
        },
        &mut events,
    )
    .await;
    assert!(
        create_resp.error.is_none(),
        "desktop_record_created err: {:?}",
        create_resp.error
    );
    let create_raw_json = serde_json::to_string(&create_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(
            !create_raw_json.contains(plain_kek),
            "UiClient reply leaked raw KEK!"
        );
    }
    let open_after_create = ui_exec(
        &mut ui,
        13,
        ClientCommandDto::E2ee {
            action: "desktop_open".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        open_after_create.error.is_none(),
        "desktop_open err: {:?}",
        open_after_create.error
    );
    let st_after_create = ui_exec(
        &mut ui,
        140,
        ClientCommandDto::E2ee {
            action: "desktop_status".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        st_after_create.error.is_none(),
        "desktop_status err: {:?}",
        st_after_create.error
    );
    let ClientReplyDto::Json {
        data: create_data, ..
    } = serde_json::from_value::<lody_app_protocol::ClientExecuteResult>(
        st_after_create.result.expect("status"),
    )
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    assert_eq!(create_data["hasCurrentKey"], json!(true));
    assert!(create_data["writeEpoch"].is_number());
    assert!(wrap_calls.load(Ordering::SeqCst) >= 1);

    // Step C: desktop_close + desktop_open -> triggers DesktopHost host/kek-unwrap reverse RPC!
    let close_resp = ui_exec(
        &mut ui,
        14,
        ClientCommandDto::E2ee {
            action: "desktop_close".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        close_resp.error.is_none(),
        "desktop_close err: {:?}",
        close_resp.error
    );

    let open_resp = ui_exec(
        &mut ui,
        16,
        ClientCommandDto::E2ee {
            action: "desktop_open".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        open_resp.error.is_none(),
        "desktop_open err: {:?}",
        open_resp.error
    );
    let open_json = serde_json::to_string(&open_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(
            !open_json.contains(plain_kek),
            "desktop_open leaked raw KEK!"
        );
    }
    assert!(unwrap_calls.load(Ordering::SeqCst) >= 1);

    // Step D: zero-key guard rejects read_kek/unwrap_kek/rewrap_kek with -32002 FORBIDDEN.
    for (req_id, forbidden_action) in [(17, "rewrap_kek"), (18, "read_kek"), (19, "unwrap_kek")] {
        let leak_resp = ui_exec(
            &mut ui,
            req_id,
            ClientCommandDto::E2ee {
                action: forbidden_action.to_string(),
                workspace_id: ws.clone(),
                payload: json!({}),
            },
            &mut events,
        )
        .await;
        assert_eq!(
            leak_resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "expected FORBIDDEN for UiClient '{forbidden_action}'"
        );
    }

    // Step E: unlocked desktopWorkspace works seamlessly and pushes E2EE events over desktop-workspace/event!
    let avail_ok = ui_exec(
        &mut ui,
        20,
        ClientCommandDto::Extended {
            namespace: "desktopWorkspace".to_string(),
            action: "available".to_string(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0 }),
        },
        &mut events,
    )
    .await;
    assert!(
        avail_ok.error.is_none(),
        "unlocked available err: {:?}",
        avail_ok.error
    );

    // Steady-state unlocked open + refresh (never held) must succeed without pushing spurious
    // sealingHeld(false) events that would re-trigger the renderer's refresh loop.
    let refresh_ok = ui_exec(
        &mut ui,
        21,
        ClientCommandDto::E2ee {
            action: "desktop_refresh".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        refresh_ok.error.is_none(),
        "desktop_refresh err: {:?}",
        refresh_ok.error
    );
    assert!(
        !events.iter().any(|e| {
            e.get("channel").and_then(Value::as_str) == Some("e2ee")
                && e["payload"]["workspaceId"] == json!(ws.0)
                && e["payload"]["kind"] == json!("sealingHeld")
        }),
        "steady-state unlocked workspace must not push spurious sealingHeld events, got {events:?}"
    );

    host_responder.abort();
    server.shutdown().await;
    repo_task.abort();
}

#[cfg(feature = "desktop-next")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn next_status_only_reports_the_attached_local_window_and_rechecks_ownership() {
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_env::{HostEnv, keys};

    async fn request(
        ui: &mut RawPipeClient,
        id: i64,
        version: u32,
        action: &str,
        payload: Value,
    ) -> Value {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_CLIENT_EXECUTE,
            Some(json!({"command": {
                "domain": "extended", "namespace": "desktopWorkspace", "schema_version": version,
                "action": action, "payload": payload
            }})),
        ))
        .await;
        loop {
            let msg = ui.recv_text_json().await;
            if msg["method"] == METHOD_DESKTOP_WORKSPACE_EVENT
                || msg["method"] == lody_app_protocol::METHOD_SCOPE_INVALIDATED
            {
                continue;
            }
            assert_eq!(msg["id"], id);
            return msg;
        }
    }

    async fn rpc(ui: &mut RawPipeClient, id: i64, method: &str, params: Value) -> Value {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(id),
            method,
            Some(params),
        ))
        .await;
        loop {
            let msg = ui.recv_text_json().await;
            if msg["id"].is_null() {
                continue;
            }
            assert_eq!(msg["id"], id);
            return msg;
        }
    }

    let tmp = tempfile::tempdir().expect("isolated home");
    let dir = tmp.path().join("d");
    let env = HostEnv::from_lookup(|key| match key {
        keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
        keys::LODY_DATA_DIR => Some(dir.to_string_lossy().into_owned()),
        keys::LODY_PLATFORM => Some("local".to_owned()),
        keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
        keys::USER => Some("tester".to_owned()),
        _ => None,
    })
    .expect("host env");
    let mut cfg = AppServerAssemblyConfig::new(
        dir.clone(),
        "host-next-status".to_owned(),
        None,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
        Arc::new(SequentialIdGenerator::new(1)),
    );
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = build_assembled_server_state(cfg).await.expect("assemble");
    let identity = dir.join("local-identity.json");
    fs::write(&identity, br#"{"userId":"local:owner"}"#).expect("local owner");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_status","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("local catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start client");
    let socket = tmp.path().join("s");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("start server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = RawPipeClient::connect(&socket).await;
    pipe_handshake(&mut ui, ClientRole::UiClient, &token, None, "status").await;
    let runtime_query = |ws: &str| {
        json!({
            "query": { "kind": "runtimeState", "workspaceId": ws },
            "window": { "at": "tail", "rows": 1, "bytes": 4096 }
        })
    };
    for (id, version, action) in [
        (20, 2, "nextAttach"),
        (21, 1, "nextUnknownStop"),
        (30, 1, "nextAttach"),
        (31, 1, "nextCall"),
        (32, 1, "nextReady"),
        (33, 1, "nextAck"),
        (34, 1, "nextClose"),
        (35, 1, "nextStop"),
        (36, 1, "nextLookup"),
        (37, 1, "nextStatus"),
        (38, 1, "nextManage"),
        (39, 1, "nextBlocks"),
        (40, 1, "nextBody"),
    ] {
        let msg = request(&mut ui, id, version, action, json!({})).await;
        assert_eq!(msg["error"]["code"], error_codes::FORBIDDEN, "{msg}");
    }
    let before_attach = rpc(
        &mut ui,
        2,
        lody_app_protocol::METHOD_VIEW_READ,
        runtime_query("lw_status"),
    )
    .await;
    assert_eq!(
        before_attach["error"]["data"]["code"], "closed",
        "{before_attach}"
    );
    let grant_msg = rpc(
        &mut ui,
        3,
        lody_app_protocol::METHOD_WORKSPACE_ATTACH,
        json!({}),
    )
    .await;
    assert!(grant_msg["error"].is_null(), "{grant_msg}");
    let grant = &grant_msg["result"];
    assert_eq!(grant["workspaceId"], "lw_status", "{grant}");
    assert_eq!(grant["capabilities"]["turnStop"], true);
    assert_eq!(grant["capabilities"]["inputSubmit"], true);
    assert_eq!(grant["capabilities"]["inputReceipt"], true);
    let foreign_target = json!({
        "workspaceId":"lw_status","sessionId":"s1","machineId":"other"
    });
    let stop = json!({"target":foreign_target,"expectedTurnId":"observed"});
    let lookup = json!({
        "query":{"kind":"inputReceipt","target":foreign_target,"inputId":"original"}
    });
    for (id, method, params) in [
        (22, lody_app_protocol::METHOD_TURN_STOP, stop),
        (23, lody_app_protocol::METHOD_VIEW_READ, lookup),
    ] {
        let msg = rpc(&mut ui, id, method, params).await;
        assert_eq!(msg["error"]["code"], error_codes::UNAUTHORIZED, "{msg}");
        assert_eq!(msg["error"]["data"]["code"], "unauthorized", "{msg}");
    }
    let target = json!({
        "workspaceId":"lw_status","sessionId":"s1","machineId":grant["machineId"]
    });
    let stop = json!({"target":target,"expectedTurnId":" "});
    let lookup = json!({"query":{"kind":"inputReceipt","target":target,"inputId":""}});
    for (id, method, params) in [
        (24, lody_app_protocol::METHOD_TURN_STOP, stop),
        (25, lody_app_protocol::METHOD_VIEW_READ, lookup),
    ] {
        let msg = rpc(&mut ui, id, method, params).await;
        assert_eq!(msg["error"]["code"], error_codes::INVALID_PARAMS, "{msg}");
        assert_eq!(msg["error"]["data"]["code"], "invalidRequest", "{msg}");
    }
    let foreign = rpc(
        &mut ui,
        4,
        lody_app_protocol::METHOD_VIEW_READ,
        runtime_query("lw_other"),
    )
    .await;
    assert_eq!(
        foreign["error"]["code"],
        error_codes::UNAUTHORIZED,
        "{foreign}"
    );
    assert_eq!(
        foreign["error"]["data"]["code"], "unauthorized",
        "{foreign}"
    );
    let forged = rpc(
        &mut ui,
        5,
        lody_app_protocol::METHOD_VIEW_READ,
        json!({
            "query": { "kind": "runtimeState", "workspaceId": "lw_status", "machineId": "other" },
            "window": { "at": "tail", "rows": 1, "bytes": 4096 }
        }),
    )
    .await;
    assert_eq!(
        forged["error"]["code"],
        error_codes::INVALID_PARAMS,
        "{forged}"
    );
    // The full host reply includes machine identity and aggregate turn counts.
    // Even a valid UiClient receives only this local projection.
    state.agent_subsystem.set_test_active_agent_turns(7);
    let running = rpc(
        &mut ui,
        6,
        lody_app_protocol::METHOD_VIEW_READ,
        runtime_query("lw_status"),
    )
    .await;
    assert!(running["error"].is_null(), "{running}");
    assert_eq!(
        running["result"]["page"]["items"][0]["detail"],
        json!({
            "kind": "runtimeState",
            "state": {
                "access": "owner", "meta": "ready", "permissions": "readWrite",
                "cloud": "notApplicable", "agent": "running"
            }
        }),
        "{running}"
    );
    state.agent_subsystem.set_test_active_agent_turns(0);
    fs::write(identity, br#"{"userId":"local:other"}"#).expect("change local owner");
    let revoked = rpc(
        &mut ui,
        7,
        lody_app_protocol::METHOD_VIEW_READ,
        runtime_query("lw_status"),
    )
    .await;
    assert_eq!(
        revoked["error"]["code"],
        error_codes::UNAUTHORIZED,
        "{revoked}"
    );
    assert_eq!(
        revoked["error"]["data"]["code"], "unauthorized",
        "{revoked}"
    );
    let after_revoke = rpc(
        &mut ui,
        8,
        lody_app_protocol::METHOD_VIEW_READ,
        runtime_query("lw_status"),
    )
    .await;
    assert_eq!(
        after_revoke["error"]["data"]["code"], "closed",
        "{after_revoke}"
    );
    ui.send_close().await;
    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[cfg(feature = "desktop-next")]
#[path = "assembled_stack_roost_page.rs"]
mod next_roost_page;
