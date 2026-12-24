use super::*;
use crate::DaemonDependencies;
use crate::tonbo_hold::test_support::{FakeClockAndTimers, FakeUnixHoldServer};
use crate::tonbo_hold::{TonboHoldManager, TonboHoldOptions, TonboHoldSleep};
use lody_app::AppCommand;
use lody_core::e2ee::ledger_authority::{LatestReadOutcome, LedgerAuthority};
use lody_engine::{
    EngineScheduleRepo, FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore,
};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
    AdmittedTurnInput, ArtifactRegistryPort, AuthMethodDescriptor, BackendNetworkPolicy,
    BackendPort, BackendProfile, CapabilitySet, ClockPort, ControlPlanePort, DataPlanePushSink,
    DataPlaneRoom, DataPlaneSyncPort, InboxStorePort, InstalledArtifact, MachineAccessCheck,
    MachineAccessDecision, MachineId, ManagedArtifactSource, PortError, PortErrorKind, PortResult,
    PreviewCandidateRecord, ProfileId, PtyPort, SequentialIdGenerator, SessionId,
    StaticMachineIdentity, StorageLeaseMode, SubmissionStage, TerminalOpenSpec, TurnId,
    UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
    UnavailablePrPollerStore, UnavailableScheduleLedger, UserId, VerifiedPrincipal,
    WellKnownDiscoveryDocument, WorkspaceId,
};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::Duration;

struct DisabledAgentAndInbox {
    source: ManagedArtifactSource,
}

impl InboxStorePort for DisabledAgentAndInbox {
    fn store_name(&self) -> &'static str {
        "disabled"
    }
    fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        Err(PortError::capability_unavailable("inbox"))
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        Ok(None)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("inbox"))
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Err(PortError::capability_unavailable("inbox"))
    }
}

impl ArtifactRegistryPort for DisabledAgentAndInbox {
    fn source(&self) -> &ManagedArtifactSource {
        &self.source
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::capability_unavailable("artifacts"))
    }
}

impl AcpLauncherPort for DisabledAgentAndInbox {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::capability_unavailable("acp"))
    }
}

#[derive(Default)]
struct NoopPushSink {
    rooms: Mutex<Vec<(String, DataPlaneRoom)>>,
}

impl DataPlanePushSink for NoopPushSink {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.rooms.lock().push((workspace_id.to_owned(), room));
    }

    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

struct MockCloudControl {
    accept_proof: AtomicBool,
    allowed_members: Mutex<HashSet<String>>,
    access_checks: Mutex<Vec<MachineAccessCheck>>,
    verify_calls: Mutex<Vec<Value>>,
}

impl ControlPlanePort for MockCloudControl {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.access_checks.lock().push(check.clone());
        if self
            .allowed_members
            .lock()
            .contains(&check.requester_user_id.0)
        {
            Ok(MachineAccessDecision::Allowed)
        } else {
            Ok(MachineAccessDecision::Denied {
                reason: "project_not_shared".to_string(),
            })
        }
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<lody_ports::StreamsSyncToken> {
        Err(PortError::capability_unavailable("streams"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }

    fn verify_session_preview_control(&self, input: &Value) -> PortResult<Value> {
        self.verify_calls.lock().push(input.clone());
        if !self.accept_proof.load(AtomicOrdering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Control proof rejected by mock cloud",
            ));
        }
        let requester = input
            .pointer("/intent/requesterUserId")
            .and_then(Value::as_str)
            .unwrap_or("alice");
        let now_ms = crate::SystemClock::new().now_epoch_ms().0;
        Ok(json!({
            "requesterUserId": requester,
            "expiresAt": now_ms + 120_000,
        }))
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        Some(true)
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("alice".to_string())))
    }
}

struct MockCloudBackend {
    profile: BackendProfile,
    control: MockCloudControl,
}

impl BackendPort for MockCloudBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        drop(self.0.kill());
        drop(self.0.wait());
    }
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("repo root")
        .to_path_buf()
}

fn resolve_node_binary() -> PathBuf {
    let out = Command::new("which")
        .arg("node")
        .output()
        .expect("which node");
    assert!(out.status.success(), "node must be installed");
    PathBuf::from(String::from_utf8_lossy(&out.stdout).trim())
}

fn bundle_real_workers(dir: &Path) -> (PathBuf, PathBuf) {
    let root = repo_root();
    let cli_dir = root.join("apps/cli");
    let esbuild_entry = cli_dir.join("node_modules/esbuild/lib/main.js");
    assert!(
        esbuild_entry.is_file(),
        "esbuild must be installed at {}",
        esbuild_entry.display()
    );
    let out_dir = dir.join("worker-bundle");
    std::fs::create_dir_all(&out_dir).expect("create bundle dir");
    std::fs::write(out_dir.join("package.json"), r#"{"type":"module"}"#).expect("pkg json");

    let build_script = r#"
import { pathToFileURL } from 'node:url';
const [esbuildPath, cliDir, outDir] = process.argv.slice(2);
const { build } = await import(pathToFileURL(esbuildPath).href);
const banner = { js: "import {createRequire as __lodyEmbeddedRequire} from 'node:module';const require = __lodyEmbeddedRequire(import.meta.url);" };
for (const [name, entry] of [
  ['lody-preview-worker.mjs', 'src/preview/rust-worker.ts'],
  ['cloudflared-worker.js', 'src/preview/cloudflared-worker.ts'],
]) {
  await build({
    absWorkingDir: cliDir,
    entryPoints: [entry],
    outfile: `${outDir}/${name}`,
    platform: 'node',
    bundle: true,
    format: 'esm',
    banner,
    keepNames: true,
  });
}
"#;
    let build_file = dir.join("bundle-workers.mjs");
    std::fs::write(&build_file, build_script).expect("write bundle script");
    let node = resolve_node_binary();
    let status = Command::new(&node)
        .arg(&build_file)
        .arg(&esbuild_entry)
        .arg(&cli_dir)
        .arg(&out_dir)
        .status()
        .expect("run esbuild");
    assert!(
        status.success(),
        "esbuild real preview worker bundle failed"
    );
    let worker_script = out_dir.join("lody-preview-worker.mjs");
    assert!(worker_script.is_file());
    assert!(out_dir.join("cloudflared-worker.js").is_file());
    (node, worker_script)
}

fn generate_self_signed_tunnel_cert(dir: &Path) -> (PathBuf, PathBuf) {
    let cert = dir.join("tunnel-cert.pem");
    let key = dir.join("tunnel-key.pem");
    let status = Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=isolated-local-sim.trycloudflare.com",
            "-addext",
            "subjectAltName=DNS:*.trycloudflare.com,DNS:isolated-local-sim.trycloudflare.com",
            "-keyout",
        ])
        .arg(&key)
        .arg("-out")
        .arg(&cert)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run openssl");
    assert!(status.success(), "openssl cert generation failed");
    (cert, key)
}

fn spawn_mock_503_runtime_server() -> (u16, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind runtime 503 server");
    let port = listener.local_addr().expect("local addr").port();
    listener.set_nonblocking(true).expect("nonblocking");
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        while !stop_flag.load(AtomicOrdering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let mut buf = [0u8; 512];
                    drop(stream.read(&mut buf));
                    drop(stream.write_all(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 11\r\nConnection: close\r\n\r\nunavailable",
                    ));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });
    (port, stop, handle)
}

