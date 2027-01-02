#![forbid(unsafe_code)]

use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonDebugSnapshot, DaemonStatusResult, InitializeParams,
    InitializeResult, InitializedNotification, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, METHOD_DAEMON_DEBUG_SNAPSHOT, METHOD_DAEMON_STATUS, METHOD_INITIALIZE,
    METHOD_INITIALIZED, METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN, METHOD_UI_MINT_TOKEN,
    ReassembledWireMessage, RequestId, RunnerMintTokenParams, RunnerMintTokenResult,
    ServerShutdownDisposition, ServerShutdownParams, ServerShutdownReason, ServerShutdownResult,
    UiMintTokenParams, UiMintTokenResult, WireFrame, WireFrameKind, WireFrameReassembler,
    error_codes, split_into_wire_chunks,
};
use lody_app_server::APP_SERVER_VERSION;
use lody_app_server::transport::AppServerEndpointMetadata;
use lody_entry::host_lease::{HostEndpoint, HostLease, HostMode, HostRecord, inspect_host};
use lody_runtime::lock::{DataDirLock, ERROR_CODE_LOCKED_SAME_OR_NEWER, data_dir_lock_path};
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

struct ChildKillGuard(Option<Child>);

impl ChildKillGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn pid(&self) -> u32 {
        self.0.as_ref().map(Child::id).unwrap_or(0)
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        match self.0.as_mut() {
            Some(c) => c.try_wait(),
            None => Ok(None),
        }
    }

    async fn wait_exit_bounded(
        &mut self,
        max_polls: usize,
        poll_interval: Duration,
    ) -> std::process::ExitStatus {
        for _ in 0..max_polls {
            if let Some(status) = self.try_wait().expect("try_wait child") {
                self.0 = None;
                return status;
            }
            tokio::time::sleep(poll_interval).await;
        }
        panic!("app-server child process did not exit within bounded shutdown budget");
    }
}

impl Drop for ChildKillGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            drop(child.kill());
            drop(child.wait());
        }
    }
}

struct BlackboxPipeClient {
    stream: UnixStream,
    buf: Vec<u8>,
    reassembler: WireFrameReassembler,
    next_seq: u32,
    last_ack: u32,
}

impl BlackboxPipeClient {
    async fn connect(socket_path: &Path) -> Self {
        let stream = UnixStream::connect(socket_path)
            .await
            .expect("connect to UDS socket");
        Self {
            stream,
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            next_seq: 0,
            last_ack: 0,
        }
    }

    fn alloc_seq(&mut self) -> u32 {
        self.next_seq += 1;
        self.next_seq
    }

    async fn send_frame(&mut self, frame: &WireFrame) {
        let encoded = frame.encode().expect("encode wire frame");
        self.stream
            .write_all(&encoded)
            .await
            .expect("write wire frame");
        self.stream.flush().await.expect("flush wire frame");
    }

    async fn send_json<T: serde::Serialize>(&mut self, value: &T) {
        let payload = serde_json::to_vec(value).expect("serialize JSON-RPC");
        let seq = self.alloc_seq();
        let ack = self.last_ack;
        let chunks =
            split_into_wire_chunks(WireFrameKind::RpcJson, 0, 1, ack, None, &payload, || seq)
                .expect("chunk rpc json");
        for chunk in chunks {
            self.send_frame(&chunk).await;
        }
    }

