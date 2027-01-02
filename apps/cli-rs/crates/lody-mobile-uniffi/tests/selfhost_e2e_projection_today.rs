//! Selfhost E2E Red -> Green test suite for Task G1-C:
//! - Bug 1: Home `Catalog.statusView` + `statusViewCommand` Flock schema / orderKey / sections / flush
//! - Bug 2: Session `liveStatus` Object vs String + `requestPermission` + durable `doc.session.status`
//! - Bug 3: `restoreSessions` preserves `isArchived` & permits read-only users
//! - Bug 4: Machine presence TTL expiry & disconnect reset + Roost gap >40 turns + contextWindow + proposal + queuedMessages runConfig/steering
//! - Bug 5: `localProjects` `directoryCreated` + `projectSettings` `getDefaultMcp`/`setDefaultMcp`/`syncHistory`/`importHistory`/`resolveHistoryConflict` + `schedules` `ownerUserId`/`PullOnce`
//! - Bug 6: Today offline `syncState`, remote `:meta` observer & 3-key schema, `MoveAcross` target flush, rapid-keystroke correctness, `appendSession` race
#![allow(clippy::disallowed_methods)]

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEvent, MobileClientEventKind,
    MobileEventListener, MobileLodyClient, MobileProductionConfig, MobileTodayCommand,
    MobileTodayEvent, MobileTodayEventListener, MobileTodaySyncState,
    open_mobile_lody_client_with_ca,
};
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockKey, FlockOp, FlockScanQuery, RemoteConfig,
    RoomKey, RoomKind, RoostBatchWrite, RouteTail, StreamRouteRule, WirePatch, WireValue,
};
use loro_repo_client::{
    ClientOptions, EphemeralSetOpts, Namespace, NamespaceConfig, ReadMode, RepoClient,
    RoostWriteBatchOpts,
};
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tempfile::TempDir;
use tokio::io::copy_bidirectional;
use tokio::net::TcpListener;
use tokio::runtime::Runtime;
use tokio::task::JoinHandle;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestAccount {
    email: String,
    password: String,
    user_id: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerReady {
    convex_url: String,
    site_url: String,
    worker_url: String,
    ca_cert_path: Option<String>,
    test_account: TestAccount,
    workspace_id: String,
    machine_id: String,
    local_project_id: String,
    agent_config_id: String,
}

struct SelfhostServer {
    child: Option<Child>,
    ready: ServerReady,
    ready_file: PathBuf,
}

impl SelfhostServer {
    fn start(temp_root: &Path) -> Self {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .and_then(Path::parent)
            .expect("crates/lody-mobile-uniffi -> repo root");
        let server_script = repo_root.join("apps/cli-rs/parity-e2e/mobile-selfhost-server.mts");
        let resolver = repo_root.join("apps/electron/scripts/node-test-ts-resolve.mjs");
        let ready_file = temp_root.join("selfhost-ready.json");
        let mut cmd = Command::new("node");
        cmd.arg("--no-use-env-proxy")
            .arg("--import")
            .arg(&resolver)
            .arg(&server_script)
            .arg("--split-origins")
            .arg("--port")
            .arg("0")
            .arg("--ready-file")
            .arg(&ready_file)
            .current_dir(repo_root)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn mobile-selfhost-server.mts");

        let deadline = Instant::now() + Duration::from_secs(60);
        let ready: ServerReady = loop {
            if ready_file.exists()
                && let Ok(raw) = std::fs::read_to_string(&ready_file)
                && let Ok(parsed) = serde_json::from_str(&raw)
            {
                break parsed;
            }
            if let Ok(Some(status)) = child.try_wait() {
                let mut err_buf = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    let mut reader = BufReader::new(&mut stderr);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 {
                        err_buf.push_str(&line);
                        line.clear();
                    }
                }
                panic!("mobile-selfhost-server exited early ({status}): {err_buf}");
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for mobile-selfhost-server ready file"
            );
            std::thread::sleep(Duration::from_millis(100));
        };

        Self {
            child: Some(child),
            ready,
            ready_file,
        }
    }

    fn ca_path(&self) -> PathBuf {
        PathBuf::from(
            self.ready
                .ca_cert_path
                .as_deref()
                .expect("mobile-selfhost-server must emit caCertPath"),
        )
    }
}

impl Drop for SelfhostServer {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let pid = child.id().to_string();
            drop(Command::new("kill").args(["-TERM", &pid]).status());
            let wait_deadline = Instant::now() + Duration::from_secs(4);
            while Instant::now() < wait_deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            drop(child.kill());
            drop(child.wait());
        }
    }
}

struct EventCollector {
    changed: std::sync::Condvar,
    events: Mutex<Vec<MobileClientEvent>>,
}

impl EventCollector {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            changed: std::sync::Condvar::new(),
            events: Mutex::new(Vec::new()),
        })
    }

    fn runtime_events(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|ev| match &ev.kind {
                MobileClientEventKind::Runtime { event_json } => {
                    serde_json::from_str::<Value>(event_json).ok()
                }
                _ => None,
            })
            .collect()
    }
}

impl MobileEventListener for EventCollector {
    fn on_client_event(&self, event: MobileClientEvent) {
        self.events.lock().unwrap().push(event);
        self.changed.notify_all();
    }
}

struct TodayCollector {
    events: Mutex<Vec<MobileTodayEvent>>,
}

impl TodayCollector {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn snapshot(&self) -> Vec<MobileTodayEvent> {
        self.events.lock().unwrap().clone()
    }
}

impl MobileTodayEventListener for TodayCollector {
    fn on_today_event(&self, event: MobileTodayEvent) {
        self.events.lock().unwrap().push(event);
    }
}

struct AuthBridge {
    token: Mutex<Option<String>>,
}

impl AuthBridge {
    fn new(token: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            token: Mutex::new(token),
        })
    }
}

impl MobileAuthBridge for AuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(self.token.lock().unwrap().clone())
    }
}

struct ListenerWrap(Arc<EventCollector>);
impl MobileEventListener for ListenerWrap {
    fn on_client_event(&self, event: MobileClientEvent) {
        self.0.on_client_event(event);
    }
}

struct TodayListenerWrap(Arc<TodayCollector>);
impl MobileTodayEventListener for TodayListenerWrap {
    fn on_today_event(&self, event: MobileTodayEvent) {
        self.0.on_today_event(event);
    }
}

struct AuthWrap(Arc<AuthBridge>);
impl MobileAuthBridge for AuthWrap {
    fn current_auth_token(&self, server_id: String) -> Result<Option<String>, MobileClientError> {
        self.0.current_auth_token(server_id)
    }
}

struct TcpRelay {
    local_addr: SocketAddr,
    online: Arc<AtomicBool>,
    connections: Arc<Mutex<Vec<JoinHandle<()>>>>,
    accept_task: JoinHandle<()>,
}

impl TcpRelay {
    async fn start(upstream_https_url: &str) -> Self {
        let parsed = reqwest::Url::parse(upstream_https_url).expect("parse upstream url");
        let host = parsed.host_str().expect("upstream host");
        let port = parsed.port_or_known_default().expect("upstream port");
        let upstream_addr: SocketAddr = format!("{host}:{port}").parse().expect("socket addr");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind tcp relay");
        let local_addr = listener.local_addr().expect("relay local_addr");
        let online = Arc::new(AtomicBool::new(true));
        let connections = Arc::new(Mutex::new(Vec::<JoinHandle<()>>::new()));
        let online_c = Arc::clone(&online);
        let conns_c = Arc::clone(&connections);
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((mut inbound, _)) = listener.accept().await else {
                    break;
                };
                if !online_c.load(Ordering::Acquire) {
                    drop(inbound);
                    continue;
                }
                let handle = tokio::spawn(async move {
                    if let Ok(mut outbound) = tokio::net::TcpStream::connect(upstream_addr).await {
                        drop(copy_bidirectional(&mut inbound, &mut outbound).await);
                    }
                });
                let mut guard = conns_c.lock().unwrap();
                guard.retain(|h| !h.is_finished());
                guard.push(handle);
            }
        });
        Self {
            local_addr,
            online,
            connections,
            accept_task,
        }
    }

    fn https_url(&self) -> String {
        format!("https://127.0.0.1:{}", self.local_addr.port())
    }

    fn set_offline(&self) {
        self.online.store(false, Ordering::Release);
        let mut guard = self.connections.lock().unwrap();
        for handle in guard.drain(..) {
            handle.abort();
        }
    }

    fn set_online(&self) {
        self.online.store(true, Ordering::Release);
    }
}

impl Drop for TcpRelay {
    fn drop(&mut self) {
        self.accept_task.abort();
        let mut guard = self.connections.lock().unwrap();
        for h in guard.drain(..) {
            h.abort();
        }
    }
}

