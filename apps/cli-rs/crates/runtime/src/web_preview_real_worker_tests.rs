use super::*;
use crate::DaemonDependencies;
use crate::tonbo_hold::test_support::{FakeClockAndTimers, FakeUnixHoldServer};
use crate::tonbo_hold::{TonboHoldManager, TonboHoldOptions, TonboHoldSleep};
use lody_app::AppCommand;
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
