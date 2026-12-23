use super::*;

#[test]
fn live_daemon_machine_memory_rpc_handles_everme_and_nowledge_over_real_socket() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixStream;

    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-mem");
    let home_dir = sandbox.path().join("h-mem");
    let fake_bin = sandbox.path().join("fake-bin");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();
    fs::create_dir_all(&fake_bin).unwrap();

    let fixed_machine_id = "machine-memory-http-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    // Fake `nmem` CLI that enrolls and lists one identity.
    let nmem_state = sandbox.path().join("nmem-profiles.json");
    fs::write(&nmem_state, "[]").unwrap();
    let nmem_script = fake_bin.join("nmem");
    fs::write(
        &nmem_script,
        format!(
            r#"#!/bin/sh
if [ "$1" = "status" ]; then
  echo '{{"status":"ok"}}'
  exit 0
fi
if [ "$1" = "agents" ] && [ "$2" = "enroll" ]; then
  printf '[{{"id":"%s","displayName":"Reviewer"}}]' "$3" > "{}"
  echo '{{}}'
  exit 0
fi
if [ "$1" = "agents" ] && [ "$2" = "list" ]; then
  printf '{{"agentProfiles":%s}}\n' "$(cat "{}")"
  exit 0
fi
exit 1
"#,
            nmem_state.display(),
            nmem_state.display()
        ),
    )
    .unwrap();
    let mut perms = fs::metadata(&nmem_script).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&nmem_script, perms).unwrap();

    // Isolated PATH: only `fake_bin` + `/bin:/usr/bin` so no real `evercli` is picked up.
    let isolated_path = format!("{}:/bin:/usr/bin", fake_bin.display());

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .env("PATH", &isolated_path)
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

    // 0. Verify Meta protocolCapabilities advertises memoryProviders: 4.
    let catalog: Value =
        serde_json::from_slice(&fs::read(data_dir.join("workspace-catalog.json")).unwrap())
            .unwrap();
    let lw_ws = catalog["workspaces"][0]["workspaceId"]
        .as_str()
        .expect("lw workspaceId")
        .to_string();
    let dp_sock = meta
        .data_plane_socket_path
        .as_deref()
        .expect("data plane socket path");
    let mut stream = UnixStream::connect(dp_sock).expect("connect data plane");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(stream.try_clone().expect("clone dp stream"));
    writeln!(
        stream,
        "{}",
        json!({ "type": "authenticate", "token": tok.unwrap() })
    )
    .unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    writeln!(
        stream,
        "{}",
        json!({
            "type": "join",
            "protocolVersion": lody_entry::LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            "workspaceId": lw_ws,
            "peerId": "memory-cap-peer",
            "requestId": "join-memory-cap",
            "room": { "scope": "meta" }
        })
    )
    .unwrap();
    let meta_bundle = loop {
        line.clear();
        let n = reader.read_line(&mut line).unwrap();
        assert!(n > 0, "unexpected EOF waiting for joined");
        let msg: Value = serde_json::from_str(&line).unwrap();
        if msg["type"] == "joined" {
            break msg["payload"].clone();
        }
    };
    let caps_key = format!(r#"["m","machine-{fixed_machine_id}","protocolCapabilities"]"#);
    assert_eq!(
        meta_bundle["bundle"]["entries"][&caps_key]["d"]["memoryProviders"],
        json!(4),
        "{meta_bundle}"
    );

    // 1. EverMe absent -> { type: "machine/memory", status: "not_installed", memories: [] }
    let req_everme = json!({
        "machineId": fixed_machine_id,
        "workspaceId": "local",
        "method": "machine/memory",
        "params": {
            "action": "list",
            "providerId": "everme"
        }
    });
    let (status, body) =
        send_unix_http(control_sock, "POST", "/machine-rpc", tok, Some(&req_everme))
            .expect("POST /machine-rpc everme list");
    assert_eq!(status, 200, "unexpected status {status}: {body}");
    let parsed: Value = serde_json::from_str(&body).expect("parse json");
    assert_eq!(parsed["ok"], true, "{parsed}");
    assert_eq!(
        parsed["result"],
        json!({
            "type": "machine/memory",
            "status": "not_installed",
            "memories": []
        })
    );

    // 2. Nowledge Mem create + list via fake `nmem` process boundary.
    let req_nmem = json!({
        "machineId": fixed_machine_id,
        "workspaceId": "local",
        "method": "machine/memory",
        "params": {
            "action": "create",
            "providerId": "nowledge-mem",
            "input": {
                "id": "reviewer",
                "name": "Reviewer"
            }
        }
    });
    let (status2, body2) =
        send_unix_http(control_sock, "POST", "/machine-rpc", tok, Some(&req_nmem))
            .expect("POST /machine-rpc nowledge create");
    assert_eq!(status2, 200, "unexpected status {status2}: {body2}");
    let parsed2: Value = serde_json::from_str(&body2).expect("parse json");
    assert_eq!(parsed2["ok"], true, "{parsed2}");
    assert_eq!(parsed2["result"]["status"], "ready");
    assert_eq!(parsed2["result"]["memories"][0]["id"], "reviewer");

    // 3. Drop a fake `evercli` into `fake_bin` and verify signIn -> signInPoll -> connect over real socket.
    let everme_signed_in = sandbox.path().join("everme-signed-in");
    let everme_codex_connected = sandbox.path().join("everme-codex-connected");
    let evercli_script = fake_bin.join("evercli");
    fs::write(
        &evercli_script,
        format!(
            r#"#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "{}" ]; then
    echo '{{"ok":true,"data":{{"accountId":"acct-e2e","email":"e2e@example.com"}}}}'
    exit 0
  fi
  echo '{{"ok":false,"data":null}}'
  exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ] && [ "$3" = "--no-wait" ]; then
  echo '{{"ok":true,"data":{{"status":"pending","deviceCode":"dev-123","userCode":"USER-99","verificationUrl":"https://everme.example/login","expiresInSec":120}}}}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ] && [ "$3" = "--device-code" ]; then
  touch "{}"
  echo '{{"ok":true,"data":{{"status":"approved"}}}}'
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "list" ]; then
  if [ -f "{}" ]; then
    echo '{{"ok":true,"data":{{"platforms":[{{"platform":"codex","installed":true,"hasEverMeEntry":true}}]}}}}'
  else
    echo '{{"ok":true,"data":{{"platforms":[{{"platform":"codex","installed":true,"hasEverMeEntry":false}}]}}}}'
  fi
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "install" ] && [ "$3" = "codex" ]; then
  touch "{}"
  echo '{{"ok":true}}'
  exit 0