fn lody_routes(ws_id: &str) -> Vec<StreamRouteRule> {
    let prefix = |kind: RoomKind, pfx: &str, stream_id: String| StreamRouteRule {
        kind,
        match_exact: None,
        strip_prefix: Some(pfx.to_string()),
        stream_id,
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    };
    let exact = |kind: RoomKind, name: &str, stream_id: String| StreamRouteRule {
        kind,
        match_exact: Some(name.to_string()),
        strip_prefix: None,
        stream_id,
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    };
    vec![
        StreamRouteRule {
            kind: RoomKind::Meta,
            match_exact: None,
            strip_prefix: None,
            stream_id: format!("{ws_id}:meta"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        prefix(RoomKind::LoroDoc, "session-", format!("{ws_id}:s:{{rest}}")),
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: Some("today-".to_string()),
            stream_id: format!("{ws_id}:td:{{head}}:{{tail}}"),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: Some(RouteTail {
                len: 10,
                sep: "-".to_string(),
            }),
            reject_rest_contains: None,
        },
        exact(RoomKind::Flock, "scheduleRegistry", format!("{ws_id}:sr")),
        exact(
            RoomKind::Flock,
            "workspace",
            format!("{ws_id}:wf:workspace"),
        ),
        prefix(
            RoomKind::Flock,
            &format!("{ws_id}:sr"),
            format!("{ws_id}:sr"),
        ),
        prefix(
            RoomKind::Flock,
            &format!("{ws_id}:wf:workspace"),
            format!("{ws_id}:wf:workspace"),
        ),
        prefix(
            RoomKind::RoostStream,
            &format!("{ws_id}:sh:"),
            format!("{ws_id}:sh:{{rest}}"),
        ),
        StreamRouteRule {
            kind: RoomKind::Flock,
            match_exact: None,
            strip_prefix: None,
            stream_id: "{id}".to_string(),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
        StreamRouteRule {
            kind: RoomKind::LoroDoc,
            match_exact: None,
            strip_prefix: None,
            stream_id: "{id}".to_string(),
            ttl_seconds: None,
            bucket: None,
            skip: false,
            tail: None,
            reject_rest_contains: None,
        },
    ]
}

fn json_val(val: &Value) -> WireValue {
    serde_json::from_value(val.clone()).expect("wire value from json")
}

fn wire_to_json(val: &WireValue) -> Option<Value> {
    serde_json::to_value(val).ok()
}

fn flock_key_strs(parts: &[&str]) -> FlockKey {
    parts
        .iter()
        .map(|s| json_val(&Value::String((*s).to_string())))
        .collect()
}

fn flock_put(parts: &[&str], val: Value) -> FlockOp {
    FlockOp::Put {
        key: flock_key_strs(parts),
        value: json_val(&val),
    }
}

macro_rules! apply_doc_json {
    ($doc:expr, $ops:expr) => {{
        let patch: WirePatch = serde_json::from_value($ops).expect("wire patch");
        $doc.apply_patch(patch.0, None).await
    }};
}

fn session_schema() -> DocSchema {
    DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: Vec::new(),
    }
}

fn build_ca_http(ca_path: &Path) -> reqwest::Client {
    let pem = std::fs::read(ca_path).expect("read ca pem");
    let cert = reqwest::Certificate::from_pem(&pem).expect("parse ca pem");
    reqwest::Client::builder()
        .add_root_certificate(cert)
        .build()
        .expect("build http client")
}

fn start_prod_client(
    data_dir: &Path,
    ready: &ServerReady,
    ca_path: &Path,
    token: &str,
    streams_override: Option<&str>,
    workspace_id: &str,
    events: &Arc<EventCollector>,
) -> Arc<MobileLodyClient> {
    let cfg = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: data_dir.to_string_lossy().to_string(),
        initial_workspace_id: Some(workspace_id.to_string()),
        read_only_offline: false,
        instance_id: format!("e2e-{}", data_dir.file_name().unwrap().to_string_lossy()),
        control_api_url: ready.convex_url.clone(),
        auth_issuer_url: ready.site_url.clone(),
        streams_sync_url: Some(streams_override.unwrap_or(&ready.worker_url).to_string()),
        user_id: Some(ready.test_account.user_id.clone()),
    };
    let client = open_mobile_lody_client_with_ca(cfg, Some(ca_path.to_path_buf()))
        .expect("open prod client");
    let auth = AuthBridge::new(Some(token.to_string()));
    client
        .start(
            Box::new(AuthWrap(auth)),
            None,
            None,
            Box::new(ListenerWrap(Arc::clone(events))),
        )
        .expect("start client");
    client
        .verify_plaintext_workspace(workspace_id.to_string())
        .expect("verify plaintext workspace");
    client.set_active(true).expect("set active");
    client
}

