use super::*;

#[test]
fn live_daemon_plugin_rpc_and_control_route_work_with_real_ts_worker() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-plugin");
    let home_dir = sandbox.path().join("h-plugin");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let fixed_machine_id = "machine-plugin-http-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody daemon");
    let _guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon did not become ready");
        std::thread::yield_now();
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    // 1. `plugin/session-create` must fail immediately with a clear unavailable error, never hang.
    let (sc_code, sc_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "method": "plugin/session-create",
            "params": {
                "pluginId": "instabox",
                "scope": "machine",
                "target": { "workspaceId": "local", "machineId": fixed_machine_id },
                "input": { "requestId": "req-1", "prompt": "hi" }
            }
        })),
    )
    .expect("POST /machine-rpc plugin/session-create");
    assert_eq!(sc_code, 200, "unexpected status {sc_code}: {sc_body}");
    let sc_parsed: Value = serde_json::from_str(&sc_body).expect("parse json");
    assert_eq!(sc_parsed["ok"], false, "{sc_parsed}");
    assert_eq!(sc_parsed["error"], "plugin_session_create_unavailable");

    // 2. `/plugin/control` must route (not 404).
    let (pc_code, pc_body) = send_unix_http(
        control_sock,
        "POST",
        "/plugin/control",
        tok,
        Some(&json!({
            "command": { "action": "inspect", "pluginId": "instabox" }
        })),
    )
    .expect("POST /plugin/control");
    assert_ne!(pc_code, 404, "/plugin/control route missing: {pc_body}");
}
