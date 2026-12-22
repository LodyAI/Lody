use super::*;
use lody_ports::{SequentialIdGenerator, VirtualClock};
use std::sync::atomic::AtomicUsize;

struct BarrierDaemonFactory {
    data_dir: PathBuf,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
    start_calls: AtomicUsize,
    entered_tx: tokio::sync::watch::Sender<bool>,
    release_rx: tokio::sync::watch::Receiver<bool>,
}

#[async_trait]
impl DaemonSubsystemFactory for BarrierDaemonFactory {
    async fn start_daemon(&self) -> PortResult<StartedDaemonSubsystem> {
        self.start_calls.fetch_add(1, Ordering::SeqCst);
        self.entered_tx.send_replace(true);
        let mut rx = self.release_rx.clone();
        rx.wait_for(|released| *released)
            .await
            .expect("release channel open");
        let cfg = DaemonSubsystemConfig::new(
            self.data_dir.clone(),
            Arc::clone(&self.clock),
            Arc::clone(&self.ids),
        );
        LocalDaemonSubsystemFactory::new(cfg).start_daemon().await
    }
}

#[tokio::test]
async fn c05_closed_subsystem_rejects_queued_and_inflight_enable_without_leaking_daemon() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let factory = Arc::new(BarrierDaemonFactory {
        data_dir: dir.path().to_path_buf(),
        clock,
        ids,
        start_calls: AtomicUsize::new(0),
        entered_tx,
        release_rx,
    });
    let controller = Arc::new(AgentSubsystemController::with_factory(
        Arc::clone(&factory) as Arc<dyn DaemonSubsystemFactory>
    ));

    // 1. In-flight enable interrupted by shutdown() shuts down any started runtime and never publishes Enabled.
    let c_enable = Arc::clone(&controller);
    let enable_task = tokio::spawn(async move {
        c_enable
            .enable(AgentSubsystemEnableParams::default(), 1)
            .await
    });
    entered_rx
        .wait_for(|entered| *entered)
        .await
        .expect("entered start_daemon");

    let c_shut = Arc::clone(&controller);
    let shut_task = tokio::spawn(async move {
        c_shut.shutdown().await;
    });
    tokio::task::yield_now().await;

    // Release start_daemon so in-flight enable completes its factory call after shutdown flagged closed.
    release_tx.send_replace(true);
    let enable_res = enable_task.await.expect("enable join");
    assert_eq!(
        enable_res
            .expect_err("enable during shutdown must fail")
            .kind,
        PortErrorKind::Unavailable
    );
    shut_task.await.expect("shutdown join");
    assert!(controller.active_runtime().is_none());
    assert_eq!(factory.start_calls.load(Ordering::SeqCst), 1);

    // 2. Subsequent enable after shutdown fails fast without invoking start_daemon again.
    let post_shut = controller
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect_err("post-shutdown enable must reject");
    assert_eq!(post_shut.kind, PortErrorKind::Unavailable);
    assert_eq!(factory.start_calls.load(Ordering::SeqCst), 1);
    assert!(controller.active_runtime().is_none());
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn connected_assembly_wires_convex_e2ee_backend_factory_for_cloud_profile() {
    use lody_core::{BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc};
    use lody_ports::CapabilitySet;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");

    let server_task = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0u8; 4096];
            drop(stream.read(&mut buf).await);
            let body = r#"{"status":"success","value":[]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            drop(stream.write_all(resp.as_bytes()).await);
        }
    });

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let profile = ServerProfile {
        server_id: ServerId("test-connected-e2ee".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-connected-e2ee".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin,
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-connected-test".to_string(),
        None,
        clock,
        ids,
    );
    let start_profile = profile.clone();
    cfg.server_profile = Some(profile);
    cfg.bearer_token = Some("bearer-connected-1".to_string());
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config.use_storage_lease = false;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build connected assembled server state");
    state
        .ports
        .client_port
        .start(ClientStartConfig {
            server_profile: start_profile,
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start connected client runtime");
    let reply = state
        .ports
        .client_port
        .execute(ClientCommand::E2ee {
            action: "pair_list_pending".to_string(),
            workspace_id: WorkspaceId("ws-connected-1".to_string()),
            payload: json!({}),
        })
        .await
        .expect("connected pair_list_pending should reach loopback Convex server instead of Unsupported");
    match reply {
        ClientReply::Json { data, .. } => {
            assert_eq!(data["pending"], json!([]));
        }
        ClientReply::Accepted => panic!("expected json reply"),
    }

    server_task.abort();
}

#[cfg(feature = "connected")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connected_runtime_derives_per_workspace_credentials_syncs_envelopes_and_approves_two_workspaces()
 {
    use lody_client::KekCustodyPort;
    use lody_core::{BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc};
    use lody_ports::CapabilitySet;
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{
        decode_device_evidence_key_bundle, hash_record_bytes,
    };
    use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_pairing_request;
    use loro_e2ee::{
        AccountPairingInvitationDto, AccountPairingPublishRequest, AccountPairingSubmitRequest,
        BackendError, DirectKeyringSync, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, MemE2eeStore,
        MemKekCustody, MockE2eeClock, RotationKind, SimControlCloud,
    };
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct TestKekPort {
        blobs: Mutex<HashMap<(String, String), Vec<u8>>>,
    }

    #[async_trait]
    impl KekCustodyPort for TestKekPort {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .blobs
                .lock()
                .get(&(namespace.to_string(), key_id.to_string()))
                .cloned())
        }

        async fn store_kek(
            &self,
            namespace: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<()> {
            self.blobs.lock().insert(
                (namespace.to_string(), key_id.to_string()),
                wrapped_kek.to_vec(),
            );
            Ok(())
        }

        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            self.blobs
                .lock()
                .remove(&(namespace.to_string(), key_id.to_string()));
            Ok(())
        }
    }

    struct TestHostBridge {
        token: String,
        kek: TestKekPort,
    }

    #[async_trait]
    impl ClientHostBridge for TestHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some(self.token.clone()))
        }

        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.kek)
        }
    }

    #[derive(Default)]
    struct LoopbackHub {
        groups: HashMap<String, [u8; 32]>,
        cred_hashes: HashMap<[u8; 32], String>,
        device_ids: HashMap<[u8; 32], [u8; 32]>,
        fetched_creds: Vec<(String, String)>,
        published_creds: Vec<(String, String)>,
    }

    async fn read_http_json(stream: &mut tokio::net::TcpStream) -> Option<Value> {
        let mut raw = Vec::new();
        let mut tmp = [0u8; 2048];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            raw.extend_from_slice(&tmp[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_text = std::str::from_utf8(&raw[..header_end]).ok()?;
        let content_len = header_text
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        while raw.len() < header_end + content_len {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&tmp[..n]);
        }
        serde_json::from_slice(&raw[header_end..header_end + content_len]).ok()
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let cloud_sim = Arc::new(SimControlCloud::default());
    let e2ee_clock = Arc::new(MockE2eeClock::new(1_760_000_000_000));
    let user_id = [0x11u8; 32];
    let member_id = [0x22u8; 16];

    let mut peer_groups = Vec::new();
    for ws in ["ws-alpha", "ws-beta"] {
        let mut cfg = E2eeRuntimeConfig::new(
            "test-connected-multi",
            ws,
            Arc::clone(&cloud_sim) as Arc<dyn E2eeBackend>,
            Arc::new(MemE2eeStore::new()),
            Arc::new(MemKekCustody::new(format!("kek-{ws}"))),
            Arc::new(DirectKeyringSync::new()),
        );
        cfg.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
        let rt = E2eeRuntime::new(cfg);
        let gid = Box::pin(rt.create_group(user_id, member_id))
            .await
            .expect("create peer group");
        peer_groups.push((ws.to_string(), rt, gid));
    }

    let hub_state = Arc::new(AsyncMutex::new(LoopbackHub {
        groups: peer_groups
            .iter()
            .map(|(ws, _, gid)| (ws.clone(), *gid))
            .collect(),
        ..LoopbackHub::default()
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");

    let srv_cloud = Arc::clone(&cloud_sim);
    let srv_state = Arc::clone(&hub_state);
    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let srv_cloud = Arc::clone(&srv_cloud);
            let srv_state = Arc::clone(&srv_state);
            tokio::spawn(async move {
                let Some(body) = read_http_json(&mut stream).await else {
                    return;
                };
                let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                let args = body.get("args").cloned().unwrap_or(Value::Null);

                let reply_val: Value = match path {
                    "e2eeAccountPairing:submit" => {
                        let req: AccountPairingSubmitRequest =
                            serde_json::from_value(args).expect("submit req");
                        let raw_req = loro_e2ee::from_hex(&req.request_hex).expect("req hex");
                        let decoded = decode_pairing_request(&raw_req).expect("decode pairing req");
                        {
                            let mut g = srv_state.lock().await;
                            for row in &decoded.rows {
                                let kb =
                                    decode_device_evidence_key_bundle(&row.possession_evidence)
                                        .expect("decode possession evidence key bundle");
                                let dev_id = kb.device_id(&ProtocolProfile::LODY_V1);
                                g.device_ids.insert(row.genesis, dev_id);
                                g.cred_hashes.insert(
                                    row.genesis,
                                    loro_e2ee::to_lower_hex(&row.credential_hash),
                                );
                            }
                        }
                        let res = srv_cloud.pairing_submit(req).await.expect("submit");
                        serde_json::to_value(res).expect("submit json")
                    }
                    "e2eeAccountPairing:claim" => {
                        let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
                        let res = srv_cloud.pairing_claim(lookup_id).await.expect("claim");
                        serde_json::to_value(res).expect("claim json")
                    }
                    "e2eeWorkspaces:history" => {
                        let ws_id = args
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let from_idx = args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0);
                        let gid = *srv_state
                            .lock()
                            .await
                            .groups
                            .get(ws_id)
                            .expect("known workspace");
                        let all = srv_cloud
                            .fetch_ledger_events(&gid, 0, 128)
                            .await
                            .expect("sim ledger");
                        let total = all.events.len() as u64;
                        let start = (from_idx as usize).min(all.events.len());
                        let slice = &all.events[start..];
                        let records_hex: Vec<String> = slice
                            .iter()
                            .map(|ev| loro_e2ee::to_lower_hex(&ev.signed_event_cbor))
                            .collect();
                        let head_hash = all
                            .events
                            .last()
                            .map(|ev| {
                                let h = hash_record_bytes(
                                    &ev.signed_event_cbor,
                                    &ProtocolProfile::LODY_V1,
                                )
                                .expect("hash");
                                loro_e2ee::to_lower_hex(&h)
                            })
                            .unwrap_or_default();
                        json!({
                            "workspaceId": ws_id,
                            "genesisHash": loro_e2ee::to_lower_hex(&gid),
                            "checkpoint": { "headHash": head_hash, "length": total },
                            "startIndex": start,
                            "recordsHex": records_hex,
                            "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                            "nextCursor": null,
                        })
                    }
                    "e2eeMailbox:fetch" => {
                        let ws_id = args
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let supplied_cred =
                            args.get("credential").and_then(Value::as_str).unwrap_or("");
                        let (gid, expected_hash, dev_id) = {
                            let mut g = srv_state.lock().await;
                            g.fetched_creds
                                .push((ws_id.to_string(), supplied_cred.to_string()));
                            let gid = *g.groups.get(ws_id).expect("ws gid");
                            let h = g.cred_hashes.get(&gid).cloned().expect("cred hash");
                            let d = *g.device_ids.get(&gid).expect("device_id");
                            (gid, h, d)
                        };
                        let cred_raw = loro_e2ee::from_hex(supplied_cred).expect("cred hex");
                        let got_hash = loro_e2ee::to_lower_hex(&Sha256::digest(&cred_raw));
                        assert_eq!(got_hash, expected_hash, "fetch credential hash mismatch");
                        let page = srv_cloud
                            .fetch_envelopes(&gid, &dev_id, None)
                            .await
                            .expect("fetch env");
                        let items: Vec<Value> = page
                            .envelopes
                            .into_iter()
                            .filter(|e| e.epoch == epoch)
                            .map(|e| {
                                let r = envelope_routing(&e.envelope_cbor).expect("routing");
                                json!({
                                    "sender": loro_e2ee::to_lower_hex(&r.sender_device_id),
                                    "frameHex": loro_e2ee::to_lower_hex(&e.envelope_cbor),
                                })
                            })
                            .collect();
                        json!({ "items": items, "next": null })
                    }
                    "e2eeAccountPairing:publish" => {
                        let invs = args
                            .get("invitations")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let mut delivered = Vec::new();
                        let mut g = srv_state.lock().await;
                        for inv in invs {
                            let ws = inv
                                .get("workspaceId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let cred = inv
                                .get("credential")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            delivered.push(ws.clone());
                            g.published_creds.push((ws, cred));
                        }
                        json!({ "status": "published", "deliveredWorkspaces": delivered })
                    }
                    other => panic!("unexpected path in loopback test: {other}"),
                };

                let resp_body =
                    serde_json::to_string(&json!({ "status": "success", "value": reply_val }))
                        .expect("resp json");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let profile = ServerProfile {
        server_id: ServerId("test-connected-multi".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-connected-multi".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin,
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: false,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-connected-test".to_string()))
        .expect("open hub");
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
        token: "bearer-connected-multi".to_string(),
        kek: TestKekPort {
            blobs: Mutex::new(HashMap::new()),
        },
    });
    let e2ee_store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("sqlite"));
    let control_backend: Arc<dyn LodyControlBackend> = Arc::new(
        lody_backend::ConvexControlBackend::from_profile(
            profile.clone(),
            Some("bearer-connected-multi".to_string()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("control backend"),
    );

    let (client_rt, engine) =
        build_connected_client_runtime_with_engine(ConnectedClientRuntimeConfig {
            repo_client,
            control_backend,
            host_bridge,
            e2ee_store,
            e2ee_verifier: None,
            at_rest_keys: None,
            profile: profile.clone(),
            bearer_token: Some("bearer-connected-multi".to_string()),
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
        });

    client_rt
        .start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start connected client runtime");

    for (ws_name, peer_rt, gid) in &peer_groups {
        let ws = WorkspaceId(ws_name.clone());
        let gid_hex = hex::encode(gid);
        let init_reply = client_rt
            .execute(ClientCommand::E2ee {
                action: "pair_initiate".to_string(),
                workspace_id: ws.clone(),
                payload: json!({
                    "genesisHash": gid_hex,
                    "memberId": hex::encode(member_id),
                }),
            })
            .await
            .expect("pair_initiate");
        let pairing_code = match init_reply {
            ClientReply::Json { data, .. } => data["pairingCode"]
                .as_str()
                .expect("pairingCode")
                .to_string(),
            ClientReply::Accepted => panic!("expected json"),
        };

        peer_rt
            .approve_pairing(&pairing_code)
            .await
            .expect("peer approve");
        let ep = Box::pin(peer_rt.rotate_epoch(RotationKind::PublishEpoch))
            .await
            .expect("peer rotate");
        assert_eq!(ep, 1);

        drop(
            client_rt
                .execute(ClientCommand::E2ee {
                    action: "pair_complete".to_string(),
                    workspace_id: ws.clone(),
                    payload: json!({
                        "userId": hex::encode(user_id),
                        "memberId": hex::encode(member_id),
                    }),
                })
                .await
                .expect("pair_complete"),
        );

        let sync_reply = client_rt
            .execute(ClientCommand::E2ee {
                action: "sync_envelopes".to_string(),
                workspace_id: ws,
                payload: json!({}),
            })
            .await
            .expect("sync_envelopes through connected runtime");
        match sync_reply {
            ClientReply::Json { data, .. } => {
                assert_eq!(data["installedEpochs"], json!([1]));
                assert_eq!(data["state"]["phase"], "unlocked");
            }
            ClientReply::Accepted => panic!("expected json"),
        }
    }

    let fetched = hub_state.lock().await.fetched_creds.clone();
    let cred_alpha = fetched
        .iter()
        .find(|(w, _)| w == "ws-alpha")
        .expect("alpha cred")
        .1
        .clone();
    let cred_beta = fetched
        .iter()
        .find(|(w, _)| w == "ws-beta")
        .expect("beta cred")
        .1
        .clone();
    assert_ne!(
        cred_alpha, cred_beta,
        "each workspace must derive distinct credential"
    );

    // Multi-workspace pairing_publish via connected RuntimeDeviceCredentialResolver sends per-workspace credentials.
    let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
        Arc::new(RuntimeDeviceCredentialResolver {
            engine: Arc::downgrade(&engine),
        });
    let publish_backend = lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
        profile,
        "ws-alpha",
        Some("bearer-connected-multi".to_string()),
        resolver,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    )
    .expect("publish backend");

    let multi_req = AccountPairingPublishRequest {
        lookup_id: "lookup-multi-conn".to_string(),
        approval_hex: "aa".repeat(32),
        approval_tag_hex: "bb".repeat(32),
        invitations: vec![
            AccountPairingInvitationDto {
                workspace_id: "ws-alpha".to_string(),
                device_id: None,
                epoch: None,
                genesis_hash: hex::encode(peer_groups[0].2),
                admission_record_hex: None,
                delivery: None,
            },
            AccountPairingInvitationDto {
                workspace_id: "ws-beta".to_string(),
                device_id: None,
                epoch: None,
                genesis_hash: hex::encode(peer_groups[1].2),
                admission_record_hex: None,
                delivery: None,
            },
        ],
    };
    publish_backend
        .pairing_publish(multi_req.clone())
        .await
        .expect("multi-workspace publish");
    let published = hub_state.lock().await.published_creds.clone();
    assert_eq!(
        published,
        vec![
            ("ws-alpha".to_string(), cred_alpha),
            ("ws-beta".to_string(), cred_beta),
        ]
    );

    // Locking ws-beta fails closed instead of leaking or reusing ws-alpha's credential.
    drop(
        client_rt
            .execute(ClientCommand::E2ee {
                action: "lock".to_string(),
                workspace_id: WorkspaceId("ws-beta".to_string()),
                payload: json!({}),
            })
            .await
            .expect("lock ws-beta"),
    );
    assert!(matches!(
        publish_backend.pairing_publish(multi_req).await,
        Err(BackendError::Unauthorized(_))
    ));

    server_task.abort();
}

#[tokio::test]
async fn assembled_server_acquires_storage_lease_before_engine_without_daemon_self_deadlock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let locks_dir = dir.path().join("locks");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&locks_dir).expect("mkdir locks");

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(dir.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-lock-order-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);

    // Must not self-deadlock when outer app-server assembly AND inner LocalDaemonSubsystemFactory
    // both have `use_storage_lease = true`.
    let state = build_assembled_server_state(cfg)
        .await
        .expect("app-server assembly must reuse preacquired storage lease without self-deadlock");
    assert!(state.agent_subsystem.is_enabled());
    assert!(
        data_dir.join("loro").join("files.lock").exists(),
        "LoroEngineHub must hold loro/files.lock under the storage lease"
    );

    // Concurrent OnlineHost and StorageOnly leases must both be rejected while app-server is live.
    let err_online = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::OnlineHost,
        Duration::ZERO,
        clock.as_ref(),
    )
    .err()
    .expect("concurrent online-host lease must conflict");
    assert_eq!(err_online.kind, PortErrorKind::Conflict);

    let err_oneshot = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::ZERO,
        clock.as_ref(),
    )
    .err()
    .expect("concurrent storage-only lease must conflict");
    assert_eq!(err_oneshot.kind, PortErrorKind::Conflict);

    // Disabling agentSubsystem keeps the outer storage lease held (since LoroEngineHub & e2ee.sqlite3
    // remain open), and re-enabling reuses the same lease without self-deadlock.
    let disabled = state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 1)
        .await
        .expect("disable agent subsystem");
    assert!(!disabled.enabled);

    let err_while_disabled = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::StorageOnly,
        Duration::ZERO,
        clock.as_ref(),
    )
    .err()
    .expect("storage lease must remain held while app-server keeps LoroEngineHub open");
    assert_eq!(err_while_disabled.kind, PortErrorKind::Conflict);

    let reenabled = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("re-enabling agent subsystem must reuse preacquired lease without self-deadlock");
    assert!(reenabled.enabled);

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);

    // Once AppServerState drops, both `loro/files.lock` and `storage.lock`/`online-host.lock`
    // must be released cleanly.
    let reacquired = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::OnlineHost,
        Duration::from_millis(50),
        clock.as_ref(),
    )
    .expect("online-host lease must be acquirable after AppServerState drops");
    let reopened = LoroEngineHub::open_dir(&data_dir, MachineId("m-after-drop".to_string()))
        .expect("LoroEngineHub must reopen cleanly after AppServerState drops");
    drop(reopened);
    drop(reacquired);
}

#[tokio::test]
async fn assembled_server_fails_closed_on_contended_storage_lease_before_opening_engine() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let locks_dir = dir.path().join("locks");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&locks_dir).expect("mkdir locks");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));

    let external_lease = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::OnlineHost,
        Duration::ZERO,
        clock.as_ref(),
    )
    .expect("external online-host lease");

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(dir.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        _ => None,
    })
    .expect("host env");

    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-lock-contended-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);

    let err = match build_assembled_server_state(cfg).await {
        Ok(_) => panic!("contended storage lease must fail assembly"),
        Err(err) => err,
    };
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert!(
        !data_dir.join("loro").exists(),
        "LoroEngineHub must not be opened before FileStorageLease is acquired"
    );
    assert!(
        !data_dir.join("e2ee.sqlite3").exists(),
        "SqliteE2eeStore must not be opened before FileStorageLease is acquired"
    );

    drop(external_lease);
}

#[cfg(unix)]
#[tokio::test]
async fn embedded_agent_subsystem_publishes_daemon_json_control_terminal_and_data_plane_sockets_and_cleans_up_on_disable()
 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("d");
    let locks_dir = dir.path().join("locks");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&locks_dir).expect("mkdir locks");

    // Hold `app-server.lock` just like `lody-app-server serve` does so the embedded daemon IPC
    // server proves it never self-deadlocks against the outer `DataDirLock`.
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("outer app-server DataDirLock");

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(dir.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        lody_env::keys::LODY_MCP_HTTP_DISABLED => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-embedded-ipc-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state with embedded local IPC");

    let run_file = data_dir.join("run").join("daemon.json");
    assert!(
        run_file.exists(),
        "enabled embedded agent subsystem must publish run/daemon.json"
    );
    let raw_meta = std::fs::read_to_string(&run_file).expect("read daemon.json");
    let meta: serde_json::Value = serde_json::from_str(&raw_meta).expect("parse daemon.json");
    let token = meta["token"].as_str().expect("daemon.json token");
    let probe_sock = meta["socketPath"].as_str().expect("daemon.json socketPath");
    let control_sock = meta["controlSocketPath"]
        .as_str()
        .expect("daemon.json controlSocketPath");
    let data_plane_sock = meta["dataPlaneSocketPath"]
        .as_str()
        .expect("daemon.json dataPlaneSocketPath");
    let terminal_sock = meta["terminalSocketPath"]
        .as_str()
        .expect("daemon.json terminalSocketPath");
    assert_eq!(meta["pid"].as_u64(), Some(u64::from(std::process::id())));

    // 1. Probe socket (/healthz) responds 200 OK with machineId
    let mut probe = UnixStream::connect(probe_sock)
        .await
        .expect("connect probe socket");
    let probe_req = format!(
        "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{}: 1\r\n{}: {token}\r\n\r\n",
        lody_entry::ipc::LOCAL_CONTROL_HEADER,
        lody_entry::ipc::IPC_TOKEN_HEADER
    );
    probe.write_all(probe_req.as_bytes()).await.unwrap();
    let mut probe_resp = String::new();
    probe.read_to_string(&mut probe_resp).await.unwrap();
    assert!(
        probe_resp.starts_with("HTTP/1.1 200"),
        "probe /healthz must return 200, got: {probe_resp}"
    );
    assert!(
        probe_resp.contains("\"machineId\""),
        "probe /healthz must include machineId, got: {probe_resp}"
    );

    // 2. Control socket (/project-control) accepts local control requests
    let mut ctrl = UnixStream::connect(control_sock)
        .await
        .expect("connect control socket");
    let ctrl_body = r#"{"action":"list","workspaceId":"ws-nonexistent"}"#;
    let ctrl_req = format!(
        "POST /project-control HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{}: 1\r\n{}: {token}\r\n\r\n{ctrl_body}",
        ctrl_body.len(),
        lody_entry::ipc::LOCAL_CONTROL_HEADER,
        lody_entry::ipc::IPC_TOKEN_HEADER
    );
    ctrl.write_all(ctrl_req.as_bytes()).await.unwrap();
    let mut ctrl_resp = String::new();
    ctrl.read_to_string(&mut ctrl_resp).await.unwrap();
    assert!(
        ctrl_resp.starts_with("HTTP/1.1 "),
        "control socket must speak HTTP, got: {ctrl_resp}"
    );
    assert!(
        !ctrl_resp.starts_with("HTTP/1.1 401") && !ctrl_resp.starts_with("HTTP/1.1 403"),
        "control socket must accept valid daemon.json token, got: {ctrl_resp}"
    );

    // 3. Loro data-plane socket and terminal socket both accept connections
    let dp_stream = UnixStream::connect(data_plane_sock)
        .await
        .expect("connect loro data-plane socket");
    drop(dp_stream);
    let term_stream = UnixStream::connect(terminal_sock)
        .await
        .expect("connect terminal socket");
    drop(term_stream);

    // 4. Disabling agentSubsystem removes daemon.json and cleans up sockets
    let disabled = state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 1)
        .await
        .expect("disable agent subsystem");
    assert!(!disabled.enabled);
    assert!(
        !run_file.exists(),
        "run/daemon.json must be removed when agentSubsystem is disabled"
    );

    // 5. Re-enabling agentSubsystem republishes run/daemon.json cleanly
    let reenabled = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("re-enable agent subsystem");
    assert!(reenabled.enabled);
    assert!(
        run_file.exists(),
        "run/daemon.json must be republished when agentSubsystem is re-enabled"
    );

    // 6. Final shutdown removes run/daemon.json cleanly
    state.agent_subsystem.shutdown().await;
    assert!(
        !run_file.exists(),
        "run/daemon.json must be removed on agentSubsystem shutdown"
    );
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[cfg(all(unix, feature = "connected"))]
#[tokio::test]
async fn embedded_agent_subsystem_connected_cloud_sync_drops_old_runtime_after_disable_and_relogin()
{
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Minimal mock Convex HTTP server so a real CloudSyncBridge starts and registers.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server_cancel = tokio_util::sync::CancellationToken::new();
    let server_cancel_clone = server_cancel.clone();
    let server_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = server_cancel_clone.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 8192];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let body = if req.contains("validateCliToken") {
                            r#"{"status":"success","value":{"valid":true,"userId":"user-arc-test","user":{"id":"user-arc-test","email":"arc@test.local","name":"Arc Test"}}}"#
                        } else if req.contains("listWorkspaces") || req.contains("listForCli") {
                            r#"{"status":"success","value":{"valid":true,"userId":"user-arc-test","workspaces":[]}}"#
                        } else {
                            r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#
                        };
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                    });
                }
            }
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some(base_url.clone()),
        "LODY_AUTH_SITE_URL" => Some(base_url.clone()),
        "LODY_SERVER_URL" => Some(base_url.clone()),
        _ => None,
    })
    .expect("host env");

    let cloud_env = lody_backend::CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(base_url.clone()),
        auth_site_url: Some(base_url.clone()),
        server_url: Some(base_url.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let creds = lody_backend::CloudCredentials {
        token: "lody_cli_arc_cycle_test_token".to_string(),
        user_id: Some("user-arc-test".to_string()),
        machine_id: None,
        machine_name: Some("arc-test-host".to_string()),
    };
    let session_cfg =
        lody_backend::CloudSessionConfig::from_env_and_credentials(&cloud_env, creds, None)
            .expect("cloud session cfg");
    let bridge = lody_backend::CloudSyncBridge::from_in_memory_session(
        cloud_env,
        session_cfg,
        None,
        &data_dir,
    )
    .expect("in-memory cloud sync bridge");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-arc-cycle-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.remote_sync = Some(bridge);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state with connected cloud sync");

    // First daemon runtime: capture a Weak ref and disable.
    let weak_rt1 = Arc::downgrade(
        &state
            .agent_subsystem
            .active_runtime()
            .expect("first runtime must be active"),
    );
    state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 1)
        .await
        .expect("disable first runtime");
    // Allow any background runtime tasks to unwind after shutdown.
    tokio::task::yield_now().await;
    assert!(
        weak_rt1.upgrade().is_none(),
        "old DaemonRuntime must be dropped after disable (Arc cycle leak detected)"
    );

    // Re-enable (simulating re-login), capture Weak ref, disable and shut down.
    state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("re-enable runtime");
    let weak_rt2 = Arc::downgrade(
        &state
            .agent_subsystem
            .active_runtime()
            .expect("second runtime must be active"),
    );
    state.agent_subsystem.shutdown().await;
    tokio::task::yield_now().await;
    assert!(
        weak_rt2.upgrade().is_none(),
        "second DaemonRuntime must be dropped after shutdown (Arc cycle leak detected)"
    );

    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
    server_cancel.cancel();
    drop(server_task.await);
}

