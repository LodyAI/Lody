//! Opt-in process benchmark. The fake cloud and both fixture writers run outside the measured PID.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_backend::loro_streams::{decode_items, encode_items};
use lody_ports::DataPlaneDelta;
use std::sync::mpsc;

const END_OFFSET: &str = "00000000000099000000";
const BUDGET: u64 = 100_000_000;
const TITLE: &str =
    "Reconcile the workspace catalog after reconnect and resume the last queued turn";

fn room(n: usize) -> String {
    format!("session-01900000-0000-7000-8000-{n:012}")
}

fn seed(data: &Path, ws: &WorkspaceId, sessions: usize, owned: usize) {
    let hub = LoroEngineHub::open_dir(data, MachineId(MACHINE_ID.into())).unwrap();
    for start in (0..sessions).step_by(128) {
        let mut batch = Vec::new();
        for i in start..sessions.min(start + 128) {
            let key = room(i);
            let id = key.trim_start_matches("session-");
            let owner = if i < owned {
                MACHINE_ID
            } else {
                "other-machine"
            };
            batch.push((vec!["e".to_string(), key.clone()], json!(true)));
            for (field, value) in [
                ("id", json!(id)),
                ("machineId", json!(owner)),
                ("userId", json!(EXPECTED_USER_ID)),
                ("historyBackend", json!("roost")),
                ("title", json!(format!("{TITLE} {i}"))),
                ("cliType", json!("custom")),
                ("agentType", json!("mock-cloud")),
                ("isArchived", json!(false)),
                ("createdAt", json!("2026-12-15T10:00:00.000Z")),
                ("updatedAt", json!("2026-12-15T10:10:00.000Z")),
                ("status", json!({"type":"idle"})),
                (
                    "project",
                    json!({"type":"local","id":"synthetic","name":"sample"}),
                ),
                ("latestUserMsgId", json!(format!("turn-{i}"))),
                ("lastHandledUserMsgId", json!(format!("turn-{i}"))),
            ] {
                batch.push((vec!["m".to_string(), key.clone(), field.to_string()], value));
            }
        }
        let keys: Vec<Vec<&str>> = batch
            .iter()
            .map(|(k, _)| k.iter().map(String::as_str).collect())
            .collect();
        let entries: Vec<_> = keys
            .iter()
            .zip(&batch)
            .map(|(k, (_, v))| (k.as_slice(), v))
            .collect();
        hub.flock_put_batch(ws, &DataPlaneRoom::Meta, &entries)
            .unwrap();
    }
}

fn updates(ws: &WorkspaceId, changes: usize, mixed: bool) -> String {
    let peer = tempfile::tempdir().unwrap();
    let writer = LoroEngineHub::open_dir(peer.path(), MachineId("synthetic-peer".into())).unwrap();
    let mut version = None;
    let mut body = String::new();
    for i in 0..changes {
        let key = room(i);
        let timestamp = json!(1_799_999_000_000_u64 + i as u64);
        let status = json!({"type":"idle","sequence":i});
        let timestamp_key = ["m", &key, "lastMessageAt"];
        let mut fields: Vec<(&[&str], &serde_json::Value)> = vec![(&timestamp_key, &timestamp)];
        let status_key = ["m", &key, "status"];
        if mixed {
            fields.push((&status_key, &status));
        }
        writer
            .flock_put_batch(ws, &DataPlaneRoom::Meta, &fields)
            .unwrap();
        let delta = writer
            .export_room_delta(ws, &DataPlaneRoom::Meta, version.as_deref())
            .unwrap();
        let Some(DataPlaneDelta::FlockJson { bundle }) = delta.payload else {
            panic!("expected a Flock delta")
        };
        version = delta.server_version;
        let bytes = encode_items(&[serde_json::to_vec(&bundle).unwrap()]);
        body.push_str(&format!(
            "event: data\ndata: {}\n\n",
            STANDARD.encode(bytes)
        ));
    }
    body.push_str(&format!(
        "event: control\ndata: {{\"streamNextOffset\":\"{END_OFFSET}\",\"upToDate\":true}}\n\n"
    ));
    body
}