fn seed_mock_cloudflared_binary(
    data_dir: &Path,
    cert_path: &Path,
    key_path: &Path,
    state_path: &Path,
) {
    let root = repo_root();
    let manifest: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("apps/cli/src/preview/cloudflared-manifest.json"))
            .expect("read cloudflared manifest"),
    )
    .expect("parse manifest");
    let notices: Value = serde_json::from_str(
        &std::fs::read_to_string(
            root.join("apps/cli/src/preview/cloudflared-notices.generated.json"),
        )
        .expect("read cloudflared notices"),
    )
    .expect("parse notices");
    let plat = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "aarch64") => "linux-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        other => panic!("unsupported test platform: {other:?}"),
    };
    let version = manifest["version"].as_str().expect("manifest version");
    let source = manifest["source"].as_str().expect("manifest source");
    let archive_sha = manifest["artifacts"][plat]["sha256"]
        .as_str()
        .expect("artifact sha256");

    let go_versions: Vec<&str> = notices["goVersions"]
        .as_array()
        .expect("goVersions")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let mut parts = vec![format!(
        "cloudflared {version}\nSource: {source}\nRelease toolchains: {}\n",
        go_versions.join(", ")
    )];
    for file in notices["files"].as_array().expect("notice files") {
        let name = file["name"].as_str().expect("notice name");
        let content = file["content"].as_str().expect("notice content");
        parts.push(format!("===== {name} =====\n{content}"));
    }
    let notices_text = parts.join("\n");

    let install_dir = data_dir
        .join("preview-runtime/runtimes/cloudflared")
        .join(version)
        .join(plat);
    std::fs::create_dir_all(&install_dir).expect("create cloudflared dir");
    let bin_path = install_dir.join("cloudflared");

    let node = resolve_node_binary();
    let node_str = node.to_string_lossy();
    let cert_json = serde_json::to_string(&cert_path.to_string_lossy().into_owned()).unwrap();
    let key_json = serde_json::to_string(&key_path.to_string_lossy().into_owned()).unwrap();
    let state_json = serde_json::to_string(&state_path.to_string_lossy().into_owned()).unwrap();

    let mock_cf = format!(
        r#"#!{node_str}
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const args = process.argv.slice(2);
const urlIdx = args.indexOf('--url');
const upstreamOrigin = urlIdx >= 0 ? args[urlIdx + 1] : '';
if (!upstreamOrigin) process.exit(2);
const upstream = new URL(upstreamOrigin);
const cert = fs.readFileSync({cert_json});
const key = fs.readFileSync({key_json});
const stateFile = {state_json};

const srv = https.createServer({{ key, cert }}, (req, res) => {{
  const fwd = http.request(
    {{
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: req.headers,
    }},
    (upRes) => {{
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }}
  );
  fwd.on('error', (err) => {{
    if (!res.headersSent) res.writeHead(502);
    res.end(String(err));
  }});
  req.pipe(fwd);
}});

srv.on('upgrade', (req, clientSock, head) => {{
  const upSock = net.connect({{ host: upstream.hostname, port: Number(upstream.port) }}, () => {{
    let raw = `${{req.method}} ${{req.url}} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {{
      raw += `${{req.rawHeaders[i]}}: ${{req.rawHeaders[i + 1]}}\r\n`;
    }}
    raw += '\r\n';
    upSock.write(raw);
    if (head?.length) upSock.write(head);
    clientSock.pipe(upSock);
    upSock.pipe(clientSock);
  }});
  const closeBoth = () => {{
    clientSock.destroy();
    upSock.destroy();
  }};
  upSock.on('error', closeBoth);
  clientSock.on('error', closeBoth);
}});

srv.listen(0, '127.0.0.1', () => {{
  const addr = srv.address();
  const tunnelPort = typeof addr === 'object' && addr ? addr.port : 0;
  fs.writeFileSync(stateFile, JSON.stringify({{ pid: process.pid, tunnelPort }}));
  process.stdout.write(JSON.stringify({{ level: 'info', message: '|  https://isolated-local-sim.trycloudflare.com  |' }}) + '\n');
  process.stdout.write(JSON.stringify({{ level: 'info', message: 'Registered tunnel connection' }}) + '\n');
}});

const shutdown = () => srv.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
"#
    );
    std::fs::write(&bin_path, mock_cf.as_bytes()).expect("write mock cloudflared");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o700))
            .expect("chmod mock cloudflared");
    }
    let exec_sha = hex::encode(Sha256::digest(mock_cf.as_bytes()));
    let complete = json!({
        "version": version,
        "archiveSha256": archive_sha,
        "executableSha256": exec_sha,
    });
    std::fs::write(
        install_dir.join("complete.json"),
        serde_json::to_vec(&complete).unwrap(),
    )
    .expect("write complete.json");
    std::fs::write(install_dir.join("THIRD_PARTY_NOTICES.txt"), notices_text)
        .expect("write notices");
}

fn spawn_node_script_listening(node: &Path, script_path: &Path) -> (ChildGuard, u16) {
    let mut child = Command::new(node)
        .arg(script_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn node helper");
    let stdout = child.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).expect("read listening port");
    let port: u16 = line
        .trim()
        .parse()
        .unwrap_or_else(|e| panic!("invalid port line '{line}': {e}"));
    (ChildGuard(child), port)
}

fn spawn_local_connect_proxy(node: &Path, dir: &Path, state_path: &Path) -> (ChildGuard, u16) {
    let state_json = serde_json::to_string(&state_path.to_string_lossy().into_owned()).unwrap();
    let script = format!(
        r#"
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const stateFile = {state_json};
const srv = http.createServer((_req, res) => {{
  res.writeHead(405);
  res.end('CONNECT only');
}});
srv.on('connect', (req, clientSock, head) => {{
  const target = String(req.url || '');
  if (!target.startsWith('isolated-local-sim.trycloudflare.com:')) {{
    clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }}
  let tunnelPort = 0;
  try {{
    tunnelPort = JSON.parse(fs.readFileSync(stateFile, 'utf8')).tunnelPort || 0;
  }} catch {{}}
  if (!tunnelPort) {{
    clientSock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    return;
  }}
  const up = net.connect({{ host: '127.0.0.1', port: tunnelPort }}, () => {{
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) up.write(head);
    clientSock.pipe(up);
    up.pipe(clientSock);
  }});
  const closeBoth = () => {{
    clientSock.destroy();
    up.destroy();
  }};
  up.on('error', closeBoth);
  clientSock.on('error', closeBoth);
}});
srv.listen(0, '127.0.0.1', () => {{
  const addr = srv.address();
  process.stdout.write(String(addr.port) + '\n');
}});
"#
    );
    let path = dir.join("connect-proxy.mjs");
    std::fs::write(&path, script).expect("write connect-proxy.mjs");
    spawn_node_script_listening(node, &path)
}

fn spawn_loopback_http_ws_target(node: &Path, dir: &Path) -> (ChildGuard, u16) {
    let ws_pkg = repo_root().join("apps/cli/node_modules/ws");
    let ws_json = serde_json::to_string(&ws_pkg.to_string_lossy().into_owned()).unwrap();
    let script = format!(
        r#"
import http from 'node:http';
import {{ createRequire }} from 'node:module';
const require = createRequire(import.meta.url);
const {{ WebSocketServer }} = require({ws_json});

const srv = http.createServer((req, res) => {{
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({{
    ok: true,
    path: req.url,
    seenOrigin: req.headers.origin ?? null,
  }}));
}});
const wss = new WebSocketServer({{ server: srv }});
wss.on('connection', (ws) => {{
  ws.on('message', (data, isBinary) => {{
    if (isBinary) ws.send(Buffer.concat([Buffer.from('bin:'), Buffer.from(data)]), {{ binary: true }});
    else ws.send('txt:' + data.toString('utf8'));
  }});
}});
srv.listen(0, '127.0.0.1', () => {{
  const addr = srv.address();
  process.stdout.write(String(addr.port) + '\n');
}});
"#
    );
    let path = dir.join("target-http-ws.mjs");
    std::fs::write(&path, script).expect("write target-http-ws.mjs");
    spawn_node_script_listening(node, &path)
}

fn write_probe_client_script(dir: &Path) -> PathBuf {
    let ws_pkg = repo_root().join("apps/cli/node_modules/ws");
    let ws_json = serde_json::to_string(&ws_pkg.to_string_lossy().into_owned()).unwrap();
    let script = format!(
        r#"
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import {{ createRequire }} from 'node:module';
const require = createRequire(import.meta.url);
const {{ WebSocket }} = require({ws_json});

const [mode, targetUrl, extra] = process.argv.slice(2);
const u = new URL(targetUrl);

if (mode === 'local-http-no-token') {{
  const res = await new Promise((resolve, reject) => {{
    const req = http.request({{
      host: '127.0.0.1',
      port: u.port,
      path: '/',
      headers: {{ host: u.host }},
    }}, (r) => {{
      let b = '';
      r.on('data', (c) => b += c);
      r.on('end', () => resolve({{ status: r.statusCode, body: b }}));
    }});
    req.on('error', reject);
    req.end();
  }});
  process.stdout.write(JSON.stringify(res));
}} else if (mode === 'local-http-and-ws') {{
  const httpRes = await new Promise((resolve, reject) => {{
    const req = http.request({{
      host: '127.0.0.1',
      port: u.port,
      path: u.pathname + u.search,
      headers: {{ host: u.host, origin: u.origin }},
    }}, (r) => {{
      let b = '';
      r.on('data', (c) => b += c);
      r.on('end', () => resolve({{ status: r.statusCode, body: JSON.parse(b) }}));
    }});
    req.on('error', reject);
    req.end();
  }});
  const ws = new WebSocket(`ws://127.0.0.1:${{u.port}}/ws${{u.search}}`, {{
    headers: {{ host: u.host, origin: u.origin }},
  }});
  const wsRes = await new Promise((resolve, reject) => {{
    const got = {{}};
    ws.once('error', reject);
    ws.once('open', () => {{
      ws.send('hello-local');
      ws.send(Buffer.from([1, 2, 3]), {{ binary: true }});
    }});
    ws.on('message', (data, isBinary) => {{
      if (isBinary) got.bin = Buffer.from(data).toString('utf8');
      else got.txt = data.toString('utf8');
      if (got.txt && got.bin) {{
        ws.close();
        resolve(got);
      }}
    }});
  }});
  process.stdout.write(JSON.stringify({{ http: httpRes, ws: wsRes }}));
}} else if (mode === 'tunnel-http-and-ws') {{
  const [connectPort, certPath] = extra.split(',');
  const ca = fs.readFileSync(certPath);
  const openTunneledTlsSocket = () => new Promise((resolve, reject) => {{
    const req = http.request({{
      host: '127.0.0.1',
      port: Number(connectPort),
      method: 'CONNECT',
      path: 'isolated-local-sim.trycloudflare.com:443',
    }});
    req.on('connect', (res, sock) => {{
      if (res.statusCode !== 200) return reject(new Error(`CONNECT ${{res.statusCode}}`));
      const tlsSock = tls.connect({{
        socket: sock,
        servername: 'isolated-local-sim.trycloudflare.com',
        ca,
      }}, () => resolve(tlsSock));
      tlsSock.on('error', reject);
    }});
    req.on('error', reject);
    req.end();
  }});
  const httpRes = await new Promise(async (resolve, reject) => {{
    try {{
      const tlsSock = await openTunneledTlsSocket();
      const agent = new https.Agent({{ keepAlive: false }});
      agent.createConnection = () => tlsSock;
      const req = https.request({{
        host: u.hostname,
        port: 443,
        path: '/hello-tunnel',
        headers: {{ origin: u.origin }},
        agent,
        ca,
      }}, (r) => {{
        let b = '';
        r.on('data', (c) => b += c);
        r.on('end', () => resolve({{ status: r.statusCode, body: JSON.parse(b) }}));
      }});
      req.on('error', reject);
      req.end();
    }} catch (e) {{ reject(e); }}
  }});
  const wsRes = await new Promise(async (resolve, reject) => {{
    try {{
      const tlsSock = await openTunneledTlsSocket();
      const ws = new WebSocket(`wss://${{u.hostname}}/ws`, {{
        headers: {{ origin: u.origin }},
        createConnection: () => tlsSock,
      }});
      const got = {{}};
      ws.once('error', reject);
      ws.once('open', () => {{
        ws.send('hello-tunnel-ws');
        ws.send(Buffer.from([7, 8, 9]), {{ binary: true }});
      }});
      ws.on('message', (data, isBinary) => {{
        if (isBinary) got.bin = Buffer.from(data).toString('utf8');
        else got.txt = data.toString('utf8');
        if (got.txt && got.bin) {{
          ws.close();
          resolve(got);
        }}
      }});
    }} catch (e) {{ reject(e); }}
  }});
  process.stdout.write(JSON.stringify({{ http: httpRes, ws: wsRes }}));
}} else if (mode === 'tunnel-http-get') {{
  const [connectPort, certPath] = extra.split(',');
  const ca = fs.readFileSync(certPath);
  const tlsSock = await new Promise((resolve, reject) => {{
    const req = http.request({{
      host: '127.0.0.1',
      port: Number(connectPort),
      method: 'CONNECT',
      path: 'isolated-local-sim.trycloudflare.com:443',
    }});
    req.on('connect', (res, sock) => {{
      if (res.statusCode !== 200) return reject(new Error(`CONNECT ${{res.statusCode}}`));
      const s = tls.connect({{
        socket: sock,
        servername: 'isolated-local-sim.trycloudflare.com',
        ca,
      }}, () => resolve(s));
      s.on('error', reject);
    }});
    req.on('error', reject);
    req.end();
  }});
  const agent = new https.Agent({{ keepAlive: false }});
  agent.createConnection = () => tlsSock;
  const httpRes = await new Promise((resolve, reject) => {{
    const req = https.request({{
      host: u.hostname,
      port: 443,
      path: u.pathname + u.search,
      headers: {{ origin: u.origin }},
      agent,
      ca,
    }}, (r) => {{
      let b = '';
      r.on('data', (c) => b += c);
      r.on('end', () => resolve({{ status: r.statusCode, body: b }}));
    }});
    req.on('error', reject);
    req.end();
  }});
  process.stdout.write(JSON.stringify(httpRes));
}}
"#
    );
    let path = dir.join("probe-http-ws.mjs");
    std::fs::write(&path, script).expect("write probe-http-ws.mjs");
    path
}

