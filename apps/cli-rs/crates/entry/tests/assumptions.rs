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
    let mut cmd = Command::new(env!("CARGO"));
    cmd.current_dir(&workspace_dir).args(["build", "-p", pkg]);
    if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
        cmd.arg("--release");
    }
    let status = cmd.status().expect("cargo build");
    assert!(status.success());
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
fn live_daemon_enforces_mcp_http_guards_delegates_child_and_caps_terminal_socket_buffer() {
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
    let mut saw_accepted_child = false;
    let mut saw_rejected_grandchild = false;
    let mut saw_schedule_proposed = false;
    let mut saw_parent_receipt_wakeup = false;

    while Instant::now() < wait_until {
        if let Ok(raw) = fs::read_to_string(&event_log) {
            let events: Vec<Value> = raw
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            saw_accepted_child = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-delegate")
                    && e.get("outcome")
                        .and_then(Value::as_str)
                        .is_some_and(|o| o.starts_with("accepted:"))
            });
            saw_rejected_grandchild = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-delegate")
                    && e.get("outcome")
                        .and_then(Value::as_str)
                        .is_some_and(|o| o.starts_with("rejected:"))
            });
            saw_schedule_proposed = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-schedule")
                    && e.get("outcome").and_then(Value::as_str).is_some_and(|o| {
                        o.starts_with("accepted:") && o.contains("pending_confirmation")
                    })
            });
            let parent_prompt_count = events
                .iter()
                .filter(|e| {
                    e.get("event").and_then(Value::as_str) == Some("prompt-end")
                        && e.get("mode").and_then(Value::as_str) == Some("reply")
                })
                .count();
            saw_parent_receipt_wakeup = parent_prompt_count >= 1;
            if saw_accepted_child
                && saw_rejected_grandchild
                && saw_schedule_proposed
                && saw_parent_receipt_wakeup
            {
                break;
            }
        }
        std::thread::yield_now();
    }

    assert!(saw_accepted_child, "parent MCP delegation should succeed");
    assert!(
        saw_rejected_grandchild,
        "child depth=1 MCP delegation to grandchild must be rejected"
    );
    assert!(
        saw_schedule_proposed,
        "lody_schedule must persist a pending_confirmation proposal card through wired loro-repo-rs"
    );
    assert!(
        saw_parent_receipt_wakeup,
        "parent session must automatically wake with child completion receipt batch"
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
    let mut saw_stdio_delegation = false;
    let mut saw_parent_wakeup = false;
    while Instant::now() < wait_until {
        if let Ok(raw) = fs::read_to_string(&event_log) {
            let events: Vec<Value> = raw
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            saw_stdio_delegation = events.iter().any(|e| {
                e.get("event").and_then(Value::as_str) == Some("mcp-delegate")
                    && e.get("outcome")
                        .and_then(Value::as_str)
                        .is_some_and(|o| o.starts_with("accepted:"))
            });
            let reply_ends = events
                .iter()
                .filter(|e| {
                    e.get("event").and_then(Value::as_str) == Some("prompt-end")
                        && e.get("mode").and_then(Value::as_str) == Some("reply")
                })
                .count();
            saw_parent_wakeup = reply_ends >= 2;
            if saw_stdio_delegation && saw_parent_wakeup {
                break;
            }
        }
        std::thread::yield_now();
    }
    assert!(
        saw_stdio_delegation,
        "LODY_MCP_HTTP_DISABLED=1 must fall back to lody mcp-stdio without StorageLease contention"
    );
    assert!(
        saw_parent_wakeup,
        "child delegated through lody mcp-stdio must wake parent with completion receipt"
    );

    let marker_file = home_dir.join("automation-ready.txt");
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
        DispatchPlan::RunDaemonRunner
    );
    assert_eq!(
        parse_cli_args(&[
            "login".to_string(),
            "--server".to_string(),
            "https://cloud.example.com".to_string(),
            "--json".to_string(),
        ])
        .unwrap(),
        DispatchPlan::Login {
            server: "https://cloud.example.com".to_string(),
            json: true,
        }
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
    };
    save_runner_state(&data_dir, &state).unwrap();

    let cfg = RunnerLaunchConfig {
        data_dir: data_dir.clone(),
        extra_args: vec!["5".to_string()],
        extra_env: Vec::new(),
        drain_timeout: Duration::from_millis(100),
        health_timeout: Duration::from_millis(150),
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_supports_targeted_help_preview_candidate_queue_and_operations() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, DelegatedResultRecord,
        InboxCategory, PendingInboxInputSummary, PortError, PortErrorKind, PortResult,
        PreviewCandidateRecord, SessionId, TurnId, UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use std::sync::{Arc, Mutex};

    struct StubService {
        previews: Mutex<Vec<PreviewCandidateRecord>>,
        withdrawn: Mutex<Vec<TurnId>>,
    }

    impl ApplicationService for StubService {
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            match cmd {
                AppCommand::ReportPreviewCandidate { candidate, .. } => {
                    self.previews.lock().unwrap().push(candidate.clone());
                    Ok(AppResponse::PreviewCandidateReported(candidate))
                }
                AppCommand::WithdrawQueuedInput {
                    session_id,
                    turn_id,
                    ..
                } => {
                    self.withdrawn.lock().unwrap().push(turn_id.clone());
                    Ok(AppResponse::QueuedInputWithdrawn {
                        session_id,
                        turn_id,
                        withdrawn: true,
                    })
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::ListSessionQueue { session_id, .. } => {
                    Ok(AppResponse::SessionQueueListed {
                        session_id,
                        items: vec![PendingInboxInputSummary {
                            turn_id: TurnId("t_queued_1".to_string()),
                            category: InboxCategory::Human,
                            requester: UserId("u_1".to_string()),
                            prompt_preview: "queued work".to_string(),
                            adapter_id: "claude".to_string(),
                        }],
                    })
                }
                AppQuery::ListOperations { workspace_id, .. } => {
                    Ok(AppResponse::OperationsListed {
                        operations: vec![DelegatedResultRecord {
                            workspace_id,
                            operation_id: "op_9".to_string(),
                            parent_session_id: SessionId("sess_p".to_string()),
                            user_id: UserId("u_1".to_string()),
                            child_session_id: SessionId("sess_c".to_string()),
                            source_turn_id: None,
                            chain_depth: 1,
                            succeeded: true,
                            summary_preview: "ok".to_string(),
                        }],
                    })
                }
                AppQuery::GetOperation {
                    workspace_id,
                    operation_id,
                } => Ok(AppResponse::OperationRead {
                    operation: Some(DelegatedResultRecord {
                        workspace_id,
                        operation_id,
                        parent_session_id: SessionId("sess_p".to_string()),
                        user_id: UserId("u_1".to_string()),
                        child_session_id: SessionId("sess_c".to_string()),
                        source_turn_id: None,
                        chain_depth: 1,
                        succeeded: true,
                        summary_preview: "ok".to_string(),
                    }),
                }),
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let stub = Arc::new(StubService {
        previews: Mutex::new(Vec::new()),
        withdrawn: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_p".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
    };

    let help_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "lody_help", "arguments": { "command": "lody_operation" } }
            }),
        )
        .await
        .unwrap();
    let help_text = help_resp["result"]["content"][0]["text"].as_str().unwrap();
    let help_payload: Value = serde_json::from_str(help_text).unwrap();
    assert_eq!(help_payload["tool"]["name"], "lody_operation");

    let preview_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_report_preview_candidate",
                    "arguments": { "host": "127.0.0.1", "port": 5173, "devServerType": "vite" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(preview_resp["result"]["isError"], false);
    assert_eq!(stub.previews.lock().unwrap().len(), 1);
    assert_eq!(stub.previews.lock().unwrap()[0].port, 5173);

    let queue_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_session_queue",
                    "arguments": { "action": "withdraw", "sessionId": "sess_p", "userTurnId": "t_queued_1" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(queue_resp["result"]["isError"], false);
    assert_eq!(
        stub.withdrawn.lock().unwrap().as_slice(),
        &[TurnId("t_queued_1".to_string())]
    );

    let op_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "lody_operation",
                    "arguments": { "action": "get", "arguments": { "operationId": "op_9" } }
                }
            }),
        )
        .await
        .unwrap();
    let op_text = op_resp["result"]["content"][0]["text"].as_str().unwrap();
    let op_payload: Value = serde_json::from_str(op_text).unwrap();
    assert_eq!(op_payload["operation"]["operation_id"], "op_9");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_routes_session_read_tools_and_enforces_input_contracts() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, McpSessionReadOutcome,
        McpStructuredError, PortError, PortErrorKind, PortResult, SessionId, VerifiedPrincipal,
        WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use std::sync::{Arc, Mutex};

    struct SessionReadStub {
        captured: Mutex<Vec<String>>,
    }

    impl ApplicationService for SessionReadStub {
        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::McpListSessions { params, .. } => {
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("list:{:?}", params.execution_state));
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "workspaceId": "ws_1", "sessions": [], "totalReturned": 0, "hasMore": false }),
                    }))
                }
                AppQuery::McpGetSessionStatuses { session_ids, .. } => {
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("status:{}", session_ids.join(",")));
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": [{ "sessionId": session_ids[0], "ok": true, "value": { "execution": { "executionState": "busy" } } }] }),
                    }))
                }
                AppQuery::McpGetSessionHistory { params, .. } => {
                    let sid = params.session_id.clone().unwrap_or_default();
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("history:{sid}:{:?}", params.format));
                    if params.format.as_deref() == Some("compact") {
                        Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Text {
                            text: format!("# Session {sid}\n\n## User\nhi"),
                        }))
                    } else {
                        Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                            error: McpStructuredError::new(
                                "SESSION_HISTORY_DENIED",
                                "denied",
                                false,
                            ),
                        }))
                    }
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let stub = Arc::new(SessionReadStub {
        captured: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_cur".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
    };

    // tools/list advertises TS schemas
    let list_tools = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        )
        .await
        .unwrap();
    let tools = list_tools["result"]["tools"].as_array().unwrap();
    let list_schema = tools
        .iter()
        .find(|t| t["name"] == "lody_session_list")
        .unwrap();
    assert!(list_schema["inputSchema"]["properties"]["executionState"].is_object());
    assert!(list_schema["inputSchema"]["properties"]["pullRequest"].is_object());
    let hist_schema = tools
        .iter()
        .find(|t| t["name"] == "lody_session_history")
        .unwrap();
    assert!(hist_schema["inputSchema"]["properties"]["turnId"].is_object());
    assert!(hist_schema["inputSchema"]["properties"]["maxTokens"].is_object());

    // Valid list, status, compact history, and denied error mapping
    let r_list = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                "params": { "name": "lody_session_list", "arguments": { "executionState": "busy", "limit": 10 } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_list["result"]["isError"], false);

    let r_status = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": ["sess_cur"] } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_status["result"]["isError"], false);

    let r_compact = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                "params": { "name": "lody_session_history", "arguments": { "format": "compact" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_compact["result"]["isError"], false);
    assert_eq!(
        r_compact["result"]["content"][0]["text"],
        "# Session sess_cur\n\n## User\nhi"
    );

    let r_denied = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 5, "method": "tools/call",
                "params": { "name": "lody_session_history", "arguments": { "sessionId": "other" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_denied["result"]["isError"], true);
    let err_env: Value =
        serde_json::from_str(r_denied["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(err_env["ok"], false);
    assert_eq!(err_env["error"]["code"], "SESSION_HISTORY_DENIED");

    // Validation rejections: empty sessionIds, >50 sessionIds, unknown field
    let r_empty = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 6, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": [] } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_empty["result"]["isError"], true);
    let empty_env: Value =
        serde_json::from_str(r_empty["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(empty_env["error"]["code"], "INVALID_INPUT");

    let too_many: Vec<String> = (0..51).map(|i| format!("s_{i}")).collect();
    let r_many = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 7, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": too_many } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_many["result"]["isError"], true);

    let r_unknown = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 8, "method": "tools/call",
                "params": { "name": "lody_session_list", "arguments": { "bogusField": 1 } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_unknown["result"]["isError"], true);

    assert_eq!(
        stub.captured.lock().unwrap().as_slice(),
        &[
            "list:Some(\"busy\")",
            "status:sess_cur",
            "history:sess_cur:Some(\"compact\")",
            "history:other:None",
        ]
    );
}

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
    assert_eq!(base_res["lifecycle"]["canRemoteRestart"], false);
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
        ("sorbet/credentials-list", json!({})),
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
        assert_eq!(v["error"], "Sorbet credentials unsupported");
    }

    let (ac_prep_code, ac_prep_body) = send_unix_http(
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
    assert_eq!(ac_prep_code, 200, "{ac_prep_body}");
    assert_eq!(
        serde_json::from_str::<Value>(&ac_prep_body).unwrap()["error"],
        "e2ee_feature_unavailable"
    );
    let (ac_bad_code, _) = send_unix_http(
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
    assert_eq!(ac_bad_code, 400);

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
#[test]
fn live_daemon_machine_rpc_session_call_tool_parity_and_guards() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-call-tool");
    let home_dir = sandbox.path().join("h-call-tool");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let fixed_machine_id = "machine-rpc-call-tool-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let event_log = sandbox.path().join("call-tool-acp-events.jsonl");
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

    // 1. Self-claimed ownerSessionId for a nonexistent session must fail closed (never self-authorize).
    let (missing_code, missing_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "nonexistent-call-tool-sid",
            "params": {
                "sessionId": "nonexistent-call-tool-sid",
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": ["nonexistent-call-tool-sid"] }
            }
        })),
    )
    .unwrap();
    assert_eq!(missing_code, 403, "{missing_body}");
    let missing_json: Value = serde_json::from_str(&missing_body).unwrap();
    assert_eq!(missing_json["ok"], false);
    assert_eq!(missing_json["code"], "forbidden");

    // 2. Start a real active session held inside a turn.
    let barrier_dir = sandbox.path().join("call-tool-barrier");
    fs::create_dir_all(&barrier_dir).unwrap();
    let active_sid = "call-tool-live-sess-1";
    let (create_code, create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": active_sid,
            "userTurnId": "turn-call-hold-1",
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

    // 3. Legitimate call: lody_session_status_many returns real active state via session/tool-result.
    let (ok_code, ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [active_sid] }
            }
        })),
    )
    .unwrap();
    assert_eq!(ok_code, 200, "{ok_body}");
    let ok_json: Value = serde_json::from_str(&ok_body).unwrap();
    assert_eq!(ok_json["ok"], true, "{ok_body}");
    assert_eq!(
        ok_json["result"]["type"], "session/tool-result",
        "{ok_body}"
    );
    assert_eq!(ok_json["result"]["isError"], false, "{ok_body}");
    let content_text = ok_json["result"]["content"][0]["text"]
        .as_str()
        .expect("session/tool-result text");
    let status_payload: Value = serde_json::from_str(content_text).expect("parse status payload");
    let item = &status_payload["items"][0];
    assert_eq!(item["sessionId"], active_sid, "{status_payload}");
    assert_eq!(item["ok"], true, "{status_payload}");
    assert_eq!(
        item["value"]["execution"]["executionState"], "busy",
        "{status_payload}"
    );
    assert_eq!(
        item["value"]["execution"]["phase"], "running",
        "{status_payload}"
    );
    assert_eq!(
        item["value"]["execution"]["activeTurnId"], "turn-call-hold-1",
        "{status_payload}"
    );

    // 4. Real side-effecting call: lody_report_preview_candidate persists candidate observable via /session-control.
    let (preview_code, preview_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_report_preview_candidate",
                "arguments": {
                    "host": "127.0.0.1",
                    "port": 4321,
                    "protocol": "http",
                    "path": "/preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(preview_code, 200, "{preview_body}");
    let preview_json: Value = serde_json::from_str(&preview_body).unwrap();
    assert_eq!(preview_json["ok"], true, "{preview_body}");
    assert_eq!(
        preview_json["result"]["type"], "session/tool-result",
        "{preview_body}"
    );
    assert_eq!(preview_json["result"]["isError"], false, "{preview_body}");
    let preview_tool_out: Value = serde_json::from_str(
        preview_json["result"]["content"][0]["text"]
            .as_str()
            .expect("preview tool text"),
    )
    .unwrap();
    assert_eq!(preview_tool_out["ok"], true, "{preview_tool_out}");
    assert_eq!(
        preview_tool_out["candidate"]["sessionId"], active_sid,
        "{preview_tool_out}"
    );
    assert_eq!(preview_tool_out["candidate"]["port"], 4321);

    // 5. Tool-level failure returns session/tool-result with isError: true.
    let (tool_err_code, tool_err_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [] }
            }
        })),
    )
    .unwrap();
    assert_eq!(tool_err_code, 200, "{tool_err_body}");
    let tool_err_json: Value = serde_json::from_str(&tool_err_body).unwrap();
    assert_eq!(tool_err_json["ok"], true, "{tool_err_body}");
    assert_eq!(tool_err_json["result"]["type"], "session/tool-result");
    assert_eq!(tool_err_json["result"]["isError"], true);
    let err_payload: Value = serde_json::from_str(
        tool_err_json["result"]["content"][0]["text"]
            .as_str()
            .expect("tool err text"),
    )
    .unwrap();
    assert_eq!(
        err_payload["error"]["code"], "INVALID_INPUT",
        "{err_payload}"
    );

    // 6. Disallowed / nonexistent tools, malformed params, and missing workdir for attachments fail explicitly.
    for (label, req_payload, expected_status) in [
        (
            "nonexistent tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "nonexistent_tool", "arguments": {} }
            }),
            400,
        ),
        (
            "non-session host tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "read_file", "arguments": { "path": "a" } }
            }),
            400,
        ),
        (
            "lody_help excluded from session/call-tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_help", "arguments": {} }
            }),
            400,
        ),
        (
            "non-object arguments",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": ["bad"] }
            }),
            400,
        ),
        (
            "extra params.userId field rejected",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {}, "userId": "spoof" }
            }),
            400,
        ),
        (
            "missing ownerSessionId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "mismatched ownerSessionId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": "other-session-id",
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "wrong workspaceId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "ws-other",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "wrong machineId",
            json!({
                "method": "session/call-tool",
                "machineId": "other-machine",
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "attachments without session workdir",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": {
                    "sessionId": active_sid,
                    "name": "lody_session_chat",
                    "arguments": { "sessionId": active_sid, "prompt": "hi", "attachments": [] }
                }
            }),
            503,
        ),
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&req_payload),
        )
        .unwrap();
        assert_eq!(code, expected_status, "case '{label}' body={body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], false, "case '{label}' body={body}");
    }

    // Wrong local IPC token rejected.
    let (unauth_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        Some("wrong-token"),
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(unauth_code, 401);

    // 7. Session driven by a different local userId is rejected in local platform mode.
    let other_barrier = sandbox.path().join("call-tool-other-user-barrier");
    fs::create_dir_all(&other_barrier).unwrap();
    let other_sid = "call-tool-other-user-sess";
    let (other_create_code, other_create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": other_sid,
            "userTurnId": "turn-other-user-1",
            "userId": "different-local-user",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", other_barrier.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(other_create_code, 200, "{other_create_body}");
    let other_entered = other_barrier.join("entered");
    let other_deadline = Instant::now() + Duration::from_secs(10);
    while !other_entered.exists() {
        assert!(
            Instant::now() < other_deadline,
            "other-user ACP did not enter HOLD"
        );
        std::thread::yield_now();
    }
    let (other_user_code, other_user_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": { "sessionId": other_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(other_user_code, 403, "{other_user_body}");
    let (other_preview_code, other_preview_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": {
                "sessionId": other_sid,
                "name": "lody_report_preview_candidate",
                "arguments": {
                    "targetUrl": "http://127.0.0.1:4321",
                    "label": "forbidden-preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(other_preview_code, 403, "{other_preview_body}");
    let (spoof_param_code, spoof_param_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": {
                "sessionId": other_sid,
                "name": "lody_report_preview_candidate",
                "userId": "other-user",
                "arguments": {
                    "targetUrl": "http://127.0.0.1:4321",
                    "label": "spoofed-param-preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(spoof_param_code, 400, "{spoof_param_body}");
    fs::write(other_barrier.join("release"), "done").unwrap();

    // 8. Release the active session's HOLD barrier; once idle, session/call-tool must reject.
    fs::write(barrier_dir.join("release"), "done").unwrap();
    let idle_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (hist_code, hist_body) = send_unix_http(
            control_sock,
            "POST",
            "/session-control",
            tok,
            Some(&json!({
                "type": "session/history",
                "workspaceId": "local",
                "sessionId": active_sid,
            })),
        )
        .unwrap();
        let handled = hist_code == 200
            && serde_json::from_str::<Value>(&hist_body)
                .ok()
                .and_then(|v| {
                    v["responses"][0]["items"].as_array().map(|items| {
                        items.iter().any(|item| {
                            item["id"] == "turn-call-hold-1" && item["status"] == "handled"
                        })
                    })
                })
                .unwrap_or(false);
        if handled {
            break;
        }
        assert!(
            Instant::now() < idle_deadline,
            "session did not settle after barrier release"
        );
        std::thread::yield_now();
    }

    let (idle_code, idle_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [active_sid] }
            }
        })),
    )
    .unwrap();
    assert_eq!(idle_code, 403, "idle session must be rejected: {idle_body}");
}

