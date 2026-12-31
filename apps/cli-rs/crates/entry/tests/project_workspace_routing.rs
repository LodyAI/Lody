#![cfg(unix)]
#![allow(clippy::disallowed_methods)]

use lody_entry::{
    DaemonRunMetadata, LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION, probe_live_daemon,
    query_live_daemon_machine_id, send_unix_http,
};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

const A: &str = "cloud-a";
const B: &str = "cloud-b";

fn lody_binary_is_fresh(bin_path: &Path, stamp_path: &Path) -> bool {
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

fn lody_binary() -> PathBuf {
    static BIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let profile = std::env::current_exe()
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
            .unwrap_or_else(|| root.join("target").join("debug"));
        let bin = profile.join(if cfg!(windows) { "lody.exe" } else { "lody" });
        let stamp = profile.join(".lody-test-bin-lody.stamp");
        if !lody_binary_is_fresh(&bin, &stamp) {
            let lock_path = profile.join(".lody-test-bin-lody.lock");
            let lock_file = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&lock_path)
                .expect("open lody build lock");
            let mut lock = fd_lock::RwLock::new(lock_file);
            let _lock_guard = lock.write().expect("acquire lody build lock");
            if !lody_binary_is_fresh(&bin, &stamp) {
                let mut build = Command::new(env!("CARGO"));
                build
                    .current_dir(&root)
                    .args(["build", "--locked", "-p", "lody"]);
                if profile.file_name().and_then(|n| n.to_str()) == Some("release") {
                    build.arg("--release");
                }
                assert!(build.status().unwrap().success());
                drop(fs::write(&stamp, b"ok"));
            }
        }
        assert!(bin.exists(), "expected lody binary at {}", bin.display());
        bin
    })
    .clone()
}

struct TestMachine {
    binary: PathBuf,
    data: PathBuf,
    home: PathBuf,
}