    async fn send_close(&mut self) {
        let frame = WireFrame::control(WireFrameKind::Close, self.last_ack, None).expect("close");
        let encoded = frame.encode().expect("encode close frame");
        match self.stream.write_all(&encoded).await {
            Ok(()) => {
                if let Err(err) = self.stream.flush().await
                    && !matches!(
                        err.kind(),
                        std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
                    )
                {
                    panic!("flush close wire frame: {err}");
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
                ) => {}
            Err(err) => panic!("write close wire frame: {err}"),
        }
    }

    async fn recv_raw_frame(&mut self) -> Option<WireFrame> {
        let mut scratch = [0u8; 16 * 1024];
        loop {
            if let Some((frame, consumed)) =
                WireFrame::try_decode_prefix(&self.buf).expect("decode 18B header")
            {
                self.buf.drain(..consumed);
                if frame.seq_id > self.last_ack {
                    self.last_ack = frame.seq_id;
                }
                return Some(frame);
            }
            let n = tokio::time::timeout(Duration::from_secs(3), self.stream.read(&mut scratch))
                .await
                .expect("timed out reading wire frame")
                .expect("read UDS stream");
            if n == 0 {
                return None;
            }
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    async fn recv_message(&mut self) -> Option<ReassembledWireMessage> {
        loop {
            let frame = self.recv_raw_frame().await?;
            if let Some(msg) = self.reassembler.push(frame).expect("reassemble wire frame") {
                return Some(msg);
            }
        }
    }

    async fn recv_text_json(&mut self) -> Value {
        loop {
            let msg = self
                .recv_message()
                .await
                .expect("pipe closed before JSON-RPC response");
            match msg.kind {
                WireFrameKind::RpcJson => {
                    return serde_json::from_slice(&msg.payload).expect("parse JSON-RPC payload");
                }
                WireFrameKind::Ping => {
                    let pong =
                        WireFrame::control(WireFrameKind::Pong, self.last_ack, None).expect("pong");
                    self.send_frame(&pong).await;
                }
                other => panic!("expected RpcJson frame, got {other:?}"),
            }
        }
    }
}

async fn handshake(
    client: &mut BlackboxPipeClient,
    role: ClientRole,
    token: &str,
    client_instance_id: &str,
) -> InitializeResult {
    let init_params = InitializeParams {
        protocol_version: APP_PROTOCOL_VERSION,
        role,
        token: token.to_string(),
        invocation_token: None,
        client_instance_id: client_instance_id.to_string(),
        capabilities: vec!["raw-pipe-v1".to_string()],
        client_name: Some("blackbox-smoke".to_string()),
        client_version: Some(APP_SERVER_VERSION.to_string()),
        resume_connection_id: None,
        last_ack_id: None,
    };
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(serde_json::to_value(init_params).expect("serialize initialize")),
        ))
        .await;
    let init_resp: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("decode initialize resp");
    assert!(
        init_resp.error.is_none(),
        "initialize failed for {role:?}: {:?}",
        init_resp.error
    );
    let init_res: InitializeResult =
        serde_json::from_value(init_resp.result.expect("initialize result"))
            .expect("decode InitializeResult");
    assert_eq!(init_res.role, role);

    let initialized_note = InitializedNotification::new(APP_PROTOCOL_VERSION, role);
    client
        .send_json(&JsonRpcNotification::new(
            METHOD_INITIALIZED,
            Some(serde_json::to_value(initialized_note).expect("serialize initialized")),
        ))
        .await;
    init_res
}

fn configure_isolated_env(cmd: &mut Command, home_dir: &Path, data_dir: &Path) {
    cmd.env("HOME", home_dir)
        .env("LODY_DATA_DIR", data_dir)
        .env("LODY_PLATFORM", "local")
        .env("LODY_LOG_LEVEL", "info")
        .env_remove("LODY_LOCKS_DIR")
        .env_remove("LODY_APP_SERVER_SOCKET")
        .env_remove("LODY_APP_SERVER_HOST_SECRET")
        .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
        .env_remove("LODY_SERVER_URL")
        .env_remove("LODY_AUTH_URL")
        .env_remove("LODY_AUTH_SITE_URL")
        .env_remove("LODY_HOST_LEASE_INSTANCE_ID")
        .env_remove("LODY_HOST_LEASE_PID");
}

fn spawn_app_server(
    bin: &Path,
    home_dir: &Path,
    data_dir: &Path,
    socket_path: &Path,
    host_secret: &str,
) -> Child {
    spawn_app_server_with_env(bin, home_dir, data_dir, socket_path, host_secret, &[])
}

fn spawn_app_server_with_env(
    bin: &Path,
    home_dir: &Path,
    data_dir: &Path,
    socket_path: &Path,
    host_secret: &str,
    env: &[(&str, String)],
) -> Child {
    let mut cmd = Command::new(bin);
    cmd.args([
        "serve",
        "--listen",
        &format!("unix://{}", socket_path.display()),
        "--data-dir",
    ])
    .arg(data_dir)
    .arg("--host-secret-stdin")
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    configure_isolated_env(&mut cmd, home_dir, data_dir);
    cmd.envs(env.iter().map(|(name, value)| (*name, value)));

    let mut child = cmd.spawn().expect("spawn lody-app-server");
    let mut stdin = child.stdin.take().expect("child stdin");
    writeln!(stdin, "{host_secret}").expect("write host_secret");
    stdin.flush().expect("flush host_secret");
    drop(stdin);
    child
}

async fn wait_for_uds_ready(
    child: &mut ChildKillGuard,
    data_dir: &Path,
    socket_path: &Path,
) -> BlackboxPipeClient {
    let meta_path = AppServerEndpointMetadata::file_path(data_dir);
    for _ in 0..250 {
        if let Some(exit) = child.try_wait().expect("poll child") {
            panic!("lody-app-server exited prematurely before socket ready: {exit}");
        }
        if socket_path.exists()
            && meta_path.exists()
            && UnixStream::connect(socket_path).await.is_ok()
        {
            return BlackboxPipeClient::connect(socket_path).await;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "timed out waiting for lody-app-server UDS socket at {}",
        socket_path.display()
    );
}

#[cfg(unix)]
fn assert_mode_0600(path: &Path, label: &str) {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)
        .unwrap_or_else(|e| panic!("stat {label} {}: {e}", path.display()))
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        mode,
        0o600,
        "{label} {} must have 0600 permissions, got 0{mode:03o}",
        path.display()
    );
}

