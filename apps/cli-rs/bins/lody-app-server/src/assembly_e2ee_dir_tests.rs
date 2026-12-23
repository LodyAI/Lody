#[cfg(feature = "connected")]
use super::*;
#[cfg(feature = "connected")]
use lody_ports::SequentialIdGenerator;

#[cfg(feature = "connected")]
#[tokio::test]
async fn desktop_host_embedded_daemon_isolates_machine_e2ee_dir_from_legacy_ts_daemon_dir() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let legacy_ws_dir = data_dir.join("e2ee").join("acct-1").join("ws-legacy-1");
    let legacy_custody = legacy_ws_dir.join("custody");
    std::fs::create_dir_all(&legacy_custody).expect("mkdir legacy custody");
    let legacy_binding_path = legacy_ws_dir.join("binding.json");
    let original_binding = r#"{"version":1,"workspaceId":"ws-legacy-1","legacyTs":true}"#;
    std::fs::write(&legacy_binding_path, original_binding).expect("write legacy binding");
    std::fs::write(legacy_custody.join("aaaa.machine.device"), b"legacy-key")
        .expect("write legacy machine device");
    std::fs::write(legacy_ws_dir.join("ws-legacy-1.require-os"), b"1")
        .expect("write legacy require-os");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(dir.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        lody_env::keys::LODY_PLATFORM => Some("cloud".to_string()),
        lody_env::keys::LODY_AUTH_URL => Some("http://127.0.0.1:19999".to_string()),
        lody_env::keys::LODY_AUTH_SITE_URL => Some("http://127.0.0.1:19999".to_string()),
        lody_env::keys::LODY_SERVER_URL => Some("http://127.0.0.1:19999".to_string()),
        _ => None,
    })
    .expect("host env");

    let mut cfg = DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), ids);
    cfg.host_env = Some(host_env);
    cfg.use_storage_lease = false;
    cfg.enable_local_ipc = false;
    cfg.desktop_host_managed = true;

    let factory = LocalDaemonSubsystemFactory::new(cfg);
    let started = factory
        .start_daemon()
        .await
        .expect("embedded daemon must start cleanly alongside legacy TS e2ee dir");
    let controller = started
        .e2ee_controller
        .as_ref()
        .expect("connected embedded daemon must wire E2eeMachineLifecycleController");

    let summary = controller.doctor_summary();
    let has_incompatible = summary["workspaces"].as_array().is_some_and(|arr| {
        arr.iter()
            .any(|w| w["workspaceId"] == "ws-legacy-1" && w["state"] == "local_data_incompatible")
    });
    assert!(
        !has_incompatible,
        "desktop-host embedded daemon must NOT mark legacy TS <dataDir>/e2ee/ workspace as local_data_incompatible; got doctor_summary={summary}"
    );
    assert_eq!(
        std::fs::read_to_string(&legacy_binding_path).expect("read legacy binding"),
        original_binding,
        "legacy TS binding.json must remain untouched"
    );

    started.runtime.shutdown().await;
}

