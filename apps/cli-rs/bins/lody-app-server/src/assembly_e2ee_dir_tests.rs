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
    let controller = &started
        .e2ee_bundle
        .as_ref()
        .expect("connected embedded daemon must wire WiredE2eeBundle")
        .controller;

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
#[tokio::test]
async fn embedded_daemon_keeps_e2ee_business_rpc_executor_alive_until_stopped() {
    use lody_ports::UserId;
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::{
        derive_control_public_key, derive_device_id, derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee::loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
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

    let identity_store = LocalMachineIdentityStore::new(MachineIdentityConfig {
        data_dir: data_dir.clone(),
        is_default_data_dir: true,
        namespace: host_env.platform.namespace().to_string(),
        user_identity: host_env.user_identity.clone(),
        state_anchor_dir: host_env.state_anchor_dir.clone(),
        platform: HostEnv::os_platform_tag(),
    })
    .with_clock(Arc::clone(&clock));
    let expected_machine_id = identity_store
        .get_or_create_machine_id()
        .expect("get or create machine id");

    let workspace_id = WorkspaceId("ws-a1-e2ee-rpc".to_string());
    let genesis = [0x55u8; 32];
    let hub = lody_engine::LoroEngineHub::in_memory(expected_machine_id);
    hub.configure_workspace_e2ee(&workspace_id, genesis, [0x09u8; 32], &[])
        .expect("configure encrypted workspace");

    let mut cfg = DaemonSubsystemConfig::new(data_dir, Arc::clone(&clock), ids);
    cfg.host_env = Some(host_env);
    cfg.use_storage_lease = false;
    cfg.enable_local_ipc = false;
    cfg.desktop_host_managed = true;
    cfg.in_memory_hub = Some(hub);

    let factory: Arc<dyn DaemonSubsystemFactory> = Arc::new(LocalDaemonSubsystemFactory::new(cfg));
    let controller = AgentSubsystemController::with_factory(factory);
    let enabled = controller
        .enable(AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable embedded daemon");
    let machine_id = enabled
        .machine_id
        .clone()
        .expect("enabled daemon reports machine_id");
    let runtime = controller
        .active_runtime()
        .expect("active runtime while enabled");

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    let profile = ProtocolProfile::lody_v1();
    let owner_seed = [0x11u8; 32];
    let enc_seed = [0x22u8; 32];
    let tr_seed = [0x33u8; 32];
    let ctrl_pk = derive_control_public_key(&owner_seed, &profile);
    let dev_p384 = derive_device_p384_key(&owner_seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let owner_device_id =
        derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);
    let owner_membership_id = hex::encode([0x44u8; 16]);
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: workspace_id.clone(),
        genesis,
        owner_membership_id: owner_membership_id.clone(),
        generation: hex::encode([0x66u8; 32]),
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
    runtime.e2ee_gateway().set_trust_port(trust);

    let make_status_req = |req_byte: u8| RemoteE2eeRpcEnvelope {
        workspace_id: workspace_id.clone(),
        machine_id: lody_ports::MachineId(machine_id.clone()),
        request_id: hex::encode([req_byte; 16]),
        method: "machine/status".to_string(),
        params: serde_json::json!({}),
        requester_device_id_hex: hex::encode(owner_device_id),
        e2ee_intent: None,
    };

    // While running, an encrypted business RPC other than ping must be answered by the executor
    // wired during `start_daemon()`.
    let status = controller
        .execute_remote_e2ee_rpc(make_status_req(0xA1))
        .await
        .expect("machine/status encrypted business RPC must succeed while daemon is running");
    assert_eq!(status["type"], "machine/status_response");
    assert_eq!(status["machineId"], machine_id);
    assert_eq!(status["success"], true);

    let stop_check_req = make_status_req(0xA2);
    let pre_authorized = runtime
        .e2ee_gateway()
        .authorize_request_async(&stop_check_req)
        .await
        .expect("authorize follow-up request before stop");

    // Stopping the daemon must release the strong executor handle so the gateway's Weak no longer
    // upgrades.
    let disabled = controller
        .disable(AgentSubsystemDisableParams::default(), 2)
        .await
        .expect("disable embedded daemon");
    assert!(!disabled.enabled);

    let after_stop = runtime
        .e2ee_gateway()
        .execute_authorized_async(&pre_authorized, stop_check_req)
        .await
        .expect_err("executor must be released once embedded daemon stops");
    assert_eq!(after_stop.kind, PortErrorKind::CapabilityUnavailable);
    assert!(
        after_stop.message.contains("e2eeBusinessRpc"),
        "expected e2eeBusinessRpc unavailable after stop, got: {after_stop}"
    );
}