fn find_daily_jsonl_log(logs_dir: &Path) -> PathBuf {
    let entries = fs::read_dir(logs_dir)
        .unwrap_or_else(|e| panic!("read logs dir {}: {e}", logs_dir.display()));
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if s.starts_with("daemon-") && s.ends_with(".jsonl") {
            return entry.path();
        }
    }
    panic!("no daemon-YYYY-MM-DD.jsonl found in {}", logs_dir.display());
}

#[test]
fn blackbox_version_exits_zero_without_creating_data_dir() {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_lody-app-server"));
    let root = tempfile::tempdir().expect("tempdir");
    let home_dir = root.path().join("home");
    let unused_data_dir = root.path().join("never-created-data-dir");
    fs::create_dir_all(&home_dir).expect("mkdir home");

    let mut cmd = Command::new(&bin);
    cmd.arg("--version");
    configure_isolated_env(&mut cmd, &home_dir, &unused_data_dir);
    let out = cmd.output().expect("exec lody-app-server --version");
    assert!(
        out.status.success(),
        "--version failed: status={:?} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    assert!(
        !stdout.trim().is_empty() && stdout.contains(APP_SERVER_VERSION),
        "unexpected --version output: {stdout:?}"
    );
    assert!(
        !unused_data_dir.exists(),
        "--version must not create LODY_DATA_DIR"
    );
}

/// The desktop app holds the Host lease for its lifetime and runs the engine under it.
#[tokio::test]
async fn app_server_starts_under_the_desktop_lease_only_when_the_desktop_lends_it() {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_lody-app-server"));
    let root = tempfile::tempdir().expect("tempdir");
    let home_dir = root.path().join("home");
    let data_dir = root.path().join("data");
    fs::create_dir_all(&home_dir).expect("mkdir home");
    fs::create_dir_all(data_dir.join("run")).expect("mkdir data");
    let endpoint = HostEndpoint::Unix(data_dir.join("run").join("lody-oss-agent-host.sock"));
    let desktop = HostRecord::current("desktop-host".to_string(), HostMode::Electron, 1);
    let _desktop_lease =
        HostLease::acquire(&endpoint, desktop.clone(), None).expect("desktop lease");

    let socket = root.path().join("s.sock");
    let mut stranger = ChildKillGuard::new(spawn_app_server(
        &bin, &home_dir, &data_dir, &socket, "secret-1",
    ));
    let refused = stranger
        .wait_exit_bounded(500, Duration::from_millis(20))
        .await;
    assert!(!refused.success(), "started beside another Host");

    let mut engine = ChildKillGuard::new(spawn_app_server_with_env(
        &bin,
        &home_dir,
        &data_dir,
        &socket,
        "secret-2",
        &[
            ("LODY_HOST_LEASE_INSTANCE_ID", desktop.instance_id.clone()),
            ("LODY_HOST_LEASE_PID", desktop.pid.to_string()),
        ],
    ));
    let _client = wait_for_uds_ready(&mut engine, &data_dir, &socket).await;
    assert_eq!(
        inspect_host(&endpoint).expect("inspect Host"),
        Some(desktop),
        "the desktop stays the Host"
    );
}