#[cfg(feature = "connected")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn embedded_daemon_control_backend_uses_desktop_host_cli_token_and_follows_refresh_and_account_switch()
 {
    use lody_ports::{MachineAccessCheck, MachineAccessDecision, MachineId, UserId};
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MockDesktopHostBridge {
        cred: Mutex<Option<(String, Option<String>)>>,
    }

    #[async_trait]
    impl ClientHostBridge for MockDesktopHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }

        async fn current_daemon_cli_credential(
            &self,
            _server_id: &ServerId,
            _target_origin: &str,
            _force_refresh: bool,
        ) -> PortResult<Option<(String, Option<String>)>> {
            Ok(self.cred.lock().unwrap().clone())
        }
    }

    let recorded_tokens: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded_tokens);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock convex");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let recorded = Arc::clone(&recorded_clone);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let mut content_len: Option<usize> = None;
                let mut header_end: Option<usize> = None;
                while let Ok(n) = stream.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if header_end.is_none()
                        && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let headers = String::from_utf8_lossy(&raw[..pos]);
                        for line in headers.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse::<usize>().ok();
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        let need = content_len.unwrap_or(0);
                        if raw.len() >= end + need {
                            break;
                        }
                    }
                }
                let body_bytes = header_end.map_or(&[][..], |end| &raw[end..]);
                let body: serde_json::Value =
                    serde_json::from_slice(body_bytes).unwrap_or(serde_json::Value::Null);
                let path = body["path"].as_str().unwrap_or("");
                let resp_json = match path {
                    "deviceAuth:validateCliToken" | "deviceAuth:listMyWorkspacesForCliToken" => {
                        let tok = body["args"]["token"].as_str().unwrap_or("");
                        let uid = if tok.starts_with("tok-a-") {
                            "user-a"
                        } else if tok.starts_with("tok-b-") {
                            "user-b"
                        } else {
                            ""
                        };
                        serde_json::json!({
                            "status": "success",
                            "value": {
                                "valid": !uid.is_empty(),
                                "userId": uid,
                                "user": { "id": uid, "name": uid },
                                "workspaces": []
                            }
                        })
                    }
                    "machines:canUseMachineFromCliToken" => {
                        let tok = body["args"]["cliToken"].as_str().unwrap_or("").to_string();
                        recorded.lock().unwrap().push(tok);
                        serde_json::json!({
                            "status": "success",
                            "value": { "allowed": true }
                        })
                    }
                    _ => serde_json::json!({
                        "status": "success",
                        "value": { "ok": true }
                    }),
                };
                let resp_body = resp_json.to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });
    let base_url = format!("http://{addr}");

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(dir.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        lody_env::keys::LODY_PLATFORM => Some("cloud".to_string()),
        lody_env::keys::LODY_AUTH_URL => Some(base_url.clone()),
        lody_env::keys::LODY_AUTH_SITE_URL => Some(base_url.clone()),
        lody_env::keys::LODY_SERVER_URL => Some(base_url.clone()),
        lody_env::keys::LODY_MCP_HTTP_DISABLED => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");

    let profile = build_desktop_host_profile_from_env(&host_env).expect("desktop host profile");
    let convex_control = Arc::new(
        lody_backend::ConvexControlBackend::from_profile(profile.clone(), None, Arc::clone(&clock))
            .expect("control backend"),
    );
    let backend: Arc<dyn BackendPort> = Arc::new(lody_backend::ControlBackendPortAdapter::new(
        Arc::clone(&convex_control),
    ));

    let host_bridge = Arc::new(MockDesktopHostBridge {
        cred: Mutex::new(Some(("tok-a-1".to_string(), Some("user-a".to_string())))),
    });

    let mut cfg = DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), ids);
    cfg.host_env = Some(host_env);
    cfg.use_storage_lease = false;
    cfg.enable_local_ipc = true;
    cfg.desktop_host_managed = true;
    cfg.in_memory_hub = Some(lody_engine::LoroEngineHub::in_memory(MachineId(
        "m-test-auth".to_string(),
    )));
    cfg.server_profile = Some(profile.clone());
    cfg.host_bridge = Some(Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>);
    cfg.backend = Some(Arc::clone(&backend));
    cfg.convex_control = Some(Arc::clone(&convex_control));

    let factory: Arc<dyn DaemonSubsystemFactory> = Arc::new(LocalDaemonSubsystemFactory::new(cfg));
    let controller = AgentSubsystemController::with_factory(factory);

    // 1. Enable under Account A -> control backend must have tok-a-1.
    let enabled_a = controller
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable under account A");
    let machine_id = enabled_a.machine_id.expect("machine id");

    let decision = backend
        .control_plane()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws-1".to_string()),
            requester_user_id: UserId("user-a".to_string()),
            machine_id: Some(MachineId(machine_id.clone())),
            local_project_id: None,
        })
        .expect("verify_machine_access must use DesktopHost CLI token");
    assert_eq!(decision, MachineAccessDecision::Allowed);
    assert_eq!(
        recorded_tokens.lock().unwrap().last().map(String::as_str),
        Some("tok-a-1")
    );

    // 1b. Token refresh via DesktopHostCredentialReloader -> control backend rotates to tok-a-2.
    *host_bridge.cred.lock().unwrap() = Some(("tok-a-2".to_string(), Some("user-a".to_string())));
    let reloader = DesktopHostCredentialReloader {
        host_bridge: Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        server_id: profile.server_id.clone(),
        site_origin: base_url.clone(),
        endpoints: lody_backend::CloudAuthEndpoints {
            site_url: base_url.clone(),
            convex_url: base_url.clone(),
            network: profile.network.clone(),
            effective_data_dir: data_dir,
            has_isolated_backend_profile: true,
            server_profile: Some(profile),
        },
        machine_id: machine_id.clone(),
        machine_name: "test-host".to_string(),
        e2ee_controller: None,
        convex_control: Some(Arc::clone(&convex_control)),
    };
    lody_backend::InMemoryCredentialReloader::reload_credentials(&reloader, true)
        .await
        .expect("reload credentials");
    let decision_refreshed = backend
        .control_plane()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws-1".to_string()),
            requester_user_id: UserId("user-a".to_string()),
            machine_id: Some(MachineId(machine_id.clone())),
            local_project_id: None,
        })
        .expect("verify_machine_access after token refresh must succeed");
    assert_eq!(decision_refreshed, MachineAccessDecision::Allowed);
    assert_eq!(
        recorded_tokens.lock().unwrap().last().map(String::as_str),
        Some("tok-a-2")
    );

    // 2. Disable (sign-out / account switch) -> control backend token must be cleared.
    controller
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("disable account A");
    let err_after_disable = backend
        .control_plane()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws-1".to_string()),
            requester_user_id: UserId("user-a".to_string()),
            machine_id: Some(MachineId(machine_id.clone())),
            local_project_id: None,
        })
        .expect_err("disable must clear account A CLI token");
    assert_eq!(err_after_disable.kind, PortErrorKind::Unauthorized);

    // 3. Re-enable under Account B -> control backend must switch to tok-b-1.
    *host_bridge.cred.lock().unwrap() = Some(("tok-b-1".to_string(), Some("user-b".to_string())));
    controller
        .enable(AgentSubsystemEnableParams::default(), 3)
        .await
        .expect("enable under account B");
    let decision_b = backend
        .control_plane()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws-2".to_string()),
            requester_user_id: UserId("user-b".to_string()),
            machine_id: Some(MachineId(machine_id)),
            local_project_id: None,
        })
        .expect("verify_machine_access under account B must succeed");
    assert_eq!(decision_b, MachineAccessDecision::Allowed);
    assert_eq!(
        recorded_tokens.lock().unwrap().last().map(String::as_str),
        Some("tok-b-1")
    );

    controller
        .disable(AgentSubsystemDisableParams::default(), 4)
        .await
        .expect("final disable");
    server.abort();
}

