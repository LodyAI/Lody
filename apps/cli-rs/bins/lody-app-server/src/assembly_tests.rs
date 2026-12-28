use super::*;
#[cfg(feature = "connected")]
use lody_client::{ClientCommand, ClientReply, ClientStartConfig};
use lody_ports::{SequentialIdGenerator, VirtualClock};
use std::sync::atomic::AtomicUsize;

#[cfg(feature = "connected")]
#[path = "../../../crates/backend/tests/support/fake_rooms.rs"]
mod fake_rooms;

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
            e2ee_cloud_rpc: None,
            e2ee_verifier: None,
            at_rest_keys: None,
            personal_keyring: None,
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

    // Multi-workspace pairing_publish via connected runtime_device_credential_resolver sends per-workspace credentials.
    let resolver = runtime_device_credential_resolver(Arc::downgrade(&engine));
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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

    // 2b. /automation-control error shape matches TS strict schema (no extra `code` key)
    let mut auto_ctrl = UnixStream::connect(control_sock)
        .await
        .expect("connect control socket for automation-control");
    let auto_body =
        r#"{"machineId":"wrong-machine","workspaceId":"local","command":{"type":"list"}}"#;
    let auto_req = format!(
        "POST /automation-control HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{}: 1\r\n{}: {token}\r\n\r\n{auto_body}",
        auto_body.len(),
        lody_entry::ipc::LOCAL_CONTROL_HEADER,
        lody_entry::ipc::IPC_TOKEN_HEADER
    );
    auto_ctrl.write_all(auto_req.as_bytes()).await.unwrap();
    let mut auto_resp = String::new();
    auto_ctrl.read_to_string(&mut auto_resp).await.unwrap();
    assert!(
        auto_resp.starts_with("HTTP/1.1 403"),
        "/automation-control machine mismatch must return 403, got: {auto_resp}"
    );
    let auto_json: serde_json::Value =
        serde_json::from_str(auto_resp.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap();
    assert_eq!(
        auto_json.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["error", "ok"],
        "/automation-control error must strictly contain only ok and error: {auto_json}"
    );

    // 2c. /session-inbox-deliver is mounted on lody-app-server's control socket
    let mut inbox_ctrl = UnixStream::connect(control_sock)
        .await
        .expect("connect control socket for session-inbox-deliver");
    let inbox_body = r#"{"source":"external","sessionId":"missing-sess","message":"hello"}"#;
    let inbox_req = format!(
        "POST /session-inbox-deliver HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{}: 1\r\n{}: {token}\r\n\r\n{inbox_body}",
        inbox_body.len(),
        lody_entry::ipc::LOCAL_CONTROL_HEADER,
        lody_entry::ipc::IPC_TOKEN_HEADER
    );
    inbox_ctrl.write_all(inbox_req.as_bytes()).await.unwrap();
    let mut inbox_resp = String::new();
    inbox_ctrl.read_to_string(&mut inbox_resp).await.unwrap();
    assert!(
        inbox_resp.starts_with("HTTP/1.1 200"),
        "/session-inbox-deliver must return 200, got: {inbox_resp}"
    );
    let inbox_json: serde_json::Value =
        serde_json::from_str(inbox_resp.split("\r\n\r\n").nth(1).unwrap_or("")).unwrap();
    assert_eq!(
        inbox_json,
        serde_json::json!({"status": "unsubscribe", "reason": "session_not_found"})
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

/// Stopping the subsystem only requests the end of its background tasks, which release their
/// runtime handles when they are next scheduled. A leak never releases, so the wait is bounded.
#[cfg(all(unix, feature = "connected"))]
async fn assert_runtime_released<T>(runtime: &std::sync::Weak<T>, what: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while runtime.upgrade().is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} must be dropped (Arc cycle leak detected)"));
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    cfg.daemon_config.remote_sync =
        Some(bridge.with_rooms(Arc::new(fake_rooms::FakeRooms::default())));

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
    assert_runtime_released(&weak_rt1, "old DaemonRuntime after disable").await;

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
    assert_runtime_released(&weak_rt2, "second DaemonRuntime after shutdown").await;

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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
        let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
    let crate::cli::AppServerCommand::Serve {
        defer_agent_subsystem,
        ..
    } = standalone.command;
    assert!(!defer_agent_subsystem);
    let electron = crate::cli::AppServerCli::parse_from([
        "lody-app-server",
        "serve",
        "--host-secret-stdin",
        "--defer-agent-subsystem",
    ]);
    let crate::cli::AppServerCommand::Serve {
        host_secret_stdin,
        defer_agent_subsystem,
        ..
    } = electron.command;
    assert!(host_secret_stdin);
    assert!(defer_agent_subsystem);
}

#[tokio::test]
async fn agent_subsystem_status_reports_connected_workspaces_and_local_e2ee_control_tracks_lifecycle()
 {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "test-secret-0123456789abcdef0123456789abcdef".to_string(),
        None,
        clock,
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config.enable_local_ipc = false;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server state");

    let disabled = state
        .agent_subsystem
        .status(1)
        .await
        .expect("disabled status");
    assert!(!disabled.enabled);
    assert!(disabled.connected_workspaces.is_empty());

    let enabled = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("enable subsystem");
    assert!(enabled.enabled);
    assert!(enabled.machine_id.is_some());
    assert!(enabled.connected_workspaces.is_empty());

    let after_disable = state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 3)
        .await
        .expect("disable subsystem");
    assert!(!after_disable.enabled);
    assert!(after_disable.connected_workspaces.is_empty());

    let stub = AgentSubsystemController::stub(false);
    assert!(
        stub.status(0)
            .await
            .expect("stub status")
            .connected_workspaces
            .is_empty()
    );

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[tokio::test]
async fn failed_initial_agent_subsystem_enable_closes_storage_handles_and_releases_locks() {
    use lody_agent::{
        SorbetControlCommand, SorbetControlResult, SorbetStoreMirror, StoreMirrorSink,
        StoreMirrorSubscription,
    };

    struct FailingSorbetControl;

    #[async_trait]
    impl SorbetControlPort for FailingSorbetControl {
        async fn execute(&self, _command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            Err(PortError::new(
                PortErrorKind::Internal,
                "simulated sorbet failure",
            ))
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(None)
        }

        async fn subscribe_store_mirror(
            &self,
            _sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            Err(PortError::new(
                PortErrorKind::Internal,
                "simulated sorbet subscribe failure",
            ))
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let locks_dir = dir.path().join("locks");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&locks_dir).expect("mkdir locks");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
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
        "test-secret-0123456789abcdef0123456789abcdef".to_string(),
        None,
        Arc::clone(&clock),
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = true;
    cfg.daemon_config.storage_lease_mode = StorageLeaseMode::OnlineHost;
    cfg.daemon_config.enable_local_ipc = false;
    cfg.daemon_config.host_env = Some(host_env);
    cfg.daemon_config.sorbet_control = Some(Arc::new(FailingSorbetControl));

    let err = match build_assembled_server_state(cfg).await {
        Ok(_) => panic!("initial agent_subsystem.enable failure must fail assembly"),
        Err(err) => err,
    };
    assert_eq!(err.kind, PortErrorKind::Internal);

    let reacquired = lody_sqlite::FileStorageLease::acquire(
        &locks_dir,
        StorageLeaseMode::OnlineHost,
        Duration::ZERO,
        clock.as_ref(),
    )
    .expect("storage.lock must be released after failed assembly");
    let reopened =
        LoroEngineHub::open_dir(&data_dir, MachineId("m-after-failed-assembly".to_string()))
            .expect("LoroEngineHub must reopen cleanly after failed assembly");
    drop(reopened);
    drop(reacquired);
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn disable_honors_drain_timeout_ms_for_active_turns_and_starts_immediately_when_omitted() {
    // 1. Active turns with explicit drainTimeoutMs: waits in "draining" and unblocks when turns drop to 0.
    let controller = Arc::new(AgentSubsystemController::stub(false));
    let enabled = controller
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable stub");
    assert!(enabled.enabled);
    assert_eq!(enabled.state, "running");

    controller.set_test_active_agent_turns(2);
    let c_disable = Arc::clone(&controller);
    let disable_task = tokio::spawn(async move {
        c_disable
            .disable(
                AgentSubsystemDisableParams {
                    drain_timeout_ms: Some(400),
                },
                1,
            )
            .await
    });

    tokio::task::yield_now().await;
    let draining_status = controller.status(1).await.expect("draining status");
    assert!(!draining_status.enabled);
    assert_eq!(draining_status.state, "draining");

    tokio::time::advance(Duration::from_millis(100)).await;
    tokio::task::yield_now().await;
    assert!(
        !disable_task.is_finished(),
        "disable must still wait for active turns before drain_timeout_ms elapses"
    );

    controller.set_test_active_agent_turns(0);
    let disabled = tokio::time::timeout(Duration::from_millis(50), disable_task)
        .await
        .expect("disable must finish promptly once active turns drop to 0")
        .expect("disable join")
        .expect("disable result");
    assert!(!disabled.enabled);
    assert_eq!(disabled.state, "stopped");

    // 2. Active turns never finish with explicit drainTimeoutMs: wait expires at caller's budget.
    controller
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("re-enable");
    controller.set_test_active_agent_turns(1);
    let timed_out = tokio::time::timeout(
        Duration::from_millis(200),
        controller.disable(
            AgentSubsystemDisableParams {
                drain_timeout_ms: Some(120),
            },
            2,
        ),
    )
    .await
    .expect("disable must honor 120ms drainTimeoutMs instead of default 3000ms")
    .expect("disable ok");
    assert!(!timed_out.enabled);
    assert_eq!(timed_out.state, "stopped");
    controller.set_test_active_agent_turns(0);

    // 3. Omitted drainTimeoutMs (None): teardown starts immediately even while turns are active.
    controller
        .enable(AgentSubsystemEnableParams::default(), 3)
        .await
        .expect("re-enable");
    controller.set_test_active_agent_turns(2);
    let immediate = tokio::time::timeout(
        Duration::from_millis(50),
        controller.disable(AgentSubsystemDisableParams::default(), 3),
    )
    .await
    .expect("disable without drainTimeoutMs must start teardown immediately")
    .expect("disable ok");
    assert!(!immediate.enabled);
    assert_eq!(immediate.state, "stopped");
    controller.set_test_active_agent_turns(0);
}

#[cfg(unix)]
#[tokio::test]
async fn disable_with_active_turn_and_inflight_project_control_cleans_up_daemon_json_and_sockets() {
    use tokio::io::AsyncWriteExt;
    use tokio::net::UnixStream;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("d");
    let locks_dir = dir.path().join("locks");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&locks_dir).expect("mkdir locks");

    let data_dir_lock = lody_runtime::lock::DataDirLock::try_acquire_with_locks_dir(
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
        "host-disable-inflight-http".to_string(),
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
        .expect("assembled server state");

    let run_file = data_dir.join("run").join("daemon.json");

    async fn open_unfinished_project_control(run_file: &Path) -> (UnixStream, PathBuf) {
        let raw_meta = std::fs::read_to_string(run_file).expect("read daemon.json");
        let meta: serde_json::Value = serde_json::from_str(&raw_meta).expect("parse daemon.json");
        let token = meta["token"].as_str().expect("daemon.json token");
        let control_sock = PathBuf::from(
            meta["controlSocketPath"]
                .as_str()
                .expect("daemon.json controlSocketPath"),
        );
        let mut stream = UnixStream::connect(&control_sock)
            .await
            .expect("connect control socket");
        // Keep Content-Length larger than the sent prefix so the server holds an in-flight request.
        let req_head = format!(
            "POST /project-control HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1024\r\n{}: 1\r\n{}: {token}\r\n\r\n{{\"action\":\"list\"",
            lody_entry::ipc::LOCAL_CONTROL_HEADER,
            lody_entry::ipc::IPC_TOKEN_HEADER,
        );
        stream
            .write_all(req_head.as_bytes())
            .await
            .expect("write partial request");
        stream.flush().await.expect("flush partial request");
        (stream, control_sock)
    }

    // 1. Omitted drainTimeoutMs + active turn + unfinished /project-control:
    //    must not burn 3s waiting on turns, and must give IPC its full budget to clean up files.
    let (_inflight_default, control_sock_1) = open_unfinished_project_control(&run_file).await;
    state.agent_subsystem.set_test_active_agent_turns(1);
    let t0 = clock.now_epoch_ms().as_i64();
    let disabled_default = state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 1)
        .await
        .expect("disable default");
    let elapsed_default_ms = clock.now_epoch_ms().as_i64().saturating_sub(t0);
    assert!(!disabled_default.enabled);
    assert_eq!(disabled_default.state, "stopped");
    assert!(
        elapsed_default_ms < 2_500,
        "omitted drainTimeoutMs must not wait 3s on active turn before teardown (took {elapsed_default_ms}ms)"
    );
    assert!(
        !run_file.exists(),
        "run/daemon.json must be removed after disable with in-flight HTTP request"
    );
    assert!(
        !control_sock_1.exists(),
        "control socket must be removed after disable with in-flight HTTP request"
    );
    state.agent_subsystem.set_test_active_agent_turns(0);

    // 2. Explicit short drainTimeoutMs (80ms) that expires while turn is still active + unfinished
    //    /project-control: turn-drain expiry must not shrink IPC's cleanup budget below main's 3s.
    let reenabled = state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("re-enable");
    assert!(reenabled.enabled);
    let (_inflight_timed, control_sock_2) = open_unfinished_project_control(&run_file).await;
    state.agent_subsystem.set_test_active_agent_turns(1);
    let disabled_timed = state
        .agent_subsystem
        .disable(
            AgentSubsystemDisableParams {
                drain_timeout_ms: Some(80),
            },
            2,
        )
        .await
        .expect("disable with drainTimeoutMs=80");
    assert!(!disabled_timed.enabled);
    assert_eq!(disabled_timed.state, "stopped");
    assert!(
        !run_file.exists(),
        "run/daemon.json must still be removed after turn-drain timeout expires"
    );
    assert!(
        !control_sock_2.exists(),
        "control socket must still be removed after turn-drain timeout expires"
    );
    state.agent_subsystem.set_test_active_agent_turns(0);

    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
    drop(state);
    drop(data_dir_lock);
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn cancelled_enable_and_shutdown_interrupting_disable_never_leak_state_or_runtime() {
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

    // 1. Cancelling an in-flight enable() reverts Enabling -> Disabled without leaving stuck state.
    {
        let fut = controller.enable(AgentSubsystemEnableParams::default(), 1);
        tokio::pin!(fut);
        let cancel_res = tokio::select! {
            _ = &mut fut => panic!("barrier should block enable"),
            _ = entered_rx.wait_for(|v| *v) => {
                let starting = controller.status(1).await.expect("starting status");
                assert_eq!(starting.state, "starting");
                "cancelled"
            }
        };
        assert_eq!(cancel_res, "cancelled");
    }
    let after_cancel = controller.status(1).await.expect("status after cancel");
    assert!(!after_cancel.enabled);
    assert_eq!(after_cancel.state, "stopped");

    // 2. Subsequent enable() succeeds once barrier releases, then shutdown() preempts a long disable().
    release_tx.send_replace(true);
    let enabled = controller
        .enable(AgentSubsystemEnableParams::default(), 2)
        .await
        .expect("subsequent enable succeeds");
    assert!(enabled.enabled);
    let weak_rt = Arc::downgrade(&controller.active_runtime().expect("runtime"));

    controller.set_test_active_agent_turns(1);
    let c_disable = Arc::clone(&controller);
    let disable_task = tokio::spawn(async move {
        c_disable
            .disable(
                AgentSubsystemDisableParams {
                    drain_timeout_ms: Some(30_000),
                },
                2,
            )
            .await
    });
    tokio::task::yield_now().await;

    tokio::time::timeout(Duration::from_secs(6), controller.shutdown())
        .await
        .expect("shutdown must preempt 30s disable turn-drain wait and complete cleanup within 6s");
    let disable_res = disable_task
        .await
        .expect("disable join")
        .expect("disable result");
    assert!(!disable_res.enabled);
    assert!(controller.is_closed());
    assert_eq!(weak_rt.strong_count(), 0);
    controller.set_test_active_agent_turns(0);
}