#[derive(Clone, Copy, Debug)]
struct Sample {
    rss: u64,
    peak: u64,
    cpu_ms: u64,
}

#[cfg(target_os = "linux")]
fn sample(pid: u32) -> Sample {
    static TICKS: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    let hz = *TICKS.get_or_init(|| {
        let res = Command::new("getconf").arg("CLK_TCK").output().unwrap();
        assert!(res.status.success());
        String::from_utf8(res.stdout)
            .unwrap()
            .trim()
            .parse()
            .unwrap()
    });
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).expect("daemon exited");
    let ticks: u64 = stat
        .rsplit_once(") ")
        .unwrap()
        .1
        .split_whitespace()
        .skip(11)
        .take(2)
        .map(|s| s.parse::<u64>().unwrap())
        .sum();
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let bytes = |key: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .parse::<u64>()
            .unwrap()
            * 1024
    };
    Sample {
        rss: bytes("VmRSS:"),
        peak: bytes("VmHWM:"),
        cpu_ms: ticks * 1000 / hz,
    }
}

#[cfg(target_os = "macos")]
fn sample(pid: u32) -> Sample {
    let out = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "rss=,time="])
        .output()
        .unwrap();
    assert!(out.status.success(), "daemon exited or ps unavailable");
    let s = String::from_utf8(out.stdout).unwrap();
    let mut it = s.split_whitespace();
    let rss = it.next().unwrap().parse::<u64>().unwrap() * 1024;
    let seconds = it
        .next()
        .unwrap()
        .split(':')
        .fold(0., |n, x| n * 60. + x.parse::<f64>().unwrap());
    Sample {
        rss,
        peak: rss,
        cpu_ms: (seconds * 1000.).round() as u64,
    }
}

fn chat_pressure(data: &Path, pid: u32, scripted: &Path, peak: &mut u64) {
    let meta = DaemonRunMetadata::read(data).expect("daemon metadata");
    let request = |payload: Value| {
        let (code, body) = send_unix_http(
            Path::new(&meta.control_socket_path),
            "POST",
            "/session-control",
            meta.token.as_deref(),
            Some(&payload),
        )
        .expect("session IPC");
        assert_eq!(code, 200, "session IPC failed");
        serde_json::from_str::<Value>(&body).expect("session response")
    };
    let sid = "01900000-0000-7000-9000-000000000001";
    let mut last_cpu = sample(pid).cpu_ms;
    for turn in 1..=24 {
        let text = format!(
            "BENCH-REPLY-{turn:03}-{}",
            "Hello from synthetic ACP. ".repeat(76)
        );
        let response = request(json!({
            "type": if turn == 1 { "session/create" } else { "session/chat" },
            "sessionId": sid, "workspaceId": CLOUD_WS_ALPHA,
            "userTurnId": format!("bench-id-{turn:03}"),
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {"command": scripted, "args": []},
                "prompt": format!("[SCRIPTED:REPLY:{text}]")
            }
        }));
        assert_ne!(response["success"], false, "turn {turn} rejected");
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let history = request(
                json!({"type":"session/history","workspaceId":CLOUD_WS_ALPHA,"sessionId":sid}),
            );
            let frame = history["responses"]
                .as_array()
                .and_then(|frames| frames.iter().find(|f| f["items"].is_array()))
                .unwrap_or(&history);
            let items = frame["items"].as_array().expect("history items");
            assert!(
                !items.iter().any(|m| m["status"] == "failed"),
                "turn {turn} failed"
            );
            let handled = items
                .iter()
                .filter(|m| m["role"] == "user" && m["status"] == "handled")
                .count();
            let replies = items
                .iter()
                .filter(|m| m["role"] == "assistant")
                .filter(|m| {
                    m["items"]
                        .as_array()
                        .is_some_and(|blocks| blocks.iter().any(|b| b["text"] == text))
                })
                .count();
            let s = sample(pid);
            *peak = (*peak).max(s.peak);
            if handled == turn && replies == 1 {
                println!(
                    "CHAT_POINT {}",
                    json!({"turn":turn,"peak_bytes":*peak,"rss_bytes":s.rss,"cpu_ms":s.cpu_ms,"step_ms":s.cpu_ms-last_cpu})
                );
                last_cpu = s.cpu_ms;
                break;
            }
            assert!(
                Instant::now() < deadline,
                "turn {turn} incomplete: handled={handled}, replies={replies}"
            );
            std::thread::park_timeout(Duration::from_millis(80));
        }
    }
}