#[cfg(all(unix, feature = "connected"))]
#[tokio::test]
async fn desktop_host_managed_mode_ignores_disk_credentials_and_uses_target_bound_host_cli_key() {
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let api_key_create_hits = Arc::new(AtomicUsize::new(0));
    let create_hits_clone = Arc::clone(&api_key_create_hits);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server_cancel = tokio_util::sync::CancellationToken::new();
    let server_cancel_clone = server_cancel.clone();
    let server_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = server_cancel_clone.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    let hits = Arc::clone(&create_hits_clone);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 8192];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let (status, body) = if req.contains("/api/cli/api-key/create") {
                            hits.fetch_add(1, Ordering::SeqCst);
                            ("500 Internal Server Error", r#"{"error":"rust must not mint permanent keys"}"#)
                        } else if req.contains("validateCliToken") {
                            if req.contains("lody_cli_desktop_good") {
                                ("200 OK", r#"{"status":"success","value":{"valid":true,"userId":"user-desktop","user":{"id":"user-desktop","email":"desktop@test.local","name":"Desktop User"}}}"#)
                            } else {
                                ("200 OK", r#"{"status":"success","value":{"valid":false,"reason":"revoked"}}"#)
                            }
                        } else if req.contains("listWorkspaces") || req.contains("listForCli") {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"userId":"user-desktop","workspaces":[]}}"#)
                        } else {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#)
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                    });
                }
            }
        }
    });

    struct RecordingHostBridge {
        requests: Mutex<Vec<(String, String, bool)>>,
        reply: Mutex<Option<(String, Option<String>)>>,
    }

    #[async_trait::async_trait]
    impl ClientHostBridge for RecordingHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }

        async fn current_daemon_cli_credential(
            &self,
            server_id: &ServerId,
            target_origin: &str,
            force_refresh: bool,
        ) -> PortResult<Option<(String, Option<String>)>> {
            self.requests.lock().push((
                server_id.as_str().to_string(),
                target_origin.to_string(),
                force_refresh,
            ));
            Ok(self.reply.lock().clone())
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    // Seed an on-disk credentials.json belonging to ANOTHER account using the real V3 `token` field.
    std::fs::write(
        data_dir.join("credentials.json"),
        serde_json::json!({
            "version": 3,
            "token": "lody_cli_foreign_disk_key",
            "user": { "id": "user-foreign-on-disk", "email": "foreign@test.local" },
            "machine": { "machineId": "m-foreign", "machineName": "foreign" }
        })
        .to_string(),
    )
    .unwrap();

    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some(base_url.clone()),
        "LODY_AUTH_SITE_URL" => Some(base_url.clone()),
        "LODY_SERVER_URL" => Some(base_url.clone()),
        _ => None,
    })
    .expect("host env");

    let recording_host = Arc::new(RecordingHostBridge {
        requests: Mutex::new(Vec::new()),
        reply: Mutex::new(None),
    });

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-desktop-managed-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.host_bridge = Some(Arc::clone(&recording_host) as Arc<dyn ClientHostBridge>);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // 1. Deferred startup: agentSubsystem must NOT be enabled before DesktopHost calls enable.
    assert!(!state.agent_subsystem.is_enabled());
    assert!(!data_dir.join("run").join("daemon.json").exists());

    // 2. DesktopHost denies token (e.g. target mismatch or signed out):
    //    MUST NOT load foreign credentials.json from disk; cloud_sync_active=false, local IPC still works,
    //    and workspace-catalog.json / local_user_id must NEVER inherit user-foreign-on-disk!
    let local_only = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable local-only");
    assert!(local_only.enabled);
    assert!(!local_only.cloud_sync_active);
    assert!(data_dir.join("run").join("daemon.json").exists());
    let local_catalog =
        std::fs::read_to_string(data_dir.join("workspace-catalog.json")).unwrap_or_default();
    assert!(
        !local_catalog.contains("user-foreign-on-disk"),
        "local-only DesktopHost catalog must not inherit foreign disk credential user: {local_catalog}"
    );
    assert_eq!(
        recording_host.requests.lock().as_slice(),
        &[("lody-cloud".to_string(), base_url.clone(), false)]
    );

    // 3. DesktopHost supplies its target-bound CLI key -> cloud_sync_active=true, zero /api/cli/api-key/create calls from Rust.
    state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("disable");
    *recording_host.reply.lock() = Some((
        "lody_cli_desktop_good".to_string(),
        Some("user-desktop".to_string()),
    ));
    let connected = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 3)
        .await
        .expect("enable connected");
    assert!(connected.enabled);
    assert!(connected.cloud_sync_active);
    assert_eq!(api_key_create_hits.load(Ordering::SeqCst), 0);

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
    server_cancel.cancel();
    drop(server_task.await);
}

#[cfg(all(unix, feature = "connected"))]
#[tokio::test]
async fn desktop_host_managed_mode_ignores_persisted_profile_foreign_control_and_auth_urls_and_handles_offline_catalog()
 {
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let foreign_hits = Arc::new(AtomicUsize::new(0));
    let foreign_hits_clone = Arc::clone(&foreign_hits);
    let foreign_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let foreign_url = format!("http://{}", foreign_listener.local_addr().unwrap());

    let catalog_fail_503 = Arc::new(AtomicBool::new(false));
    let catalog_fail_clone = Arc::clone(&catalog_fail_503);
    let catalog_503_hits = Arc::new(AtomicUsize::new(0));
    let catalog_503_hits_clone = Arc::clone(&catalog_503_hits);
    let trusted_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let trusted_url = format!("http://{}", trusted_listener.local_addr().unwrap());

    let server_cancel = tokio_util::sync::CancellationToken::new();
    let cancel_f = server_cancel.clone();
    let foreign_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel_f.cancelled() => break,
                accepted = foreign_listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    let hits = Arc::clone(&foreign_hits_clone);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 4096];
                        drop(stream.read(&mut buf).await);
                        hits.fetch_add(1, Ordering::SeqCst);
                        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                        drop(stream.write_all(resp.as_bytes()).await);
                    });
                }
            }
        }
    });

    let cancel_t = server_cancel.clone();
    let trusted_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel_t.cancelled() => break,
                accepted = trusted_listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    let fail_503 = Arc::clone(&catalog_fail_clone);
                    let hits_503 = Arc::clone(&catalog_503_hits_clone);
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 8192];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let is_catalog_query = req.contains("listMyWorkspacesForCliToken")
                            || req.contains("listWorkspaces")
                            || req.contains("listForCli");
                        let (status, body) = if req.contains("validateCliToken") {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"userId":"user-desktop-trusted","user":{"id":"user-desktop-trusted","email":"trusted@test.local","name":"Trusted"}}}"#)
                        } else if is_catalog_query && fail_503.load(Ordering::SeqCst) {
                            hits_503.fetch_add(1, Ordering::SeqCst);
                            ("503 Service Unavailable", r#"{"error":"temporary outage"}"#)
                        } else if is_catalog_query {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"userId":"user-desktop-trusted","workspaces":[]}}"#)
                        } else {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#)
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                    });
                }
            }
        }
    });

    struct TrustedHostBridge {
        cli_key: String,
        user_id: String,
    }

    #[async_trait::async_trait]
    impl ClientHostBridge for TrustedHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("sess-trusted".to_string()))
        }

        async fn current_daemon_cli_credential(
            &self,
            _server_id: &ServerId,
            _target_origin: &str,
            _force_refresh: bool,
        ) -> PortResult<Option<(String, Option<String>)>> {
            Ok(Some((self.cli_key.clone(), Some(self.user_id.clone()))))
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();

    // 1. Seed a poisoned persisted server-profile.json with matching siteOrigin but FOREIGN
    //    controlApiUrl / authIssuerUrl / streamsSyncUrl.
    let poisoned_profile = serde_json::json!({
        "serverId": "lody-cloud",
        "serverOrigin": "https://lody.ai",
        "discovery": {
            "schemaVersion": 1,
            "instanceId": "poisoned",
            "controlApiUrl": foreign_url,
            "authIssuerUrl": foreign_url,
            "siteOrigin": trusted_url,
            "streamsSyncUrl": foreign_url,
            "authMethods": [{ "kind": "personal_access_token" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                "rpcSecretV2": false
            }
        },
        "network": { "no_proxy": [] }
    });
    std::fs::write(
        data_dir.join("server-profile.json"),
        serde_json::to_string(&poisoned_profile).unwrap(),
    )
    .unwrap();

    // 2. Also seed a real V3 credentials.json on disk for another account.
    std::fs::write(
        data_dir.join("credentials.json"),
        serde_json::json!({
            "version": 3,
            "token": "lody_cli_foreign_v3",
            "user": { "id": "user-foreign-v3", "email": "foreign@test.local" },
            "machine": { "machineId": "m-foreign", "machineName": "foreign" }
        })
        .to_string(),
    )
    .unwrap();

    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some(trusted_url.clone()),
        "LODY_AUTH_SITE_URL" => Some(trusted_url.clone()),
        "LODY_SERVER_URL" => Some(trusted_url.clone()),
        _ => None,
    })
    .expect("host env");

    let host_bridge = Arc::new(TrustedHostBridge {
        cli_key: "lody_cli_trusted_key".to_string(),
        user_id: "user-desktop-trusted".to_string(),
    });

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-endpoint-trust-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.host_bridge = Some(host_bridge);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // Case A: Normal startup -> MUST talk only to trusted_url, NEVER foreign_url!
    let enabled = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable");
    assert!(enabled.enabled);
    assert!(enabled.cloud_sync_active);
    assert_eq!(
        foreign_hits.load(Ordering::SeqCst),
        0,
        "DesktopHost mode must never send requests to foreign controlApiUrl/authIssuerUrl from persisted server-profile.json"
    );

    // Case B: Offline start (real HTTP 503 on `listMyWorkspacesForCliToken`) AFTER switching
    // from Account A to Account B (`user-desktop-trusted`), with Account A's cached
    // `workspace-catalog.json` STILL PRESENT on disk!
    // The data plane MUST ignore Account A's cached catalog and register under Account B
    // (`user-desktop-trusted`), never `user-account-a` or `user-foreign-v3`.
    state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("disable");
    std::fs::write(
        data_dir.join("workspace-catalog.json"),
        serde_json::json!({
            "version": 1,
            "identity": { "userId": "user-account-a" },
            "machine": { "machineId": "m-prev", "machineName": "prev-host" },
            "workspaces": [
                {
                    "workspaceId": "ws-account-a",
                    "name": "Account A Workspace",
                    "slug": "account-a",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active",
                    "accessSnapshot": { "ownerUserId": "user-account-a" }
                }
            ]
        })
        .to_string(),
    )
    .unwrap();
    catalog_fail_503.store(true, Ordering::SeqCst);
    let offline_catalog = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 3)
        .await
        .expect("enable with 503 catalog");
    assert!(offline_catalog.enabled);
    assert!(offline_catalog.cloud_sync_active);
    assert_eq!(foreign_hits.load(Ordering::SeqCst), 0);
    assert!(
        catalog_503_hits.load(Ordering::SeqCst) >= 1,
        "mock must actually receive listMyWorkspacesForCliToken and return 503"
    );

    let run_file = data_dir.join("run").join("daemon.json");
    let raw_meta = std::fs::read_to_string(&run_file).expect("read daemon.json");
    let meta: serde_json::Value = serde_json::from_str(&raw_meta).expect("parse daemon.json");
    let token = meta["token"].as_str().expect("token");
    let probe_sock = meta["socketPath"].as_str().expect("socketPath");
    let mut probe = tokio::net::UnixStream::connect(probe_sock)
        .await
        .expect("connect probe");
    let probe_req = format!(
        "GET /state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{}: 1\r\n{}: {token}\r\n\r\n",
        lody_entry::ipc::LOCAL_CONTROL_HEADER,
        lody_entry::ipc::IPC_TOKEN_HEADER
    );
    probe.write_all(probe_req.as_bytes()).await.unwrap();
    let mut probe_resp = String::new();
    probe.read_to_string(&mut probe_resp).await.unwrap();
    assert!(
        probe_resp.contains("\"userId\":\"user-desktop-trusted\"")
            || probe_resp.contains("\"userId\": \"user-desktop-trusted\""),
        "GET /state must report Account B userId: {probe_resp}"
    );
    assert!(
        !probe_resp.contains("user-account-a") && !probe_resp.contains("user-foreign-v3"),
        "offline catalog startup must never leak Account A or disk user into /state: {probe_resp}"
    );

    // Connect directly to the local data-plane socket and join both a new workspace
    // (`ws-account-b`) and Account A's cached workspace (`ws-account-a`) to verify the
    // actual machine registration written by DataPlaneHub uses `user-desktop-trusted`
    // and NEVER Account A's cached `ownerUserId` or `workspace_owners`!
    let dp_sock = meta["dataPlaneSocketPath"]
        .as_str()
        .expect("dataPlaneSocketPath");
    let dp_stream = tokio::net::UnixStream::connect(dp_sock)
        .await
        .expect("connect data plane");
    let (dp_read, mut dp_write) = tokio::io::split(dp_stream);
    let mut dp_lines = tokio::io::BufReader::new(dp_read);
    use tokio::io::AsyncBufReadExt;
    dp_write
        .write_all(
            format!(
                "{}\n",
                serde_json::json!({ "type": "authenticate", "token": token })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut auth_ack = String::new();
    dp_lines.read_line(&mut auth_ack).await.unwrap();
    assert!(
        auth_ack.contains("\"authenticated\""),
        "dp auth: {auth_ack}"
    );

    for ws_id in ["ws-account-b", "ws-account-a"] {
        dp_write
            .write_all(
                format!(
                    "{}\n",
                    serde_json::json!({
                        "type": "join",
                        "protocolVersion": lody_entry::data_plane::LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                        "workspaceId": ws_id,
                        "peerId": "test-peer",
                        "requestId": format!("req-{ws_id}"),
                        "room": { "scope": "meta" }
                    })
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut saw_joined = false;
        let mut collected_frames = String::new();
        for _ in 0..10 {
            let mut line = String::new();
            let n = tokio::time::timeout(Duration::from_secs(3), dp_lines.read_line(&mut line))
                .await
                .expect("dp reply timeout")
                .unwrap();
            if n == 0 {
                break;
            }
            collected_frames.push_str(&line);
            let frame: serde_json::Value = serde_json::from_str(&line).expect("dp json");
            if frame["type"] == "room-status"
                && frame["workspaceId"] == ws_id
                && frame["status"] == "joined"
            {
                saw_joined = true;
                break;
            }
        }
        assert!(saw_joined, "expected joined room-status for {ws_id}");
        assert!(
            collected_frames.contains("ownerUserId"),
            "expected machine registration with ownerUserId in data-plane meta reply for {ws_id}, got: {collected_frames}"
        );
        assert!(
            collected_frames.contains("user-desktop-trusted"),
            "data plane must register {ws_id} under Account B (user-desktop-trusted), got: {collected_frames}"
        );
        assert!(
            !collected_frames.contains("user-account-a")
                && !collected_frames.contains("user-foreign-v3"),
            "data plane must NEVER register {ws_id} under Account A or disk user, got: {collected_frames}"
        );
    }

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
    server_cancel.cancel();
    drop(foreign_task.await);
    drop(trusted_task.await);
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn hanging_cloud_keeps_local_daemon_running_and_attaches_cloud_sync_in_background() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let (unblock_tx, unblock_rx) = tokio::sync::watch::channel(false);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cloud_url = format!("http://{}", listener.local_addr().unwrap());

    let server_cancel = tokio_util::sync::CancellationToken::new();
    let cancel_t = server_cancel.clone();
    let server_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel_t.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    let mut gate = unblock_rx.clone();
                    let cancel_req = cancel_t.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 8192];
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let (status, body) = if req.contains("validateCliToken") {
                            tokio::select! {
                                _ = cancel_req.cancelled() => return,
                                _ = gate.wait_for(|ready| *ready) => {}
                            }
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"userId":"user-slow-cloud","user":{"id":"user-slow-cloud","email":"slow@test.local","name":"Slow"}}}"#)
                        } else if req.contains("listMyWorkspacesForCliToken") {
                            ("503 Service Unavailable", r#"{"error":"catalog outage"}"#)
                        } else {
                            ("200 OK", r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#)
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                    });
                }
            }
        }
    });

    struct SlowCloudHostBridge;
    #[async_trait::async_trait]
    impl ClientHostBridge for SlowCloudHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("sess-slow".to_string()))
        }

        async fn current_daemon_cli_credential(
            &self,
            _server_id: &ServerId,
            _target_origin: &str,
            _force_refresh: bool,
        ) -> PortResult<Option<(String, Option<String>)>> {
            Ok(Some((
                "lody_cli_slow_key".to_string(),
                Some("user-slow-cloud".to_string()),
            )))
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some(cloud_url.clone()),
        "LODY_AUTH_SITE_URL" => Some(cloud_url.clone()),
        "LODY_SERVER_URL" => Some(cloud_url.clone()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-hanging-cloud-test".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.host_bridge = Some(Arc::new(SlowCloudHostBridge));

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // 1. Even while validateCliToken is completely hanging, enable() MUST bring up local IPC
    //    quickly (well below Electron's 15s control timeout) with enabled=true, cloud_sync_active=false!
    let enabled = tokio::time::timeout(
        Duration::from_secs(4),
        state
            .agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 1),
    )
    .await
    .expect("enable must not block on hanging cloud")
    .expect("enable ok");
    assert!(enabled.enabled);
    assert_eq!(enabled.state, "running");
    assert!(!enabled.cloud_sync_active);
    let run_file = data_dir.join("run").join("daemon.json");
    assert!(run_file.exists());

    // 1b. Join a workspace (`ws-slow-join`) over the local data plane WHILE cloud auth is still
    //     blocked! It registers initially under temporary `local:...` identity.
    let meta: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&run_file).expect("read daemon.json"))
            .expect("parse daemon.json");
    let token = meta["token"].as_str().expect("token");
    let dp_sock = meta["dataPlaneSocketPath"]
        .as_str()
        .expect("dataPlaneSocketPath");
    let dp_stream = tokio::net::UnixStream::connect(dp_sock)
        .await
        .expect("connect data plane");
    let (dp_read, mut dp_write) = tokio::io::split(dp_stream);
    let mut dp_lines = tokio::io::BufReader::new(dp_read);
    use tokio::io::AsyncBufReadExt;
    dp_write
        .write_all(
            format!(
                "{}\n",
                serde_json::json!({ "type": "authenticate", "token": token })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut auth_ack = String::new();
    dp_lines.read_line(&mut auth_ack).await.unwrap();
    assert!(
        auth_ack.contains("\"authenticated\""),
        "dp auth: {auth_ack}"
    );

    dp_write
        .write_all(
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "join",
                    "protocolVersion": lody_entry::data_plane::LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                    "workspaceId": "ws-slow-join",
                    "peerId": "slow-peer-1",
                    "requestId": "req-slow-1",
                    "room": { "scope": "meta" }
                })
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let mut initial_frames = String::new();
    for _ in 0..10 {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(3), dp_lines.read_line(&mut line))
            .await
            .expect("initial join timeout")
            .unwrap();
        if n == 0 {
            break;
        }
        initial_frames.push_str(&line);
        let frame: serde_json::Value = serde_json::from_str(&line).expect("dp json");
        if frame["type"] == "room-status"
            && frame["workspaceId"] == "ws-slow-join"
            && frame["status"] == "joined"
        {
            break;
        }
    }
    assert!(
        initial_frames.contains("local:"),
        "expected temporary local: owner before cloud auth unblocks, got: {initial_frames}"
    );

    // 2. Unblock cloud token validation (catalog still returns 503) -> background cloud attach
    //    finishes, status() transitions cloud_sync_active -> true, AND `ws-slow-join`'s Meta
    //    machine record MUST be actively re-registered under `user-slow-cloud`!
    unblock_tx.send(true).expect("unblock cloud");
    let mut recovered = false;
    for _ in 0..40 {
        let st = state.agent_subsystem.status(1).await.expect("status");
        if st.cloud_sync_active {
            recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        recovered,
        "cloud_sync_active must transition to true in background after hanging cloud unblocks"
    );

    // Without sending any new join, the ALREADY-OPEN `slow-peer-1` subscription MUST receive
    // the actively re-registered Meta update carrying `user-slow-cloud`!
    let mut pushed_update = String::new();
    drop(
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let mut line = String::new();
                match dp_lines.read_line(&mut line).await {
                    Ok(n) if n > 0 => {
                        pushed_update.push_str(&line);
                        if pushed_update.contains("user-slow-cloud") {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        })
        .await,
    );
    assert!(
        pushed_update.contains("user-slow-cloud"),
        "ws-slow-join joined during slow start MUST be actively re-registered under real user-slow-cloud without a second join, got: {pushed_update}"
    );

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
    server_cancel.cancel();
    drop(server_task.await);
}

#[tokio::test]
async fn re_enabling_agent_subsystem_preserves_open_doc_subscriptions() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("local".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-doc-sub-persist".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // 1. Initial start_daemon + agentSubsystem/enable (with active plaintext workspace pinned).
    state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-doc-sub".to_string())),
                read_only_offline: false,
                ..Default::default()
            },
            1,
        )
        .await
        .expect("initial start_daemon");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-doc-sub".to_string())),
            payload: serde_json::json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext security mode");
    state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("initial agent enable");

    // 2. Open a doc and subscribe to live updates.
    let doc_id = "today-2026-12-22";
    let _snapshot = state
        .ports
        .client_port
        .doc_bridge()
        .open_doc(doc_id)
        .await
        .expect("open_doc");
    let mut rx = state
        .ports
        .client_port
        .doc_bridge()
        .subscribe_updates(doc_id)
        .await
        .expect("subscribe_updates");

    // 3. Disable embedded agent, then re-enable (sending start_daemon + agentSubsystem/enable).
    state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("agent disable");
    state
        .ports
        .host_control
        .start_daemon(lody_app_protocol::DaemonStartParams::default(), 3)
        .await
        .expect("re-enable start_daemon");
    state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 3)
        .await
        .expect("re-enable agent");

    // 4. Existing doc subscription MUST still be alive (NOT closed by doc_bridge.close_all())!
    assert!(
        !matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Closed)
        ),
        "re-enabling agent must NOT tear down existing open doc subscriptions"
    );

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn account_switch_clears_active_workspace_and_rejects_workspaceless_write_while_same_account_toggle_keeps_subscriptions()
 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    for catalog_status_503 in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cloud_url = format!("http://{}", listener.local_addr().unwrap());
        let server_cancel = tokio_util::sync::CancellationToken::new();
        let cancel_clone = server_cancel.clone();

        let server_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel_clone.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 8192];
                            let n = stream.read(&mut buf).await.unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            let is_user_b = req.contains("lody_cli_key_b");
                            let (uid, email) = if is_user_b {
                                ("user-account-b", "b@test.local")
                            } else {
                                ("user-account-a", "a@test.local")
                            };
                            let is_catalog = req.contains("listMyWorkspacesForCliToken")
                                || req.contains("listWorkspaces")
                                || req.contains("listForCli");
                            let (status, body) = if req.contains("validateCliToken") {
                                (
                                    "200 OK",
                                    format!(
                                        r#"{{"status":"success","value":{{"valid":true,"userId":"{uid}","user":{{"id":"{uid}","email":"{email}","name":"{uid}"}}}}}}"#
                                    ),
                                )
                            } else if is_catalog && catalog_status_503 {
                                (
                                    "503 Service Unavailable",
                                    r#"{"error":"catalog unavailable"}"#.to_string(),
                                )
                            } else if is_catalog {
                                (
                                    "200 OK",
                                    format!(
                                        r#"{{"status":"success","value":{{"valid":true,"userId":"{uid}","workspaces":[]}}}}"#
                                    ),
                                )
                            } else {
                                (
                                    "200 OK",
                                    r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#
                                        .to_string(),
                                )
                            };
                            let resp = format!(
                                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            drop(stream.write_all(resp.as_bytes()).await);
                        });
                    }
                }
            }
        });

        struct SwitchingHostBridge {
            session_token: Mutex<Option<String>>,
            cli_cred: Mutex<Option<(String, Option<String>)>>,
        }

        #[async_trait::async_trait]
        impl ClientHostBridge for SwitchingHostBridge {
            async fn current_auth_token(
                &self,
                _server_id: &ServerId,
            ) -> PortResult<Option<String>> {
                Ok(self.session_token.lock().clone())
            }

            async fn current_daemon_cli_credential(
                &self,
                _server_id: &ServerId,
                _target_origin: &str,
                _force_refresh: bool,
            ) -> PortResult<Option<(String, Option<String>)>> {
                Ok(self.cli_cred.lock().clone())
            }
        }

        let bridge = Arc::new(SwitchingHostBridge {
            session_token: Mutex::new(Some("sess-account-a".to_string())),
            cli_cred: Mutex::new(Some((
                "lody_cli_key_a".to_string(),
                Some("user-account-a".to_string()),
            ))),
        });

        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let locks_dir = data_dir.join("locks");
        let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
            &data_dir,
            &locks_dir,
            crate::APP_SERVER_VERSION,
            lody_app_protocol::APP_PROTOCOL_VERSION,
        )
        .expect("app-server lock");

        let host_env = lody_env::HostEnv::from_lookup(|key| match key {
            "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
            "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
            "LODY_PLATFORM" => Some("cloud".to_string()),
            "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
            "LODY_AUTH_URL" => Some(cloud_url.clone()),
            "LODY_AUTH_SITE_URL" => Some(cloud_url.clone()),
            "LODY_SERVER_URL" => Some(cloud_url.clone()),
            _ => None,
        })
        .expect("host env");

        let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            data_dir.clone(),
            "host-acct-switch-test".to_string(),
            None,
            Arc::clone(&clock),
            ids,
        );
        cfg.initial_agent_subsystem_enabled = false;
        cfg.desktop_host_managed = true;
        cfg.daemon_config.desktop_host_managed = true;
        cfg.daemon_config.use_storage_lease = true;
        cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
        cfg.daemon_config.host_env = Some(host_env);
        cfg.daemon_config.host_bridge = Some(Arc::clone(&bridge) as Arc<dyn ClientHostBridge>);

        let state = build_assembled_server_state(cfg)
            .await
            .expect("assembled server state");

        // 1. Account A starts with `ws-account-a` active and opens a doc subscription.
        state
            .ports
            .host_control
            .start_daemon(
                lody_app_protocol::DaemonStartParams {
                    workspace_id: Some(WorkspaceId("ws-account-a".to_string())),
                    read_only_offline: false,
                    ..Default::default()
                },
                1,
            )
            .await
            .expect("account A start_daemon");
        state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Workspace {
                action: "pin_security_mode".to_string(),
                workspace_id: Some(WorkspaceId("ws-account-a".to_string())),
                payload: serde_json::json!({ "mode": "plaintext" }),
            })
            .await
            .expect("pin ws-account-a plaintext");
        state
            .agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 1)
            .await
            .expect("account A enable");

        let doc_id = "today-account-a";
        let _ = state
            .ports
            .client_port
            .doc_bridge()
            .open_doc(doc_id)
            .await
            .expect("open_doc for account A");
        let mut rx_a = state
            .ports
            .client_port
            .doc_bridge()
            .subscribe_updates(doc_id)
            .await
            .expect("subscribe_updates for account A");

        // 2. Same-account disable + token rotation + default start_daemon + enable MUST keep A's
        //    doc subscription alive (reuse keys on stable userId, not volatile session/CLI tokens).
        state
            .agent_subsystem
            .disable(AgentSubsystemDisableParams::default(), 2)
            .await
            .expect("account A disable");
        *bridge.session_token.lock() = Some("sess-account-a-rotated".to_string());
        *bridge.cli_cred.lock() = Some((
            "lody_cli_key_a_rotated".to_string(),
            Some("user-account-a".to_string()),
        ));
        state
            .ports
            .host_control
            .start_daemon(lody_app_protocol::DaemonStartParams::default(), 3)
            .await
            .expect("same-account re-enable start_daemon");
        state
            .agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 3)
            .await
            .expect("same-account re-enable agent");
        assert!(
            !matches!(
                rx_a.try_recv(),
                Err(tokio::sync::broadcast::error::TryRecvError::Closed)
            ),
            "same-account disable/enable after token rotation must keep open doc subscription alive (catalog_503={catalog_status_503})"
        );

        // 3. Disable, switch host bridge to Account B, then default start_daemon + enable.
        state
            .agent_subsystem
            .disable(AgentSubsystemDisableParams::default(), 4)
            .await
            .expect("disable before account switch");
        *bridge.session_token.lock() = Some("sess-account-b".to_string());
        *bridge.cli_cred.lock() = Some((
            "lody_cli_key_b".to_string(),
            Some("user-account-b".to_string()),
        ));

        let b_status = state
            .ports
            .host_control
            .start_daemon(lody_app_protocol::DaemonStartParams::default(), 5)
            .await
            .expect("account B default start_daemon");
        assert_eq!(
            b_status.active_workspace_id, None,
            "account switch must clear active_workspace_id in host control status (catalog_503={catalog_status_503})"
        );
        state
            .agent_subsystem
            .enable(AgentSubsystemEnableParams::default(), 5)
            .await
            .expect("account B enable");

        // Wait briefly for Account B's background cloud attach and verify /state shows user-account-b.
        let run_file = data_dir.join("run").join("daemon.json");
        let meta: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&run_file).expect("read daemon.json"))
                .expect("parse daemon.json");
        let control_sock = meta["socketPath"].as_str().expect("socketPath");
        let token = meta["token"].as_str().expect("token");
        let mut saw_user_b = false;
        let mut last_state_resp = String::new();
        for _ in 0..40 {
            let mut stream = tokio::net::UnixStream::connect(control_sock)
                .await
                .expect("connect control");
            let req = format!(
                "GET /state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{}: 1\r\n{}: {token}\r\n\r\n",
                lody_entry::ipc::LOCAL_CONTROL_HEADER,
                lody_entry::ipc::IPC_TOKEN_HEADER
            );
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut resp = Vec::new();
            stream.read_to_end(&mut resp).await.unwrap();
            last_state_resp = String::from_utf8_lossy(&resp).into_owned();
            if last_state_resp.contains("user-account-b") {
                saw_user_b = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            saw_user_b,
            "/state must report user-account-b after switch (catalog_503={catalog_status_503}), last_resp={last_state_resp}"
        );

        // 4. Account B's workspace-less set_pin_section MUST be rejected — NEVER land in ws-account-a!
        let write_res = state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Workspace {
                action: "set_pin_section".to_string(),
                workspace_id: None,
                payload: serde_json::json!({
                    "sectionId": "sec-leaked-from-b",
                    "value": { "title": "must-not-write-to-a" }
                }),
            })
            .await;
        let err = write_res.expect_err(&format!(
            "Account B's workspace-less write MUST NOT succeed against ws-account-a (catalog_503={catalog_status_503})"
        ));
        assert_eq!(err.kind, lody_ports::PortErrorKind::InvalidInput);
        assert!(
            err.message.contains("workspace_id is required"),
            "unexpected error: {err:?}"
        );
        assert!(
            matches!(
                rx_a.try_recv(),
                Err(tokio::sync::broadcast::error::TryRecvError::Closed)
            ),
            "Account A's doc subscription must be closed on account switch (catalog_503={catalog_status_503})"
        );

        state.agent_subsystem.shutdown().await;
        state.shutdown_storage().await;
        drop(state);
        drop(data_dir_lock);
        server_cancel.cancel();
        drop(server_task.await);
    }
}

