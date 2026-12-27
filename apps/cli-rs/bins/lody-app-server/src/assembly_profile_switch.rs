use super::*;
use lody_client::{ProfileBackendFactory, SwappedProfileBackends};

pub(super) type SharedRunnerControl = Arc<RwLock<(Option<Arc<dyn LodyControlBackend>>, bool)>>;

#[derive(Clone)]
pub(super) struct SwitchedDaemonProfile {
    pub(super) profile: ServerProfile,
    pub(super) has_isolated_backend_profile: bool,
    pub(super) backend: Option<Arc<dyn BackendPort>>,
    #[cfg(feature = "connected")]
    pub(super) convex_control: Option<Arc<lody_backend::ConvexControlBackend>>,
    pub(super) runner_control_backend: Arc<dyn LodyControlBackend>,
    pub(super) runner_has_backend_profile: bool,
}

pub(super) type SharedSwitchedDaemonProfile = Arc<RwLock<Option<SwitchedDaemonProfile>>>;

pub(super) fn network_policy_from_host_env(host_env: Option<&HostEnv>) -> BackendNetworkPolicy {
    let Some(env) = host_env else {
        return BackendNetworkPolicy::default();
    };
    BackendNetworkPolicy {
        custom_ca_bundle_path: env.custom_ca_bundle_path.clone(),
        https_proxy: env.https_proxy.clone(),
        no_proxy: env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    }
}

#[cfg(feature = "connected")]
pub(super) fn make_profile_lookup_config(
    base: &DaemonSubsystemConfig,
    server_profile: Option<ServerProfile>,
    has_isolated_backend_profile: bool,
    explicit_profile_override: bool,
) -> DaemonSubsystemConfig {
    DaemonSubsystemConfig {
        data_dir: base.data_dir.clone(),
        host_env: base.host_env.clone(),
        has_isolated_backend_profile,
        clock: Arc::clone(&base.clock),
        ids: Arc::clone(&base.ids),
        storage_lease_mode: base.storage_lease_mode,
        use_storage_lease: false,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: None,
        e2ee_remote_control_enabled: false,
        enable_local_ipc: false,
        remote_sync: None,
        server_profile,
        host_bridge: base.host_bridge.clone(),
        desktop_host_managed: base.desktop_host_managed,
        explicit_profile_override,
        mirror_workspaces: Vec::new(),
        backend: None,
        convex_control: None,
        engine_rooms: None,
        preacquired_storage_lease: None,
    }
}

/// Builds a [`ServerProfile`] strictly from Electron's trusted `HostEnv` overrides so
/// DesktopHost-managed mode never trusts endpoints from a persisted `server-profile.json`.
#[cfg(feature = "connected")]
pub(super) fn build_desktop_host_profile_from_env(host_env: &HostEnv) -> Option<ServerProfile> {
    if host_env.platform != lody_env::InstallationPlatform::Cloud {
        return None;
    }
    let trim_opt = |opt: &Option<String>| {
        opt.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string())
    };
    let auth_url = trim_opt(&host_env.auth_url);
    let auth_site_url = trim_opt(&host_env.auth_site_url);
    let server_url = trim_opt(&host_env.server_url);
    let streams_env_url = trim_opt(&host_env.loro_streams_base_url);
    let desktop_selfhost_origin = trim_opt(&host_env.desktop_selfhost_origin);

    let control_api_url = auth_url
        .clone()
        .or_else(|| server_url.clone())
        .or_else(|| auth_site_url.clone())?;
    let site_origin = auth_site_url
        .clone()
        .unwrap_or_else(|| control_api_url.clone());
    let auth_issuer_url = site_origin.clone();
    let streams_sync_url = streams_env_url
        .or_else(|| server_url.clone())
        .unwrap_or_else(|| control_api_url.clone());
    let blob_service_url = server_url
        .clone()
        .unwrap_or_else(|| streams_sync_url.clone());

    // Match Electron's `serverId(selfhostOrigin)` rule: explicit selfhost origin derives a
    // selfhost ServerId, while standard cloud builds (no selfhost override) use `lody-cloud`.
    let server_origin = desktop_selfhost_origin.unwrap_or_else(|| "https://lody.ai".to_string());

    let discovery_json = serde_json::json!({
        "schemaVersion": 1,
        "instanceId": "desktop-host-env",
        "controlApiUrl": control_api_url,
        "authIssuerUrl": auth_issuer_url,
        "siteOrigin": site_origin,
        "authMethods": [
            { "kind": "personal_access_token" },
            { "kind": "browser_token_exchange" }
        ],
        "streamsSyncUrl": streams_sync_url,
        "blobServiceUrl": blob_service_url,
        "capabilities": {
            "features": {
                "capabilities": [
                    "cloudSync",
                    "cloudAccount",
                    "multiWorkspace",
                    "teamSharing",
                    "scmIntegration",
                    "notifications",
                    "billing"
                ]
            },
            "rpcSecretV2": false
        }
    });
    let network = BackendNetworkPolicy {
        custom_ca_bundle_path: ca_bundle_from_host_env(host_env),
        https_proxy: host_env.https_proxy.clone(),
        no_proxy: host_env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    match ServerProfile::from_discovery_json(&server_origin, &discovery_json.to_string(), network) {
        Ok(profile) => Some(profile),
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err.message,
                "failed to synthesize DesktopHost ServerProfile from trusted env overrides"
            );
            None
        }
    }
}