fn run_probe(node: &Path, probe_script: &Path, mode: &str, url: &str, extra: &str) -> Value {
    let out = Command::new(node)
        .arg(probe_script)
        .arg(mode)
        .arg(url)
        .arg(extra)
        .output()
        .expect("run probe script");
    assert!(
        out.status.success(),
        "probe '{mode}' failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).expect("parse probe output")
}

fn current_epoch_ms() -> u64 {
    crate::SystemClock::new().now_epoch_ms().0
}

fn write_server_script(dir: &Path, name: &str, port_file: Option<&Path>) -> PathBuf {
    let path = dir.join(name);
    let write_line = match port_file {
        Some(pf) => format!(
            "require('node:fs').writeFileSync({}, String(srv.address().port));",
            serde_json::to_string(&pf.to_string_lossy().into_owned()).unwrap()
        ),
        None => "process.stdout.write('PORT=' + srv.address().port + '\\n');".to_string(),
    };
    let code = format!(
        r#"
const http = require('node:http');
const srv = http.createServer((_req, res) => res.end('server-ok'));
srv.listen(0, '127.0.0.1', () => {{
  {write_line}
}});
"#
    );
    std::fs::write(&path, code).expect("write server script");
    path
}

fn seed_plain_session(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    sid: &str,
    machine: &MachineId,
    owner: &str,
    local_project_id: Option<&str>,
) {
    let meta_entry = format!("session-{sid}");
    hub.flock_put_batch(
        ws,
        &DataPlaneRoom::Meta,
        &[(&["e", &meta_entry], &json!(true))],
    )
    .expect("seed session entry");
    let mut fields = BTreeMap::from([
        ("userId".to_string(), json!(owner)),
        ("machineId".to_string(), json!(machine.0)),
    ]);
    if let Some(pid) = local_project_id {
        fields.insert(
            "project".to_string(),
            json!({ "kind": "local", "localProjectId": pid }),
        );
    }
    hub.update_loro_session_meta_fields(ws, sid, &fields)
        .expect("seed session meta");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_worker_full_lifecycle_local_http_ws_teammate_stop_tunnel_recovery_tonbo_hold_and_e2ee_isolation()
 {
    let dir = tempfile::tempdir().expect("tempdir");
    let node = resolve_node_binary();
    let (worker_node, worker_script) = bundle_real_workers(dir.path());
    let (cert_path, key_path) = generate_self_signed_tunnel_cert(dir.path());
    let cf_state_path = dir.path().join("mock-cf-state.json");
    let (_connect_guard, connect_port) =
        spawn_local_connect_proxy(&node, dir.path(), &cf_state_path);
    let (_target_guard, target_port) = spawn_loopback_http_ws_target(&node, dir.path());
    let probe_script = write_probe_client_script(dir.path());

    // Isolated fake Tonbo hold Unix socket + deterministic fake clock/timers.
    let hold_socket = dir.path().join("tonbo-hold.sock");
    let fail_tonbo = Arc::new(AtomicBool::new(false));
    let fail_tonbo_srv = Arc::clone(&fail_tonbo);
    let hold_server = FakeUnixHoldServer::start(&hold_socket, move |_req, mut stream| {
        let should_fail = fail_tonbo_srv.load(AtomicOrdering::SeqCst);
        Box::pin(async move {
            let resp = if should_fail {
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 11\r\nConnection: close\r\n\r\nunavailable".as_slice()
            } else {
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok".as_slice()
            };
            drop(tokio::io::AsyncWriteExt::write_all(&mut stream, resp).await);
            drop(tokio::io::AsyncWriteExt::shutdown(&mut stream).await);
        })
    })
    .await;

    let timers = FakeClockAndTimers::new(1_797_292_800_000);
    let hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(hold_socket),
        hold_path: None,
        ttl_seconds: Some(300),
        idle_window_ms: Some(180_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: Some(1_000),
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));

    // Isolated mock runtime artifact server (starts returning 503 to prove partial-failure recovery).
    let (mock_runtime_port, stop_runtime_srv, runtime_srv_handle) = spawn_mock_503_runtime_server();
    let runtime_base_url = format!("http://127.0.0.1:{mock_runtime_port}");

    let backend = Arc::new(MockCloudBackend {
        profile: BackendProfile {
            profile_id: ProfileId("sim-cloud".to_string()),
            server_origin: "http://127.0.0.1:0".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst-sim".to_string(),
                control_api_url: "http://127.0.0.1:0/api".to_string(),
                auth_issuer_url: "http://127.0.0.1:0".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        control: MockCloudControl {
            accept_proof: AtomicBool::new(false),
            allowed_members: Mutex::new(HashSet::from(["teammate-ok".to_string()])),
            access_checks: Mutex::new(Vec::new()),
            verify_calls: Mutex::new(Vec::new()),
        },
    });

    let machine = MachineId("m-real-preview".to_string());
    let ws = WorkspaceId("ws-real-preview".to_string());
    let e2ee_ws = WorkspaceId("ws-real-preview-e2ee".to_string());
    let hub = LoroEngineHub::in_memory(machine.clone());
    let pty = Arc::new(crate::pty::PortablePtyManager::new());
    let push_sink = Arc::new(NoopPushSink::default());
    let data_dir = dir.path().join("isolated-data");
    std::fs::create_dir_all(&data_dir).expect("data dir");

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: machine.clone(),
            identity: Arc::new(StaticMachineIdentity(machine.clone())),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: runtime_base_url.clone(),
                },
            }),
            projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), ws.clone())),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir.path())),
            artifacts: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: runtime_base_url,
                },
            }),
            acp: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Disabled,
            }),
            pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
            worktree: Arc::new(GitWorktreeManager::new(dir.path())),
            backend: Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_secs(2),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_data_dir(data_dir.clone())
    .with_tonbo_hold(Arc::clone(&hold));
    runtime.attach_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn DataPlanePushSink>);
    runtime.set_web_preview_worker_override_for_test(worker_node, worker_script);
    runtime.set_web_preview_extra_env_for_test(BTreeMap::from([
        (
            "HTTPS_PROXY".to_string(),
            format!("http://127.0.0.1:{connect_port}"),
        ),
        (
            "NO_PROXY".to_string(),
            "127.0.0.1,localhost,::1".to_string(),
        ),
        (
            "NODE_EXTRA_CA_CERTS".to_string(),
            cert_path.to_string_lossy().into_owned(),
        ),
    ]));

    let sid = SessionId("sess-real-1".to_string());
    seed_plain_session(&hub, &ws, &sid.0, &machine, "alice", Some("proj-shared-1"));
    let local_alice = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("alice".to_string())),
    };

    // 1. Real worker -> local candidate report + endpoint acquire + real HTTP & WS proxy + Tonbo hold.
    let mut cand = PreviewCandidateRecord {
        session_id: sid.clone(),
        protocol: "http".to_string(),
        host: "127.0.0.1".to_string(),
        port: target_port,
        path: None,
        dev_server_type: Some("vite".to_string()),
        command: None,
        cwd: None,
        pid: None,
        status: None,
        reported_at_ms: current_epoch_ms() as i64,
    };
    runtime
        .execute_async(
            &local_alice,
            AppCommand::ReportPreviewCandidate {
                workspace_id: ws.clone(),
                candidate: cand.clone(),
            },
        )
        .await
        .expect("report candidate");
    let loro_after_cand = hub.session_preview(&ws, &sid.0, None).unwrap();
    assert_eq!(loro_after_cand["candidate"]["status"], "available");

    let target_json = json!({ "protocol": "http", "host": "127.0.0.1", "port": target_port });
    let acquired = runtime
        .request_preview(
            &local_alice,
            &ws,
            "session/preview-endpoint-acquire",
            json!({ "sessionId": sid.0, "target": target_json }),
        )
        .expect("endpoint acquire");
    assert_eq!(acquired["success"], true);
    let viewer_url = acquired["endpoint"]["viewerUrl"].as_str().unwrap();
    let endpoint_id = acquired["endpoint"]["endpointId"].as_str().unwrap();

    // Anonymous local access rejected (403); tokenized HTTP + WS succeeds with rewritten Origin.
    let anon = run_probe(&node, &probe_script, "local-http-no-token", viewer_url, "");
    assert_eq!(anon["status"], 403);
    let local_ok = run_probe(&node, &probe_script, "local-http-and-ws", viewer_url, "");
    assert_eq!(local_ok["http"]["status"], 200);
    assert_eq!(local_ok["http"]["body"]["ok"], true);
    assert_eq!(
        local_ok["http"]["body"]["seenOrigin"],
        format!("http://127.0.0.1:{target_port}")
    );
    assert_eq!(local_ok["ws"]["txt"], "txt:hello-local");
    assert_eq!(local_ok["ws"]["bin"], "bin:\u{1}\u{2}\u{3}");

    // Tonbo hold stays active past idle_window_ms (180s) while local endpoint is held!
    hold.flush().await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "PUT");
    timers.advance_by(&hold, 240_000).await;
    assert!(hold_server.snapshot().iter().all(|r| r.method == "PUT"));

    // Release endpoint -> idle window expires -> Tonbo DELETEs hold cleanly.
    let released = runtime
        .request_preview(
            &local_alice,
            &ws,
            "session/preview-endpoint-release",
            json!({ "sessionId": sid.0, "endpointId": endpoint_id }),
        )
        .expect("endpoint release");
    assert_eq!(released["success"], true);
    timers.advance_by(&hold, 180_000).await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "DELETE");

    // 2. Partial failure recovery: unseeded cloudflared + 503 runtime server fails cleanly without leaking Tonbo hold.
    let teammate_ok = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("sim-cloud".to_string()),
        user_id: UserId("teammate-ok".to_string()),
    };
    let teammate_denied = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("sim-cloud".to_string()),
        user_id: UserId("teammate-denied".to_string()),
    };
    let approval = |uid: &str, t: &Value| {
        json!({
            "source": "browser_address",
            "targetClass": "loopback",
            "target": t,
            "confirmedByUserId": uid,
            "confirmedAt": current_epoch_ms(),
        })
    };

    let denied_create = runtime
        .request_preview(
            &teammate_denied,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-denied",
                "target": target_json,
                "approval": approval("teammate-denied", &target_json),
            }),
        )
        .unwrap();
    assert_eq!(denied_create["success"], false);
    assert_eq!(denied_create["error"], "grant_denied");

    let partial_fail_create = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "target": target_json,
                "approval": approval("teammate-ok", &target_json),
            }),
        )
        .unwrap();
    assert_eq!(partial_fail_create["success"], false);
    assert_eq!(partial_fail_create["error"], "tunnel_creation_failed");
    assert_eq!(
        hub.session_preview(&ws, &sid.0, None).unwrap()["connection"]["status"],
        "failed"
    );
    timers.advance_by(&hold, 180_000).await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "DELETE");

    // 3. Seed isolated mock cloudflared, create tunnel as cloud teammate, proxy HTTP + WS through local tunnel.
    seed_mock_cloudflared_binary(&data_dir, &cert_path, &key_path, &cf_state_path);
    let created = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "target": target_json,
                "approval": approval("teammate-ok", &target_json),
            }),
        )
        .expect("teammate tunnel create");
    assert_eq!(created["success"], true, "create failed: {created}");
    assert_eq!(created["connection"]["status"], "active");
    let public_url = created["connection"]["publicUrl"].as_str().unwrap();
    assert_eq!(public_url, "https://isolated-local-sim.trycloudflare.com/");

    let tun_res = run_probe(
        &node,
        &probe_script,
        "tunnel-http-and-ws",
        public_url,
        &format!("{connect_port},{}", cert_path.display()),
    );
    assert_eq!(tun_res["http"]["status"], 200);
    assert_eq!(tun_res["http"]["body"]["path"], "/hello-tunnel");
    assert_eq!(
        tun_res["http"]["body"]["seenOrigin"],
        format!("http://127.0.0.1:{target_port}")
    );
    assert_eq!(tun_res["ws"]["txt"], "txt:hello-tunnel-ws");
    assert_eq!(tun_res["ws"]["bin"], "bin:\u{7}\u{8}\u{9}");

    // 4. Long-running tunnel keeps Tonbo hold renewed past 180s idle window AND recovers from Tonbo 503.
    hold.flush().await;
    let count_before_long = hold_server.snapshot().len();
    timers.advance_by(&hold, 240_000).await;
    let after_long = hold_server.snapshot();
    assert!(after_long.len() >= count_before_long + 4);
    assert!(
        after_long[count_before_long..]
            .iter()
            .all(|r| r.method == "PUT")
    );

    fail_tonbo.store(true, AtomicOrdering::SeqCst);
    timers.advance_by(&hold, 60_000).await;
    fail_tonbo.store(false, AtomicOrdering::SeqCst);
    timers.advance_by(&hold, 60_000).await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "PUT");

    // 5. Tunnel exit recovery: SIGKILL mock cloudflared -> failed state + Tonbo hold release -> recreate recovers!
    let cf_state: Value =
        serde_json::from_str(&std::fs::read_to_string(&cf_state_path).unwrap()).unwrap();
    let cf_pid = cf_state["pid"].as_u64().unwrap() as i32;
    std::fs::remove_file(&cf_state_path).expect("remove mock cloudflared state");
    #[cfg(unix)]
    rustix::process::kill_process(
        rustix::process::Pid::from_raw(cf_pid).expect("valid cf pid"),
        rustix::process::Signal::KILL,
    )
    .expect("kill mock cloudflared");
    #[cfg(not(unix))]
    assert!(
        Command::new(&node)
            .args(["-e", &format!("process.kill({cf_pid}, 'SIGKILL')")])
            .status()
            .unwrap()
            .success()
    );

    let mut saw_failed = false;
    for _ in 0..100 {
        let p = hub.session_preview(&ws, &sid.0, None).unwrap();
        if p["connection"]["status"] == "failed" {
            saw_failed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(saw_failed, "tunnel crash must mark Loro preview failed");
    timers.advance_by(&hold, 180_000).await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "DELETE");

    let recovered = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "target": target_json,
                "approval": approval("teammate-ok", &target_json),
            }),
        )
        .expect("recover after tunnel exit");
    assert_eq!(recovered["success"], true);
    assert_eq!(recovered["connection"]["status"], "active");
    hold.flush().await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "PUT");

    // 6. Cloud teammate stopProcess: unconfirmed external server survives; PTY-owned server stops via /proc.
    let ctrl = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "machine/preview-control",
            json!({ "machineId": machine.0 }),
        )
        .unwrap();
    let runtime_nonce = ctrl["runtimeNonce"].as_str().unwrap().to_string();

    let ext_script = write_server_script(dir.path(), "external-srv.cjs", None);
    let mut ext_child = Command::new(&node)
        .arg(&ext_script)
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn external server");
    let mut ext_line = String::new();
    BufReader::new(ext_child.stdout.take().unwrap())
        .read_line(&mut ext_line)
        .unwrap();
    let ext_port: u16 = ext_line
        .trim()
        .strip_prefix("PORT=")
        .unwrap()
        .parse()
        .unwrap();
    let ext_target = json!({ "protocol": "http", "host": "127.0.0.1", "port": ext_port });

    let ext_create = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "target": ext_target,
                "approval": approval("teammate-ok", &ext_target),
            }),
        )
        .unwrap();
    assert_eq!(ext_create["success"], true);

    // Proof required and validated for stopProcess.
    let no_proof_stop = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-revoke",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "stopProcess": true,
            }),
        )
        .unwrap();
    assert_eq!(no_proof_stop["error"], "grant_denied");

    let bad_req_id = uuid::Uuid::new_v4().to_string();
    let bad_proof_stop = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-revoke",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "stopProcess": true,
                "proof": { "runtimeNonce": runtime_nonce, "requestId": bad_req_id, "requestToken": "bad" },
            }),
        )
        .unwrap();
    assert_eq!(bad_proof_stop["error"], "grant_denied");
    assert_eq!(backend.control.verify_calls.lock().len(), 1);

    backend
        .control
        .accept_proof
        .store(true, AtomicOrdering::SeqCst);
    let ext_req_id = uuid::Uuid::new_v4().to_string();
    let revoke_ext = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-revoke",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "stopProcess": true,
                "proof": { "runtimeNonce": runtime_nonce, "requestId": ext_req_id, "requestToken": "ok" },
            }),
        )
        .unwrap();
    assert_eq!(revoke_ext["success"], true, "revoke_ext={revoke_ext}");
    assert!(
        ext_child.try_wait().unwrap().is_none(),
        "external server must not be killed"
    );
    drop(ext_child.kill());
    drop(ext_child.wait());

    // Now start a server inside a real session PTY terminal and revoke with stopProcess: true.
    let owned_port_file = dir.path().join("owned-pty-port.txt");
    let owned_script = write_server_script(dir.path(), "owned-srv.cjs", Some(&owned_port_file));
    let term = pty
        .open_terminal(TerminalOpenSpec {
            session_id: sid.clone(),
            cwd: dir.path().to_path_buf(),
            shell_program: "/bin/sh".to_string(),
            shell_args: vec![
                "-c".to_string(),
                format!(
                    "exec {} {}",
                    node.to_string_lossy(),
                    owned_script.to_string_lossy()
                ),
            ],
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
        })
        .expect("open session PTY server");
    let mut owned_port: Option<u16> = None;
    for _ in 0..100 {
        if let Ok(raw) = std::fs::read_to_string(&owned_port_file)
            && let Ok(p) = raw.trim().parse::<u16>()
        {
            owned_port = Some(p);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let owned_port = owned_port.expect("owned PTY server listening port");
    let owned_target = json!({ "protocol": "http", "host": "127.0.0.1", "port": owned_port });
    let owned_create = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "target": owned_target,
                "approval": approval("teammate-ok", &owned_target),
            }),
        )
        .unwrap();
    assert_eq!(owned_create["success"], true, "owned_create={owned_create}");

    let owned_req_id = uuid::Uuid::new_v4().to_string();
    let revoke_owned = runtime
        .request_preview(
            &teammate_ok,
            &ws,
            "session/preview-revoke",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "teammate-ok",
                "stopProcess": true,
                "proof": { "runtimeNonce": runtime_nonce, "requestId": owned_req_id, "requestToken": "ok" },
            }),
        )
        .unwrap();
    assert_eq!(revoke_owned["success"], true, "revoke_owned={revoke_owned}");
    let mut stopped_owned = false;
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", owned_port)).is_err() {
            stopped_owned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        stopped_owned,
        "session-owned server must be stopped on stopProcess revoke"
    );
    drop(pty.close_terminal(&term.terminal_id));

    // 7. E2EE workspace gap & isolation check: never expands sharing or publishes tunnels.
    hub.configure_workspace_e2ee(&e2ee_ws, [0xaa; 32], [0x11; 32], &[])
        .expect("configure encrypted workspace");
    let e2ee_sid = SessionId("sess-e2ee-1".to_string());
    seed_plain_session(&hub, &e2ee_ws, &e2ee_sid.0, &machine, "alice", None);
    let e2ee_remote_err = runtime
        .request_preview(
            &teammate_ok,
            &e2ee_ws,
            "session/preview-create",
            json!({
                "sessionId": e2ee_sid.0,
                "requestedByUserId": "teammate-ok",
                "target": target_json,
                "approval": approval("teammate-ok", &target_json),
            }),
        )
        .unwrap_err();
    assert_eq!(e2ee_remote_err.kind, PortErrorKind::Forbidden);
    let e2ee_member_err = runtime
        .request_preview(
            &VerifiedPrincipal::EncryptedMember {
                profile_id: ProfileId("sim-cloud".to_string()),
                account_id: UserId("teammate-ok".to_string()),
                execution_user_id: UserId("e2ee-member:teammate-ok".to_string()),
                device_pubkey_hex: "00".repeat(32),
            },
            &e2ee_ws,
            "session/preview-create",
            json!({
                "sessionId": e2ee_sid.0,
                "requestedByUserId": "teammate-ok",
                "target": target_json,
                "approval": approval("teammate-ok", &target_json),
            }),
        )
        .unwrap_err();
    assert_eq!(e2ee_member_err.kind, PortErrorKind::Forbidden);
    cand.session_id = e2ee_sid.clone();
    let e2ee_agent_caller = VerifiedPrincipal::AgentSession {
        session_id: e2ee_sid.clone(),
        workspace_id: e2ee_ws.clone(),
        machine_id: machine.clone(),
        account_id: None,
    };
    runtime
        .execute_async(
            &e2ee_agent_caller,
            AppCommand::ReportPreviewCandidate {
                workspace_id: e2ee_ws.clone(),
                candidate: cand,
            },
        )
        .await
        .expect("local encrypted candidate report stays local");
    let e2ee_preview = hub.session_preview(&e2ee_ws, &e2ee_sid.0, None).unwrap();
    assert_eq!(e2ee_preview["candidate"]["status"], "available");
    assert!(e2ee_preview.get("connection").is_none());

    // 8. Archive session + clean runtime shutdown releases all Tonbo holds cleanly.
    let re_created = runtime
        .request_preview(
            &local_alice,
            &ws,
            "session/preview-create",
            json!({
                "sessionId": sid.0,
                "requestedByUserId": "alice",
                "target": target_json,
                "approval": approval("alice", &target_json),
            }),
        )
        .unwrap();
    assert_eq!(re_created["success"], true);
    runtime.archive_single_session(&ws, &sid).await.unwrap();
    assert_eq!(
        hub.session_preview(&ws, &sid.0, None).unwrap()["connection"]["closedReason"],
        "session_ended"
    );

    stop_runtime_srv.store(true, AtomicOrdering::Relaxed);
    drop(runtime_srv_handle.join());
    runtime.shutdown().await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "DELETE");
    assert_eq!(timers.pending_count(), 0);
    hold_server.close().await;
}