#[tokio::test]
async fn read_only_offline_restart_clears_cached_active_workspace_so_later_reselect_is_not_skipped()
{
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("local".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-p2-ro-restart".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // 1. Start with workspace `ws-w`, read_only_offline=false.
    let s1 = state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-w".to_string())),
                read_only_offline: false,
                ..Default::default()
            },
            1,
        )
        .await
        .expect("initial start_daemon");
    assert_eq!(
        s1.active_workspace_id,
        Some(WorkspaceId("ws-w".to_string()))
    );
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-w".to_string())),
            payload: serde_json::json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin ws-w plaintext");

    // 2. Toggle read_only_offline=true with workspace_id=None -> REAL restart (client now has None).
    let s2 = state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: None,
                read_only_offline: true,
                ..Default::default()
            },
            2,
        )
        .await
        .expect("read_only_offline restart");
    assert_eq!(
        s2.active_workspace_id, None,
        "real restart with workspace_id=None must clear cached active_workspace_id"
    );
    let st_after_ro = state
        .ports
        .host_control
        .daemon_status(2)
        .await
        .expect("status");
    assert_eq!(st_after_ro.active_workspace_id, None);

    // 3. Explicit request for `ws-w` with read_only_offline=true MUST NOT take the idempotent skip.
    let s3 = state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-w".to_string())),
                read_only_offline: true,
                ..Default::default()
            },
            3,
        )
        .await
        .expect("reselect ws-w after read_only_offline restart");
    assert_eq!(
        s3.active_workspace_id,
        Some(WorkspaceId("ws-w".to_string()))
    );

    // Verify the REAL lody-client actually has `ws-w` active (workspace-less snapshot succeeds!).
    let snap = state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "snapshot".to_string(),
            workspace_id: None,
            payload: serde_json::json!({}),
        })
        .await
        .expect("lody-client must actually have ws-w active after non-skipped restart");
    match snap {
        lody_client::ClientReply::Json { data, .. } => {
            assert_eq!(data["workspaceId"], "ws-w");
        }
        other => panic!("unexpected reply: {other:?}"),
    }

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn cold_start_daemon_with_known_account_id_never_blocks_on_hanging_host_auth_lookup() {
    struct HangingHostBridge;

    #[async_trait::async_trait]
    impl ClientHostBridge for HangingHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            std::future::pending().await
        }

        async fn current_daemon_cli_credential(
            &self,
            _server_id: &ServerId,
            _target_origin: &str,
            _force_refresh: bool,
        ) -> PortResult<Option<(String, Option<String>)>> {
            std::future::pending().await
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some("http://127.0.0.1:1".to_string()),
        "LODY_AUTH_SITE_URL" => Some("http://127.0.0.1:1".to_string()),
        "LODY_SERVER_URL" => Some("http://127.0.0.1:1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-p2-nonblocking-start".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.host_bridge = Some(Arc::new(HangingHostBridge));

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    // 1. Cold start_daemon with Main's already-known account_id MUST complete immediately
    //    without blocking on HangingHostBridge!
    tokio::time::timeout(
        Duration::from_secs(2),
        state.ports.host_control.start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-p2".to_string())),
                read_only_offline: false,
                account_id: Some("user-a".to_string()),
            },
            1,
        ),
    )
    .await
    .expect("cold start_daemon must not block on hanging host auth lookup")
    .expect("cold start_daemon ok");

    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-p2".to_string())),
            payload: serde_json::json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin ws-p2 plaintext");
    let _ = state
        .ports
        .client_port
        .doc_bridge()
        .open_doc("today-p2")
        .await
        .expect("open_doc");
    let mut rx = state
        .ports
        .client_port
        .doc_bridge()
        .subscribe_updates("today-p2")
        .await
        .expect("subscribe_updates");

    // 2. Same-account toggle with account_id="user-a" stays idempotent and keeps subscription alive.
    tokio::time::timeout(
        Duration::from_secs(2),
        state.ports.host_control.start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: None,
                read_only_offline: false,
                account_id: Some("user-a".to_string()),
            },
            2,
        ),
    )
    .await
    .expect("same-account toggle must not block")
    .expect("same-account toggle ok");
    assert!(
        !matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Closed)
        ),
        "same-account start_daemon with matching account_id must preserve doc subscription"
    );

    // 3. Account switch with account_id="user-b" restarts client, clears workspace, closes A's doc!
    let sw = tokio::time::timeout(
        Duration::from_secs(2),
        state.ports.host_control.start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: None,
                read_only_offline: false,
                account_id: Some("user-b".to_string()),
            },
            3,
        ),
    )
    .await
    .expect("account switch start_daemon must not block")
    .expect("account switch start_daemon ok");
    assert_eq!(sw.active_workspace_id, None);
    let closed_res = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match rx.recv().await {
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break true,
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            }
        }
    })
    .await
    .expect("A's doc subscription must close after account switch");
    assert!(closed_res);

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn remote_desktop_host_bridge_keys_reuse_on_verified_user_id_across_token_rotation() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let locks_dir = data_dir.join("locks");
    let data_dir_lock = crate::lock::DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        crate::APP_SERVER_VERSION,
        lody_app_protocol::APP_PROTOCOL_VERSION,
    )
    .expect("app-server lock");

    let host_env = lody_env::HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
        "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
        "LODY_PLATFORM" => Some("cloud".to_string()),
        "LODY_MCP_HTTP_DISABLED" => Some("1".to_string()),
        "LODY_AUTH_URL" => Some("http://127.0.0.1:1".to_string()),
        "LODY_AUTH_SITE_URL" => Some("http://127.0.0.1:1".to_string()),
        "LODY_SERVER_URL" => Some("http://127.0.0.1:1".to_string()),
        _ => None,
    })
    .expect("host env");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        data_dir.clone(),
        "host-r6-remote-bridge".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.host_env = Some(host_env);
    // Intentionally leave `daemon_config.host_bridge = None` so assembly uses the real
    // `RemoteDesktopHostBridge` backed by `state.coordinator`!

    let state = build_assembled_server_state(cfg)
        .await
        .expect("assembled server state");

    let queue = Arc::new(crate::queue::OutboundQueue::new(
        crate::queue::OutboundQueueConfig::default(),
    ));
    let _host_handle =
        state
            .coordinator
            .activate_host(1, "desktop-host-r6".to_string(), Arc::clone(&queue));

    let reply_state: Arc<Mutex<(String, Option<String>)>> = Arc::new(Mutex::new((
        "sess-a-v1".to_string(),
        Some("user-a".to_string()),
    )));
    let reply_state_clone = Arc::clone(&reply_state);
    let coordinator_clone = Arc::clone(&state.coordinator);
    let responder = tokio::spawn(async move {
        while let Some((action, _ack, _more)) = queue.next_action().await {
            if let crate::queue::QueuedOutboundAction::Wire(frame) = action
                && let Ok(val) = serde_json::from_slice::<serde_json::Value>(&frame.payload)
                && val.get("method").and_then(serde_json::Value::as_str)
                    == Some(lody_app_protocol::METHOD_HOST_AUTH_TOKEN)
                && let Some(req_id) = val.get("id").and_then(|v| {
                    serde_json::from_value::<lody_app_protocol::RequestId>(v.clone()).ok()
                })
            {
                let (tok, uid) = reply_state_clone.lock().clone();
                let body = match uid {
                    Some(u) => serde_json::json!({ "token": tok, "userId": u }),
                    None => serde_json::json!({ "token": tok }),
                };
                let resp = lody_app_protocol::JsonRpcResponse::ok(req_id, body);
                let _ = coordinator_clone.resolve_reverse_response(1, resp);
            }
        }
    });

    // 1. Account A starts with ws-r6 active (no account_id override -> exercises RemoteDesktopHostBridge).
    state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-r6".to_string())),
                read_only_offline: false,
                account_id: None,
            },
            1,
        )
        .await
        .expect("start_daemon A");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-r6".to_string())),
            payload: serde_json::json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin ws-r6 plaintext");
    let _ = state
        .ports
        .client_port
        .doc_bridge()
        .open_doc("today-r6")
        .await
        .expect("open_doc");
    let mut doc_rx = state
        .ports
        .client_port
        .doc_bridge()
        .subscribe_updates("today-r6")
        .await
        .expect("subscribe_updates");

    // 2. Rotate session token for SAME user-a (`sess-a-v1` -> `sess-a-v2`, `userId: "user-a"`).
    //    Default start_daemon MUST reuse client and keep open doc subscription alive!
    *reply_state.lock() = ("sess-a-v2".to_string(), Some("user-a".to_string()));
    state
        .ports
        .host_control
        .start_daemon(lody_app_protocol::DaemonStartParams::default(), 2)
        .await
        .expect("same-user rotated-token start_daemon");
    assert!(
        !matches!(
            doc_rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Closed)
        ),
        "RemoteDesktopHostBridge must key reuse on userId so same-user token rotation preserves doc subscription"
    );

    // 3. Switch to user-b -> MUST restart client, clear workspace, and close A's doc subscription!
    *reply_state.lock() = ("sess-b-v1".to_string(), Some("user-b".to_string()));
    let b_status = state
        .ports
        .host_control
        .start_daemon(lody_app_protocol::DaemonStartParams::default(), 3)
        .await
        .expect("switch to B start_daemon");
    assert_eq!(b_status.active_workspace_id, None);
    let closed_res = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match doc_rx.recv().await {
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break true,
                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            }
        }
    })
    .await
    .expect("A's doc subscription must close on A->B switch");
    assert!(closed_res);

    // 4. Unverified fallback token (NO userId) MUST fail closed and never reuse the client,
    //    even across two consecutive starts with the same fallback token.
    *reply_state.lock() = ("cookie-b-unverified".to_string(), None);
    state
        .ports
        .host_control
        .start_daemon(
            lody_app_protocol::DaemonStartParams {
                workspace_id: Some(WorkspaceId("ws-r6".to_string())),
                read_only_offline: false,
                account_id: None,
            },
            4,
        )
        .await
        .expect("unverified fallback start 1");
    let unverified_second = state
        .ports
        .host_control
        .start_daemon(lody_app_protocol::DaemonStartParams::default(), 5)
        .await
        .expect("unverified fallback start 2");
    assert_eq!(
        unverified_second.active_workspace_id, None,
        "unverified fallback token without userId must fail closed and never reuse active workspace"
    );

    responder.abort();
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[test]
fn cli_defer_agent_subsystem_flag_defaults_false_for_standalone_and_parses_for_electron() {
    use clap::Parser;
    let standalone = crate::cli::AppServerCli::parse_from(["lody-app-server", "serve"]);
    match standalone.command {
        crate::cli::AppServerCommand::Serve {
            defer_agent_subsystem,
            ..
        } => assert!(!defer_agent_subsystem),
        _ => panic!("expected Serve"),
    }
    let electron = crate::cli::AppServerCli::parse_from([
        "lody-app-server",
        "serve",
        "--host-secret-stdin",
        "--defer-agent-subsystem",
    ]);
    match electron.command {
        crate::cli::AppServerCommand::Serve {
            host_secret_stdin,
            defer_agent_subsystem,
            ..
        } => {
            assert!(host_secret_stdin);
            assert!(defer_agent_subsystem);
        }
        _ => panic!("expected Serve"),
    }
}