#[tokio::test]
async fn blackbox_real_binary_uds_rbac_diagnostics_lock_handoff_and_doctor() {
    let app_server_bin = PathBuf::from(env!("CARGO_BIN_EXE_lody-app-server"));
    let root = tempfile::tempdir().expect("tempdir");
    let home_dir = root.path().join("home");
    let data_dir = root.path().join("data");
    fs::create_dir_all(&home_dir).expect("mkdir home");
    fs::create_dir_all(&data_dir).expect("mkdir data");

    let sock1 = data_dir.join("run").join("blackbox-1.sock");
    let sock2 = data_dir.join("run").join("blackbox-2.sock");
    let host_secret = "bb_host_secret_value_never_leak_987654";

    // 1. Spawn real lody-app-server process #1 in isolated local-only environment.
    let mut child1 = ChildKillGuard::new(spawn_app_server(
        &app_server_bin,
        &home_dir,
        &data_dir,
        &sock1,
        host_secret,
    ));
    let mut host = wait_for_uds_ready(&mut child1, &data_dir, &sock1).await;

    #[cfg(unix)]
    assert_mode_0600(&sock1, "UDS socket");

    let meta = AppServerEndpointMetadata::read(&data_dir).expect("read app-server.json");
    assert_eq!(meta.pid, child1.pid());
    assert_eq!(meta.protocol_version, APP_PROTOCOL_VERSION);
    assert_eq!(meta.version, APP_SERVER_VERSION);

    // 2. 18B hybrid frame handshake as DesktopHost, then mint UiClient & AgentRunner tokens.
    let host_init = handshake(&mut host, ClientRole::DesktopHost, host_secret, "bb-host-1").await;
    assert_eq!(host_init.protocol_version, APP_PROTOCOL_VERSION);
    assert_eq!(host_init.server_version, APP_SERVER_VERSION);

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_UI_MINT_TOKEN,
        Some(serde_json::to_value(UiMintTokenParams::default()).expect("ser ui mint")),
    ))
    .await;
    let ui_mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("decode ui mint");
    let ui_mint: UiMintTokenResult =
        serde_json::from_value(ui_mint_resp.result.expect("ui mint result")).expect("ui token");

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(11),
        METHOD_RUNNER_MINT_TOKEN,
        Some(serde_json::to_value(RunnerMintTokenParams::default()).expect("ser runner mint")),
    ))
    .await;
    let runner_mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("decode runner mint");
    let runner_mint: RunnerMintTokenResult =
        serde_json::from_value(runner_mint_resp.result.expect("runner mint result"))
            .expect("runner token");

    // Connect UiClient and AgentRunner and verify three-role permission isolation.
    let mut ui = BlackboxPipeClient::connect(&sock1).await;
    handshake(&mut ui, ClientRole::UiClient, &ui_mint.ui_token, "bb-ui-1").await;

    for (req_id, restricted_method, params) in [
        (20, METHOD_UI_MINT_TOKEN, json!({})),
        (
            21,
            METHOD_SERVER_SHUTDOWN,
            serde_json::to_value(ServerShutdownParams {
                reason: ServerShutdownReason::UserExit,
                force: true,
                drain_timeout_ms: None,
            })
            .expect("ser shutdown"),
        ),
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            restricted_method,
            Some(params),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("decode ui reject");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "UiClient calling {restricted_method} must fail closed with FORBIDDEN"
        );
    }

    let mut runner = BlackboxPipeClient::connect(&sock1).await;
    handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &runner_mint.runner_token,
        "bb-runner-1",
    )
    .await;
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(30),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "force": true })),
        ))
        .await;
    let runner_reject: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("decode runner reject");
    assert_eq!(
        runner_reject.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "AgentRunner calling server/shutdown must fail closed with FORBIDDEN"
    );

    // 3. Query daemon/status & daemon/debug-snapshot and verify JSON + zero secret leakage.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(12),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("decode status");
    let status: DaemonStatusResult =
        serde_json::from_value(status_resp.result.expect("status result")).expect("status dto");
    assert_eq!(status.server_version, APP_SERVER_VERSION);
    assert_eq!(status.protocol_version, APP_PROTOCOL_VERSION);
    assert_eq!(status.active_agent_turns, 0);

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(13),
        METHOD_DAEMON_DEBUG_SNAPSHOT,
        Some(json!({})),
    ))
    .await;
    let snap_val = host.recv_text_json().await;
    let snap_raw = snap_val.to_string();
    assert!(
        !snap_raw.contains(host_secret),
        "snapshot leaked host_secret"
    );
    assert!(
        !snap_raw.contains(&ui_mint.ui_token),
        "snapshot leaked ui_token"
    );
    assert!(
        !snap_raw.contains(&runner_mint.runner_token),
        "snapshot leaked runner_token"
    );
    let snap_resp: JsonRpcResponse =
        serde_json::from_value(snap_val).expect("decode debug snapshot resp");
    let snap: DaemonDebugSnapshot =
        serde_json::from_value(snap_resp.result.expect("snapshot result")).expect("snapshot dto");
    assert_eq!(snap.pid, child1.pid());
    assert_eq!(snap.version, APP_SERVER_VERSION);
    assert!(snap.active_connections.len() >= 3);

    // 4. If `lody` sibling binary exists in target dir, run `lody doctor --daemon --json`.
    let lody_bin_name = if cfg!(windows) { "lody.exe" } else { "lody" };
    if let Some(lody_bin) = app_server_bin.parent().map(|p| p.join(lody_bin_name))
        && lody_bin.is_file()
    {
        let mut doc_cmd = Command::new(&lody_bin);
        doc_cmd.args(["doctor", "--daemon", "--json"]);
        configure_isolated_env(&mut doc_cmd, &home_dir, &data_dir);
        doc_cmd
            .env("LODY_APP_SERVER_SOCKET", sock1.display().to_string())
            .env("LODY_APP_SERVER_RUNNER_TOKEN", &runner_mint.runner_token);
        let doc_out = doc_cmd.output().expect("exec lody doctor --daemon --json");
        assert!(
            doc_out.status.success(),
            "lody doctor --daemon --json failed: {:?} stderr={}",
            doc_out.status,
            String::from_utf8_lossy(&doc_out.stderr)
        );
        let doc_stdout = String::from_utf8(doc_out.stdout).expect("utf8 doctor stdout");
        assert!(
            !doc_stdout.contains(host_secret) && !doc_stdout.contains(&runner_mint.runner_token),
            "lody doctor output leaked credentials"
        );
        let doc_json: Value =
            serde_json::from_str(&doc_stdout).expect("doctor output must be structured JSON");
        assert_eq!(doc_json["status"], "online");
        assert_eq!(doc_json["endpoint"]["reachable"], true);
        assert_eq!(doc_json["snapshotStatus"], "ok");
    }

    // 5. While process #1 holds DataDirLock, a second lody-app-server on same LODY_DATA_DIR MUST fail.
    let mut conflict_cmd = Command::new(&app_server_bin);
    conflict_cmd
        .args([
            "serve",
            "--listen",
            &format!("unix://{}", sock2.display()),
            "--data-dir",
        ])
        .arg(&data_dir)
        .arg("--host-secret-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    configure_isolated_env(&mut conflict_cmd, &home_dir, &data_dir);
    let mut conflict_child = conflict_cmd.spawn().expect("spawn conflicting child");
    {
        let mut stdin = conflict_child.stdin.take().expect("conflict stdin");
        writeln!(stdin, "conflict_secret_never_used").expect("write conflict secret");
    }
    let conflict_out = conflict_child
        .wait_with_output()
        .expect("wait conflicting child");
    assert!(
        !conflict_out.status.success(),
        "second lody-app-server on locked LODY_DATA_DIR must exit non-zero"
    );
    let conflict_stderr = String::from_utf8_lossy(&conflict_out.stderr);
    assert!(
        conflict_stderr.contains(ERROR_CODE_LOCKED_SAME_OR_NEWER),
        "expected structured DataDirLock conflict code, got: {conflict_stderr}"
    );
    assert!(!sock2.exists(), "conflicting instance must not bind sock2");

    // 6. DesktopHost triggers server/shutdown (2A graceful handoff) -> exit 0, lock & socket released.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(99),
        METHOD_SERVER_SHUTDOWN,
        Some(json!({ "reason": "upgrade_handoff", "drain_timeout_ms": 2000 })),
    ))
    .await;
    let shutdown_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("decode shutdown resp");
    let shutdown_res: ServerShutdownResult =
        serde_json::from_value(shutdown_resp.result.expect("shutdown result"))
            .expect("shutdown dto");
    assert_eq!(shutdown_res.disposition, ServerShutdownDisposition::Ack);
    assert!(shutdown_res.accepted);

    ui.send_close().await;
    runner.send_close().await;
    host.send_close().await;

    let exit1 = child1
        .wait_exit_bounded(100, Duration::from_millis(50))
        .await;
    assert!(
        exit1.success(),
        "lody-app-server must exit 0 after server/shutdown, got {exit1}"
    );
    assert!(
        !sock1.exists(),
        "UDS socket must be removed on clean shutdown"
    );
    assert!(
        !AppServerEndpointMetadata::file_path(&data_dir).exists(),
        "app-server.json must be removed on clean shutdown"
    );

    // Confirm DataDirLock was released cleanly.
    let locks_dir = data_dir.join("locks");
    let probe_lock = DataDirLock::try_acquire_with_locks_dir(
        &data_dir,
        &locks_dir,
        APP_SERVER_VERSION,
        APP_PROTOCOL_VERSION,
    );
    let lock_path = data_dir_lock_path(&locks_dir);
    assert!(
        probe_lock.is_ok(),
        "app-server.lock at {} must be released after exit",
        lock_path.display()
    );
    drop(probe_lock);

    // 7. Verify daemon-YYYY-MM-DD.jsonl log file exists, has mode 0600, valid JSONL, zero secret leakage.
    let log_file = find_daily_jsonl_log(&data_dir.join("logs"));
    #[cfg(unix)]
    assert_mode_0600(&log_file, "daemon jsonl log");
    let log_contents = fs::read_to_string(&log_file).expect("read daemon jsonl log");
    assert!(!log_contents.trim().is_empty(), "daemon jsonl log is empty");
    assert!(
        !log_contents.contains(host_secret)
            && !log_contents.contains(&ui_mint.ui_token)
            && !log_contents.contains(&runner_mint.runner_token),
        "daemon jsonl log leaked credential"
    );
    for (idx, line) in log_contents.lines().enumerate() {
        let parsed: Value = serde_json::from_str(line)
            .unwrap_or_else(|e| panic!("invalid JSONL on line {}: {e} ({line})", idx + 1));
        assert!(parsed.is_object(), "JSONL line must be a JSON object");
    }

    // 8. Second lody-app-server process immediately launches cleanly on the same LODY_DATA_DIR!
    let host_secret_2 = "bb_host_secret_takeover_2";
    let mut child2 = ChildKillGuard::new(spawn_app_server(
        &app_server_bin,
        &home_dir,
        &data_dir,
        &sock2,
        host_secret_2,
    ));
    let mut host2 = wait_for_uds_ready(&mut child2, &data_dir, &sock2).await;
    handshake(
        &mut host2,
        ClientRole::DesktopHost,
        host_secret_2,
        "bb-host-2",
    )
    .await;

    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(100),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let status2_resp: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("decode takeover status");
    let status2: DaemonStatusResult =
        serde_json::from_value(status2_resp.result.expect("takeover status result"))
            .expect("takeover status dto");
    assert_eq!(status2.server_version, APP_SERVER_VERSION);

    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(101),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "drain_timeout_ms": 2000 })),
        ))
        .await;
    let _: Value = host2.recv_text_json().await;
    host2.send_close().await;
    let exit2 = child2
        .wait_exit_bounded(100, Duration::from_millis(50))
        .await;
    assert!(
        exit2.success(),
        "takeover lody-app-server must exit 0 cleanly, got {exit2}"
    );
}