#[derive(Clone)]
struct E2eeTestDevice {
    seed: [u8; 32],
    key_set: loro_e2ee_core::protocol::ledger::DeviceKeySet,
    xwing_seed: [u8; 32],
    xwing_pk: [u8; loro_e2ee_core::xwing_hpke::PK_LEN],
}

fn e2ee_test_device(seed_byte: u8) -> E2eeTestDevice {
    let profile = loro_e2ee_core::ProtocolProfile::lody_v1();
    let seed = [seed_byte; 32];
    let encryption_seed = [seed_byte.wrapping_add(0x40); 32];
    let transport_seed = [seed_byte.wrapping_add(0x80); 32];
    let key_set = loro_e2ee_core::protocol::ledger::derive_device_key_set(
        &seed,
        &encryption_seed,
        &transport_seed,
        &profile,
    )
    .expect("derive e2ee test key_set");
    let xwing_seed = [seed_byte.wrapping_add(0xa0); 32];
    let xwing_pk = loro_e2ee_core::xwing_hpke::XWingSecretSeed::from_bytes(xwing_seed)
        .derive_public_key()
        .expect("derive xwing pk");
    E2eeTestDevice {
        seed,
        key_set,
        xwing_seed,
        xwing_pk,
    }
}

struct E2eePreviewTrustFixture {
    ledger: loro_e2ee_core::protocol::ledger::LedgerView,
    machine_device: E2eeTestDevice,
    head_reply: parking_lot::RwLock<lody_core::MachineSharingReadHeadReply>,
    revoked_devices: Mutex<HashSet<[u8; 32]>>,
    authority: Arc<LedgerAuthority>,
}

#[async_trait::async_trait]
impl crate::e2ee_gateway::VerifiedLedgerSnapshotSource for E2eePreviewTrustFixture {
    fn read_verified_snapshot(
        &self,
        _ws: &WorkspaceId,
    ) -> PortResult<Option<crate::e2ee_gateway::VerifiedLedgerSnapshot>> {
        Ok(Some(crate::e2ee_gateway::VerifiedLedgerSnapshot {
            ledger: self.ledger.clone(),
            lifecycle: crate::e2ee_gateway::VerifiedWorkspaceLifecycle::Ready,
        }))
    }

    fn ledger_authority(&self) -> Arc<LedgerAuthority> {
        Arc::clone(&self.authority)
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        let genesis = self.ledger.genesis();
        let read = self.authority.begin_read(workspace_id, genesis);
        self.authority
            .finish_read(read, LatestReadOutcome::Confirmed);
    }
}

impl crate::e2ee_gateway::MachineKeyProvider for E2eePreviewTrustFixture {
    fn rpc_secret_seed(
        &self,
        _ws: &WorkspaceId,
        _dev: &[u8; 32],
        _k: &str,
    ) -> PortResult<Option<zeroize::Zeroizing<[u8; 32]>>> {
        Ok(None)
    }

    fn workspace_epoch_key(
        &self,
        _ws: &WorkspaceId,
        _dev: &[u8; 32],
        _epoch: u32,
    ) -> PortResult<Option<zeroize::Zeroizing<[u8; 32]>>> {
        Ok(Some(zeroize::Zeroizing::new([0x42; 32])))
    }

    fn p384_private_scalar(
        &self,
        _ws: &WorkspaceId,
        dev: &[u8; 32],
    ) -> PortResult<Option<zeroize::Zeroizing<[u8; 48]>>> {
        if *dev == self.machine_device.key_set.device_id {
            let p384 = loro_e2ee_core::pq_sig::derive_device_p384_key(
                &self.machine_device.seed,
                &loro_e2ee_core::ProtocolProfile::lody_v1(),
            );
            return Ok(Some(zeroize::Zeroizing::new(*p384.private_scalar())));
        }
        Ok(None)
    }
}

#[async_trait::async_trait]
impl crate::e2ee_gateway::MachineSharingReadPort for E2eePreviewTrustFixture {
    async fn read_machine_sharing_head(
        &self,
        _scope: &lody_core::MachineSharingScope,
    ) -> PortResult<lody_core::MachineSharingReadHeadReply> {
        Ok(self.head_reply.read().clone())
    }

    async fn read_machine_sharing_version(
        &self,
        _scope: &lody_core::MachineSharingScope,
        _rev: u64,
    ) -> PortResult<lody_core::MachineSharingV4> {
        match self.head_reply.read().clone() {
            lody_core::MachineSharingReadHeadReply::Active {
                inline_version: Some(version),
                ..
            } => Ok(*version),
            _ => Err(PortError::new(
                PortErrorKind::NotFound,
                "sharing version unavailable",
            )),
        }
    }
}

struct RevocableE2eeTrust {
    inner: Arc<crate::e2ee_gateway::LedgerE2eeWorkspaceTrust>,
    source: Arc<E2eePreviewTrustFixture>,
}

#[async_trait::async_trait]
impl crate::e2ee_gateway::E2eeWorkspaceTrustPort for RevocableE2eeTrust {
    fn ledger_authority(&self) -> Option<Arc<LedgerAuthority>> {
        self.inner.ledger_authority()
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        self.inner.read_latest_ledger(workspace_id).await;
    }

    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<crate::e2ee_gateway::E2eeWorkspaceTrustState>> {
        self.inner.workspace_trust(workspace_id)
    }

    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<crate::e2ee_gateway::E2eeLedgerDeviceRecord>> {
        let mut rec = self.inner.resolve_device(workspace_id, device_id)?;
        if let Some(ref mut dev) = rec
            && self.source.revoked_devices.lock().contains(&dev.device_id)
        {
            dev.revoked = true;
        }
        Ok(rec)
    }

    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        self.inner
            .verify_ledger_position(workspace_id, ledger_position, ledger_head)
    }

    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<zeroize::Zeroizing<[u8; 32]>>> {
        self.inner.rpc_secret_seed_for_key(workspace_id, key_id)
    }

    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
    ) -> PortResult<Option<zeroize::Zeroizing<[u8; 32]>>> {
        self.inner.workspace_epoch_key(workspace_id, epoch)
    }

    async fn read_machine_sharing_head(
        &self,
        scope: &lody_core::MachineSharingScope,
    ) -> PortResult<lody_core::MachineSharingReadHeadReply> {
        self.inner.read_machine_sharing_head(scope).await
    }

    async fn read_machine_sharing_version(
        &self,
        scope: &lody_core::MachineSharingScope,
        revision: u64,
    ) -> PortResult<lody_core::MachineSharingV4> {
        self.inner
            .read_machine_sharing_version(scope, revision)
            .await
    }
}

struct E2eeLedgerAnchor {
    ws: WorkspaceId,
    machine_id: MachineId,
    genesis: [u8; 32],
    ledger_pos: u64,
    ledger_head: [u8; 32],
}

fn sign_e2ee_sharing_policy_head(
    scope: lody_core::MachineSharingScope,
    owner: &E2eeTestDevice,
    shared_with_team: bool,
    projects: Vec<String>,
    now_ms: u64,
) -> lody_core::MachineSharingReadHeadReply {
    let profile = loro_e2ee_core::ProtocolProfile::lody_v1();
    let policy = lody_core::MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: 1,
        previous_digest: None,
        shared_with_team,
        projects,
        signer: hex::encode(owner.key_set.device_id),
        issued_at: now_ms,
        request_id: hex::encode([3u8; 16]),
        sessions: Vec::new(),
    };
    let policy_bytes = policy.encode_cbor().expect("encode sharing policy");
    let sig = loro_e2ee_core::pq_sig::composite_sign(
        &owner.seed,
        &profile,
        &[0; loro_e2ee_core::pq_sig::RND_LEN],
        lody_core::MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("sign sharing policy");
    let outer = lody_core::MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: owner.key_set.bundle.control_public_key().to_vec(),
        device_signing_public_key: owner.key_set.bundle.signing_public_key().to_vec(),
        encryption_public_key: owner.key_set.bundle.encryption_public_key().to_vec(),
        transport_public_key: owner.key_set.bundle.transport_public_key().to_vec(),
        composite_signature: sig.to_vec(),
    };
    let p384 = loro_e2ee_core::pq_sig::derive_device_p384_key(&owner.seed, &profile);
    let frame = lody_core::seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        1,
        &[0x42; 32],
        &owner.key_set.device_id,
        p384.private_scalar().as_slice(),
        &outer,
        &[2u8; loro_e2ee_core::content::CONTENT_NONCE_BYTES],
    )
    .expect("seal sharing frame");
    let digest = hex::encode(Sha256::digest(&frame));
    let version = lody_core::MachineSharingV4 {
        version: lody_core::MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision: 1,
        digest: digest.clone(),
        previous_digest: None,
        request_id: hex::encode([3u8; 16]),
        frame_hex: hex::encode(frame),
    };
    lody_core::MachineSharingReadHeadReply::Active {
        scope,
        revision: 1,
        digest,
        inline_version: Some(Box::new(version)),
    }
}