impl TestMachine {
    fn lody(&self) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.env("HOME", &self.home)
            .env("LODY_DATA_DIR", &self.data)
            .env("LODY_PLATFORM", "local");
        cmd
    }

    fn write_catalog(&self, b_state: &str) {
        fs::write(
            self.data.join("workspace-catalog.json"),
            json!({
                "version": 1,
                "identity": {"userId": "test-cloud-account"},
                "workspaces": [
                    {"workspaceId": A, "name": "Workspace A", "slug": "a", "contentMode": "plaintext", "state": "active"},
                    {"workspaceId": B, "name": "Workspace B", "slug": "b", "contentMode": "plaintext", "state": b_state},
                ]
            }).to_string(),
        ).unwrap();
    }

    fn start_daemon(&self) -> Daemon {
        let mut guard = Daemon {
            child: self
                .lody()
                .args(["daemon", "run"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
            meta: None,
        };
        let deadline = Instant::now() + Duration::from_secs(15);
        guard.meta = Some(loop {
            if let Some(meta) = probe_live_daemon(&self.data) {
                assert_eq!(meta.pid, guard.child.id());
                break meta;
            }
            assert!(
                guard.child.try_wait().unwrap().is_none(),
                "daemon exited before readiness"
            );
            assert!(Instant::now() < deadline, "daemon readiness timed out");
            std::thread::yield_now();
        });
        guard
    }
}

struct Daemon {
    child: Child,
    meta: Option<DaemonRunMetadata>,
}

impl Daemon {
    fn control(&self, route: &str, payload: Value) -> Value {
        let meta = self.meta.as_ref().unwrap();
        let (status, body) = send_unix_http(
            Path::new(&meta.control_socket_path),
            "POST",
            route,
            meta.token.as_deref(),
            Some(&payload),
        )
        .unwrap();
        assert_eq!(status, 200, "{body}");
        serde_json::from_str(&body).unwrap()
    }

    fn subscribe_project_flock(&self, workspace: &str) -> BufReader<UnixStream> {
        let meta = self.meta.as_ref().unwrap();
        let mid = query_live_daemon_machine_id(meta).unwrap();
        let socket = UnixStream::connect(meta.data_plane_socket_path.as_ref().unwrap()).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut reader = BufReader::new(socket);
        writeln!(
            reader.get_mut(),
            "{}",
            json!({"type": "authenticate", "token": meta.token})
        )
        .unwrap();
        assert_eq!(read_frame(&mut reader)["type"], "authenticated");
        writeln!(
            reader.get_mut(),
            "{}",
            json!({
                "type": "join",
                "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                "workspaceId": workspace,
                "peerId": "project-workspace-test",
                "requestId": "join-projects",
                "room": {"scope": "flock-doc", "flockDocId": format!("{workspace}:mf:{mid}")},
            })
        )
        .unwrap();
        loop {
            let frame = read_frame(&mut reader);
            assert_ne!(frame["type"], "error", "{frame}");
            if frame["type"] == "joined" {
                assert_eq!(frame["workspaceId"], workspace);
                return reader;
            }
        }
    }

    fn stop(mut self) {
        assert_eq!(self.control("/daemon-shutdown", json!({}))["ok"], true);
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(status.success(), "{status}");
                break;
            }
            assert!(Instant::now() < deadline, "daemon shutdown timed out");
            std::thread::yield_now();
        }
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

fn read_frame(reader: &mut BufReader<UnixStream>) -> Value {
    let mut line = String::new();
    assert_ne!(reader.read_line(&mut line).unwrap(), 0, "data plane closed");
    serde_json::from_str(&line).unwrap()
}

fn cli_json(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn assert_workspace_required(output: Output) {
    assert!(
        !output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains("specify --workspace <id>"));
}

fn assert_offline_projects(machine: &TestMachine, workspace: &str, expected: &[&str]) {
    let listed = cli_json(
        machine
            .lody()
            .args(["project", "list", "--workspace", workspace, "--json"])
            .output()
            .unwrap(),
    );
    let projects = listed["projects"].as_array().unwrap();
    let names: Vec<_> = projects
        .iter()
        .map(|row| row["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, expected);
}

fn project_control(daemon: &Daemon, payload: Value) -> Value {
    daemon.control("/project-control", payload)
}

fn assert_live_projects(daemon: &Daemon, workspace: &str, expected: &[&str]) {
    let response = project_control(
        daemon,
        json!({"type": "local-project/list", "workspaceId": workspace}),
    );
    assert_eq!(response["ok"], true, "{response}");
    let groups = response["result"]["workspaces"].as_array().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["workspaceId"], workspace);
    let names: Vec<_> = groups[0]["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, expected);
}

#[test]
fn local_list_groups_same_named_projects_by_workspace_across_restart_and_deletion() {
    let sandbox = tempfile::tempdir().unwrap();
    let machine = TestMachine {
        binary: lody_binary(),
        data: sandbox.path().join("d"),
        home: sandbox.path().join("h"),
    };
    fs::create_dir(&machine.data).unwrap();
    fs::create_dir(&machine.home).unwrap();
    let catalog = machine.data.join("workspace-catalog.json");
    fs::write(
        &catalog,
        json!({
            "version": 1,
            "identity": {"userId": "local:test"},
            "workspaces": [
                {"workspaceId": "lw_a", "name": "Zulu", "state": "active"},
                {"workspaceId": "lw_b", "name": "Alpha", "contentMode": "plaintext", "state": "active"},
            ]
        }).to_string(),
    ).unwrap();
    let daemon = machine.start_daemon();
    let list = |daemon: &Daemon| {
        let reply = project_control(daemon, json!({"type": "local-project/list"}));
        assert_eq!(reply["ok"], true, "{reply}");
        reply["result"]["workspaces"].clone()
    };
    let register = |workspace: &str| {
        let path = sandbox.path().join(workspace).join("shared");
        fs::create_dir_all(&path).unwrap();
        let added = project_control(
            &daemon,
            json!({
                "type": "local-project/add", "workspace": workspace, "rootPath": path,
            }),
        );
        assert_eq!(
            added["result"]["workspaceIds"],
            json!([workspace]),
            "{added}"
        );
        json!({
            "localProjectId": added["result"]["localProjectId"],
            "name": "shared",
            "rootPath": path.canonicalize().unwrap(),
        })
    };
    let a = register("lw_a");
    let a_group = json!({"workspaceId": "lw_a", "workspaceName": "Zulu", "projects": [a]});
    assert_eq!(list(&daemon), json!([a_group]));
    let b = register("lw_b");
    let b_group = json!({"workspaceId": "lw_b", "workspaceName": "Alpha", "projects": [b]});
    let legacy = register("local");
    let legacy_group =
        json!({"workspaceId": "local", "workspaceName": "Local Workspace", "projects": [legacy]});
    let expected = json!([b_group, legacy_group, a_group]);
    assert_eq!(list(&daemon), expected);
    assert_live_projects(&daemon, "lw_a", &["shared"]);
    assert_live_projects(&daemon, "local", &["shared"]);
    for invalid in [json!(42), json!(" "), json!("lw_missing")] {
        let refused = project_control(
            &daemon,
            json!({"type": "local-project/list", "workspace": invalid}),
        );
        assert_eq!(refused["ok"], false, "{refused}");
    }
    daemon.stop();

    let offline = cli_json(
        machine
            .lody()
            .args(["project", "list", "--json"])
            .output()
            .unwrap(),
    );
    let rows = offline["projects"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["workspaceId"], "lw_b");
    assert_eq!(rows[0]["project_id"], b["localProjectId"]);

    let daemon = machine.start_daemon();
    let cli = cli_json(
        machine
            .lody()
            .args(["project", "list", "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(cli["result"]["workspaces"], expected);
    let removed = project_control(
        &daemon,
        json!({
            "type": "local-project/delete", "workspaceId": "lw_b", "localProjectId": b["localProjectId"],
        }),
    );
    assert_eq!(removed["ok"], true, "{removed}");
    assert_live_projects(&daemon, "lw_b", &[]);
    assert_eq!(list(&daemon), json!([legacy_group, a_group]));

    let mut narrowed: Value = serde_json::from_slice(&fs::read(&catalog).unwrap()).unwrap();
    narrowed["workspaces"][0]["state"] = json!("remote_missing");
    fs::write(&catalog, narrowed.to_string()).unwrap();
    assert_eq!(list(&daemon), json!([legacy_group]));
    narrowed["workspaces"].as_array_mut().unwrap().push(json!({
        "workspaceId": "local", "state": "remote_missing"
    }));
    fs::write(&catalog, narrowed.to_string()).unwrap();
    assert_eq!(list(&daemon), json!([]));
    fs::write(&catalog, b"{").unwrap();
    let refused = project_control(&daemon, json!({"type": "local-project/list"}));
    assert_eq!(refused["error"], "daemon_unavailable", "{refused}");
    daemon.stop();
}

#[test]
fn local_session_reads_and_writes_bind_to_existing_owned_sessions_after_restart() {
    let sandbox = tempfile::tempdir().unwrap();
    let machine = TestMachine {
        binary: lody_binary(),
        data: sandbox.path().join("d"),
        home: sandbox.path().join("h"),
    };
    fs::create_dir(&machine.data).unwrap();
    fs::create_dir(&machine.home).unwrap();
    let daemon = machine.start_daemon();
    let listing = daemon.control("/local-workspace-control", json!({"type":"list"}));
    let default = listing["result"]["workspaces"][0]["workspaceId"]
        .as_str()
        .unwrap();
    let folder = daemon.control(
        "/local-workspace-control",
        json!({"type":"create", "directory":sandbox.path().join("notes"), "name":"Notes"}),
    );
    let notes = folder["result"]["workspaceId"].as_str().unwrap();
    for (ws, sid) in [
        ("local", "legacy"),
        (default, "default"),
        (default, "foreign"),
        (notes, "folder"),
    ] {
        let result = daemon.control(
            "/session-control",
            json!({
                "type": "session/create", "workspaceId": ws, "sessionId": sid,
                "userTurnId": format!("turn-{sid}"),
                "userId": (sid == "foreign").then_some("local:other"),
                "acpSessionConfig": { "cliType": "custom", "prompt": format!("message-{sid}") }
            }),
        );
        assert_eq!(result["responses"][1]["success"], true, "{result}");
    }
    daemon.stop();

    let daemon = machine.start_daemon();
    let meta = daemon.meta.as_ref().unwrap();
    let post = |payload: Value| {
        send_unix_http(
            Path::new(&meta.control_socket_path),
            "POST",
            "/session-control",
            meta.token.as_deref(),
            Some(&payload),
        )
        .unwrap()
    };
    for kind in ["session/status", "session/cli-history", "session/history"] {
        let read =
            |ws: &str, sid: &str| post(json!({"type":kind, "workspaceId":ws, "sessionId":sid}));
        for (selector, sid, expected) in [
            ("local", "legacy", "local"),
            ("local", "default", default),
            (notes, "folder", notes),
        ] {
            let (status, body) = read(selector, sid);
            assert_eq!(status, 200, "{kind} {selector} {sid}: {body}");
            let reply: Value = serde_json::from_str(&body).unwrap();
            if kind == "session/history" {
                let user = &reply["responses"][0]["items"][0];
                assert_eq!(user["role"], "user", "{reply}");
                assert_eq!(
                    user["items"][0]["text"],
                    format!("message-{sid}"),
                    "{reply}"
                );
            } else {
                assert_eq!(reply["responses"][0]["workspaceId"], expected, "{reply}");
                if kind == "session/cli-history" {
                    let user = &reply["responses"][0]["result"]["items"][0];
                    assert_eq!(user["role"], "user", "{reply}");
                    assert_eq!(user["text"], format!("message-{sid}"), "{reply}");
                }
            }
        }
        for (selector, sid) in [
            ("local", "folder"),
            ("local", "foreign"),
            (notes, "default"),
            (default, "legacy"),
        ] {
            let (status, body) = read(selector, sid);
            if kind == "session/history" {
                assert_eq!(status, 200, "{kind} {selector} {sid}: {body}");
                let reply: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(reply["responses"][0]["items"], json!([]), "{reply}");
            } else {
                assert_eq!(status, 404, "{kind} {selector} {sid}: {body}");
            }
        }
        for sid in ["default", "legacy"] {
            let (status, body) = post(json!({
                "type": kind, "workspaceId": "local", "sessionId": sid, "machineId": "wrong-owner"
            }));
            assert_eq!(status, 403, "{kind} {sid} machineId: {body}");
        }
    }

    for kind in [
        "session/chat",
        "session/steer",
        "session/cancel",
        "session/archive",
    ] {
        let mut request = json!({
            "type":kind, "workspaceId":"local", "sessionId":"default",
            "userTurnId":"must-not-admit", "acpSessionConfig":{"prompt":"denied"}
        });
        for key in ["machineId", "userId"] {
            let mut wrong_owner = request.clone();
            wrong_owner[key] = json!("wrong-owner");
            let (status, body) = post(wrong_owner);
            assert_eq!(status, 403, "{kind} {key}: {body}");
        }
        let mut legacy_wrong_mid = request.clone();
        legacy_wrong_mid["sessionId"] = json!("legacy");
        legacy_wrong_mid["machineId"] = json!("wrong-owner");
        let (status, body) = post(legacy_wrong_mid);
        assert_eq!(status, 403, "{kind} legacy machineId: {body}");
        for sid in ["foreign", "folder", "missing"] {
            request["sessionId"] = json!(sid);
            let (status, body) = post(request.clone());
            if kind == "session/steer" {
                assert_eq!(status, 200, "{kind} {sid}: {body}");
                let reply: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(reply["responses"][0]["applied"], false, "{reply}");
                assert_eq!(
                    reply["responses"][0]["disposition"], "no-active-turn",
                    "{reply}"
                );
            } else {
                assert_eq!(status, 404, "{kind} {sid}: {body}");
            }
        }
    }

    let catalog_path = machine.data.join("workspace-catalog.json");
    let original_catalog = fs::read(&catalog_path).unwrap();
    let original_doc: Value = serde_json::from_slice(&original_catalog).unwrap();
    let mut with_cloud = original_doc.clone();
    with_cloud["workspaces"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "workspaceId": "cloud-spoof", "slug": "local", "role": "owner",
            "contentMode": "plaintext", "state": "active"
        }));
    fs::write(&catalog_path, serde_json::to_vec(&with_cloud).unwrap()).unwrap();
    let (status, body) =
        post(json!({"type":"session/status", "workspaceId":"local", "sessionId":"default"}));
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["responses"][0]["workspaceId"],
        default
    );

    let mut ambiguous = original_doc;
    ambiguous["workspaces"].as_array_mut().unwrap().push(json!({
        "workspaceId": "lw_ambiguous", "slug": "local", "role": "owner",
        "contentMode": "plaintext", "state": "active"
    }));
    fs::write(&catalog_path, serde_json::to_vec(&ambiguous).unwrap()).unwrap();
    let (status, body) =
        post(json!({"type":"session/status", "workspaceId":"local", "sessionId":"default"}));
    assert_eq!(status, 404, "{body}");
    let (status, body) =
        post(json!({"type":"session/status", "workspaceId":default, "sessionId":"default"}));
    assert_eq!(status, 200, "{body}");

    fs::write(&catalog_path, &original_catalog).unwrap();
    let moves_dir = machine.data.join("workspace-moves");
    fs::create_dir_all(&moves_dir).unwrap();
    let move_path = moves_dir.join(format!("{default}.json"));
    for raw in [
        br#"{"#.as_slice(),
        br#"{"targetWorkspaceId":"cloud-1","state":"moved"}"#.as_slice(),
    ] {
        fs::write(&move_path, raw).unwrap();
        let (status, body) =
            post(json!({"type":"session/status", "workspaceId":"local", "sessionId":"default"}));
        assert_eq!(status, 404, "{body}");
    }
    fs::remove_file(&move_path).unwrap();

    for (sid, ws) in [("legacy", "local"), ("default", default)] {
        let mut chat = json!({
            "type":"session/chat", "workspaceId":"local", "sessionId":sid,
            "userTurnId":format!("next-{sid}"),
            "acpSessionConfig":{"prompt":format!("follow-up-{sid}")}
        });
        let result = daemon.control("/session-control", chat.clone());
        assert_eq!(result["responses"][1]["success"], true, "{result}");
        let history = daemon.control(
            "/session-control",
            json!({"type":"session/cli-history", "workspaceId":ws, "sessionId":sid}),
        );
        let prompts: Vec<_> = history["responses"][0]["result"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["role"] == "user")
            .map(|item| item["text"].as_str().unwrap())
            .collect();
        assert_eq!(
            prompts,
            [format!("message-{sid}"), format!("follow-up-{sid}")]
        );

        daemon.control(
            "/session-control",
            json!({"type":"session/archive", "workspaceId":"local", "sessionId":sid}),
        );
        chat["workspaceId"] = json!(ws);
        chat["userTurnId"] = json!(format!("after-archive-{sid}"));
        let (status, body) = post(chat);
        assert_eq!(status, 409, "{sid}: {body}");
    }
    daemon.stop();
}

#[test]
fn cli_and_ipc_route_to_each_workspace_before_and_after_restart() {
    let sandbox = tempfile::tempdir().unwrap();
    let machine = TestMachine {
        binary: lody_binary(),
        data: sandbox.path().join("d"),
        home: sandbox.path().join("h"),
    };
    fs::create_dir(&machine.data).unwrap();
    fs::create_dir(&machine.home).unwrap();
    let local = sandbox.path().join("local-only");
    let alpha = sandbox.path().join("alpha");
    let beta = sandbox.path().join("beta");
    let rejected = sandbox.path().join("rejected");
    for path in [&local, &alpha, &beta, &rejected] {
        fs::create_dir(path).unwrap();
    }

    let added = cli_json(
        machine
            .lody()
            .args(["project", "add"])
            .arg(local)
            .output()
            .unwrap(),
    );
    assert_eq!(added["result"]["workspaceIds"], json!(["local"]));
    machine.write_catalog("remote_missing");
    let added = cli_json(
        machine
            .lody()
            .args(["project", "add"])
            .arg(&alpha)
            .output()
            .unwrap(),
    );
    assert_eq!(added["result"]["workspaceIds"], json!([A]));
    machine.write_catalog("active");
    let added = cli_json(
        machine
            .lody()
            .args(["project", "add", "--workspace", A])
            .arg(&alpha)
            .output()
            .unwrap(),
    );
    assert_eq!(added["result"]["workspaceIds"], json!([A]));
    let alpha_id = added["result"]["localProjectId"].clone();

    assert_workspace_required(
        machine
            .lody()
            .args(["project", "add"])
            .arg(&rejected)
            .output()
            .unwrap(),
    );
    assert_workspace_required(machine.lody().args(["project", "list"]).output().unwrap());
    assert_offline_projects(&machine, A, &["alpha"]);
    assert_offline_projects(&machine, B, &[]);
    assert_offline_projects(&machine, "local", &["local-only"]);

    let daemon = machine.start_daemon();
    let mut replica = daemon.subscribe_project_flock(B);
    let added = cli_json(
        machine
            .lody()
            .args(["project", "add", "--workspace", B])
            .arg(&beta)
            .output()
            .unwrap(),
    );
    assert_eq!(added["result"]["workspaceIds"], json!([B]));
    let beta_id = added["result"]["localProjectId"].as_str().unwrap();
    loop {
        let frame = read_frame(&mut replica);
        if frame["type"] == "update" {
            assert_eq!(frame["workspaceId"], B);
            let entries = frame["payload"]["bundle"]["entries"].as_object().unwrap();
            let key = json!(["localProject", beta_id]).to_string();
            let row = &entries[&key]["d"];
            assert_eq!(row["id"], beta_id);
            assert_eq!(row["name"], "beta");
            assert_eq!(row["rootPath"], json!(beta.canonicalize().unwrap()));
            assert!(row["createdAtMs"].is_number());
            break;
        }
    }
    drop(replica);

    assert_workspace_required(machine.lody().args(["project", "list"]).output().unwrap());
    let refused = project_control(
        &daemon,
        json!({"type": "local-project/add", "rootPath": rejected}),
    );
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"], "workspace_required", "{refused}");
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("specify --workspace")
    );
    assert_eq!(
        refused["data"]["candidates"],
        json!([
            {"id": A, "slug": "a", "name": "Workspace A"},
            {"id": B, "slug": "b", "name": "Workspace B"},
        ]),
        "{refused}"
    );
    let shared_all = sandbox.path().join("shared-all");
    fs::create_dir(&shared_all).unwrap();
    let added_all = project_control(
        &daemon,
        json!({"type": "local-project/add", "rootPath": shared_all, "allWorkspaces": true}),
    );
    assert_eq!(added_all["ok"], true, "{added_all}");
    assert_eq!(added_all["result"]["workspaceIds"], json!([A, B]));
    let listed_all = project_control(
        &daemon,
        json!({"type": "local-project/list", "allWorkspaces": true}),
    );
    assert_eq!(listed_all["ok"], true, "{listed_all}");
    let listed_all_ws: Vec<_> = listed_all["result"]["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["workspaceId"].as_str().unwrap())
        .collect();
    assert_eq!(listed_all_ws, vec![A, B]);
    let shared_all_id = added_all["result"]["localProjectId"].as_str().unwrap();
    // A name is the workspace's own, and adding the folder again keeps it.
    let rename = |name: &str| {
        project_control(
            &daemon,
            json!({
                "type": "local-project/rename", "workspaceId": A,
                "localProjectId": shared_all_id, "name": name,
            }),
        )
    };
    assert_eq!(rename("  My \n app ")["result"]["name"], "My app");
    let meta = daemon.meta.as_ref().unwrap();
    let (status, body) = send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/project-control",
        meta.token.as_deref(),
        Some(&json!({
            "type": "local-project/rename", "workspaceId": A,
            "localProjectId": shared_all_id, "name": "  ",
        })),
    )
    .unwrap();
    assert_eq!(status, 400, "{body}");
    for (workspace, name) in [(A, "My app"), (B, "shared-all")] {
        let added = project_control(
            &daemon,
            json!({"type": "local-project/add", "rootPath": shared_all, "workspace": workspace}),
        );
        assert_eq!(added["result"]["name"], name, "{added}");
    }
    let named = project_control(
        &daemon,
        json!({
            "type": "local-project/add", "rootPath": shared_all, "workspace": A, "name": "Named",
        }),
    );
    assert_eq!(named["result"]["name"], "Named", "{named}");
    // Clean up shared-all from A and B so the assertions below stay unchanged.
    for ws in [A, B] {
        let rm = project_control(
            &daemon,
            json!({"type": "local-project/delete", "workspaceId": ws, "localProjectId": shared_all_id}),
        );
        assert_eq!(rm["ok"], true, "{rm}");
    }
    let wrong_delete = project_control(
        &daemon,
        json!({
            "type": "local-project/delete", "workspaceId": B, "localProjectId": alpha_id,
        }),
    );
    assert_eq!(wrong_delete["error"], "local_project_not_found");
    assert_live_projects(&daemon, A, &["alpha"]);
    assert_live_projects(&daemon, B, &["beta"]);
    assert_live_projects(&daemon, "local", &["local-only"]);
    let listed = cli_json(
        machine
            .lody()
            .args(["project", "list", "--workspace", B])
            .output()
            .unwrap(),
    );
    assert_eq!(
        listed["result"]["workspaces"][0]["projects"][0]["localProjectId"],
        beta_id
    );
    daemon.stop();

    assert_offline_projects(&machine, A, &["alpha"]);
    assert_offline_projects(&machine, B, &["beta"]);
    let daemon = machine.start_daemon();
    assert_live_projects(&daemon, A, &["alpha"]);
    assert_live_projects(&daemon, B, &["beta"]);
    assert_live_projects(&daemon, "local", &["local-only"]);
    let deleted = project_control(
        &daemon,
        json!({
            "type": "local-project/delete", "workspaceId": B, "localProjectId": beta_id,
        }),
    );
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert_live_projects(&daemon, A, &["alpha"]);
    assert_live_projects(&daemon, B, &[]);
    daemon.stop();
}

#[test]
fn automation_control_error_shape_and_session_inbox_deliver_contract() {
    let sandbox = tempfile::tempdir().unwrap();
    let machine = TestMachine {
        binary: lody_binary(),
        data: sandbox.path().join("d"),
        home: sandbox.path().join("h"),
    };
    fs::create_dir(&machine.data).unwrap();
    fs::create_dir(&machine.home).unwrap();
    let daemon = machine.start_daemon();
    let meta = daemon.meta.as_ref().unwrap();
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    // 1. /automation-control machine mismatch returns 403 with strictly { ok, error }
    let (status, body) = send_unix_http(
        control_sock,
        "POST",
        "/automation-control",
        tok,
        Some(&json!({
            "machineId": "wrong-machine",
            "workspaceId": "local",
            "command": { "type": "list" }
        })),
    )
    .unwrap();
    assert_eq!(status, 403, "{body}");
    let parsed: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(
        parsed.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["error", "ok"],
        "{parsed}"
    );
    assert_eq!(parsed["ok"], false);

    // 2. /session-inbox-deliver rejects unknown fields and blank messages with 400 retry
    let (status, body) = send_unix_http(
        control_sock,
        "POST",
        "/session-inbox-deliver",
        tok,
        Some(&json!({
            "source": "external",
            "sessionId": "s1",
            "message": "   "
        })),
    )
    .unwrap();
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({"status": "retry", "reason": "invalid_request"})
    );

    // 3. /session-inbox-deliver returns unsubscribe for an unknown session
    let (status, body) = send_unix_http(
        control_sock,
        "POST",
        "/session-inbox-deliver",
        tok,
        Some(&json!({
            "source": "external",
            "sessionId": "missing-session",
            "message": "hello"
        })),
    )
    .unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({"status": "unsubscribe", "reason": "session_not_found"})
    );

    // 4. Create a real local session via /session-control, deliver with dedupeKey,
    //    verify deduplication, then archive it and verify unsubscribe.
    let mid = query_live_daemon_machine_id(meta).unwrap();
    let (create_status, create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "machineId": mid,
            "workspaceId": "local",
            "sessionId": "inbox-sess-1",
            "userTurnId": "turn-seed-1",
            "prompt": "seed",
        })),
    )
    .unwrap();
    assert_eq!(create_status, 200, "{create_body}");

    let deliver_req = json!({
        "source": "ryugi",
        "sessionId": "inbox-sess-1",
        "message": "External event payload",
        "dedupeKey": "evt-99",
        "metadata": {
            "label": "Ryugi",
            "artifact": "board-1",
            "eventType": "comment"
        }
    });
    let (st1, body1) = send_unix_http(
        control_sock,
        "POST",
        "/session-inbox-deliver",
        tok,
        Some(&deliver_req),
    )
    .unwrap();
    assert_eq!(st1, 200, "{body1}");
    let v1: Value = serde_json::from_str(&body1).unwrap();
    assert_eq!(v1["status"], "queued", "{v1}");
    assert_eq!(v1["sessionId"], "inbox-sess-1");
    assert!(v1.get("deduplicated").is_none(), "{v1}");
    let turn_id = v1["userTurnId"].as_str().unwrap().to_string();
    assert_eq!(turn_id.len(), 36);

    // Same dedupeKey is idempotent and returns the same userTurnId with deduplicated: true
    let (st2, body2) = send_unix_http(
        control_sock,
        "POST",
        "/session-inbox-deliver",
        tok,
        Some(&deliver_req),
    )
    .unwrap();
    assert_eq!(st2, 200, "{body2}");
    let v2: Value = serde_json::from_str(&body2).unwrap();
    assert_eq!(
        v2,
        json!({
            "status": "queued",
            "sessionId": "inbox-sess-1",
            "userTurnId": turn_id,
            "deduplicated": true
        })
    );

    // Archive the session -> subsequent delivery returns unsubscribe: session_archived
    let archived = cli_json(
        machine
            .lody()
            .args(["session", "archive", "inbox-sess-1", "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(archived["success"], true, "{archived}");
    let (st3, body3) = send_unix_http(
        control_sock,
        "POST",
        "/session-inbox-deliver",
        tok,
        Some(&json!({
            "source": "ryugi",
            "sessionId": "inbox-sess-1",
            "message": "After archive"
        })),
    )
    .unwrap();
    assert_eq!(st3, 200, "{body3}");
    assert_eq!(
        serde_json::from_str::<Value>(&body3).unwrap(),
        json!({"status": "unsubscribe", "reason": "session_archived"})
    );

    daemon.stop();
}

#[test]
fn ts_catalog_without_content_mode_routes_plaintext_cloud_and_gates_e2ee() {
    let sandbox = tempfile::tempdir().unwrap();
    let machine = TestMachine {
        binary: lody_binary(),
        data: sandbox.path().join("d"),
        home: sandbox.path().join("h"),
    };
    fs::create_dir(&machine.data).unwrap();
    fs::create_dir(&machine.home).unwrap();
    let proj_a = sandbox.path().join("proj-a");
    let proj_b = sandbox.path().join("proj-b");
    fs::create_dir(&proj_a).unwrap();
    fs::create_dir(&proj_b).unwrap();

    let ws_a = "js73gw0fg93wm54pytd0fpx9998mspgd";
    let ws_b = "js77c9tv90gy1e2qsbznsaaks98msf66";
    let ws_marker = "ws-e2ee-marker";
    let ws_bound = "legacy-ws-probe";

    let bound_dir = machine.data.join("e2ee/acc-hash").join(ws_bound);
    fs::create_dir_all(&bound_dir).unwrap();
    fs::write(bound_dir.join("binding.json"), "{}").unwrap();
    fs::write(machine.data.join("e2ee/controller-index.json"), "{}").unwrap();

    let catalog = machine.data.join("workspace-catalog.json");
    let write_catalog = |include_b: bool| {
        let mut rows = vec![
            json!({
                "workspaceId": ws_a,
                "name": "TS Cloud A",
                "slug": "ts-cloud-a",
                "role": "owner",
                "state": "active",
                "cachedAt": 1798226240000i64
            }),
            json!({
                "workspaceId": ws_marker,
                "name": "E2EE Marker",
                "slug": "e2ee-marker",
                "role": "owner",
                "state": "active",
                "genesisHash": "aa".repeat(32)
            }),
            json!({
                "workspaceId": ws_bound,
                "name": "Bound E2EE",
                "slug": "bound-e2ee",
                "role": "owner",
                "state": "active"
            }),
        ];
        if include_b {
            rows.push(json!({
                "workspaceId": ws_b,
                "name": "TS Cloud B",
                "slug": "ts-cloud-b",
                "role": "owner",
                "state": "active",
                "cachedAt": 1798226240000i64
            }));
        }
        fs::write(
            &catalog,
            json!({
                "version": 1,
                "identity": { "userId": "user-ts-upgrade" },
                "machine": { "machineId": "m-ts-upgrade", "machineName": "Mac" },
                "workspaces": rows,
                "sessions": []
            })
            .to_string(),
        )
        .unwrap();
    };

    // 1. Single TS cloud workspace omitting contentMode works offline, while E2EE rows stay gated.
    write_catalog(false);
    let added = cli_json(
        machine
            .lody()
            .args(["project", "add"])
            .arg(&proj_a)
            .output()
            .unwrap(),
    );
    assert_eq!(added["result"]["workspaceIds"], json!([ws_a]));
    let proj_a_id = added["result"]["localProjectId"].clone();

    let offline = cli_json(
        machine
            .lody()
            .args(["project", "list", "--json"])
            .output()
            .unwrap(),
    );
    let offline_rows = offline["projects"].as_array().unwrap();
    assert_eq!(offline_rows.len(), 1);
    assert_eq!(offline_rows[0]["workspaceId"], ws_a);
    assert_eq!(offline_rows[0]["project_id"], proj_a_id);

    for gated in [ws_marker, ws_bound] {
        let out = machine
            .lody()
            .args(["project", "list", "--workspace", gated, "--json"])
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "gated workspace {gated} must fail closed: {}",
            String::from_utf8_lossy(&out.stdout)
        );
    }

    // 2. Live daemon routes `lody project list` and `/project-control` to the TS cloud workspace.
    let daemon = machine.start_daemon();
    let expected_a = json!([{
        "workspaceId": ws_a,
        "workspaceName": "TS Cloud A",
        "projects": [{
            "localProjectId": proj_a_id,
            "name": "proj-a",
            "rootPath": proj_a.canonicalize().unwrap(),
        }]
    }]);
    let cli_live = cli_json(
        machine
            .lody()
            .args(["project", "list", "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(cli_live["result"]["workspaces"], expected_a);

    let by_slug = project_control(
        &daemon,
        json!({"type": "local-project/list", "workspace": "ts-cloud-a"}),
    );
    assert_eq!(by_slug["ok"], true, "{by_slug}");
    assert_eq!(by_slug["result"]["workspaces"], expected_a);

    let added_b_live = project_control(
        &daemon,
        json!({"type": "local-project/add", "workspace": "ts-cloud-a", "rootPath": &proj_b}),
    );
    assert_eq!(added_b_live["ok"], true, "{added_b_live}");
    assert_eq!(added_b_live["result"]["workspaceIds"], json!([ws_a]));

    for gated in [ws_marker, ws_bound] {
        let refused = project_control(
            &daemon,
            json!({"type": "local-project/list", "workspace": gated}),
        );
        assert_eq!(refused["ok"], false, "{gated}: {refused}");
    }

    // 3. Two TS cloud workspaces omitting contentMode trigger workspace_required, slug routing,
    //    and --all-workspaces listing without admitting E2EE rows.
    write_catalog(true);
    let refused = project_control(&daemon, json!({"type": "local-project/list"}));
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["error"], "workspace_required", "{refused}");
    assert_eq!(
        refused["data"]["candidates"],
        json!([
            {"id": ws_a, "slug": "ts-cloud-a", "name": "TS Cloud A"},
            {"id": ws_b, "slug": "ts-cloud-b", "name": "TS Cloud B"},
        ]),
        "{refused}"
    );

    let slug_b = project_control(
        &daemon,
        json!({"type": "local-project/list", "workspace": "ts-cloud-b"}),
    );
    assert_eq!(slug_b["ok"], true, "{slug_b}");
    assert_eq!(slug_b["result"]["workspaces"][0]["workspaceId"], ws_b);

    let listed_all = project_control(
        &daemon,
        json!({"type": "local-project/list", "allWorkspaces": true}),
    );
    assert_eq!(listed_all["ok"], true, "{listed_all}");
    let listed_ids: Vec<_> = listed_all["result"]["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["workspaceId"].as_str().unwrap())
        .collect();
    assert_eq!(listed_ids, vec![ws_a, ws_b]);

    // 4. A cloud ID spoofing slug="local" with binding.json stays gated both offline and live,
    //    and under .e2ee-invalid an explicit plaintext cloud row stays reachable while omitted
    //    contentMode cloud rows are rejected.
    let ws_spoof = "ws-spoof-local";
    let ws_explicit = "ws-explicit-plain";
    let spoof_dir = machine.data.join("e2ee/acc-hash").join(ws_spoof);
    fs::create_dir_all(&spoof_dir).unwrap();
    fs::write(spoof_dir.join("binding.json"), "{}").unwrap();
    fs::write(
        &catalog,
        json!({
            "version": 1,
            "identity": { "userId": "user-ts-upgrade" },
            "machine": { "machineId": "m-ts-upgrade", "machineName": "Mac" },
            "workspaces": [
                {
                    "workspaceId": ws_a,
                    "name": "TS Cloud A",
                    "slug": "ts-cloud-a",
                    "role": "owner",
                    "state": "active"
                },
                {
                    "workspaceId": ws_explicit,
                    "name": "Explicit Plain",
                    "slug": "explicit-plain",
                    "role": "owner",
                    "contentMode": "plaintext",
                    "state": "active"
                },
                {
                    "workspaceId": ws_spoof,
                    "name": "Spoof Local",
                    "slug": "local",
                    "role": "owner",
                    "state": "active"
                }
            ],
            "sessions": []
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        machine.data.join("workspace-catalog.json.e2ee-invalid"),
        "{}",
    )
    .unwrap();

    let live_explicit = project_control(
        &daemon,
        json!({"type": "local-project/list", "workspace": ws_explicit}),
    );
    assert_eq!(live_explicit["ok"], true, "{live_explicit}");
    assert_eq!(
        live_explicit["result"]["workspaces"][0]["workspaceId"],
        ws_explicit
    );
    for gated in [ws_a, ws_spoof] {
        let refused = project_control(
            &daemon,
            json!({"type": "local-project/list", "workspace": gated}),
        );
        assert_eq!(refused["ok"], false, "{gated}: {refused}");
    }

    daemon.stop();

    for gated in [ws_a, ws_spoof] {
        let out = machine
            .lody()
            .args(["project", "list", "--workspace", gated, "--json"])
            .output()
            .unwrap();
        assert!(
            !out.status.success(),
            "offline {gated} must fail closed: {}",
            String::from_utf8_lossy(&out.stdout)
        );
    }
    let offline_explicit = cli_json(
        machine
            .lody()
            .args(["project", "list", "--workspace", ws_explicit, "--json"])
            .output()
            .unwrap(),
    );
    assert_eq!(offline_explicit["projects"], json!([]));
}
