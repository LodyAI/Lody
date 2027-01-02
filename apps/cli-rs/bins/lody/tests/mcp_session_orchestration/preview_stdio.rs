#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;

fn start_loopback_http_server() -> (u16, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback http");
    let port = listener.local_addr().expect("local addr").port();
    listener
        .set_nonblocking(true)
        .expect("set nonblocking listener");
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        while !stop_flag.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let mut buf = [0u8; 512];
                    drop(stream.read(&mut buf));
                    drop(stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    ));
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });
    (port, stop, handle)
}

fn free_closed_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind temp port");
    listener.local_addr().expect("temp local addr").port()
}

fn write_preview_worker_fixture(dir: &Path) -> (PathBuf, PathBuf) {
    let probe = Command::new("node").arg("--version").output();
    assert!(
        probe.is_ok_and(|o| o.status.success()),
        "Node must be installed to run preview worker stdio test"
    );
    let script_path = dir.join("test-preview-worker.mjs");
    let script = r#"
import net from 'node:net';
import readline from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const pendingHost = new Map();
let hostSeq = 0;

function callHost(method, params) {
  const id = 'h-' + (++hostSeq);
  return new Promise((resolve, reject) => {
    pendingHost.set(id, { resolve, reject });
    send({ type: 'host-rpc', id, method, params });
  });
}

function probeTcp(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    sock.setTimeout(1500);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'host-rpc-response') {
    const h = pendingHost.get(msg.id);
    if (h) {
      pendingHost.delete(msg.id);
      if (msg.error) h.reject(new Error(msg.error));
      else h.resolve(msg.result);
    }
    return;
  }
  (async () => {
    if (msg.method === 'session/preview-candidate-report') {
      const p = msg.params;
      const target = p.target;
      const reachable = await probeTcp(target.host, target.port);
      const now = 1760000001000;
      const candidate = {
        status: reachable ? 'available' : 'invalid',
        candidateId: 'cand-' + target.port,
        target,
        source: p.source,
        reportedAt: now,
        updatedAt: now,
        validation: reachable
          ? { lastCheckedAt: now, stage: 'report', ok: true }
          : { lastCheckedAt: now, stage: 'report', ok: false, errorCode: 'port_not_listening', message: 'port unreachable in worker' },
      };
      await callHost('upsert-preview-state', {
        workspaceId: p.workspaceId,
        sessionId: p.sessionId,
        preview: { ...(msg.preview ?? {}), candidate },
        summary: { previewCandidate: { status: candidate.status, updatedAt: now } },
      });
      send({
        id: msg.id,
        result: reachable
          ? { type: 'session/preview-candidate-report_response', sessionId: p.sessionId, success: true, candidate }
          : { type: 'session/preview-candidate-report_response', sessionId: p.sessionId, success: false, error: 'port_not_listening', message: 'port unreachable in worker', candidate },
      });
      return;
    }
    send({ id: msg.id, error: { kind: 'invalid_input', message: 'unhandled: ' + msg.method } });
  })().catch((err) => {
    send({ id: msg.id, error: { kind: 'internal', message: err.message } });
  });
});
"#;
    std::fs::write(&script_path, script).expect("write test-preview-worker.mjs");
    (PathBuf::from("node"), script_path)
}

struct McpStdioClient {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    stdout: BufReader<std::process::ChildStdout>,
    next_id: u64,
}

impl McpStdioClient {
    fn spawn(data_dir: &Path, home_dir: &Path, ws: &str, sid: &str, mid: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_lody"))
            .arg("mcp-stdio")
            .env_remove("LODY_PLATFORM")
            .env_remove("LODY_MCP_SOCKET_PATH")
            .env_remove("LODY_SESSION_ID")
            .env("HOME", home_dir)
            .env("LODY_DATA_DIR", data_dir)
            .env("LODY_MCP_WORKSPACE_ID", ws)
            .env("LODY_MCP_SESSION_ID", sid)
            .env("LODY_MCP_MACHINE_ID", mid)
            .env("LODY_MCP_WORKDIR", home_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn lody mcp-stdio");
        let stdin = child.stdin.take().expect("mcp-stdio stdin");
        let stdout = BufReader::new(child.stdout.take().expect("mcp-stdio stdout"));
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    fn call_report_candidate(&mut self, host: &str, port: u16) -> (bool, Value) {
        let id = self.next_id;
        self.next_id += 1;
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": "lody_report_preview_candidate",
                "arguments": {
                    "protocol": "http",
                    "host": host,
                    "port": port,
                }
            }
        });
        writeln!(self.stdin, "{req}").expect("write mcp-stdio request");
        self.stdin.flush().expect("flush mcp-stdio request");

