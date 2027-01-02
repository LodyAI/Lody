#![allow(clippy::disallowed_methods, clippy::let_underscore_must_use)]

use lody_entry::{
    DaemonRunMetadata, find_peer_uid_in_proc_net_tcp, resolve_terminal_socket_path, send_unix_http,
};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(unix)]
#[path = "assumptions/machine_agent_config.rs"]
mod machine_agent_config;

#[cfg(unix)]
#[path = "assumptions/machine_memory.rs"]
mod machine_memory;

#[cfg(unix)]
#[path = "assumptions/plugin_worker.rs"]
mod plugin_worker;

fn binary_is_fresh(bin_path: &Path, stamp_path: &Path) -> bool {
    let Ok(bin_mtime) = fs::metadata(bin_path).and_then(|m| m.modified()) else {
        return false;
    };
    let Ok(exe_mtime) = std::env::current_exe()
        .and_then(fs::metadata)
        .and_then(|m| m.modified())
    else {
        return false;
    };
    if bin_mtime >= exe_mtime {
        return true;
    }
    fs::metadata(stamp_path)
        .and_then(|m| m.modified())
        .is_ok_and(|stamp_mtime| stamp_mtime >= exe_mtime)
}

fn build_workspace_binary(pkg: &str, bin_stem: &str) -> PathBuf {
    static BUILT: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, PathBuf>>,
    > = std::sync::OnceLock::new();
    let cache = BUILT.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = cache.lock().expect("binary build cache lock");
    let key = format!("{pkg}:{bin_stem}");
    if let Some(existing) = guard.get(&key) {
        return existing.clone();
    }
    let workspace_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("workspace root");
    let profile_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| {
            exe.ancestors()
                .skip(1)
                .find(|p| {
                    p.join(".cargo-lock").is_file()
                        || p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| matches!(n, "debug" | "release"))
                })
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(|| workspace_dir.join("target").join("debug"));
    let bin_name = if cfg!(windows) {
        format!("{bin_stem}.exe")
    } else {
        bin_stem.to_string()
    };
    let bin_path = profile_dir.join(bin_name);
    let stamp_path = profile_dir.join(format!(".lody-test-bin-{pkg}.stamp"));
    if !binary_is_fresh(&bin_path, &stamp_path) {
        let lock_path = profile_dir.join(format!(".lody-test-bin-{pkg}.lock"));
        let lock_file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
            .expect("open binary build lock");
        let mut lock = fd_lock::RwLock::new(lock_file);
        let _lock_guard = lock.write().expect("acquire binary build lock");
        if !binary_is_fresh(&bin_path, &stamp_path) {
            let mut cmd = Command::new(env!("CARGO"));
            cmd.current_dir(&workspace_dir)
                .args(["build", "--locked", "-p", pkg]);
            if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
                cmd.arg("--release");
            }
            let status = cmd.status().expect("cargo build");
            assert!(status.success());
            drop(fs::write(&stamp_path, b"ok"));
        }
    }
    assert!(bin_path.exists(), "expected binary at {:?}", bin_path);
    guard.insert(key, bin_path.clone());
    bin_path
}

struct DaemonGuard {
    child: Child,
    data_dir: PathBuf,
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        if let Some(meta) = DaemonRunMetadata::read(&self.data_dir) {
            let _ = send_unix_http(
                Path::new(&meta.control_socket_path),
                "POST",
                "/daemon-shutdown",
                meta.token.as_deref(),
                Some(&json!({})),
            );
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn proc_net_tcp_four_tuple_rejects_different_loopback_ip_spoofing_same_port() {
    let table = concat!(
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n",
        "   0: 0200007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1001        0 12345\n",
        "   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12346\n",
    );
    let peer_127_1 = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
    let peer_127_3 = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 3));
    let server = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));

    assert_eq!(
        find_peer_uid_in_proc_net_tcp(table, peer_127_1, 50000, server, 8080),
        Some(1000)
    );
    assert_eq!(
        find_peer_uid_in_proc_net_tcp(table, peer_127_3, 50000, server, 8080),
        None
    );
}

#[cfg(unix)]
#[test]
fn live_daemon_enforces_mcp_http_guards_serves_mcp_tools_and_caps_terminal_socket_buffer() {
    use std::os::unix::net::UnixStream;

    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d");
    let home_dir = sandbox.path().join("h");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", "machine-e2e-fixed", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());
    let restore_json: Value = serde_json::from_slice(&restore_out.stdout).unwrap();
    assert_eq!(restore_json["ok"], true);
    assert_eq!(restore_json["targetMachineId"], "machine-e2e-fixed");

    let event_log = sandbox.path().join("acp-events.jsonl");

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

    let (probe_status, probe_body) = send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )
    .unwrap();
    assert_eq!(probe_status, 200);
    let probe_json: Value = serde_json::from_str(&probe_body).unwrap();
    assert_eq!(probe_json["machineId"], "machine-e2e-fixed");
    assert_eq!(probe_json["mountedWorkspaces"], json!([]));
    let doctor = || -> Value {
        let output = Command::new(&lody_bin)
            .args(["doctor", "--daemon", "--json"])
            .env("LODY_DATA_DIR", &data_dir)
            .env("HOME", &home_dir)
            .env("LODY_PLATFORM", "local")
            .env_remove("LODY_APP_SERVER_SOCKET")
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice(&output.stdout).unwrap()
    };
    let cold = doctor();
    assert_eq!(cold["workspaces"]["catalogCount"], 1);
    assert_eq!(cold["workspaces"]["mountedCount"], 0);
    assert_eq!(
        probe_json["protocolCapabilities"]["localProjectFileSearch"],
        true
    );
    // Electron switches Review/All Changes to manifest + blob reads on this flag.
    assert_eq!(probe_json["protocolCapabilities"]["codeCollabDiffBlobs"], 1);

    let (git_status_code, git_status_body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/project-control",
        meta.token.as_deref(),
        Some(&json!({
            "type": "local-project/git-state",
            "machineId": "machine-e2e-fixed",
            "workspaceId": "local",
            "localProjectId": "proj-registered-1"
        })),
    )
    .unwrap();
    assert_eq!(git_status_code, 200);
    let git_status_json: Value = serde_json::from_str(&git_status_body).unwrap();
    assert_eq!(git_status_json["ok"], false);
    assert_eq!(git_status_json["type"], "local-project/git-state");
    assert_eq!(git_status_json["error"], "local_project_not_found");

    let (mismatch_code, mismatch_body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/project-control",
        meta.token.as_deref(),
        Some(&json!({
            "type": "local-project/git-state",
            "machineId": "foreign-machine",
            "workspaceId": "local",
            "localProjectId": "proj-registered-1"
        })),
    )
    .unwrap();
    assert_eq!(mismatch_code, 200);
    let mismatch_json: Value = serde_json::from_str(&mismatch_body).unwrap();
    assert_eq!(mismatch_json["ok"], false);
    assert_eq!(mismatch_json["error"], "machine_mismatch");

    let term_sock = resolve_terminal_socket_path(&data_dir, "lody-oss").unwrap();
    {
        let mut s = UnixStream::connect(&term_sock).expect("connect terminal.sock");
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let oversized = "x".repeat(1024 * 1024 + 64);
        s.write_all(oversized.as_bytes()).unwrap();
        let _ = s.flush();
        let mut rdr = BufReader::new(s);
        let mut err_line = String::new();
        rdr.read_line(&mut err_line).unwrap();
        let parsed: Value = serde_json::from_str(&err_line).unwrap();
        assert_eq!(parsed["code"], "payload_too_large");
    }

    let (status, body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/session-control",
        meta.token.as_deref(),
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": "parent-sess-1",
            "userTurnId": "turn-p1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:MCP_DELEGATE:[SCRIPTED:MCP_DELEGATE:forbidden-grandchild]]"
            }
        })),
    )
    .unwrap();
    assert_eq!(status, 200);
    assert!(body.contains("session/create_response"));

    // Starting a session attaches its execution workspace, independent of the
    // lw_* workspace registered in the local data plane at startup.
    let report = doctor();
    assert_eq!(
        report["snapshot"]["state"]["mountedWorkspaces"],
        json!(["local"])
    );
    assert_eq!(report["workspaces"]["mountedCount"], 1);

    let wait_until = Instant::now() + Duration::from_secs(10);
    let mut saw_schedule_proposed = false;

    while Instant::now() < wait_until {
        if let Ok(raw) = fs::read_to_string(&event_log) {
            let events: Vec<Value> = raw
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            saw_schedule_proposed = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-schedule")
                    && e.get("outcome").and_then(Value::as_str).is_some_and(|o| {
                        o.starts_with("accepted:") && o.contains("pending_confirmation")
                    })
            });
            if saw_schedule_proposed {
                break;
            }
        }
        std::thread::yield_now();
    }

    assert!(
        saw_schedule_proposed,
        "lody_schedule must persist a pending_confirmation proposal card through wired loro-repo-rs"
    );
}

#[cfg(unix)]
#[test]
fn live_daemon_mounts_mcp_stdio_fallback_and_serves_desktop_project_control_routes() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-stdio");
    let home_dir = sandbox.path().join("h-stdio");
    let browse_base = home_dir.join("projects");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&browse_base).unwrap();

    let global_skill_dir = home_dir.join(".agents/skills/global-helper");
    fs::create_dir_all(&global_skill_dir).unwrap();
    fs::write(
        global_skill_dir.join("SKILL.md"),
        "---\nname: global-helper\ndescription: Global skill\n---\nGlobal skill body.\n",
    )
    .unwrap();

    let event_log = sandbox.path().join("stdio-acp-events.jsonl");

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .env("LODY_MCP_HTTP_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn stdio-only lody daemon");
    let _guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };

    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(
            Instant::now() < deadline,
            "stdio daemon did not become ready"
        );
        std::thread::yield_now();
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    let (_, roots_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({ "type": "local-project/list-roots" })),
    )
    .unwrap();
    let roots_json: Value = serde_json::from_str(&roots_body).unwrap();
    assert_eq!(roots_json["ok"], true);
    assert!(roots_json["result"]["homeDir"].as_str().is_some());

    let (_, mkdir_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/create-directory",
            "parentPath": browse_base,
            "name": "created-app",
        })),
    )
    .unwrap();
    let mkdir_json: Value = serde_json::from_str(&mkdir_body).unwrap();
    assert_eq!(mkdir_json["ok"], true);
    let created_path = PathBuf::from(mkdir_json["result"]["path"].as_str().unwrap());
    fs::write(created_path.join("hello.txt"), "hello desktop ipc\n").unwrap();

    let (_, dup_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/create-directory",
            "parentPath": browse_base,
            "name": "created-app",
        })),
    )
    .unwrap();
    let dup_json: Value = serde_json::from_str(&dup_body).unwrap();
    assert_eq!(dup_json["ok"], false);
    assert_eq!(dup_json["error"], "already_exists");

    let (_, browse_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/browse-dir",
            "absolutePath": browse_base,
        })),
    )
    .unwrap();
    let browse_json: Value = serde_json::from_str(&browse_body).unwrap();
    assert_eq!(browse_json["ok"], true);
    assert_eq!(browse_json["result"]["entries"][0]["name"], "created-app");

    let (_, prep_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/prepare-add",
            "rootPath": created_path,
            "inspect": true,
        })),
    )
    .unwrap();
    let prep_json: Value = serde_json::from_str(&prep_body).unwrap();
    assert_eq!(prep_json["ok"], true);
    assert!(
        prep_json["result"]["localProjectId"]
            .as_str()
            .unwrap()
            .starts_with("local-project-")
    );
    assert_eq!(prep_json["result"]["inspection"]["isGit"], false);
    assert_eq!(prep_json["result"]["inspection"]["submodules"], json!([]));

    let (_, read_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/read-file",
            "workspaceId": "local",
            "rootPath": created_path,
            "relativePath": "hello.txt",
        })),
    )
    .unwrap();
    let read_json: Value = serde_json::from_str(&read_body).unwrap();
    assert_eq!(read_json["ok"], true);
    assert_eq!(read_json["result"]["content"], "hello desktop ipc\n");

    let (_, gskills_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({ "type": "local-project/list-global-skills" })),
    )
    .unwrap();
    let gskills_json: Value = serde_json::from_str(&gskills_body).unwrap();
    assert_eq!(gskills_json["ok"], true);
    assert_eq!(
        gskills_json["result"]["groups"][0]["skills"][0]["name"],
        "global-helper"
    );

    for request in [
        json!({ "type": "local-project/sync-history" }),
        json!({ "type": "local-project/import-history", "acpSessionIds": ["a"] }),
        json!({ "type": "local-project/resolve-history-conflict",
                "sessionId": "s", "acpSessionId": "a" }),
    ] {
        let send = |request: &Value| {
            send_unix_http(control_sock, "POST", "/project-control", tok, Some(request)).unwrap()
        };
        assert_eq!(send(&request).0, 400, "the project is missing: {request}");
        let mut request = request;
        request["workspaceId"] = json!("local");
        request["localProjectId"] = json!("local-project-unknown");
        request["provider"] = json!({ "cliType": "builtin", "agentType": "codex" });
        let (code, body) = send(&request);
        let answer: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(code, 200, "{body}");
        assert_eq!(answer["type"], request["type"]);
        assert_eq!(answer["error"], "local_project_not_found", "{body}");
    }

    let (status, sess_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": "stdio-parent-1",
            "userTurnId": "turn-stdio-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:MCP_DELEGATE:[SCRIPTED:REPLY:child-via-mcp-stdio]]"
            }
        })),
    )
    .unwrap();
    assert_eq!(status, 200);
    assert!(sess_body.contains("session/create_response"));

    let wait_until = Instant::now() + Duration::from_secs(10);
    let mut saw_stdio_tool_call = false;
    while Instant::now() < wait_until {
        if let Ok(raw) = fs::read_to_string(&event_log) {
            let events: Vec<Value> = raw
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            saw_stdio_tool_call = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-schedule")
                    && e.get("outcome")
                        .and_then(Value::as_str)
                        .is_some_and(|o| o.starts_with("accepted:"))
            });
            if saw_stdio_tool_call {
                break;
            }
        }
        std::thread::yield_now();
    }
    assert!(
        saw_stdio_tool_call,
        "LODY_MCP_HTTP_DISABLED=1 must fall back to lody mcp-stdio without StorageLease contention"
    );

    // Projectless chat sessions execute in `<data_dir>/chats/<session_id>` (see
    // `resolve_automation_session_workdir` after a7a211d61e), not `HOME`.
    let marker_dir = data_dir.join("chats").join("stdio-parent-1");
    fs::create_dir_all(&marker_dir).unwrap();
    let marker_file = marker_dir.join("automation-ready.txt");
    let (auto_status, auto_reg_body) = send_unix_http(
        control_sock,
        "POST",
        "/automation-control",
        tok,
        Some(&json!({
            "machineId": meta.version,
            "workspaceId": "local",
            "requesterSessionId": "stdio-parent-1",
            "command": { "type": "list" }
        })),
    )
    .unwrap();
    assert_eq!(auto_status, 403);
    assert!(auto_reg_body.contains("AUTOMATION_MACHINE_MISMATCH"));

    let (_, state_body) =
        send_unix_http(Path::new(&meta.socket_path), "GET", "/state", tok, None).unwrap();
    let state_json: Value = serde_json::from_str(&state_body).unwrap();
    let live_machine_id = state_json["machineId"].as_str().unwrap().to_string();

    let (reg_status, reg_body) = send_unix_http(
        control_sock,
        "POST",
        "/automation-control",
        tok,
        Some(&json!({
            "machineId": live_machine_id,
            "workspaceId": "local",
            "requesterSessionId": "stdio-parent-1",
            "command": {
                "type": "register",
                "intervalMs": 1000,
                "reason": "resume when marker file appears",
                "program": "async ({ ctx }) => { const out = await ctx.exec('/bin/ls', ['automation-ready.txt']); if (out.exitCode === 0) { return { resumeText: '[MARK:resumed-by-quickjs-automation] [SCRIPTED:REPLY:done]', payload: { ok: true } }; } return false; }"
            }
        })),
    )
    .unwrap();
    assert_eq!(reg_status, 200);
    let reg_json: Value = serde_json::from_str(&reg_body).unwrap();
    assert_eq!(reg_json["ok"], true, "register response: {reg_body}");
    let registered_wait_id = reg_json["result"]["id"].as_str().unwrap().to_string();

    fs::write(&marker_file, "ready\n").unwrap();

    let auto_deadline = Instant::now() + Duration::from_secs(10);
    let mut saw_automation_turn = false;
    while Instant::now() < auto_deadline {
        let (_, show_body) = send_unix_http(
            control_sock,
            "POST",
            "/automation-control",
            tok,
            Some(&json!({
                "machineId": live_machine_id,
                "workspaceId": "local",
                "requesterSessionId": "stdio-parent-1",
                "command": { "type": "show", "id": registered_wait_id }
            })),
        )
        .unwrap();
        if let Ok(show_val) = serde_json::from_str::<Value>(&show_body)
            && show_val["result"]["state"] == "matched"
            && show_val["result"]["continuation"]["state"] == "settled"
            && let Ok(raw_events) = fs::read_to_string(&event_log)
            && raw_events.contains("resumed-by-quickjs-automation")
        {
            saw_automation_turn = true;
            break;
        }
        std::thread::yield_now();
    }
    assert!(
        saw_automation_turn,
        "QuickJS automation condition must match in background supervisor and resume session turn"
    );
}