pub(super) struct AppServerProfileBackendFactory {
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) data_dir: PathBuf,
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) desktop_host_managed: bool,
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) startup_bearer_token: Option<(ServerId, String)>,
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) has_fixed_blind_backend: bool,
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) clock: Arc<dyn ClockPort>,
    pub(super) desktop_host_bridge: Arc<RemoteDesktopHostBridge>,
    #[cfg_attr(not(feature = "connected"), allow(dead_code))]
    pub(super) e2ee_engine: std::sync::Weak<LoroE2eeRuntimeEngine>,
    pub(super) switched_daemon_profile: SharedSwitchedDaemonProfile,
}

impl ProfileBackendFactory for AppServerProfileBackendFactory {
    fn build_for_profile(&self, profile: &ServerProfile) -> PortResult<SwappedProfileBackends> {
        let target_origin = profile.auth_target_origin();
        let desktop_host_bridge = Arc::clone(&self.desktop_host_bridge);
        let switched_daemon_profile = Arc::clone(&self.switched_daemon_profile);

        #[cfg(feature = "connected")]
        {
            let has_cloud = profile.supports(lody_ports::PlatformCapability::CloudSync)
                || profile.supports(lody_ports::PlatformCapability::CloudAccount);
            if has_cloud {
                let startup_bearer_token = self
                    .startup_bearer_token
                    .as_ref()
                    .filter(|(server_id, _)| *server_id == profile.server_id)
                    .map(|(_, token)| token.clone());
                let resolved_bearer_token = startup_bearer_token.or_else(|| {
                    if self.desktop_host_managed {
                        return None;
                    }
                    lody_backend::load_server_bearer_token(&self.data_dir, profile)
                });
                let host_bridge: Arc<dyn ClientHostBridge> =
                    Arc::clone(&self.desktop_host_bridge) as Arc<dyn ClientHostBridge>;
                let host_rpc = if resolved_bearer_token.is_none()
                    && profile.supports(lody_ports::PlatformCapability::CloudSync)
                {
                    Some(Arc::new(ProfileE2eeCloudRpc::new(
                        profile,
                        None,
                        Arc::clone(&host_bridge),
                        Arc::clone(&self.clock),
                    )?))
                } else {
                    None
                };
                let backend = lody_backend::ConvexControlBackend::from_profile(
                    profile.clone(),
                    resolved_bearer_token.clone(),
                    Arc::clone(&self.clock),
                )?;
                let convex = Arc::new(match &host_rpc {
                    Some(auth) => backend.with_auth_provider(auth.clone()),
                    None => backend,
                });
                let control_backend: Arc<dyn LodyControlBackend> =
                    Arc::clone(&convex) as Arc<dyn LodyControlBackend>;

                let supports_cloud_sync =
                    profile.supports(lody_ports::PlatformCapability::CloudSync);
                let cloud_rpc = if !self.has_fixed_blind_backend && supports_cloud_sync {
                    match &host_rpc {
                        Some(rpc) => {
                            Some(Arc::clone(rpc) as Arc<dyn lody_client::E2eeCloudRpcPort>)
                        }
                        None => match ProfileE2eeCloudRpc::new(
                            profile,
                            resolved_bearer_token.clone(),
                            Arc::clone(&host_bridge),
                            Arc::clone(&self.clock),
                        ) {
                            Ok(rpc) => {
                                Some(Arc::new(rpc) as Arc<dyn lody_client::E2eeCloudRpcPort>)
                            }
                            Err(err) => {
                                lody_telemetry::tracing::warn!(
                                    error = %err,
                                    "E2EE cloud RPC unavailable for switched server profile"
                                );
                                None
                            }
                        },
                    }
                } else {
                    None
                };

                let blind_backend_factory = if !self.has_fixed_blind_backend && supports_cloud_sync
                {
                    let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
                        Arc::new(RuntimeDeviceCredentialResolver {
                            engine: std::sync::Weak::clone(&self.e2ee_engine),
                        });
                    let factory_profile = profile.clone();
                    let factory_bearer = resolved_bearer_token.clone();
                    let factory_clock = Arc::clone(&self.clock);
                    let factory_host_rpc = host_rpc.clone();
                    let factory: BlindE2eeBackendFactory = Arc::new(move |ws_id: &WorkspaceId| {
                        match lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
                            factory_profile.clone(),
                            ws_id.0.clone(),
                            factory_bearer.clone(),
                            Arc::clone(&resolver),
                            Arc::clone(&factory_clock),
                        ) {
                            Ok(backend) => {
                                let backend = match &factory_host_rpc {
                                    Some(auth) => backend.with_auth_provider(auth.clone()),
                                    None => backend,
                                };
                                Some(Arc::new(backend) as Arc<dyn E2eeBackend>)
                            }
                            Err(err) => {
                                lody_telemetry::tracing::warn!(
                                    workspace_id = %ws_id.0,
                                    error = %err,
                                    "failed to construct ConvexE2eeBackend for switched profile workspace"
                                );
                                None
                            }
                        }
                    });
                    Some(factory)
                } else {
                    None
                };

                let (rpc_http, remote_rpc) = if !self.has_fixed_blind_backend && supports_cloud_sync
                {
                    match crate::desktop_rpc_http::DesktopRpcStreamsHttp::new(profile) {
                        Ok(http) => {
                            let http = Arc::new(http)
                                as Arc<dyn lody_client::streams_remote_rpc::RpcStreamsHttp>;
                            let rpc = self.e2ee_engine.upgrade().map(|engine| {
                                Arc::new(lody_client::StreamsRemoteMachineRpc::new(
                                    &engine,
                                    Arc::clone(&http),
                                ))
                                    as Arc<dyn lody_client::RemoteMachineRpcPort>
                            });
                            (Some(http), rpc)
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                error = %err,
                                "desktop RPC Streams HTTP client unavailable for switched server profile"
                            );
                            (None, None)
                        }
                    }
                } else {
                    (None, None)
                };

                let mut adapter = lody_backend::ControlBackendPortAdapter::new(Arc::clone(&convex));
                match lody_backend::CloudAttachmentClient::from_profile(
                    profile,
                    resolved_bearer_token,
                ) {
                    Ok(uploader) => {
                        adapter = adapter.with_cloud_attachments(Arc::new(
                            uploader.with_shared_convex(convex.shared_convex()),
                        ));
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            error = %err,
                            "cloud attachment client unavailable for switched server profile"
                        );
                    }
                }
                let daemon_backend: Arc<dyn BackendPort> = Arc::new(adapter);
                let runner_control_backend = Arc::clone(&control_backend);
                let next_daemon = SwitchedDaemonProfile {
                    profile: profile.clone(),
                    has_isolated_backend_profile: !profile.server_id.is_official_cloud(),
                    backend: Some(daemon_backend),
                    convex_control: Some(convex),
                    runner_control_backend,
                    runner_has_backend_profile: true,
                };