fn rpc(client: &MobileLodyClient, method: &str, params: Value) -> Result<Value, MobileClientError> {
    let raw = client.runtime_call(method.to_string(), params.to_string())?;
    Ok(serde_json::from_str(&raw).expect("valid rpc json"))
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn read_session_envelopes(events: &EventCollector, sid: &str) -> Vec<Value> {
    events
        .runtime_events()
        .into_iter()
        .filter(|ev| ev["method"] == "session" && ev["payload"]["sessionId"] == sid)
        .filter_map(|ev| {
            ev["payload"]["session"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
        })
        .collect()
}

fn read_catalog(events: &EventCollector) -> Value {
    let mut projects_rows: Vec<String> = Vec::new();
    let mut sessions_rows: Vec<String> = Vec::new();
    let mut metadata_rows: Vec<String> = Vec::new();
    let mut last_now_ms: Option<Value> = None;
    let mut online_machine_ids: Vec<String> = Vec::new();
    let mut presence_state: Option<String> = None;

    for ev in events.runtime_events() {
        let method = ev["method"].as_str().unwrap_or("");
        let payload = &ev["payload"];
        if method == "machinePresence" {
            if let Some(arr) = payload["onlineMachineIds"].as_array() {
                online_machine_ids = arr
                    .iter()
                    .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                    .collect();
            }
            if let Some(st) = payload["state"].as_str() {
                presence_state = Some(st.to_string());
            }
        } else if method == "catalogDelta" {
            let table = payload["table"].as_str().unwrap_or("");
            if let Some(n) = payload.get("nowMs")
                && n.is_number()
            {
                last_now_ms = Some(n.clone());
            }
            let target = match table {
                "projects" => &mut projects_rows,
                "sessions" => &mut sessions_rows,
                "metadata" => &mut metadata_rows,
                _ => continue,
            };
            let prev = if payload["baseRevision"].as_u64() == Some(0) {
                Vec::new()
            } else {
                target.clone()
            };
            let mut next = Vec::new();
            if let Some(runs) = payload["runs"].as_array() {
                for run in runs {
                    match run["type"].as_str().unwrap_or("") {
                        "copy" => {
                            let start = run["source"]
                                .as_u64()
                                .or_else(|| run["start"].as_u64())
                                .unwrap_or(0) as usize;
                            let count = run["count"].as_u64().unwrap_or(0) as usize;
                            if start + count <= prev.len() {
                                next.extend_from_slice(&prev[start..start + count]);
                            }
                        }
                        "insert" => {
                            if let Some(rows) = run["rows"].as_array() {
                                for r in rows {
                                    if let Some(s) = r.as_str() {
                                        next.push(s.to_string());
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            *target = next;
        }
    }

    let sessions: Vec<Value> = sessions_rows
        .iter()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .collect();
    let projects: Vec<Value> = projects_rows
        .iter()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .collect();
    let mut metadata =
        serde_json::from_str::<Value>(&metadata_rows.concat()).unwrap_or_else(|_| json!({}));
    if let Some(now_ms) = last_now_ms
        && let Some(sv) = metadata
            .get_mut("statusView")
            .and_then(Value::as_object_mut)
    {
        sv.insert("nowMs".to_string(), now_ms);
    }
    let machine_ids: Vec<String> = metadata["machineIds"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let machines: Vec<Value> = machine_ids
        .iter()
        .map(|mid| {
            let online = online_machine_ids.iter().any(|x| x == mid);
            let pres = presence_state
                .as_deref()
                .unwrap_or(if online { "live" } else { "unknown" });
            json!({
                "id": mid,
                "online": online,
                "presence": pres,
            })
        })
        .collect();

    json!({
        "projects": projects,
        "sessions": sessions,
        "machines": machines,
        "machineIds": machine_ids,
        "onlineMachineIds": online_machine_ids,
        "presenceState": presence_state,
        "pinSections": metadata.get("pinSections").cloned().unwrap_or_else(|| json!([])),
        "statusView": metadata.get("statusView").cloned().unwrap_or(Value::Null),
    })
}

async fn open_peer_namespace(
    repo_dir: &Path,
    worker_base_url: &str,
    ws_id: &str,
    auth_token: &str,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Namespace) {
    let engine = RepoEngine::open_dir(repo_dir).expect("open peer repo engine");
    let client = engine.connect_in_process(ClientOptions::default());
    let ns = client.namespace(
        ws_id,
        NamespaceConfig {
            remote_id: Some("default".to_string()),
            ..NamespaceConfig::default()
        },
    );
    ns.configure_remote(RemoteConfig {
        remote_id: "default".to_string(),
        base_url: worker_base_url.trim_end_matches('/').to_string(),
        encrypted: false,
        bucket: Some("lody".to_string()),
        space: None,
        snapshot_zstd: true,
        paused: false,
        auth_token: Some(auth_token.to_string()),
        routes: lody_routes(ws_id),
        shard_urls: None,
        aad_domain: None,
    })
    .await
    .expect("configure peer remote");
    (engine, client, ns)
}

#[test]
fn selfhost_e2e_projection_today_red_to_green() {
    let temp = TempDir::new().expect("temp dir");
    let server = SelfhostServer::start(temp.path());
    let ca_path = server.ca_path();
    let exe = std::env::current_exe().expect("current test exe");
    let output = Command::new(exe)
        .args([
            "--exact",
            "selfhost_projection_today_journey",
            "--ignored",
            "--nocapture",
        ])
        .env("SSL_CERT_FILE", &ca_path)
        .env("LODY_E2E_READY_JSON", &server.ready_file)
        .output()
        .expect("run journey child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stdout.is_empty() {
        eprint!("{stdout}");
    }
    if !stderr.is_empty() {
        eprint!("{stderr}");
    }
    assert!(
        output.status.success(),
        "selfhost_projection_today_journey failed ({})",
        output.status
    );
}

#[test]
#[ignore = "driven by selfhost_e2e_projection_today_red_to_green with SSL_CERT_FILE set"]
fn selfhost_projection_today_journey() {
    let ready_path = PathBuf::from(
        std::env::var("LODY_E2E_READY_JSON").expect("LODY_E2E_READY_JSON must be set"),
    );
    let ready_raw = std::fs::read_to_string(&ready_path).expect("read ready json");
    let ready: ServerReady = serde_json::from_str(&ready_raw).expect("parse ready json");
    let ca_path = PathBuf::from(
        ready
            .ca_cert_path
            .as_deref()
            .expect("ready.caCertPath must be present"),
    );
    let temp = TempDir::new().expect("temp dir");

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio rt");

    let ca_http = build_ca_http(&ca_path);
    let auth_token = rt.block_on(async {
        let url = format!(
            "{}/api/auth/sign-in/email",
            ready.site_url.trim_end_matches('/')
        );
        let resp = ca_http
            .post(url)
            .json(&json!({
                "email": ready.test_account.email,
                "password": ready.test_account.password,
            }))
            .send()
            .await
            .expect("sign-in");
        let body: Value = resp.json().await.expect("sign-in body");
        body["token"].as_str().expect("token").to_string()
    });

    let client_relay = rt.block_on(TcpRelay::start(&ready.worker_url));
    let relay_url = client_relay.https_url();
    let set_gateway_override = |url: Option<&str>, once: bool| {
        rt.block_on(async {
            let endpoint = format!(
                "{}/__streams-gateway-override",
                ready.convex_url.trim_end_matches('/')
            );
            let resp = ca_http
                .post(endpoint)
                .json(&json!({ "url": url, "once": once }))
                .send()
                .await
                .expect("set streams gateway override");
            assert!(
                resp.status().is_success(),
                "streams gateway override failed: {}",
                resp.status()
            );
        });
    };
    let wait_gateway_override_consumed = || {
        let endpoint = format!(
            "{}/__streams-gateway-override",
            ready.convex_url.trim_end_matches('/')
        );
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            let body: Value = rt.block_on(async {
                ca_http
                    .get(&endpoint)
                    .send()
                    .await
                    .expect("get streams gateway override")
                    .json()
                    .await
                    .expect("parse streams gateway override")
            });
            if body["gatewayBaseUrl"].is_null() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("client_a did not consume one-shot streams gateway override");
    };

    // `runtime.rs` prefers token-minted `gatewayBaseUrl` over `streams_sync_url`,
    // so steer client_a's minted grant through client_relay with a one-shot
    // override and wait until client_a consumes it before starting client_b.
    set_gateway_override(Some(&relay_url), true);
    let client_a_events = EventCollector::new();
    let client_a_dir = temp.path().join("client-a");
    let client_a = start_prod_client(
        &client_a_dir,
        &ready,
        &ca_path,
        &auth_token,
        Some(&relay_url),
        &ready.workspace_id,
        &client_a_events,
    );
    drop(rpc(
        &client_a,
        "requestCatalog",
        json!({ "workspaceId": ready.workspace_id }),
    ));
    wait_gateway_override_consumed();
    set_gateway_override(None, false);

    let client_b_events = EventCollector::new();
    let client_b_dir = temp.path().join("client-b");
    let client_b = start_prod_client(
        &client_b_dir,
        &ready,
        &ca_path,
        &auth_token,
        None,
        &ready.workspace_id,
        &client_b_events,
    );

    let streams_token = rt.block_on(async {
        let tok_url = format!(
            "{}/api/loro-streams/token",
            ready.convex_url.trim_end_matches('/')
        );
        let resp = ca_http
            .post(tok_url)
            .header("authorization", format!("Bearer {auth_token}"))
            .json(&json!({}))
            .send()
            .await
            .expect("mint peer streams token");
        let body: Value = resp.json().await.expect("streams token json");
        body["token"]
            .as_str()
            .expect("streams token field")
            .to_string()
    });

    let (_peer_engine, peer_repo, peer_ns) = rt.block_on(open_peer_namespace(
        &temp.path().join("peer-repo"),
        &ready.worker_url,
        &ready.workspace_id,
        &streams_token,
    ));

    drop(rpc(
        &client_a,
        "requestCatalog",
        json!({ "workspaceId": ready.workspace_id }),
    ));
    let mut last_diag = String::new();
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        let cat = read_catalog(&client_a_events);
        if cat["machines"].as_array().is_some_and(|m| !m.is_empty())
            && cat["onlineMachineIds"]
                .as_array()
                .is_some_and(|m| !m.is_empty())
        {
            last_diag.clear();
            break;
        }
        last_diag = format!("status={:?} cat={cat}", client_a.status());
        std::thread::sleep(Duration::from_millis(100));
    }
    if !last_diag.is_empty() {
        panic!("timed out waiting for client_a catalog ready: {last_diag}");
    }

    let mut failures: Vec<String> = Vec::new();
    let ws = ready.workspace_id.clone();
    let machine_id = ready.machine_id.clone();
    let user_id = ready.test_account.user_id.clone();

    if let Err(err) = check_bug1_status_view(
        &rt,
        &client_a,
        &client_a_events,
        &peer_ns,
        &ws,
        &machine_id,
        &ready.local_project_id,
        &ready.agent_config_id,
    ) {
        failures.push(format!("BUG 1 (statusView / statusViewCommand): {err}"));
    }

    if let Err(err) = check_bug2_live_status(
        &rt,
        &client_a,
        &peer_ns,
        &client_a_events,
        &ws,
        &machine_id,
        &user_id,
    ) {
        failures.push(format!("BUG 2 (liveStatus & requestPermission): {err}"));
    }

    if let Err(err) = check_bug3_restore_sessions(&rt, &client_a, &client_a_events, &peer_ns, &ws) {
        failures.push(format!("BUG 3 (restoreSessions): {err}"));
    }

    if let Err(err) = check_bug5_projects_settings_schedules(
        &rt,
        &client_a,
        &peer_ns,
        &ca_http,
        &ready.worker_url,
        &streams_token,
        &ws,
        &machine_id,
        &ready.local_project_id,
        &user_id,
    ) {
        failures.push(format!(
            "BUG 5 (localProjects / projectSettings / schedules): {err}"
        ));
    }

    if let Err(err) =
        long_history::check_long_history(&rt, &client_a, &peer_ns, &client_a_events, &ws, &user_id)
    {
        failures.push(format!("Long Loro history: {err}"));
    }

    if let Err(err) = check_bug4_presence_roost_and_items(
        &rt,
        &client_a,
        &peer_ns,
        &client_a_events,
        &client_relay,
        &ws,
        &user_id,
    ) {
        failures.push(format!(
            "BUG 4 (presence TTL/disconnect, roost gap, items): {err}"
        ));
    }

    if let Err(err) = check_bug6_today(
        &rt,
        &temp.path().join("client-offline"),
        &ca_path,
        &auth_token,
        &client_a,
        &client_b,
        &peer_ns,
        &ws,
        &user_id,
    ) {
        failures.push(format!(
            "BUG 6 (Today offline / meta / MoveAcross / race): {err}"
        ));
    }

    let _ = peer_repo;
    drop(client_a.stop());
    drop(client_b.stop());

    if !failures.is_empty() {
        panic!(
            "\n=== {} SELFHOST E2E CHECK(S) FAILED ===\n{}\n",
            failures.len(),
            failures.join("\n---\n")
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn check_bug1_status_view(
    rt: &Runtime,
    client_a: &Arc<MobileLodyClient>,
    events: &EventCollector,
    peer_ns: &Namespace,
    ws: &str,
    machine_id: &str,
    local_project_id: &str,
    agent_config_id: &str,
) -> Result<(), String> {
    let s1_res = rpc(
        client_a,
        "createSession",
        json!({
            "workspaceId": ws,
            "machineId": machine_id,
            "agentConfigId": agent_config_id,
            "localProjectId": local_project_id,
            "prompt": "StatusView test session 1",
        }),
    )
    .map_err(|e| format!("createSession s1 failed: {e}"))?;
    let s1 = s1_res["session"]["id"]
        .as_str()
        .ok_or_else(|| format!("missing session.id in {s1_res}"))?
        .to_string();

    let s2_res = rpc(
        client_a,
        "createSession",
        json!({
            "workspaceId": ws,
            "machineId": machine_id,
            "agentConfigId": agent_config_id,
            "localProjectId": local_project_id,
            "prompt": "StatusView test session 2",
        }),
    )
    .map_err(|e| format!("createSession s2 failed: {e}"))?;
    let s2 = s2_res["session"]["id"]
        .as_str()
        .ok_or_else(|| format!("missing session.id in {s2_res}"))?
        .to_string();

    let mut initial_cat = Value::Null;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        let cat = read_catalog(events);
        let has_both = cat["sessions"].as_array().is_some_and(|arr| {
            let ids: Vec<_> = arr.iter().filter_map(|x| x["id"].as_str()).collect();
            ids.contains(&s1.as_str()) && ids.contains(&s2.as_str())
        });
        if has_both {
            initial_cat = cat;
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    let mut sub_errors = Vec::new();
    let sv = initial_cat.get("statusView").filter(|v| v.is_object());
    if sv.is_none() {
        sub_errors.push(format!(
            "catalog.statusView is missing/null (got {:?})",
            initial_cat["statusView"]
        ));
    } else if let Some(sv) = sv
        && (!sv["mine"].is_object() || !sv["team"].is_object() || !sv["nowMs"].is_number())
    {
        sub_errors.push(format!("catalog.statusView missing mine/team/nowMs: {sv}"));
    }

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "createSection", "sectionId": "sec-a", "name": "Alpha" }
        }),
    )
    .map_err(|e| format!("createSection sec-a failed: {e}"))?;

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "createSection", "sectionId": "sec-b", "name": "Beta" }
        }),
    )
    .map_err(|e| format!("createSection sec-b failed: {e}"))?;

    let mut cat_after_sec = Value::Null;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let cat = read_catalog(events);
        let sec_ids: Vec<&str> = cat["pinSections"]
            .as_array()
            .map(|a| a.iter().filter_map(|x| x["id"].as_str()).collect())
            .unwrap_or_default();
        if sec_ids.contains(&"sec-a") && sec_ids.contains(&"sec-b") {
            cat_after_sec = cat;
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if cat_after_sec.is_null() {
        let latest = read_catalog(events);
        sub_errors.push(format!(
            "pinSections not updated immediately after createSection (missing workspace flock rescan): {:?}",
            latest["pinSections"]
        ));
    }

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "renameSection", "sectionId": "sec-a", "name": "AlphaRenamed" }
        }),
    )
    .map_err(|e| format!("renameSection failed: {e}"))?;

    let mut renamed_opt: Option<Value> = None;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let cat = read_catalog(events);
        if let Some(sec) = cat["pinSections"].as_array().and_then(|a| {
            a.iter()
                .find(|x| x["id"] == "sec-a" && x["name"] == "AlphaRenamed")
        }) {
            renamed_opt = Some(sec.clone());
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    match renamed_opt {
        None => sub_errors.push("missing sec-a after renameSection".to_string()),
        Some(renamed) if renamed["orderKey"].as_str().unwrap_or("").is_empty() => {
            sub_errors.push(format!("renameSection dropped orderKey: {renamed}"));
        }
        Some(_) => {}
    }

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "moveSection", "sectionId": "sec-b", "beforeId": "sec-a" }
        }),
    )
    .map_err(|e| format!("moveSection failed: {e}"))?;

    std::thread::sleep(Duration::from_millis(200));
    let cat_after_move = read_catalog(events);
    if let Some(moved_secs) = cat_after_move["pinSections"].as_array() {
        match moved_secs.iter().find(|x| x["id"] == "sec-b") {
            None => sub_errors.push("sec-b missing after moveSection".to_string()),
            Some(sec_b) => {
                if sec_b["name"].as_str() != Some("Beta") {
                    sub_errors.push(format!("moveSection dropped name on sec-b: {sec_b}"));
                }
                let pos_b = moved_secs.iter().position(|x| x["id"] == "sec-b");
                let pos_a = moved_secs.iter().position(|x| x["id"] == "sec-a");
                if pos_b >= pos_a {
                    sub_errors.push(format!(
                        "moveSection did not honor beforeId: {moved_secs:?}"
                    ));
                }
            }
        }
    }

    let s1_doc = format!("session-{s1}");
    rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["m", &s1_doc, "isPinned"], json!(true)),
                    flock_put(&["m", &s1_doc, "pinOrderKey"], json!("0000")),
                ],
                None,
            )
            .await
            .map_err(|e| format!("seed 0000 pinOrderKey: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .map_err(|e| format!("sync peer meta: {e}"))?;
        Ok::<(), String>(())
    })?;

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let cat = read_catalog(events);
        if cat["sessions"]
            .as_array()
            .and_then(|a| a.iter().find(|x| x["id"] == s1))
            .and_then(|x| x["pinned"].as_bool().or_else(|| x["isPinned"].as_bool()))
            == Some(true)
        {
            break;
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "timed out waiting for peer-seeded pinOrderKey=0000 (sessions={})",
                cat["sessions"]
            ));
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "setPinned", "sessionId": s2, "pinned": true }
        }),
    )
    .map_err(|e| format!("setPinned s2 failed: {e}"))?;

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": {
                "type": "move",
                "sessionId": s2,
                "to": { "area": "pinned", "sectionId": null },
                "beforeId": s1
            }
        }),
    )
    .map_err(|e| format!("move pinned s2 before s1 failed: {e}"))?;

    // `statusViewCommand` returns after the local commit and uploads in the background,
    // and the pin and its order key arrive in two commits (`setPinned`, then `move`):
    // poll the peer until both have arrived instead of reading after a single sync.
    let s2_doc = format!("session-{s2}");
    let s2_field = |fields: &std::collections::BTreeMap<String, _>, key: &str| {
        fields
            .get(key)
            .and_then(|v| wire_to_json(&WireValue(Clone::clone(v))))
    };
    let mut s2_fields = Default::default();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let meta_snap = rt.block_on(async {
            drop(
                peer_ns
                    .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                    .await,
            );
            peer_ns
                .meta()
                .read(ReadMode::LocalOnly)
                .await
                .map_err(|e| format!("read meta s2: {e}"))
        })?;
        s2_fields = meta_snap
            .docs
            .get(&s2_doc)
            .map(|d| d.meta.clone())
            .unwrap_or_default();
        if s2_field(&s2_fields, "isPinned") == Some(json!(true))
            && s2_field(&s2_fields, "pinOrderKey").is_some()
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if s2_fields
        .get("isPinned")
        .and_then(|v| wire_to_json(&WireValue(v.clone())))
        != Some(json!(true))
    {
        sub_errors.push(format!(
            "Meta Flock for {s2_doc} did not write 'isPinned: true'! Fields: {s2_fields:?}"
        ));
    }
    let s2_order = s2_fields
        .get("pinOrderKey")
        .and_then(|v| wire_to_json(&WireValue(v.clone())))
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    if s2_order.as_str() >= "0000" {
        sub_errors.push(format!(
            "order_key_between(None, Some(\"0000\")) produced '{s2_order}' which is NOT < \"0000\""
        ));
    }

    let future_ms = now_epoch_ms() + 600_000;
    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": {
                "type": "snooze",
                "sessionId": s1,
                "until": future_ms,
                "includeOpened": false
            }
        }),
    )
    .map_err(|e| format!("snooze s1 failed: {e}"))?;
    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "moveToFocus", "sessionId": s1, "includeOpened": false }
        }),
    )
    .map_err(|e| format!("moveToFocus s1 failed: {e}"))?;

    let mut meta_snap_s1 = None;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let snap = rt.block_on(async {
            drop(
                peer_ns
                    .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                    .await,
            );
            peer_ns
                .meta()
                .read(ReadMode::LocalOnly)
                .await
                .map_err(|e| format!("read meta s1: {e}"))
        })?;
        let snooze_val = snap
            .docs
            .get(&s1_doc)
            .and_then(|d| d.meta.get("snoozedUntil"))
            .and_then(|v| wire_to_json(&WireValue(v.clone())));
        let done = snooze_val.is_none() || snooze_val == Some(Value::Null);
        meta_snap_s1 = Some(snap);
        if done {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let meta_snap_s1 = meta_snap_s1.ok_or("missing meta_snap_s1")?;
    if meta_snap_s1
        .docs
        .get(&s1_doc)
        .is_some_and(|d| d.meta.contains_key("snoozedUntil"))
    {
        sub_errors.push(format!(
            "focusSession wrote Value::Null instead of deleting 'snoozedUntil' key in Meta Flock: {:?}",
            meta_snap_s1.docs.get(&s1_doc)
        ));
    }

    rpc(
        client_a,
        "statusViewCommand",
        json!({
            "workspaceId": ws,
            "command": { "type": "settle", "sessionId": s2, "includeOpened": false }
        }),
    )
    .map_err(|e| format!("settle s2 failed: {e}"))?;

    let mut cat_settled = Value::Null;
    let settle_started = Instant::now();
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let cat = read_catalog(events);
        if cat["sessions"]
            .as_array()
            .and_then(|a| a.iter().find(|x| x["id"] == s2))
            .is_some()
        {
            cat_settled = cat;
            // The session row and the status view arrive as separate events.
            if cat_settled["sessions"]
                .as_array()
                .and_then(|a| a.iter().find(|x| x["id"] == s2))
                .and_then(|x| x["settledAt"].as_f64())
                .is_some()
                && cat_settled["statusView"]["mine"]["settled"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|r| r["id"] == s2))
            {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if let Some(s2_row) = cat_settled["sessions"]
        .as_array()
        .and_then(|a| a.iter().find(|x| x["id"] == s2))
        && (s2_row["pinned"].as_bool() == Some(true) || s2_row["isPinned"].as_bool() == Some(true))
    {
        sub_errors.push(format!("settleSession left pinned=true on {s2_row}"));
    }
    let in_settled = cat_settled["statusView"]["mine"]["settled"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|r| r["id"] == s2));
    if !in_settled {
        sub_errors.push(format!(
            "settled session {s2} missing from statusView.mine.settled after {:?}; session row {}; statusView.mine {}",
            settle_started.elapsed(),
            cat_settled["sessions"]
                .as_array()
                .and_then(|a| a.iter().find(|x| x["id"] == s2))
                .unwrap_or(&Value::Null),
            cat_settled["statusView"]["mine"]
        ));
    }

    if !sub_errors.is_empty() {
        return Err(sub_errors.join("; "));
    }
    Ok(())
}