#[cfg(feature = "connected")]
#[tokio::test]
async fn bearer_token_app_server_disable_agent_preserves_control_backend_token() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpListener;

    let recorded_tokens: Arc<std::sync::Mutex<Vec<String>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded_for_srv = Arc::clone(&recorded_tokens);

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let base_url = format!("http://{addr}");

    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let recorded = Arc::clone(&recorded_for_srv);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if let Some((_, raw_body)) = req.split_once("\r\n\r\n")
                    && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw_body)
                    && let Some(tok) = parsed
                        .get("args")
                        .and_then(|a| a.get("token"))
                        .and_then(serde_json::Value::as_str)
                {
                    recorded.lock().unwrap().push(tok.to_string());
                }
                let body = r#"{"status":"success","value":{"valid":true,"userId":"user-startup"}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });

    let tmp = tempfile::tempdir().expect("temp dir");
    let data_dir = tmp.path().join("app-data");
    std::fs::create_dir_all(&data_dir).expect("mkdir");

    let host_env = HostEnv::from_lookup(|key| match key {
        lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
        lody_env::keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
        lody_env::keys::USER => Some("tester".to_string()),
        lody_env::keys::LODY_PLATFORM => Some("cloud".to_string()),
        lody_env::keys::LODY_AUTH_URL => Some(base_url.clone()),
        lody_env::keys::LODY_AUTH_SITE_URL => Some(base_url.clone()),
        lody_env::keys::LODY_SERVER_URL => Some(base_url.clone()),
        lody_env::keys::LODY_MCP_HTTP_DISABLED => Some("1".to_string()),
        _ => None,
    })
    .expect("host env");
    let profile = build_desktop_host_profile_from_env(&host_env).expect("profile");

    let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg =
        AppServerAssemblyConfig::new(data_dir, "test-secret".to_string(), None, clock, ids);
    cfg.desktop_host_managed = false;
    cfg.server_profile = Some(profile.clone());
    cfg.bearer_token = Some("startup-bearer-tok".to_string());
    cfg.daemon_config.use_storage_lease = false;
    cfg.daemon_config.enable_local_ipc = false;
    cfg.daemon_config.in_memory_hub = Some(lody_engine::LoroEngineHub::in_memory(MachineId(
        "m-test-bearer".to_string(),
    )));

    let state = build_assembled_server_state(cfg).await.expect("assemble");
    state
        .ports
        .client_port
        .start(lody_client::ClientStartConfig {
            server_profile: profile,
            base_data_dir: state.data_dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start client");
    let before = state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Auth {
            action: "current_user".to_string(),
            payload: serde_json::json!({}),
        })
        .await
        .expect("UI control backend call must succeed before agent disable");
    let lody_client::ClientReply::Json {
        data: before_data, ..
    } = before
    else {
        panic!("expected JSON reply before disable, got {before:?}");
    };
    assert_eq!(before_data["userId"], serde_json::json!("user-startup"));

    state
        .agent_subsystem
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable agent");
    state
        .agent_subsystem
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("disable agent");

    // Non-DesktopHost app-server's UI control backend must keep its startup bearer token
    // even after disabling the agent subsystem.
    recorded_tokens.lock().unwrap().clear();
    let reply = state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Auth {
            action: "current_user".to_string(),
            payload: serde_json::json!({}),
        })
        .await
        .expect("UI control backend call must succeed after agent disable");
    let lody_client::ClientReply::Json { data, .. } = reply else {
        panic!("expected JSON reply, got {reply:?}");
    };
    assert_eq!(data["userId"], serde_json::json!("user-startup"));
    assert_eq!(
        recorded_tokens.lock().unwrap().last().map(String::as_str),
        Some("startup-bearer-tok")
    );
    server.abort();
}