                return Ok(SwappedProfileBackends {
                    control_backend,
                    cloud_rpc,
                    blind_backend_factory,
                    on_applied: Some(Box::new(move || {
                        desktop_host_bridge.set_default_target_origin(target_origin);
                        desktop_host_bridge.set_rpc_streams_http(rpc_http);
                        desktop_host_bridge.set_remote_machine_rpc(remote_rpc);
                        *switched_daemon_profile.write() = Some(next_daemon);
                    })),
                });
            }
        }

        let control_backend: Arc<dyn LodyControlBackend> =
            Arc::new(LocalAppServerControlBackend::new(profile.clone()));
        let runner_control_backend = Arc::clone(&control_backend);
        let next_daemon = SwitchedDaemonProfile {
            profile: profile.clone(),
            has_isolated_backend_profile: !profile.server_id.is_official_cloud(),
            backend: None,
            #[cfg(feature = "connected")]
            convex_control: None,
            runner_control_backend,
            runner_has_backend_profile: false,
        };
        Ok(SwappedProfileBackends {
            control_backend,
            cloud_rpc: None,
            blind_backend_factory: None,
            on_applied: Some(Box::new(move || {
                desktop_host_bridge.set_default_target_origin(target_origin);
                #[cfg(feature = "connected")]
                {
                    desktop_host_bridge.set_rpc_streams_http(None);
                    desktop_host_bridge.set_remote_machine_rpc(None);
                }
                *switched_daemon_profile.write() = Some(next_daemon);
            })),
        })
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use lody_app_protocol::{
        APP_PROTOCOL_VERSION, ClientRole, HostAuthTokenParams, InitializeParams,
        InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
        METHOD_HOST_AUTH_TOKEN, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_PROFILE_SWITCH,
        METHOD_UI_MINT_TOKEN, ProfileSwitchParams, ProfileSwitchResult, RequestId,
        UiMintTokenParams, UiMintTokenResult, WireFrame, WireFrameKind, WireFrameReassembler,
        split_into_wire_chunks,
    };
    use lody_ports::SequentialIdGenerator;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct TestPipe {
        reader: tokio::net::unix::OwnedReadHalf,
        writer: Arc<AsyncMutex<tokio::net::unix::OwnedWriteHalf>>,
        seq: std::sync::atomic::AtomicU32,
        last_ack: u32,
        reassembler: WireFrameReassembler,
        buf: Vec<u8>,
    }

    impl TestPipe {
        async fn connect(sock_path: &Path) -> Self {
            let stream = tokio::net::UnixStream::connect(sock_path)
                .await
                .expect("connect uds");
            let (reader, writer) = stream.into_split();
            Self {
                reader,
                writer: Arc::new(AsyncMutex::new(writer)),
                seq: std::sync::atomic::AtomicU32::new(1),
                last_ack: 0,
                reassembler: WireFrameReassembler::new(),
                buf: Vec::new(),
            }
        }

        async fn send(&self, val: &Value) {
            let payload = serde_json::to_vec(val).expect("ser frame");
            let seq = self.seq.fetch_add(1, Ordering::SeqCst);
            let chunks = split_into_wire_chunks(
                WireFrameKind::RpcJson,
                0,
                1,
                self.last_ack,
                None,
                &payload,
                || seq,
            )
            .expect("chunk json");
            let mut writer = self.writer.lock().await;
            for chunk in chunks {
                let bytes = chunk.encode().expect("encode frame");
                writer.write_all(&bytes).await.expect("write");
            }
            writer.flush().await.expect("flush");
        }

        async fn recv(&mut self) -> Value {
            let mut chunk = [0u8; 4096];
            loop {
                if let Some((frame, used)) =
                    WireFrame::try_decode_prefix(&self.buf).expect("decode")
                {
                    drop(self.buf.drain(..used));
                    if frame.seq_id > self.last_ack {
                        self.last_ack = frame.seq_id;
                    }
                    if let Some(msg) = self.reassembler.push(frame).expect("reassemble")
                        && msg.kind == WireFrameKind::RpcJson
                    {
                        return serde_json::from_slice::<Value>(&msg.payload).expect("json");
                    }
                    continue;
                }
                let n = self.reader.read(&mut chunk).await.expect("read");
                assert!(n > 0, "unexpected EOF");
                self.buf.extend_from_slice(&chunk[..n]);
            }
        }

        async fn handshake(&mut self, role: ClientRole, token: String, instance: &str) {
            let caps = if role == ClientRole::DesktopHost {
                vec!["wire_v1".to_string(), "host_control".to_string()]
            } else {
                vec!["wire_v1".to_string()]
            };
            self.send(
                &serde_json::to_value(JsonRpcRequest::new(
                    RequestId::Number(1),
                    METHOD_INITIALIZE,
                    Some(
                        serde_json::to_value(InitializeParams {
                            protocol_version: APP_PROTOCOL_VERSION,
                            role,
                            token,
                            client_instance_id: instance.to_string(),
                            invocation_token: None,
                            client_name: Some(instance.to_string()),
                            client_version: Some("0.1.0".to_string()),
                            capabilities: caps,
                            resume_connection_id: None,
                            last_ack_id: None,
                        })
                        .expect("ser init"),
                    ),
                ))
                .expect("ser req"),
            )
            .await;
            let resp = self.recv().await;
            assert!(resp.get("error").is_none(), "init failed: {resp}");
            self.send(
                &serde_json::to_value(JsonRpcNotification::new(
                    METHOD_INITIALIZED,
                    Some(
                        serde_json::to_value(InitializedNotification::new(
                            APP_PROTOCOL_VERSION,
                            role,
                        ))
                        .expect("ser initialized"),
                    ),
                ))
                .expect("ser note"),
            )
            .await;
        }
    }

    async fn setup_server_and_switch(
        control_origin: &str,
        auth_origin: &str,
        site_origin: &str,
        discovery_json: String,
        session_token: &str,
    ) -> (
        tempfile::TempDir,
        Arc<AppServerState>,
        crate::transport::RunningAppServer,
        TestPipe,
        Arc<Mutex<Vec<(String, Option<String>)>>>,
        tokio::sync::oneshot::Sender<()>,
        tokio::task::JoinHandle<()>,
        ServerId,
    ) {
        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("app-server.sock");
        let host_secret = "host-secret-profile-switch-0123456789abcdef".to_string();
        let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            host_secret.clone(),
            None,
            clock,
            ids,
        );
        // No server_profile, no LODY_AUTH_* env overrides, no server-profile.json on disk.
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.use_storage_lease = false;
        cfg.daemon_config.enable_local_ipc = false;
        let state = build_assembled_server_state(cfg)
            .await
            .expect("build default app-server state");
        let server = crate::transport::start_uds_server(&sock_path, Arc::clone(&state))
            .expect("start uds server");

        let mut host = TestPipe::connect(&sock_path).await;
        host.handshake(ClientRole::DesktopHost, host_secret, "host-switch")
            .await;
        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(2),
                METHOD_UI_MINT_TOKEN,
                Some(
                    serde_json::to_value(UiMintTokenParams {
                        window_label: Some("w1".to_string()),
                        ttl_ms: Some(60_000),
                    })
                    .expect("ser mint"),
                ),
            ))
            .expect("ser req"),
        )
        .await;
        let mint_resp: JsonRpcResponse = serde_json::from_value(host.recv().await).expect("mint");
        let ui_token = serde_json::from_value::<UiMintTokenResult>(mint_resp.result.expect("res"))
            .expect("dto")
            .ui_token;

        let selfhost_server_id = ServerId::from_origin(control_origin).expect("server id");
        let observed = Arc::new(Mutex::new(Vec::<(String, Option<String>)>::new()));
        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(3),
                METHOD_PROFILE_SWITCH,
                Some(
                    serde_json::to_value(ProfileSwitchParams {
                        server_id: selfhost_server_id.as_str().to_string(),
                        server_origin: Some(control_origin.to_string()),
                        discovery_json: Some(discovery_json),
                        initial_workspace_id: None,
                        read_only_offline: false,
                    })
                    .expect("ser switch"),
                ),
            ))
            .expect("ser req"),
        )
        .await;

        let expected_sid = selfhost_server_id.as_str().to_string();
        let expected_auth = auth_origin.to_string();
        let expected_ctrl = control_origin.to_string();
        let rejected_site = site_origin.to_string();
        let session_token = session_token.to_string();
        let observed_task = Arc::clone(&observed);
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let (switch_done_tx, switch_done_rx) =
            tokio::sync::oneshot::channel::<ProfileSwitchResult>();
        let mut switch_done_tx = Some(switch_done_tx);

        let host_loop = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = host.recv() => {
                        if msg.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                            let id: RequestId = serde_json::from_value(msg["id"].clone()).expect("id");
                            let p: HostAuthTokenParams = serde_json::from_value(msg["params"].clone()).expect("params");
                            observed_task.lock().push((p.server_id.clone(), p.target_origin.clone()));
                            let norm = p.target_origin.as_deref().and_then(lody_core::canonical_http_origin);
                            let ok_origin = norm.as_deref() == Some(expected_auth.as_str())
                                || norm.as_deref() == Some(expected_ctrl.as_str());
                            assert_ne!(norm.as_deref(), Some(rejected_site.as_str()));
                            let reply = if p.server_id == expected_sid && ok_origin {
                                json!({ "token": session_token })
                            } else {
                                json!({})
                            };
                            host.send(&serde_json::to_value(JsonRpcResponse::ok(id, reply)).expect("ser resp")).await;
                        } else if msg.get("id") == Some(&json!(3))
                            && let Some(tx) = switch_done_tx.take()
                        {
                            let resp: JsonRpcResponse = serde_json::from_value(msg).expect("switch resp");
                            assert!(resp.error.is_none(), "profile/switch error: {:?}", resp.error);
                            drop(tx.send(serde_json::from_value(resp.result.expect("res")).expect("dto")));
                        }
                    }
                }
            }
        });

        let switched = switch_done_rx.await.expect("switch done");
        assert_eq!(switched.server_id, selfhost_server_id.as_str());

        let mut ui = TestPipe::connect(&sock_path).await;
        ui.handshake(ClientRole::UiClient, ui_token, "ui-switch")
            .await;

        (
            dir,
            state,
            server,
            ui,
            observed,
            stop_tx,
            host_loop,
            selfhost_server_id,
        )
    }

    #[cfg(feature = "connected")]
    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0usize;
        while let Ok(n) = stream.read(&mut buf).await {
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
            if header_end.is_none()
                && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
            {
                header_end = Some(pos + 4);
                for line in String::from_utf8_lossy(&raw[..pos]).lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && raw.len() >= end + content_len
            {
                break;
            }
        }
        String::from_utf8_lossy(&raw[..header_end.unwrap_or(raw.len())]).into_owned()
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn profile_switch_rebuilds_control_backend_and_uses_split_auth_origin() {
        use base64::Engine as _;
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use tokio::net::TcpListener;

        let control_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind control");
        let control_origin = format!("http://{}", control_listener.local_addr().expect("addr"));
        let auth_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind auth");
        let auth_origin = format!("http://{}", auth_listener.local_addr().expect("addr"));
        let web_site_origin = "http://127.0.0.1:1".to_string();

        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD
            .encode(json!({ "sub": "user-selfhost-42", "exp": 4_102_444_800u64 }).to_string());
        let jwt = format!("{header}.{payload}.sig");

        let control_hits = Arc::new(AtomicU32::new(0));
        let control_hits_srv = Arc::clone(&control_hits);
        let expected_jwt = jwt.clone();
        let control_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = control_listener.accept().await {
                let expected_jwt = expected_jwt.clone();
                let hits = Arc::clone(&control_hits_srv);
                tokio::spawn(async move {
                    let headers = read_http_request(&mut stream).await;
                    let expected_auth = format!("Bearer {expected_jwt}");
                    assert!(
                        headers.lines().any(|line| {
                            line.split_once(':').is_some_and(|(k, v)| {
                                k.eq_ignore_ascii_case("authorization") && v.trim() == expected_auth
                            })
                        }),
                        "unexpected authorization header in {headers}"
                    );
                    hits.fetch_add(1, Ordering::SeqCst);
                    let body = r#"{"status":"success","value":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let auth_hits = Arc::new(AtomicU32::new(0));
        let auth_hits_srv = Arc::clone(&auth_hits);
        let auth_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = auth_listener.accept().await {
                let jwt = jwt.clone();
                let hits = Arc::clone(&auth_hits_srv);
                tokio::spawn(async move {
                    let headers = read_http_request(&mut stream).await;
                    let lower = headers.to_ascii_lowercase();
                    assert!(lower.starts_with("get /api/auth/convex/token "));
                    assert!(lower.contains("authorization: bearer selfhost-session-tok"));
                    hits.fetch_add(1, Ordering::SeqCst);
                    let body = json!({ "token": jwt }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let discovery_json = json!({
            "schemaVersion": 1,
            "instanceId": "split-selfhost-test",
            "controlApiUrl": control_origin,
            "authIssuerUrl": auth_origin,
            "siteOrigin": web_site_origin,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                "rpcSecretV2": false
            }
        })
        .to_string();

        let (_dir, state, server, mut ui, observed, stop_tx, host_loop, selfhost_server_id) =
            setup_server_and_switch(
                &control_origin,
                &auth_origin,
                &web_site_origin,
                discovery_json,
                "selfhost-session-tok",
            )
            .await;

        ui.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(9),
                lody_app_protocol::METHOD_CLIENT_EXECUTE,
                Some(
                    serde_json::to_value(lody_app_protocol::ClientExecuteParams {
                        command: lody_app_protocol::ClientCommandDto::Auth {
                            action: "current_token_status".to_string(),
                            payload: json!({}),
                        },
                    })
                    .expect("ser exec"),
                ),
            ))
            .expect("ser req"),
        )
        .await;
        let forbidden: JsonRpcResponse =
            serde_json::from_value(ui.recv().await).expect("exec resp");
        assert_eq!(
            forbidden.error.as_ref().map(|e| e.code),
            Some(lody_app_protocol::error_codes::FORBIDDEN),
            "narrowed UiClient must reject auth domain commands"
        );

        let exec_port = |command: lody_client::ClientCommand| {
            let port = Arc::clone(&state.ports.client_port);
            async move { port.execute(command).await }
        };

        let status = match exec_port(lody_client::ClientCommand::Auth {
            action: "current_token_status".to_string(),
            payload: json!({}),
        })
        .await
        .expect("current_token_status")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(status["serverId"], selfhost_server_id.as_str());
        assert_eq!(status["authenticated"], true);
        assert_eq!(status["userId"], "user-selfhost-42");

        let prof = match exec_port(lody_client::ClientCommand::Auth {
            action: "profile".to_string(),
            payload: json!({}),
        })
        .await
        .expect("profile")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(prof["serverId"], selfhost_server_id.as_str());
        assert_eq!(prof["serverOrigin"], control_origin);

        let pending = match exec_port(lody_client::ClientCommand::E2ee {
            action: "pair_list_pending".to_string(),
            workspace_id: WorkspaceId("ws-switched-1".to_string()),
            payload: json!({}),
        })
        .await
        .expect("pair_list_pending")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(pending["pending"], json!([]));
        assert!(auth_hits.load(Ordering::SeqCst) >= 1);
        assert!(control_hits.load(Ordering::SeqCst) >= 1);

        let recorded = observed.lock().clone();
        assert!(!recorded.is_empty());
        for (sid, origin) in &recorded {
            assert_eq!(sid, selfhost_server_id.as_str());
            assert_eq!(origin.as_deref(), Some(auth_origin.as_str()));
        }

        // Switch back to a local-only profile and verify cloud E2EE transport is cleared.
        drop(
            state
                .ports
                .host_control
                .switch_profile(lody_app_protocol::ProfileSwitchParams {
                    server_id: "local-only".to_string(),
                    server_origin: Some("https://local-only.example".to_string()),
                    discovery_json: None,
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("switch to local-only"),
        );
        let local_prof = match exec_port(lody_client::ClientCommand::Auth {
            action: "profile".to_string(),
            payload: json!({}),
        })
        .await
        .expect("local profile")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(local_prof["serverId"], "local-only");
        let cleared_resp = exec_port(lody_client::ClientCommand::E2ee {
            action: "pair_list_pending".to_string(),
            workspace_id: WorkspaceId("ws-switched-1".to_string()),
            payload: json!({}),
        })
        .await;
        assert!(
            cleared_resp.is_err(),
            "cloud E2EE transport must be cleared after switching to local-only profile"
        );

        assert!(stop_tx.send(()).is_ok());
        host_loop.abort();
        server.shutdown().await;
        state.shutdown_storage().await;
        control_srv.abort();
        auth_srv.abort();
    }

    #[cfg(feature = "connected")]
    async fn run_startup_bearer_switch_case(
        startup_profile: Option<ServerProfile>,
        startup_token: &str,
    ) {
        use base64::Engine as _;
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use tokio::net::TcpListener;

        let control_b = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind control B");
        let control_origin_b = format!("http://{}", control_b.local_addr().expect("addr B"));
        let auth_b = TcpListener::bind("127.0.0.1:0").await.expect("bind auth B");
        let auth_origin_b = format!("http://{}", auth_b.local_addr().expect("auth addr B"));
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD
            .encode(json!({ "sub": "user-server-b", "exp": 4_102_444_800u64 }).to_string());
        let jwt_b = format!("{header}.{payload}.sig");

        let control_auth_headers = Arc::new(Mutex::new(Vec::<String>::new()));
        let control_headers_srv = Arc::clone(&control_auth_headers);
        let control_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = control_b.accept().await {
                let hdrs = Arc::clone(&control_headers_srv);
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    if let Some((_, val)) = req
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                    {
                        hdrs.lock().push(val.trim().to_string());
                    }
                    let body = r#"{"status":"success","value":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let auth_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = auth_b.accept().await {
                let jwt_b = jwt_b.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut stream).await;
                    assert!(
                        req.to_ascii_lowercase()
                            .contains("authorization: bearer session-tok-b"),
                        "unexpected auth exchange request: {req}"
                    );
                    let body = json!({ "token": jwt_b }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("app-server.sock");
        let host_secret = "host-secret-bearer-scope-0123456789abcdef".to_string();
        let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            host_secret.clone(),
            None,
            clock,
            ids,
        );
        cfg.desktop_host_managed = true;
        cfg.server_profile = startup_profile;
        cfg.bearer_token = Some(startup_token.to_string());
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.desktop_host_managed = true;
        cfg.daemon_config.use_storage_lease = false;
        cfg.daemon_config.enable_local_ipc = false;
        let state = build_assembled_server_state(cfg)
            .await
            .expect("build server state");
        let server = crate::transport::start_uds_server(&sock_path, Arc::clone(&state))
            .expect("start uds server");

        let mut host = TestPipe::connect(&sock_path).await;
        host.handshake(ClientRole::DesktopHost, host_secret, "host-bearer")
            .await;
        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(2),
                METHOD_UI_MINT_TOKEN,
                Some(
                    serde_json::to_value(UiMintTokenParams {
                        window_label: Some("w-bearer".to_string()),
                        ttl_ms: Some(60_000),
                    })
                    .expect("ser mint"),
                ),
            ))
            .expect("ser req"),
        )
        .await;
        let mint_resp: JsonRpcResponse = serde_json::from_value(host.recv().await).expect("mint");
        let ui_token = serde_json::from_value::<UiMintTokenResult>(mint_resp.result.expect("res"))
            .expect("dto")
            .ui_token;

        let server_b_id = ServerId::from_origin(&control_origin_b).expect("server B id");
        let discovery_b = json!({
            "schemaVersion": 1,
            "instanceId": "selfhost-b",
            "controlApiUrl": control_origin_b,
            "authIssuerUrl": auth_origin_b,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                "rpcSecretV2": false
            }
        })
        .to_string();

        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(3),
                METHOD_PROFILE_SWITCH,
                Some(
                    serde_json::to_value(ProfileSwitchParams {
                        server_id: server_b_id.as_str().to_string(),
                        server_origin: Some(control_origin_b.clone()),
                        discovery_json: Some(discovery_b),
                        initial_workspace_id: None,
                        read_only_offline: false,
                    })
                    .expect("ser switch"),
                ),
            ))
            .expect("ser req"),
        )
        .await;

        let host_auth_calls = Arc::new(AtomicU32::new(0));
        let host_auth_calls_task = Arc::clone(&host_auth_calls);
        let expected_sid = server_b_id.as_str().to_string();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let mut done_tx = Some(done_tx);
        let host_loop = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = host.recv() => {
                        if msg.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                            let id: RequestId = serde_json::from_value(msg["id"].clone()).expect("id");
                            let p: HostAuthTokenParams = serde_json::from_value(msg["params"].clone()).expect("params");
                            host_auth_calls_task.fetch_add(1, Ordering::SeqCst);
                            let reply = if p.server_id == expected_sid {
                                json!({ "token": "session-tok-b" })
                            } else {
                                json!({})
                            };
                            host.send(&serde_json::to_value(JsonRpcResponse::ok(id, reply)).expect("ser resp")).await;
                        } else if msg.get("id") == Some(&json!(3))
                            && let Some(tx) = done_tx.take()
                        {
                            let resp: JsonRpcResponse = serde_json::from_value(msg).expect("switch resp");
                            assert!(resp.error.is_none(), "switch error: {:?}", resp.error);
                            assert!(tx.send(()).is_ok());
                        }
                    }
                }
            }
        });
        done_rx.await.expect("switch done");

        let mut ui = TestPipe::connect(&sock_path).await;
        ui.handshake(ClientRole::UiClient, ui_token, "ui-bearer")
            .await;

        let status = match state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Auth {
                action: "current_token_status".to_string(),
                payload: json!({}),
            })
            .await
            .expect("current_token_status")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(status["userId"], "user-server-b");

        let _ = state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::E2ee {
                action: "pair_list_pending".to_string(),
                workspace_id: WorkspaceId("ws-bearer-b".to_string()),
                payload: json!({}),
            })
            .await
            .expect("pair_list_pending");

        let seen = control_auth_headers.lock().clone();
        assert!(!seen.is_empty(), "expected control listener B to be hit");
        for hdr in &seen {
            assert!(
                !hdr.contains(startup_token),
                "server B received startup bearer token: {hdr}"
            );
            assert!(hdr.starts_with("Bearer "));
        }
        assert!(
            host_auth_calls.load(Ordering::SeqCst) >= 1,
            "host_rpc must not be suppressed by startup bearer token"
        );

        assert!(stop_tx.send(()).is_ok());
        host_loop.abort();
        server.shutdown().await;
        state.shutdown_storage().await;
        control_srv.abort();
        auth_srv.abort();
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn startup_bearer_token_is_not_sent_to_switched_server() {
        let profile_a = ServerProfile::from_discovery_json(
            "https://127.0.0.1:9811",
            r#"{
                "schemaVersion": 1,
                "instanceId": "selfhost-a",
                "controlApiUrl": "https://127.0.0.1:9811",
                "authIssuerUrl": "https://127.0.0.1:9810",
                "authMethods": [{ "kind": "personal_access_token" }],
                "capabilities": {
                    "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                    "rpcSecretV2": false
                }
            }"#,
            BackendNetworkPolicy::default(),
        )
        .expect("profile A");
        Box::pin(run_startup_bearer_switch_case(
            Some(profile_a),
            "secret-startup-token-a",
        ))
        .await;
        Box::pin(run_startup_bearer_switch_case(None, "orphan-startup-token")).await;
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn running_agent_subsystem_keeps_old_runner_user_until_restart() {
        use base64::Engine as _;
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use tokio::net::TcpListener;

        let control_a = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind control A");
        let control_origin_a = format!("http://{}", control_a.local_addr().expect("addr A"));
        let auth_b = TcpListener::bind("127.0.0.1:0").await.expect("bind auth B");
        let auth_origin_b = format!("http://{}", auth_b.local_addr().expect("auth addr B"));
        let control_b = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind control B");
        let control_origin_b = format!("http://{}", control_b.local_addr().expect("addr B"));

        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
        let payload_b = URL_SAFE_NO_PAD
            .encode(json!({ "sub": "user-server-b", "exp": 4_102_444_800u64 }).to_string());
        let jwt_b = format!("{header}.{payload_b}.sig");

        let control_a_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = control_a.accept().await {
                tokio::spawn(async move {
                    let _req = read_http_request(&mut stream).await;
                    let body = json!({
                        "status": "success",
                        "value": { "valid": true, "userId": "user-server-a", "workspaces": [] }
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });
        let control_b_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = control_b.accept().await {
                tokio::spawn(async move {
                    let _req = read_http_request(&mut stream).await;
                    let body = r#"{"status":"success","value":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });
        let auth_b_srv = tokio::spawn(async move {
            while let Ok((mut stream, _)) = auth_b.accept().await {
                let jwt_b = jwt_b.clone();
                tokio::spawn(async move {
                    let _req = read_http_request(&mut stream).await;
                    let body = json!({ "token": jwt_b }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let profile_a = ServerProfile::from_discovery_json(
            &control_origin_a,
            &json!({
                "schemaVersion": 1,
                "instanceId": "runner-a",
                "controlApiUrl": control_origin_a,
                "authIssuerUrl": control_origin_a,
                "authMethods": [{ "kind": "personal_access_token" }],
                "capabilities": {
                    "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                    "rpcSecretV2": false
                }
            })
            .to_string(),
            BackendNetworkPolicy::default(),
        )
        .expect("profile A");

        let dir = tempfile::tempdir().expect("tempdir");
        let sock_path = dir.path().join("run").join("app-server.sock");
        let host_secret = "host-secret-runner-switch-0123456789abcdef".to_string();
        let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            host_secret.clone(),
            None,
            clock,
            ids,
        );
        cfg.desktop_host_managed = true;
        cfg.server_profile = Some(profile_a);
        cfg.bearer_token = Some("pat-server-a".to_string());
        cfg.initial_agent_subsystem_enabled = true;
        cfg.daemon_config.desktop_host_managed = true;
        cfg.daemon_config.use_storage_lease = false;
        cfg.daemon_config.enable_local_ipc = false;
        let state = build_assembled_server_state(cfg)
            .await
            .expect("build server state");
        let server = crate::transport::start_uds_server(&sock_path, Arc::clone(&state))
            .expect("start uds server");

        assert_eq!(
            state
                .ports
                .agent_port
                .resolve_active_runner_user_id_for_test()
                .await
                .expect("runner user A"),
            lody_ports::UserId("user-server-a".to_string())
        );

        let mut host = TestPipe::connect(&sock_path).await;
        host.handshake(ClientRole::DesktopHost, host_secret, "host-runner")
            .await;
        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(2),
                METHOD_UI_MINT_TOKEN,
                Some(
                    serde_json::to_value(UiMintTokenParams {
                        window_label: Some("w-runner".to_string()),
                        ttl_ms: Some(60_000),
                    })
                    .expect("ser mint"),
                ),
            ))
            .expect("ser req"),
        )
        .await;
        let mint_resp: JsonRpcResponse = serde_json::from_value(host.recv().await).expect("mint");
        let ui_token = serde_json::from_value::<UiMintTokenResult>(mint_resp.result.expect("res"))
            .expect("dto")
            .ui_token;

        let server_b_id = ServerId::from_origin(&control_origin_b).expect("server B id");
        let discovery_b = json!({
            "schemaVersion": 1,
            "instanceId": "runner-b",
            "controlApiUrl": control_origin_b,
            "authIssuerUrl": auth_origin_b,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync", "cloudAccount"] },
                "rpcSecretV2": false
            }
        })
        .to_string();
        host.send(
            &serde_json::to_value(JsonRpcRequest::new(
                RequestId::Number(3),
                METHOD_PROFILE_SWITCH,
                Some(
                    serde_json::to_value(ProfileSwitchParams {
                        server_id: server_b_id.as_str().to_string(),
                        server_origin: Some(control_origin_b.clone()),
                        discovery_json: Some(discovery_b),
                        initial_workspace_id: None,
                        read_only_offline: false,
                    })
                    .expect("ser switch"),
                ),
            ))
            .expect("ser req"),
        )
        .await;

        let expected_sid = server_b_id.as_str().to_string();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let mut done_tx = Some(done_tx);
        let host_loop = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    msg = host.recv() => {
                        if msg.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                            let id: RequestId = serde_json::from_value(msg["id"].clone()).expect("id");
                            let p: HostAuthTokenParams = serde_json::from_value(msg["params"].clone()).expect("params");
                            let reply = if p.server_id == expected_sid {
                                json!({ "token": "session-tok-b" })
                            } else {
                                json!({})
                            };
                            host.send(&serde_json::to_value(JsonRpcResponse::ok(id, reply)).expect("ser resp")).await;
                        } else if msg.get("id") == Some(&json!(3))
                            && let Some(tx) = done_tx.take()
                        {
                            let resp: JsonRpcResponse = serde_json::from_value(msg).expect("switch resp");
                            assert!(resp.error.is_none(), "switch error: {:?}", resp.error);
                            assert!(tx.send(()).is_ok());
                        }
                    }
                }
            }
        });
        done_rx.await.expect("switch done");

        let mut ui = TestPipe::connect(&sock_path).await;
        ui.handshake(ClientRole::UiClient, ui_token, "ui-runner")
            .await;
        let status = match state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Auth {
                action: "current_token_status".to_string(),
                payload: json!({}),
            })
            .await
            .expect("current_token_status")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(status["userId"], "user-server-b");

        // Running daemon is still on A, so runner must still resolve A's user.
        assert_eq!(
            state
                .ports
                .agent_port
                .resolve_active_runner_user_id_for_test()
                .await
                .expect("runner still on A"),
            lody_ports::UserId("user-server-a".to_string())
        );

        // Restarting the daemon subsystem publishes B's runner control.
        drop(
            state
                .agent_subsystem
                .disable(AgentSubsystemDisableParams::default(), 1)
                .await
                .expect("disable daemon"),
        );
        let disabled_err = state
            .ports
            .agent_port
            .resolve_active_runner_user_id_for_test()
            .await
            .expect_err("disabled subsystem fails closed");
        assert_eq!(disabled_err.kind, PortErrorKind::Unavailable);

        drop(
            state
                .agent_subsystem
                .enable(AgentSubsystemEnableParams::default(), 2)
                .await
                .expect("re-enable daemon on B"),
        );
        assert_eq!(
            state
                .ports
                .agent_port
                .resolve_active_runner_user_id_for_test()
                .await
                .expect("runner now on B"),
            lody_ports::UserId("user-server-b".to_string())
        );

        assert!(stop_tx.send(()).is_ok());
        host_loop.abort();
        server.shutdown().await;
        state.shutdown_storage().await;
        control_a_srv.abort();
        control_b_srv.abort();
        auth_b_srv.abort();
    }

    #[cfg(not(feature = "connected"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_only_profile_switch_updates_profile_and_uses_split_auth_origin() {
        let control_origin = "https://127.0.0.1:9831".to_string();
        let auth_origin = "https://127.0.0.1:9830".to_string();
        let web_site_origin = "https://127.0.0.1:9832".to_string();
        let discovery_json = json!({
            "schemaVersion": 1,
            "instanceId": "split-local-test",
            "controlApiUrl": control_origin,
            "authIssuerUrl": auth_origin,
            "siteOrigin": web_site_origin
        })
        .to_string();

        let (_dir, state, server, _ui, observed, stop_tx, host_loop, selfhost_server_id) =
            setup_server_and_switch(
                &control_origin,
                &auth_origin,
                &web_site_origin,
                discovery_json,
                "local-split-session-tok",
            )
            .await;

        let status = match state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Auth {
                action: "current_token_status".to_string(),
                payload: json!({}),
            })
            .await
            .expect("current_token_status")
        {
            lody_client::ClientReply::Json { data, .. } => data,
            other => panic!("expected json reply, got {other:?}"),
        };
        assert_eq!(status["serverId"], selfhost_server_id.as_str());
        assert_eq!(status["authenticated"], true);

        let recorded = observed.lock().clone();
        assert!(!recorded.is_empty());
        for (sid, origin) in &recorded {
            assert_eq!(sid, selfhost_server_id.as_str());
            assert_eq!(origin.as_deref(), Some(auth_origin.as_str()));
        }

        assert!(stop_tx.send(()).is_ok());
        host_loop.abort();
        server.shutdown().await;
        state.shutdown_storage().await;
    }
}