        let mut line = String::new();
        self.stdout
            .read_line(&mut line)
            .expect("read mcp-stdio response");
        assert!(
            !line.trim().is_empty(),
            "mcp-stdio returned empty response (eof or crash)"
        );
        let frame: Value = serde_json::from_str(&line).expect("parse mcp-stdio JSON-RPC response");
        assert!(
            frame.get("error").is_none(),
            "unexpected JSON-RPC protocol error (possible stdio IPC timeout!): {frame}"
        );
        let is_err = frame["result"]["isError"].as_bool().unwrap_or(false);
        let text = frame["result"]["content"][0]["text"]
            .as_str()
            .expect("tool content text");
        let payload: Value = serde_json::from_str(text).expect("tool payload json");
        (is_err, payload)
    }
}

impl Drop for McpStdioClient {
    fn drop(&mut self) {
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

async fn start_test_uds_daemon(
    h: &Harness,
) -> (
    tokio_util::sync::CancellationToken,
    tokio::task::JoinHandle<()>,
) {
    let shutdown = tokio_util::sync::CancellationToken::new();
    let ext_shutdown = shutdown.child_token();
    let data_dir = h.data_dir.clone();
    let home_dir = h.default_cwd.clone();
    let svc = Arc::clone(&h.runtime) as Arc<dyn ApplicationService>;
    let dp = Arc::clone(&h.hub) as Arc<dyn DataPlaneSyncPort>;
    let task = tokio::spawn(async move {
        drop(
            lody_entry::serve_local_daemon(
                &data_dir,
                &home_dir,
                "local",
                "0.121.0-test",
                false,
                svc,
                Some(dp),
                None,
                lody_entry::LocalDaemonOptions {
                    exit_on_stdin_eof: false,
                    shutdown_budget: None,
                    external_shutdown: Some(ext_shutdown),
                    ..Default::default()
                },
            )
            .await,
        );
    });
    for _ in 0..200 {
        if lody_entry::probe_live_daemon(&h.data_dir).is_some() {
            return (shutdown, task);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("daemon failed to create socket");
}

async fn wait_for_preview_status(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    sid: &str,
    want: &str,
) {
    for _ in 0..300 {
        let preview = hub.session_preview(ws, sid, None).unwrap_or(Value::Null);
        let status = preview.pointer("/candidate/status").and_then(Value::as_str);
        let meta_status = hub
            .read_session_meta_fields_map(ws, sid)
            .ok()
            .flatten()
            .and_then(|fields| {
                fields
                    .get("previewCandidate")
                    .and_then(|v| v.get("status"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        if status == Some(want) && meta_status.as_deref() == Some(want) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    let final_preview = hub.session_preview(ws, sid, None).unwrap_or(Value::Null);
    panic!("timed out waiting for preview status {want}; got {final_preview}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_stdio_preview_candidate_handles_slow_download_failfast_and_available_transition() {
    let h = Harness::new("machine-preview-stdio-ok");
    let (node, script) = write_preview_worker_fixture(&h.default_cwd);
    h.runtime
        .set_web_preview_worker_override_for_test(node, script);

    let (gate, mut entered_rx) = SyncGate::new();
    let gate_hook = Arc::clone(&gate);
    let hook_calls = Arc::new(AtomicUsize::new(0));
    let hook_calls_ref = Arc::clone(&hook_calls);
    h.runtime
        .set_web_preview_before_launch_for_test(Arc::new(move || {
            hook_calls_ref.fetch_add(1, Ordering::SeqCst);
            gate_hook.enter_and_wait();
            Ok(())
        }));

    let sid = "sess_preview_stdio_ok";
    h.seed_loro_session(sid, &h.uid, "cfg-1", "claude", "claude", Vec::new());

    let (shutdown, server_task) = start_test_uds_daemon(&h).await;
    let (server_port, stop_server, server_handle) = start_loopback_http_server();

    // 1. Unauthorized / missing session fails fast over stdio without starting cold download.
    let mut bad_sess_stdio = McpStdioClient::spawn(
        &h.data_dir,
        &h.default_cwd,
        &h.ws.0,
        "sess_nonexistent",
        &h.mid.0,
    );
    let (bad_is_err, bad_payload) = bad_sess_stdio.call_report_candidate("127.0.0.1", server_port);
    assert!(bad_is_err, "missing session must fail: {bad_payload}");
    assert_eq!(bad_payload["ok"], false);
    assert_eq!(hook_calls.load(Ordering::SeqCst), 0);
    drop(bad_sess_stdio);

    // 2. Unreachable loopback port fails fast over stdio and records honest invalid state.
    let dead_port = free_closed_port();
    let mut stdio = McpStdioClient::spawn(&h.data_dir, &h.default_cwd, &h.ws.0, sid, &h.mid.0);
    let (dead_is_err, dead_payload) = stdio.call_report_candidate("127.0.0.1", dead_port);
    assert!(dead_is_err, "dead port must fail: {dead_payload}");
    assert_eq!(dead_payload["ok"], false);
    assert_eq!(hook_calls.load(Ordering::SeqCst), 0);
    let dead_preview = h.hub.session_preview(&h.ws, sid, None).unwrap();
    assert_eq!(dead_preview["candidate"]["status"], "invalid");
    assert_eq!(
        dead_preview["candidate"]["validation"]["errorCode"],
        "port_not_listening"
    );

    // 3. Valid reachable port during blocked slow download returns `validating` immediately over stdio
    //    (does NOT block behind slow download or hit ipc.rs 10s read timeout, and never fakes `available`).
    let (is_err, payload) = stdio.call_report_candidate("127.0.0.1", server_port);
    assert!(!is_err, "reachable candidate must succeed: {payload}");
    assert_eq!(payload["ok"], true);
    assert_eq!(payload["status"], "validating");
    assert_eq!(payload["candidate"]["status"], "validating");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !*entered_rx.borrow() {
            if entered_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("background worker launch started");

    // While slow download gate is STILL held, Loro & Meta honestly report `validating`,
    // and a second stdio report returns fast without deadlocking behind worker lock.
    let mid_preview = h.hub.session_preview(&h.ws, sid, None).unwrap();
    assert_eq!(mid_preview["candidate"]["status"], "validating");
    let (second_err, second_payload) = stdio.call_report_candidate("127.0.0.1", server_port);
    assert!(!second_err);
    assert_eq!(second_payload["status"], "validating");

    // 4. Slow download completes -> worker verifies loopback target and transitions state to `available`.
    gate.open();
    wait_for_preview_status(&h.hub, &h.ws, sid, "available").await;

    // 5. Subsequent report on warm worker returns final `available` status synchronously.
    let (warm_err, warm_payload) = stdio.call_report_candidate("127.0.0.1", server_port);
    assert!(!warm_err);
    assert_eq!(warm_payload["ok"], true);
    assert_eq!(warm_payload["status"], "available");

    drop(stdio);
    stop_server.store(true, Ordering::Relaxed);
    drop(server_handle.join());
    h.runtime.shutdown().await;
    shutdown.cancel();
    drop(server_task.await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_stdio_preview_candidate_records_invalid_when_slow_download_fails() {
    let h = Harness::new("machine-preview-stdio-fail");
    let (node, script) = write_preview_worker_fixture(&h.default_cwd);
    h.runtime
        .set_web_preview_worker_override_for_test(node, script);

    let (gate, mut entered_rx) = SyncGate::new();
    let gate_hook = Arc::clone(&gate);
    h.runtime
        .set_web_preview_before_launch_for_test(Arc::new(move || {
            gate_hook.enter_and_wait();
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated Node download HTTP 503",
            ))
        }));

    let sid = "sess_preview_stdio_fail";
    h.seed_loro_session(sid, &h.uid, "cfg-1", "claude", "claude", Vec::new());

    let (shutdown, server_task) = start_test_uds_daemon(&h).await;
    let (server_port, stop_server, server_handle) = start_loopback_http_server();

    let mut stdio = McpStdioClient::spawn(&h.data_dir, &h.default_cwd, &h.ws.0, sid, &h.mid.0);
    let (is_err, payload) = stdio.call_report_candidate("127.0.0.1", server_port);
    assert!(!is_err);
    assert_eq!(payload["status"], "validating");

    tokio::time::timeout(Duration::from_secs(3), async {
        while !*entered_rx.borrow() {
            if entered_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("background launch started");

    // Simulated slow download fails -> transitions from `validating` to `invalid` with error detail.
    gate.open();
    wait_for_preview_status(&h.hub, &h.ws, sid, "invalid").await;
    let failed_preview = h.hub.session_preview(&h.ws, sid, None).unwrap();
    assert_eq!(
        failed_preview["candidate"]["validation"]["errorCode"],
        "preview_runtime_unavailable"
    );
    assert!(
        failed_preview["candidate"]["validation"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("simulated Node download HTTP 503")),
        "missing runtime failure detail: {failed_preview}"
    );

    drop(stdio);
    stop_server.store(true, Ordering::Relaxed);
    drop(server_handle.join());
    h.runtime.shutdown().await;
    shutdown.cancel();
    drop(server_task.await);
}