fn check_bug2_live_status(
    rt: &Runtime,
    client_a: &Arc<MobileLodyClient>,
    peer_ns: &Namespace,
    events: &Arc<EventCollector>,
    ws: &str,
    machine_id: &str,
    user_id: &str,
) -> Result<(), String> {
    let sid = "e2e-livestatus-sess";
    let doc_id = format!("session-{sid}");
    rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["e", &doc_id], json!(true)),
                    flock_put(&["m", &doc_id, "id"], json!(sid)),
                    flock_put(&["m", &doc_id, "title"], json!("LiveStatus Check")),
                    flock_put(&["m", &doc_id, "machineId"], json!(machine_id)),
                    flock_put(&["m", &doc_id, "userId"], json!(user_id)),
                    flock_put(&["m", &doc_id, "createdAt"], json!(now_epoch_ms())),
                ],
                None,
            )
            .await
            .map_err(|e| format!("write livestatus meta: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .map_err(|e| format!("sync b2 meta: {e}"))?;

        let doc = peer_ns.doc(doc_id.clone(), Some(session_schema()));
        apply_doc_json!(
            doc,
            json!([{
                "op": "set",
                "path": ["session", "status"],
                "value": {
                    "type": "initializing",
                    "stage": "boot",
                    "detail": "Starting ACP runtime",
                }
            }])
        )
        .map_err(|e| format!("write durable session.status: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::doc(&doc_id)], Some("default"), false)
            .await
            .map_err(|e| format!("sync b2 doc: {e}"))?;
        Ok::<(), String>(())
    })?;

    drop(
        rpc(
            client_a,
            "openSession",
            json!({ "workspaceId": ws, "sessionId": sid }),
        )
        .map_err(|e| format!("openSession failed: {e}"))?,
    );

    // The banner follows the daemon's presence. A durable status outlives the turn
    // and the machine, so on its own it lights nothing.
    let mut b2_errors = Vec::new();
    let mut opened = None;
    let deadline = Instant::now() + Duration::from_secs(6);
    while opened.is_none() && Instant::now() < deadline {
        opened = read_session_envelopes(events, sid)
            .into_iter()
            .rev()
            .find(|env| env["status"] == "live");
        std::thread::sleep(Duration::from_millis(80));
    }
    match opened {
        None => b2_errors.push("the session with a durable status never went live".to_string()),
        Some(env) if !env["liveStatus"].is_null() => b2_errors.push(format!(
            "durable doc.session.status lit the banner without presence: {}",
            env["liveStatus"]
        )),
        Some(_) => {}
    }

    let _doc_ephem_keep = rt.block_on(async {
        let doc = peer_ns.doc(doc_id.clone(), Some(session_schema()));
        let doc_obs = doc.observe_paths();
        let sess_ephem = peer_ns.ephemeral(RoomKey::doc(&doc_id), "presence");
        let ephem_obs = sess_ephem.observe();
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::doc(&doc_id)], Some("default"), false)
                .await,
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
        sess_ephem
            .set(
                &format!("sess:{sid}"),
                Some(
                    json_val(&json!({
                        "kind": "session",
                        "sessionId": sid,
                        "machineId": machine_id,
                        "instanceId": "inst-e2e-1",
                        "status": {
                            "type": "running",
                            "stage": "thinking",
                            "detail": "Analyzing diff",
                            "phase": "tools",
                            "activity": "grep",
                        },
                        "updatedAt": now_epoch_ms(),
                    }))
                    .0,
                ),
                EphemeralSetOpts::default(),
            )
            .await
            .map_err(|e| format!("apply running ephemeral: {e}"))?;
        Ok::<_, String>((doc, doc_obs, ephem_obs))
    })?;

    let mut got_running_obj = false;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if let Some(env) = read_session_envelopes(events, sid)
            .into_iter()
            .rev()
            .find(|env| env["liveStatus"]["type"] == "running")
        {
            let ls = &env["liveStatus"];
            if ls["stage"] == "thinking"
                && ls["detail"] == "Analyzing diff"
                && ls["phase"] == "tools"
                && ls["activity"] == "grep"
            {
                got_running_obj = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !got_running_obj {
        b2_errors.push(
            "ephemeral status Object { type: \"running\", stage/detail/phase/activity } was NOT parsed into liveStatus"
                .to_string(),
        );
    }

    rt.block_on(async {
        let sess_ephem = peer_ns.ephemeral(RoomKey::doc(&doc_id), "presence");
        sess_ephem
            .set(
                &format!("sess:{sid}"),
                Some(
                    json_val(&json!({
                        "kind": "session",
                        "sessionId": sid,
                        "machineId": machine_id,
                        "instanceId": "inst-e2e-1",
                        "status": {
                            "type": "requestPermission",
                            "detail": "Allow git push?",
                        },
                        "updatedAt": now_epoch_ms(),
                    }))
                    .0,
                ),
                EphemeralSetOpts::default(),
            )
            .await
            .map_err(|e| format!("apply requestPermission ephemeral: {e}"))
    })?;

    let mut got_perm = false;
    let mut saw_waiting = false;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        for env in read_session_envelopes(events, sid).into_iter().rev() {
            if env["liveStatus"]["type"] == "waiting" {
                saw_waiting = true;
            }
            if env["liveStatus"]["type"] == "requestPermission"
                && env["liveStatus"]["detail"] == "Allow git push?"
            {
                got_perm = true;
                break;
            }
        }
        if got_perm || saw_waiting {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if saw_waiting {
        b2_errors.push(
            "ephemeral requestPermission emitted invalid enum \"waiting\" instead of \"requestPermission\""
                .to_string(),
        );
    }
    if !got_perm {
        b2_errors.push("ephemeral requestPermission was not projected with detail".to_string());
    }

    drop(rpc(
        client_a,
        "closeSession",
        json!({ "workspaceId": ws, "sessionId": sid }),
    ));
    if !b2_errors.is_empty() {
        return Err(b2_errors.join("; "));
    }
    Ok(())
}

fn check_bug3_restore_sessions(
    rt: &Runtime,
    client_a: &Arc<MobileLodyClient>,
    events: &EventCollector,
    peer_ns: &Namespace,
    ws: &str,
) -> Result<(), String> {
    let cat = read_catalog(events);
    let sessions = cat["sessions"].as_array().ok_or("no sessions")?;
    if sessions.is_empty() {
        return Err("no sessions in catalog for restoreSessions check".to_string());
    }
    let s1 = sessions[0]["id"].as_str().ok_or("no s1")?.to_string();
    let s2 = sessions
        .get(1)
        .and_then(|v| v["id"].as_str())
        .unwrap_or(&s1)
        .to_string();

    rpc(
        client_a,
        "archiveSession",
        json!({ "workspaceId": ws, "sessionId": s2, "archived": true }),
    )
    .map_err(|e| format!("archiveSession: {e}"))?;

    let s2_doc = format!("session-{s2}");
    let archived_meta_ok = rt.block_on(async {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            drop(
                peer_ns
                    .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                    .await,
            );
            if let Ok(snap) = peer_ns.meta().read(ReadMode::LocalOnly).await
                && snap
                    .docs
                    .get(&s2_doc)
                    .and_then(|d| d.meta.get("isArchived"))
                    .and_then(|v| wire_to_json(&WireValue(v.clone())))
                    == Some(json!(true))
            {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        false
    });
    if !archived_meta_ok {
        return Err(format!(
            "archiveSession did not set isArchived=true on {s2_doc}"
        ));
    }

    let mut b3_errors = Vec::new();
    rpc(
        client_a,
        "restoreSessions",
        json!({ "workspaceId": ws, "sessionIds": [s2] }),
    )
    .map_err(|e| format!("restoreSessions failed online: {e}"))?;

    let is_archived_after = rt.block_on(async {
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                .await,
        );
        peer_ns
            .meta()
            .read(ReadMode::LocalOnly)
            .await
            .ok()
            .and_then(|snap| {
                snap.docs
                    .get(&s2_doc)
                    .and_then(|d| d.meta.get("isArchived"))
                    .and_then(|v| wire_to_json(&WireValue(v.clone())))
            })
    });
    if is_archived_after != Some(json!(true)) {
        b3_errors.push(format!(
            "restoreSessions unarchived session {s2}! meta isArchived={is_archived_after:?}"
        ));
    }

    client_a
        .set_workspace_read_only(true)
        .map_err(|e| format!("set_workspace_read_only(true): {e}"))?;
    let ro_res = rpc(
        client_a,
        "restoreSessions",
        json!({ "workspaceId": ws, "sessionIds": [s1] }),
    );
    drop(client_a.set_workspace_read_only(false));
    if let Err(e) = ro_res {
        b3_errors.push(format!(
            "restoreSessions blocked under workspace_read_only: {e}"
        ));
    }

    if !b3_errors.is_empty() {
        return Err(b3_errors.join("; "));
    }
    Ok(())
}

fn check_bug4_presence_roost_and_items(
    rt: &Runtime,
    client_a: &Arc<MobileLodyClient>,
    peer_ns: &Namespace,
    events: &Arc<EventCollector>,
    client_relay: &TcpRelay,
    ws: &str,
    user_id: &str,
) -> Result<(), String> {
    let sid = "e2e-roost-items-sess";
    let doc_id = format!("session-{sid}");
    let roost_id = format!("{ws}:sh:{sid}");
    let owner_b64 = STANDARD.encode([7u8; 32]);

    rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["e", &doc_id], json!(true)),
                    flock_put(&["m", &doc_id, "id"], json!(sid)),
                    flock_put(&["m", &doc_id, "title"], json!("Roost & Items")),
                    flock_put(&["m", &doc_id, "userId"], json!(user_id)),
                ],
                None,
            )
            .await
            .map_err(|e| format!("meta roost sess: {e}"))?;
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
                .await,
        );

        let roost = peer_ns.roost(roost_id.clone());
        for i in 1..=2 {
            let turn = json!({
                "id": format!("turn-{i:03}"),
                "userTurnId": format!("turn-{i:03}"),
                "role": "user",
                "timestamp": "2026-12-16T00:00:00Z",
                "items": [{ "itemId": format!("it-{i}"), "type": "text", "text": format!("turn {i}") }]
            });
            roost
                .write_batch(
                    vec![RoostBatchWrite::Create {
                        parents: Vec::new(),
                        content_json: serde_json::to_string(&turn).unwrap(),
                    }],
                    RoostWriteBatchOpts {
                        owner_b64: owner_b64.clone(),
                        ..RoostWriteBatchOpts::default()
                    },
                )
                .await
                .map_err(|e| format!("append initial roost turn: {e}"))?;
        }
        peer_ns
            .sync_rooms(
                vec![RoomKey::new(RoomKind::RoostStream, &roost_id)],
                Some("default"),
                false,
            )
            .await
            .map_err(|e| format!("sync b4 roost: {e}"))?;

        let doc = peer_ns.doc(doc_id.clone(), Some(session_schema()));
        apply_doc_json!(
            doc,
            json!([
                {
                    "op": "set",
                    "path": ["session", "contextWindowUsage"],
                    "value": { "used": 4200, "size": 200000 }
                },
                {
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": 0,
                    "del": 0,
                    "items": [{
                        "id": "entry-prop-1",
                        "role": "assistant",
                        "timestamp": "2026-12-16T00:01:00Z",
                        "items": [{
                            "itemId": "notice-prop-1",
                            "type": "system_notice",
                            "name": "schedule_proposal",
                            "meta": {
                                "proposalId": "prop-1",
                                "title": "Morning Standup",
                                "prompt": "Summarize PRs",
                                "rule": { "kind": "daily", "hour": 9, "minute": 0 },
                                "destination": { "kind": "new_session" }
                            }
                        }]
                    }]
                },
                {
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": 0,
                    "del": 0,
                    "items": [{
                        "userTurnId": "mq-steer-1",
                        "task": "Steer task",
                        "userId": user_id,
                        "timestamp": "2026-12-16T00:02:00Z",
                        "steering": true,
                        "acpSessionConfig": {
                            "prompt": "Steer task",
                            "cliType": "codex",
                            "agentType": "codex",
                            "modeId": "code",
                            "modelId": "claude-sonnet",
                            "agentRoleId": "role-1",
                            "configOptionValues": {
                                "reasoning_effort": "high",
                                "fast": true
                            }
                        }
                    }]
                }
            ])
        )
        .map_err(|e| format!("patch doc items: {e}"))?;
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::doc(&doc_id)], Some("default"), false)
                .await,
        );
        Ok::<(), String>(())
    })?;

    let open_res = rpc(
        client_a,
        "openSession",
        json!({ "workspaceId": ws, "sessionId": sid }),
    )
    .map_err(|e| format!("openSession roost: {e}"))?;

    let mut b4_errors = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(env) = read_session_envelopes(events, sid)
            .into_iter()
            .rev()
            .find(|env| {
                env["entries"]
                    .as_array()
                    .is_some_and(|e| e.iter().any(|x| x["id"] == "entry-prop-1"))
            })
        {
            let notice = env["entries"]
                .as_array()
                .and_then(|arr| arr.iter().find(|e| e["id"] == "entry-prop-1"))
                .and_then(|e| e["items"].as_array())
                .and_then(|its| its.first());
            let has_proposal = notice
                .and_then(|n| n.get("proposal"))
                .is_some_and(|p| p["kind"] == "schedule" && p["proposalId"] == "prop-1");
            if !has_proposal {
                b4_errors.push(format!(
                    "system_notice missing projected 'proposal': {:?}",
                    notice
                ));
            }
            let q0 = env["queuedMessages"].as_array().and_then(|q| q.first());
            let has_steer = q0.and_then(|q| q["steering"].as_bool()) == Some(true);
            let has_rc = q0.and_then(|q| q.get("runConfig")).is_some_and(|rc| {
                rc["modelId"] == "claude-sonnet"
                    && rc["effort"] == "high"
                    && rc["agentRoleId"] == "role-1"
            });
            if !has_steer || !has_rc {
                b4_errors.push(format!("queuedMessages missing steering/runConfig: {q0:?}"));
            }
            let ctx = &env["usage"]["context"];
            if ctx["used"] != 4200 || ctx["size"] != 200000 {
                b4_errors.push(format!(
                    "usage.context not wired from session meta/doc: {}",
                    env["usage"]
                ));
            }
            break;
        }
        if Instant::now() >= deadline {
            b4_errors.push(format!(
                "timed out waiting for entry-prop-1 snapshot (open_res={open_res})"
            ));
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    rt.block_on(async {
        let roost = peer_ns.roost(roost_id.clone());
        let batch: Vec<RoostBatchWrite> = (3..=47)
            .map(|i| {
                let turn = json!({
                    "id": format!("turn-{i:03}"),
                    "userTurnId": format!("turn-{i:03}"),
                    "role": "user",
                    "timestamp": "2026-12-16T00:05:00Z",
                    "items": [{ "itemId": format!("it-{i}"), "type": "text", "text": format!("turn {i}") }]
                });
                RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&turn).unwrap(),
                }
            })
            .collect();
        roost
            .write_batch(
                batch,
                RoostWriteBatchOpts {
                    owner_b64: owner_b64.clone(),
                    ..RoostWriteBatchOpts::default()
                },
            )
            .await
            .map_err(|e| format!("append 45-turn gap batch: {e}"))?;
        peer_ns
            .sync_rooms(
                vec![RoomKey::new(RoomKind::RoostStream, &roost_id)],
                Some("default"),
                false,
            )
            .await
            .map_err(|e| format!("sync b4 roost: {e}"))?;
        Ok::<(), String>(())
    })?;

    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(env) = read_session_envelopes(events, sid)
            .into_iter()
            .rev()
            .find(|env| {
                env["entries"]
                    .as_array()
                    .is_some_and(|e| e.iter().any(|x| x["id"] == "turn-047"))
            })
        {
            let entries = env["entries"].as_array().unwrap();
            let has_gap_turn_1 = entries.iter().any(|x| x["id"] == "turn-001");
            let has_turn_008 = entries.iter().any(|x| x["id"] == "turn-008");
            let has_more = env["historyHasMore"].as_bool();
            if has_gap_turn_1 || !has_turn_008 || has_more != Some(true) {
                b4_errors.push(format!(
                    "Roost >40-turn gap concatenated discontinuous windows! has_turn_001={has_gap_turn_1}, has_turn_008={has_turn_008}, historyHasMore={has_more:?}"
                ));
            }
            break;
        }
        if Instant::now() >= deadline {
            b4_errors.push("timed out waiting for turn-047 in Roost live merge".to_string());
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    let stale_mid = "machine-stale-e2e";
    let mdoc = format!("machine-{stale_mid}");
    let _meta_ephem_keep = rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["e", &mdoc], json!(true)),
                    flock_put(&["m", &mdoc, "id"], json!(stale_mid)),
                    flock_put(&["m", &mdoc, "name"], json!("Stale Machine")),
                    flock_put(&["m", &mdoc, "userId"], json!(user_id)),
                ],
                None,
            )
            .await
            .map_err(|e| format!("write stale machine meta: {e}"))?;
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
                .await,
        );

        let meta_obs = peer_ns.meta().observe();
        let ephem_m = peer_ns.ephemeral(RoomKey::meta(), "presence");
        let ephem_obs = ephem_m.observe();
        tokio::time::sleep(Duration::from_millis(300)).await;
        Ok::<_, String>((meta_obs, ephem_obs))
    })?;

    let ts_near_expiry = now_epoch_ms().saturating_sub(83_000);
    let mut initially_online = false;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        rt.block_on(async {
            let ephem_m = peer_ns.ephemeral(RoomKey::meta(), "presence");
            drop(
                ephem_m
                    .set(
                        &format!("machine:{stale_mid}"),
                        Some(
                            json_val(&json!({
                                "kind": "machine",
                                "machineId": stale_mid,
                                "instanceId": "inst-stale-1",
                                "updatedAt": ts_near_expiry,
                            }))
                            .0,
                        ),
                        EphemeralSetOpts::default(),
                    )
                    .await,
            );
        });
        if read_catalog(events)["onlineMachineIds"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| x == stale_mid))
        {
            initially_online = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if !initially_online {
        b4_errors.push("stale machine did not initially become online".to_string());
    } else {
        let mut expired = false;
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let c = read_catalog(events);
            if c["machines"]
                .as_array()
                .and_then(|a| a.iter().find(|m| m["id"] == stale_mid))
                .and_then(|m| m["online"].as_bool())
                == Some(false)
            {
                expired = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if !expired {
            b4_errors.push(
                "stale machine presence stayed online forever (missing periodic TTL sweep)"
                    .to_string(),
            );
        }
    }

    client_relay.set_offline();
    let mut reset_on_disconnect = false;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        let c = read_catalog(events);
        if c["presenceState"] == "unknown"
            && c["onlineMachineIds"].as_array().is_some_and(Vec::is_empty)
        {
            reset_on_disconnect = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    client_relay.set_online();
    if !reset_on_disconnect {
        b4_errors.push(
            "disconnecting Streams did not reset machine presence_live / online=false".to_string(),
        );
    }

    drop(rpc(
        client_a,
        "closeSession",
        json!({ "workspaceId": ws, "sessionId": sid }),
    ));
    if !b4_errors.is_empty() {
        return Err(b4_errors.join("; "));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn check_bug5_projects_settings_schedules(
    rt: &Runtime,
    client_a: &Arc<MobileLodyClient>,
    peer_ns: &Namespace,
    ca_http: &reqwest::Client,
    worker_url: &str,
    streams_token: &str,
    ws: &str,
    machine_id: &str,
    local_project_id: &str,
    user_id: &str,
) -> Result<(), String> {
    let mut b5_errors = Vec::new();
    let fake_mid = "machine-rpc-e2e";
    let fdoc = format!("machine-{fake_mid}");
    let auth_hdr = format!("Bearer {streams_token}");
    let stop_responder = Arc::new(AtomicBool::new(false));
    let responder_task = rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["e", &fdoc], json!(true)),
                    flock_put(&["m", &fdoc, "id"], json!(fake_mid)),
                    flock_put(&["m", &fdoc, "name"], json!("RPC Responder Machine")),
                    flock_put(&["m", &fdoc, "userId"], json!(user_id)),
                ],
                None,
            )
            .await
            .map_err(|e| format!("write fake rpc machine: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .map_err(|e| format!("sync fake rpc machine: {e}"))?;

        let responder_http = ca_http.clone();
        let responder_base = format!("{}/ds/lody", worker_url.trim_end_matches('/'));
        let req_stream = format!("{responder_base}/{ws}%3Arpc%3Areq%3A{fake_mid}");
        drop(
            responder_http
                .put(&req_stream)
                .header("content-type", "application/json")
                .header("authorization", &auth_hdr)
                .send()
                .await,
        );
        let stop_r = Arc::clone(&stop_responder);
        Ok::<JoinHandle<()>, String>(tokio::spawn(async move {
            let mut offset = "-1".to_string();
            while !stop_r.load(Ordering::Acquire) {
                let poll_url = format!("{req_stream}?offset={offset}");
                if let Ok(resp) = responder_http
                    .get(&poll_url)
                    .header("authorization", &auth_hdr)
                    .send()
                    .await
                {
                    if let Some(next) = resp
                        .headers()
                        .get("stream-next-offset")
                        .and_then(|v| v.to_str().ok())
                        .map(ToOwned::to_owned)
                    {
                        offset = next;
                    }
                    if let Ok(text) = resp.text().await
                        && let Ok(arr) = serde_json::from_str::<Vec<Value>>(&text)
                    {
                        for frame in arr {
                            let Some(reply_to) = frame["replyTo"].as_str() else {
                                continue;
                            };
                            let typ = frame["params"]["request"]["type"].as_str().unwrap_or("");
                            let inner_res = match typ {
                                "local-project/list-roots" => json!({
                                    "platform": "linux",
                                    "pathSeparator": "/",
                                    "homeDir": "/tmp/e2e-home",
                                    "drives": []
                                }),
                                "local-project/create-directory" => json!({
                                    "path": "/tmp/e2e-home/e2e_created_dir"
                                }),
                                "local-project/sync-history" => json!({
                                    "providerKey": "codex:codex",
                                    "sessions": [{
                                        "acpSessionId": "ext-1",
                                        "updatedAt": 1700000000000_i64,
                                        "title": "Imported chat",
                                        "imported": false,
                                        "inSync": false,
                                        "conflict": false,
                                    }]
                                }),
                                "local-project/import-history"
                                | "local-project/resolve-history-conflict" => json!({
                                    "summary": {
                                        "imported": 1,
                                        "updated": 0,
                                        "skipped": 0,
                                        "conflicts": 0,
                                        "failures": []
                                    },
                                    "catalog": {
                                        "providerKey": "codex:codex",
                                        "sessions": []
                                    }
                                }),
                                _ => json!({}),
                            };
                            let reply_frame = json!({
                                "jsonrpc": "2.0",
                                "rpcVersion": "1",
                                "id": frame["id"],
                                "method": frame["method"],
                                "machineId": frame["machineId"],
                                "result": {
                                    "ok": true,
                                    "type": typ,
                                    "result": inner_res,
                                }
                            });
                            let reply_url =
                                format!("{responder_base}/{}", urlencoding_pct(reply_to));
                            drop(
                                responder_http
                                    .post(reply_url)
                                    .header("content-type", "application/json")
                                    .header("authorization", &auth_hdr)
                                    .json(&reply_frame)
                                    .send()
                                    .await,
                            );
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }))
    })?;

    let created = rpc(
        client_a,
        "localProjects",
        json!({
            "workspaceId": ws,
            "browserId": "e2e-browser-1",
            "action": "createDirectory",
            "machineId": fake_mid,
            "path": "/tmp/e2e-home",
            "name": "e2e_created_dir",
        }),
    )
    .map_err(|e| format!("localProjects createDirectory: {e}"));
    match created {
        Ok(val) if val["outcome"].as_str() != Some("directoryCreated") => {
            b5_errors.push(format!(
                "localProjects createDirectory returned outcome={:?}, expected \"directoryCreated\" (full={val})",
                val["outcome"]
            ));
        }
        Err(e) => b5_errors.push(e),
        _ => {}
    }

    let sync_res = rpc(
        client_a,
        "projectSettings",
        json!({
            "workspaceId": ws,
            "userId": user_id,
            "action": "syncHistory",
            "machineId": fake_mid,
            "localProjectId": local_project_id,
            "provider": { "cliType": "codex", "agentType": "codex" },
        }),
    );
    let import_res = rpc(
        client_a,
        "projectSettings",
        json!({
            "workspaceId": ws,
            "userId": user_id,
            "action": "importHistory",
            "machineId": fake_mid,
            "localProjectId": local_project_id,
            "provider": { "cliType": "codex", "agentType": "codex" },
            "acpSessionIds": ["ext-1"],
        }),
    );
    let resolve_res = rpc(
        client_a,
        "projectSettings",
        json!({
            "workspaceId": ws,
            "userId": user_id,
            "action": "resolveHistoryConflict",
            "machineId": fake_mid,
            "localProjectId": local_project_id,
            "provider": { "cliType": "codex", "agentType": "codex" },
            "sessionId": "s-conflict-1",
            "acpSessionId": "ext-1",
        }),
    );
    stop_responder.store(true, Ordering::Release);
    responder_task.abort();

    match sync_res {
        Ok(sync_val) => {
            if sync_val["outcome"] != "historySynced" || !sync_val["provider"].is_object() {
                b5_errors.push(format!(
                    "syncHistory did not return {{ outcome: \"historySynced\", provider }} wrapper: {sync_val}"
                ));
            }
        }
        Err(e) => b5_errors.push(format!("projectSettings syncHistory failed: {e}")),
    }
    match import_res {
        Ok(imp_val) => {
            if imp_val["outcome"] != "historyImported"
                || !imp_val["provider"].is_object()
                || !imp_val["summary"].is_object()
            {
                b5_errors.push(format!(
                    "importHistory did not return {{ outcome: \"historyImported\", provider, summary }} wrapper: {imp_val}"
                ));
            }
        }
        Err(e) => b5_errors.push(format!("projectSettings importHistory failed: {e}")),
    }
    match resolve_res {
        Ok(res_val) => {
            if res_val["outcome"] != "historyConflictResolved" || !res_val["provider"].is_object() {
                b5_errors.push(format!(
                    "resolveHistoryConflict did not return {{ outcome: \"historyConflictResolved\", provider }} wrapper: {res_val}"
                ));
            }
        }
        Err(e) => b5_errors.push(format!(
            "projectSettings resolveHistoryConflict failed: {e}"
        )),
    }

    let wf_id = format!("{ws}:wf:workspace");
    let mcp_key = r#"["v1","github","lodyai/lody"]"#;
    rt.block_on(async {
        let wf_flock = peer_ns.flock(wf_id.clone());
        wf_flock
            .batch(
                vec![
                    flock_put(
                        &["mcpServer", "mcp-1"],
                        json!({
                            "id": "mcp-1",
                            "name": "Test MCP",
                            "transport": "stdio",
                            "description": "Selfhost MCP",
                            "connection": { "command": "npx", "args": ["mcp-test"] }
                        }),
                    ),
                    flock_put(&["projectMcpDefault", mcp_key], json!({ "ids": ["mcp-1"] })),
                ],
                None,
            )
            .await
            .map_err(|e| format!("write wf:workspace mcp: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::flock(&wf_id)], Some("default"), false)
            .await
            .map_err(|e| format!("sync wf:workspace: {e}"))?;
        Ok::<(), String>(())
    })?;

    let deadline = Instant::now() + Duration::from_secs(4);
    let mut mcp_err: Option<String> = None;
    while Instant::now() < deadline {
        if let Ok(res) = rpc(
            client_a,
            "projectSettings",
            json!({
                "workspaceId": ws,
                "userId": user_id,
                "action": "getDefaultMcp",
                "projectKind": "github",
                "repoFullName": "lodyai/lody",
            }),
        ) {
            let state = &res["state"];
            if !state["servers"]
                .as_array()
                .is_some_and(|s| s.iter().any(|x| x["id"] == "mcp-1"))
                || !state["selectedIds"]
                    .as_array()
                    .is_some_and(|s| s.iter().any(|x| x == "mcp-1"))
            {
                mcp_err = Some(format!("getDefaultMcp wrong servers/selectedIds: {res}"));
            } else {
                mcp_err = None;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if let Some(e) = mcp_err {
        b5_errors.push(e);
    }

    rpc(
        client_a,
        "projectSettings",
        json!({
            "workspaceId": ws,
            "userId": user_id,
            "action": "setDefaultMcp",
            "projectKind": "github",
            "repoFullName": "lodyai/lody",
            "serverIds": ["mcp-1"],
        }),
    )
    .map_err(|e| format!("setDefaultMcp: {e}"))?;
    let wf_rows = rt.block_on(async {
        drop(
            peer_ns
                .sync_rooms(vec![RoomKey::flock(&wf_id)], Some("default"), true)
                .await,
        );
        peer_ns
            .flock(wf_id.clone())
            .scan(
                FlockScanQuery {
                    prefix: Some(flock_key_strs(&["projectMcpDefault", mcp_key])),
                    ..Default::default()
                },
                ReadMode::LocalOnly,
            )
            .await
            .map_err(|e| format!("scan projectMcpDefault: {e}"))
    })?;
    if wf_rows.is_empty() {
        b5_errors.push(
            "setDefaultMcp did not write [\"projectMcpDefault\", key] to wf:workspace".to_string(),
        );
    }

    rt.block_on(async {
        peer_ns
            .meta()
            .batch(
                vec![
                    flock_put(&["e", "machine-owned-owneruserid"], json!(true)),
                    flock_put(&["m", "machine-owned-owneruserid", "id"], json!("owned-m1")),
                    flock_put(
                        &["m", "machine-owned-owneruserid", "ownerUserId"],
                        json!(user_id),
                    ),
                ],
                None,
            )
            .await
            .map_err(|e| format!("write machine ownerUserId: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::meta()], Some("default"), false)
            .await
            .map_err(|e| format!("sync ownerUserId meta: {e}"))?;

        let sr_id = format!("{ws}:sr");
        let sr_flock = peer_ns.flock(sr_id.clone());
        sr_flock
            .batch(
                vec![flock_put(
                    &["schedule", "sched-e2e-1"],
                    json!({
                        "v": 1,
                        "id": "sched-e2e-1",
                        "title": "Remote Schedule",
                        "prompt": "Check build",
                        "enabled": true,
                        "paused": false,
                        "rule": { "kind": "daily", "hour": 8, "minute": 30 },
                        "timeZone": "UTC",
                        "machineId": machine_id,
                        "ownerUserId": user_id,
                        "createdAt": 1700000000000_i64,
                        "updatedAt": 1700000000000_i64,
                    }),
                )],
                None,
            )
            .await
            .map_err(|e| format!("write remote sr flock: {e}"))?;
        peer_ns
            .sync_rooms(vec![RoomKey::flock(&sr_id)], Some("default"), false)
            .await
            .map_err(|e| format!("sync remote sr flock: {e}"))?;
        Ok::<(), String>(())
    })?;

    match rpc(
        client_a,
        "schedules",
        json!({ "workspaceId": ws, "deviceTimeZone": "UTC" }),
    ) {
        Ok(sched_res) => {
            let has_owned = sched_res["ownedMachineIds"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x == "owned-owneruserid"));
            let has_sched = sched_res["items"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x["scheduleId"] == "sched-e2e-1"));
            if !has_owned || !has_sched {
                b5_errors.push(format!(
                    "schedules missing remote PullOnce item or ownerUserId machine! has_owned={has_owned}, has_sched={has_sched}, res={sched_res}"
                ));
            }
        }
        Err(e) => b5_errors.push(format!("schedules RPC: {e}")),
    }

    if !b5_errors.is_empty() {
        return Err(b5_errors.join("; "));
    }
    Ok(())
}

fn urlencoding_pct(s: &str) -> String {
    s.replace(':', "%3A")
}

#[allow(clippy::too_many_arguments)]
fn check_bug6_today(
    rt: &Runtime,
    offline_dir: &Path,
    ca_path: &Path,
    auth_token: &str,
    client_a: &Arc<MobileLodyClient>,
    client_b: &Arc<MobileLodyClient>,
    peer_ns: &Namespace,
    ws: &str,
    user_id: &str,
) -> Result<(), String> {
    let offline_server_id = "offline-today-e2e";
    let offline_scoped_dir = offline_dir.join("servers").join(offline_server_id);
    std::fs::create_dir_all(&offline_scoped_dir)
        .map_err(|e| format!("create offline scoped dir: {e}"))?;
    std::fs::write(
        offline_scoped_dir.join("workspace_mode_pins.json"),
        serde_json::to_vec_pretty(&json!({
            "v": 1,
            "server_id": offline_server_id,
            "pins": { ws: { "mode": "plaintext" } }
        }))
        .map_err(|e| format!("encode offline pins: {e}"))?,
    )
    .map_err(|e| format!("write offline pins: {e}"))?;
    let dead_port_cfg = MobileProductionConfig {
        server_id: offline_server_id.to_string(),
        base_data_dir: offline_dir.to_string_lossy().to_string(),
        initial_workspace_id: Some(ws.to_string()),
        read_only_offline: false,
        instance_id: "e2e-offline-today".to_string(),
        control_api_url: "https://127.0.0.1:9".to_string(),
        auth_issuer_url: "https://127.0.0.1:9".to_string(),
        streams_sync_url: Some("https://127.0.0.1:9".to_string()),
        user_id: Some(user_id.to_string()),
    };
    let offline_events = EventCollector::new();
    let offline_client =
        open_mobile_lody_client_with_ca(dead_port_cfg, Some(ca_path.to_path_buf()))
            .map_err(|e| format!("open offline client: {e}"))?;
    offline_client
        .start(
            Box::new(AuthWrap(AuthBridge::new(Some(auth_token.to_string())))),
            None,
            None,
            Box::new(ListenerWrap(offline_events)),
        )
        .map_err(|e| format!("start offline client: {e}"))?;
    let offline_snap = offline_client
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-10".to_string(),
            None,
        )
        .map_err(|e| format!("offline today_open_page: {e}"))?;
    let mut b6_errors = Vec::new();
    drop(offline_client.stop());
    if offline_snap.sync_state == MobileTodaySyncState::Live {
        b6_errors.push(
            "offline client returned TodaySyncState::Live unconditionally before remote sync!"
                .to_string(),
        );
    }

    let today_events_a = TodayCollector::new();
    client_a.set_today_event_listener(Some(Box::new(TodayListenerWrap(Arc::clone(
        &today_events_a,
    )))));

    let b_open = client_b
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-11".to_string(),
            None,
        )
        .map_err(|e| format!("client_b open 2026-12-11: {e}"))?;
    let b_cmd = if let Some(first) = b_open.visible.first() {
        MobileTodayCommand::EditText {
            node_id: first.id.clone(),
            text: "Remote device note".to_string(),
            mentions: Vec::new(),
            caret_offset: None,
        }
    } else {
        MobileTodayCommand::InsertFirst {
            text: Some("Remote device note".to_string()),
            parent_id: None,
        }
    };
    client_b
        .today_command(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-11".to_string(),
            b_cmd,
        )
        .map_err(|e| format!("client_b edit 2026-12-11: {e}"))?;

    let mut has_three_keys = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        has_three_keys = rt.block_on(async {
            drop(
                peer_ns
                    .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
                    .await,
            );
            if let Ok(meta_snap) = peer_ns.meta().read(ReadMode::LocalOnly).await
                && let Some(doc) = meta_snap.docs.get(&format!("today-{user_id}-2026-12-11"))
            {
                let has_e = doc.exists == Some(true);
                let has_u = doc
                    .meta
                    .get("userId")
                    .and_then(|v| wire_to_json(&WireValue(v.clone())))
                    == Some(json!(user_id));
                let has_d = doc
                    .meta
                    .get("date")
                    .and_then(|v| wire_to_json(&WireValue(v.clone())))
                    == Some(json!("2026-12-11"));
                return has_e && has_u && has_d;
            }
            false
        });
        if has_three_keys {
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !has_three_keys {
        b6_errors.push(
            "Today :meta registration missed one or more of the 3 keys (e, m.userId, m.date)"
                .to_string(),
        );
    }

    let mut got_dates_changed = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let evs = today_events_a.snapshot();
        if evs.iter().any(|ev| match ev {
            MobileTodayEvent::TodayDatesChanged { event } => {
                event.dates.iter().any(|d| d == "2026-12-11")
            }
            _ => false,
        }) {
            got_dates_changed = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !got_dates_changed {
        b6_errors.push(
            "remote :meta creation of 2026-12-11 did not emit TodayDatesChanged on client_a"
                .to_string(),
        );
    }

    let src = client_a
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-12".to_string(),
            None,
        )
        .map_err(|e| format!("client_a open 2026-12-12: {e}"))?;
    let _dst = client_a
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-13".to_string(),
            None,
        )
        .map_err(|e| format!("client_a open 2026-12-13: {e}"))?;
    let move_node_id = if let Some(first) = src.visible.first() {
        client_a
            .today_command(
                ws.to_string(),
                user_id.to_string(),
                "2026-12-12".to_string(),
                MobileTodayCommand::EditText {
                    node_id: first.id.clone(),
                    text: "Moved item E2E".to_string(),
                    mentions: Vec::new(),
                    caret_offset: None,
                },
            )
            .map_err(|e| format!("client_a update before move: {e}"))?;
        first.id.clone()
    } else {
        let res = client_a
            .today_command(
                ws.to_string(),
                user_id.to_string(),
                "2026-12-12".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("Moved item E2E".to_string()),
                    parent_id: None,
                },
            )
            .map_err(|e| format!("client_a InsertFirst before move: {e}"))?;
        res.page
            .visible
            .first()
            .map(|r| r.id.clone())
            .ok_or("no visible row after InsertFirst on 2026-12-12")?
    };

    client_a
        .today_command(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-12".to_string(),
            MobileTodayCommand::MoveAcross {
                ids: vec![move_node_id.clone()],
                target_date: "2026-12-13".to_string(),
                parent_id: None,
                index: Some(0),
                within: None,
            },
        )
        .map_err(|e| format!("client_a MoveAcross: {e}"))?;

    let mut dst_synced = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if let Ok(b_dst) = client_b.today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-13".to_string(),
            None,
        ) && b_dst.visible.iter().any(|r| r.text == "Moved item E2E")
        {
            dst_synced = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    if !dst_synced {
        b6_errors.push("MoveAcross target page 2026-12-13 was NOT flushed to remote".to_string());
    }

    let open14 = client_a
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-14".to_string(),
            None,
        )
        .map_err(|e| format!("open 2026-12-14: {e}"))?;
    let append_res = client_a
        .today_append_session(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-14".to_string(),
            "sess-append-1".to_string(),
            None,
        )
        .map_err(|e| format!("today_append_session: {e}"))?;
    let subtree_root = open14
        .visible
        .first()
        .map(|r| r.id.clone())
        .unwrap_or_else(|| append_res.node_id.clone());
    let _sub = client_a
        .today_get_subtree(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-14".to_string(),
            subtree_root,
        )
        .map_err(|e| format!("today_get_subtree after append_session: {e}"))?;
    let reopen14 = client_a
        .today_open_page(
            ws.to_string(),
            user_id.to_string(),
            "2026-12-14".to_string(),
            None,
        )
        .map_err(|e| format!("reopen 2026-12-14 after append_session: {e}"))?;
    if !reopen14
        .visible
        .iter()
        .any(|r| r.mentions.iter().any(|m| m.id == "sess-append-1"))
    {
        b6_errors.push("today_append_session did not persist mention on open page".to_string());
    }

    if !b6_errors.is_empty() {
        return Err(b6_errors.join("; "));
    }
    Ok(())
}

#[path = "support/long_history.rs"]
mod long_history;