#[cfg(unix)]
fn build_r3_sqlite_e2ee_engine_with_hub_dir(
    data_dir: &Path,
    hub_dir: &Path,
    account_id: &str,
) -> (
    Arc<LoroEngineHub>,
    lody_client::LoroE2eeRuntimeEngine,
    Arc<dyn loro_e2ee::E2eeStore>,
) {
    use lody_client::{ClientE2eeEngine, ClientHostBridge, KekCustodyPort, LoroE2eeRuntimeEngine};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
    };
    use loro_e2ee::{E2eeBackend, E2eeStore, SimControlCloud, SqliteE2eeStore};
    use loro_repo_client::ClientOptions;

    struct StaticAccountBackend {
        profile: ServerProfile,
        account_id: String,
    }

    #[async_trait]
    impl AuthAndAccessPort for StaticAccountBackend {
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
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId(self.account_id.clone())))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            Some(UserId(self.account_id.clone()))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for StaticAccountBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }

    impl LodyControlBackend for StaticAccountBackend {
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

    struct FileBackedKekPort {
        path: PathBuf,
        lock: parking_lot::Mutex<()>,
    }

    #[async_trait]
    impl KekCustodyPort for FileBackedKekPort {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            let _guard = self.lock.lock();
            let Ok(raw) = std::fs::read(&self.path) else {
                return Ok(None);
            };
            let map: std::collections::HashMap<String, String> =
                serde_json::from_slice(&raw).unwrap_or_default();
            Ok(map
                .get(&format!("{namespace}\0{key_id}"))
                .and_then(|h| hex::decode(h).ok()))
        }

        async fn store_kek(
            &self,
            namespace: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<()> {
            let _guard = self.lock.lock();
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.path)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.insert(format!("{namespace}\0{key_id}"), hex::encode(wrapped_kek));
            std::fs::write(&self.path, serde_json::to_vec(&map).unwrap()).map_err(|e| {
                lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
            })
        }

        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            let _guard = self.lock.lock();
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.path)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.remove(&format!("{namespace}\0{key_id}"));
            std::fs::write(&self.path, serde_json::to_vec(&map).unwrap()).map_err(|e| {
                lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
            })
        }
    }

    struct SimpleHostBridge {
        kek: FileBackedKekPort,
    }

    #[async_trait]
    impl ClientHostBridge for SimpleHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("bearer-r3".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.kek)
        }
    }

    let server_id = ServerId::official_cloud();
    let profile = ServerProfile {
        server_id,
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-r3-p0".to_string(),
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
    std::fs::create_dir_all(hub_dir).expect("mkdir hub dir");
    let hub = LoroEngineHub::open_dir(hub_dir, MachineId("m-r3-p0".to_string())).expect("open hub");
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let sqlite_store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(data_dir.join("e2ee.sqlite3")).expect("open sqlite"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let backend: Arc<dyn LodyControlBackend> = Arc::new(StaticAccountBackend {
        profile,
        account_id: account_id.to_string(),
    });
    let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(SimpleHostBridge {
        kek: FileBackedKekPort {
            path: data_dir.join("test_kek_store.json"),
            lock: parking_lot::Mutex::new(()),
        },
    });
    let sim_cloud = Arc::new(SimControlCloud::default());
    let engine = LoroE2eeRuntimeEngine::new(
        repo_client,
        backend,
        host_bridge,
        Arc::clone(&sqlite_store),
        clock,
    )
    .with_blind_backend(sim_cloud as Arc<dyn E2eeBackend>);
    engine.set_pin_store_dir(data_dir).expect("bind pins");
    (hub, engine, sqlite_store)
}

#[cfg(unix)]
fn build_r3_sqlite_e2ee_engine(
    dir: &Path,
    account_id: &str,
) -> (
    Arc<LoroEngineHub>,
    lody_client::LoroE2eeRuntimeEngine,
    Arc<dyn loro_e2ee::E2eeStore>,
) {
    build_r3_sqlite_e2ee_engine_with_hub_dir(dir, dir, account_id)
}

#[cfg(unix)]
#[tokio::test]
async fn p0_r3_repro_a_reset_retry_after_plan_write_failure_preserves_post_reset_creation_on_sqlite()
 {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let (_hub, engine, _sqlite) = build_r3_sqlite_e2ee_engine(dir.path(), "acct-a");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    let ClientReply::Json {
        data: prep_orig, ..
    } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_a_orig_01",
                "name": "Original Vault",
                "slug": "original-vault",
            }),
        )
        .await
        .expect("prepare orig")
    else {
        panic!("expected json");
    };
    let gh_orig = prep_orig["genesisHashHex"].as_str().unwrap().to_string();
    let ws_orig = WorkspaceId("ws-r3-orig".to_string());
    engine
        .execute_e2ee_command(
            &ws_orig,
            "desktop_record_created",
            json!({
                "workspaceId": ws_orig.0,
                "genesisHash": gh_orig,
                "requestId": "req_r3_repro_a_orig_01",
            }),
        )
        .await
        .expect("record orig");

    let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
    std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives dir");
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod archives read-only");

    let reset_id_a = "aaaa3333-2222-4333-8444-555555555551";
    let fail_a = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id_a,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore archives perms");
    assert!(fail_a.is_err(), "Repro A: reset must fail on archive write");
    assert!(
        dir.path()
            .join("e2ee_reset_intents")
            .join(&acct_hash)
            .join(format!("{reset_id_a}.json"))
            .exists(),
        "Repro A: durable intent must already be persisted before archive phase"
    );

    // Disk recovers; user runs a new prepareCreation producing genesis G_a.
    let ClientReply::Json {
        data: prep_post_a, ..
    } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_a_post_01",
                "name": "Post Reset Vault A",
                "slug": "post-reset-vault-a",
            }),
        )
        .await
        .expect("prepare post-a")
    else {
        panic!("expected json");
    };
    let gh_post_a = prep_post_a["genesisHashHex"].as_str().unwrap().to_string();

    // Retry the old resetId_a: must derive scope from existing archive, delete ws_orig only,
    // and leave G_a completely untouched.
    engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id_a,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("Repro A: retry reset must succeed");

    // Original workspace must be removed.
    assert!(
        engine
            .execute_e2ee_command(
                &ws_orig,
                "desktop_read_identity",
                json!({ "accountId": "acct-a", "workspaceId": ws_orig.0 }),
            )
            .await
            .is_err(),
        "Repro A: original archived workspace must be deleted"
    );

    // Post-reset creation G_a must still record and open cleanly!
    let ws_post_a = WorkspaceId("ws-r3-post-a".to_string());
    engine
        .execute_e2ee_command(
            &ws_post_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_post_a.0,
                "genesisHash": gh_post_a,
                "requestId": "req_r3_repro_a_post_01",
            }),
        )
        .await
        .expect("Repro A: post-reset creation G_a must NOT be deleted by old reset retry");
    let ClientReply::Json {
        data: open_post_a, ..
    } = engine
        .execute_e2ee_command(
            &ws_post_a,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("Repro A: open post-reset workspace must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(open_post_a["hasCurrentKey"], json!(true));
    assert_eq!(open_post_a["genesisHash"], json!(gh_post_a));

    let ClientReply::Json { data: reprep_a, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_a_post_01",
                "name": "Post Reset Vault A",
                "slug": "post-reset-vault-a",
            }),
        )
        .await
        .expect("re-prepare post-a")
    else {
        panic!("expected json");
    };
    assert_eq!(
        reprep_a["genesisHashHex"],
        json!(gh_post_a),
        "Repro A: re-preparing post-reset request must return identical genesis G_a"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p0_r3_repro_b_reset_retry_after_receipt_failure_preserves_reprepared_creation_and_recreated_ws_on_sqlite()
 {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let (_hub, engine, _sqlite) = build_r3_sqlite_e2ee_engine(dir.path(), "acct-a");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    // Seed both a pending creation R -> G0 and an existing workspace ws_reused -> G_ws0.
    let ClientReply::Json { data: prep_b0, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_b_same_01",
                "name": "Repro B Vault",
                "slug": "repro-b-vault",
            }),
        )
        .await
        .expect("prepare b0")
    else {
        panic!("expected json");
    };
    let gh_b0 = prep_b0["genesisHashHex"].as_str().unwrap().to_string();

    let ClientReply::Json { data: prep_ws0, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_b_ws_old",
                "name": "Old WS",
                "slug": "old-ws",
            }),
        )
        .await
        .expect("prepare ws0")
    else {
        panic!("expected json");
    };
    let gh_ws0 = prep_ws0["genesisHashHex"].as_str().unwrap().to_string();
    let ws_reused = WorkspaceId("ws-r3-reused".to_string());
    engine
        .execute_e2ee_command(
            &ws_reused,
            "desktop_record_created",
            json!({
                "workspaceId": ws_reused.0,
                "genesisHash": gh_ws0,
                "requestId": "req_r3_repro_b_ws_old",
            }),
        )
        .await
        .expect("record ws0");

    let receipts_acct_dir = dir.path().join("e2ee_reset_receipts").join(&acct_hash);
    std::fs::create_dir_all(&receipts_acct_dir).expect("mkdir receipts dir");
    std::fs::set_permissions(&receipts_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod receipts read-only");

    let reset_id_b = "bbbb3333-2222-4333-8444-555555555552";
    let fail_b = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id_b,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&receipts_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore receipts perms");
    assert!(fail_b.is_err(), "Repro B: reset must fail on receipt write");
    assert!(
        dir.path()
            .join("e2ee_reset_intents")
            .join(&acct_hash)
            .join(format!("{reset_id_b}.json"))
            .exists(),
        "Repro B: intent file must remain on disk until receipt is written"
    );

    // Re-prepare the SAME requestId R -> creates a new genesis G1 != G0!
    let ClientReply::Json { data: prep_b1, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_b_same_01",
                "name": "Repro B Vault",
                "slug": "repro-b-vault",
            }),
        )
        .await
        .expect("re-prepare R after reset deleted G0")
    else {
        panic!("expected json");
    };
    let gh_b1 = prep_b1["genesisHashHex"].as_str().unwrap().to_string();
    assert_ne!(
        gh_b1, gh_b0,
        "re-prepared request must have fresh genesis G1"
    );

    // Also re-create ws_reused under the exact same workspaceId with a new genesis!
    let ClientReply::Json {
        data: prep_ws_new, ..
    } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r3_repro_b_ws_new",
                "name": "Recreated Same WS",
                "slug": "recreated-same-ws",
            }),
        )
        .await
        .expect("prepare recreated same ws")
    else {
        panic!("expected json");
    };
    let gh_ws_new = prep_ws_new["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws_reused,
            "desktop_record_created",
            json!({
                "workspaceId": ws_reused.0,
                "genesisHash": gh_ws_new,
                "requestId": "req_r3_repro_b_ws_new",
            }),
        )
        .await
        .expect("record recreated ws under same workspaceId");

    // Retry reset_id_b: must NOT delete G1 (same requestId R, new genesis) or recreated ws_reused!
    engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id_b,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("Repro B: retry reset must succeed");

    // G1 must still record & open cleanly!
    let ws_post_b = WorkspaceId("ws-r3-post-b".to_string());
    engine
        .execute_e2ee_command(
            &ws_post_b,
            "desktop_record_created",
            json!({
                "workspaceId": ws_post_b.0,
                "genesisHash": gh_b1,
                "requestId": "req_r3_repro_b_same_01",
            }),
        )
        .await
        .expect("Repro B: re-prepared creation G1 must NOT be deleted by old reset retry");
    let ClientReply::Json {
        data: open_post_b, ..
    } = engine
        .execute_e2ee_command(
            &ws_post_b,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("Repro B: open ws-r3-post-b must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(open_post_b["hasCurrentKey"], json!(true));
    assert_eq!(open_post_b["genesisHash"], json!(gh_b1));

    // And the workspace recreated under ws_reused with a newer genesis must ALSO survive!
    let ClientReply::Json {
        data: open_recreated,
        ..
    } = engine
        .execute_e2ee_command(
            &ws_reused,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("Repro B: workspace recreated under same workspaceId must NOT be deleted")
    else {
        panic!("expected json");
    };
    assert_eq!(open_recreated["hasCurrentKey"], json!(true));
    assert_eq!(open_recreated["genesisHash"], json!(gh_ws_new));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r4_interrupted_archive_completes_full_reset_from_intent_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::CustodyScope;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();
    let reset_id = "cccc4444-2222-4333-8444-555555555551";

    let (gh_a, gh_b, orig_blob_a_hex, orig_blob_b_hex) = {
        let (_hub, engine, sqlite) = build_r3_sqlite_e2ee_engine_with_hub_dir(
            dir.path(),
            &dir.path().join("hub-run-1"),
            "acct-a",
        );
        let ClientReply::Json { data: prep_a, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": "req_r4_p1_ws_a_00001",
                    "name": "Vault A",
                    "slug": "vault-a",
                }),
            )
            .await
            .expect("prepare A")
        else {
            panic!("expected json");
        };
        let gh_a = prep_a["genesisHashHex"].as_str().unwrap().to_string();
        let ws_a = WorkspaceId("ws-r4-a".to_string());
        engine
            .execute_e2ee_command(
                &ws_a,
                "desktop_record_created",
                json!({
                    "workspaceId": ws_a.0,
                    "genesisHash": gh_a,
                    "requestId": "req_r4_p1_ws_a_00001",
                }),
            )
            .await
            .expect("record A");

        let ClientReply::Json { data: prep_b, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": "req_r4_p1_ws_b_00002",
                    "name": "Vault B",
                    "slug": "vault-b",
                }),
            )
            .await
            .expect("prepare B")
        else {
            panic!("expected json");
        };
        let gh_b = prep_b["genesisHashHex"].as_str().unwrap().to_string();
        let ws_b = WorkspaceId("ws-r4-b".to_string());
        engine
            .execute_e2ee_command(
                &ws_b,
                "desktop_record_created",
                json!({
                    "workspaceId": ws_b.0,
                    "genesisHash": gh_b,
                    "requestId": "req_r4_p1_ws_b_00002",
                }),
            )
            .await
            .expect("record B");

        let gid_a: [u8; 32] = hex::decode(&gh_a).unwrap().try_into().unwrap();
        let gid_b: [u8; 32] = hex::decode(&gh_b).unwrap().try_into().unwrap();
        let row_a = sqlite
            .load(&CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_a,
            })
            .await
            .unwrap()
            .expect("row A");
        let row_b = sqlite
            .load(&CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_b,
            })
            .await
            .unwrap()
            .expect("row B");

        // Write intent via a first attempt interrupted before archive writes.
        let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
        std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives acct dir");
        std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
            .expect("chmod archives acct dir");
        let err = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_id,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await;
        std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
            .expect("restore archives perms");
        assert!(err.is_err());

        // Simulate partial archive: only workspace A's versioned archive file exists on disk;
        // workspace B and creation archives are missing.
        let intent_raw = std::fs::read(
            dir.path()
                .join("e2ee_reset_intents")
                .join(&acct_hash)
                .join(format!("{reset_id}.json")),
        )
        .expect("intent must exist");
        let intent_val: Value = serde_json::from_slice(&intent_raw).unwrap();
        let ws_a_target = intent_val["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["workspaceId"] == "ws-r4-a")
            .unwrap();
        let ver_input = format!(
            "{}:{}:{}",
            ws_a_target["genesisHash"].as_str().unwrap_or(""),
            ws_a_target["custodyRev"].as_u64().unwrap(),
            ws_a_target["custodyBlobSha256"].as_str().unwrap_or(""),
        );
        let ver16 = &hex::encode(Sha256::digest(ver_input.as_bytes()))[..16];
        let partial_archive_dir = archives_acct_dir.join(reset_id);
        std::fs::create_dir_all(&partial_archive_dir).expect("mkdir partial archive");
        let ws_a_file = partial_archive_dir.join(format!(
            "workspace-{}-{ver16}.json",
            hex::encode("ws-r4-a".as_bytes())
        ));
        std::fs::write(
            &ws_a_file,
            serde_json::to_vec(&json!({
                "v": 1,
                "serverId": server_id,
                "accountId": "acct-a",
                "workspaceId": "ws-r4-a",
                "genesisHash": gh_a,
                "hasPin": true,
                "rev": row_a.rev,
                "custodyBlobHex": hex::encode(&row_a.custody_blob),
                "ledgerCheckpointCborHex": hex::encode(&row_a.ledger_checkpoint_cbor),
                "ledgerRecords": {},
                "ledgerPosition": null,
            }))
            .unwrap(),
        )
        .expect("write partial ws-a archive");

        (
            gh_a,
            gh_b,
            hex::encode(&row_a.custody_blob),
            hex::encode(&row_b.custody_blob),
        )
    };

    // Restart engine on the same data dir and retry the same resetId twice.
    let (_hub, engine, sqlite) = build_r3_sqlite_e2ee_engine_with_hub_dir(
        dir.path(),
        &dir.path().join("hub-run-2"),
        "acct-a",
    );
    let ClientReply::Json { data: retry1, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry 1 must finish archiving B and delete both A and B from intent")
    else {
        panic!("expected json");
    };
    let ClientReply::Json { data: retry2, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry 2 must return idempotent receipt")
    else {
        panic!("expected json");
    };
    assert_eq!(retry1, retry2);
    assert_eq!(retry1["skipped"], json!([]));

    // BOTH workspaces A and B must be deleted from SQLite + pins + creations.
    let gid_a: [u8; 32] = hex::decode(&gh_a).unwrap().try_into().unwrap();
    let gid_b: [u8; 32] = hex::decode(&gh_b).unwrap().try_into().unwrap();
    assert!(
        sqlite
            .load(&CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_a,
            })
            .await
            .unwrap()
            .is_none(),
        "workspace A custody must be deleted"
    );
    assert!(
        sqlite
            .load(&CustodyScope {
                server_id: server_id.clone(),
                group_id: gid_b,
            })
            .await
            .unwrap()
            .is_none(),
        "workspace B custody must ALSO be deleted"
    );
    assert!(
        engine
            .execute_e2ee_command(
                &WorkspaceId("ws-r4-b".to_string()),
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .is_err(),
        "workspace B must no longer be openable after full account reset"
    );

    // Re-preparing workspace A's original requestId must succeed cleanly (not e2ee_incomplete-local).
    let ClientReply::Json {
        data: reprep_a_fresh,
        ..
    } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r4_p1_ws_a_00001",
                "name": "Vault A",
                "slug": "vault-a",
            }),
        )
        .await
        .expect(
            "re-preparing A's request after full reset must NOT fail with e2ee_incomplete-local",
        )
    else {
        panic!("expected json");
    };
    assert_ne!(reprep_a_fresh["genesisHashHex"], json!(gh_a));

    // Archive dir must hold valid byte-exact archive files for both workspaces A and B.
    let archive_dir = dir
        .path()
        .join("e2ee_reset_archives")
        .join(&acct_hash)
        .join(reset_id);
    let mut found_a = false;
    let mut found_b = false;
    for entry in std::fs::read_dir(&archive_dir).expect("read archive dir") {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_string();
        if !name.ends_with(".json") {
            continue;
        }
        let val: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        if val["workspaceId"] == "ws-r4-a" {
            assert_eq!(val["custodyBlobHex"], json!(orig_blob_a_hex));
            found_a = true;
        } else if val["workspaceId"] == "ws-r4-b" {
            assert_eq!(val["custodyBlobHex"], json!(orig_blob_b_hex));
            found_b = true;
        }
    }
    assert!(
        found_a && found_b,
        "both A and B archives must be present and valid"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r4_corrupted_archive_custody_blob_and_per_workspace_all_or_nothing_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::CustodyScope;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let (_hub, engine, sqlite) = build_r3_sqlite_e2ee_engine(dir.path(), "acct-a");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    // --- Variant Part 1: archive written (receipt fails before delete or corrupted before retry) ---
    let ClientReply::Json { data: prep1, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r4_corrupt_ws_001",
                "name": "Corrupt Variant 1",
                "slug": "corrupt-variant-1",
            }),
        )
        .await
        .expect("prepare 1")
    else {
        panic!("expected json");
    };
    let gh1 = prep1["genesisHashHex"].as_str().unwrap().to_string();
    let ws1 = WorkspaceId("ws-r4-corrupt-1".to_string());
    engine
        .execute_e2ee_command(
            &ws1,
            "desktop_record_created",
            json!({
                "workspaceId": ws1.0,
                "genesisHash": gh1,
                "requestId": "req_r4_corrupt_ws_001",
            }),
        )
        .await
        .expect("record 1");

    // Persist intent via a failed archive attempt, then place a corrupted archive file at the
    // exact versioned filename while ws1's active state still matches the intent.
    let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
    std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives dir");
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod archives read-only");
    let reset_id_1 = "dddd4444-2222-4333-8444-555555555551";
    let fail1 = engine
        .execute_e2ee_command(
            &ws1,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws1.0,
                "resetId": reset_id_1,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore archives perms");
    assert!(fail1.is_err(), "first attempt must fail on archive write");

    let intent1_val: Value = serde_json::from_slice(
        &std::fs::read(
            dir.path()
                .join("e2ee_reset_intents")
                .join(&acct_hash)
                .join(format!("{reset_id_1}.json")),
        )
        .expect("read intent 1"),
    )
    .unwrap();
    let t1 = &intent1_val["workspaces"][0];
    let ver_input1 = format!(
        "{}:{}:{}",
        t1["genesisHash"].as_str().unwrap_or(""),
        t1["custodyRev"].as_u64().unwrap(),
        t1["custodyBlobSha256"].as_str().unwrap_or(""),
    );
    let ver16_1 = &hex::encode(Sha256::digest(ver_input1.as_bytes()))[..16];
    let archive1_dir = archives_acct_dir.join(reset_id_1);
    std::fs::create_dir_all(&archive1_dir).expect("mkdir archive1 dir");
    let ws1_arch_path = archive1_dir.join(format!(
        "workspace-{}-{ver16_1}.json",
        hex::encode(ws1.0.as_bytes())
    ));
    std::fs::write(
        &ws1_arch_path,
        serde_json::to_vec(&json!({
            "v": 1,
            "serverId": server_id,
            "accountId": "acct-a",
            "workspaceId": ws1.0,
            "genesisHash": gh1,
            "hasPin": true,
            "rev": t1["custodyRev"],
            "custodyBlobHex": "not-valid-hex!!!",
        }))
        .unwrap(),
    )
    .expect("write corrupted archive json");

    // Retry reset_id_1: must move corrupt archive file aside (not delete it), write valid key
    // archive from matching active state, and delete BOTH SQLite row and pin/ledger cleanly.
    let ClientReply::Json { data: res1, .. } = engine
        .execute_e2ee_command(
            &ws1,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws1.0,
                "resetId": reset_id_1,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry after corrupted archive must move corrupt file aside and complete cleanly")
    else {
        panic!("expected json");
    };
    assert_eq!(res1["skipped"], json!([]));

    let moved_aside_count = std::fs::read_dir(&archive1_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.contains(".invalid-"))
        })
        .count();
    assert_eq!(
        moved_aside_count, 1,
        "invalid archive file must be moved aside without deleting it"
    );

    let gid1: [u8; 32] = hex::decode(&gh1).unwrap().try_into().unwrap();
    assert!(
        sqlite
            .load(&CustodyScope {
                server_id: server_id.clone(),
                group_id: gid1,
            })
            .await
            .unwrap()
            .is_none(),
        "corrupted-archive retry must NOT leave SQLite custody row orphaned after deleting pin"
    );
    let fresh_ws1_arch: Value =
        serde_json::from_slice(&std::fs::read(&ws1_arch_path).expect("read fresh ws1 archive"))
            .unwrap();
    let fresh_blob_hex = fresh_ws1_arch["custodyBlobHex"]
        .as_str()
        .expect("fresh archive must hold valid custodyBlobHex");
    assert!(
        hex::decode(fresh_blob_hex).is_ok() && fresh_blob_hex.len() > 64,
        "fresh archive must contain real decoded custody bytes"
    );

    // --- Variant Part 2: per-workspace all-or-nothing when intent custody version mismatches ---
    let ClientReply::Json { data: prep2, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r4_allornothing_2",
                "name": "All Or Nothing 2",
                "slug": "all-or-nothing-2",
            }),
        )
        .await
        .expect("prepare 2")
    else {
        panic!("expected json");
    };
    let gh2 = prep2["genesisHashHex"].as_str().unwrap().to_string();
    let cred_hash2 = prep2["deviceCredentialHash"].as_str().unwrap().to_string();
    let ws2 = WorkspaceId("ws-r4-allornothing-2".to_string());
    engine
        .execute_e2ee_command(
            &ws2,
            "desktop_record_created",
            json!({
                "workspaceId": ws2.0,
                "genesisHash": gh2,
                "requestId": "req_r4_allornothing_2",
            }),
        )
        .await
        .expect("record 2");

    // Seed a ResetIntent whose custodyBlobSha256 does not match active state (simulating active
    // state changing after intent was written while no archive exists yet).
    let reset_id_2 = "eeee4444-2222-4333-8444-555555555552";
    let intents_acct_dir = dir.path().join("e2ee_reset_intents").join(&acct_hash);
    std::fs::create_dir_all(&intents_acct_dir).expect("mkdir intents dir");
    std::fs::write(
        intents_acct_dir.join(format!("{reset_id_2}.json")),
        serde_json::to_vec(&json!({
            "v": 1,
            "resetId": reset_id_2,
            "accountId": "acct-a",
            "serverId": server_id,
            "targetWorkspaceId": ws2.0,
            "workspaces": [{
                "workspaceId": ws2.0,
                "genesisHash": gh2,
                "custodyRev": 999,
                "custodyBlobSha256": "0000000000000000000000000000000000000000000000000000000000000000",
                "hasPin": true,
            }],
            "creations": [{
                "key": "acct-a\0req_r4_allornothing_2",
                "accountId": "acct-a",
                "requestId": "req_r4_allornothing_2",
                "genesisHashHex": gh2,
                "deviceCredentialHash": cred_hash2,
                "boundWorkspaceId": ws2.0,
            }],
        }))
        .unwrap(),
    )
    .expect("write mismatched intent 2");

    let ClientReply::Json { data: res2, .. } = engine
        .execute_e2ee_command(
            &ws2,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws2.0,
                "resetId": reset_id_2,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("reset 2")
    else {
        panic!("expected json");
    };
    let skipped2 = res2["skipped"].as_array().expect("skipped array");
    assert!(
        skipped2
            .iter()
            .any(|s| s["kind"] == "workspace" && s["id"] == ws2.0),
        "skipped list must surface the skipped workspace: {skipped2:?}"
    );
    assert!(
        skipped2
            .iter()
            .any(|s| s["kind"] == "creation" && s["id"] == "req_r4_allornothing_2"),
        "skipped list must surface the skipped creation record when workspace is kept: {skipped2:?}"
    );

    // Because ws2's custody row was kept, its pin, ledger AND creation record MUST all be kept too!
    let ClientReply::Json { data: open2, .. } = engine
        .execute_e2ee_command(
            &ws2,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("when custody row is kept, workspace MUST remain openable (all-or-nothing)")
    else {
        panic!("expected json");
    };
    assert_eq!(open2["hasCurrentKey"], json!(true));
    assert_eq!(open2["genesisHash"], json!(gh2));

    let ClientReply::Json { data: reprep2, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r4_allornothing_2",
                "name": "All Or Nothing 2",
                "slug": "all-or-nothing-2",
            }),
        )
        .await
        .expect("creation record must also be kept when workspace custody is kept")
    else {
        panic!("expected json");
    };
    assert_eq!(reprep2["genesisHashHex"], json!(gh2));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r5_interrupted_archive_then_recorded_c_survives_reset_retry_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    let (_hub, engine, _sqlite) = build_r3_sqlite_e2ee_engine_with_hub_dir(
        dir.path(),
        &dir.path().join("hub-r5-rec"),
        "acct-a",
    );

    // Seed workspaces A and B before the reset begins.
    for (req_id, ws_name, slug) in [
        ("req_r5_rec_ws_a_0001", "ws-r5-a", "ws-r5-a"),
        ("req_r5_rec_ws_b_0002", "ws-r5-b", "ws-r5-b"),
    ] {
        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": req_id,
                    "name": ws_name,
                    "slug": slug,
                }),
            )
            .await
            .expect("prepare")
        else {
            panic!("expected json");
        };
        let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
        let ws = WorkspaceId(ws_name.to_string());
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": gh,
                    "requestId": req_id,
                }),
            )
            .await
            .expect("record");
    }

    // Interrupt the archive phase by making the account archives parent dir read-only.
    let reset_id = "ffff5555-2222-4333-8444-555555555551";
    let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
    std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives acct dir");
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod archives acct dir read-only");

    let first_attempt = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore archives acct dir perms");
    assert!(
        first_attempt.is_err(),
        "first reset attempt must fail during archive write"
    );

    // After the interrupted archive, create and fully record workspace C.
    let ClientReply::Json { data: prep_c, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r5_post_ws_c_001",
                "name": "Post Reset Vault C",
                "slug": "post-reset-vault-c",
            }),
        )
        .await
        .expect("prepare C")
    else {
        panic!("expected json");
    };
    let gh_c = prep_c["genesisHashHex"].as_str().unwrap().to_string();
    let ws_c = WorkspaceId("ws-r5-c".to_string());
    engine
        .execute_e2ee_command(
            &ws_c,
            "desktop_record_created",
            json!({
                "workspaceId": ws_c.0,
                "genesisHash": gh_c,
                "requestId": "req_r5_post_ws_c_001",
            }),
        )
        .await
        .expect("record C");

    // Retry the original resetId: must delete A and B, and MUST leave C openable!
    engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry reset must succeed");

    for old_ws in ["ws-r5-a", "ws-r5-b"] {
        assert!(
            engine
                .execute_e2ee_command(
                    &WorkspaceId(old_ws.to_string()),
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_err(),
            "pre-reset workspace {old_ws} must be deleted"
        );
    }

    let ClientReply::Json { data: open_c, .. } = engine
        .execute_e2ee_command(
            &ws_c,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("workspace C created after interrupted archive MUST stay openable")
    else {
        panic!("expected json");
    };
    assert_eq!(open_c["hasCurrentKey"], json!(true));
    assert_eq!(open_c["genesisHash"], json!(gh_c));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r5_interrupted_archive_then_prepare_only_c_survives_reset_retry_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    let (_hub, engine, _sqlite) = build_r3_sqlite_e2ee_engine_with_hub_dir(
        dir.path(),
        &dir.path().join("hub-r5-prep"),
        "acct-a",
    );

    // Seed workspace A before reset.
    let ClientReply::Json { data: prep_a, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r5_prep_ws_a_001",
                "name": "Vault A",
                "slug": "vault-a",
            }),
        )
        .await
        .expect("prepare A")
    else {
        panic!("expected json");
    };
    let gh_a = prep_a["genesisHashHex"].as_str().unwrap().to_string();
    let ws_a = WorkspaceId("ws-r5-prep-a".to_string());
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a.0,
                "genesisHash": gh_a,
                "requestId": "req_r5_prep_ws_a_001",
            }),
        )
        .await
        .expect("record A");

    // Interrupt archive phase by making the account archives parent dir read-only.
    let reset_id = "ffff5555-2222-4333-8444-555555555552";
    let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
    std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives acct dir");
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod archives acct dir read-only");

    let first_attempt = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore archives acct dir perms");
    assert!(first_attempt.is_err());

    // After the interrupted archive, prepare (only) a new creation C.
    let ClientReply::Json { data: prep_c, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r5_prep_only_c_1",
                "name": "Prepare Only C",
                "slug": "prepare-only-c",
            }),
        )
        .await
        .expect("prepare-only C")
    else {
        panic!("expected json");
    };
    let gh_c = prep_c["genesisHashHex"].as_str().unwrap().to_string();

    // Retry the original resetId: must delete A and MUST preserve prepare-only C!
    engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry reset must succeed");

    // Recording and opening C must succeed cleanly!
    let ws_c = WorkspaceId("ws-r5-prep-c".to_string());
    engine
        .execute_e2ee_command(
            &ws_c,
            "desktop_record_created",
            json!({
                "workspaceId": ws_c.0,
                "genesisHash": gh_c,
                "requestId": "req_r5_prep_only_c_1",
            }),
        )
        .await
        .expect(
            "prepare-only C created after interrupted archive MUST NOT lose its creation record",
        );
    let ClientReply::Json { data: open_c, .. } = engine
        .execute_e2ee_command(
            &ws_c,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("open C must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(open_c["hasCurrentKey"], json!(true));
    assert_eq!(open_c["genesisHash"], json!(gh_c));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r5_corrupt_or_unreadable_intent_fails_closed_without_side_effects_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let (_hub, engine, _sqlite) = build_r3_sqlite_e2ee_engine_with_hub_dir(
        dir.path(),
        &dir.path().join("hub-corrupt-intent"),
        "acct-a",
    );
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r5_corrupt_intent_1",
                "name": "Protected Vault",
                "slug": "protected-vault",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("expected json");
    };
    let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
    let ws = WorkspaceId("ws-r5-protected".to_string());
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh,
                "requestId": "req_r5_corrupt_intent_1",
            }),
        )
        .await
        .expect("record");

    let intents_acct_dir = dir.path().join("e2ee_reset_intents").join(&acct_hash);
    std::fs::create_dir_all(&intents_acct_dir).expect("mkdir intents");

    // 1. Corrupt intent JSON -> fail closed with retryable error, zero archives, zero deletes.
    let reset_corrupt = "eeee5555-2222-4333-8444-555555555511";
    std::fs::write(
        intents_acct_dir.join(format!("{reset_corrupt}.json")),
        b"{not-valid-json",
    )
    .expect("write corrupt intent");
    let err_corrupt = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_corrupt,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect_err("corrupt intent must fail closed");
    assert!(
        err_corrupt.disposition.is_retryable(),
        "corrupt intent error must be retryable: {err_corrupt:?}"
    );
    assert!(
        !dir.path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(reset_corrupt)
            .exists(),
        "corrupt intent must produce zero archive writes"
    );

    // 2. Unreadable intent file (chmod 0o000) -> fail closed with retryable error, zero side effects.
    let reset_unreadable = "eeee5555-2222-4333-8444-555555555512";
    let unreadable_path = intents_acct_dir.join(format!("{reset_unreadable}.json"));
    std::fs::write(&unreadable_path, b"{}").expect("write placeholder intent");
    std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 0o000");
    let err_unreadable = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_unreadable,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o600))
        .expect("restore perms");
    let err_unreadable = err_unreadable.expect_err("unreadable intent must fail closed");
    assert!(
        err_unreadable.disposition.is_retryable(),
        "unreadable intent error must be retryable: {err_unreadable:?}"
    );
    assert!(
        !dir.path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(reset_unreadable)
            .exists(),
        "unreadable intent must produce zero archive writes"
    );

    // Active workspace must remain completely intact and openable!
    let ClientReply::Json { data: open_res, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("protected workspace must remain openable after failed intent reads")
    else {
        panic!("expected json");
    };
    assert_eq!(open_res["hasCurrentKey"], json!(true));
    assert_eq!(open_res["genesisHash"], json!(gh));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r5_every_step_boundary_failure_restart_and_retry_matches_uninterrupted_result_on_sqlite()
 {
    use async_trait::async_trait;
    use lody_client::{
        ClientE2eeEngine, ClientHostBridge, ClientReply, KekCustodyPort, LoroE2eeRuntimeEngine,
    };
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
        StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_e2ee::{
        CustodyScope, E2eeBackend, E2eeStore, GroupLocalState, SimControlCloud, SqliteE2eeStore,
        StoreError,
    };
    use loro_repo_client::ClientOptions;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct HookedSqliteStore {
        inner: Arc<SqliteE2eeStore>,
        load_count: AtomicUsize,
        save_count: AtomicUsize,
        delete_count: AtomicUsize,
        fail_on_save_n: AtomicUsize,
        fail_on_delete_n: AtomicUsize,
        chmod_dir_on_load_n: parking_lot::Mutex<Option<(usize, PathBuf, u32)>>,
        chmod_dir_after_delete_n: parking_lot::Mutex<Option<(usize, PathBuf, u32)>>,
    }

    impl HookedSqliteStore {
        fn new(inner: Arc<SqliteE2eeStore>) -> Self {
            Self {
                inner,
                load_count: AtomicUsize::new(0),
                save_count: AtomicUsize::new(0),
                delete_count: AtomicUsize::new(0),
                fail_on_save_n: AtomicUsize::new(0),
                fail_on_delete_n: AtomicUsize::new(0),
                chmod_dir_on_load_n: parking_lot::Mutex::new(None),
                chmod_dir_after_delete_n: parking_lot::Mutex::new(None),
            }
        }
    }

    #[async_trait]
    impl E2eeStore for HookedSqliteStore {
        async fn load(&self, scope: &CustodyScope) -> Result<Option<GroupLocalState>, StoreError> {
            let n = self.load_count.fetch_add(1, Ordering::SeqCst) + 1;
            if let Some((target_n, path, mode)) = self.chmod_dir_on_load_n.lock().clone()
                && n == target_n
            {
                drop(std::fs::set_permissions(
                    &path,
                    std::fs::Permissions::from_mode(mode),
                ));
            }
            self.inner.load(scope).await
        }

        async fn save_atomic(
            &self,
            scope: &CustodyScope,
            expected_rev: Option<u64>,
            state: &GroupLocalState,
        ) -> Result<u64, StoreError> {
            let n = self.save_count.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_on_save_n.load(Ordering::SeqCst) == n {
                return Err(StoreError::Storage(format!("injected save failure #{n}")));
            }
            self.inner.save_atomic(scope, expected_rev, state).await
        }

        async fn delete(&self, scope: &CustodyScope) -> Result<(), StoreError> {
            let n = self.delete_count.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_on_delete_n.load(Ordering::SeqCst) == n {
                return Err(StoreError::Storage(format!("injected delete failure #{n}")));
            }
            let res = self.inner.delete(scope).await;
            if res.is_ok()
                && let Some((target_n, path, mode)) = self.chmod_dir_after_delete_n.lock().clone()
                && n == target_n
            {
                drop(std::fs::set_permissions(
                    &path,
                    std::fs::Permissions::from_mode(mode),
                ));
            }
            res
        }
    }

    struct StaticAcctBackend {
        profile: ServerProfile,
    }
    #[async_trait]
    impl AuthAndAccessPort for StaticAcctBackend {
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
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("acct-a".to_string())))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            Some(UserId("acct-a".to_string()))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StaticAcctBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for StaticAcctBackend {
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

    struct DiskKekPort(PathBuf);
    #[async_trait]
    impl KekCustodyPort for DiskKekPort {
        async fn load_kek(&self, ns: &str, kid: &str) -> PortResult<Option<Vec<u8>>> {
            let Ok(raw) = std::fs::read(&self.0) else {
                return Ok(None);
            };
            let map: std::collections::HashMap<String, String> =
                serde_json::from_slice(&raw).unwrap_or_default();
            Ok(map
                .get(&format!("{ns}\0{kid}"))
                .and_then(|h| hex::decode(h).ok()))
        }
        async fn store_kek(&self, ns: &str, kid: &str, bytes: &[u8]) -> PortResult<()> {
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.0)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.insert(format!("{ns}\0{kid}"), hex::encode(bytes));
            std::fs::write(&self.0, serde_json::to_vec(&map).unwrap())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
        async fn delete_kek(&self, ns: &str, kid: &str) -> PortResult<()> {
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.0)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.remove(&format!("{ns}\0{kid}"));
            std::fs::write(&self.0, serde_json::to_vec(&map).unwrap())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
    }
    struct DiskHostBridge(DiskKekPort);
    #[async_trait]
    impl ClientHostBridge for DiskHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("bearer-step".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.0)
        }
    }

    fn open_engine(
        data_dir: &Path,
        hub_name: &str,
        store: Arc<dyn E2eeStore>,
    ) -> (Arc<LoroEngineHub>, LoroE2eeRuntimeEngine) {
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-step".to_string(),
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
        let hub_dir = data_dir.join(hub_name);
        std::fs::create_dir_all(&hub_dir).expect("mkdir hub");
        let hub =
            LoroEngineHub::open_dir(&hub_dir, MachineId("m-step".to_string())).expect("open hub");
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(StaticAcctBackend { profile }),
            Arc::new(DiskHostBridge(DiskKekPort(
                data_dir.join("step_kek_store.json"),
            ))),
            store,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::new(SimControlCloud::default()) as Arc<dyn E2eeBackend>);
        engine.set_pin_store_dir(data_dir).expect("bind pins");
        (hub, engine)
    }

    #[derive(Clone, Copy, Debug)]
    enum Boundary {
        IntentWrite,
        ArchiveWs1,
        ArchiveWs2,
        ArchiveCreation,
        DeleteWs1Custody,
        DeleteWs1Pin,
        DeleteWs1Ledger,
        DeleteWs2Custody,
        ReceiptWrite,
    }

    let boundaries = [
        Boundary::IntentWrite,
        Boundary::ArchiveWs1,
        Boundary::ArchiveWs2,
        Boundary::ArchiveCreation,
        Boundary::DeleteWs1Custody,
        Boundary::DeleteWs1Pin,
        Boundary::DeleteWs1Ledger,
        Boundary::DeleteWs2Custody,
        Boundary::ReceiptWrite,
    ];

    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    for (idx, boundary) in boundaries.into_iter().enumerate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let sqlite =
            Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
        let hooked = Arc::new(HookedSqliteStore::new(Arc::clone(&sqlite)));
        let reset_id = format!("aaaa5555-2222-4333-8444-5555555555{:02x}", idx + 1);

        let (gh_a, gh_b, blob_a_hex, blob_b_hex) = {
            let (_hub1, engine1) = open_engine(
                dir.path(),
                "hub-1",
                Arc::clone(&hooked) as Arc<dyn E2eeStore>,
            );

            // Seed two recorded workspaces (ws-step-a, ws-step-b) plus one pending creation.
            let mut ghs = Vec::new();
            for (req_id, ws_id, slug) in [
                ("req_step_ws_a_00001", "ws-step-a", "ws-step-a"),
                ("req_step_ws_b_00002", "ws-step-b", "ws-step-b"),
            ] {
                let ClientReply::Json { data: prep, .. } = engine1
                    .execute_e2ee_command(
                        &acct_ws,
                        "desktop_prepare_creation",
                        json!({
                            "accountId": "acct-a",
                            "requestId": req_id,
                            "name": ws_id,
                            "slug": slug,
                        }),
                    )
                    .await
                    .expect("prepare")
                else {
                    panic!("expected json");
                };
                let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
                let ws = WorkspaceId(ws_id.to_string());
                engine1
                    .execute_e2ee_command(
                        &ws,
                        "desktop_record_created",
                        json!({
                            "workspaceId": ws.0,
                            "genesisHash": gh,
                            "requestId": req_id,
                        }),
                    )
                    .await
                    .expect("record");
                ghs.push(gh);
            }
            engine1
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_prepare_creation",
                    json!({
                        "accountId": "acct-a",
                        "requestId": "req_step_pending_03",
                        "name": "Pending 3",
                        "slug": "pending-3",
                    }),
                )
                .await
                .expect("prepare pending 3");

            let gid_a: [u8; 32] = hex::decode(&ghs[0]).unwrap().try_into().unwrap();
            let gid_b: [u8; 32] = hex::decode(&ghs[1]).unwrap().try_into().unwrap();
            let blob_a_hex = hex::encode(
                sqlite
                    .load(&CustodyScope {
                        server_id: server_id.clone(),
                        group_id: gid_a,
                    })
                    .await
                    .unwrap()
                    .unwrap()
                    .custody_blob,
            );
            let blob_b_hex = hex::encode(
                sqlite
                    .load(&CustodyScope {
                        server_id: server_id.clone(),
                        group_id: gid_b,
                    })
                    .await
                    .unwrap()
                    .unwrap()
                    .custody_blob,
            );

            // Reset hook counters right before injecting the failure for this boundary.
            hooked.load_count.store(0, Ordering::SeqCst);
            hooked.save_count.store(0, Ordering::SeqCst);
            hooked.delete_count.store(0, Ordering::SeqCst);

            let intents_dir = dir.path().join("e2ee_reset_intents").join(&acct_hash);
            let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
            let archive_dir = archives_acct_dir.join(&reset_id);
            let receipts_dir = dir.path().join("e2ee_reset_receipts").join(&acct_hash);
            let ledger_dir = dir.path().join("e2ee_ledger_records");

            let mut restore_paths: Vec<(PathBuf, u32)> = Vec::new();
            match boundary {
                Boundary::IntentWrite => {
                    std::fs::create_dir_all(&intents_dir).unwrap();
                    std::fs::set_permissions(&intents_dir, std::fs::Permissions::from_mode(0o500))
                        .unwrap();
                    restore_paths.push((intents_dir.clone(), 0o700));
                }
                Boundary::ArchiveWs1 => {
                    std::fs::create_dir_all(&archives_acct_dir).unwrap();
                    std::fs::set_permissions(
                        &archives_acct_dir,
                        std::fs::Permissions::from_mode(0o500),
                    )
                    .unwrap();
                    restore_paths.push((archives_acct_dir.clone(), 0o700));
                }
                Boundary::ArchiveWs2 => {
                    // Phase 1 loads ws-a (1) and ws-b (2). Phase 2 loads ws-a (3), writes ws-a
                    // archive file, then loads ws-b (4) -> chmod archive_dir read-only right then!
                    *hooked.chmod_dir_on_load_n.lock() = Some((4, archive_dir.clone(), 0o500));
                    restore_paths.push((archive_dir.clone(), 0o700));
                }
                Boundary::ArchiveCreation => {
                    // Fail right before the first Phase 3 write so Phase 1 + Phase 2 write the
                    // intent and both workspace archive files cleanly with zero SQLite mutations,
                    // then remove only creation-*.json and chmod archive_dir 0o500 so retrying
                    // keeps both valid workspace archives and fails on writing creation archive 1.
                    hooked.fail_on_save_n.store(1, Ordering::SeqCst);
                    let prep_fail = engine1
                        .execute_e2ee_command(
                            &acct_ws,
                            "desktop_reset_identity",
                            json!({
                                "resetId": reset_id,
                                "confirm": true,
                                "expectedAccountId": "acct-a",
                            }),
                        )
                        .await;
                    hooked.fail_on_save_n.store(0, Ordering::SeqCst);
                    assert!(prep_fail.is_err());
                    for entry in std::fs::read_dir(&archive_dir).unwrap() {
                        let p = entry.unwrap().path();
                        if p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with("creation-"))
                        {
                            std::fs::remove_file(&p).unwrap();
                        }
                    }
                    let (_hub1b, engine1b) = open_engine(
                        dir.path(),
                        "hub-1b",
                        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                    );
                    std::fs::set_permissions(&archive_dir, std::fs::Permissions::from_mode(0o500))
                        .unwrap();
                    let fail_creation_arch = engine1b
                        .execute_e2ee_command(
                            &acct_ws,
                            "desktop_reset_identity",
                            json!({
                                "resetId": reset_id,
                                "confirm": true,
                                "expectedAccountId": "acct-a",
                            }),
                        )
                        .await;
                    std::fs::set_permissions(&archive_dir, std::fs::Permissions::from_mode(0o700))
                        .unwrap();
                    assert!(
                        fail_creation_arch.is_err(),
                        "boundary {boundary:?}: must fail when writing creation archive"
                    );
                    let ws_files = std::fs::read_dir(&archive_dir)
                        .unwrap()
                        .filter_map(|e| e.ok())
                        .filter(|e| {
                            e.file_name()
                                .to_str()
                                .is_some_and(|n| n.starts_with("workspace-"))
                        })
                        .count();
                    assert_eq!(
                        ws_files, 2,
                        "both ws archives must exist before creation fail"
                    );
                    restore_paths.clear();
                }
                Boundary::DeleteWs1Custody => {
                    hooked.fail_on_delete_n.store(1, Ordering::SeqCst);
                }
                Boundary::DeleteWs1Pin => {
                    *hooked.chmod_dir_after_delete_n.lock() =
                        Some((1, dir.path().to_path_buf(), 0o500));
                    restore_paths.push((dir.path().to_path_buf(), 0o700));
                }
                Boundary::DeleteWs1Ledger => {
                    std::fs::set_permissions(&ledger_dir, std::fs::Permissions::from_mode(0o500))
                        .unwrap();
                    restore_paths.push((ledger_dir.clone(), 0o700));
                }
                Boundary::DeleteWs2Custody => {
                    hooked.fail_on_delete_n.store(2, Ordering::SeqCst);
                }
                Boundary::ReceiptWrite => {
                    std::fs::create_dir_all(&receipts_dir).unwrap();
                    std::fs::set_permissions(&receipts_dir, std::fs::Permissions::from_mode(0o500))
                        .unwrap();
                    restore_paths.push((receipts_dir.clone(), 0o700));
                }
            }

            if !matches!(boundary, Boundary::ArchiveCreation) {
                let first_res = engine1
                    .execute_e2ee_command(
                        &acct_ws,
                        "desktop_reset_identity",
                        json!({
                            "resetId": reset_id,
                            "confirm": true,
                            "expectedAccountId": "acct-a",
                        }),
                    )
                    .await;
                for (p, mode) in &restore_paths {
                    drop(std::fs::set_permissions(
                        p,
                        std::fs::Permissions::from_mode(*mode),
                    ));
                }
                let err = first_res
                    .expect_err(&format!("boundary {boundary:?}: first attempt must fail"));
                if matches!(boundary, Boundary::IntentWrite) {
                    assert!(
                        err.disposition.is_retryable(),
                        "intent write failure must be retryable: {err:?}"
                    );
                    assert!(
                        !archive_dir.exists(),
                        "intent write failure must leave zero archive side effects"
                    );
                }
            }

            (ghs[0].clone(), ghs[1].clone(), blob_a_hex, blob_b_hex)
        };

        // Restart into a fresh engine on the same data_dir with clean SqliteE2eeStore.
        let (_hub2, engine2) = open_engine(
            dir.path(),
            "hub-2",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
        );

        // For every boundary AFTER intent was written, create a non-target workspace C and a
        // non-target prepare-only creation D before retrying the original resetId.
        let non_target_state = if !matches!(boundary, Boundary::IntentWrite) {
            let ClientReply::Json { data: prep_c, .. } = engine2
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_prepare_creation",
                    json!({
                        "accountId": "acct-a",
                        "requestId": "req_step_nontarget_c",
                        "name": "Non-Target C",
                        "slug": "non-target-c",
                    }),
                )
                .await
                .expect("prepare C")
            else {
                panic!("expected json");
            };
            let gh_c = prep_c["genesisHashHex"].as_str().unwrap().to_string();
            let ws_c = WorkspaceId("ws-step-c".to_string());
            engine2
                .execute_e2ee_command(
                    &ws_c,
                    "desktop_record_created",
                    json!({
                        "workspaceId": ws_c.0,
                        "genesisHash": gh_c,
                        "requestId": "req_step_nontarget_c",
                    }),
                )
                .await
                .expect("record C");

            let ClientReply::Json { data: prep_d, .. } = engine2
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_prepare_creation",
                    json!({
                        "accountId": "acct-a",
                        "requestId": "req_step_nontarget_d",
                        "name": "Non-Target D",
                        "slug": "non-target-d",
                    }),
                )
                .await
                .expect("prepare D")
            else {
                panic!("expected json");
            };
            let gh_d = prep_d["genesisHashHex"].as_str().unwrap().to_string();
            Some((gh_c, gh_d))
        } else {
            None
        };

        // Retry with the exact same resetId -> must converge cleanly to uninterrupted result!
        let ClientReply::Json { data: retry1, .. } = engine2
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_id,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .unwrap_or_else(|e| panic!("boundary {boundary:?}: retry must succeed: {e:?}"))
        else {
            panic!("expected json");
        };
        let ClientReply::Json { data: retry2, .. } = engine2
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_id,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("second retry must return idempotent receipt")
        else {
            panic!("expected json");
        };
        assert_eq!(retry1, retry2, "boundary {boundary:?}: receipt idempotent");
        assert_eq!(
            retry1["skipped"],
            json!([]),
            "boundary {boundary:?}: no targets should be skipped"
        );

        // Both target workspaces A and B must be deleted from SQLite and unopenable.
        for (ws_id, gh) in [("ws-step-a", &gh_a), ("ws-step-b", &gh_b)] {
            let gid: [u8; 32] = hex::decode(gh).unwrap().try_into().unwrap();
            assert!(
                sqlite
                    .load(&CustodyScope {
                        server_id: server_id.clone(),
                        group_id: gid,
                    })
                    .await
                    .unwrap()
                    .is_none(),
                "boundary {boundary:?}: {ws_id} custody must be deleted"
            );
            assert!(
                engine2
                    .execute_e2ee_command(
                        &WorkspaceId(ws_id.to_string()),
                        "desktop_open",
                        json!({ "expectedAccountId": "acct-a" }),
                    )
                    .await
                    .is_err(),
                "boundary {boundary:?}: {ws_id} must not be openable"
            );
        }

        // Byte-exact archive files must exist for both A and B plus all 3 target creations.
        let archive_dir = dir
            .path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(&reset_id);
        let mut archived_blobs = std::collections::HashMap::new();
        let mut archived_creations = std::collections::HashSet::new();
        for entry in std::fs::read_dir(&archive_dir).expect("read archive dir") {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_str().unwrap().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let val: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            if name.starts_with("workspace-") {
                archived_blobs.insert(
                    val["workspaceId"].as_str().unwrap().to_string(),
                    val["custodyBlobHex"].as_str().unwrap().to_string(),
                );
            } else if name.starts_with("creation-") {
                archived_creations.insert(val["entry"]["requestId"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(
            archived_blobs.get("ws-step-a").map(String::as_str),
            Some(blob_a_hex.as_str()),
            "boundary {boundary:?}: ws-step-a archive must match original bytes"
        );
        assert_eq!(
            archived_blobs.get("ws-step-b").map(String::as_str),
            Some(blob_b_hex.as_str()),
            "boundary {boundary:?}: ws-step-b archive must match original bytes"
        );
        assert_eq!(
            archived_creations.len(),
            3,
            "boundary {boundary:?}: all 3 target creation archives must exist"
        );

        // Non-target workspace C and prepare-only creation D must be completely untouched!
        if let Some((gh_c, gh_d)) = non_target_state {
            let ClientReply::Json { data: open_c, .. } = engine2
                .execute_e2ee_command(
                    &WorkspaceId("ws-step-c".to_string()),
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .unwrap_or_else(|e| {
                    panic!("boundary {boundary:?}: non-target C must stay openable: {e:?}")
                })
            else {
                panic!("expected json");
            };
            assert_eq!(open_c["hasCurrentKey"], json!(true));
            assert_eq!(open_c["genesisHash"], json!(gh_c));

            let ws_d = WorkspaceId("ws-step-d".to_string());
            engine2
                .execute_e2ee_command(
                    &ws_d,
                    "desktop_record_created",
                    json!({
                        "workspaceId": ws_d.0,
                        "genesisHash": gh_d,
                        "requestId": "req_step_nontarget_d",
                    }),
                )
                .await
                .unwrap_or_else(|e| {
                    panic!("boundary {boundary:?}: non-target D must record cleanly: {e:?}")
                });
            let ClientReply::Json { data: open_d, .. } = engine2
                .execute_e2ee_command(
                    &ws_d,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .expect("open D")
            else {
                panic!("expected json");
            };
            assert_eq!(open_d["hasCurrentKey"], json!(true));
            assert_eq!(open_d["genesisHash"], json!(gh_d));
        }
    }
}

#[cfg(unix)]
struct PauseHookSqliteStore {
    inner: Arc<loro_e2ee::SqliteE2eeStore>,
    load_count: std::sync::atomic::AtomicUsize,
    pause_on_load_n: std::sync::atomic::AtomicUsize,
    paused_tx: parking_lot::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

#[cfg(unix)]
impl PauseHookSqliteStore {
    fn new(inner: Arc<loro_e2ee::SqliteE2eeStore>) -> Self {
        Self {
            inner,
            load_count: std::sync::atomic::AtomicUsize::new(0),
            pause_on_load_n: std::sync::atomic::AtomicUsize::new(0),
            paused_tx: parking_lot::Mutex::new(None),
            resume_rx: tokio::sync::Mutex::new(None),
        }
    }

    async fn arm_pause_after_load(
        &self,
        load_n: usize,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (ptx, prx) = tokio::sync::oneshot::channel();
        let (rtx, rrx) = tokio::sync::oneshot::channel();
        self.load_count
            .store(0, std::sync::atomic::Ordering::SeqCst);
        self.pause_on_load_n
            .store(load_n, std::sync::atomic::Ordering::SeqCst);
        *self.paused_tx.lock() = Some(ptx);
        *self.resume_rx.lock().await = Some(rrx);
        (prx, rtx)
    }
}

#[cfg(unix)]
#[async_trait::async_trait]
impl loro_e2ee::E2eeStore for PauseHookSqliteStore {
    async fn load(
        &self,
        scope: &loro_e2ee::CustodyScope,
    ) -> Result<Option<loro_e2ee::GroupLocalState>, loro_e2ee::StoreError> {
        let res = self.inner.load(scope).await;
        let n = self
            .load_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        let target = self
            .pause_on_load_n
            .load(std::sync::atomic::Ordering::SeqCst);
        if target > 0 && n == target {
            if let Some(tx) = self.paused_tx.lock().take() {
                let _sent = tx.send(());
            }
            let rx = self.resume_rx.lock().await.take();
            if let Some(rx) = rx {
                drop(rx.await);
            }
        }
        res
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

#[cfg(unix)]
fn build_r6_sqlite_e2ee_engine(
    data_dir: &Path,
    hub_name: &str,
    account_id: &str,
    store: Arc<dyn loro_e2ee::E2eeStore>,
) -> (Arc<LoroEngineHub>, Arc<lody_client::LoroE2eeRuntimeEngine>) {
    use async_trait::async_trait;
    use lody_client::{ClientHostBridge, KekCustodyPort, LoroE2eeRuntimeEngine};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
        StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_e2ee::{E2eeBackend, SimControlCloud};
    use loro_repo_client::ClientOptions;

    struct StaticAcctBackend {
        profile: ServerProfile,
        account_id: String,
    }
    #[async_trait]
    impl AuthAndAccessPort for StaticAcctBackend {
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
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId(self.account_id.clone())))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            Some(UserId(self.account_id.clone()))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StaticAcctBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for StaticAcctBackend {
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

    struct DiskKekPort(PathBuf, parking_lot::Mutex<()>);
    #[async_trait]
    impl KekCustodyPort for DiskKekPort {
        async fn load_kek(&self, ns: &str, kid: &str) -> PortResult<Option<Vec<u8>>> {
            let _g = self.1.lock();
            let Ok(raw) = std::fs::read(&self.0) else {
                return Ok(None);
            };
            let map: std::collections::HashMap<String, String> =
                serde_json::from_slice(&raw).unwrap_or_default();
            Ok(map
                .get(&format!("{ns}\0{kid}"))
                .and_then(|h| hex::decode(h).ok()))
        }
        async fn store_kek(&self, ns: &str, kid: &str, bytes: &[u8]) -> PortResult<()> {
            let _g = self.1.lock();
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.0)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.insert(format!("{ns}\0{kid}"), hex::encode(bytes));
            std::fs::write(&self.0, serde_json::to_vec(&map).unwrap())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
        async fn delete_kek(&self, ns: &str, kid: &str) -> PortResult<()> {
            let _g = self.1.lock();
            let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.0)
                .ok()
                .and_then(|raw| serde_json::from_slice(&raw).ok())
                .unwrap_or_default();
            map.remove(&format!("{ns}\0{kid}"));
            std::fs::write(&self.0, serde_json::to_vec(&map).unwrap())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
    }
    struct DiskHostBridge(DiskKekPort);
    #[async_trait]
    impl ClientHostBridge for DiskHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("bearer-r6".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.0)
        }
    }

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-r6".to_string(),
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
    let hub_dir = data_dir.join(hub_name);
    std::fs::create_dir_all(&hub_dir).expect("mkdir hub");
    let hub = LoroEngineHub::open_dir(&hub_dir, MachineId("m-r6".to_string())).expect("open hub");
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(StaticAcctBackend {
                profile,
                account_id: account_id.to_string(),
            }),
            Arc::new(DiskHostBridge(DiskKekPort(
                data_dir.join("r6_kek_store.json"),
                parking_lot::Mutex::new(()),
            ))),
            store,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::new(SimControlCloud::default()) as Arc<dyn E2eeBackend>),
    );
    engine.set_pin_store_dir(data_dir).expect("bind pins");
    (hub, engine)
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r6_check_and_delete_atomic_against_concurrent_rewrap_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::{CustodyScope, E2eeStore, SqliteE2eeStore};
    use serde_json::json;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let hooked = Arc::new(PauseHookSqliteStore::new(Arc::clone(&sqlite)));
    let (_hub, engine) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-rewrap",
        "acct-a",
        Arc::clone(&hooked) as Arc<dyn E2eeStore>,
    );
    let acct_ws = WorkspaceId("__account__".to_string());
    let server_id = ServerId::official_cloud().as_str().to_string();

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_rewrap_000001",
                "name": "Rewrap Vault",
                "slug": "rewrap-vault",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("expected json");
    };
    let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
    let ws = WorkspaceId("ws-r6-rewrap".to_string());
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh,
                "requestId": "req_r6_rewrap_000001",
            }),
        )
        .await
        .expect("record");

    let gid: [u8; 32] = hex::decode(&gh).unwrap().try_into().unwrap();
    let scope = CustodyScope {
        server_id: server_id.clone(),
        group_id: gid,
    };
    let rev_before = sqlite.load(&scope).await.unwrap().expect("row before").rev;

    // Phase 1 load (#1) -> Phase 2 load (#2) -> Phase 3 load (#3, right before store.delete()).
    let (paused_rx, resume_tx) = hooked.arm_pause_after_load(3).await;
    let engine_reset = Arc::clone(&engine);
    let ws_reset = ws.clone();
    let reset_handle = tokio::spawn(async move {
        engine_reset
            .execute_e2ee_command(
                &ws_reset,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_reset.0,
                    "resetId": "aaaa6666-2222-4333-8444-555555555501",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
    });

    paused_rx.await.expect("reset paused right before delete");

    // Simulate a concurrent KEK rewrap on the exact same workspace while reset is paused
    // between its version check load and SQLite delete (using a second engine handle sharing
    // the exact same SQLite DB & KEK store, so SQLite rev bumps and custody_blob changes).
    let (_hub2, engine2) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-rewrap-peer",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
    );
    engine2
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("peer open before rewrap");
    engine2
        .execute_e2ee_command(
            &ws,
            "rewrap_kek",
            json!({
                "newKeyId": "e2ee-dek-v2",
            }),
        )
        .await
        .expect("concurrent rewrap_kek must succeed");

    let row_after_rewrap = sqlite
        .load(&scope)
        .await
        .unwrap()
        .expect("rewrapped row must exist");
    assert!(
        row_after_rewrap.rev > rev_before,
        "rewrap must advance rev ({} > {})",
        row_after_rewrap.rev,
        rev_before
    );

    // Resume reset: conditional SQLite delete MUST detect rev mismatch, skip deleting the new
    // custody/pin/ledger/creation, and report the workspace in `skipped`!
    resume_tx.send(()).expect("resume reset");
    let ClientReply::Json {
        data: reset_res, ..
    } = reset_handle
        .await
        .expect("join reset")
        .expect("reset completes with skip")
    else {
        panic!("expected json");
    };

    let row_after_reset = sqlite
        .load(&scope)
        .await
        .unwrap()
        .expect("newly rewrapped custody MUST NOT be deleted by stale reset");
    assert_eq!(
        row_after_reset.rev, row_after_rewrap.rev,
        "rewrapped custody rev must be preserved"
    );
    assert_eq!(
        row_after_reset.custody_blob, row_after_rewrap.custody_blob,
        "rewrapped custody blob must be preserved byte-for-byte"
    );
    let skipped = reset_res["skipped"].as_array().expect("skipped array");
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "workspace" && s["id"] == ws.0),
        "skipped must report the rewrapped workspace: {skipped:?}"
    );
    let ClientReply::Json { data: open_res, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("rewrapped workspace MUST stay openable")
    else {
        panic!("expected json");
    };
    assert_eq!(open_res["hasCurrentKey"], json!(true));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r6_concurrent_resets_and_recreate_never_delete_new_pin_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::GenesisHash;
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let hooked = Arc::new(PauseHookSqliteStore::new(Arc::clone(&sqlite)));
    let (_hub, engine) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-concur-reset",
        "acct-a",
        Arc::clone(&hooked) as Arc<dyn E2eeStore>,
    );
    let acct_ws = WorkspaceId("__account__".to_string());

    let ClientReply::Json { data: prep1, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_concur_ws_001",
                "name": "Concur Vault 1",
                "slug": "concur-vault-1",
            }),
        )
        .await
        .expect("prepare 1")
    else {
        panic!("expected json");
    };
    let gh1 = prep1["genesisHashHex"].as_str().unwrap().to_string();
    let ws = WorkspaceId("ws-r6-concur".to_string());
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh1,
                "requestId": "req_r6_concur_ws_001",
            }),
        )
        .await
        .expect("record 1");

    // Pause Reset 1 (R1) at Phase 3 load (#3), right after it already read pin G1.
    let (paused_rx, resume_tx) = hooked.arm_pause_after_load(3).await;
    let engine_r1 = Arc::clone(&engine);
    let r1_handle = tokio::spawn(async move {
        engine_r1
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_reset_identity",
                json!({
                    "resetId": "bbbb6666-2222-4333-8444-555555555501",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
    });
    paused_rx.await.expect("R1 paused at Phase 3 load");

    // Spawn Reset 2 (R2, different resetId) concurrently on the same account.
    // Because resets for the same account MUST be serialized, R2 must wait until R1 completes.
    let (r2_done_tx, mut r2_done_rx) = tokio::sync::oneshot::channel();
    let engine_r2 = Arc::clone(&engine);
    let r2_handle = tokio::spawn(async move {
        let res = engine_r2
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_reset_identity",
                json!({
                    "resetId": "bbbb6666-2222-4333-8444-555555555502",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await;
        let _sent = r2_done_tx.send(());
        res
    });
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }
    assert!(
        r2_done_rx.try_recv().is_err(),
        "concurrent Reset 2 on the same account MUST be serialized behind Reset 1"
    );
    assert_eq!(
        hooked.load_count.load(std::sync::atomic::Ordering::SeqCst),
        3,
        "Reset 2 must not even begin Phase 1/2 store loads while Reset 1 holds account reset lock"
    );

    // Resume R1, let both R1 and R2 finish.
    resume_tx.send(()).expect("resume R1");
    r1_handle.await.expect("join R1").expect("R1 succeeds");
    r2_handle.await.expect("join R2").expect("R2 succeeds");

    // Sub-case B: Recreate W with G2, start R3 paused at Phase 3 load, replace pin with a newer
    // genesis G3 while R3 is paused (testing atomic conditional pin removal under pin lock).
    let ClientReply::Json { data: prep2, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_concur_ws_002",
                "name": "Concur Vault 2",
                "slug": "concur-vault-2",
            }),
        )
        .await
        .expect("prepare 2")
    else {
        panic!("expected json");
    };
    let gh2 = prep2["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh2,
                "requestId": "req_r6_concur_ws_002",
            }),
        )
        .await
        .expect("record 2");

    let (paused3_rx, resume3_tx) = hooked.arm_pause_after_load(3).await;
    let engine_r3 = Arc::clone(&engine);
    let ws_r3 = ws.clone();
    let r3_handle = tokio::spawn(async move {
        engine_r3
            .execute_e2ee_command(
                &ws_r3,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_r3.0,
                    "resetId": "bbbb6666-2222-4333-8444-555555555503",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
    });
    paused3_rx.await.expect("R3 paused at Phase 3 load");

    // Out-of-band delete G2 & recreate same workspaceId with genesis G3 on a peer engine.
    let (_hub_peer, engine_peer) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-concur-peer",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
    );
    engine_peer
        .execute_e2ee_command(
            &ws,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws.0,
                "resetId": "bbbb6666-2222-4333-8444-555555555504",
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("peer reset G2");
    let ClientReply::Json { data: prep3, .. } = engine_peer
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_concur_ws_003",
                "name": "Concur Vault 3",
                "slug": "concur-vault-3",
            }),
        )
        .await
        .expect("prepare 3")
    else {
        panic!("expected json");
    };
    let gh3 = prep3["genesisHashHex"].as_str().unwrap().to_string();
    engine_peer
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh3,
                "requestId": "req_r6_concur_ws_003",
            }),
        )
        .await
        .expect("record 3");
    // Reload engine's pins so its in-memory pin reflects G3 (or disk pin is already G3!).
    let gid3: [u8; 32] = hex::decode(&gh3).unwrap().try_into().unwrap();
    drop(engine.set_pin_store_dir(dir.path()));
    let _ = GenesisHash::from_bytes(gid3);

    resume3_tx.send(()).expect("resume R3");
    r3_handle.await.expect("join R3").expect("R3 finishes");

    // Restart clean engine and verify ws (G3) is still openable and its pin was NOT deleted by R3!
    let (_hub_final, engine_final) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-concur-final",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
    );
    let ClientReply::Json { data: open3, .. } = engine_final
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("recreated workspace G3 MUST remain openable and not lose its pin")
    else {
        panic!("expected json");
    };
    assert_eq!(open3["hasCurrentKey"], json!(true));
    assert_eq!(open3["genesisHash"], json!(gh3));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r6_creation_record_progress_during_reset_is_skipped_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let hooked = Arc::new(PauseHookSqliteStore::new(Arc::clone(&sqlite)));
    let (_hub, engine) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-p12",
        "acct-a",
        Arc::clone(&hooked) as Arc<dyn E2eeStore>,
    );
    let acct_ws = WorkspaceId("__account__".to_string());

    // Seed sibling workspace A so Phase 3 has a deterministic pause hook point right after Phase 2
    // archived request R (Prepared) and right before Phase 3's creation deletion runs.
    let ClientReply::Json { data: prep_a, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_p12_ws_a_001",
                "name": "Sibling A",
                "slug": "sibling-a",
            }),
        )
        .await
        .expect("prepare A")
    else {
        panic!("expected json");
    };
    let gh_a = prep_a["genesisHashHex"].as_str().unwrap().to_string();
    let ws_a = WorkspaceId("ws-r6-p12-a".to_string());
    engine
        .execute_e2ee_command(
            &ws_a,
            "desktop_record_created",
            json!({
                "workspaceId": ws_a.0,
                "genesisHash": gh_a,
                "requestId": "req_r6_p12_ws_a_001",
            }),
        )
        .await
        .expect("record A");

    // Prepare request R (stays `Prepared`, `bound_workspace_id: None`).
    let ClientReply::Json { data: prep_r, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_p12_target_r1",
                "name": "Target R",
                "slug": "target-r",
            }),
        )
        .await
        .expect("prepare R")
    else {
        panic!("expected json");
    };
    let gh_r = prep_r["genesisHashHex"].as_str().unwrap().to_string();

    // Pause full-account reset at Phase 3 load #3 (workspace A's Phase 3 load, AFTER Phase 2
    // archived R as `Prepared` and BEFORE Phase 3 deletes creations).
    let (paused_rx, resume_tx) = hooked.arm_pause_after_load(3).await;
    let engine_reset = Arc::clone(&engine);
    let reset_handle = tokio::spawn(async move {
        engine_reset
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_reset_identity",
                json!({
                    "resetId": "cccc6666-2222-4333-8444-555555555501",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
    });
    paused_rx
        .await
        .expect("reset paused before Phase 3 creation delete");

    // While reset is paused: run `desktop_record_created` for R, allowing rebind + `Rebound`
    // journal persistence to succeed while forcing the pin write to fail (EISDIR on pin file)!
    let pins_path = dir.path().join("workspace_mode_pins.json");
    let pins_backup = dir.path().join("workspace_mode_pins.json.bak");
    std::fs::rename(&pins_path, &pins_backup).expect("backup pins file");
    std::fs::create_dir(&pins_path).expect("place dir at pins path so pin write fails");

    let ws_r = WorkspaceId("ws-r6-p12-r".to_string());
    let rec_err = engine
        .execute_e2ee_command(
            &ws_r,
            "desktop_record_created",
            json!({
                "workspaceId": ws_r.0,
                "genesisHash": gh_r,
                "requestId": "req_r6_p12_target_r1",
            }),
        )
        .await;
    std::fs::remove_dir(&pins_path).expect("remove dir at pins path");
    std::fs::rename(&pins_backup, &pins_path).expect("restore pins file");
    assert!(
        rec_err.is_err(),
        "record_created must fail at pin write after reaching Rebound"
    );

    // Resume reset: R has progressed from Prepared -> Rebound with bound_workspace_id = ws-r6-p12-r!
    // Reset MUST NOT delete R's creation record and MUST report R in `skipped`.
    resume_tx.send(()).expect("resume reset");
    let ClientReply::Json {
        data: reset_res, ..
    } = reset_handle
        .await
        .expect("join reset")
        .expect("reset succeeds")
    else {
        panic!("expected json");
    };

    let skipped = reset_res["skipped"].as_array().expect("skipped array");
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "creation" && s["id"] == "req_r6_p12_target_r1"),
        "skipped must report progressed creation R: {skipped:?}"
    );

    // Retrying record_created + open for R MUST succeed, and re-prepare MUST yield identical genesis!
    engine
        .execute_e2ee_command(
            &ws_r,
            "desktop_record_created",
            json!({
                "workspaceId": ws_r.0,
                "genesisHash": gh_r,
                "requestId": "req_r6_p12_target_r1",
            }),
        )
        .await
        .expect("retrying record_created for R MUST succeed (creation record preserved)");
    let ClientReply::Json { data: open_r, .. } = engine
        .execute_e2ee_command(
            &ws_r,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("open R must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(open_r["hasCurrentKey"], json!(true));
    assert_eq!(open_r["genesisHash"], json!(gh_r));

    let ClientReply::Json { data: reprep_r, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r6_p12_target_r1",
                "name": "Target R",
                "slug": "target-r",
            }),
        )
        .await
        .expect("re-prepare R must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(reprep_r["genesisHashHex"], json!(gh_r));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r6_unreadable_ledger_file_skips_target_and_preserves_it_while_resetting_siblings_on_sqlite()
 {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::{CustodyScope, E2eeStore, SqliteE2eeStore};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let (_hub, engine) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r6-p13",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
    );
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    let mut ghs = Vec::new();
    for (req_id, ws_id, slug) in [
        ("req_r6_p13_ws_a_001", "ws-r6-p13-a", "ws-r6-p13-a"),
        ("req_r6_p13_ws_b_002", "ws-r6-p13-b", "ws-r6-p13-b"),
    ] {
        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": req_id,
                    "name": ws_id,
                    "slug": slug,
                }),
            )
            .await
            .expect("prepare")
        else {
            panic!("expected json");
        };
        let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
        let ws = WorkspaceId(ws_id.to_string());
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": gh,
                    "requestId": req_id,
                }),
            )
            .await
            .expect("record");
        ghs.push(gh);
    }

    let ledger_a_path = dir
        .path()
        .join("e2ee_ledger_records")
        .join(format!("{}.json", hex::encode("ws-r6-p13-a".as_bytes())));
    let orig_ledger_a_bytes = std::fs::read(&ledger_a_path).expect("ledger A exists");

    // Set ONLY workspace A's ledger file to mode 0o000 (parent dir remains writable 0o700!).
    std::fs::set_permissions(&ledger_a_path, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 0o000 ledger A");

    let reset_id = "dddd6666-2222-4333-8444-555555555501";
    let reset_res_raw = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;

    // Restore permissions immediately before assertions so tempdir cleanup always succeeds.
    if ledger_a_path.exists() {
        drop(std::fs::set_permissions(
            &ledger_a_path,
            std::fs::Permissions::from_mode(0o600),
        ));
    }

    let ClientReply::Json {
        data: reset_res, ..
    } = reset_res_raw.expect("reset must succeed by skipping A and resetting B")
    else {
        panic!("expected json");
    };

    // 1. Workspace A's ledger file MUST NOT have been deleted and MUST keep its original bytes!
    assert!(
        ledger_a_path.exists(),
        "unreadable ledger file for A MUST NOT be deleted"
    );
    assert_eq!(
        std::fs::read(&ledger_a_path).expect("read restored ledger A"),
        orig_ledger_a_bytes,
        "ledger A contents must remain intact"
    );

    // 2. `skipped` MUST report workspace A with a ledger read error reason.
    let skipped = reset_res["skipped"].as_array().expect("skipped array");
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "workspace" && s["id"] == "ws-r6-p13-a"),
        "skipped must include workspace A: {skipped:?}"
    );

    // 3. Workspace A's custody, pin, and creation MUST all remain intact and openable!
    let ClientReply::Json { data: open_a, .. } = engine
        .execute_e2ee_command(
            &WorkspaceId("ws-r6-p13-a".to_string()),
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("workspace A with unreadable ledger MUST stay openable")
    else {
        panic!("expected json");
    };
    assert_eq!(open_a["hasCurrentKey"], json!(true));
    assert_eq!(open_a["genesisHash"], json!(ghs[0]));

    // 4. Sibling workspace B MUST have been archived (with its ledger!) and deleted!
    let gid_b: [u8; 32] = hex::decode(&ghs[1]).unwrap().try_into().unwrap();
    assert!(
        sqlite
            .load(&CustodyScope {
                server_id,
                group_id: gid_b,
            })
            .await
            .unwrap()
            .is_none(),
        "sibling workspace B custody must be deleted"
    );
    assert!(
        engine
            .execute_e2ee_command(
                &WorkspaceId("ws-r6-p13-b".to_string()),
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .is_err(),
        "sibling workspace B must no longer be openable"
    );
    let archive_dir = dir
        .path()
        .join("e2ee_reset_archives")
        .join(&acct_hash)
        .join(reset_id);
    let b_archive = std::fs::read_dir(&archive_dir)
        .expect("read archive dir")
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .find(|p| {
            p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                n.starts_with(&format!(
                    "workspace-{}-",
                    hex::encode("ws-r6-p13-b".as_bytes())
                ))
            })
        })
        .expect("workspace B archive must exist");
    let b_val: Value = serde_json::from_slice(&std::fs::read(b_archive).unwrap()).unwrap();
    assert!(
        b_val["ledgerRecords"]
            .as_object()
            .is_some_and(|m| m.contains_key("0")),
        "workspace B archive must contain its ledger record 0"
    );
}