#[test]
#[ignore = "opt-in connected daemon CPU/RSS benchmark (see apps/cli-rs/README.md)"]
fn meta_sync_pressure() {
    run_meta_pressure(false);
}

#[test]
#[ignore = "opt-in connected daemon mixed status and timestamp benchmark"]
fn mixed_meta_pressure() {
    run_meta_pressure(true);
}

fn run_meta_pressure(mixed: bool) {
    let lody_env::MetaPressureEnv {
        sessions,
        updates: changes,
        daemon_bin,
        scripted_acp_bin,
        enforce,
        max_cpu_ms,
    } = lody_env::MetaPressureEnv::from_process();
    let ws = WorkspaceId(CLOUD_WS_ALPHA.into());
    let sandbox = tempfile::tempdir_in("/tmp").unwrap();
    let home = sandbox.path().join("h");
    let data = sandbox.path().join("d");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("machine-id"), format!("{MACHINE_ID}\n")).unwrap();
    std::fs::write(
        data.join("credentials.json"),
        json!({"token":EXPECTED_CLI_TOKEN,"user":{"id":EXPECTED_USER_ID}}).to_string(),
    )
    .unwrap();
    let owned = sessions.min(changes.max(12));
    seed(&data, &ws, sessions, owned);
    let payload = updates(&ws, changes, mixed);
    let (tx, rx) = mpsc::channel();
    let feed = Arc::new(move |offset: &str| {
        let done = offset == END_OFFSET;
        if tx.send(done).is_err() {
            return String::new();
        }
        if done {
            ":ok\n\n".into()
        } else {
            payload.clone()
        }
    });
    let (origin, _rt, server, state) = spawn_cloud_with_feed(Some(feed));
    let bin = daemon_bin.unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_lody")));
    let started = Instant::now();
    let child = fresh_cloud_cli_cmd(&bin, &home, &data, &origin)
        .env("LODY_LOCKS_DIR", sandbox.path().join("locks"))
        .args(["daemon", "run"])
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let daemon = DaemonChildGuard {
        child,
        data_dir: data.clone(),
    };
    let pid = daemon.child.id();
    let mut peak = 0;
    let mut before = None;
    let mut after = None;
    let mut last_cpu = 0;
    let mut quiet_start = Instant::now();
    let mut end = loop {
        assert!(
            started.elapsed() < Duration::from_secs(180),
            "sync did not settle; peak={peak}, cpu_ms={last_cpu}, first={before:?}, ack={after:?}"
        );
        let event = rx.recv_timeout(Duration::from_millis(50));
        let s = sample(pid);
        peak = peak.max(s.peak);
        match event {
            Ok(false) => {
                if before.is_none() {
                    eprintln!("first Meta stream request {s:?}");
                    before = Some(s);
                }
            }
            Ok(true) => {
                if after.is_none() {
                    eprintln!("Meta stream advanced to {END_OFFSET} {s:?}");
                    after = Some(s);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => panic!("cloud disconnected"),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if s.cpu_ms != last_cpu || after.is_none() {
            quiet_start = Instant::now();
            last_cpu = s.cpu_ms;
        }
        if quiet_start.elapsed() >= Duration::from_millis(500) {
            break s;
        }
    };
    let start_cpu = before.expect("missing initial stream").cpu_ms;
    let ack = after.unwrap();
    let synced = end;
    if let Some(scripted) = scripted_acp_bin {
        let path = scripted
            .canonicalize()
            .expect("invalid BENCH_SCRIPTED_ACP_BIN");
        chat_pressure(&data, pid, &path, &mut peak);
        let deadline = Instant::now() + Duration::from_secs(30);
        quiet_start = Instant::now();
        loop {
            assert!(
                Instant::now() < deadline,
                "daemon did not settle after chat"
            );
            std::thread::park_timeout(Duration::from_millis(50));
            let s = sample(pid);
            peak = peak.max(s.peak);
            if s.cpu_ms != end.cpu_ms {
                quiet_start = Instant::now();
            }
            end = s;
            if quiet_start.elapsed() >= Duration::from_millis(500) {
                break;
            }
        }
        println!(
            "CHAT_RESULT {}",
            json!({"turns":24,"rss_before":synced.rss,"peak_before":synced.peak,"rss_after":end.rss,"peak_after":peak,"chat_cpu_ms":end.cpu_ms-synced.cpu_ms})
        );
    }
    let elapsed = started.elapsed();
    drop(daemon);
    server.abort();
    let hub = LoroEngineHub::open_dir(&data, MachineId(MACHINE_ID.into())).unwrap();
    for i in 0..changes {
        if mixed {
            assert_eq!(
                hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &room(i), "status"])
                    .unwrap(),
                Some(json!({"type":"idle","sequence":i})),
                "lost status {i}"
            );
        }

        assert_eq!(
            hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &room(i), "lastMessageAt"])
                .unwrap(),
            Some(json!(1_799_999_000_000_u64 + i as u64)),
            "lost delta {i}"
        );
    }
    assert_eq!(
        hub.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &room(sessions - 1), "id"])
            .unwrap(),
        Some(json!(room(sessions - 1).trim_start_matches("session-")))
    );
    // Verify outbound sync against a fresh replica, independent of the preseeded store.
    let stream = state
        .lock()
        .streams
        .remove(&format!("{CLOUD_WS_ALPHA}:meta"))
        .expect("missing Meta upload");
    let replica =
        LoroEngineHub::open_dir(sandbox.path().join("peer"), MachineId("observer".into())).unwrap();
    for item in decode_items(&stream) {
        let bundle = serde_json::from_slice(&item).expect("expected a Flock JSON append");
        replica
            .import_room_delta(
                &ws,
                &DataPlaneRoom::Meta,
                DataPlaneDelta::FlockJson { bundle },
            )
            .unwrap();
    }
    for i in [0, sessions / 2, sessions - 1] {
        assert_eq!(
            replica
                .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &room(i), "id"])
                .unwrap(),
            Some(json!(room(i).trim_start_matches("session-"))),
            "missing outbound session {i}"
        );
    }
    let metrics = json!({
        "os": std::env::consts::OS,
        "peak_source": if cfg!(target_os = "linux") { "VmHWM" } else { "sampled" },
        "sessions": sessions,
        "updates": changes,
        "mixed_status":mixed,
        "owned_sessions": owned,
        "uploaded_bytes": stream.len(),
        "startup_cpu_ms": start_cpu,
        "ack_cpu_ms": ack.cpu_ms,
        "total_cpu_ms": end.cpu_ms,
        "sync_cpu_ms": synced.cpu_ms - start_cpu,
        "peak_bytes": peak,
        "settled_bytes": end.rss,
        "elapsed_ms": elapsed.as_millis(),
        "budget_bytes": BUDGET,
        "below_budget": peak < BUDGET
    });
    println!("META_PRESSURE {metrics}");
    if let Some(max_ms) = max_cpu_ms {
        assert!(
            end.cpu_ms <= max_ms,
            "daemon CPU {}ms > {max_ms}ms",
            end.cpu_ms
        );
    }
    if enforce {
        #[cfg(not(target_os = "linux"))]
        panic!("strict RSS enforcement requires Linux VmHWM");
        #[cfg(target_os = "linux")]
        assert!(peak < BUDGET, "daemon peak {peak} >= {BUDGET} bytes");
    }
}