fi
exit 1
"#,
            everme_signed_in.display(),
            everme_signed_in.display(),
            everme_codex_connected.display(),
            everme_codex_connected.display()
        ),
    )
    .unwrap();
    let mut eperms = fs::metadata(&evercli_script).unwrap().permissions();
    eperms.set_mode(0o755);
    fs::set_permissions(&evercli_script, eperms).unwrap();

    let (s_in_code, s_in_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "method": "machine/memory",
            "params": { "action": "signIn", "providerId": "everme" }
        })),
    )
    .unwrap();
    assert_eq!(s_in_code, 200, "{s_in_body}");
    let s_in: Value = serde_json::from_str(&s_in_body).unwrap();
    assert_eq!(s_in["result"]["signIn"]["status"], "pending");
    assert_eq!(
        s_in["result"]["signIn"]["verificationUrl"],
        "https://everme.example/login"
    );

    let (poll_code, poll_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "method": "machine/memory",
            "params": { "action": "signInPoll", "providerId": "everme" }
        })),
    )
    .unwrap();
    assert_eq!(poll_code, 200, "{poll_body}");
    let polled: Value = serde_json::from_str(&poll_body).unwrap();
    assert_eq!(polled["result"]["status"], "ready");
    assert_eq!(polled["result"]["signIn"]["status"], "approved");
    assert_eq!(polled["result"]["account"], "e2e@example.com");

    // Connect codex and poll until done.
    let (conn_code, conn_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "method": "machine/memory",
            "params": { "action": "connect", "providerId": "everme", "targets": ["codex"] }
        })),
    )
    .unwrap();
    assert_eq!(conn_code, 200, "{conn_body}");

    let deadline_conn = Instant::now() + Duration::from_secs(5);
    let connected_reply = loop {
        let (_, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "method": "machine/memory",
                "params": { "action": "connectPoll", "providerId": "everme" }
            })),
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&body).unwrap();
        if parsed["result"]["agentsJob"]["status"] != "running" {
            break parsed;
        }
        assert!(Instant::now() < deadline_conn, "connect job timed out");
        std::thread::yield_now();
    };
    assert_eq!(connected_reply["result"]["agentsJob"]["status"], "done");
    let codex = connected_reply["result"]["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "codex")
        .expect("codex row");
    assert_eq!(codex["connected"], true);
}