#[test]
fn cli_dispatch_and_runner_upgrade_verify_sha256_and_rollback_failing_candidate() {
    use lody_entry::{
        DispatchPlan, PendingUpgradeOp, ReleaseSpec, RunnerLaunchConfig, RunnerStateRecord,
        SwitchPolicy, UpgradeOutcomeKind, compute_file_sha256_hex, execute_managed_upgrade_step,
        load_runner_state, parse_cli_args, save_runner_state, verify_release_binary,
    };

    assert_eq!(
        parse_cli_args(&["daemon".to_string(), "runner".to_string()]).unwrap(),
        DispatchPlan::RunDaemonRunner {
            resume: false,
            paired_workspace: None
        }
    );
    assert_eq!(
        parse_cli_args(&[
            "daemon".into(),
            "runner".into(),
            "--paired-workspace".into(),
            "acct/ws_1".into()
        ])
        .unwrap(),
        DispatchPlan::RunDaemonRunner {
            resume: false,
            paired_workspace: Some("acct/ws_1".into())
        }
    );
    use lody_entry::AuthCredentialSource;
    assert_eq!(
        parse_cli_args(&[
            "login".to_string(),
            "--server".to_string(),
            "https://cloud.example.com".to_string(),
            "--json".to_string(),
        ])
        .unwrap(),
        DispatchPlan::Login {
            server: Some("https://cloud.example.com".to_string()),
            auth: None,
            machine_name: None,
            json: true,
        }
    );
    let parsed_pair = parse_cli_args(&[
        "login".to_string(),
        "--auth".to_string(),
        "lody_pair_test".to_string(),
        "--machine-name".to_string(),
        "dev-box".to_string(),
    ])
    .unwrap();
    assert_eq!(
        parsed_pair,
        DispatchPlan::Login {
            server: None,
            auth: Some(AuthCredentialSource::Inline("lody_pair_test".to_string())),
            machine_name: Some("dev-box".to_string()),
            json: false,
        }
    );
    assert!(
        !format!("{parsed_pair:?}").contains("lody_pair_test"),
        "Debug output must never expose credential values"
    );
    assert_eq!(
        parse_cli_args(&[
            "daemon".to_string(),
            "start".to_string(),
            "--auth-stdin".to_string(),
            "--machine-name".to_string(),
            "box-2".to_string(),
        ])
        .unwrap(),
        DispatchPlan::StartDaemonBackground {
            skip_auth_check: false,
            auth: Some(AuthCredentialSource::Stdin),
            machine_name: Some("box-2".to_string()),
            paired_workspace: None,
        }
    );
    assert_eq!(
        parse_cli_args(&["start".to_string(), "--auth".to_string(), "-".to_string(),]).unwrap(),
        DispatchPlan::RunDaemonForeground {
            exit_on_stdin_eof: false,
            auth: Some(AuthCredentialSource::Stdin),
            machine_name: None,
            paired_workspace: None,
        }
    );
    assert_eq!(
        parse_cli_args(&[
            "daemon".to_string(),
            "start".to_string(),
            "--paired-workspace".to_string(),
            "acct/ws_1".to_string(),
        ])
        .unwrap(),
        DispatchPlan::StartDaemonBackground {
            skip_auth_check: false,
            auth: None,
            machine_name: None,
            paired_workspace: Some("acct/ws_1".to_string()),
        }
    );
    assert!(
        parse_cli_args(&[
            "start".to_string(),
            "--paired-workspace".to_string(),
            "acct/ws_1".to_string(),
            "--auth-stdin".to_string(),
        ])
        .is_err(),
        "paired machines never borrow an account credential"
    );
    assert_eq!(
        parse_cli_args(&["logout".to_string()]).unwrap(),
        DispatchPlan::Logout { json: false }
    );

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();

    let good_bin = PathBuf::from("/bin/sleep");
    let bad_bin = PathBuf::from("/usr/bin/false");
    let good_sha = compute_file_sha256_hex(&good_bin).unwrap();
    let bad_sha = compute_file_sha256_hex(&bad_bin).unwrap();

    let tampered = ReleaseSpec {
        version: "0.2.0-tampered".to_string(),
        executable_path: bad_bin.clone(),
        sha256_hex: "0000000000000000000000000000000000000000000000000000000000000000".to_string(),
    };
    assert!(verify_release_binary(&tampered).is_err());

    let mut state = RunnerStateRecord {
        current_release: ReleaseSpec {
            version: "0.1.0".to_string(),
            executable_path: good_bin.clone(),
            sha256_hex: good_sha.clone(),
        },
        last_healthy_release: Some(ReleaseSpec {
            version: "0.1.0".to_string(),
            executable_path: good_bin,
            sha256_hex: good_sha,
        }),
        pending_upgrade: Some(PendingUpgradeOp {
            operation_id: "upg_tampered".to_string(),
            candidate: tampered,
            switch_policy: SwitchPolicy::Immediate,
        }),
        last_outcome: None,
        supervisor_pid: None,
        paired_workspace: None,
        release_state: None,
    };
    save_runner_state(&data_dir, &state).unwrap();

    let cfg = RunnerLaunchConfig {
        data_dir: data_dir.clone(),
        extra_args: vec!["5".to_string()],
        extra_env: Vec::new(),
        drain_timeout: Duration::from_millis(100),
        health_timeout: Duration::from_millis(150),
        stable_bin_path: None,
        releases_dir: None,
    };
    let mut child: Option<Child> = None;
    let clock = lody_app::VirtualClock::new(1_700_000_000_000);
    let tampered_op = state.pending_upgrade.clone().unwrap();
    let prep_outcome =
        execute_managed_upgrade_step(&cfg, &mut state, &mut child, tampered_op, &clock).unwrap();
    assert_eq!(prep_outcome.outcome, UpgradeOutcomeKind::PreparationFailed);
    assert_eq!(state.current_release.version, "0.1.0");
    assert!(state.pending_upgrade.is_none());

    struct TestWallClock(Instant);
    impl lody_app::ClockPort for TestWallClock {
        #[allow(clippy::disallowed_methods)]
        fn now_epoch_ms(&self) -> lody_app::EpochMs {
            lody_app::EpochMs(1_700_000_000_000)
        }
        #[allow(clippy::disallowed_methods)]
        fn now_monotonic_ms(&self) -> lody_app::MonotonicMs {
            lody_app::MonotonicMs(u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX))
        }
        fn now_iso_utc(&self) -> String {
            "2026-01-01T00:00:00Z".to_string()
        }
    }
    #[allow(clippy::disallowed_methods)]
    let real_clock = TestWallClock(Instant::now());

    let bad_op = PendingUpgradeOp {
        operation_id: "upg_bad_exit".to_string(),
        candidate: ReleaseSpec {
            version: "0.2.0-crash".to_string(),
            executable_path: bad_bin,
            sha256_hex: bad_sha,
        },
        switch_policy: SwitchPolicy::Immediate,
    };
    let rollback_outcome =
        execute_managed_upgrade_step(&cfg, &mut state, &mut child, bad_op, &real_clock).unwrap();
    if let Some(mut c) = child.take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    assert!(matches!(
        rollback_outcome.outcome,
        UpgradeOutcomeKind::RolledBack | UpgradeOutcomeKind::RollbackFailed
    ));
    assert_eq!(state.current_release.version, "0.1.0");
    let reloaded = load_runner_state(&data_dir).unwrap().unwrap();
    assert!(reloaded.pending_upgrade.is_none());
    assert_eq!(reloaded.current_release.version, "0.1.0");
    assert_eq!(reloaded.last_outcome.unwrap().operation_id, "upg_bad_exit");
}

#[path = "assumptions/mcp_dispatcher.rs"]
mod mcp_dispatcher;