#[cfg(unix)]
struct PauseHookDiskKekPort {
    path: PathBuf,
    lock: parking_lot::Mutex<()>,
    pause_ns: parking_lot::Mutex<Option<String>>,
    paused_tx: parking_lot::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    resume_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    fail_load_transient: std::sync::atomic::AtomicBool,
}

#[cfg(unix)]
impl PauseHookDiskKekPort {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: parking_lot::Mutex::new(()),
            pause_ns: parking_lot::Mutex::new(None),
            paused_tx: parking_lot::Mutex::new(None),
            resume_rx: tokio::sync::Mutex::new(None),
            fail_load_transient: std::sync::atomic::AtomicBool::new(false),
        }
    }

    async fn arm_pause_on_namespace(
        &self,
        ns: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (ptx, prx) = tokio::sync::oneshot::channel();
        let (rtx, rrx) = tokio::sync::oneshot::channel();
        *self.pause_ns.lock() = Some(ns.to_string());
        *self.paused_tx.lock() = Some(ptx);
        *self.resume_rx.lock().await = Some(rrx);
        (prx, rtx)
    }
}

#[cfg(unix)]
#[async_trait::async_trait]
impl lody_client::KekCustodyPort for PauseHookDiskKekPort {
    async fn load_kek(&self, ns: &str, kid: &str) -> lody_ports::PortResult<Option<Vec<u8>>> {
        let should_pause = self
            .pause_ns
            .lock()
            .as_deref()
            .is_some_and(|target| target == ns);
        if should_pause {
            *self.pause_ns.lock() = None;
            if let Some(tx) = self.paused_tx.lock().take() {
                let _sent = tx.send(());
            }
            let rx = self.resume_rx.lock().await.take();
            if let Some(rx) = rx {
                drop(rx.await);
            }
        }
        if self
            .fail_load_transient
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(lody_ports::PortError::retryable(
                "injected transient KEK error",
                None,
            ));
        }
        let _g = self.lock.lock();
        let Ok(raw) = std::fs::read(&self.path) else {
            return Ok(None);
        };
        let map: std::collections::HashMap<String, String> =
            serde_json::from_slice(&raw).unwrap_or_default();
        Ok(map
            .get(&format!("{ns}\0{kid}"))
            .and_then(|h| hex::decode(h).ok()))
    }

    async fn store_kek(&self, ns: &str, kid: &str, bytes: &[u8]) -> lody_ports::PortResult<()> {
        let _g = self.lock.lock();
        let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        map.insert(format!("{ns}\0{kid}"), hex::encode(bytes));
        std::fs::write(&self.path, serde_json::to_vec(&map).unwrap()).map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })
    }

    async fn delete_kek(&self, ns: &str, kid: &str) -> lody_ports::PortResult<()> {
        let _g = self.lock.lock();
        let mut map: std::collections::HashMap<String, String> = std::fs::read(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        map.remove(&format!("{ns}\0{kid}"));
        std::fs::write(&self.path, serde_json::to_vec(&map).unwrap()).map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })
    }
}