#[tokio::test]
async fn execute_session_call_tool_rejects_unauth_or_mismatched_account_before_tool_dispatch() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, MachineId, McpSessionReadOutcome,
        PortError, PortErrorKind, PortResult, SessionId, SessionToolInvocationContext, TurnId,
        UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, SessionCallToolRequest, execute_session_call_tool};
    use parking_lot::Mutex;
    use std::path::PathBuf;
    use std::sync::Arc;

    struct IsolatedAuthService {
        active_turn_user: Mutex<String>,
        authenticated: Mutex<bool>,
        reported_candidates: Mutex<Vec<String>>,
    }

    impl ApplicationService for IsolatedAuthService {
        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::McpGetSessionStatuses { session_ids, .. } => {
                    let items: Vec<Value> = session_ids
                        .into_iter()
                        .map(|sid| json!({ "sessionId": sid, "ok": true, "value": { "execution": { "executionState": "busy" } } }))
                        .collect();
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": items }),
                    }))
                }
                AppQuery::McpListSessions { .. } => {
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": [] }),
                    }))
                }
                _ => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unexpected query in isolated session/call-tool test",
                )),
            }
        }

        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            command: AppCommand,
        ) -> PortResult<AppResponse> {
            match command {
                AppCommand::ReportPreviewCandidate { candidate, .. } => {
                    self.reported_candidates
                        .lock()
                        .push(format!("{}:{}", candidate.session_id.0, candidate.port));
                    Ok(AppResponse::PreviewCandidateReported(candidate))
                }
                _ => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unexpected command in isolated session/call-tool test",
                )),
            }
        }

        fn resolve_session_tool_invocation_context(
            &self,
            caller: &VerifiedPrincipal,
            workspace_id: &WorkspaceId,
            session_id: &SessionId,
        ) -> PortResult<SessionToolInvocationContext> {
            if !*self.authenticated.lock() {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an authenticated account",
                ));
            }
            let expected_uid = match caller {
                VerifiedPrincipal::LocalHost { account_id, .. }
                | VerifiedPrincipal::AgentSession { account_id, .. } => account_id
                    .as_ref()
                    .map(|u| u.0.trim())
                    .filter(|u| !u.is_empty()),
                _ => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "remote principals cannot invoke local session/call-tool",
                    ));
                }
            }
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an established daemon account",
                )
            })?;
            let turn_uid = self.active_turn_user.lock().clone();
            if turn_uid != expected_uid {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Session tool caller does not match active Turn user",
                ));
            }
            Ok(SessionToolInvocationContext {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                machine_id: MachineId("m-isolated".to_string()),
                turn_id: Some(TurnId("t-1".to_string())),
                requester_user_id: UserId(turn_uid),
                workdir: None,
                fallback_workdir: PathBuf::from("."),
            })
        }
    }

    let svc = Arc::new(IsolatedAuthService {
        active_turn_user: Mutex::new("u-owner".to_string()),
        authenticated: Mutex::new(true),
        reported_candidates: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&svc) as Arc<dyn ApplicationService>, "0.1.0");
    let ws = WorkspaceId("ws-isolated".to_string());
    let sid = SessionId("sess-isolated".to_string());

    // Authorized read-only tool returns real status.
    let ok = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        expected_turn_id: Some("t-1"),
        tool_name: "lody_session_status_many",
        arguments: &json!({ "sessionIds": ["sess-isolated"] }),
    })
    .await
    .expect("authorized user must succeed");
    assert!(!ok.is_error);

    // Mismatched turn user rejects before dispatch and produces zero tool side effects.
    *svc.active_turn_user.lock() = "u-other".to_string();
    let mismatch = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            machine_id: MachineId("m-isolated".to_string()),
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        expected_turn_id: Some("t-1"),
        tool_name: "lody_report_preview_candidate",
        arguments: &json!({
            "targetUrl": "http://127.0.0.1:4321",
            "label": "must-not-run"
        }),
    })
    .await
    .expect_err("mismatched turn user must fail");
    assert_eq!(mismatch.kind, PortErrorKind::Forbidden);
    assert!(
        svc.reported_candidates.lock().is_empty(),
        "rejected mismatch must not trigger tool side effects"
    );

    // Unauthenticated daemon fails closed with zero side effects even when turn user matches.
    *svc.active_turn_user.lock() = "u-owner".to_string();
    *svc.authenticated.lock() = false;
    let unauth = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws,
        session_id: sid,
        expected_turn_id: Some("t-1"),
        tool_name: "lody_report_preview_candidate",
        arguments: &json!({
            "targetUrl": "http://127.0.0.1:4321",
            "label": "must-not-run-unauth"
        }),
    })
    .await
    .expect_err("unauthenticated daemon must fail closed");
    assert_eq!(unauth.kind, PortErrorKind::Unauthorized);
    assert!(
        svc.reported_candidates.lock().is_empty(),
        "rejected unauth call must not trigger tool side effects"
    );
}