#[cfg(unix)]
#[test]
fn live_daemon_status_and_doctor_authenticate_with_local_token_and_reject_unauth_healthz() {
    use lody_entry::{OneShotAction, try_execute_via_live_daemon};

    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d");
    let home_dir = sandbox.path().join("h");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let restore_out = Command::new(&lody_bin)
        .args([
            "machine",
            "restore-id",
            "machine-status-token-test",
            "--json",
        ])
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
    let token = meta
        .token
        .as_deref()
        .expect("daemon.json must publish IPC token");

    // 1. In-process `try_execute_via_live_daemon(..., Status)` loads token and gets 200 OK.
    let via_entry = try_execute_via_live_daemon(&data_dir, &OneShotAction::Status)
        .expect("live daemon detected")
        .expect("status succeeds with token");
    let via_entry_json: Value = serde_json::from_str(&via_entry).expect("valid status json");
    assert_eq!(via_entry_json["ok"], true);
    assert_eq!(via_entry_json["machineId"], "machine-status-token-test");

    // 2. Real `lody status` CLI command returns 200 OK JSON cleanly.
    let status_out = Command::new(&lody_bin)
        .arg("status")
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run lody status");
    assert!(
        status_out.status.success(),
        "lody status failed: {:?} stderr={}",
        status_out.status,
        String::from_utf8_lossy(&status_out.stderr)
    );
    let status_json: Value =
        serde_json::from_slice(&status_out.stdout).expect("lody status stdout must be JSON");
    assert_eq!(status_json["ok"], true);
    assert_eq!(status_json["machineId"], "machine-status-token-test");

    // 3. `lody doctor --daemon --json` loads local daemon.json token and reports online + snapshot.
    let doctor_out = Command::new(&lody_bin)
        .args(["doctor", "--daemon", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .env_remove("LODY_APP_SERVER_SOCKET")
        .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
        .env_remove("LODY_APP_SERVER_HOST_SECRET")
        .output()
        .expect("run lody doctor --daemon --json");
    assert!(
        doctor_out.status.success(),
        "lody doctor failed: {:?} stderr={}",
        doctor_out.status,
        String::from_utf8_lossy(&doctor_out.stderr)
    );
    let doctor_stdout = String::from_utf8(doctor_out.stdout).expect("doctor utf8");
    assert!(
        !doctor_stdout.contains(token),
        "doctor output must never leak IPC token"
    );
    let doctor_json: Value = serde_json::from_str(&doctor_stdout).expect("doctor json");
    assert_eq!(doctor_json["status"], "online");
    assert_eq!(doctor_json["endpoint"]["reachable"], true);
    assert_eq!(doctor_json["snapshotStatus"], "ok");
    assert_eq!(doctor_json["snapshot"]["healthz"]["ok"], true);

    // 4. Fail-closed: `/healthz` without token or with wrong token returns 401 local_ipc_unauthorized.
    for bad_token in [None, Some("wrong-ipc-token")] {
        let (code, body) = send_unix_http(
            Path::new(&meta.socket_path),
            "GET",
            "/healthz",
            bad_token,
            None,
        )
        .expect("send unauth healthz");
        assert_eq!(code, 401, "expected 401 for {bad_token:?}, got {body}");
        let err_json: Value = serde_json::from_str(&body).expect("parse 401 body");
        assert_eq!(err_json["ok"], false);
        assert_eq!(err_json["error"], "local_ipc_unauthorized");
    }

    // 5. Real `/workspace-bundle` export -> ZIP64 -> dryRun -> cross-workspace import over Unix IPC.
    let bundle_path = sandbox.path().join("live-export.lodybundle");
    let export_body = json!({
        "operation": "export",
        "machineId": "machine-status-token-test",
        "workspaceId": "local",
        "out": bundle_path.to_string_lossy(),
    });
    let (code, body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/workspace-bundle",
        Some(token),
        Some(&export_body),
    )
    .expect("export bundle over control ipc");
    assert_eq!(code, 200, "export failed: {body}");
    let export_json: Value = serde_json::from_str(&body).expect("export json");
    assert_eq!(export_json["ok"], true, "export response: {body}");
    assert!(
        fs::read(&bundle_path)
            .expect("read exported bundle")
            .starts_with(b"PK\x03\x04"),
        "exported bundle must be a ZIP archive"
    );

    // Only owners and admins may import, and the daemon reads the role from its cached catalog.
    let catalog_path = data_dir.join("workspace-catalog.json");
    let mut catalog: Value = fs::read_to_string(&catalog_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| json!({ "workspaces": [] }));
    catalog["workspaces"]
        .as_array_mut()
        .expect("catalog workspaces")
        .push(json!({ "workspaceId": "ws-target", "role": "admin" }));
    fs::write(&catalog_path, catalog.to_string()).expect("seed workspace catalog");

    let dry_body = json!({
        "operation": "import",
        "machineId": "machine-status-token-test",
        "workspaceId": "ws-target",
        "file": bundle_path.to_string_lossy(),
        "dryRun": true,
    });
    let (code, body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/workspace-bundle",
        Some(token),
        Some(&dry_body),
    )
    .expect("dryRun import over control ipc");
    assert_eq!(code, 200, "dryRun failed: {body}");
    let dry_json: Value = serde_json::from_str(&body).expect("dry json");
    assert_eq!(dry_json["ok"], true, "dryRun response: {body}");
    assert_eq!(dry_json["result"]["plan"]["sourceWorkspaceId"], "local");
    assert_eq!(dry_json["result"]["plan"]["targetWorkspaceId"], "ws-target");
    assert!(dry_json["result"]["result"].is_null());

    let apply_body = json!({
        "operation": "import",
        "machineId": "machine-status-token-test",
        "workspaceId": "ws-target",
        "file": bundle_path.to_string_lossy(),
        "dryRun": false,
    });
    let (code, body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/workspace-bundle",
        Some(token),
        Some(&apply_body),
    )
    .expect("apply import over control ipc");
    assert_eq!(code, 200, "apply failed: {body}");
    let apply_json: Value = serde_json::from_str(&body).expect("apply json");
    assert_eq!(apply_json["ok"], true, "apply response: {body}");
    assert!(
        apply_json["result"]["result"]["imported"]
            .as_u64()
            .unwrap_or(0)
            >= 1
    );
}

#[cfg(unix)]
#[test]
fn live_daemon_machine_rpc_status_steer_and_local_project_control_parity_and_guards() {
    use lody_entry::{
        PendingUpgradeOp, ReleaseSpec, RunnerStateRecord, SwitchPolicy, UpgradeOutcomeKind,
        UpgradeOutcomeRecord, save_runner_state,
    };

    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-mrpc");
    let home_dir = sandbox.path().join("h-mrpc");
    let project_dir = home_dir.join("repo-sample");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&project_dir).unwrap();
    fs::write(project_dir.join("README.md"), "hello machine-rpc\n").unwrap();
    let git_init = Command::new("git")
        .args(["init", "-b", "main"])
        .current_dir(&project_dir)
        .output()
        .expect("git init");
    assert!(git_init.status.success(), "{git_init:?}");
    for args in [
        vec!["config", "user.email", "test@lody.ai"],
        vec!["config", "user.name", "Lody Test"],
        vec!["add", "README.md"],
        vec!["commit", "-m", "initial commit"],
    ] {
        let out = Command::new("git")
            .args(&args)
            .current_dir(&project_dir)
            .output()
            .expect("git setup");
        assert!(out.status.success(), "{args:?}: {out:?}");
    }

    let fixed_machine_id = "machine-rpc-parity-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let event_log = sandbox.path().join("mrpc-acp-events.jsonl");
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

    // 1. Auth, machineId, and unimplemented method guards on /machine-rpc.
    let (unauth_code, unauth_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        Some("wrong-token"),
        Some(&json!({
            "method": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {}
        })),
    )
    .unwrap();
    assert_eq!(unauth_code, 401, "{unauth_body}");

    let (mismatch_code, mismatch_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/status",
            "machineId": "other-machine",
            "workspaceId": "local",
            "params": {}
        })),
    )
    .unwrap();
    assert_eq!(mismatch_code, 403, "{mismatch_body}");
    let mismatch_json: Value = serde_json::from_str(&mismatch_body).unwrap();
    assert_eq!(mismatch_json["ok"], false);
    assert_eq!(mismatch_json["code"], "machine_id_mismatch");

    for unsupported in [
        "machine/upgrade",
        "machine/restart",
        "session/preview-create",
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": unsupported,
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": {}
            })),
        )
        .unwrap();
        assert_eq!(
            code, 400,
            "{unsupported} must honestly fail instead of faking success: {body}"
        );
    }

    // 2. machine/status returns real host resources, optional disk, honest lifecycle, and runner-state daemonUpdate.
    let (status_code, status_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {}
        })),
    )
    .unwrap();
    assert_eq!(status_code, 200, "{status_body}");
    let status_json: Value = serde_json::from_str(&status_body).unwrap();
    assert_eq!(status_json["ok"], true);
    let base_res = &status_json["result"];
    assert_eq!(base_res["type"], "machine/status_response");
    assert_eq!(base_res["machineId"], fixed_machine_id);
    assert_eq!(base_res["success"], true);
    assert!(base_res["resources"]["totalMemoryGB"].as_f64().unwrap() > 0.0);
    assert!(base_res["resources"]["totalCpus"].as_u64().unwrap() >= 1);
    assert_eq!(base_res["lifecycle"]["launchMode"], "daemon");
    assert_eq!(base_res["lifecycle"]["canRemoteRestart"], true);
    assert_eq!(base_res["lifecycle"]["canRemoteUpgrade"], false);
    assert_eq!(base_res["lifecycle"]["reason"], "unsupported_install");
    assert!(base_res.get("disk").is_none());
    assert!(base_res.get("daemonUpdate").is_none());

    let (full_code, full_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "includeDisk": true,
                "includeDaemonUpdate": true
            }
        })),
    )
    .unwrap();
    assert_eq!(full_code, 200, "{full_body}");
    let full_json: Value = serde_json::from_str(&full_body).unwrap();
    let full_res = &full_json["result"];
    assert!(full_res["disk"]["totalGB"].as_f64().unwrap() > 0.0);
    assert!(full_res["disk"]["usedPercent"].as_f64().unwrap() <= 100.0);
    assert!(
        full_res.get("daemonUpdate").is_none(),
        "/machine-rpc machine/status must omit daemonUpdate like TS dispatchLocalMachineRpc: {full_body}"
    );

    // Persist a runner state with an unconfirmed version mismatch and verify both /machine-rpc and /session-control report it.
    save_runner_state(
        &data_dir,
        &RunnerStateRecord {
            current_release: ReleaseSpec {
                version: "0.0.1-prev".to_string(),
                executable_path: lody_bin.clone(),
                sha256_hex: "0".repeat(64),
            },
            last_healthy_release: Some(ReleaseSpec {
                version: "0.0.1-prev".to_string(),
                executable_path: lody_bin.clone(),
                sha256_hex: "0".repeat(64),
            }),
            pending_upgrade: Some(PendingUpgradeOp {
                operation_id: "upg-req-1".to_string(),
                candidate: ReleaseSpec {
                    version: "9.9.9-next".to_string(),
                    executable_path: lody_bin.clone(),
                    sha256_hex: "0".repeat(64),
                },
                switch_policy: SwitchPolicy::WhenIdle,
            }),
            last_outcome: Some(UpgradeOutcomeRecord {
                operation_id: "upg-req-0".to_string(),
                outcome: UpgradeOutcomeKind::Applied,
                running_version: "0.0.2-old".to_string(),
                reason: None,
                recorded_at_ms: 1_760_000_000_000,
            }),
            supervisor_pid: None,
            paired_workspace: None,
            release_state: None,
        },
    )
    .unwrap();

    let (sc_status_code, sc_status_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "includeDisk": true,
            "includeDaemonUpdate": true
        })),
    )
    .unwrap();
    assert_eq!(sc_status_code, 200, "{sc_status_body}");
    let sc_status_json: Value = serde_json::from_str(&sc_status_body).unwrap();
    let sc_res = &sc_status_json["responses"][0];
    assert_eq!(sc_res["type"], "machine/status_response");
    assert_eq!(sc_res["daemonUpdate"]["requestId"], "upg-req-1");
    assert_eq!(sc_res["daemonUpdate"]["phase"], "preparing");
    assert_eq!(sc_res["daemonUpdate"]["targetVersion"], "9.9.9-next");
    assert_eq!(sc_res["daemonUpdate"]["previousVersion"], "0.0.1-prev");
    assert!(sc_res["disk"]["totalGB"].as_f64().unwrap() > 0.0);

    // Even when runner state is persisted, /machine-rpc omits daemonUpdate (matching TS) without affecting /session-control.
    let (mr_after_code, mr_after_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "includeDisk": true,
                "includeDaemonUpdate": true
            }
        })),
    )
    .unwrap();
    assert_eq!(mr_after_code, 200, "{mr_after_body}");
    let mr_after_json: Value = serde_json::from_str(&mr_after_body).unwrap();
    assert!(
        mr_after_json["result"].get("daemonUpdate").is_none(),
        "/machine-rpc must continue omitting daemonUpdate after runner state save: {mr_after_body}"
    );

    let (bad_flag_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "includeDisk": "yes" }
        })),
    )
    .unwrap();
    assert_eq!(bad_flag_code, 400);

    // 3. local-project/control and sibling encrypted-ingress-only methods over unencrypted
    // /machine-rpc validate params and return HTTP 200 `{ ok: false, error: "e2ee_feature_unavailable" }`
    // matching TS `dispatchLocalMachineRpc`, without mutating local project state.
    let (missing_req_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/control",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {}
        })),
    )
    .unwrap();
    assert_eq!(missing_req_code, 400);

    let (owner_forbidden_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/control",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "sess-agent-1",
            "params": {
                "request": {
                    "type": "local-project/list",
                    "machineId": fixed_machine_id
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(owner_forbidden_code, 403);

    for (method, params) in [
        (
            "local-project/control",
            json!({
                "request": {
                    "type": "local-project/add",
                    "machineId": fixed_machine_id,
                    "workspaceId": "local",
                    "rootPath": project_dir
                }
            }),
        ),
        (
            "machine/acp-binary-install",
            json!({ "agentType": "claude" }),
        ),
        (
            "machine/provider-rate-limits-refresh",
            json!({ "configId": "cfg-1" }),
        ),
        (
            "session/withdraw-input",
            json!({
                "sessionId": "s-1",
                "userTurnId": "t-1",
                "requesterSessionId": "s-parent",
                "userId": "u-test"
            }),
        ),
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": method,
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": params
            })),
        )
        .unwrap();
        assert_eq!(code, 200, "{method} body={body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], false, "{method} body={body}");
        assert_eq!(
            parsed["error"], "e2ee_feature_unavailable",
            "{method} body={body}"
        );
    }

    // Verify /machine-rpc local-project/control did NOT register `project_dir`, while /project-control still works.
    let (list_code, list_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/list",
            "machineId": fixed_machine_id,
            "workspaceId": "local"
        })),
    )
    .unwrap();
    assert_eq!(list_code, 200, "{list_body}");
    let list_json: Value = serde_json::from_str(&list_body).unwrap();
    let projects_before = list_json["result"]["workspaces"][0]["projects"]
        .as_array()
        .unwrap();
    assert!(
        projects_before.is_empty(),
        "local-project/control over /machine-rpc must not mutate project catalog: {list_body}"
    );

    let (add_code, add_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/add",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "rootPath": project_dir
        })),
    )
    .unwrap();
    assert_eq!(add_code, 200, "{add_body}");
    let add_json: Value = serde_json::from_str(&add_body).unwrap();
    assert_eq!(add_json["ok"], true);
    let local_project_id = add_json["result"]["localProjectId"]
        .as_str()
        .unwrap()
        .to_string();
    let (read_code, read_body) = send_unix_http(
        control_sock,
        "POST",
        "/project-control",
        tok,
        Some(&json!({
            "type": "local-project/read-file",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "localProjectId": local_project_id,
            "relativePath": "README.md"
        })),
    )
    .unwrap();
    assert_eq!(read_code, 200, "{read_body}");
    let read_json: Value = serde_json::from_str(&read_body).unwrap();
    assert_eq!(read_json["ok"], true);
    assert_eq!(read_json["result"]["content"], "hello machine-rpc\n");

    // 3b. Read real daemon local_user_id from /state and exercise local-project/{git-state,list-branches}, sorbet/*, machine/agent-config.
    let (state_code, state_body) =
        send_unix_http(Path::new(&meta.socket_path), "GET", "/state", tok, None).unwrap();
    assert_eq!(state_code, 200, "{state_body}");
    let daemon_user_id = serde_json::from_str::<Value>(&state_body).unwrap()["userId"]
        .as_str()
        .unwrap()
        .to_string();

    for (method, params) in [
        (
            "sorbet/credentials-logout",
            json!({ "configId": "cfg-1", "providerId": "p" }),
        ),
        ("sorbet/providers-list", json!({ "configId": "cfg-1" })),
    ] {
        let (owner_forbid_code, _) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": method,
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": "sess-agent-1",
                "params": params
            })),
        )
        .unwrap();
        assert_eq!(owner_forbid_code, 403, "{method}");

        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": method,
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": params
            })),
        )
        .unwrap();
        assert_eq!(code, 200, "{method}: {body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(
            v["error"], "Sorbet credentials configuration unavailable",
            "{method}"
        );
    }

    let (ac_missing_ex_code, ac_missing_ex_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "action": "prepare" }
        })),
    )
    .unwrap();
    assert_eq!(ac_missing_ex_code, 400, "{ac_missing_ex_body}");
    let ac_missing_ex_json: Value = serde_json::from_str(&ac_missing_ex_body).unwrap();
    assert_eq!(ac_missing_ex_json["ok"], false);
    assert_eq!(ac_missing_ex_json["code"], "invalid_input");
    assert_eq!(
        ac_missing_ex_json["error"],
        "params.exchangeId must be a UUID string"
    );

    let (ac_prep_code, ac_prep_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "action": "prepare",
                "exchangeId": "00000000-0000-4000-8000-000000000099"
            }
        })),
    )
    .unwrap();
    assert_eq!(ac_prep_code, 200, "{ac_prep_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&ac_prep_body).unwrap()["error"],
        "e2ee_feature_unavailable"
    );

    let (ac_exec_code, ac_exec_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "action": "execute",
                "exchangeId": "00000000-0000-4000-8000-000000000099",
                "operationEnvelope": {
                    "type": "rpc-secret-envelope-v2",
                    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
                    "keyId": "k1",
                    "sealed": "A".repeat(1579)
                },
                "responseKey": {
                    "type": "rpc-secret-public-key-v2",
                    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
                    "keyId": "k1",
                    "publicKey": "A".repeat(1622)
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(ac_exec_code, 200, "{ac_exec_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&ac_exec_body).unwrap()["error"],
        "e2ee_feature_unavailable"
    );

    let (ac_bad_code, ac_bad_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "action": "export" }
        })),
    )
    .unwrap();
    assert_eq!(ac_bad_code, 400, "{ac_bad_body}");
    let ac_bad_json: Value = serde_json::from_str(&ac_bad_body).unwrap();
    assert_eq!(ac_bad_json["ok"], false);
    assert_eq!(ac_bad_json["code"], "invalid_input");
    assert_eq!(
        ac_bad_json["error"],
        "unsupported machine/agent-config action 'export'"
    );

    let (git_owner_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/git-state",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "sess-agent-1",
            "params": {
                "localProjectId": local_project_id,
                "requestedByUserId": daemon_user_id
            }
        })),
    )
    .unwrap();
    assert_eq!(git_owner_code, 403);

    let (git_denied_code, git_denied_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/git-state",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "localProjectId": local_project_id,
                "requestedByUserId": "someone-else"
            }
        })),
    )
    .unwrap();
    assert_eq!(git_denied_code, 200, "{git_denied_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&git_denied_body).unwrap()["result"]["error"],
        "access_denied"
    );

    let (git_missing_code, git_missing_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/list-branches",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "localProjectId": "nonexistent-project",
                "requestedByUserId": daemon_user_id
            }
        })),
    )
    .unwrap();
    assert_eq!(git_missing_code, 200, "{git_missing_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&git_missing_body).unwrap()["result"]["error"],
        "local_project_not_found"
    );

    let (git_ok_code, git_ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/git-state",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "localProjectId": local_project_id,
                "requestedByUserId": daemon_user_id,
                "rootPath": "/etc/passwd"
            }
        })),
    )
    .unwrap();
    assert_eq!(git_ok_code, 200, "{git_ok_body}");
    let git_ok_json: Value = serde_json::from_str(&git_ok_body).unwrap();
    assert_eq!(git_ok_json["result"]["success"], true);
    assert_eq!(git_ok_json["result"]["state"]["git"], true);
    assert_eq!(git_ok_json["result"]["state"]["currentBranch"], "main");
    assert!(git_ok_json["result"].get("rootPath").is_none());

    let (br_ok_code, br_ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "local-project/list-branches",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "localProjectId": local_project_id,
                "requestedByUserId": daemon_user_id,
                "limit": 10
            }
        })),
    )
    .unwrap();
    assert_eq!(br_ok_code, 200, "{br_ok_body}");
    let br_ok_json: Value = serde_json::from_str(&br_ok_body).unwrap();
    assert_eq!(br_ok_json["result"]["success"], true);
    assert_eq!(br_ok_json["result"]["result"]["git"], true);
    assert_eq!(br_ok_json["result"]["result"]["currentBranch"], "main");

    // 4. session/steer over /machine-rpc uses shared /session-control logic (apply, refuse, no-active-turn on idle & missing session, 403).
    for (route, req) in [
        (
            "/machine-rpc",
            json!({
                "method": "session/steer",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": {
                    "sessionId": "nonexistent-steer-sess",
                    "expectedTurnId": "turn-0",
                    "userTurnId": "t-missing",
                    "userId": "u-test",
                    "timestamp": "2026-01-01T00:00:00.000Z",
                    "inputConfig": { "prompt": "hi" }
                }
            }),
        ),
        (
            "/session-control",
            json!({
                "type": "session/steer",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "sessionId": "nonexistent-steer-sess",
                "userTurnId": "t-missing",
                "userId": "u-test",
                "inputConfig": { "prompt": "hi" }
            }),
        ),
    ] {
        let (code, body) = send_unix_http(control_sock, "POST", route, tok, Some(&req)).unwrap();
        assert_eq!(
            code, 200,
            "no-active-turn session on {route} must return 200: {body}"
        );
        let parsed: Value = serde_json::from_str(&body).unwrap();
        let res = if route == "/machine-rpc" {
            assert_eq!(parsed["ok"], true, "{body}");
            &parsed["result"]
        } else {
            assert_eq!(parsed["ok"], true, "{body}");
            &parsed["responses"][0]
        };
        assert_eq!(res["type"], "session/steer_response", "{body}");
        assert_eq!(res["applied"], false, "{body}");
        assert_eq!(res["disposition"], "no-active-turn", "{body}");
    }

    let (spoof_steer_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/steer",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "sess-a",
            "params": {
                "sessionId": "sess-b",
                "userTurnId": "t-spoof",
                "inputConfig": { "prompt": "hi" }
            }
        })),
    )
    .unwrap();
    assert_eq!(spoof_steer_code, 403);

    let barrier_dir = sandbox.path().join("steer-barrier");
    fs::create_dir_all(&barrier_dir).unwrap();
    let steer_sid = "steer-parity-sess-1";
    let (create_code, create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": steer_sid,
            "userTurnId": "turn-hold-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let entered_path = barrier_dir.join("entered");
    let hold_deadline = Instant::now() + Duration::from_secs(10);
    while !entered_path.exists() {
        assert!(
            Instant::now() < hold_deadline,
            "scripted ACP did not enter HOLD barrier"
        );
        std::thread::yield_now();
    }

    // 4b. Inspect active invocation context & session/call-tool & preview-status/revoke during real live held turn.
    let (idle_inv_code, idle_inv_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": "nonexistent-invocation-sess" }
        })),
    )
    .unwrap();
    assert_eq!(idle_inv_code, 200, "{idle_inv_body}");
    let idle_inv_json: Value = serde_json::from_str(&idle_inv_body).unwrap();
    assert_eq!(
        idle_inv_json["result"]["type"],
        "session/active-invocation-context"
    );
    assert_eq!(idle_inv_json["result"]["active"], false);

    let (wild_inv_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "*",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(wild_inv_code, 400);

    let (other_ws_inv_code, other_ws_inv_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "other-ws",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(other_ws_inv_code, 200, "{other_ws_inv_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&other_ws_inv_body).unwrap()["result"]["active"],
        false
    );

    let (owner_inv_forbid, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "other-sess",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(owner_inv_forbid, 403);

    let (live_inv_code, live_inv_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": steer_sid,
            "params": {
                "sessionId": steer_sid,
                "userId": "spoofed-request-user"
            }
        })),
    )
    .unwrap();
    assert_eq!(live_inv_code, 200, "{live_inv_body}");
    let live_inv_json: Value = serde_json::from_str(&live_inv_body).unwrap();
    let live_inv = &live_inv_json["result"];
    assert_eq!(live_inv["type"], "session/active-invocation-context");
    assert_eq!(live_inv["sessionId"], steer_sid);
    assert_eq!(live_inv["active"], true);
    assert_eq!(live_inv["sourceTurnId"], "turn-hold-1");
    assert!(
        !live_inv["requesterUserId"]
            .as_str()
            .unwrap_or("")
            .is_empty()
    );
    assert_ne!(live_inv["requesterUserId"], "spoofed-request-user");
    assert!(live_inv.get("sender").is_none());
    assert!(live_inv["inputConfig"].is_object());
    assert!(live_inv["inputConfig"].get("customAcp").is_none());
    assert!(live_inv["inputConfig"].get("env").is_none());
    assert!(live_inv["inputConfig"].get("command").is_none());
    assert!(live_inv["inputConfig"].get("prompt").is_none());

    // session/call-tool: requires matching ownerSessionId, rejects unknown tools, executes during live turn.
    let (tool_missing_owner, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": steer_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(tool_missing_owner, 403);

    let (tool_unknown, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": steer_sid,
            "params": { "sessionId": steer_sid, "name": "lody_does_not_exist", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(tool_unknown, 400);

    let (tool_ok_code, tool_ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": steer_sid,
            "params": {
                "sessionId": steer_sid,
                "name": "lody_session_list",
                "arguments": {}
            }
        })),
    )
    .unwrap();
    assert_eq!(tool_ok_code, 200, "{tool_ok_body}");
    let tool_ok_json: Value = serde_json::from_str(&tool_ok_body).unwrap();
    assert_eq!(tool_ok_json["result"]["type"], "session/tool-result");
    assert_eq!(tool_ok_json["result"]["content"][0]["type"], "text");

    // session/preview-status & session/preview-revoke checks (including session_not_found and stopProcess honesty).
    let (prev_missing_code, prev_missing_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": "missing-preview-sess" }
        })),
    )
    .unwrap();
    assert_eq!(prev_missing_code, 200, "{prev_missing_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&prev_missing_body).unwrap()["result"]["error"],
        "session_not_found"
    );

    let (rep_code, rep_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/preview-candidate-report",
            "workspaceId": "local",
            "sessionId": steer_sid,
            "target": { "protocol": "http", "host": "127.0.0.1", "port": 4321 }
        })),
    )
    .unwrap();
    assert_eq!(rep_code, 200, "{rep_body}");

    let (prev_status_code, prev_status_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(prev_status_code, 200, "{prev_status_body}");
    let prev_status_json: Value = serde_json::from_str(&prev_status_body).unwrap();
    assert_eq!(prev_status_json["result"]["success"], true);
    assert_eq!(
        prev_status_json["result"]["connection"]["target"]["port"],
        4321
    );

    let (rev_stop_code, rev_stop_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-revoke",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "sessionId": steer_sid,
                "requestedByUserId": daemon_user_id,
                "stopProcess": true
            }
        })),
    )
    .unwrap();
    assert_eq!(rev_stop_code, 200, "{rev_stop_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&rev_stop_body).unwrap()["result"]["error"],
        "stop_process_unsupported"
    );

    let (rev_forbid_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-revoke",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "sessionId": steer_sid,
                "requestedByUserId": "wrong-user"
            }
        })),
    )
    .unwrap();
    assert_eq!(rev_forbid_code, 403);

    let (rev_ok_code, rev_ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-revoke",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "sessionId": steer_sid,
                "requestedByUserId": daemon_user_id
            }
        })),
    )
    .unwrap();
    assert_eq!(rev_ok_code, 200, "{rev_ok_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&rev_ok_body).unwrap()["result"]["success"],
        true
    );

    let (prev_cleared_code, prev_cleared_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/preview-status",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(prev_cleared_code, 200, "{prev_cleared_body}");
    assert!(
        serde_json::from_str::<Value>(&prev_cleared_body).unwrap()["result"]
            .get("connection")
            .is_none()
    );

    let (steer_ok_code, steer_ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/steer",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "sessionId": steer_sid,
                "userTurnId": "steer-rpc-1",
                "userId": "u-rpc",
                "inputConfig": {
                    "inputBlocks": [{ "type": "text", "text": "steer via inputBlocks" }]
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(steer_ok_code, 200, "{steer_ok_body}");
    let steer_ok_json: Value = serde_json::from_str(&steer_ok_body).unwrap();
    assert_eq!(steer_ok_json["ok"], true);
    assert_eq!(steer_ok_json["result"]["type"], "session/steer_response");
    assert_eq!(steer_ok_json["result"]["sessionId"], steer_sid);
    assert_eq!(steer_ok_json["result"]["userTurnId"], "steer-rpc-1");
    assert_eq!(steer_ok_json["result"]["applied"], true);
    assert_eq!(steer_ok_json["result"]["disposition"], "applied");

    let (steer_refuse_code, steer_refuse_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/steer",
            "workspaceId": "local",
            "sessionId": steer_sid,
            "userTurnId": "steer-sc-refuse",
            "inputConfig": { "prompt": "[SCRIPTED:STEER_REFUSE]" }
        })),
    )
    .unwrap();
    assert_eq!(steer_refuse_code, 200, "{steer_refuse_body}");
    let steer_refuse_json: Value = serde_json::from_str(&steer_refuse_body).unwrap();
    assert_eq!(steer_refuse_json["responses"][0]["applied"], false);
    assert_eq!(
        steer_refuse_json["responses"][0]["disposition"],
        "no-active-turn"
    );

    // Release the HOLD barrier. Because `steer-sc-refuse` returned `no-active-turn` (`NotApplied`), the kernel
    // admitted it into the inbox as a follow-up turn; wait for both turns (`steer-rpc-1` and
    // `steer-sc-refuse`) to finish in `event_log` and `session/history` before testing idle rejection.
    fs::write(barrier_dir.join("release"), "done").unwrap();
    let idle_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let prompt_ends = fs::read_to_string(&event_log)
            .ok()
            .map(|raw| {
                raw.lines()
                    .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                    .filter(|e| e.get("event").and_then(Value::as_str) == Some("prompt-end"))
                    .count()
            })
            .unwrap_or(0);
        let refuse_handled = if prompt_ends >= 2 {
            let (hist_code, hist_body) = send_unix_http(
                control_sock,
                "POST",
                "/session-control",
                tok,
                Some(&json!({
                    "type": "session/history",
                    "workspaceId": "local",
                    "sessionId": steer_sid,
                })),
            )
            .unwrap();
            hist_code == 200
                && serde_json::from_str::<Value>(&hist_body)
                    .ok()
                    .and_then(|v| {
                        v["responses"][0]["items"].as_array().map(|items| {
                            items.iter().any(|item| {
                                item["id"] == "steer-sc-refuse" && item["status"] == "handled"
                            })
                        })
                    })
                    .unwrap_or(false)
        } else {
            false
        };
        if refuse_handled {
            break;
        }
        assert!(
            Instant::now() < idle_deadline,
            "session did not finish held and queued steer turns"
        );
        std::thread::yield_now();
    }

    let (rpc_idle_code, rpc_idle_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/steer",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": {
                "sessionId": steer_sid,
                "userTurnId": "steer-rpc-idle",
                "inputConfig": { "prompt": "idle steer" }
            }
        })),
    )
    .unwrap();
    assert_eq!(rpc_idle_code, 200, "{rpc_idle_body}");
    let rpc_idle_json: Value = serde_json::from_str(&rpc_idle_body).unwrap();
    assert_eq!(rpc_idle_json["result"]["applied"], false);
    assert_eq!(rpc_idle_json["result"]["disposition"], "no-active-turn");

    let (sc_idle_code, sc_idle_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/steer",
            "workspaceId": "local",
            "sessionId": steer_sid,
            "userTurnId": "steer-sc-idle",
            "inputConfig": { "prompt": "idle steer" }
        })),
    )
    .unwrap();
    assert_eq!(sc_idle_code, 200, "{sc_idle_body}");
    let sc_idle_json: Value = serde_json::from_str(&sc_idle_body).unwrap();
    assert_eq!(sc_idle_json["responses"][0]["applied"], false);
    assert_eq!(
        sc_idle_json["responses"][0]["disposition"],
        "no-active-turn"
    );

    // Verify dispatch-turn propagates sanitized inputConfig and session/cancel clears active invocation.
    let cancel_barrier = sandbox.path().join("cancel-inv-barrier");
    fs::create_dir_all(&cancel_barrier).unwrap();
    let inv_sid = "dispatch-inv-sess-1";
    let (dc_code, dc_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": inv_sid,
            "userTurnId": "turn-disp-hold-1",
            "userId": daemon_user_id,
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "modelId": "sonnet",
                "modeId": "code",
                "mcpServerIds": ["docs"],
                "prompt": format!("[SCRIPTED:HOLD:{}]", cancel_barrier.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(dc_code, 200, "{dc_body}");
    let inv_entered = cancel_barrier.join("entered");
    let inv_deadline = Instant::now() + Duration::from_secs(10);
    while !inv_entered.exists() {
        assert!(
            Instant::now() < inv_deadline,
            "dispatch inv session did not hold"
        );
        std::thread::yield_now();
    }
    let (di_code, di_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": inv_sid }
        })),
    )
    .unwrap();
    assert_eq!(di_code, 200, "{di_body}");
    let di_json: Value = serde_json::from_str(&di_body).unwrap();
    assert_eq!(di_json["result"]["active"], true);
    assert_eq!(di_json["result"]["requesterUserId"], daemon_user_id);
    assert_eq!(di_json["result"]["sourceTurnId"], "turn-disp-hold-1");
    assert_eq!(
        di_json["result"]["inputConfig"]["mcpServerIds"],
        json!(["docs"])
    );
    assert!(di_json["result"]["inputConfig"].get("customAcp").is_none());

    let (cancel_code, cancel_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/cancel",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": inv_sid }
        })),
    )
    .unwrap();
    assert_eq!(cancel_code, 200, "{cancel_body}");

    let (post_cancel_code, post_cancel_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": inv_sid }
        })),
    )
    .unwrap();
    assert_eq!(post_cancel_code, 200, "{post_cancel_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&post_cancel_body).unwrap()["result"]["active"],
        false
    );

    // Archive the session and verify active invocation is cleared and session/call-tool rejects cleanly.
    let (arch_code, arch_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/archive",
            "workspaceId": "local",
            "sessionId": steer_sid
        })),
    )
    .unwrap();
    assert_eq!(arch_code, 200, "{arch_body}");

    let (arch_inv_code, arch_inv_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "params": { "sessionId": steer_sid }
        })),
    )
    .unwrap();
    assert_eq!(arch_inv_code, 200, "{arch_inv_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&arch_inv_body).unwrap()["result"]["active"],
        false
    );

    let (tool_idle_code, tool_idle_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": steer_sid,
            "params": { "sessionId": steer_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(tool_idle_code, 403, "{tool_idle_body}");
}

#[cfg(unix)]
#[path = "assumptions/cold_start_supervisors.rs"]
mod cold_start_supervisors;

#[path = "assumptions/session_call_tool.rs"]
mod session_call_tool;

#[cfg(unix)]
#[test]
fn live_daemon_code_collab_machine_rpc_reads_session_workspace_and_enforces_boundaries() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("data");
    let home_dir = sandbox.path().join("home");
    let project_dir = sandbox.path().join("project");
    let outside_dir = sandbox.path().join("outside");
    let event_log = sandbox.path().join("acp-events.jsonl");

    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(home_dir.join("src")).unwrap();
    fs::write(
        home_dir.join("src/hello.ts"),
        "export const decoy = true;\n",
    )
    .unwrap();

    fs::create_dir_all(outside_dir.clone()).unwrap();
    fs::write(outside_dir.join("secret.txt"), "top secret\n").unwrap();

    fs::create_dir_all(project_dir.join("src")).unwrap();
    fs::create_dir_all(project_dir.join("ignored-dir")).unwrap();
    fs::create_dir_all(project_dir.join("node_modules/pkg")).unwrap();
    fs::create_dir_all(project_dir.join("bin")).unwrap();

    fs::write(
        project_dir.join(".gitignore"),
        "ignored.log\nignored-dir/\n",
    )
    .unwrap();
    fs::write(
        project_dir.join("src/hello.ts"),
        "export function greet() {\n  return 'hello';\n}\n",
    )
    .unwrap();
    fs::write(project_dir.join("src/alpha.ts"), "export const a = 1;\n").unwrap();
    fs::write(project_dir.join("src/zeta.ts"), "export const z = 2;\n").unwrap();
    fs::write(project_dir.join("ignored.log"), "should be ignored\n").unwrap();
    fs::write(project_dir.join("ignored-dir/untracked.txt"), "ignored\n").unwrap();
    fs::write(project_dir.join("ignored-dir/tracked.ts"), "tracked\n").unwrap();
    fs::write(project_dir.join("node_modules/pkg/index.js"), "ignored\n").unwrap();
    fs::write(project_dir.join("bin/blob.bin"), [0_u8, 1, 2, 0, 255]).unwrap();
    fs::write(project_dir.join("bad_utf8.txt"), [0xff_u8, 0xfe, 0x61]).unwrap();
    std::os::unix::fs::symlink(
        outside_dir.join("secret.txt"),
        project_dir.join("escape-link"),
    )
    .unwrap();

    for args in [
        &["init"][..],
        &["config", "user.email", "test@example.com"][..],
        &["config", "user.name", "Test User"][..],
        &["add", "src/hello.ts", ".gitignore"][..],
        &["add", "-f", "ignored-dir/tracked.ts"][..],
        &["commit", "-m", "init"][..],
    ] {
        let out = Command::new("git")
            .current_dir(&project_dir)
            .args(args)
            .output()
            .expect("git init fixture");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    let fixed_machine_id = "machine-code-collab-fixed";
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
        if let Some(m) = DaemonRunMetadata::read(&data_dir)
            && Path::new(&m.control_socket_path).exists()
        {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon metadata not ready");
        std::thread::sleep(Duration::from_millis(25));
    };
    let sock = Path::new(&meta.control_socket_path);
    let token = meta.token.as_deref();

    let (add_code, add_body) = send_unix_http(
        sock,
        "POST",
        "/project-control",
        token,
        Some(&json!({
            "type": "local-project/add",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "rootPath": project_dir
        })),
    )
    .unwrap();
    assert_eq!(add_code, 200, "{add_body}");
    let add_json: Value = serde_json::from_str(&add_body).unwrap();
    let local_project_id = add_json["result"]["localProjectId"]
        .as_str()
        .unwrap()
        .to_string();

    let sid = "cc-session-1";
    let (create_code, create_body) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": sid,
            "userTurnId": "turn-cc-1",
            "project": {
                "kind": "local",
                "localProjectId": local_project_id,
                "useWorktree": false
            },
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:REPLY:code-collab-ready]"
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let post_rpc_envelope = |auth: Option<&str>,
                             method: &str,
                             machine_id: &str,
                             owner_sid: Option<&str>,
                             params: Value| {
        let mut envelope = json!({
            "machineId": machine_id,
            "workspaceId": "local",
            "method": method,
            "params": params
        });
        if let Some(owner) = owner_sid {
            envelope
                .as_object_mut()
                .unwrap()
                .insert("ownerSessionId".to_string(), json!(owner));
        }
        send_unix_http(sock, "POST", "/machine-rpc", auth, Some(&envelope)).unwrap()
    };
    let post_rpc = |auth: Option<&str>, method: &str, machine_id: &str, params: Value| {
        post_rpc_envelope(auth, method, machine_id, Some(sid), params)
    };

    // 1. Happy paths on active local project session (ownerSessionId = sid).
    let (idx_code, idx_body) = post_rpc(
        token,
        "code-collab/get-file-index",
        fixed_machine_id,
        json!({ "sessionId": sid }),
    );
    assert_eq!(idx_code, 200, "{idx_body}");
    let idx_json: Value = serde_json::from_str(&idx_body).unwrap();
    assert_eq!(idx_json["ok"], true);
    assert_eq!(idx_json["result"]["status"], "ok");
    assert_eq!(idx_json["result"]["ownerSessionId"], sid);
    let idx_map = idx_json["result"]["fileIndex"].as_object().unwrap();
    assert!(idx_map.contains_key("src/hello.ts"), "{idx_json}");
    assert!(idx_map.contains_key("ignored-dir/tracked.ts"), "{idx_json}");
    assert!(!idx_map.contains_key("ignored.log"), "{idx_json}");
    assert!(
        !idx_map.contains_key("node_modules/pkg/index.js"),
        "{idx_json}"
    );

    let (list_code, list_body) = post_rpc(
        token,
        "code-collab/list-dir",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src" }),
    );
    assert_eq!(list_code, 200, "{list_body}");
    let list_json: Value = serde_json::from_str(&list_body).unwrap();
    assert_eq!(list_json["result"]["status"], "ok");
    let entries = list_json["result"]["entries"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .any(|e| e["name"] == "hello.ts" && e["kind"] == "file"),
        "{list_json}"
    );

    // Optional params may be omitted but an explicit `null` is rejected like TS Zod `.optional()`.
    for null_params in [
        json!({ "sessionId": sid, "path": "src", "rootId": null }),
        json!({ "sessionId": sid, "path": "src", "limit": null }),
        json!({ "sessionId": sid, "path": "src", "cursor": null }),
    ] {
        let (null_code, null_body) =
            post_rpc(token, "code-collab/list-dir", fixed_machine_id, null_params);
        assert_eq!(null_code, 400, "{null_body}");
    }

    // Pagination check on src/ (alpha.ts, hello.ts, zeta.ts).
    let (p1_code, p1_body) = post_rpc(
        token,
        "code-collab/list-dir",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src", "limit": 2 }),
    );
    assert_eq!(p1_code, 200, "{p1_body}");
    let p1_json: Value = serde_json::from_str(&p1_body).unwrap();
    assert_eq!(p1_json["result"]["truncated"], true);
    let cursor = p1_json["result"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    let (p2_code, p2_body) = post_rpc(
        token,
        "code-collab/list-dir",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src", "limit": 2, "cursor": cursor }),
    );
    assert_eq!(p2_code, 200, "{p2_body}");
    let p2_json: Value = serde_json::from_str(&p2_body).unwrap();
    assert_eq!(p2_json["result"]["truncated"], false);
    let mut paged_names: Vec<String> = p1_json["result"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .chain(p2_json["result"]["entries"].as_array().unwrap().iter())
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    paged_names.sort();
    assert_eq!(paged_names, vec!["alpha.ts", "hello.ts", "zeta.ts"]);

    let (search_code, search_body) = post_rpc(
        token,
        "code-collab/search-files",
        fixed_machine_id,
        json!({ "sessionId": sid, "query": "hello" }),
    );
    assert_eq!(search_code, 200, "{search_body}");
    let search_json: Value = serde_json::from_str(&search_body).unwrap();
    assert_eq!(search_json["result"]["status"], "ok");
    let found_paths = search_json["result"]["paths"].as_array().unwrap();
    assert!(
        found_paths.iter().any(|p| p == "src/hello.ts"),
        "{search_json}"
    );

    let (open_code, open_body) = post_rpc(
        token,
        "code-collab/open-text",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(open_code, 200, "{open_body}");
    let open_json: Value = serde_json::from_str(&open_body).unwrap();
    assert_eq!(open_json["result"]["status"], "ok");
    assert_eq!(open_json["result"]["path"], "src/hello.ts");
    assert_eq!(open_json["result"]["text"]["encoding"], "plain");
    assert_eq!(
        open_json["result"]["text"]["text"],
        "export function greet() {\n  return 'hello';\n}\n"
    );

    // 1a. Local /machine-rpc file routes: file/preview, file/resolve-local, file/list-dir.
    let (fp_code, fp_body) = post_rpc(
        token,
        "file/preview",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(fp_code, 200, "file/preview over /machine-rpc: {fp_body}");
    let fp_json: Value = serde_json::from_str(&fp_body).unwrap();
    assert_eq!(fp_json["ok"], true, "{fp_json}");
    assert_eq!(fp_json["result"]["status"], "ok", "{fp_json}");
    assert_eq!(fp_json["result"]["kind"], "text", "{fp_json}");
    assert_eq!(fp_json["result"]["path"], "src/hello.ts", "{fp_json}");
    assert_eq!(
        fp_json["result"]["content"]["text"],
        "export function greet() {\n  return 'hello';\n}\n"
    );

    let (fld_code, fld_body) = post_rpc(
        token,
        "file/list-dir",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": "src" }),
    );
    assert_eq!(fld_code, 200, "file/list-dir over /machine-rpc: {fld_body}");
    let fld_json: Value = serde_json::from_str(&fld_body).unwrap();
    assert_eq!(fld_json["ok"], true, "{fld_json}");
    assert_eq!(fld_json["result"]["status"], "ok", "{fld_json}");
    assert!(
        fld_json["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["name"] == "hello.ts" && e["type"] == "file"),
        "{fld_json}"
    );

    // file/resolve-local: internal file, external file, missing file, directory, and owner mismatch.
    let (res_in_code, res_in_body) = post_rpc(
        token,
        "file/resolve-local",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(
        res_in_code, 200,
        "file/resolve-local internal: {res_in_body}"
    );
    let res_in_json: Value = serde_json::from_str(&res_in_body).unwrap();
    assert_eq!(res_in_json["ok"], true, "{res_in_json}");
    assert_eq!(
        res_in_json["result"]["status"], "local-file",
        "{res_in_json}"
    );
    assert_eq!(
        res_in_json["result"]["path"], "src/hello.ts",
        "{res_in_json}"
    );
    assert_eq!(res_in_json["result"]["external"], false, "{res_in_json}");
    assert_eq!(
        res_in_json["result"]["absolutePath"].as_str().unwrap(),
        project_dir
            .join("src/hello.ts")
            .canonicalize()
            .unwrap()
            .to_string_lossy()
    );

    let ext_file = outside_dir.join("external-note.txt");
    fs::write(&ext_file, "outside repo\n").unwrap();
    let (res_ext_code, res_ext_body) = post_rpc(
        token,
        "file/resolve-local",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": ext_file.to_string_lossy() }),
    );
    assert_eq!(
        res_ext_code, 200,
        "file/resolve-local external: {res_ext_body}"
    );
    let res_ext_json: Value = serde_json::from_str(&res_ext_body).unwrap();
    assert_eq!(
        res_ext_json["result"]["status"], "local-file",
        "{res_ext_json}"
    );
    assert_eq!(res_ext_json["result"]["external"], true, "{res_ext_json}");
    assert_eq!(
        res_ext_json["result"]["absolutePath"].as_str().unwrap(),
        ext_file.canonicalize().unwrap().to_string_lossy()
    );

    let (_, res_dir_body) = post_rpc(
        token,
        "file/resolve-local",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": "src" }),
    );
    let res_dir_json: Value = serde_json::from_str(&res_dir_body).unwrap();
    assert_eq!(res_dir_json["result"]["status"], "error", "{res_dir_json}");
    assert_eq!(
        res_dir_json["result"]["code"], "not_a_file",
        "{res_dir_json}"
    );

    let (_, res_missing_body) = post_rpc(
        token,
        "file/resolve-local",
        fixed_machine_id,
        json!({ "v": 3, "sessionId": sid, "path": "src/does-not-exist.ts" }),
    );
    let res_missing_json: Value = serde_json::from_str(&res_missing_body).unwrap();
    assert_eq!(
        res_missing_json["result"]["status"], "error",
        "{res_missing_json}"
    );
    assert_eq!(
        res_missing_json["result"]["code"], "file_not_found",
        "{res_missing_json}"
    );

    let (_, res_owner_body) = post_rpc_envelope(
        token,
        "file/resolve-local",
        fixed_machine_id,
        Some("wrong-owner-session"),
        json!({ "v": 3, "sessionId": sid, "path": "src/hello.ts" }),
    );
    let res_owner_json: Value = serde_json::from_str(&res_owner_body).unwrap();
    assert_eq!(
        res_owner_json["result"]["status"], "error",
        "{res_owner_json}"
    );
    assert_eq!(
        res_owner_json["result"]["code"], "permission_denied",
        "{res_owner_json}"
    );

    // Local /machine-rpc routes file/download-chunk, markdown link resolution, and open-*-diff.
    let (dl_code, dl_body) = post_rpc(
        token,
        "file/download-chunk",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src/hello.ts", "offset": 0 }),
    );
    assert_eq!(
        dl_code, 200,
        "file/download-chunk over /machine-rpc: {dl_body}"
    );
    let dl_json: Value = serde_json::from_str(&dl_body).unwrap();
    assert_eq!(dl_json["ok"], true, "{dl_json}");
    assert_eq!(dl_json["result"]["status"], "error", "{dl_json}");
    assert_eq!(dl_json["result"]["code"], "paid_plan_required", "{dl_json}");

    let (att_code, att_body) = post_rpc(
        token,
        "file/download-chunk",
        fixed_machine_id,
        json!({
            "sessionId": sid,
            "path": "external-note.txt",
            "offset": 0,
            "attachment": {
                "type": "local_attachment",
                "machineId": fixed_machine_id,
                "path": ext_file.canonicalize().unwrap().to_string_lossy(),
                "kind": "file",
                "fileName": "external-note.txt",
                "mimeType": "text/plain",
                "sizeBytes": 13,
            },
        }),
    );
    assert_eq!(
        att_code, 200,
        "attachment download over /machine-rpc: {att_body}"
    );
    let att_json: Value = serde_json::from_str(&att_body).unwrap();
    assert_eq!(att_json["ok"], true, "{att_json}");
    assert_eq!(att_json["result"]["status"], "ok", "{att_json}");
    assert_eq!(
        att_json["result"]["path"], "external-note.txt",
        "{att_json}"
    );

    let (md_code, md_body) = post_rpc(
        token,
        "file/preview",
        fixed_machine_id,
        json!({
            "v": 3,
            "sessionId": sid,
            "path": "src/hello.ts",
            "resolveMarkdownLink": true,
        }),
    );
    assert_eq!(
        md_code, 200,
        "markdown link preview over /machine-rpc: {md_body}"
    );
    let md_json: Value = serde_json::from_str(&md_body).unwrap();
    assert_eq!(md_json["ok"], true, "{md_json}");
    assert_eq!(md_json["result"]["status"], "resolved-link", "{md_json}");
    assert_eq!(
        md_json["result"]["candidates"][0]["path"], "src/hello.ts",
        "{md_json}"
    );

    for (method, params) in [
        (
            "code-collab/open-current-diff",
            json!({ "sessionId": sid, "path": "src/hello.ts" }),
        ),
        (
            "code-collab/open-all-changes-diff",
            json!({ "sessionId": sid }),
        ),
        (
            "code-collab/open-turn-diff",
            json!({ "sessionId": sid, "turnId": "missing-turn", "path": "src/hello.ts" }),
        ),
    ] {
        let (code, body) = post_rpc(token, method, fixed_machine_id, params);
        assert_eq!(code, 200, "{method} over /machine-rpc: {body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], true, "{method}: {parsed}");
        assert!(
            matches!(
                parsed["result"]["status"].as_str(),
                Some("ok" | "unavailable")
            ),
            "{method}: {parsed}"
        );
    }

    // 1b. Modern write and content-addressed diff methods route through /machine-rpc.
    let hello_digest = open_json["result"]["digest"].as_str().unwrap().to_string();
    let (save_code, save_body) = post_rpc(
        token,
        "code-collab/save-text",
        fixed_machine_id,
        json!({
            "sessionId": sid,
            "requestedByUserId": "local:user",
            "path": "src/hello.ts",
            "baseDigest": hello_digest,
            "text": { "encoding": "plain", "text": "export const greet = 1;\n", "rawBytes": 24 }
        }),
    );
    assert_eq!(save_code, 200, "{save_body}");
    let save_json: Value = serde_json::from_str(&save_body).unwrap();
    assert_eq!(save_json["result"]["status"], "ok", "{save_json}");
    assert_eq!(
        fs::read_to_string(project_dir.join("src/hello.ts")).unwrap(),
        "export const greet = 1;\n"
    );
    let (refresh_code, refresh_body) = post_rpc(
        token,
        "code-collab/refresh-text",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src/hello.ts", "digest": hello_digest }),
    );
    assert_eq!(refresh_code, 200, "{refresh_body}");
    let refresh_json: Value = serde_json::from_str(&refresh_body).unwrap();
    assert_eq!(
        refresh_json["result"]["status"], "updated",
        "{refresh_json}"
    );
    assert_eq!(
        refresh_json["result"]["digest"],
        save_json["result"]["digest"]
    );

    let (manifest_code, manifest_body) = post_rpc(
        token,
        "code-collab/open-diff-manifest",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(manifest_code, 200, "{manifest_body}");
    let manifest_json: Value = serde_json::from_str(&manifest_body).unwrap();
    assert_eq!(manifest_json["result"]["status"], "ok", "{manifest_json}");
    assert_eq!(manifest_json["result"]["nextCursor"], Value::Null);
    let entry = &manifest_json["result"]["entries"][0];
    assert_eq!(entry["status"], "ok", "{manifest_json}");
    let head_key = entry["head"]["key"].as_str().unwrap();
    let (blob_code, blob_body) = post_rpc(
        token,
        "code-collab/read-blob",
        fixed_machine_id,
        json!({ "sessionId": sid, "key": head_key, "offset": 0, "length": 1024 }),
    );
    assert_eq!(blob_code, 200, "{blob_body}");
    let blob_json: Value = serde_json::from_str(&blob_body).unwrap();
    assert_eq!(
        blob_json["result"]["encoding"], "gzip-base64",
        "{blob_json}"
    );
    assert_eq!(blob_json["result"]["totalBytes"], 24);

    let (check_code, check_body) = post_rpc(
        token,
        "code-collab/check-paths",
        fixed_machine_id,
        json!({ "sessionId": sid, "paths": ["src/hello.ts", "src", "nope"] }),
    );
    assert_eq!(check_code, 200, "{check_body}");
    let check_json: Value = serde_json::from_str(&check_body).unwrap();
    assert_eq!(check_json["result"]["existing"], json!(["src/hello.ts"]));
    assert_eq!(check_json["result"]["directories"], json!(["src"]));
    let too_many: Vec<String> = (0..129).map(|i| format!("p{i}")).collect();
    let (bounded_code, _) = post_rpc(
        token,
        "code-collab/check-paths",
        fixed_machine_id,
        json!({ "sessionId": sid, "paths": too_many }),
    );
    assert_eq!(bounded_code, 400);

    let (init_code, init_body) = post_rpc(
        token,
        "code-collab/init-directory",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src" }),
    );
    assert_eq!(init_code, 200, "{init_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&init_body).unwrap()["result"]["status"],
        "ok"
    );

    // 2. HTTP / schema guards (401, 403, 400).
    let (unauth_code, _) = post_rpc(
        None,
        "code-collab/open-text",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(unauth_code, 401);

    let (mismatch_code, mismatch_body) = post_rpc(
        token,
        "code-collab/open-text",
        "wrong-machine",
        json!({ "sessionId": sid, "path": "src/hello.ts" }),
    );
    assert_eq!(mismatch_code, 403, "{mismatch_body}");

    for (method, params) in [
        (
            "code-collab/search-files",
            json!({ "sessionId": sid, "query": "hello", "limit": 201 }),
        ),
        (
            "code-collab/list-dir",
            json!({ "sessionId": sid, "path": "src", "limit": 5001 }),
        ),
        (
            "code-collab/open-text",
            json!({ "sessionId": sid, "path": "" }),
        ),
        (
            "code-collab/get-file-index",
            json!({ "sessionId": sid, "unexpected": true }),
        ),
    ] {
        let (bad_code, bad_body) = post_rpc(token, method, fixed_machine_id, params);
        assert_eq!(bad_code, 400, "{method}: {bad_body}");
    }

    // 3. Domain errors: binary, utf8 decode, escaping symlink, path escape, missing, owner/root/workspace.
    for (path, expected_code) in [
        ("bin/blob.bin", "unsupported_binary"),
        ("bad_utf8.txt", "decode_error"),
        ("escape-link", "unsupported_skipped"),
        ("../outside/secret.txt", "invalid_path"),
        ("src/does-not-exist.ts", "file_not_found"),
    ] {
        let (code, body) = post_rpc(
            token,
            "code-collab/open-text",
            fixed_machine_id,
            json!({ "sessionId": sid, "path": path }),
        );
        assert_eq!(code, 200, "{path}: {body}");
        let v: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["result"]["status"], "error", "{path}: {v}");
        assert_eq!(v["result"]["code"], expected_code, "{path}: {v}");
    }

    let (_, owner_err_body) = post_rpc_envelope(
        token,
        "code-collab/get-file-index",
        fixed_machine_id,
        Some("other-owner"),
        json!({ "sessionId": sid }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&owner_err_body).unwrap()["result"]["code"],
        "permission_denied"
    );

    let (_, root_err_body) = post_rpc(
        token,
        "code-collab/list-dir",
        fixed_machine_id,
        json!({ "sessionId": sid, "path": "", "rootId": "member:docs" }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&root_err_body).unwrap()["result"]["code"],
        "permission_denied"
    );

    let (wrong_ws_code, wrong_ws_body) = send_unix_http(
        sock,
        "POST",
        "/machine-rpc",
        token,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": "ws_nonexistent",
            "method": "code-collab/get-file-index",
            "params": { "sessionId": sid }
        })),
    )
    .unwrap();
    assert_eq!(wrong_ws_code, 200, "{wrong_ws_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&wrong_ws_body).unwrap()["result"]["code"],
        "session_not_found"
    );

    // 4. Unactivated chat session: must fail without creating chats/<sid> or reading HOME decoy.
    let unact_sid = "cc-unactivated-chat";
    let (unact_create_code, unact_create_body) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": unact_sid,
            "userTurnId": "turn-cc-unact",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:REPLY:chat-no-dir]"
            }
        })),
    )
    .unwrap();
    assert_eq!(unact_create_code, 200, "{unact_create_body}");
    let unact_dir = data_dir.join("chats").join(unact_sid);
    if unact_dir.exists() {
        fs::remove_dir_all(&unact_dir).unwrap();
    }
    let (_, unact_open_body) = post_rpc_envelope(
        token,
        "code-collab/open-text",
        fixed_machine_id,
        Some(unact_sid),
        json!({ "sessionId": unact_sid, "path": "src/hello.ts" }),
    );
    let unact_open_json: Value = serde_json::from_str(&unact_open_body).unwrap();
    assert_eq!(
        unact_open_json["result"]["code"], "workspace_root_unavailable",
        "{unact_open_json}"
    );
    assert!(
        !unact_dir.exists(),
        "code-collab read must not create missing chat directory"
    );

    // 5. Archived session -> permission_denied.
    let (arch_code, arch_body) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/archive",
            "workspaceId": "local",
            "sessionId": sid
        })),
    )
    .unwrap();
    assert_eq!(arch_code, 200, "{arch_body}");
    let (_, archived_rpc_body) = post_rpc(
        token,
        "code-collab/get-file-index",
        fixed_machine_id,
        json!({ "sessionId": sid }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&archived_rpc_body).unwrap()["result"]["code"],
        "permission_denied"
    );

    // 6. Deleted local project -> workspace_root_unavailable on active session referencing it.
    let sid2 = "cc-session-2";
    let (create2_code, create2_body) = send_unix_http(
        sock,
        "POST",
        "/session-control",
        token,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": sid2,
            "userTurnId": "turn-cc-2",
            "project": {
                "kind": "local",
                "localProjectId": local_project_id,
                "useWorktree": false
            },
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:REPLY:code-collab-ready-2]"
            }
        })),
    )
    .unwrap();
    assert_eq!(create2_code, 200, "{create2_body}");

    let (del_code, del_body) = send_unix_http(
        sock,
        "POST",
        "/project-control",
        token,
        Some(&json!({
            "type": "local-project/delete",
            "workspaceId": "local",
            "localProjectId": local_project_id
        })),
    )
    .unwrap();
    assert_eq!(del_code, 200, "{del_body}");

    let (_, del_rpc_body) = post_rpc_envelope(
        token,
        "code-collab/get-file-index",
        fixed_machine_id,
        Some(sid2),
        json!({ "sessionId": sid2 }),
    );
    assert_eq!(
        serde_json::from_str::<Value>(&del_rpc_body).unwrap()["result"]["code"],
        "workspace_root_unavailable"
    );
}

