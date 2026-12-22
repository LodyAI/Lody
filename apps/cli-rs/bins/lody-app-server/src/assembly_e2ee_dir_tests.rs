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