fn sign_e2ee_preview_intent(
    device: &E2eeTestDevice,
    anchor: &E2eeLedgerAnchor,
    sid: &str,
    request_id: &str,
    method: &str,
    params: &Value,
) -> String {
    let profile = loro_e2ee_core::ProtocolProfile::lody_v1();
    let content_digest = lody_core::canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": params,
    }))
    .expect("canonical preview digest");
    let subject = lody_core::ExecutionIntentSubject {
        kind: lody_core::IntentKind::MemberMessage,
        genesis: anchor.genesis,
        workspace_id: anchor.ws.0.clone(),
        target_machine_id: anchor.machine_id.0.clone(),
        scope: sid.to_string(),
        message_id: request_id.to_string(),
        content_digest,
        ledger_position: anchor.ledger_pos,
        ledger_head: anchor.ledger_head,
    };
    subject
        .sign_record_with_device_seed(&device.seed, device.key_set.device_id, &profile)
        .expect("sign preview intent")
        .encode_base64url()
        .expect("encode preview intent")
}

fn assert_no_plaintext_preview_leak(blob: &[u8], secrets: &[&str]) {
    let lossy = String::from_utf8_lossy(blob);
    for needle in secrets {
        assert!(
            !lossy.contains(needle),
            "sealed E2EE bytes must not leak plaintext '{needle}'"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_worker_e2ee_preview_create_status_revoke_cross_member_and_no_plaintext_leak() {
    use crate::e2ee_gateway::{
        DaemonE2eeBusinessRpcExecutor, E2eeBusinessRpcExecutor, InMemoryRealtimeJournalStore,
        LedgerE2eeWorkspaceTrust, RealtimeJournal, RealtimeJournalRequest, RealtimeJournalState,
        RealtimeRequestKey, ledger_user_id_from_account_id,
    };
    use lody_app::{ApplicationService, RemoteE2eeRpcEnvelope};
    use lody_core::e2ee::{open_xwing_sealed_box, seal_xwing_sealed_box};
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::RND_LEN;
    use loro_e2ee_core::protocol::ledger::{
        DeviceKind, LedgerTip, LedgerView, MemberAdmission, Operation,
        sign_genesis_record_with_rnd, sign_ordinary_record_with_rnd,
    };
    use loro_e2ee_core::xwing_hpke::PK_LEN;

    let dir = tempfile::tempdir().expect("tempdir");
    let node = resolve_node_binary();
    let (worker_node, worker_script) = bundle_real_workers(dir.path());
    let (cert_path, key_path) = generate_self_signed_tunnel_cert(dir.path());
    let cf_state_path = dir.path().join("mock-cf-state.json");
    let (_connect_guard, connect_port) =
        spawn_local_connect_proxy(&node, dir.path(), &cf_state_path);
    let (_target_guard, target_port) = spawn_loopback_http_ws_target(&node, dir.path());

    let hold_socket = dir.path().join("tonbo-e2ee-hold.sock");
    let hold_server = FakeUnixHoldServer::start(&hold_socket, |_req, mut stream| {
        Box::pin(async move {
            let resp = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            drop(tokio::io::AsyncWriteExt::write_all(&mut stream, resp).await);
            drop(tokio::io::AsyncWriteExt::shutdown(&mut stream).await);
        })
    })
    .await;

    let timers = FakeClockAndTimers::new(1_797_292_800_000);
    let hold = Arc::new(TonboHoldManager::new(TonboHoldOptions {
        socket_path: Some(hold_socket),
        hold_path: None,
        ttl_seconds: Some(300),
        idle_window_ms: Some(180_000),
        renew_interval_ms: Some(60_000),
        request_timeout_ms: Some(1_000),
        enabled: Some(true),
        clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
        runtime_handle: Some(tokio::runtime::Handle::current()),
        sleep_driver: Some(Arc::clone(&timers) as Arc<dyn TonboHoldSleep>),
    }));

    let ws = WorkspaceId("ws-e2ee-preview".to_string());
    let machine = MachineId("m-e2ee-preview".to_string());
    let owner_uid = "0wnere2ee1";
    let bob_uid = "memberb0b2";
    let carol_uid = "rec0vcar03";

    let owner_dev = e2ee_test_device(11);
    let machine_dev = e2ee_test_device(12);
    let bob_dev = e2ee_test_device(13);
    let carol_recovery_dev = e2ee_test_device(14);

    let owner_membership = [0x11; 16];
    let bob_membership = [0x22; 16];
    let carol_membership = [0x33; 16];

    let profile = ProtocolProfile::lody_v1();
    let (r0, genesis) = sign_genesis_record_with_rnd(
        &owner_dev.seed,
        &owner_dev.key_set.bundle,
        &ledger_user_id_from_account_id(owner_uid).unwrap(),
        &owner_membership,
        &[0x11; 32],
        &[0; RND_LEN],
        &profile,
    )
    .expect("genesis");
    let (r1, h1) = sign_ordinary_record_with_rnd(
        &owner_dev.seed,
        &owner_dev.key_set.device_id,
        &genesis,
        &Operation::DeclareCapabilities {
            capabilities: vec![1, 2],
        },
        &[0; RND_LEN],
        &profile,
    )
    .unwrap();
    let (r2, h2) = sign_ordinary_record_with_rnd(
        &owner_dev.seed,
        &owner_dev.key_set.device_id,
        &h1,
        &Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: machine_dev.key_set.bundle.clone(),
            possession_digest: [0xA1; 32],
            machine_id: Some(machine.0.clone()),
            replaces: None,
        },
        &[0; RND_LEN],
        &profile,
    )
    .unwrap();
    let (r3, h3) = sign_ordinary_record_with_rnd(
        &owner_dev.seed,
        &owner_dev.key_set.device_id,
        &h2,
        &Operation::AdmitMember {
            membership_id: bob_membership,
            request: MemberAdmission {
                request_id: [0x44; 16],
                user_id: ledger_user_id_from_account_id(bob_uid).unwrap(),
                key_bundle: bob_dev.key_set.bundle.clone(),
                expires_at: None,
                possession_digest: [0xA2; 32],
            },
        },
        &[0; RND_LEN],
        &profile,
    )
    .unwrap();
    let (r4, ledger_head) = sign_ordinary_record_with_rnd(
        &owner_dev.seed,
        &owner_dev.key_set.device_id,
        &h3,
        &Operation::AdmitMember {
            membership_id: carol_membership,
            request: MemberAdmission {
                request_id: [0x45; 16],
                user_id: ledger_user_id_from_account_id(carol_uid).unwrap(),
                key_bundle: carol_recovery_dev.key_set.bundle.clone(),
                expires_at: None,
                possession_digest: [0xA3; 32],
            },
        },
        &[0; RND_LEN],
        &profile,
    )
    .unwrap();
    let ledger_pos = 5u64;
    let raw_records = [r0, r1, r2, r3, r4];
    let rec_refs: Vec<_> = raw_records.iter().map(Vec::as_slice).collect();
    let ledger = LedgerView::verify_ledger(
        genesis,
        &rec_refs,
        LedgerTip {
            head: ledger_head,
            length: ledger_pos,
        },
        &profile,
    )
    .expect("verified E2EE preview ledger");
    let ledger_pos = ledger.position();
    let ledger_head = ledger.head();

    let generation = hex::encode(
        ledger
            .historical_device(&machine_dev.key_set.device_id)
            .and_then(|d| d.generation_id)
            .unwrap_or(machine_dev.key_set.device_id),
    );
    let now_ms = current_epoch_ms();
    let sharing_head = sign_e2ee_sharing_policy_head(
        lody_core::MachineSharingScope {
            workspace_id: ws.clone(),
            genesis_hash: hex::encode(genesis),
            machine_id: machine.clone(),
            owner_membership_id: hex::encode(owner_membership),
            generation,
        },
        &owner_dev,
        true,
        vec!["proj-shared".to_string()],
        now_ms,
    );
    let anchor = E2eeLedgerAnchor {
        ws: ws.clone(),
        machine_id: machine.clone(),
        genesis,
        ledger_pos,
        ledger_head,
    };
    let source = Arc::new(E2eePreviewTrustFixture {
        ledger,
        machine_device: machine_dev.clone(),
        head_reply: parking_lot::RwLock::new(sharing_head),
        revoked_devices: Mutex::new(HashSet::from([carol_recovery_dev.key_set.device_id])),
        authority: Arc::new(LedgerAuthority::new(Arc::new(crate::SystemClock::new()))),
    });
    let base_trust = Arc::new(LedgerE2eeWorkspaceTrust::new(
        machine.clone(),
        Arc::clone(&source) as Arc<dyn crate::e2ee_gateway::VerifiedLedgerSnapshotSource>,
        Arc::clone(&source) as Arc<dyn crate::e2ee_gateway::MachineKeyProvider>,
        Some(Arc::clone(&source) as Arc<dyn crate::e2ee_gateway::MachineSharingReadPort>),
    ));
    let trust_port: Arc<dyn crate::e2ee_gateway::E2eeWorkspaceTrustPort> =
        Arc::new(RevocableE2eeTrust {
            inner: base_trust,
            source: Arc::clone(&source),
        });

    let backend = Arc::new(MockCloudBackend {
        profile: BackendProfile {
            profile_id: ProfileId("sim-cloud-e2ee".to_string()),
            server_origin: "http://127.0.0.1:0".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst-sim-e2ee".to_string(),
                control_api_url: "http://127.0.0.1:0/api".to_string(),
                auth_issuer_url: "http://127.0.0.1:0".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        control: MockCloudControl {
            accept_proof: AtomicBool::new(true),
            allowed_members: Mutex::new(HashSet::from([bob_uid.to_string()])),
            access_checks: Mutex::new(Vec::new()),
            verify_calls: Mutex::new(Vec::new()),
        },
    });

    let hub = LoroEngineHub::in_memory(machine.clone());
    hub.configure_workspace_e2ee(&ws, genesis, [0x42; 32], &[])
        .expect("configure workspace e2ee");
    let pty = Arc::new(crate::pty::PortablePtyManager::new());
    let push_sink = Arc::new(NoopPushSink::default());
    let data_dir = dir.path().join("isolated-e2ee-data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    seed_mock_cloudflared_binary(&data_dir, &cert_path, &key_path, &cf_state_path);

    let journal_store = Arc::new(InMemoryRealtimeJournalStore::default());
    let journal = Arc::new(RealtimeJournal::new(
        Arc::clone(&journal_store) as Arc<dyn crate::e2ee_gateway::RealtimeJournalStorePort>
    ));

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: machine.clone(),
            identity: Arc::new(StaticMachineIdentity(machine.clone())),
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("/bin/sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: "http://127.0.0.1:0".to_string(),
                },
            }),
            projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), ws.clone())),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir.path())),
            artifacts: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: "http://127.0.0.1:0".to_string(),
                },
            }),
            acp: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Disabled,
            }),
            pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
            worktree: Arc::new(GitWorktreeManager::new(dir.path())),
            backend: Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
            clock: Arc::clone(&timers) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_secs(2),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_data_dir(data_dir)
    .with_tonbo_hold(Arc::clone(&hold))
    .with_e2ee_trust(trust_port)
    .with_e2ee_remote_control(true)
    .with_realtime_journal(Arc::clone(&journal));
    runtime.attach_data_plane_push_sink(Arc::clone(&push_sink) as Arc<dyn DataPlanePushSink>);
    runtime.set_web_preview_worker_override_for_test(worker_node, worker_script);
    runtime.set_web_preview_extra_env_for_test(BTreeMap::from([
        (
            "HTTPS_PROXY".to_string(),
            format!("http://127.0.0.1:{connect_port}"),
        ),
        (
            "NO_PROXY".to_string(),
            "127.0.0.1,localhost,::1".to_string(),
        ),
        (
            "NODE_EXTRA_CA_CERTS".to_string(),
            cert_path.to_string_lossy().into_owned(),
        ),
    ]));

    let executor: Arc<dyn E2eeBusinessRpcExecutor> = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
        Arc::new(runtime.clone()) as Arc<dyn ApplicationService>,
        None,
        machine.clone(),
        None,
    ));
    runtime
        .e2ee_gateway()
        .set_business_rpc_executor(Arc::clone(&executor));

    let sid_shared = "sess-e2ee-shared";
    let sid_priv = "sess-e2ee-priv";
    seed_plain_session(
        &hub,
        &ws,
        sid_shared,
        &machine,
        owner_uid,
        Some("proj-shared"),
    );
    seed_plain_session(
        &hub,
        &ws,
        sid_priv,
        &machine,
        owner_uid,
        Some("proj-private"),
    );

    let approval_for = |uid: &str, target: &Value| {
        json!({
            "source": "share_action",
            "targetClass": "loopback",
            "target": target,
            "confirmedByUserId": uid,
            "confirmedAt": current_epoch_ms(),
        })
    };
    let secrets: Vec<String> = vec![
        "127.0.0.1".to_string(),
        target_port.to_string(),
        "isolated-local-sim".to_string(),
        "trycloudflare.com".to_string(),
        "sess-e2ee-".to_string(),
        owner_uid.to_string(),
        bob_uid.to_string(),
    ];

    let sealed_rpc = |sender_dev: &E2eeTestDevice,
                      req_id: &str,
                      sid: &str,
                      method: &str,
                      params: Value| {
        let rt = runtime.clone();
        let ws = ws.clone();
        let machine = machine.clone();
        let journal = Arc::clone(&journal);
        let store = Arc::clone(&journal_store);
        let secrets = secrets.clone();
        let machine_pk: [u8; PK_LEN] = machine_dev.xwing_pk;
        let caller_pk: [u8; PK_LEN] = sender_dev.xwing_pk;
        let caller_seed = sender_dev.xwing_seed;
        let sender_device_id = sender_dev.key_set.device_id;
        let intent = sign_e2ee_preview_intent(sender_dev, &anchor, sid, req_id, method, &params);
        let req_id_s = req_id.to_string();
        let method_s = method.to_string();
        let sid_s = sid.to_string();
        async move {
            let secret_refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
            let sealed_req = seal_xwing_sealed_box(
                &machine_pk,
                b"lody-e2ee-preview-v1",
                req_id_s.as_bytes(),
                &serde_json::to_vec(&json!({
                    "method": method_s,
                    "sessionId": sid_s,
                    "params": params,
                }))
                .unwrap(),
            )
            .expect("seal request");
            assert_no_plaintext_preview_leak(&sealed_req, &secret_refs);
            let key = RealtimeRequestKey {
                genesis,
                workspace_id: ws.clone(),
                target_machine_id: machine.0.clone(),
                request_id: req_id_s.clone(),
            };
            let j_req = RealtimeJournalRequest {
                key: key.clone(),
                requester_device_id: sender_device_id,
                expires_at_ms: current_epoch_ms() + 120_000,
                encrypted_frame: sealed_req,
            };
            let env = RemoteE2eeRpcEnvelope {
                workspace_id: ws,
                machine_id: machine,
                request_id: req_id_s.clone(),
                method: method_s,
                params,
                requester_device_id_hex: hex::encode(sender_device_id),
                e2ee_intent: Some(intent),
            };
            let gateway = rt.e2ee_gateway();
            let exec_gw = Arc::clone(&gateway);
            let req_id_for_aad = req_id_s.clone();
            let sealed_resp = gateway
                .authorize_and_execute_idempotent_async(
                    env,
                    &journal,
                    j_req,
                    current_epoch_ms(),
                    Some(current_epoch_ms()),
                    move |auth, envelope| {
                        let gw = Arc::clone(&exec_gw);
                        let aad_id = req_id_for_aad.clone();
                        async move {
                            let plain = gw.execute_authorized_async(&auth, envelope).await?;
                            seal_xwing_sealed_box(
                                &caller_pk,
                                b"lody-e2ee-preview-v1",
                                aad_id.as_bytes(),
                                &serde_json::to_vec(&plain).unwrap(),
                            )
                        }
                    },
                )
                .await?;
            assert_no_plaintext_preview_leak(&sealed_resp, &secret_refs);
            if let Some(rec) = journal.read(&key)? {
                assert_no_plaintext_preview_leak(&rec.request.encrypted_frame, &secret_refs);
                if let RealtimeJournalState::Completed { encrypted_outcome } = rec.state {
                    assert_no_plaintext_preview_leak(&encrypted_outcome, &secret_refs);
                }
            }
            let _ = &store;
            let opened = open_xwing_sealed_box(
                &caller_seed,
                b"lody-e2ee-preview-v1",
                req_id_s.as_bytes(),
                &sealed_resp,
            )?;
            Ok::<Value, PortError>(serde_json::from_slice(&opened).expect("decode e2ee response"))
        }
    };

    // 1. Preserve local-only / ordinary-cloud / target / proof guards in E2EE workspace.
    let ordinary_err = runtime
        .request_preview(
            &VerifiedPrincipal::ConnectedMember {
                profile_id: ProfileId("sim-cloud-e2ee".to_string()),
                user_id: UserId(owner_uid.to_string()),
            },
            &ws,
            "session/preview-status",
            json!({ "sessionId": sid_shared, "requestedByUserId": owner_uid }),
        )
        .unwrap_err();
    assert_eq!(ordinary_err.kind, PortErrorKind::Forbidden);

    for local_only in [
        "session/preview-endpoint-acquire",
        "session/preview-endpoint-release",
        "machine/preview-control",
    ] {
        let gw_err = runtime
            .e2ee_gateway()
            .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: machine.clone(),
                request_id: format!("req-blocked-{local_only}"),
                method: local_only.to_string(),
                params: json!({ "sessionId": sid_shared, "requestedByUserId": owner_uid }),
                requester_device_id_hex: hex::encode(owner_dev.key_set.device_id),
                e2ee_intent: None,
            })
            .await
            .unwrap_err();
        assert_eq!(gw_err.kind, PortErrorKind::Forbidden);
    }

    let lan_target = json!({ "protocol": "http", "host": "192.168.10.25", "port": 3000 });
    let lan_res = sealed_rpc(
        &owner_dev,
        "req-e2ee-lan",
        sid_shared,
        "session/preview-create",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "target": lan_target,
            "approval": approval_for(owner_uid, &lan_target),
        }),
    )
    .await
    .unwrap();
    assert_eq!(lan_res["success"], false);
    assert_eq!(lan_res["error"], "host_not_loopback");

    let target_json = json!({ "protocol": "http", "host": "127.0.0.1", "port": target_port });
    let proof_req_id = uuid::Uuid::new_v4().to_string();
    let proof_rejected = sealed_rpc(
        &owner_dev,
        "req-e2ee-proof-closed",
        sid_shared,
        "session/preview-revoke",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "stopProcess": true,
            "proof": { "runtimeNonce": "any-nonce", "requestId": proof_req_id, "requestToken": "ok" },
        }),
    )
    .await
    .unwrap();
    assert_eq!(proof_rejected["success"], false);
    assert_eq!(proof_rejected["error"], "grant_denied");
    assert!(
        backend.control.verify_calls.lock().is_empty(),
        "E2EE verify-control must stay closed without hitting ordinary cloud HTTP"
    );

    // 2. Owner E2EE create -> status -> journal replay -> revoke (with Tonbo hold lifecycle & zero leaks).
    let created = sealed_rpc(
        &owner_dev,
        "req-e2ee-owner-create-1",
        sid_shared,
        "session/preview-create",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "target": target_json,
            "approval": approval_for(owner_uid, &target_json),
        }),
    )
    .await
    .unwrap();
    assert_eq!(created["success"], true, "created={created}");
    assert_eq!(created["connection"]["status"], "active");
    let pub_url = created["connection"]["publicUrl"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(pub_url.starts_with("https://isolated-local-sim.trycloudflare.com/"));
    hold.flush().await;
    assert!(
        hold_server.snapshot().iter().any(|r| r.method == "PUT"),
        "active E2EE tunnel must acquire Tonbo hold"
    );

    // Different sealed bytes under the same requestId fail closed; exact journal record replays identically.
    let conflict_err = sealed_rpc(
        &owner_dev,
        "req-e2ee-owner-create-1",
        sid_shared,
        "session/preview-create",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "target": target_json,
            "approval": approval_for(owner_uid, &target_json),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(conflict_err.kind, PortErrorKind::Conflict);

    let retained_key = RealtimeRequestKey {
        genesis,
        workspace_id: ws.clone(),
        target_machine_id: machine.0.clone(),
        request_id: "req-e2ee-owner-create-1".to_string(),
    };
    let retained_rec = journal
        .read(&retained_key)
        .unwrap()
        .expect("retained journal record");
    let replay_params = json!({
        "sessionId": sid_shared,
        "requestedByUserId": owner_uid,
        "target": target_json,
        "approval": approval_for(owner_uid, &target_json),
    });
    let replay_intent = sign_e2ee_preview_intent(
        &owner_dev,
        &anchor,
        sid_shared,
        "req-e2ee-owner-create-1",
        "session/preview-create",
        &replay_params,
    );
    let replay_sealed = runtime
        .e2ee_gateway()
        .authorize_and_execute_idempotent_async(
            RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: machine.clone(),
                request_id: "req-e2ee-owner-create-1".to_string(),
                method: "session/preview-create".to_string(),
                params: replay_params,
                requester_device_id_hex: hex::encode(owner_dev.key_set.device_id),
                e2ee_intent: Some(replay_intent),
            },
            &journal,
            retained_rec.request,
            current_epoch_ms(),
            Some(current_epoch_ms()),
            |_, _| async { unreachable!("exact replay must never re-execute preview worker") },
        )
        .await
        .expect("exact replay");
    let replayed: Value = serde_json::from_slice(
        &open_xwing_sealed_box(
            &owner_dev.xwing_seed,
            b"lody-e2ee-preview-v1",
            b"req-e2ee-owner-create-1",
            &replay_sealed,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(replayed, created);

    let status_res = sealed_rpc(
        &owner_dev,
        "req-e2ee-owner-status-1",
        sid_shared,
        "session/preview-status",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
        }),
    )
    .await
    .unwrap();
    assert_eq!(status_res["success"], true);
    assert_eq!(status_res["connection"]["status"], "active");
    assert_eq!(status_res["connection"]["publicUrl"], pub_url);

    let owner_revoked = sealed_rpc(
        &owner_dev,
        "req-e2ee-owner-revoke-1",
        sid_shared,
        "session/preview-revoke",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "reason": "owner_revoked",
        }),
    )
    .await
    .unwrap();
    assert_eq!(owner_revoked["success"], true);
    assert_eq!(owner_revoked["connection"]["status"], "closed");

    // 3. Cross-member authorization, requester spoofing refusal, project isolation, stopProcess, and revocation.
    // Spoofed requestedByUserId must be rejected cleanly.
    let spoof_err = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-spoof",
        sid_shared,
        "session/preview-create",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": owner_uid,
            "target": target_json,
            "approval": approval_for(owner_uid, &target_json),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(spoof_err.kind, PortErrorKind::Forbidden);

    // Bob is denied on unshared private project session (`proj-private`), while permitted on `proj-shared`.
    let priv_err = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-priv",
        sid_priv,
        "session/preview-create",
        json!({
            "sessionId": sid_priv,
            "requestedByUserId": bob_uid,
            "target": target_json,
            "approval": approval_for(bob_uid, &target_json),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(priv_err.kind, PortErrorKind::Forbidden);

    // Revoked / unshared member Carol is rejected even on `proj-shared`.
    let carol_err = sealed_rpc(
        &carol_recovery_dev,
        "req-e2ee-carol-denied",
        sid_shared,
        "session/preview-status",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": carol_uid,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(carol_err.kind, PortErrorKind::Forbidden);

    // Start a real PTY-owned server in `sid_shared`, have shared teammate Bob create, inspect status, and revoke w/ stopProcess:true.
    let owned_port_file = dir.path().join("e2ee-owned-pty-port.txt");
    let owned_script =
        write_server_script(dir.path(), "e2ee-owned-srv.cjs", Some(&owned_port_file));
    let term = pty
        .open_terminal(TerminalOpenSpec {
            session_id: SessionId(sid_shared.to_string()),
            cwd: dir.path().to_path_buf(),
            shell_program: "/bin/sh".to_string(),
            shell_args: vec![
                "-c".to_string(),
                format!(
                    "exec {} {}",
                    node.to_string_lossy(),
                    owned_script.to_string_lossy()
                ),
            ],
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
        })
        .expect("open e2ee PTY server");
    let mut owned_port: Option<u16> = None;
    for _ in 0..100 {
        if let Ok(raw) = std::fs::read_to_string(&owned_port_file)
            && let Ok(p) = raw.trim().parse::<u16>()
        {
            owned_port = Some(p);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let owned_port = owned_port.expect("owned e2ee PTY server listening port");
    let owned_target = json!({ "protocol": "http", "host": "127.0.0.1", "port": owned_port });

    let bob_create = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-create",
        sid_shared,
        "session/preview-create",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": bob_uid,
            "target": owned_target,
            "approval": approval_for(bob_uid, &owned_target),
        }),
    )
    .await
    .unwrap();
    assert_eq!(bob_create["success"], true, "bob_create={bob_create}");
    assert_eq!(bob_create["connection"]["status"], "active");

    let bob_status = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-status",
        sid_shared,
        "session/preview-status",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": bob_uid,
        }),
    )
    .await
    .unwrap();
    assert_eq!(bob_status["success"], true);
    assert_eq!(bob_status["connection"]["status"], "active");

    let bob_revoke = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-revoke-stop",
        sid_shared,
        "session/preview-revoke",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": bob_uid,
            "stopProcess": true,
        }),
    )
    .await
    .unwrap();
    assert_eq!(bob_revoke["success"], true, "bob_revoke={bob_revoke}");
    assert_eq!(bob_revoke["connection"]["status"], "closed");
    let mut stopped_owned = false;
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", owned_port)).is_err() {
            stopped_owned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        stopped_owned,
        "authorized shared teammate E2EE stopProcess must stop session-owned listener"
    );
    drop(pty.close_terminal(&term.terminal_id));

    // Revoking Bob in the verified ledger immediately cuts off further E2EE preview RPCs.
    source
        .revoked_devices
        .lock()
        .insert(bob_dev.key_set.device_id);
    let bob_revoked_err = sealed_rpc(
        &bob_dev,
        "req-e2ee-bob-after-revoke",
        sid_shared,
        "session/preview-status",
        json!({
            "sessionId": sid_shared,
            "requestedByUserId": bob_uid,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(bob_revoked_err.kind, PortErrorKind::Forbidden);

    // Zero ordinary cloud HTTP control / machine-access calls occurred across the entire E2EE run.
    assert!(
        backend.control.access_checks.lock().is_empty(),
        "E2EE preview must never leak access checks to ordinary cloud HTTP"
    );
    assert!(
        backend.control.verify_calls.lock().is_empty(),
        "E2EE preview must never leak proof checks to ordinary cloud HTTP"
    );

    runtime.shutdown().await;
    assert_eq!(hold_server.snapshot().last().unwrap().method, "DELETE");
    assert_eq!(timers.pending_count(), 0);
    hold_server.close().await;
}

fn build_device_preview_runtime(
    dir: &Path,
    data_dir: &Path,
    runtime_base_url: String,
    worker_node: PathBuf,
    worker_script: PathBuf,
    extra_env: BTreeMap<String, String>,
) -> DaemonRuntime {
    let machine = MachineId("m-device-preview".to_string());
    let ws = WorkspaceId("ws-device-preview".to_string());
    let hub = LoroEngineHub::in_memory(machine.clone());
    let pty = Arc::new(crate::pty::PortablePtyManager::new());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: machine.clone(),
            identity: Arc::new(StaticMachineIdentity(machine)),
            default_cwd: dir.to_path_buf(),
            shell_command: ("/bin/sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
            inbox: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: runtime_base_url.clone(),
                },
            }),
            projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), ws)),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir)),
            artifacts: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Mirror {
                    base_url: runtime_base_url,
                },
            }),
            acp: Arc::new(DisabledAgentAndInbox {
                source: ManagedArtifactSource::Disabled,
            }),
            pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
            worktree: Arc::new(GitWorktreeManager::new(dir)),
            backend: None,
            clock: Arc::new(crate::SystemClock::new()),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_secs(2),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_data_dir(data_dir.to_path_buf());
    runtime.set_web_preview_worker_override_for_test(worker_node, worker_script);
    runtime.set_web_preview_extra_env_for_test(extra_env);
    runtime
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn device_preview_remote_tunnel_via_real_web_preview_worker_recovers_from_cloudflared_kill() {
    use crate::app_service::mcp_simulator_runtime::device_preview::gateway::DevicePreviewGateway;
    use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::{
        DeviceTunnelOpener, WebPreviewTunnelOpener,
    };
    use crate::app_service::mcp_simulator_runtime::ios_simulator::backend::BaguetteGatewayBackend;
    use std::io::Read as _;
    use std::io::Write as _;
    use std::net::TcpListener;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("isolated-data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let node = resolve_node_binary();
    let (worker_node, worker_script) = bundle_real_workers(dir.path());
    let (cert_path, key_path) = generate_self_signed_tunnel_cert(dir.path());
    let cf_state_path = dir.path().join("mock-cf-state.json");
    let (_connect_guard, connect_port) =
        spawn_local_connect_proxy(&node, dir.path(), &cf_state_path);
    let probe_script = write_probe_client_script(dir.path());

    // Local 503 runtime channel so uncached cloudflared fails fast without hitting the internet.
    let runtime_503 = TcpListener::bind("127.0.0.1:0").expect("bind 503 server");
    let rt_port = runtime_503.local_addr().unwrap().port();
    let requested_cf = Arc::new(AtomicBool::new(false));
    let requested_cf_srv = Arc::clone(&requested_cf);
    std::thread::spawn(move || {
        while let Ok((mut s, _)) = runtime_503.accept() {
            let mut buf = [0u8; 1024];
            if let Ok(n) = s.read(&mut buf) {
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.contains("/api/runtimes/cloudflared/") {
                    requested_cf_srv.store(true, AtomicOrdering::SeqCst);
                }
            }
            drop(s.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"));
        }
    });

    // Fake Baguette server for the real DevicePreviewGateway.
    let b_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let b_port = b_listener.local_addr().unwrap().port();
    let b_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = b_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 2048];
                drop(sock.read(&mut buf).await);
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(sock.write_all(resp.as_bytes()).await);
            });
        }
    });

    let backend = Arc::new(BaguetteGatewayBackend::new(
        "11111111-2222-3333-4444-555555555555".into(),
        b_port,
        false,
    ));
    let gw = DevicePreviewGateway::start(
        "op-remote-1".into(),
        backend,
        Arc::new(|| true),
        Arc::new(|| {}),
        Arc::new(crate::SystemClock::new()),
    )
    .await
    .expect("start gateway");

    let proxy_url = format!("http://127.0.0.1:{connect_port}");
    let extra_env = BTreeMap::from([
        ("HTTPS_PROXY".to_string(), proxy_url.clone()),
        ("https_proxy".to_string(), proxy_url),
        ("ALL_PROXY".to_string(), String::new()),
        ("all_proxy".to_string(), String::new()),
        (
            "NO_PROXY".to_string(),
            "127.0.0.1,localhost,::1".to_string(),
        ),
        (
            "no_proxy".to_string(),
            "127.0.0.1,localhost,::1".to_string(),
        ),
        (
            "NODE_EXTRA_CA_CERTS".to_string(),
            cert_path.to_string_lossy().into_owned(),
        ),
    ]);
    let rt_url = format!("http://127.0.0.1:{rt_port}");
    let runtime = build_device_preview_runtime(
        dir.path(),
        &data_dir,
        rt_url.clone(),
        worker_node,
        worker_script,
        extra_env,
    );
    let opener = WebPreviewTunnelOpener::new(
        Arc::clone(&runtime.preview_worker),
        crate::web_preview::LaunchContext::from_runtime(&runtime),
    );

    // 1. With no cached cloudflared, remote open requests /api/runtimes/cloudflared/ and fails cleanly on 503.
    let err = opener
        .open_tunnel(
            "sess-rem",
            gw.port,
            &gw.remote_path,
            &rt_url,
            Box::new(|| {}),
        )
        .await;
    assert!(err.is_err(), "uncached cloudflared with 503 must fail");
    assert!(
        requested_cf.load(AtomicOrdering::SeqCst),
        "worker must attempt cloudflared download from runtime channel"
    );

    // 2. Seed mock cloudflared under <data_dir>/preview-runtime/runtimes/cloudflared/ -> reachable remote viewer!
    seed_mock_cloudflared_binary(&data_dir, &cert_path, &key_path, &cf_state_path);
    let closed_flag = Arc::new(AtomicBool::new(false));
    let closed_cb = Arc::clone(&closed_flag);
    let tunnel = opener
        .open_tunnel(
            "sess-rem",
            gw.port,
            &gw.remote_path,
            &rt_url,
            Box::new(move || closed_cb.store(true, AtomicOrdering::SeqCst)),
        )
        .await
        .expect("remote tunnel open");
    assert!(
        tunnel
            .viewer_url()
            .starts_with("https://isolated-local-sim.trycloudflare.com/simulator/"),
        "unexpected viewer_url: {}",
        tunnel.viewer_url()
    );

    // Probe HTTP through the mock Quick Tunnel -> reaches DevicePreviewGateway viewer HTML!
    let probe_res = run_probe(
        &node,
        &probe_script,
        "tunnel-http-get",
        tunnel.viewer_url(),
        &format!("{connect_port},{}", cert_path.display()),
    );
    assert_eq!(probe_res["status"], 200, "probe failed: {probe_res}");
    assert!(
        probe_res["body"]
            .as_str()
            .unwrap_or("")
            .contains("op-remote-1"),
        "remote viewer HTML must contain operationId"
    );

    // 3. SIGKILL cloudflared -> worker notices exit and fires on_closed callback!
    let cf_state: Value =
        serde_json::from_str(&std::fs::read_to_string(&cf_state_path).unwrap()).unwrap();
    let cf_pid = cf_state["pid"].as_u64().unwrap() as i32;
    std::fs::remove_file(&cf_state_path).unwrap();
    #[cfg(unix)]
    rustix::process::kill_process(
        rustix::process::Pid::from_raw(cf_pid).expect("valid cf pid"),
        rustix::process::Signal::KILL,
    )
    .expect("kill mock cloudflared");
    #[cfg(not(unix))]
    assert!(
        Command::new(&node)
            .args(["-e", &format!("process.kill({cf_pid}, 'SIGKILL')")])
            .status()
            .unwrap()
            .success()
    );

    for _ in 0..100 {
        if closed_flag.load(AtomicOrdering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        closed_flag.load(AtomicOrdering::SeqCst),
        "killing cloudflared must notify device preview of tunnel failure"
    );

    // 4. A new remote open recovers cleanly with a fresh reachable tunnel!
    let tunnel2 = opener
        .open_tunnel(
            "sess-rem",
            gw.port,
            &gw.remote_path,
            &rt_url,
            Box::new(|| {}),
        )
        .await
        .expect("second remote tunnel open after kill");
    assert!(tunnel2.viewer_url().contains("/remote/"));
    let probe_res2 = run_probe(
        &node,
        &probe_script,
        "tunnel-http-get",
        tunnel2.viewer_url(),
        &format!("{connect_port},{}", cert_path.display()),
    );
    assert_eq!(probe_res2["status"], 200, "probe2 failed: {probe_res2}");
    tunnel2.close().await;

    gw.close().await;
    b_task.abort();
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live macOS iOS Simulator + real Quick Tunnel (cloudflared) verification"]
async fn live_ios_simulator_remote_quick_tunnel_end_to_end() {
    use crate::app_service::mcp_simulator_runtime::device_preview::flow::SIMULATOR_AVC_MAGIC;
    use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::WebPreviewTunnelOpener;
    use crate::app_service::mcp_simulator_runtime::ios_simulator::IosSimulatorManager;
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("isolated-data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let (worker_node, worker_script) = bundle_real_workers(dir.path());

    // Create a temporary iOS simulator without touching existing simulators.
    let rt_out = Command::new("/usr/bin/xcrun")
        .args(["simctl", "list", "runtimes", "--json"])
        .stdin(Stdio::null())
        .output()
        .expect("simctl list runtimes");
    assert!(rt_out.status.success());
    let rt_json: Value = serde_json::from_slice(&rt_out.stdout).unwrap();
    let runtime_entry = rt_json["runtimes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| {
            r["isAvailable"].as_bool() == Some(true)
                && r["identifier"]
                    .as_str()
                    .is_some_and(|s| s.contains(".iOS-"))
        })
        .expect("installed iOS runtime");
    let runtime_id = runtime_entry["identifier"].as_str().unwrap().to_string();
    let dev_type_id = runtime_entry["supportedDeviceTypes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["identifier"]
                .as_str()
                .is_some_and(|s| s.contains("iPhone-"))
        })
        .and_then(|d| d["identifier"].as_str())
        .expect("supported iPhone devicetype")
        .to_string();

    let create_out = Command::new("/usr/bin/xcrun")
        .args([
            "simctl",
            "create",
            "LodyRustIosRemoteVerify-Temp",
            &dev_type_id,
            &runtime_id,
        ])
        .stdin(Stdio::null())
        .output()
        .expect("simctl create");
    assert!(create_out.status.success());
    let temp_udid = String::from_utf8_lossy(&create_out.stdout)
        .trim()
        .to_string();

    struct DeleteGuard(String);
    impl Drop for DeleteGuard {
        fn drop(&mut self) {
            drop(
                Command::new("/usr/bin/xcrun")
                    .args(["simctl", "shutdown", &self.0])
                    .status(),
            );
            drop(
                Command::new("/usr/bin/xcrun")
                    .args(["simctl", "delete", &self.0])
                    .status(),
            );
        }
    }
    let _guard = DeleteGuard(temp_udid.clone());

    let runtime = build_device_preview_runtime(
        dir.path(),
        &data_dir,
        "https://api.lody.ai".to_string(),
        worker_node,
        worker_script,
        BTreeMap::new(),
    );

    let home_lody = lody_env::home_dir().expect("home dir").join(".lody");
    struct LoggingOpener(WebPreviewTunnelOpener);
    #[async_trait::async_trait]
    impl crate::app_service::mcp_simulator_runtime::device_preview::tunnel::DeviceTunnelOpener
        for LoggingOpener
    {
        async fn open_tunnel(
            &self,
            session_id: &str,
            port: u16,
            path: &str,
            runtime_base_url: &str,
            on_closed: Box<dyn FnOnce() + Send>,
        ) -> PortResult<
            Arc<dyn crate::app_service::mcp_simulator_runtime::device_preview::tunnel::DeviceTunnelHandle>,
        >{
            let res = self
                .0
                .open_tunnel(session_id, port, path, runtime_base_url, on_closed)
                .await;
            if let Err(ref e) = res {
                eprintln!("[live-remote-tunnel] open_tunnel failed: {e:?}");
            }
            res
        }
    }
    let opener = Arc::new(LoggingOpener(WebPreviewTunnelOpener::new(
        Arc::clone(&runtime.preview_worker),
        crate::web_preview::LaunchContext::from_runtime(&runtime),
    )));
    let mgr = IosSimulatorManager::new_real(
        home_lody,
        "https://api.lody.ai".to_string(),
        Arc::new(crate::SystemClock::new()),
        opener,
    );

    let start = mgr
        .control(
            "ws-live-rem",
            "sess-live-rem",
            &json!({ "action": "start", "udid": temp_udid }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(start["success"], true);
    let op_id = start["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut viewer_url = None;
    for _ in 0..360 {
        let st = mgr
            .control(
                "ws-live-rem",
                "sess-live-rem",
                &json!({ "action": "status", "operationId": op_id }),
                true,
                false,
            )
            .await
            .unwrap();
        let phase = st["preview"]["phase"].as_str().unwrap_or("");
        if phase == "ready" {
            viewer_url = st["preview"]["viewerUrl"].as_str().map(ToOwned::to_owned);
            break;
        }
        assert_ne!(phase, "failed", "remote preview failed: {st}");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let viewer_url = viewer_url.expect("remote Quick Tunnel viewerUrl became ready");
    assert!(
        viewer_url.starts_with("https://") && viewer_url.contains(".trycloudflare.com/"),
        "expected real trycloudflare.com URL, got {viewer_url}"
    );

    // Fetch viewer HTML over the real public Quick Tunnel!
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap();
    let html_res = client.get(&viewer_url).send().await.unwrap();
    assert_eq!(html_res.status(), 200);
    let html = html_res.text().await.unwrap();
    assert!(html.contains(&op_id));

    // Stream a real live H.264 keyframe over wss:// through the real Quick Tunnel!
    let mut parsed = url::Url::parse(&viewer_url).unwrap();
    let origin = parsed.origin().ascii_serialization();
    let tok = parsed
        .query_pairs()
        .find(|(k, _)| k == "__lody_preview_token")
        .map(|(_, v)| v.into_owned());
    parsed.set_scheme("wss").unwrap();
    parsed.set_path(&format!("{}stream", parsed.path()));
    {
        let mut q = parsed.query_pairs_mut();
        q.clear();
        q.append_pair("codec", "h264");
        q.append_pair("w", "390");
        q.append_pair("h", "844");
        q.append_pair("dpr", "2");
        if let Some(t) = tok {
            q.append_pair("__lody_preview_token", &t);
        }
    }
    let mut ws_req =
        tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
            parsed.as_str(),
        )
        .unwrap();
    ws_req
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("connect wss over Quick Tunnel");
    let msg = tokio::time::timeout(Duration::from_secs(20), ws.next())
        .await
        .expect("live remote H.264 frame timeout")
        .unwrap()
        .unwrap();
    let WsMessage::Binary(bin) = msg else {
        panic!("expected binary H.264 frame over Quick Tunnel");
    };
    assert_eq!(
        u32::from_be_bytes([bin[0], bin[1], bin[2], bin[3]]),
        SIMULATOR_AVC_MAGIC
    );
    drop(ws.close(None).await);

    let stop = mgr
        .control(
            "ws-live-rem",
            "sess-live-rem",
            &json!({ "action": "stop", "operationId": op_id, "shutdownDevice": true }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stop["success"], true);
    assert_eq!(stop["preview"]["phase"], "closed");

    runtime.shutdown().await;
}

#[test]
fn ios_simulator_plaintext_remote_requires_proof_and_encrypted_remote_works_without_proof() {
    use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::{
        DeviceTunnelHandle, DeviceTunnelOpener,
    };
    use crate::app_service::mcp_simulator_runtime::ios_simulator::baguette::{
        BaguetteProcess, IdleExteriorAsset,
    };
    use crate::app_service::mcp_simulator_runtime::ios_simulator::{
        IosDeviceInfo, IosSimulatorHostOps, IosSimulatorManager,
    };
    use crate::app_service::mcp_simulator_runtime::set_ios_manager_for_test;
    use lody_app::{ApplicationService as _, DevicePreviewCallerPath};
    use std::sync::atomic::AtomicUsize;

    struct CountingHostOps {
        list_calls: AtomicUsize,
        boot_calls: AtomicUsize,
        start_calls: AtomicUsize,
    }
    #[async_trait::async_trait]
    impl IosSimulatorHostOps for CountingHostOps {
        fn is_supported_host(&self) -> bool {
            true
        }
        async fn list_devices(&self) -> PortResult<Vec<IosDeviceInfo>> {
            self.list_calls.fetch_add(1, AtomicOrdering::SeqCst);
            Ok(vec![IosDeviceInfo {
                udid: "11111111-2222-3333-4444-555555555555".to_string(),
                name: "iPhone 17".to_string(),
                runtime: "iOS 27.0".to_string(),
                device_type: "iPhone 17".to_string(),
                state: "Booted".to_string(),
                available: true,
                unavailable_reason: None,
            }])
        }
        async fn boot_device(&self, _udid: &str) -> PortResult<()> {
            self.boot_calls.fetch_add(1, AtomicOrdering::SeqCst);
            Ok(())
        }
        async fn shutdown_device(&self, _udid: &str) -> PortResult<()> {
            Ok(())
        }
        async fn ensure_binary(
            &self,
            _data_dir: &Path,
            _runtime_base_url: &str,
        ) -> PortResult<PathBuf> {
            Ok(PathBuf::from("/fake/Baguette"))
        }
        async fn read_idle_exterior(
            &self,
            _binary: &Path,
            _udid: &str,
        ) -> PortResult<IdleExteriorAsset> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        async fn start_baguette(&self, _binary: &Path) -> PortResult<BaguetteProcess> {
            self.start_calls.fetch_add(1, AtomicOrdering::SeqCst);
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }
    struct NoopTunnelOpener;
    #[async_trait::async_trait]
    impl DeviceTunnelOpener for NoopTunnelOpener {
        async fn open_tunnel(
            &self,
            _session_id: &str,
            _port: u16,
            _path: &str,
            _runtime_base_url: &str,
            _on_closed: Box<dyn FnOnce() + Send>,
        ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let runtime = build_device_preview_runtime(
        dir.path(),
        &data_dir,
        "http://127.0.0.1:0".to_string(),
        PathBuf::from("node"),
        PathBuf::from("unused.mjs"),
        BTreeMap::new(),
    );
    let host_ops = Arc::new(CountingHostOps {
        list_calls: AtomicUsize::new(0),
        boot_calls: AtomicUsize::new(0),
        start_calls: AtomicUsize::new(0),
    });
    let mgr = Arc::new(IosSimulatorManager::new(
        data_dir,
        "http://127.0.0.1:0".to_string(),
        Arc::clone(&host_ops) as Arc<dyn IosSimulatorHostOps>,
        Arc::new(crate::SystemClock::new()),
        Arc::new(NoopTunnelOpener),
    ));
    set_ios_manager_for_test(&runtime, mgr);

    let ws = WorkspaceId("ws-auth".to_string());
    let caller = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("cloud".to_string()),
        user_id: UserId("user-1".to_string()),
    };

    // 1. Plaintext remote without proof MUST be denied and MUST NEVER touch the backend.
    let no_proof = runtime
        .ios_simulator_control(
            &caller,
            &ws,
            json!({
                "sessionId": "sess-1",
                "requestedByUserId": "user-1",
                "command": { "action": "start", "udid": "11111111-2222-3333-4444-555555555555" },
            }),
            DevicePreviewCallerPath::PlaintextRemote,
        )
        .expect("plaintext remote denied response");
    assert_eq!(no_proof["success"], false);
    assert_eq!(no_proof["error"], "denied");
    assert_eq!(host_ops.list_calls.load(AtomicOrdering::SeqCst), 0);
    assert_eq!(host_ops.boot_calls.load(AtomicOrdering::SeqCst), 0);
    assert_eq!(host_ops.start_calls.load(AtomicOrdering::SeqCst), 0);

    // 2. Plaintext remote with explicit null proof MUST also be denied.
    let null_proof = runtime
        .ios_simulator_control(
            &caller,
            &ws,
            json!({
                "sessionId": "sess-1",
                "requestedByUserId": "user-1",
                "proof": null,
                "command": { "action": "list" },
            }),
            DevicePreviewCallerPath::PlaintextRemote,
        )
        .expect("plaintext remote null proof denied response");
    assert_eq!(null_proof["success"], false);
    assert_eq!(null_proof["error"], "denied");
    assert_eq!(host_ops.list_calls.load(AtomicOrdering::SeqCst), 0);

    // 3. Encrypted remote without proof (already authorized by E2EE gateway) succeeds.
    let encrypted_ok = runtime
        .ios_simulator_control(
            &caller,
            &ws,
            json!({
                "sessionId": "sess-1",
                "command": { "action": "list" },
            }),
            DevicePreviewCallerPath::EncryptedRemote,
        )
        .expect("encrypted remote list");
    assert_eq!(encrypted_ok["success"], true);
    assert_eq!(encrypted_ok["devices"].as_array().map(Vec::len), Some(1));
    assert_eq!(host_ops.list_calls.load(AtomicOrdering::SeqCst), 1);
}

#[test]
fn android_emulator_plaintext_remote_requires_proof_and_encrypted_remote_works_without_proof() {
    use crate::app_service::mcp_simulator_runtime::android_emulator::scrcpy::AndroidQuality;
    use crate::app_service::mcp_simulator_runtime::android_emulator::{
        AndroidDeviceInfo, AndroidEmulatorHostOps, AndroidEmulatorManager, AndroidOpenedCapture,
    };
    use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::{
        DeviceTunnelHandle, DeviceTunnelOpener,
    };
    use crate::app_service::mcp_simulator_runtime::set_android_manager_for_test;
    use lody_app::{ApplicationService as _, DevicePreviewCallerPath};
    use std::sync::atomic::AtomicUsize;

    struct CountingAndroidHostOps {
        list_calls: AtomicUsize,
        boot_calls: AtomicUsize,
    }
    #[async_trait::async_trait]
    impl AndroidEmulatorHostOps for CountingAndroidHostOps {
        async fn list_devices(&self) -> PortResult<Vec<AndroidDeviceInfo>> {
            self.list_calls.fetch_add(1, AtomicOrdering::SeqCst);
            Ok(vec![AndroidDeviceInfo {
                id: "Pixel_8_Test".to_string(),
                name: "Pixel_8_Test".to_string(),
                runtime: "Android".to_string(),
                device_type: "Android Emulator".to_string(),
                state: "Booted".to_string(),
                available: true,
                unavailable_reason: None,
            }])
        }
        async fn boot_device(&self, _avd_id: &str) -> PortResult<()> {
            self.boot_calls.fetch_add(1, AtomicOrdering::SeqCst);
            Ok(())
        }
        async fn shutdown_device(&self, _avd_id: &str) -> PortResult<()> {
            Ok(())
        }
        async fn ensure_scrcpy(
            &self,
            _data_dir: &Path,
            _runtime_base_url: &str,
        ) -> PortResult<PathBuf> {
            Ok(PathBuf::from("/fake/scrcpy-server"))
        }
        async fn open_capture(
            &self,
            _jar: &Path,
            _avd_id: &str,
            _quality: AndroidQuality,
        ) -> PortResult<AndroidOpenedCapture> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }
    struct NoopTunnelOpener;
    #[async_trait::async_trait]
    impl DeviceTunnelOpener for NoopTunnelOpener {
        async fn open_tunnel(
            &self,
            _session_id: &str,
            _port: u16,
            _path: &str,
            _runtime_base_url: &str,
            _on_closed: Box<dyn FnOnce() + Send>,
        ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("data dir");
    let runtime = build_device_preview_runtime(
        dir.path(),
        &data_dir,
        "http://127.0.0.1:0".to_string(),
        PathBuf::from("node"),
        PathBuf::from("unused.mjs"),
        BTreeMap::new(),
    );
    let host_ops = Arc::new(CountingAndroidHostOps {
        list_calls: AtomicUsize::new(0),
        boot_calls: AtomicUsize::new(0),
    });
    let mgr = Arc::new(AndroidEmulatorManager::new(
        data_dir,
        "http://127.0.0.1:0".to_string(),
        Arc::clone(&host_ops) as Arc<dyn AndroidEmulatorHostOps>,
        Arc::new(crate::SystemClock::new()),
        Arc::new(NoopTunnelOpener),
    ));
    set_android_manager_for_test(&runtime, mgr);

    let ws = WorkspaceId("ws-auth-and".to_string());
    let caller = VerifiedPrincipal::ConnectedMember {
        profile_id: ProfileId("cloud".to_string()),
        user_id: UserId("user-1".to_string()),
    };

    let no_proof = runtime
        .android_emulator_control(
            &caller,
            &ws,
            json!({
                "sessionId": "sess-1",
                "requestedByUserId": "user-1",
                "command": { "action": "start", "id": "Pixel_8_Test" },
            }),
            DevicePreviewCallerPath::PlaintextRemote,
        )
        .expect("plaintext remote denied response");
    assert_eq!(no_proof["success"], false);
    assert_eq!(no_proof["error"], "denied");
    assert_eq!(host_ops.list_calls.load(AtomicOrdering::SeqCst), 0);
    assert_eq!(host_ops.boot_calls.load(AtomicOrdering::SeqCst), 0);

    let encrypted_ok = runtime
        .android_emulator_control(
            &caller,
            &ws,
            json!({
                "sessionId": "sess-1",
                "command": { "action": "list" },
            }),
            DevicePreviewCallerPath::EncryptedRemote,
        )
        .expect("encrypted remote list");
    assert_eq!(encrypted_ok["success"], true);
    assert_eq!(encrypted_ok["devices"].as_array().map(Vec::len), Some(1));
    assert_eq!(host_ops.list_calls.load(AtomicOrdering::SeqCst), 1);
}