#[cfg(unix)]
#[path = "assumptions/code_collab_v3.rs"]
mod code_collab_v3;
#[cfg(unix)]
#[path = "assumptions/code_collab_v3_files.rs"]
mod code_collab_v3_files;

#[cfg(unix)]
#[test]
fn non_local_session_archive_online_offline_and_cold_start_history_resolve_owning_workspace() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d");
    let home_dir = sandbox.path().join("h");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let restore_out = Command::new(&lody_bin)
        .args([
            "machine",
            "restore-id",
            "machine-nonlocal-archive",
            "--json",
        ])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let event_log = sandbox.path().join("acp-events.jsonl");
    let barrier_dir = sandbox.path().join("hold-barrier");
    fs::create_dir_all(&barrier_dir).unwrap();

    let spawn_daemon = |data_dir: &Path, home_dir: &Path| {
        let child = Command::new(&lody_bin)
            .args(["daemon", "run"])
            .env("LODY_DATA_DIR", data_dir)
            .env("HOME", home_dir)
            .env("LODY_PLATFORM", "local")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn lody daemon");
        let guard = DaemonGuard {
            child,
            data_dir: data_dir.to_path_buf(),
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        let meta = loop {
            if let Some(m) = lody_entry::probe_live_daemon(data_dir) {
                break m;
            }
            assert!(Instant::now() < deadline, "daemon did not become ready");
            std::thread::yield_now();
        };
        (guard, meta)
    };

    let mut guard_opt;
    let meta = {
        let (guard, m) = spawn_daemon(&data_dir, &home_dir);
        guard_opt = Some(guard);
        m
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    let ws_live = "ws_nonlocal_live";
    let sid_live = "sess-nonlocal-live-1";
    let (create_live_code, create_live_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": ws_live,
            "sessionId": sid_live,
            "userTurnId": "turn-live-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(create_live_code, 200, "{create_live_body}");

    let entered_path = barrier_dir.join("entered");
    let hold_deadline = Instant::now() + Duration::from_secs(10);
    while !entered_path.exists() {
        assert!(
            Instant::now() < hold_deadline,
            "scripted ACP did not enter HOLD barrier"
        );
        std::thread::yield_now();
    }

    // Online CLI `lody session archive <sid>` omits workspaceId; it must resolve ws_live,
    // stop the running actor, and never write to `*` or `local`.
    let online_arch_out = Command::new(&lody_bin)
        .args(["session", "archive", sid_live, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run online session archive");
    assert!(
        online_arch_out.status.success(),
        "online archive failed: stdout={}, stderr={}",
        String::from_utf8_lossy(&online_arch_out.stdout),
        String::from_utf8_lossy(&online_arch_out.stderr)
    );

    let (inv_code, inv_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/get-active-invocation-context",
            "machineId": "machine-nonlocal-archive",
            "workspaceId": ws_live,
            "params": { "sessionId": sid_live }
        })),
    )
    .unwrap();
    assert_eq!(inv_code, 200, "{inv_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&inv_body).unwrap()["result"]["active"],
        false,
        "archived actor must no longer be active: {inv_body}"
    );

    let (revive_live_code, revive_live_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/chat",
            "workspaceId": ws_live,
            "sessionId": sid_live,
            "userTurnId": "turn-live-revive",
            "acpSessionConfig": { "prompt": "must fail" }
        })),
    )
    .unwrap();
    assert_eq!(revive_live_code, 409, "{revive_live_body}");

    let online_missing_out = Command::new(&lody_bin)
        .args(["session", "archive", "sess-does-not-exist", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run online missing archive");
    assert!(
        !online_missing_out.status.success(),
        "archiving unknown session must fail, got stdout={}",
        String::from_utf8_lossy(&online_missing_out.stdout)
    );

    // Create a completed session in a second non-local workspace for cold-start offline checks.
    let ws_cold = "ws_nonlocal_cold";
    let sid_cold = "sess-nonlocal-cold-1";
    let (create_cold_code, create_cold_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": ws_cold,
            "sessionId": sid_cold,
            "userTurnId": "turn-cold-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": "[SCRIPTED:REPLY:cold-nonlocal-answer]"
            }
        })),
    )
    .unwrap();
    assert_eq!(create_cold_code, 200, "{create_cold_body}");

    let cold_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (h_code, h_body) = send_unix_http(
            control_sock,
            "POST",
            "/session-control",
            tok,
            Some(&json!({
                "type": "session/history",
                "sessionId": sid_cold,
            })),
        )
        .unwrap();
        let handled = h_code == 200
            && serde_json::from_str::<Value>(&h_body)
                .ok()
                .and_then(|v| {
                    v["responses"][0]["items"].as_array().map(|items| {
                        items
                            .iter()
                            .any(|item| item["id"] == "turn-cold-1" && item["status"] == "handled")
                    })
                })
                .unwrap_or(false);
        if handled {
            break;
        }
        assert!(
            Instant::now() < cold_deadline,
            "cold session turn did not settle"
        );
        std::thread::yield_now();
    }

    // Stop daemon cleanly before running cold-start one-shot CLI processes.
    let _ = send_unix_http(
        control_sock,
        "POST",
        "/daemon-shutdown",
        tok,
        Some(&json!({})),
    );
    if let Some(mut g) = guard_opt.take() {
        let _ = g.child.wait();
    }
    let stop_deadline = Instant::now() + Duration::from_secs(10);
    while lody_entry::probe_live_daemon(&data_dir).is_some() {
        assert!(Instant::now() < stop_deadline, "daemon did not stop");
        std::thread::yield_now();
    }

    let ns_dir = data_dir.join("loro").join("namespaces");
    assert!(
        !ns_dir.join("ns_2a.sqlite3").exists(),
        "wildcard '*' namespace DB must never be created"
    );
    assert!(
        !ns_dir.join("ns_6c6f63616c.sqlite3").exists(),
        "local namespace DB must not be created for non-local sessions"
    );

    // Cold-start offline history query must discover ws_cold on disk and return real turns.
    let offline_hist_out = Command::new(&lody_bin)
        .args(["session", "history", sid_cold, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run cold-start session history");
    assert!(
        offline_hist_out.status.success(),
        "cold-start history failed: stderr={}",
        String::from_utf8_lossy(&offline_hist_out.stderr)
    );
    let hist_json: Value =
        serde_json::from_slice(&offline_hist_out.stdout).expect("parse cold-start history json");
    assert_eq!(hist_json["sessionId"], sid_cold);
    let hist_items = hist_json["items"].as_array().expect("history items array");
    assert!(
        !hist_items.is_empty(),
        "cold-start offline history for non-local workspace must not be empty: {hist_json}"
    );
    assert!(
        hist_items.iter().any(|item| item["id"] == "turn-cold-1"),
        "cold-start history missing turn-cold-1: {hist_json}"
    );

    // Offline archive without workspaceId must resolve ws_cold and reject unknown sessions.
    let offline_arch_out = Command::new(&lody_bin)
        .args(["session", "archive", sid_cold, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run offline session archive");
    assert!(
        offline_arch_out.status.success(),
        "offline archive failed: stderr={}",
        String::from_utf8_lossy(&offline_arch_out.stderr)
    );

    let offline_missing_out = Command::new(&lody_bin)
        .args(["session", "archive", "sess-missing-offline", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run offline missing archive");
    assert!(
        !offline_missing_out.status.success(),
        "offline archive for missing session must fail"
    );

    assert!(
        !ns_dir.join("ns_2a.sqlite3").exists(),
        "offline archive must never create '*' namespace DB"
    );
    assert!(
        !ns_dir.join("ns_6c6f63616c.sqlite3").exists(),
        "offline archive must never create 'local' namespace DB"
    );

    // Restart daemon and verify ws_cold/sid_cold rejects new chat as archived.
    let (_guard2, meta2) = spawn_daemon(&data_dir, &home_dir);
    let (revive_cold_code, revive_cold_body) = send_unix_http(
        Path::new(&meta2.control_socket_path),
        "POST",
        "/session-control",
        meta2.token.as_deref(),
        Some(&json!({
            "type": "session/chat",
            "workspaceId": ws_cold,
            "sessionId": sid_cold,
            "userTurnId": "turn-cold-revive",
            "acpSessionConfig": { "prompt": "must fail after offline archive" }
        })),
    )
    .unwrap();
    assert_eq!(revive_cold_code, 409, "{revive_cold_body}");
}

#[cfg(unix)]
#[test]
fn cli_help_version_status_json_project_control_http400_and_session_subcommands() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d");
    let home_dir = sandbox.path().join("h");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    // 1. --help, <subcmd> --help, --version, -v exit 0 and print to stdout with empty stderr.
    for help_args in [
        &["--help"][..],
        &["login", "--help"][..],
        &["session", "--help"][..],
    ] {
        let out = Command::new(&lody_bin)
            .args(help_args)
            .env("LODY_DATA_DIR", &data_dir)
            .env("HOME", &home_dir)
            .env("LODY_PLATFORM", "local")
            .output()
            .expect("run help");
        assert!(
            out.status.success(),
            "{help_args:?} failed: status={:?} stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            out.stderr.is_empty(),
            "{help_args:?} wrote to stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("Usage:"), "{help_args:?} stdout={stdout}");
    }

    for ver_args in [&["--version"][..], &["-v"][..]] {
        let out = Command::new(&lody_bin)
            .args(ver_args)
            .env("LODY_DATA_DIR", &data_dir)
            .env("HOME", &home_dir)
            .env("LODY_PLATFORM", "local")
            .output()
            .expect("run version");
        assert!(out.status.success(), "{ver_args:?} failed");
        assert!(out.stderr.is_empty());
        assert!(String::from_utf8_lossy(&out.stdout).starts_with("lody "));
    }

    let bad_arg_out = Command::new(&lody_bin)
        .arg("--unknown-cli-flag")
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run bad arg");
    assert_eq!(bad_arg_out.status.code(), Some(2));
    assert!(!bad_arg_out.stderr.is_empty());

    // 2. Offline `lody status --json` and offline `lody session create/chat/stop` error semantics.
    let offline_status = Command::new(&lody_bin)
        .args(["status", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run offline status --json");
    assert!(
        offline_status.status.success(),
        "offline status --json failed: {}",
        String::from_utf8_lossy(&offline_status.stderr)
    );
    let offline_status_json: Value =
        serde_json::from_slice(&offline_status.stdout).expect("offline status json");
    assert_eq!(offline_status_json["ok"], true);
    assert_eq!(offline_status_json["running"], false);
    assert!(offline_status_json["machineId"].as_str().is_some());

    for offline_mut in [
        &["session", "create", "hello"][..],
        &["session", "chat", "s1", "hello"][..],
        &["session", "stop", "s1"][..],
    ] {
        let out = Command::new(&lody_bin)
            .args(offline_mut)
            .env("LODY_DATA_DIR", &data_dir)
            .env("HOME", &home_dir)
            .env("LODY_PLATFORM", "local")
            .output()
            .expect("run offline mutating session cmd");
        assert!(
            !out.status.success(),
            "offline {offline_mut:?} must fail without daemon"
        );
    }

    // 3. Start daemon to verify online `status --json`, `/project-control` HTTP 400, and `lody session`.
    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn daemon");
    let mut guard = Some(DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon readiness timed out");
        std::thread::yield_now();
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    let online_status = Command::new(&lody_bin)
        .args(["status", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run online status --json");
    assert!(online_status.status.success());
    let online_status_json: Value =
        serde_json::from_slice(&online_status.stdout).expect("online status json");
    assert_eq!(online_status_json["ok"], true);
    assert_eq!(online_status_json["running"], true);
    assert_eq!(online_status_json["pid"], meta.pid);
    assert_eq!(online_status_json["phase"], "running");

    // 4. `/project-control` invalid requests must return HTTP 400 with consistent JSON error body.
    for (req_payload, expected_type) in [
        (
            json!({ "type": "local-project/read-file", "rootPath": sandbox.path() }),
            "local-project/read-file",
        ),
        (json!({ "type": "local-project/add" }), "local-project/add"),
        (
            json!({ "type": "local-project/scan", "rootPath": "   " }),
            "local-project/scan",
        ),
        (
            json!({ "type": "local-project/prepare-add" }),
            "local-project/prepare-add",
        ),
        (
            json!({ "type": "local-project/delete" }),
            "local-project/delete",
        ),
        (
            json!({ "type": "local-project/create-directory", "parentPath": sandbox.path() }),
            "local-project/create-directory",
        ),
        (
            json!({
                "type": "local-project/set-worktree-setup",
                "localProjectId": "proj-1",
                "config": { "scripts": { "bash": 123 } }
            }),
            "local-project/set-worktree-setup",
        ),
        (
            json!({ "type": "worktree/read-file", "repoKey": "o/r", "sessionId": "s1" }),
            "worktree/read-file",
        ),
        (
            json!({ "type": "local-project/unsupported" }),
            "local-project/unsupported",
        ),
        (json!({}), "local-project/add"),
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/project-control",
            tok,
            Some(&req_payload),
        )
        .unwrap();
        assert_eq!(
            code, 400,
            "expected HTTP 400 for {req_payload}, got {code}: {body}"
        );
        let err_json: Value = serde_json::from_str(&body).expect("400 error body must be JSON");
        assert_eq!(err_json["ok"], false, "{err_json}");
        assert_eq!(err_json["type"], expected_type, "{err_json}");
        assert_eq!(err_json["error"], "invalid_request", "{err_json}");
        assert!(err_json["message"].as_str().is_some_and(|m| !m.is_empty()));
    }

    // 5. `lody session create`, `list`, `status`, `chat`, `stop` end-to-end against live daemon.
    let create_out = Command::new(&lody_bin)
        .args([
            "session",
            "create",
            "--title",
            "CLI Create Title",
            "--mode",
            "plan",
            "--model",
            "claude-sonnet-4-5",
            "--json",
            "hello from cli",
        ])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session create");
    assert!(
        create_out.status.success(),
        "session create failed: {}",
        String::from_utf8_lossy(&create_out.stderr)
    );
    let create_json: Value =
        serde_json::from_slice(&create_out.stdout).expect("session create json");
    assert_eq!(create_json["ok"], true);
    let session_id = create_json["sessionId"]
        .as_str()
        .expect("sessionId")
        .to_string();

    let list_out = Command::new(&lody_bin)
        .args(["session", "list", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session list");
    assert!(
        list_out.status.success(),
        "session list failed: {}",
        String::from_utf8_lossy(&list_out.stderr)
    );
    let list_json: Value = serde_json::from_slice(&list_out.stdout).expect("session list json");
    assert_eq!(list_json["ok"], true);
    assert!(
        list_json["sessions"].as_array().is_some_and(|arr| arr
            .iter()
            .any(|s| s["id"] == session_id && s["title"] == "CLI Create Title")),
        "created session with title missing from list: {list_json}"
    );

    let status_out = Command::new(&lody_bin)
        .args(["session", "status", &session_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session status");
    assert!(
        status_out.status.success(),
        "session status failed: {}",
        String::from_utf8_lossy(&status_out.stderr)
    );
    let status_json: Value =
        serde_json::from_slice(&status_out.stdout).expect("session status json");
    assert_eq!(status_json["ok"], true);
    assert_eq!(status_json["sessionId"], session_id);

    let missing_status = Command::new(&lody_bin)
        .args(["session", "status", "sess-does-not-exist", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run missing session status");
    assert!(
        !missing_status.status.success(),
        "missing session status must fail"
    );

    let chat_out = Command::new(&lody_bin)
        .args(["session", "chat", &session_id, "follow up", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session chat");
    assert!(
        chat_out.status.success(),
        "session chat failed: {}",
        String::from_utf8_lossy(&chat_out.stderr)
    );
    let chat_json: Value = serde_json::from_slice(&chat_out.stdout).expect("session chat json");
    assert_eq!(chat_json["ok"], true);
    assert_eq!(chat_json["sessionId"], session_id);
    assert!(chat_json["userTurnId"].as_str().is_some());

    // Keep the same turn active across both CLI requests.
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");
    let event_log = sandbox.path().join("stop-events.jsonl");
    let barrier_dir = sandbox.path().join("stop-barrier");
    fs::create_dir_all(&barrier_dir).unwrap();
    let stop_sid = "cli-stop-session";
    let (create_code, create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": stop_sid,
            "userTurnId": "turn-hold-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let entered_path = barrier_dir.join("entered");
    let hold_deadline = Instant::now() + Duration::from_secs(10);
    while !entered_path.exists() {
        assert!(
            Instant::now() < hold_deadline,
            "scripted ACP did not enter HOLD barrier"
        );
        std::thread::yield_now();
    }

    // A definitely-non-matching turn id must report `stopped: false`, proving `stopped` is a
    // real signal rather than always true.
    let miss_stop_out = Command::new(&lody_bin)
        .args([
            "session",
            "stop",
            "--turn-id",
            "turn-definitely-does-not-exist",
            stop_sid,
            "--json",
        ])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session stop with non-matching turn id");
    assert!(
        miss_stop_out.status.success(),
        "session stop --turn-id failed: {}",
        String::from_utf8_lossy(&miss_stop_out.stderr)
    );
    let miss_stop_json: Value =
        serde_json::from_slice(&miss_stop_out.stdout).expect("session stop json");
    assert_eq!(miss_stop_json["ok"], true);
    assert_eq!(miss_stop_json["sessionId"], stop_sid);
    assert_eq!(miss_stop_json["stopped"], false, "{miss_stop_json}");

    // Untargeted stop cancels the still-running turn and reports `stopped: true`.
    let stop_out = Command::new(&lody_bin)
        .args(["session", "stop", stop_sid, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run session stop");
    assert!(
        stop_out.status.success(),
        "session stop failed: {}",
        String::from_utf8_lossy(&stop_out.stderr)
    );
    let stop_json: Value = serde_json::from_slice(&stop_out.stdout).expect("session stop json");
    assert_eq!(stop_json["ok"], true);
    assert_eq!(stop_json["sessionId"], stop_sid);
    assert_eq!(stop_json["stopped"], true, "{stop_json}");

    // Stop daemon and verify offline `session list` and `session status`.
    let _ = send_unix_http(
        control_sock,
        "POST",
        "/daemon-shutdown",
        tok,
        Some(&json!({})),
    );
    if let Some(mut g) = guard.take() {
        let _ = g.child.wait();
    }
    let stop_deadline = Instant::now() + Duration::from_secs(10);
    while lody_entry::probe_live_daemon(&data_dir).is_some() {
        assert!(Instant::now() < stop_deadline, "daemon did not stop");
        std::thread::yield_now();
    }

    let offline_list = Command::new(&lody_bin)
        .args(["session", "list", "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run offline session list");
    assert!(
        offline_list.status.success(),
        "offline session list failed: {}",
        String::from_utf8_lossy(&offline_list.stderr)
    );
    let offline_list_json: Value =
        serde_json::from_slice(&offline_list.stdout).expect("offline session list json");
    assert!(
        offline_list_json["sessions"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|s| s["id"] == session_id)),
        "offline session list missing {session_id}: {offline_list_json}"
    );

    let offline_session_status = Command::new(&lody_bin)
        .args(["session", "status", &session_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run offline session status");
    assert!(
        offline_session_status.status.success(),
        "offline session status failed: {}",
        String::from_utf8_lossy(&offline_session_status.stderr)
    );
    let offline_session_status_json: Value = serde_json::from_slice(&offline_session_status.stdout)
        .expect("offline session status json");
    assert_eq!(offline_session_status_json["ok"], true);
    assert_eq!(offline_session_status_json["sessionId"], session_id);
}