#[cfg(unix)]
fn build_r7_sqlite_e2ee_engine(
    data_dir: &Path,
    hub_name: &str,
    account_id: &str,
    store: Arc<dyn loro_e2ee::E2eeStore>,
    kek: Arc<PauseHookDiskKekPort>,
) -> (Arc<LoroEngineHub>, Arc<lody_client::LoroE2eeRuntimeEngine>) {
    use async_trait::async_trait;
    use lody_client::{ClientHostBridge, KekCustodyPort, LoroE2eeRuntimeEngine};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortResult,
        StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_e2ee::{E2eeBackend, SimControlCloud};
    use loro_repo_client::ClientOptions;

    struct StaticAcctBackend {
        profile: ServerProfile,
        account_id: String,
    }
    #[async_trait]
    impl AuthAndAccessPort for StaticAcctBackend {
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
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId(self.account_id.clone())))
        }
        fn cached_user_id(&self) -> Option<UserId> {
            Some(UserId(self.account_id.clone()))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for StaticAcctBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for StaticAcctBackend {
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
    struct HookedHostBridge(Arc<PauseHookDiskKekPort>);
    #[async_trait]
    impl ClientHostBridge for HookedHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("bearer-r7".to_string()))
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
            instance_id: "inst-r7".to_string(),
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
    let hub_dir = data_dir.join(hub_name);
    std::fs::create_dir_all(&hub_dir).expect("mkdir hub");
    let hub = LoroEngineHub::open_dir(&hub_dir, MachineId("m-r7".to_string())).expect("open hub");
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(StaticAcctBackend {
                profile,
                account_id: account_id.to_string(),
            }),
            Arc::new(HookedHostBridge(kek)),
            store,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::new(SimControlCloud::default()) as Arc<dyn E2eeBackend>),
    );
    engine.set_pin_store_dir(data_dir).expect("bind pins");
    (hub, engine)
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r7_repro_a_rebound_completion_keeps_entire_workspace_group_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    // Test both Variant 1 (stuck at Rebound after pin write failure) and
    // Variant 2 (stuck at Rebound after ledger write failure with pin already committed).
    for (variant_idx, fail_ledger_with_pin) in [(1usize, false), (2usize, true)] {
        let dir = tempfile::tempdir().expect("tempdir");
        let sqlite =
            Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
        let kek = Arc::new(PauseHookDiskKekPort::new(dir.path().join("r7_kek.json")));
        let (_hub, engine) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            &format!("hub-r7-a-{variant_idx}"),
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        let acct_ws = WorkspaceId("__account__".to_string());
        let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
        let req_id = format!("req_r7_repro_a_v{variant_idx}_001");
        let ws = WorkspaceId(format!("ws-r7-a-{variant_idx}"));

        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": req_id,
                    "name": "Repro A Vault",
                    "slug": "repro-a-vault",
                }),
            )
            .await
            .expect("prepare")
        else {
            panic!("expected json");
        };
        let gh = prep["genesisHashHex"].as_str().unwrap().to_string();

        // 1. Drive creation to `Rebound` and fail either at pin write (V1) or ledger write (V2).
        if !fail_ledger_with_pin {
            let pins_path = dir.path().join("workspace_mode_pins.json");
            std::fs::create_dir(&pins_path).expect("dir at pins path");
            let err = engine
                .execute_e2ee_command(
                    &ws,
                    "desktop_record_created",
                    json!({
                        "workspaceId": ws.0,
                        "genesisHash": gh,
                        "requestId": req_id,
                    }),
                )
                .await;
            std::fs::remove_dir(&pins_path).expect("remove dir at pins path");
            assert!(err.is_err(), "V1: record_created must fail on pin write");
        } else {
            let ledger_dir = dir.path().join("e2ee_ledger_records");
            std::fs::create_dir_all(&ledger_dir).expect("mkdir ledger dir");
            std::fs::set_permissions(&ledger_dir, std::fs::Permissions::from_mode(0o500))
                .expect("chmod ledger dir read-only");
            let err = engine
                .execute_e2ee_command(
                    &ws,
                    "desktop_record_created",
                    json!({
                        "workspaceId": ws.0,
                        "genesisHash": gh,
                        "requestId": req_id,
                    }),
                )
                .await;
            std::fs::set_permissions(&ledger_dir, std::fs::Permissions::from_mode(0o700))
                .expect("restore ledger dir perms");
            assert!(err.is_err(), "V2: record_created must fail on ledger write");
        }

        // 2. Retry `record_created`, pausing it at the KEK unwrap call (holding creation + ws locks).
        let (kek_paused_rx, kek_resume_tx) = kek.arm_pause_on_namespace(&ws.0).await;
        let engine_rec = Arc::clone(&engine);
        let ws_rec = ws.clone();
        let gh_rec = gh.clone();
        let req_rec = req_id.clone();
        let rec_handle = tokio::spawn(async move {
            engine_rec
                .execute_e2ee_command(
                    &ws_rec,
                    "desktop_record_created",
                    json!({
                        "workspaceId": ws_rec.0,
                        "genesisHash": gh_rec,
                        "requestId": req_rec,
                    }),
                )
                .await
        });
        kek_paused_rx.await.expect("record_created paused at KEK");

        // 3. Start reset concurrently: writes intent, archives Rebound state, then waits on group locks.
        let reset_id = format!("aaaa7777-2222-4333-8444-55555555550{variant_idx}");
        let archive_dir = dir
            .path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(&reset_id);
        let engine_reset = Arc::clone(&engine);
        let reset_id_task = reset_id.clone();
        let reset_handle = tokio::spawn(async move {
            engine_reset
                .execute_e2ee_command(
                    &WorkspaceId("__account__".to_string()),
                    "desktop_reset_identity",
                    json!({
                        "resetId": reset_id_task,
                        "confirm": true,
                        "expectedAccountId": "acct-a",
                    }),
                )
                .await
        });

        // Wait deterministically (via yield_now, zero sleeps) until Phase 2 has written both the
        // workspace and creation archives and Phase 3 is queued on the lock held by record_created.
        let mut archives_ready = false;
        for _ in 0..10_000 {
            if let Ok(rd) = std::fs::read_dir(&archive_dir) {
                let names: Vec<String> = rd
                    .filter_map(|e| e.ok())
                    .filter_map(|e| e.file_name().to_str().map(ToOwned::to_owned))
                    .collect();
                if names.iter().any(|n| n.starts_with("workspace-"))
                    && names.iter().any(|n| n.starts_with("creation-"))
                {
                    archives_ready = true;
                    break;
                }
            }
            tokio::task::yield_now().await;
        }
        assert!(
            archives_ready,
            "V{variant_idx}: reset must finish archiving before resuming record_created"
        );
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }

        // 4. Resume record_created (Rebound -> Completed, custody rev/blob unchanged!), then wait
        // for reset to finish.
        kek_resume_tx.send(()).expect("resume record_created");
        rec_handle
            .await
            .expect("join record_created")
            .expect("record_created retry succeeds");
        let ClientReply::Json {
            data: reset_res, ..
        } = reset_handle
            .await
            .expect("join reset")
            .expect("reset completes")
        else {
            panic!("expected json");
        };

        // 5. Entire group (custody, pin, ledger, AND creation record) MUST be kept!
        let skipped = reset_res["skipped"].as_array().expect("skipped array");
        assert!(
            skipped
                .iter()
                .any(|s| s["kind"] == "workspace" && s["id"] == ws.0),
            "V{variant_idx}: workspace must be skipped when linked creation progressed: {skipped:?}"
        );
        assert!(
            skipped
                .iter()
                .any(|s| s["kind"] == "creation" && s["id"] == req_id),
            "V{variant_idx}: linked creation must be skipped: {skipped:?}"
        );

        let ClientReply::Json { data: open_res, .. } = engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .unwrap_or_else(|e| {
                panic!(
                    "V{variant_idx}: workspace MUST remain openable (no half-deleted state): {e:?}"
                )
            })
        else {
            panic!("expected json");
        };
        assert_eq!(open_res["hasCurrentKey"], json!(true));
        assert_eq!(open_res["genesisHash"], json!(gh));

        let ClientReply::Json { data: reprep, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": req_id,
                    "name": "Repro A Vault",
                    "slug": "repro-a-vault",
                }),
            )
            .await
            .unwrap_or_else(|e| {
                panic!("V{variant_idx}: re-prepare MUST NOT return e2ee_incomplete-local: {e:?}")
            })
        else {
            panic!("expected json");
        };
        assert_eq!(reprep["genesisHashHex"], json!(gh));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r7_repro_b_unreadable_creations_after_archive_keeps_workspace_and_creation_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let hooked = Arc::new(PauseHookSqliteStore::new(Arc::clone(&sqlite)));
    let (_hub, engine) = build_r6_sqlite_e2ee_engine(
        dir.path(),
        "hub-r7-b",
        "acct-a",
        Arc::clone(&hooked) as Arc<dyn E2eeStore>,
    );
    let acct_ws = WorkspaceId("__account__".to_string());

    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r7_repro_b_00001",
                "name": "Repro B Vault",
                "slug": "repro-b-vault",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("expected json");
    };
    let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
    let ws = WorkspaceId("ws-r7-b".to_string());
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh,
                "requestId": "req_r7_repro_b_00001",
            }),
        )
        .await
        .expect("record");

    // Pause reset at Phase 3 load #3 (after Phase 2 archived both workspace and creation, before
    // any Phase 3 delete occurs).
    let (paused_rx, resume_tx) = hooked.arm_pause_after_load(3).await;
    let engine_reset = Arc::clone(&engine);
    let reset_handle = tokio::spawn(async move {
        engine_reset
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_reset_identity",
                json!({
                    "resetId": "bbbb7777-2222-4333-8444-555555555501",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
    });
    paused_rx.await.expect("reset paused after archive");

    // Make `e2ee_desktop_creations.json` unreadable (mode 0o000) before Phase 3 deletes.
    let creations_path = dir.path().join("e2ee_desktop_creations.json");
    std::fs::set_permissions(&creations_path, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 0o000 creations");
    resume_tx.send(()).expect("resume reset");

    let reset_res_raw = reset_handle.await.expect("join reset");
    std::fs::set_permissions(&creations_path, std::fs::Permissions::from_mode(0o600))
        .expect("restore creations perms");
    let ClientReply::Json {
        data: reset_res, ..
    } = reset_res_raw.expect("reset completes with group skipped")
    else {
        panic!("expected json");
    };

    let skipped = reset_res["skipped"].as_array().expect("skipped array");
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "workspace" && s["id"] == ws.0),
        "workspace must be skipped when creations file is unreadable: {skipped:?}"
    );
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "creation" && s["id"] == "req_r7_repro_b_00001"),
        "linked creation must be skipped: {skipped:?}"
    );

    // Neither custody/pin nor creation may be deleted — open AND prepare must both succeed!
    let ClientReply::Json { data: open_res, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("workspace MUST stay openable (custody/pin not deleted when creations unreadable)")
    else {
        panic!("expected json");
    };
    assert_eq!(open_res["hasCurrentKey"], json!(true));
    assert_eq!(open_res["genesisHash"], json!(gh));

    let ClientReply::Json { data: reprep, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r7_repro_b_00001",
                "name": "Repro B Vault",
                "slug": "repro-b-vault",
            }),
        )
        .await
        .expect("re-prepare MUST NOT return e2ee_incomplete-local")
    else {
        panic!("expected json");
    };
    assert_eq!(reprep["genesisHashHex"], json!(gh));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r8_single_workspace_reset_includes_genesis_linked_prepared_creation_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_ports::WorkspaceSecurityMode;
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let kek = Arc::new(PauseHookDiskKekPort::new(dir.path().join("r8_kek.json")));
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws = WorkspaceId("ws-r8-pin-before-rec".to_string());
    let req_id = "req_r8_genesis_link_1";

    let gh = {
        let (_hub, engine) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r8-repro-1",
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );

        // 1. Prepare R -> G (Prepared, bound_workspace_id: None).
        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": req_id,
                    "name": "Genesis Linked Vault",
                    "slug": "genesis-linked-vault",
                }),
            )
            .await
            .expect("prepare")
        else {
            panic!("expected json");
        };
        let gh = prep["genesisHashHex"].as_str().unwrap().to_string();

        // 2. Pin W to G before record_created runs.
        engine
            .seed_pin(
                ws.clone(),
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: gh.clone(),
                },
            )
            .expect("pin W to G");

        // 3. Single-workspace reset of W.
        let ClientReply::Json { data: res, .. } = engine
            .execute_e2ee_command(
                &ws,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws.0,
                    "resetId": "aaaa8888-2222-4333-8444-555555555501",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("single-workspace reset of W")
        else {
            panic!("expected json");
        };
        assert_eq!(res["skipped"], json!([]));
        gh
    };

    // 4. Restart and verify custody, pin AND the genesis-linked creation record were ALL deleted
    // (re-prepare yields a fresh genesis cleanly, NOT e2ee_incomplete-local!).
    let (_hub2, engine2) = build_r7_sqlite_e2ee_engine(
        dir.path(),
        "hub-r8-repro-2",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
        Arc::clone(&kek),
    );
    assert!(
        engine2
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .is_err(),
        "reset workspace must not be openable"
    );
    let ClientReply::Json { data: reprep, .. } = engine2
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": req_id,
                "name": "Genesis Linked Vault",
                "slug": "genesis-linked-vault",
            }),
        )
        .await
        .expect("re-prepare after single-workspace reset MUST NOT return e2ee_incomplete-local")
    else {
        panic!("expected json");
    };
    assert_ne!(
        reprep["genesisHashHex"],
        json!(gh),
        "old genesis-linked creation record must have been deleted with workspace W"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r8_single_workspace_reset_retry_after_rebinding_kek_failure_keeps_group_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_ports::WorkspaceSecurityMode;
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let kek = Arc::new(PauseHookDiskKekPort::new(
        dir.path().join("r8_var_kek.json"),
    ));
    let (_hub, engine) = build_r7_sqlite_e2ee_engine(
        dir.path(),
        "hub-r8-rebinding",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
        Arc::clone(&kek),
    );
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let ws = WorkspaceId("ws-r8-rebinding".to_string());
    let req_id = "req_r8_rebinding_001";

    // 1. Prepare R -> G (Prepared) and pin W to G.
    let ClientReply::Json { data: prep, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": req_id,
                "name": "Rebinding Vault",
                "slug": "rebinding-vault",
            }),
        )
        .await
        .expect("prepare")
    else {
        panic!("expected json");
    };
    let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
    engine
        .seed_pin(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: gh.clone(),
            },
        )
        .expect("pin W to G");

    // 2. Write single-workspace reset intent (interrupt before archives).
    let reset_id = "bbbb8888-2222-4333-8444-555555555501";
    let archives_acct_dir = dir.path().join("e2ee_reset_archives").join(&acct_hash);
    std::fs::create_dir_all(&archives_acct_dir).expect("mkdir archives acct dir");
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o500))
        .expect("chmod archives read-only");
    let first_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws.0,
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await;
    std::fs::set_permissions(&archives_acct_dir, std::fs::Permissions::from_mode(0o700))
        .expect("restore archives perms");
    assert!(first_err.is_err(), "intent written; archive interrupted");

    // 3. `record_created` enters `Rebinding` (binding R to W) and fails on a transient KEK error.
    kek.fail_load_transient
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let rec_err = engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh,
                "requestId": req_id,
            }),
        )
        .await;
    kek.fail_load_transient
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(
        rec_err.is_err(),
        "record_created must fail on transient KEK error while in Rebinding"
    );

    // 4. Retry the single-workspace reset with the same resetId: MUST skip the entire group (NOT
    // delete custody while leaving R stranded in Rebinding!).
    let ClientReply::Json {
        data: retry_res, ..
    } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws.0,
                "resetId": reset_id,
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("retry reset completes with group skipped")
    else {
        panic!("expected json");
    };
    let skipped = retry_res["skipped"].as_array().expect("skipped array");
    assert!(
        skipped
            .iter()
            .any(|s| s["kind"] == "workspace" && s["id"] == ws.0),
        "workspace W must be skipped when linked creation progressed to Rebinding: {skipped:?}"
    );

    // 5. After KEK recovers, retrying record_created and opening W MUST succeed cleanly!
    engine
        .execute_e2ee_command(
            &ws,
            "desktop_record_created",
            json!({
                "workspaceId": ws.0,
                "genesisHash": gh,
                "requestId": req_id,
            }),
        )
        .await
        .expect("record_created retry MUST succeed (custody not deleted while R progressed)");
    let ClientReply::Json { data: open_res, .. } = engine
        .execute_e2ee_command(
            &ws,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("open W must succeed")
    else {
        panic!("expected json");
    };
    assert_eq!(open_res["hasCurrentKey"], json!(true));
    assert_eq!(open_res["genesisHash"], json!(gh));
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r8_genesis_conflict_between_two_workspaces_keeps_both_intact_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_ports::WorkspaceSecurityMode;
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let kek = Arc::new(PauseHookDiskKekPort::new(
        dir.path().join("r8_conf_kek.json"),
    ));
    let (_hub, engine) = build_r7_sqlite_e2ee_engine(
        dir.path(),
        "hub-r8-conflict",
        "acct-a",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
        Arc::clone(&kek),
    );
    let acct_ws = WorkspaceId("__account__".to_string());

    // Seed W1 with genesis G, and non-conflicting sibling W3 with its own genesis G3.
    let ClientReply::Json { data: prep1, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r8_conflict_w1_1",
                "name": "Conflict W1",
                "slug": "conflict-w1",
            }),
        )
        .await
        .expect("prepare W1")
    else {
        panic!("expected json");
    };
    let gh1 = prep1["genesisHashHex"].as_str().unwrap().to_string();
    let ws1 = WorkspaceId("ws-r8-conflict-1".to_string());
    engine
        .execute_e2ee_command(
            &ws1,
            "desktop_record_created",
            json!({
                "workspaceId": ws1.0,
                "genesisHash": gh1,
                "requestId": "req_r8_conflict_w1_1",
            }),
        )
        .await
        .expect("record W1");

    // Explicitly pin a second workspace W2 to the EXACT SAME genesis G!
    let ws2 = WorkspaceId("ws-r8-conflict-2".to_string());
    engine
        .seed_pin(
            ws2.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: gh1.clone(),
            },
        )
        .expect("pin W2 to same genesis G");

    // Also create an unrelated non-conflicting workspace W3.
    let ClientReply::Json { data: prep3, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_prepare_creation",
            json!({
                "accountId": "acct-a",
                "requestId": "req_r8_conflict_w3_3",
                "name": "Healthy W3",
                "slug": "healthy-w3",
            }),
        )
        .await
        .expect("prepare W3")
    else {
        panic!("expected json");
    };
    let gh3 = prep3["genesisHashHex"].as_str().unwrap().to_string();
    let ws3 = WorkspaceId("ws-r8-healthy-3".to_string());
    engine
        .execute_e2ee_command(
            &ws3,
            "desktop_record_created",
            json!({
                "workspaceId": ws3.0,
                "genesisHash": gh3,
                "requestId": "req_r8_conflict_w3_3",
            }),
        )
        .await
        .expect("record W3");

    // 1. Single-workspace reset of W1 MUST detect genesis_conflict and preserve custody for W1 & W2!
    let ClientReply::Json {
        data: single_res, ..
    } = engine
        .execute_e2ee_command(
            &ws1,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws1.0,
                "resetId": "cccc8888-2222-4333-8444-555555555501",
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("single-workspace reset completes with genesis_conflict skip")
    else {
        panic!("expected json");
    };
    let single_skipped = single_res["skipped"].as_array().expect("skipped array");
    assert!(
        single_skipped.iter().any(|s| {
            s["kind"] == "workspace" && s["id"] == ws1.0 && s["reason"] == "genesis_conflict"
        }),
        "single-workspace reset must skip W1 with reason genesis_conflict: {single_skipped:?}"
    );
    let ClientReply::Json { data: open1, .. } = engine
        .execute_e2ee_command(
            &ws1,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("W1 must remain openable after genesis_conflict")
    else {
        panic!("expected json");
    };
    assert_eq!(open1["hasCurrentKey"], json!(true));
    assert_eq!(open1["genesisHash"], json!(gh1));

    // 2. Full-account reset MUST skip BOTH W1 and W2 with `genesis_conflict` while deleting W3!
    let ClientReply::Json { data: full_res, .. } = engine
        .execute_e2ee_command(
            &acct_ws,
            "desktop_reset_identity",
            json!({
                "resetId": "cccc8888-2222-4333-8444-555555555502",
                "confirm": true,
                "expectedAccountId": "acct-a",
            }),
        )
        .await
        .expect("full-account reset skips conflicting pair and resets healthy W3")
    else {
        panic!("expected json");
    };
    let full_skipped = full_res["skipped"].as_array().expect("skipped array");
    for ws_id in [&ws1.0, &ws2.0] {
        assert!(
            full_skipped.iter().any(|s| {
                s["kind"] == "workspace" && s["id"] == *ws_id && s["reason"] == "genesis_conflict"
            }),
            "full reset must skip {ws_id} with reason genesis_conflict: {full_skipped:?}"
        );
    }
    let ClientReply::Json {
        data: open1_after, ..
    } = engine
        .execute_e2ee_command(
            &ws1,
            "desktop_open",
            json!({ "expectedAccountId": "acct-a" }),
        )
        .await
        .expect("W1 must stay openable after full-account reset")
    else {
        panic!("expected json");
    };
    assert_eq!(open1_after["hasCurrentKey"], json!(true));
    assert!(
        engine
            .execute_e2ee_command(
                &ws3,
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .is_err(),
        "non-conflicting sibling W3 must still be deleted"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r9_unbound_genesis_linked_delete_step_matrix_recovers_with_same_and_new_reset_id_on_sqlite()
 {
    use async_trait::async_trait;
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use lody_ports::WorkspaceSecurityMode;
    use loro_e2ee::{CustodyScope, E2eeStore, GroupLocalState, SqliteE2eeStore, StoreError};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct R9HookedStore {
        inner: Arc<SqliteE2eeStore>,
        save_count: AtomicUsize,
        delete_count: AtomicUsize,
        fail_on_delete_n: AtomicUsize,
        after_save_n_dir_swap: parking_lot::Mutex<Option<(usize, PathBuf, PathBuf)>>,
        after_delete_n_chmod: parking_lot::Mutex<Option<(usize, PathBuf, u32)>>,
    }

    impl R9HookedStore {
        fn new(inner: Arc<SqliteE2eeStore>) -> Self {
            Self {
                inner,
                save_count: AtomicUsize::new(0),
                delete_count: AtomicUsize::new(0),
                fail_on_delete_n: AtomicUsize::new(0),
                after_save_n_dir_swap: parking_lot::Mutex::new(None),
                after_delete_n_chmod: parking_lot::Mutex::new(None),
            }
        }
    }

    #[async_trait]
    impl E2eeStore for R9HookedStore {
        async fn load(&self, scope: &CustodyScope) -> Result<Option<GroupLocalState>, StoreError> {
            self.inner.load(scope).await
        }

        async fn save_atomic(
            &self,
            scope: &CustodyScope,
            expected_rev: Option<u64>,
            state: &GroupLocalState,
        ) -> Result<u64, StoreError> {
            let res = self.inner.save_atomic(scope, expected_rev, state).await;
            let n = self.save_count.fetch_add(1, Ordering::SeqCst) + 1;
            if res.is_ok()
                && let Some((target_n, target_file, backup_file)) =
                    self.after_save_n_dir_swap.lock().clone()
                && n == target_n
            {
                std::fs::rename(&target_file, &backup_file).expect("backup file");
                std::fs::create_dir(&target_file).expect("place dir at file");
            }
            res
        }

        async fn delete(&self, scope: &CustodyScope) -> Result<(), StoreError> {
            let n = self.delete_count.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_on_delete_n.load(Ordering::SeqCst) == n {
                return Err(StoreError::Storage(format!("injected delete failure #{n}")));
            }
            let res = self.inner.delete(scope).await;
            if res.is_ok()
                && let Some((target_n, dir_path, mode)) = self.after_delete_n_chmod.lock().clone()
                && n == target_n
            {
                drop(std::fs::set_permissions(
                    &dir_path,
                    std::fs::Permissions::from_mode(mode),
                ));
            }
            res
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum UnboundSubStep {
        CreationWriteNoLedger,
        CreationWriteWithLedger,
        CustodyDelete,
        LedgerDelete,
        PinDelete,
        ReceiptWrite,
    }

    let cases = [
        UnboundSubStep::CreationWriteNoLedger,
        UnboundSubStep::CreationWriteWithLedger,
        UnboundSubStep::CustodyDelete,
        UnboundSubStep::LedgerDelete,
        UnboundSubStep::PinDelete,
        UnboundSubStep::ReceiptWrite,
    ];
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    for (case_idx, substep) in cases.into_iter().enumerate() {
        for retry_with_new_id in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let sqlite = Arc::new(
                SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"),
            );
            let hooked = Arc::new(R9HookedStore::new(Arc::clone(&sqlite)));
            let kek = Arc::new(PauseHookDiskKekPort::new(dir.path().join("r9_kek.json")));
            let ws = WorkspaceId("ws-r9-unbound".to_string());
            let req_id = "req_r9_unbound_00001";
            let orig_reset_id = format!(
                "aaaa9999-2222-4333-8444-55555555{:02x}{:02x}",
                case_idx + 1,
                usize::from(retry_with_new_id)
            );
            let retry_reset_id = if retry_with_new_id {
                format!(
                    "bbbb9999-2222-4333-8444-55555555{:02x}{:02x}",
                    case_idx + 1,
                    usize::from(retry_with_new_id)
                )
            } else {
                orig_reset_id.clone()
            };

            let gh = {
                let (_hub1, engine1) = build_r7_sqlite_e2ee_engine(
                    dir.path(),
                    "hub-r9-1",
                    "acct-a",
                    Arc::clone(&hooked) as Arc<dyn E2eeStore>,
                    Arc::clone(&kek),
                );
                // 1. Prepare R -> G (unbound `Prepared`), pin W -> G (no `record_created`).
                let ClientReply::Json { data: prep, .. } = engine1
                    .execute_e2ee_command(
                        &acct_ws,
                        "desktop_prepare_creation",
                        json!({
                            "accountId": "acct-a",
                            "requestId": req_id,
                            "name": "Unbound Matrix Vault",
                            "slug": "unbound-matrix-vault",
                        }),
                    )
                    .await
                    .expect("prepare R")
                else {
                    panic!("expected json");
                };
                let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
                let genesis_hex = prep["genesisRecordHex"].as_str().unwrap().to_string();
                engine1
                    .seed_pin(
                        ws.clone(),
                        WorkspaceSecurityMode::Encrypted {
                            genesis_hash: gh.clone(),
                        },
                    )
                    .expect("pin W to G");

                // Optionally seed a matching ledger record file for W (all cases except NoLedger).
                let ledger_dir = dir.path().join("e2ee_ledger_records");
                let ledger_file = ledger_dir.join(format!("{}.json", hex::encode(ws.0.as_bytes())));
                if !matches!(substep, UnboundSubStep::CreationWriteNoLedger) {
                    std::fs::create_dir_all(&ledger_dir).expect("mkdir ledger dir");
                    std::fs::write(
                        &ledger_file,
                        serde_json::to_vec(&json!({
                            "v": 1,
                            "records": { "0": genesis_hex },
                            "position": "0",
                        }))
                        .unwrap(),
                    )
                    .expect("seed ledger file");
                }

                // Reset counters right before injecting the delete sub-step failure.
                hooked.save_count.store(0, Ordering::SeqCst);
                hooked.delete_count.store(0, Ordering::SeqCst);

                let creations_file = dir.path().join("e2ee_desktop_creations.json");
                let creations_bak = dir.path().join("e2ee_desktop_creations.json.bak");
                let receipts_dir = dir.path().join("e2ee_reset_receipts").join(&acct_hash);
                let mut restore_perms: Vec<(PathBuf, u32)> = Vec::new();
                let mut restore_dir_swap = false;

                match substep {
                    UnboundSubStep::CreationWriteNoLedger
                    | UnboundSubStep::CreationWriteWithLedger => {
                        *hooked.after_save_n_dir_swap.lock() =
                            Some((1, creations_file.clone(), creations_bak.clone()));
                        restore_dir_swap = true;
                    }
                    UnboundSubStep::CustodyDelete => {
                        hooked.fail_on_delete_n.store(1, Ordering::SeqCst);
                    }
                    UnboundSubStep::LedgerDelete => {
                        std::fs::set_permissions(
                            &ledger_dir,
                            std::fs::Permissions::from_mode(0o500),
                        )
                        .unwrap();
                        restore_perms.push((ledger_dir.clone(), 0o700));
                    }
                    UnboundSubStep::PinDelete => {
                        *hooked.after_delete_n_chmod.lock() =
                            Some((1, dir.path().to_path_buf(), 0o500));
                        restore_perms.push((dir.path().to_path_buf(), 0o700));
                    }
                    UnboundSubStep::ReceiptWrite => {
                        std::fs::create_dir_all(&receipts_dir).unwrap();
                        std::fs::set_permissions(
                            &receipts_dir,
                            std::fs::Permissions::from_mode(0o500),
                        )
                        .unwrap();
                        restore_perms.push((receipts_dir.clone(), 0o700));
                    }
                }

                let first_res = engine1
                    .execute_e2ee_command(
                        &ws,
                        "desktop_reset_identity",
                        json!({
                            "workspaceId": ws.0,
                            "resetId": orig_reset_id,
                            "confirm": true,
                            "expectedAccountId": "acct-a",
                        }),
                    )
                    .await;
                for (p, mode) in &restore_perms {
                    drop(std::fs::set_permissions(
                        p,
                        std::fs::Permissions::from_mode(*mode),
                    ));
                }
                if restore_dir_swap && creations_file.is_dir() {
                    std::fs::remove_dir(&creations_file).expect("remove dir at creations");
                    std::fs::rename(&creations_bak, &creations_file).expect("restore creations");
                }
                assert!(
                    first_res.is_err(),
                    "case {substep:?} (new_id={retry_with_new_id}): first attempt must fail"
                );
                gh
            };

            // 2. Restart engine and retry single-workspace reset of W with either the SAME or a
            //    NEW resetId.
            let (_hub2, engine2) = build_r7_sqlite_e2ee_engine(
                dir.path(),
                "hub-r9-2",
                "acct-a",
                Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                Arc::clone(&kek),
            );
            let ClientReply::Json {
                data: retry_res, ..
            } = engine2
                .execute_e2ee_command(
                    &ws,
                    "desktop_reset_identity",
                    json!({
                        "workspaceId": ws.0,
                        "resetId": retry_reset_id,
                        "confirm": true,
                        "expectedAccountId": "acct-a",
                    }),
                )
                .await
                .unwrap_or_else(|e| {
                    panic!(
                        "case {substep:?} (new_id={retry_with_new_id}): retry reset must succeed: {e:?}"
                    )
                })
            else {
                panic!("expected json");
            };
            assert_eq!(
                retry_res["skipped"],
                json!([]),
                "case {substep:?} (new_id={retry_with_new_id}): nothing should be skipped"
            );

            // 3. Custody, pin, ledger AND unbound creation record R MUST ALL be gone, so
            //    re-preparing R succeeds cleanly with a fresh genesis (NOT e2ee_incomplete-local)!
            let gid: [u8; 32] = hex::decode(&gh).unwrap().try_into().unwrap();
            assert!(
                sqlite
                    .load(&CustodyScope {
                        server_id: server_id.clone(),
                        group_id: gid,
                    })
                    .await
                    .unwrap()
                    .is_none(),
                "case {substep:?} (new_id={retry_with_new_id}): custody must be deleted"
            );
            let ledger_file = dir
                .path()
                .join("e2ee_ledger_records")
                .join(format!("{}.json", hex::encode(ws.0.as_bytes())));
            assert!(
                !ledger_file.exists(),
                "case {substep:?} (new_id={retry_with_new_id}): ledger file must not be stranded"
            );
            assert!(
                engine2
                    .execute_e2ee_command(
                        &ws,
                        "desktop_open",
                        json!({ "expectedAccountId": "acct-a" }),
                    )
                    .await
                    .is_err(),
                "case {substep:?} (new_id={retry_with_new_id}): pin must be deleted"
            );
            let ClientReply::Json { data: reprep, .. } = engine2
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_prepare_creation",
                    json!({
                        "accountId": "acct-a",
                        "requestId": req_id,
                        "name": "Unbound Matrix Vault",
                        "slug": "unbound-matrix-vault",
                    }),
                )
                .await
                .unwrap_or_else(|e| {
                    panic!(
                        "case {substep:?} (new_id={retry_with_new_id}): re-prepare MUST NOT return e2ee_incomplete-local: {e:?}"
                    )
                })
            else {
                panic!("expected json");
            };
            assert_ne!(
                reprep["genesisHashHex"],
                json!(gh),
                "case {substep:?} (new_id={retry_with_new_id}): old unbound creation R must not be stranded"
            );
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r10_full_interrupt_matrix_all_scopes_groups_steps_same_and_new_id_on_sqlite() {
    use async_trait::async_trait;
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use lody_ports::WorkspaceSecurityMode;
    use loro_e2ee::{CustodyScope, E2eeStore, GroupLocalState, SqliteE2eeStore, StoreError};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct R10HookedStore {
        inner: Arc<SqliteE2eeStore>,
        save_count: AtomicUsize,
        fail_on_save_n: AtomicUsize,
        delete_count: AtomicUsize,
        fail_on_delete_n: AtomicUsize,
        after_save_n_dir_swap: parking_lot::Mutex<Option<(usize, PathBuf, PathBuf)>>,
        after_delete_n_chmod: parking_lot::Mutex<Option<(usize, PathBuf, u32)>>,
    }

    impl R10HookedStore {
        fn new(inner: Arc<SqliteE2eeStore>) -> Self {
            Self {
                inner,
                save_count: AtomicUsize::new(0),
                fail_on_save_n: AtomicUsize::new(0),
                delete_count: AtomicUsize::new(0),
                fail_on_delete_n: AtomicUsize::new(0),
                after_save_n_dir_swap: parking_lot::Mutex::new(None),
                after_delete_n_chmod: parking_lot::Mutex::new(None),
            }
        }
    }

    #[async_trait]
    impl E2eeStore for R10HookedStore {
        async fn load(&self, scope: &CustodyScope) -> Result<Option<GroupLocalState>, StoreError> {
            self.inner.load(scope).await
        }

        async fn save_atomic(
            &self,
            scope: &CustodyScope,
            expected_rev: Option<u64>,
            state: &GroupLocalState,
        ) -> Result<u64, StoreError> {
            let n = self.save_count.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_on_save_n.load(Ordering::SeqCst) == n {
                return Err(StoreError::Storage(format!("injected save failure #{n}")));
            }
            let res = self.inner.save_atomic(scope, expected_rev, state).await;
            if res.is_ok()
                && let Some((target_n, target_file, backup_file)) =
                    self.after_save_n_dir_swap.lock().clone()
                && n == target_n
            {
                std::fs::rename(&target_file, &backup_file).expect("backup file");
                std::fs::create_dir(&target_file).expect("place dir at file");
            }
            res
        }

        async fn delete(&self, scope: &CustodyScope) -> Result<(), StoreError> {
            let n = self.delete_count.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail_on_delete_n.load(Ordering::SeqCst) == n {
                return Err(StoreError::Storage(format!("injected delete failure #{n}")));
            }
            let res = self.inner.delete(scope).await;
            if res.is_ok()
                && let Some((target_n, dir_path, mode)) = self.after_delete_n_chmod.lock().clone()
                && n == target_n
            {
                drop(std::fs::set_permissions(
                    &dir_path,
                    std::fs::Permissions::from_mode(mode),
                ));
            }
            res
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum ResetScope {
        AccountWide,
        SingleWorkspace,
    }

    #[derive(Clone, Copy, Debug)]
    enum GroupKind {
        BoundRecorded,
        UnboundGenesisLinked,
    }

    #[derive(Clone, Copy, Debug)]
    enum StepBoundary {
        IntentWrite,
        ArchiveWs,
        ArchiveCreation,
        CreationDelete,
        CustodyDelete,
        LedgerDelete,
        PinDelete,
        ReceiptWrite,
    }

    let scopes = [ResetScope::AccountWide, ResetScope::SingleWorkspace];
    let groups = [GroupKind::BoundRecorded, GroupKind::UnboundGenesisLinked];
    let steps = [
        StepBoundary::IntentWrite,
        StepBoundary::ArchiveWs,
        StepBoundary::ArchiveCreation,
        StepBoundary::CreationDelete,
        StepBoundary::CustodyDelete,
        StepBoundary::LedgerDelete,
        StepBoundary::PinDelete,
        StepBoundary::ReceiptWrite,
    ];

    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();
    let mut failures: Vec<String> = Vec::new();
    let mut total_cases = 0usize;

    for (s_idx, scope) in scopes.into_iter().enumerate() {
        for (g_idx, group) in groups.into_iter().enumerate() {
            for (b_idx, step) in steps.into_iter().enumerate() {
                for retry_with_new_id in [false, true] {
                    total_cases += 1;
                    let label = format!(
                        "{scope:?}/{group:?}/{step:?}/{}",
                        if retry_with_new_id {
                            "new_id"
                        } else {
                            "same_id"
                        }
                    );
                    let dir = tempfile::tempdir().expect("tempdir");
                    let sqlite = Arc::new(
                        SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3"))
                            .expect("open sqlite"),
                    );
                    let hooked = Arc::new(R10HookedStore::new(Arc::clone(&sqlite)));
                    let kek = Arc::new(PauseHookDiskKekPort::new(dir.path().join("r10_kek.json")));
                    let ws = WorkspaceId("ws-r10-matrix".to_string());
                    let ws_sibling = WorkspaceId("ws-r10-sibling".to_string());
                    let ws_other = WorkspaceId("ws-r10-other-acct".to_string());
                    let req_id = "req_r10_matrix_00001";
                    let req_sibling = "req_r10_sibling_0002";
                    let req_other = "req_r10_other_b_0003";
                    let code =
                        (s_idx << 5) | (g_idx << 4) | (b_idx << 1) | usize::from(retry_with_new_id);
                    let orig_reset_id = format!("aaaa1010-2222-4333-8444-5555555500{:02x}", code);
                    let retry_reset_id = if retry_with_new_id {
                        format!("bbbb1010-2222-4333-8444-5555555500{:02x}", code)
                    } else {
                        orig_reset_id.clone()
                    };

                    let call_ws = match scope {
                        ResetScope::AccountWide => acct_ws.clone(),
                        ResetScope::SingleWorkspace => ws.clone(),
                    };
                    let make_payload = |rid: &str| match scope {
                        ResetScope::AccountWide => json!({
                            "resetId": rid,
                            "confirm": true,
                            "expectedAccountId": "acct-a",
                        }),
                        ResetScope::SingleWorkspace => json!({
                            "workspaceId": ws.0,
                            "resetId": rid,
                            "confirm": true,
                            "expectedAccountId": "acct-a",
                        }),
                    };

                    let (gh, gh_sibling, gh_other, orig_blob_hex) = {
                        // Seed another account's workspace (`acct-b`) first so every matrix case
                        // verifies cross-account isolation.
                        let gh_other = {
                            let (_hub_other, engine_other) = build_r7_sqlite_e2ee_engine(
                                dir.path(),
                                "hub-r10-other",
                                "acct-b",
                                Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                                Arc::clone(&kek),
                            );
                            let ClientReply::Json {
                                data: prep_other, ..
                            } = engine_other
                                .execute_e2ee_command(
                                    &acct_ws,
                                    "desktop_prepare_creation",
                                    json!({
                                        "accountId": "acct-b",
                                        "requestId": req_other,
                                        "name": "Other Acct Vault",
                                        "slug": "other-acct-vault",
                                    }),
                                )
                                .await
                                .expect("prepare other account")
                            else {
                                panic!("expected json");
                            };
                            let gh_other =
                                prep_other["genesisHashHex"].as_str().unwrap().to_string();
                            engine_other
                                .execute_e2ee_command(
                                    &ws_other,
                                    "desktop_record_created",
                                    json!({
                                        "workspaceId": ws_other.0,
                                        "genesisHash": gh_other,
                                        "requestId": req_other,
                                    }),
                                )
                                .await
                                .expect("record other account");
                            gh_other
                        };

                        let (_hub1, engine1) = build_r7_sqlite_e2ee_engine(
                            dir.path(),
                            "hub-r10-1",
                            "acct-a",
                            Arc::clone(&hooked) as Arc<dyn E2eeStore>,
                            Arc::clone(&kek),
                        );
                        // Seed a second same-account workspace (`ws_sibling`) under `acct-a`.
                        let ClientReply::Json { data: prep_sib, .. } = engine1
                            .execute_e2ee_command(
                                &acct_ws,
                                "desktop_prepare_creation",
                                json!({
                                    "accountId": "acct-a",
                                    "requestId": req_sibling,
                                    "name": "Sibling Vault",
                                    "slug": "sibling-vault",
                                }),
                            )
                            .await
                            .expect("prepare sibling")
                        else {
                            panic!("expected json");
                        };
                        let gh_sibling = prep_sib["genesisHashHex"].as_str().unwrap().to_string();
                        engine1
                            .execute_e2ee_command(
                                &ws_sibling,
                                "desktop_record_created",
                                json!({
                                    "workspaceId": ws_sibling.0,
                                    "genesisHash": gh_sibling,
                                    "requestId": req_sibling,
                                }),
                            )
                            .await
                            .expect("record sibling");

                        let ClientReply::Json { data: prep, .. } = engine1
                            .execute_e2ee_command(
                                &acct_ws,
                                "desktop_prepare_creation",
                                json!({
                                    "accountId": "acct-a",
                                    "requestId": req_id,
                                    "name": "R10 Matrix Vault",
                                    "slug": "r10-matrix-vault",
                                }),
                            )
                            .await
                            .expect("prepare")
                        else {
                            panic!("expected json");
                        };
                        let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
                        let genesis_hex = prep["genesisRecordHex"].as_str().unwrap().to_string();
                        match group {
                            GroupKind::BoundRecorded => {
                                engine1
                                    .execute_e2ee_command(
                                        &ws,
                                        "desktop_record_created",
                                        json!({
                                            "workspaceId": ws.0,
                                            "genesisHash": gh,
                                            "requestId": req_id,
                                        }),
                                    )
                                    .await
                                    .expect("record created");
                            }
                            GroupKind::UnboundGenesisLinked => {
                                engine1
                                    .seed_pin(
                                        ws.clone(),
                                        WorkspaceSecurityMode::Encrypted {
                                            genesis_hash: gh.clone(),
                                        },
                                    )
                                    .expect("seed pin");
                            }
                        }

                        // Ensure a matching ledger file exists for W so LedgerDelete is always exercised.
                        let ledger_dir = dir.path().join("e2ee_ledger_records");
                        let ledger_file =
                            ledger_dir.join(format!("{}.json", hex::encode(ws.0.as_bytes())));
                        if !ledger_file.exists() {
                            std::fs::create_dir_all(&ledger_dir).expect("mkdir ledger dir");
                            std::fs::write(
                                &ledger_file,
                                serde_json::to_vec(&json!({
                                    "v": 1,
                                    "records": { "0": genesis_hex },
                                    "position": "0",
                                }))
                                .unwrap(),
                            )
                            .expect("seed ledger");
                        }

                        let gid: [u8; 32] = hex::decode(&gh).unwrap().try_into().unwrap();
                        let orig_blob_hex = hex::encode(
                            sqlite
                                .load(&CustodyScope {
                                    server_id: server_id.clone(),
                                    group_id: gid,
                                })
                                .await
                                .unwrap()
                                .expect("initial custody row")
                                .custody_blob,
                        );

                        hooked.save_count.store(0, Ordering::SeqCst);
                        hooked.fail_on_save_n.store(0, Ordering::SeqCst);
                        hooked.delete_count.store(0, Ordering::SeqCst);
                        hooked.fail_on_delete_n.store(0, Ordering::SeqCst);

                        let intents_dir = dir.path().join("e2ee_reset_intents").join(&acct_hash);
                        let archives_acct_dir =
                            dir.path().join("e2ee_reset_archives").join(&acct_hash);
                        let archive_dir = archives_acct_dir.join(&orig_reset_id);
                        let receipts_dir = dir.path().join("e2ee_reset_receipts").join(&acct_hash);
                        let creations_file = dir.path().join("e2ee_desktop_creations.json");
                        let creations_bak = dir.path().join("e2ee_desktop_creations.json.bak");
                        let mut restore_perms: Vec<(PathBuf, u32)> = Vec::new();
                        let mut restore_dir_swap = false;

                        match step {
                            StepBoundary::IntentWrite => {
                                std::fs::create_dir_all(&intents_dir).unwrap();
                                std::fs::set_permissions(
                                    &intents_dir,
                                    std::fs::Permissions::from_mode(0o500),
                                )
                                .unwrap();
                                restore_perms.push((intents_dir.clone(), 0o700));
                            }
                            StepBoundary::ArchiveWs => {
                                std::fs::create_dir_all(&archives_acct_dir).unwrap();
                                std::fs::set_permissions(
                                    &archives_acct_dir,
                                    std::fs::Permissions::from_mode(0o500),
                                )
                                .unwrap();
                                restore_perms.push((archives_acct_dir.clone(), 0o700));
                            }
                            StepBoundary::ArchiveCreation => {
                                hooked.fail_on_save_n.store(1, Ordering::SeqCst);
                                let prep_fail = engine1
                                    .execute_e2ee_command(
                                        &call_ws,
                                        "desktop_reset_identity",
                                        make_payload(&orig_reset_id),
                                    )
                                    .await;
                                hooked.fail_on_save_n.store(0, Ordering::SeqCst);
                                assert!(prep_fail.is_err());
                                for entry in std::fs::read_dir(&archive_dir).unwrap() {
                                    let p = entry.unwrap().path();
                                    if p.file_name()
                                        .and_then(|n| n.to_str())
                                        .is_some_and(|n| n.starts_with("creation-"))
                                    {
                                        std::fs::remove_file(&p).unwrap();
                                    }
                                }
                                let (_hub1b, engine1b) = build_r7_sqlite_e2ee_engine(
                                    dir.path(),
                                    "hub-r10-1b",
                                    "acct-a",
                                    Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                                    Arc::clone(&kek),
                                );
                                std::fs::set_permissions(
                                    &archive_dir,
                                    std::fs::Permissions::from_mode(0o500),
                                )
                                .unwrap();
                                let fail_c = engine1b
                                    .execute_e2ee_command(
                                        &call_ws,
                                        "desktop_reset_identity",
                                        make_payload(&orig_reset_id),
                                    )
                                    .await;
                                std::fs::set_permissions(
                                    &archive_dir,
                                    std::fs::Permissions::from_mode(0o700),
                                )
                                .unwrap();
                                assert!(
                                    fail_c.is_err(),
                                    "{label}: ArchiveCreation fault must fail"
                                );
                            }
                            StepBoundary::CreationDelete => {
                                *hooked.after_save_n_dir_swap.lock() =
                                    Some((1, creations_file.clone(), creations_bak.clone()));
                                restore_dir_swap = true;
                            }
                            StepBoundary::CustodyDelete => {
                                hooked.fail_on_delete_n.store(1, Ordering::SeqCst);
                            }
                            StepBoundary::LedgerDelete => {
                                std::fs::set_permissions(
                                    &ledger_dir,
                                    std::fs::Permissions::from_mode(0o500),
                                )
                                .unwrap();
                                restore_perms.push((ledger_dir.clone(), 0o700));
                            }
                            StepBoundary::PinDelete => {
                                *hooked.after_delete_n_chmod.lock() =
                                    Some((1, dir.path().to_path_buf(), 0o500));
                                restore_perms.push((dir.path().to_path_buf(), 0o700));
                            }
                            StepBoundary::ReceiptWrite => {
                                std::fs::create_dir_all(&receipts_dir).unwrap();
                                std::fs::set_permissions(
                                    &receipts_dir,
                                    std::fs::Permissions::from_mode(0o500),
                                )
                                .unwrap();
                                restore_perms.push((receipts_dir.clone(), 0o700));
                            }
                        }

                        if !matches!(step, StepBoundary::ArchiveCreation) {
                            let first_res = engine1
                                .execute_e2ee_command(
                                    &call_ws,
                                    "desktop_reset_identity",
                                    make_payload(&orig_reset_id),
                                )
                                .await;
                            for (p, mode) in &restore_perms {
                                drop(std::fs::set_permissions(
                                    p,
                                    std::fs::Permissions::from_mode(*mode),
                                ));
                            }
                            if restore_dir_swap && creations_file.is_dir() {
                                std::fs::remove_dir(&creations_file).expect("remove dir");
                                std::fs::rename(&creations_bak, &creations_file)
                                    .expect("restore creations");
                            }
                            assert!(first_res.is_err(), "{label}: injected fault must fail");
                        }

                        (gh, gh_sibling, gh_other, orig_blob_hex)
                    };

                    // Restart cleanly and retry with either the same resetId or a new resetId.
                    let (_hub2, engine2) = build_r7_sqlite_e2ee_engine(
                        dir.path(),
                        "hub-r10-2",
                        "acct-a",
                        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                        Arc::clone(&kek),
                    );
                    let retry1 = match engine2
                        .execute_e2ee_command(
                            &call_ws,
                            "desktop_reset_identity",
                            make_payload(&retry_reset_id),
                        )
                        .await
                    {
                        Ok(ClientReply::Json { data, .. }) => data,
                        Ok(_) => {
                            failures.push(format!("{label}: non-json retry reply"));
                            continue;
                        }
                        Err(err) => {
                            failures.push(format!("{label}: retry failed: {err:?}"));
                            continue;
                        }
                    };
                    let retry2 = match engine2
                        .execute_e2ee_command(
                            &call_ws,
                            "desktop_reset_identity",
                            make_payload(&retry_reset_id),
                        )
                        .await
                    {
                        Ok(ClientReply::Json { data, .. }) => data,
                        other => {
                            failures.push(format!("{label}: second retry failed: {other:?}"));
                            continue;
                        }
                    };
                    if retry1 != retry2 {
                        failures.push(format!(
                            "{label}: receipt not idempotent: {retry1} != {retry2}"
                        ));
                        continue;
                    }
                    if retry1["skipped"] != json!([]) {
                        failures.push(format!(
                            "{label}: expected empty skipped, got {}",
                            retry1["skipped"]
                        ));
                        continue;
                    }

                    // Verify custody, ledger, pin, and original intent/archive state.
                    let gid: [u8; 32] = hex::decode(&gh).unwrap().try_into().unwrap();
                    if sqlite
                        .load(&CustodyScope {
                            server_id: server_id.clone(),
                            group_id: gid,
                        })
                        .await
                        .unwrap()
                        .is_some()
                    {
                        failures.push(format!("{label}: custody row still present after retry"));
                        continue;
                    }
                    let ledger_file = dir
                        .path()
                        .join("e2ee_ledger_records")
                        .join(format!("{}.json", hex::encode(ws.0.as_bytes())));
                    if ledger_file.exists() {
                        failures.push(format!("{label}: ledger file stranded after retry"));
                        continue;
                    }
                    if engine2
                        .execute_e2ee_command(
                            &ws,
                            "desktop_open",
                            json!({ "expectedAccountId": "acct-a" }),
                        )
                        .await
                        .is_ok()
                    {
                        failures.push(format!("{label}: workspace pin still openable after retry"));
                        continue;
                    }
                    // Re-prepare R AND record_created for W MUST succeed cleanly (neither
                    // `e2ee_incomplete-local` nor `e2ee_conflict` from a stranded pin!).
                    let reprep = match engine2
                        .execute_e2ee_command(
                            &acct_ws,
                            "desktop_prepare_creation",
                            json!({
                                "accountId": "acct-a",
                                "requestId": req_id,
                                "name": "R10 Recreated Vault",
                                "slug": "r10-recreated-vault",
                            }),
                        )
                        .await
                    {
                        Ok(ClientReply::Json { data, .. }) => data,
                        other => {
                            failures.push(format!("{label}: re-prepare failed: {other:?}"));
                            continue;
                        }
                    };
                    let gh_new = reprep["genesisHashHex"].as_str().unwrap().to_string();
                    if gh_new == gh {
                        failures.push(format!("{label}: re-prepare returned old stranded genesis"));
                        continue;
                    }
                    if let Err(err) = engine2
                        .execute_e2ee_command(
                            &ws,
                            "desktop_record_created",
                            json!({
                                "workspaceId": ws.0,
                                "genesisHash": gh_new,
                                "requestId": req_id,
                            }),
                        )
                        .await
                    {
                        failures.push(format!(
                            "{label}: record_created after reset failed (stranded pin?): {err:?}"
                        ));
                        continue;
                    }
                    if let Err(err) = engine2
                        .execute_e2ee_command(
                            &ws,
                            "desktop_open",
                            json!({ "expectedAccountId": "acct-a" }),
                        )
                        .await
                    {
                        failures.push(format!("{label}: open recreated ws failed: {err:?}"));
                        continue;
                    }

                    if !matches!(step, StepBoundary::IntentWrite) {
                        let orig_receipt = dir
                            .path()
                            .join("e2ee_reset_receipts")
                            .join(&acct_hash)
                            .join(format!("{orig_reset_id}.json"));
                        if !orig_receipt.exists() {
                            failures.push(format!(
                                "{label}: original unfinished intent was never completed (no receipt)"
                            ));
                            continue;
                        }
                        let orig_archive_dir = dir
                            .path()
                            .join("e2ee_reset_archives")
                            .join(&acct_hash)
                            .join(&orig_reset_id);
                        let mut found_blob = false;
                        if let Ok(rd) = std::fs::read_dir(&orig_archive_dir) {
                            for entry in rd.flatten() {
                                let p = entry.path();
                                if p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                                    n.starts_with("workspace-") && n.ends_with(".json")
                                }) && let Ok(raw) = std::fs::read(&p)
                                    && let Ok(val) = serde_json::from_slice::<Value>(&raw)
                                    && val["custodyBlobHex"] == json!(orig_blob_hex)
                                {
                                    found_blob = true;
                                }
                            }
                        }
                        if !found_blob {
                            failures.push(format!(
                                "{label}: original byte-exact custody archive missing"
                            ));
                            continue;
                        }
                    }

                    // Verify second same-account workspace (`ws_sibling`) respects scope:
                    // untouched & openable for SingleWorkspace, deleted for AccountWide.
                    let gid_sib: [u8; 32] = hex::decode(&gh_sibling).unwrap().try_into().unwrap();
                    match scope {
                        ResetScope::SingleWorkspace => {
                            if engine2
                                .execute_e2ee_command(
                                    &ws_sibling,
                                    "desktop_open",
                                    json!({ "expectedAccountId": "acct-a" }),
                                )
                                .await
                                .is_err()
                            {
                                failures.push(format!(
                                    "{label}: sibling workspace outside SingleWorkspace scope was damaged"
                                ));
                                continue;
                            }
                        }
                        ResetScope::AccountWide => {
                            if sqlite
                                .load(&CustodyScope {
                                    server_id: server_id.clone(),
                                    group_id: gid_sib,
                                })
                                .await
                                .unwrap()
                                .is_some()
                            {
                                failures.push(format!(
                                    "{label}: sibling workspace custody not deleted in AccountWide reset"
                                ));
                                continue;
                            }
                        }
                    }

                    // Verify another account's workspace (`ws_other`, `acct-b`) is ALWAYS untouched
                    // and openable across all 64 scenarios!
                    let gid_other: [u8; 32] = hex::decode(&gh_other).unwrap().try_into().unwrap();
                    if sqlite
                        .load(&CustodyScope {
                            server_id: server_id.clone(),
                            group_id: gid_other,
                        })
                        .await
                        .unwrap()
                        .is_none()
                    {
                        failures.push(format!("{label}: other account custody was touched"));
                        continue;
                    }
                    let (_hub_other_chk, engine_other_chk) = build_r7_sqlite_e2ee_engine(
                        dir.path(),
                        "hub-r10-other-chk",
                        "acct-b",
                        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                        Arc::clone(&kek),
                    );
                    if let Err(err) = engine_other_chk
                        .execute_e2ee_command(
                            &ws_other,
                            "desktop_open",
                            json!({ "expectedAccountId": "acct-b" }),
                        )
                        .await
                    {
                        failures.push(format!(
                            "{label}: other account workspace no longer openable: {err:?}"
                        ));
                    }
                }
            }
        }
    }

    assert_eq!(total_cases, 64);
    assert!(
        failures.is_empty(),
        "R10 full interrupt matrix failed {}/{} cases:\n{}",
        failures.len(),
        total_cases,
        failures.join("\n")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r10_unfinished_intent_isolation_other_account_and_old_intent_errors_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::{CustodyScope, E2eeStore, SqliteE2eeStore};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().expect("tempdir");
    let sqlite =
        Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
    let kek = Arc::new(PauseHookDiskKekPort::new(
        dir.path().join("r10_iso_kek.json"),
    ));
    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_a_hash = hex::encode(Sha256::digest(b"acct-a"));
    let acct_b_hash = hex::encode(Sha256::digest(b"acct-b"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    // 1. Account B creates ws-b1 and starts a reset interrupted at LedgerDelete (unfinished intent
    //    remains in `e2ee_reset_intents/<acct-b-hash>/`), plus Account B has an intact ws-b2.
    let ws_b1 = WorkspaceId("ws-r10-b1".to_string());
    let ws_b2 = WorkspaceId("ws-r10-b2".to_string());
    let reset_b_old = "bbbb1010-aaaa-4333-8444-555555550001";
    let (gh_b1, gh_b2) = {
        let (_hub_b, engine_b) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r10-b1",
            "acct-b",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        let ClientReply::Json { data: p1, .. } = engine_b
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-b",
                    "requestId": "req_r10_iso_b1_00001",
                    "name": "B1",
                    "slug": "b1",
                }),
            )
            .await
            .expect("prepare b1")
        else {
            panic!("expected json");
        };
        let gh_b1 = p1["genesisHashHex"].as_str().unwrap().to_string();
        engine_b
            .execute_e2ee_command(
                &ws_b1,
                "desktop_record_created",
                json!({ "workspaceId": ws_b1.0, "genesisHash": gh_b1, "requestId": "req_r10_iso_b1_00001" }),
            )
            .await
            .expect("record b1");

        let ClientReply::Json { data: p2, .. } = engine_b
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-b",
                    "requestId": "req_r10_iso_b2_00002",
                    "name": "B2",
                    "slug": "b2",
                }),
            )
            .await
            .expect("prepare b2")
        else {
            panic!("expected json");
        };
        let gh_b2 = p2["genesisHashHex"].as_str().unwrap().to_string();
        engine_b
            .execute_e2ee_command(
                &ws_b2,
                "desktop_record_created",
                json!({ "workspaceId": ws_b2.0, "genesisHash": gh_b2, "requestId": "req_r10_iso_b2_00002" }),
            )
            .await
            .expect("record b2");

        // Interrupt single-workspace reset of ws_b1 at LedgerDelete.
        let ledger_dir = dir.path().join("e2ee_ledger_records");
        std::fs::set_permissions(&ledger_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let fail_b = engine_b
            .execute_e2ee_command(
                &ws_b1,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_b1.0,
                    "resetId": reset_b_old,
                    "confirm": true,
                    "expectedAccountId": "acct-b",
                }),
            )
            .await;
        std::fs::set_permissions(&ledger_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(fail_b.is_err(), "B's interrupted reset must fail");
        (gh_b1, gh_b2)
    };

    let b_intent_path = dir
        .path()
        .join("e2ee_reset_intents")
        .join(&acct_b_hash)
        .join(format!("{reset_b_old}.json"));
    let b_receipt_path = dir
        .path()
        .join("e2ee_reset_receipts")
        .join(&acct_b_hash)
        .join(format!("{reset_b_old}.json"));
    let b1_ledger_file = dir
        .path()
        .join("e2ee_ledger_records")
        .join(format!("{}.json", hex::encode(ws_b1.0.as_bytes())));
    assert!(b_intent_path.exists(), "B's unfinished intent must exist");
    assert!(!b_receipt_path.exists(), "B's receipt must not exist yet");
    assert!(b1_ledger_file.exists(), "B1's ledger must still exist");

    // 2. Account A runs an account-wide reset (creating ws-a1 first). B's unfinished intent and
    //    B's workspaces MUST remain completely untouched!
    let ws_a1 = WorkspaceId("ws-r10-a1".to_string());
    let ws_a2 = WorkspaceId("ws-r10-a2".to_string());
    {
        let (_hub_a, engine_a) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r10-a1",
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        let ClientReply::Json { data: pa1, .. } = engine_a
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": "req_r10_iso_a1_00001",
                    "name": "A1",
                    "slug": "a1",
                }),
            )
            .await
            .expect("prepare a1")
        else {
            panic!("expected json");
        };
        let gh_a1 = pa1["genesisHashHex"].as_str().unwrap().to_string();
        engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_record_created",
                json!({ "workspaceId": ws_a1.0, "genesisHash": gh_a1, "requestId": "req_r10_iso_a1_00001" }),
            )
            .await
            .expect("record a1");

        let ClientReply::Json { data: res_a, .. } = engine_a
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": "aaaa1010-aaaa-4333-8444-555555550001",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("A's reset must succeed without touching B")
        else {
            panic!("expected json");
        };
        assert_eq!(res_a["skipped"], json!([]));

        // Verify B's unfinished intent, ledger, and ws_b2 are completely untouched!
        assert!(
            b_intent_path.exists(),
            "B's unfinished intent MUST NOT be touched by A"
        );
        assert!(
            !b_receipt_path.exists(),
            "B's receipt MUST NOT be written by A"
        );
        assert!(
            b1_ledger_file.exists(),
            "B1's ledger MUST NOT be deleted by A"
        );
        let gid_b2: [u8; 32] = hex::decode(&gh_b2).unwrap().try_into().unwrap();
        assert!(
            sqlite
                .load(&CustodyScope {
                    server_id: server_id.clone(),
                    group_id: gid_b2,
                })
                .await
                .unwrap()
                .is_some(),
            "B2 custody must remain intact"
        );

        // 3. Test old-intent retryable failure blocks new intent write, and old-intent skipped
        //    entries merge into the new call's result + receipt.
        let ClientReply::Json { data: pa1_b, .. } = engine_a
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": "req_r10_iso_a1_again01",
                    "name": "A1 Again",
                    "slug": "a1-again",
                }),
            )
            .await
            .expect("prepare a1 again")
        else {
            panic!("expected json");
        };
        let gh_a1_b = pa1_b["genesisHashHex"].as_str().unwrap().to_string();
        engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_record_created",
                json!({
                    "workspaceId": ws_a1.0,
                    "genesisHash": gh_a1_b,
                    "requestId": "req_r10_iso_a1_again01",
                }),
            )
            .await
            .expect("record a1 again");

        let ClientReply::Json { data: pa2, .. } = engine_a
            .execute_e2ee_command(
                &acct_ws,
                "desktop_prepare_creation",
                json!({
                    "accountId": "acct-a",
                    "requestId": "req_r10_iso_a2_00002",
                    "name": "A2",
                    "slug": "a2",
                }),
            )
            .await
            .expect("prepare a2")
        else {
            panic!("expected json");
        };
        let gh_a2 = pa2["genesisHashHex"].as_str().unwrap().to_string();
        engine_a
            .execute_e2ee_command(
                &ws_a2,
                "desktop_record_created",
                json!({
                    "workspaceId": ws_a2.0,
                    "genesisHash": gh_a2,
                    "requestId": "req_r10_iso_a2_00002",
                }),
            )
            .await
            .expect("record a2");

        // Interrupt A's single-workspace reset of ws_a1 at ArchiveWs (intent written, no archive).
        let a_archives_dir = dir.path().join("e2ee_reset_archives").join(&acct_a_hash);
        std::fs::create_dir_all(&a_archives_dir).unwrap();
        std::fs::set_permissions(&a_archives_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let reset_a_old = "aaaa1010-aaaa-4333-8444-555555550002";
        let fail_a_old = engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_a1.0,
                    "resetId": reset_a_old,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await;
        assert!(fail_a_old.is_err());

        // While archives dir is STILL read-only, calling reset with a NEW resetId covering ws_a1
        // MUST fail retryably while draining reset_a_old and MUST NOT write reset_a_new's intent!
        let reset_a_new = "aaaa1010-aaaa-4333-8444-555555550003";
        let err_new = engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_a1.0,
                    "resetId": reset_a_new,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect_err("new reset covering ws_a1 must fail retryably while old intent fails");
        std::fs::set_permissions(&a_archives_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            err_new.disposition().is_retryable(),
            "old intent failure must return a retryable error: {err_new:?}"
        );
        let a_new_intent = dir
            .path()
            .join("e2ee_reset_intents")
            .join(&acct_a_hash)
            .join(format!("{reset_a_new}.json"));
        assert!(
            !a_new_intent.exists(),
            "new intent MUST NOT be written when draining old intent fails"
        );

        // Now bump ws_a1's custody rev in SQLite so reset_a_old skips ws_a1 on version mismatch!
        let gid_a1_b: [u8; 32] = hex::decode(&gh_a1_b).unwrap().try_into().unwrap();
        let scope_a1_b = CustodyScope {
            server_id: server_id.clone(),
            group_id: gid_a1_b,
        };
        let mut row_a1 = sqlite.load(&scope_a1_b).await.unwrap().expect("ws_a1 row");
        let cur_rev = row_a1.rev;
        row_a1.rev = cur_rev + 1;
        sqlite
            .save_atomic(&scope_a1_b, Some(cur_rev), &row_a1)
            .await
            .expect("bump ws_a1 rev");

        // Now retry reset_a_new for ws_a1:
        // - reset_a_old drains cleanly and skips ws_a1 (version mismatch = normal completion)
        // - reset_a_new archives & deletes ws_a1 at its bumped rev, leaving ws_a2 untouched
        // - reset_a_new's result AND idempotent receipt include reset_a_old's skipped ws_a1!
        let ClientReply::Json { data: res_new1, .. } = engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_a1.0,
                    "resetId": reset_a_new,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("reset_a_new must succeed after draining reset_a_old")
        else {
            panic!("expected json");
        };
        let ClientReply::Json { data: res_new2, .. } = engine_a
            .execute_e2ee_command(
                &ws_a1,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_a1.0,
                    "resetId": reset_a_new,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("idempotent retry of reset_a_new must match")
        else {
            panic!("expected json");
        };
        assert_eq!(res_new1, res_new2, "receipt must preserve merged skipped");
        let skipped_arr = res_new1["skipped"].as_array().expect("skipped array");
        assert!(
            skipped_arr
                .iter()
                .any(|s| s["kind"] == "workspace" && s["id"] == ws_a1.0),
            "old intent's skipped ws_a1 must be merged into new call's result: {skipped_arr:?}"
        );
        assert!(
            dir.path()
                .join("e2ee_reset_receipts")
                .join(&acct_a_hash)
                .join(format!("{reset_a_old}.json"))
                .exists(),
            "old intent receipt must be written"
        );
        // ws_a1 was deleted by reset_a_new; ws_a2 was outside scope and remains openable.
        assert!(
            engine_a
                .execute_e2ee_command(
                    &ws_a1,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_err(),
            "ws_a1 must be deleted by reset_a_new"
        );
        assert!(
            engine_a
                .execute_e2ee_command(
                    &ws_a2,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_ok(),
            "ws_a2 outside single-workspace scope must remain openable"
        );

        // 4. Corrupt old intent for A fails closed with retryable error and writes no new intent.
        let corrupt_old = "aaaa1010-aaaa-4333-8444-555555550004";
        let corrupt_path = dir
            .path()
            .join("e2ee_reset_intents")
            .join(&acct_a_hash)
            .join(format!("{corrupt_old}.json"));
        std::fs::create_dir_all(corrupt_path.parent().unwrap()).unwrap();
        std::fs::write(&corrupt_path, b"{not-json").unwrap();
        let after_corrupt_id = "aaaa1010-aaaa-4333-8444-555555550005";
        let err_corrupt = engine_a
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": after_corrupt_id,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect_err("corrupt old intent must fail closed");
        assert!(
            err_corrupt.disposition().is_retryable(),
            "corrupt old intent error must be retryable: {err_corrupt:?}"
        );
        assert!(
            !dir.path()
                .join("e2ee_reset_intents")
                .join(&acct_a_hash)
                .join(format!("{after_corrupt_id}.json"))
                .exists(),
            "corrupt old intent must prevent writing a new intent"
        );
        // ws_a2 must still be intact!
        assert!(
            engine_a
                .execute_e2ee_command(
                    &ws_a2,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_ok()
        );
    }

    // 5. Finally switch back to Account B: A's corrupt intent MUST NOT block B, and B's new-ID
    //    single-workspace reset drains B's unfinished intent cleanly (removing ws_b1's ledger+pin)!
    let (_hub_b2, engine_b2) = build_r7_sqlite_e2ee_engine(
        dir.path(),
        "hub-r10-b2",
        "acct-b",
        Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
        Arc::clone(&kek),
    );
    let ClientReply::Json {
        data: res_b_new, ..
    } = engine_b2
        .execute_e2ee_command(
            &ws_b1,
            "desktop_reset_identity",
            json!({
                "workspaceId": ws_b1.0,
                "resetId": "bbbb1010-aaaa-4333-8444-555555550002",
                "confirm": true,
                "expectedAccountId": "acct-b",
            }),
        )
        .await
        .expect("B's new-ID reset must drain B's old intent cleanly and ignore A's corrupt intent")
    else {
        panic!("expected json");
    };
    assert_eq!(res_b_new["skipped"], json!([]));
    assert!(
        b_receipt_path.exists(),
        "B's old intent must now have a receipt"
    );
    assert!(!b1_ledger_file.exists(), "B1's ledger must now be deleted");
    let gid_b1: [u8; 32] = hex::decode(&gh_b1).unwrap().try_into().unwrap();
    assert!(
        sqlite
            .load(&CustodyScope {
                server_id,
                group_id: gid_b1,
            })
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        engine_b2
            .execute_e2ee_command(
                &ws_b2,
                "desktop_open",
                json!({ "expectedAccountId": "acct-b" }),
            )
            .await
            .is_ok(),
        "B2 must remain openable after single-workspace reset of B1"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r11_p1_1_persistent_fault_on_workspace_a_never_blocks_resetting_b_on_sqlite() {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use loro_e2ee::{E2eeStore, SqliteE2eeStore};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));

    // =========================================================================
    // P1-1: Persistent archive fault on workspace A MUST NOT block resetting B
    // =========================================================================
    {
        let dir = tempfile::tempdir().expect("tempdir p1-1");
        let sqlite =
            Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
        let kek = Arc::new(PauseHookDiskKekPort::new(
            dir.path().join("r11_p1_kek.json"),
        ));
        let ws_a = WorkspaceId("ws-r11-p1-a".to_string());
        let ws_b = WorkspaceId("ws-r11-p1-b".to_string());
        let reset_a_fault = "aaaa1111-1111-4333-8444-555555550001";

        let a_archive_dir = dir
            .path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(reset_a_fault);
        {
            let (_hub1, engine1) = build_r7_sqlite_e2ee_engine(
                dir.path(),
                "hub-r11-p1-1",
                "acct-a",
                Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                Arc::clone(&kek),
            );
            for (ws, req_id, slug) in [
                (&ws_a, "req_r11_p1_ws_a_0001", "r11-p1-a"),
                (&ws_b, "req_r11_p1_ws_b_0002", "r11-p1-b"),
            ] {
                let ClientReply::Json { data: prep, .. } = engine1
                    .execute_e2ee_command(
                        &acct_ws,
                        "desktop_prepare_creation",
                        json!({
                            "accountId": "acct-a",
                            "requestId": req_id,
                            "name": slug,
                            "slug": slug,
                        }),
                    )
                    .await
                    .expect("prepare")
                else {
                    panic!("expected json");
                };
                let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
                engine1
                    .execute_e2ee_command(
                        ws,
                        "desktop_record_created",
                        json!({
                            "workspaceId": ws.0,
                            "genesisHash": gh,
                            "requestId": req_id,
                        }),
                    )
                    .await
                    .expect("record");
            }

            // Make ONLY reset_a_fault's archive directory unwritable (`0o500`), leaving parent
            // `e2ee_reset_archives/<acct-hash>` writable (`0o700`) so B's reset can write its own.
            std::fs::create_dir_all(&a_archive_dir).unwrap();
            std::fs::set_permissions(&a_archive_dir, std::fs::Permissions::from_mode(0o500))
                .unwrap();
            let err_a = engine1
                .execute_e2ee_command(
                    &ws_a,
                    "desktop_reset_identity",
                    json!({
                        "workspaceId": ws_a.0,
                        "resetId": reset_a_fault,
                        "confirm": true,
                        "expectedAccountId": "acct-a",
                    }),
                )
                .await;
            assert!(
                err_a.is_err(),
                "A's reset must fail on unwritable archive dir"
            );
        }

        // Restart while A's archive dir is STILL unwritable (`0o500`).
        let (_hub2, engine2) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r11-p1-2",
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        // Resetting B with two different new resetIds MUST succeed (never blocked by A's fault!).
        let reset_b_1 = "bbbb1111-1111-4333-8444-555555550001";
        let ClientReply::Json { data: res_b1, .. } = engine2
            .execute_e2ee_command(
                &ws_b,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_b.0,
                    "resetId": reset_b_1,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("P1-1: resetting B MUST NOT be blocked by A's persistent archive fault")
        else {
            panic!("expected json");
        };
        assert_eq!(res_b1["skipped"], json!([]));
        assert!(
            engine2
                .execute_e2ee_command(
                    &ws_b,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_err(),
            "B must be reset"
        );
        assert!(
            engine2
                .execute_e2ee_command(
                    &ws_a,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_ok(),
            "A must remain untouched and openable"
        );
        // A second new-ID reset of B also succeeds cleanly.
        let reset_b_2 = "bbbb1111-1111-4333-8444-555555550002";
        engine2
            .execute_e2ee_command(
                &ws_b,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_b.0,
                    "resetId": reset_b_2,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("second single reset of B must also succeed");

        // Account-wide reset STILL drains A and returns a retryable error while A's fault persists!
        let reset_acct_blocked = "cccc1111-1111-4333-8444-555555550001";
        let err_acct = engine2
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_acct_blocked,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect_err("account-wide reset must still fail retryably while A's fault persists");
        assert!(err_acct.disposition().is_retryable());
        assert!(
            !dir.path()
                .join("e2ee_reset_intents")
                .join(&acct_hash)
                .join(format!("{reset_acct_blocked}.json"))
                .exists(),
            "account-wide intent must not be written when draining A fails"
        );

        // Restore A's archive dir perms -> account-wide reset finishes A cleanly!
        std::fs::set_permissions(&a_archive_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        engine2
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_acct_blocked,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("account-wide reset succeeds once A's fault clears");
        assert!(
            engine2
                .execute_e2ee_command(
                    &ws_a,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_err()
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn p1_r11_p1_2_single_reset_keeps_other_account_targets_and_finishes_on_account_reset_on_sqlite()
 {
    use lody_client::{ClientE2eeEngine, ClientReply};
    use lody_core::ServerId;
    use loro_e2ee::{CustodyScope, E2eeStore, SqliteE2eeStore};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::os::unix::fs::PermissionsExt;

    let acct_ws = WorkspaceId("__account__".to_string());
    let acct_hash = hex::encode(Sha256::digest(b"acct-a"));
    let server_id = ServerId::official_cloud().as_str().to_string();

    // =========================================================================
    // P1-2 + Idempotency: Single-workspace reset of B MUST NOT wipe A from an
    // old account-wide intent; partial drain stays receipt-less, re-running B
    // is an idempotent no-op, and a later account-wide reset finishes A + receipt.
    // =========================================================================
    {
        let dir = tempfile::tempdir().expect("tempdir p1-2");
        let sqlite =
            Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
        let kek = Arc::new(PauseHookDiskKekPort::new(
            dir.path().join("r11_p2_kek.json"),
        ));
        let ws_a = WorkspaceId("ws-r11-p2-a".to_string());
        let ws_b = WorkspaceId("ws-r11-p2-b".to_string());
        let ws_c = WorkspaceId("ws-r11-p2-c".to_string());
        let reset_acct_old = "aaaa1111-2222-4333-8444-555555550001";

        let (gh_a, gh_b, gh_c, blob_a_hex, blob_b_hex, blob_c_hex) = {
            let (_hub1, engine1) = build_r7_sqlite_e2ee_engine(
                dir.path(),
                "hub-r11-p2-1",
                "acct-a",
                Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
                Arc::clone(&kek),
            );
            let mut ghs = Vec::new();
            let mut blobs = Vec::new();
            for (ws, req_id, slug) in [
                (&ws_a, "req_r11_p2_ws_a_0001", "r11-p2-a"),
                (&ws_b, "req_r11_p2_ws_b_0002", "r11-p2-b"),
                (&ws_c, "req_r11_p2_ws_c_0003", "r11-p2-c"),
            ] {
                let ClientReply::Json { data: prep, .. } = engine1
                    .execute_e2ee_command(
                        &acct_ws,
                        "desktop_prepare_creation",
                        json!({
                            "accountId": "acct-a",
                            "requestId": req_id,
                            "name": slug,
                            "slug": slug,
                        }),
                    )
                    .await
                    .expect("prepare")
                else {
                    panic!("expected json");
                };
                let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
                engine1
                    .execute_e2ee_command(
                        ws,
                        "desktop_record_created",
                        json!({
                            "workspaceId": ws.0,
                            "genesisHash": gh,
                            "requestId": req_id,
                        }),
                    )
                    .await
                    .expect("record");
                let gid: [u8; 32] = hex::decode(&gh).unwrap().try_into().unwrap();
                let blob_hex = hex::encode(
                    sqlite
                        .load(&CustodyScope {
                            server_id: server_id.clone(),
                            group_id: gid,
                        })
                        .await
                        .unwrap()
                        .unwrap()
                        .custody_blob,
                );
                ghs.push(gh);
                blobs.push(blob_hex);
            }

            // Confirm account-wide reset, fail on first archive write -> intent written, all
            // three workspaces stay intact.
            let old_archive_dir = dir
                .path()
                .join("e2ee_reset_archives")
                .join(&acct_hash)
                .join(reset_acct_old);
            std::fs::create_dir_all(&old_archive_dir).unwrap();
            std::fs::set_permissions(&old_archive_dir, std::fs::Permissions::from_mode(0o500))
                .unwrap();
            let err_old = engine1
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_reset_identity",
                    json!({
                        "resetId": reset_acct_old,
                        "confirm": true,
                        "expectedAccountId": "acct-a",
                    }),
                )
                .await;
            std::fs::set_permissions(&old_archive_dir, std::fs::Permissions::from_mode(0o700))
                .unwrap();
            assert!(err_old.is_err(), "account reset archive write must fail");
            (
                ghs[0].clone(),
                ghs[1].clone(),
                ghs[2].clone(),
                blobs[0].clone(),
                blobs[1].clone(),
                blobs[2].clone(),
            )
        };

        let old_intent_path = dir
            .path()
            .join("e2ee_reset_intents")
            .join(&acct_hash)
            .join(format!("{reset_acct_old}.json"));
        let old_receipt_path = dir
            .path()
            .join("e2ee_reset_receipts")
            .join(&acct_hash)
            .join(format!("{reset_acct_old}.json"));
        assert!(old_intent_path.exists());
        assert!(!old_receipt_path.exists());

        // Restart cleanly: A, B, C all open fine.
        let (_hub2, engine2) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r11-p2-2",
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        for ws in [&ws_a, &ws_b, &ws_c] {
            engine2
                .execute_e2ee_command(ws, "desktop_open", json!({ "expectedAccountId": "acct-a" }))
                .await
                .expect("all three workspaces open fine before B reset");
        }

        // User confirms a single-workspace reset of B ONLY (new resetId).
        let reset_b_only = "bbbb1111-2222-4333-8444-555555550001";
        let ClientReply::Json { data: res_b, .. } = engine2
            .execute_e2ee_command(
                &ws_b,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_b.0,
                    "resetId": reset_b_only,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("single-workspace reset of B must succeed")
        else {
            panic!("expected json");
        };
        assert_eq!(res_b["skipped"], json!([]));
        // B is deleted.
        assert!(
            engine2
                .execute_e2ee_command(
                    &ws_b,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_err(),
            "B must be deleted"
        );
        // P1-2: A and C MUST remain completely intact and openable!
        let ClientReply::Json { data: open_a, .. } = engine2
            .execute_e2ee_command(
                &ws_a,
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .expect("P1-2: A MUST remain openable after single-workspace reset of B")
        else {
            panic!("expected json");
        };
        assert_eq!(open_a["genesisHash"], json!(gh_a));
        let ClientReply::Json { data: open_c, .. } = engine2
            .execute_e2ee_command(
                &ws_c,
                "desktop_open",
                json!({ "expectedAccountId": "acct-a" }),
            )
            .await
            .expect("P1-2: C MUST remain openable after single-workspace reset of B")
        else {
            panic!("expected json");
        };
        assert_eq!(open_c["genesisHash"], json!(gh_c));
        // Old account-wide intent MUST still be unfinished (no receipt yet)!
        assert!(
            old_intent_path.exists(),
            "old account-wide intent must stay pending"
        );
        assert!(
            !old_receipt_path.exists(),
            "P1-2: partially drained old account-wide intent must NOT write a receipt yet"
        );

        // Idempotency check (Requirement 4): re-running single-workspace reset of B (which was
        // already finished inside reset_acct_old) MUST be an idempotent no-op with empty skipped,
        // leaving A & C intact and old intent still pending!
        let reset_b_idemp = "bbbb1111-2222-4333-8444-555555550002";
        let ClientReply::Json {
            data: res_b_idemp, ..
        } = engine2
            .execute_e2ee_command(
                &ws_b,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_b.0,
                    "resetId": reset_b_idemp,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("re-running already-finished B group must be an idempotent no-op")
        else {
            panic!("expected json");
        };
        assert_eq!(res_b_idemp["skipped"], json!([]));
        assert!(
            engine2
                .execute_e2ee_command(
                    &ws_a,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_ok(),
            "A still openable after idempotent B re-run"
        );
        assert!(!old_receipt_path.exists());

        // Now run an account-wide reset with a new ID -> finishes the remainder (A & C), treats
        // already-finished B as an idempotent no-op, and writes old intent's receipt!
        let reset_acct_new = "cccc1111-2222-4333-8444-555555550001";
        let ClientReply::Json {
            data: res_acct_new, ..
        } = engine2
            .execute_e2ee_command(
                &acct_ws,
                "desktop_reset_identity",
                json!({
                    "resetId": reset_acct_new,
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("account-wide reset with new ID must finish remainder of old intent")
        else {
            panic!("expected json");
        };
        assert_eq!(res_acct_new["skipped"], json!([]));
        assert!(
            old_receipt_path.exists(),
            "old account-wide intent receipt MUST now exist"
        );
        assert!(
            !old_intent_path.exists(),
            "old account-wide intent file should be cleaned up"
        );
        for (ws, gh) in [(&ws_a, &gh_a), (&ws_b, &gh_b), (&ws_c, &gh_c)] {
            let gid: [u8; 32] = hex::decode(gh).unwrap().try_into().unwrap();
            assert!(
                sqlite
                    .load(&CustodyScope {
                        server_id: server_id.clone(),
                        group_id: gid,
                    })
                    .await
                    .unwrap()
                    .is_none(),
                "{} custody must be deleted",
                ws.0
            );
            assert!(
                engine2
                    .execute_e2ee_command(
                        ws,
                        "desktop_open",
                        json!({ "expectedAccountId": "acct-a" }),
                    )
                    .await
                    .is_err()
            );
        }
        // Verify old archive dir holds byte-exact blobs for all three workspaces A, B, and C.
        let old_archive_dir = dir
            .path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(reset_acct_old);
        let mut archived = std::collections::HashMap::new();
        for entry in std::fs::read_dir(&old_archive_dir).expect("read old archive dir") {
            let p = entry.unwrap().path();
            let name = p.file_name().unwrap().to_str().unwrap().to_string();
            if name.starts_with("workspace-") && name.ends_with(".json") {
                let v: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
                archived.insert(
                    v["workspaceId"].as_str().unwrap().to_string(),
                    v["custodyBlobHex"].as_str().unwrap().to_string(),
                );
            }
        }
        assert_eq!(
            archived.get(&ws_a.0).map(String::as_str),
            Some(blob_a_hex.as_str())
        );
        assert_eq!(
            archived.get(&ws_b.0).map(String::as_str),
            Some(blob_b_hex.as_str())
        );
        assert_eq!(
            archived.get(&ws_c.0).map(String::as_str),
            Some(blob_c_hex.as_str())
        );
    }

    // =========================================================================
    // Requirement 2 (remaining groups already done): completing every group of
    // an old account-wide intent via individual single-workspace resets writes
    // the old intent's receipt once the last remaining group finishes.
    // =========================================================================
    {
        let dir = tempfile::tempdir().expect("tempdir req2");
        let sqlite =
            Arc::new(SqliteE2eeStore::open(dir.path().join("e2ee.sqlite3")).expect("open sqlite"));
        let kek = Arc::new(PauseHookDiskKekPort::new(
            dir.path().join("r11_r2_kek.json"),
        ));
        let (_hub, engine) = build_r7_sqlite_e2ee_engine(
            dir.path(),
            "hub-r11-r2",
            "acct-a",
            Arc::clone(&sqlite) as Arc<dyn E2eeStore>,
            Arc::clone(&kek),
        );
        let ws_x = WorkspaceId("ws-r11-req2-x".to_string());
        let ws_y = WorkspaceId("ws-r11-req2-y".to_string());
        for (ws, req_id, slug) in [
            (&ws_x, "req_r11_req2_x_00001", "r11-req2-x"),
            (&ws_y, "req_r11_req2_y_00002", "r11-req2-y"),
        ] {
            let ClientReply::Json { data: prep, .. } = engine
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_prepare_creation",
                    json!({
                        "accountId": "acct-a",
                        "requestId": req_id,
                        "name": slug,
                        "slug": slug,
                    }),
                )
                .await
                .expect("prepare")
            else {
                panic!("expected json");
            };
            let gh = prep["genesisHashHex"].as_str().unwrap().to_string();
            engine
                .execute_e2ee_command(
                    ws,
                    "desktop_record_created",
                    json!({ "workspaceId": ws.0, "genesisHash": gh, "requestId": req_id }),
                )
                .await
                .expect("record");
        }

        let reset_xy_old = "aaaa1111-3333-4333-8444-555555550001";
        let xy_archive = dir
            .path()
            .join("e2ee_reset_archives")
            .join(&acct_hash)
            .join(reset_xy_old);
        std::fs::create_dir_all(&xy_archive).unwrap();
        std::fs::set_permissions(&xy_archive, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(
            engine
                .execute_e2ee_command(
                    &acct_ws,
                    "desktop_reset_identity",
                    json!({
                        "resetId": reset_xy_old,
                        "confirm": true,
                        "expectedAccountId": "acct-a",
                    }),
                )
                .await
                .is_err()
        );
        std::fs::set_permissions(&xy_archive, std::fs::Permissions::from_mode(0o700)).unwrap();

        let xy_receipt = dir
            .path()
            .join("e2ee_reset_receipts")
            .join(&acct_hash)
            .join(format!("{reset_xy_old}.json"));
        // Drain X only -> Y openable, receipt not written yet.
        engine
            .execute_e2ee_command(
                &ws_x,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_x.0,
                    "resetId": "bbbb1111-3333-4333-8444-555555550001",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("single reset X");
        assert!(!xy_receipt.exists());
        assert!(
            engine
                .execute_e2ee_command(
                    &ws_y,
                    "desktop_open",
                    json!({ "expectedAccountId": "acct-a" }),
                )
                .await
                .is_ok()
        );
        // Drain Y -> now every group of reset_xy_old is done -> receipt IS written!
        engine
            .execute_e2ee_command(
                &ws_y,
                "desktop_reset_identity",
                json!({
                    "workspaceId": ws_y.0,
                    "resetId": "bbbb1111-3333-4333-8444-555555550002",
                    "confirm": true,
                    "expectedAccountId": "acct-a",
                }),
            )
            .await
            .expect("single reset Y");
        assert!(
            xy_receipt.exists(),
            "old intent receipt must be written once all remaining groups are done"
        );
    }
}
