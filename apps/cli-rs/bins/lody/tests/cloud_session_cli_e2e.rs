#![cfg(feature = "connected")]
#![allow(clippy::disallowed_methods, clippy::let_underscore_must_use)]

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_engine::LoroEngineHub;
use lody_entry::{
    DaemonRunMetadata, McpRequestContext, encode_mcp_context_headers, send_unix_http,
    send_unix_http_with_headers,
};
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _, MachineId, SessionId, WorkspaceId};
use lody_telemetry::serde_json::{self, Value, json};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

const EXPECTED_CLI_TOKEN: &str = "cli_tok_cloud_e2e_1";
const EXPECTED_USER_ID: &str = "user_cloud_e2e_1";
const CLOUD_WS_ALPHA: &str = "ws-cloud-alpha";
const CLOUD_WS_BETA: &str = "ws-cloud-beta";
const MACHINE_ID: &str = "m-cloud-session-cli-e2e";

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "lody-cloud-cli-e2e-{label}-{}-{seq}",
            std::process::id()
        ));
        drop(std::fs::remove_dir_all(&path));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.path));
    }
}

struct DaemonChildGuard {
    child: Child,
    data_dir: PathBuf,
}

impl Drop for DaemonChildGuard {
    fn drop(&mut self) {
        if let Some(meta) = DaemonRunMetadata::read(&self.data_dir) {
            drop(send_unix_http(
                Path::new(&meta.control_socket_path),
                "POST",
                "/shutdown",
                meta.token.as_deref(),
                Some(&json!({})),
            ));
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "cloud_session_cli_e2e/meta_pressure.rs"]
mod meta_pressure;

type MetaFeed = Arc<dyn Fn(&str) -> String + Send + Sync>;

struct FakeCloudState {
    meta_feed: Option<MetaFeed>,
    origin: String,
    streams: BTreeMap<String, Vec<u8>>,
}

fn check_cli_token(args: &Value) -> Result<(), Json<Value>> {
    let tok = args
        .get("cliToken")
        .or_else(|| args.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if tok == EXPECTED_CLI_TOKEN {
        Ok(())
    } else {
        Err(Json(json!({
            "status": "error",
            "errorMessage": "Unauthorized: invalid cliToken",
        })))
    }
}

async fn handle_convex_rpc(Json(body): Json<Value>) -> Json<Value> {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    if let Err(err) = check_cli_token(&args) {
        return err;
    }

    let value = match path {
        "deviceAuth:listMyWorkspacesForCliToken" => json!({
            "valid": true,
            "userId": EXPECTED_USER_ID,
            "workspaces": [
                {
                    "id": CLOUD_WS_ALPHA,
                    "name": "Alpha Cloud",
                    "slug": "alpha-cloud",
                    "role": "owner",
                    "contentMode": "plaintext"
                },
                {
                    "id": CLOUD_WS_BETA,
                    "name": "Beta Cloud",
                    "slug": "beta-cloud",
                    "role": "owner",
                    "contentMode": "plaintext"
                }
            ]
        }),
        "deviceAuth:getWorkspaceBillingEntitlementForCliToken" => json!({
            "valid": true,
            "effectivePlanTier": "pro",
            "checkoutPending": false
        }),
        "machines:upsertMachineRegistrationFromCliToken" => json!({
            "success": true,
            "existing": true,
            "sharedWithTeam": false
        }),
        "machines:canUseMachineFromCliToken"
        | "machines:canDelegateMachineUseFromCliToken"
        | "machines:canRequestSessionReadFromCliToken" => json!({ "allowed": true }),
        "machines:canRequestMachineFromCliToken" => json!({
            "allowed": true,
            "requesterUserId": EXPECTED_USER_ID
        }),
        _ => json!(null),
    };

    Json(json!({ "status": "success", "value": value }))
}

async fn handle_time() -> Json<Value> {
    let now_ms = 1_760_000_000_000u64;
    Json(json!({
        "now": now_ms,
        "timestamp": now_ms,
        "serverTimeMs": now_ms
    }))
}

async fn handle_streams_token(
    State(st): State<Arc<Mutex<FakeCloudState>>>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth != format!("Bearer {EXPECTED_CLI_TOKEN}") {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let origin = st.lock().origin.clone();
    Ok(Json(json!({
        "token": "streams_tok_cloud_e2e_1",
        "gatewayBaseUrl": format!("{origin}/gw"),
        "expiresIn": 3600
    })))
}

async fn handle_stream_get(
    State(st): State<Arc<Mutex<FakeCloudState>>>,
    AxumPath(stream_id): AxumPath<String>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    // An immediate empty RPC response makes the client issue another poll in a tight loop.
    if query.get("live").is_some_and(|mode| mode == "long-poll") && st.lock().meta_feed.is_some() {
        return std::future::pending().await;
    }
    if query.contains_key("ephemeral") || query.get("live").map(String::as_str) == Some("sse") {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream"),
        );
        if !query.contains_key("ephemeral")
            && stream_id == format!("{CLOUD_WS_ALPHA}:meta")
            && let Some(feed) = st.lock().meta_feed.clone()
        {
            return (
                StatusCode::OK,
                h,
                feed(query.get("offset").map_or("", String::as_str)),
            )
                .into_response();
        }
        return (StatusCode::OK, h, b":ok\n\n".to_vec()).into_response();
    }
    let body = st
        .lock()
        .streams
        .get(&stream_id)
        .cloned()
        .unwrap_or_default();
    let next_offset = format!("{:020}", body.len().max(1));
    let mut h = HeaderMap::new();
    if let Ok(v) = axum::http::HeaderValue::from_str(&next_offset) {
        h.insert("stream-next-offset", v);
    }
    h.insert(
        "stream-up-to-date",
        axum::http::HeaderValue::from_static("true"),
    );
    (StatusCode::OK, h, body).into_response()
}

async fn handle_stream_write(
    State(st): State<Arc<Mutex<FakeCloudState>>>,
    AxumPath(stream_id): AxumPath<String>,
    Query(query): Query<BTreeMap<String, String>>,
    body: axum::body::Bytes,
) -> Response {
    let mut guard = st.lock();
    let entry = guard.streams.entry(stream_id).or_default();
    if !body.is_empty() && !query.contains_key("ephemeral") {
        entry.extend_from_slice(&body);
    }
    let next_offset = format!("{:020}", entry.len().max(1));
    let mut h = HeaderMap::new();
    if let Ok(v) = axum::http::HeaderValue::from_str(&next_offset) {
        h.insert("stream-next-offset", v);
    }
    (StatusCode::OK, h).into_response()
}

async fn handle_stream_head(AxumPath(_stream_id): AxumPath<String>) -> StatusCode {
    StatusCode::OK
}

fn spawn_fake_cloud() -> (String, tokio::runtime::Runtime, tokio::task::JoinHandle<()>) {
    let (origin, rt, server, _) = spawn_cloud_with_feed(None);
    (origin, rt, server)
}

fn spawn_cloud_with_feed(
    meta_feed: Option<MetaFeed>,
) -> (
    String,
    tokio::runtime::Runtime,
    tokio::task::JoinHandle<()>,
    Arc<Mutex<FakeCloudState>>,
) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");
    let (origin, handle, state) = rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake cloud");
        let origin = format!("http://{}", listener.local_addr().expect("local addr"));
        let state = Arc::new(Mutex::new(FakeCloudState {
            origin: origin.clone(),
            meta_feed,
            streams: BTreeMap::new(),
        }));
        let app = Router::new()
            .route("/api/{kind}", post(handle_convex_rpc))
            .route("/api/time", get(handle_time))
            .route("/api/loro-streams/token", post(handle_streams_token))
            .route("/gw/ds/lody/{stream_id}/bootstrap", get(handle_stream_get))
            .route(
                "/gw/ds/lody/{stream_id}",
                get(handle_stream_get)
                    .head(handle_stream_head)
                    .post(handle_stream_write)
                    .put(handle_stream_write),
            )
            .layer(axum::extract::DefaultBodyLimit::max(128 * 1024 * 1024))
            .with_state(Arc::clone(&state));
        let handle = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });
        (origin, handle, state)
    });
    (origin, rt, handle, state)
}

fn fresh_cloud_cli_cmd(bin: &Path, home_dir: &Path, data_dir: &Path, origin: &str) -> Command {
    let mut cmd = Command::new(bin);
    for (k, _) in std::env::vars_os() {
        if let Some(key) = k.to_str()
            && key.starts_with("LODY_")
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("HOME", home_dir)
        .env("LODY_DATA_DIR", data_dir)
        .env("LODY_PLATFORM", "cloud")
        .env("LODY_AUTH_URL", origin)
        .env("LODY_AUTH_SITE_URL", origin)
        .env("LODY_SERVER_URL", origin)
        .env("LODY_LORO_STREAMS_WS_ENABLED", "0")
        .env("LODY_DISABLE_SHELL_ENV", "1")
        .env("NO_COLOR", "1");
    cmd
}

fn run_fresh_cli_json(
    bin: &Path,
    home_dir: &Path,
    data_dir: &Path,
    origin: &str,
    args: &[&str],
) -> (std::process::Output, Option<Value>) {
    let out = fresh_cloud_cli_cmd(bin, home_dir, data_dir, origin)
        .args(args)
        .output()
        .expect("run lody cli");
    let parsed = serde_json::from_slice::<Value>(&out.stdout).ok();
    (out, parsed)
}

#[test]
fn fresh_shell_real_binary_session_cli_works_against_fake_ordinary_cloud_daemon() {
    let lody_bin = Path::new(env!("CARGO_BIN_EXE_lody"));
    let sandbox = TempDirGuard::new("session-cli");
    let home_dir = sandbox.path.join("home");
    let data_dir = sandbox.path.join("data");
    let project_dir = sandbox.path.join("project");
    std::fs::create_dir_all(&home_dir).expect("mkdir home");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&project_dir).expect("mkdir project");

    let (origin, _rt, server_handle) = spawn_fake_cloud();

    // Isolated machine identity and credentials inside sandbox only.
    let (restore_out, _) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &["machine", "restore-id", MACHINE_ID, "--json"],
    );
    assert!(
        restore_out.status.success(),
        "restore-id failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );
    std::fs::write(
        data_dir.join("credentials.json"),
        json!({
            "token": EXPECTED_CLI_TOKEN,
            "user": { "id": EXPECTED_USER_ID }
        })
        .to_string(),
    )
    .expect("write isolated credentials.json");

    // Seed two sessions in Alpha Cloud before starting the connected daemon.
    let seeded_sid = "s-cloud-seeded-1";
    let alt_sid = "s-cloud-seeded-2";
    {
        let hub = LoroEngineHub::open_dir(&data_dir, MachineId(MACHINE_ID.to_string()))
            .expect("open LoroEngineHub");
        let ws = WorkspaceId(CLOUD_WS_ALPHA.to_string());
        for (sid, title, ts) in [
            (
                seeded_sid,
                "Seeded Alpha Primary",
                "2026-12-15T10:00:00.000Z",
            ),
            (
                alt_sid,
                "Seeded Alpha Secondary",
                "2026-12-15T09:00:00.000Z",
            ),
        ] {
            let room_key = format!("session-{sid}");
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["e", room_key.as_str()], &json!(true))],
            )
            .expect("seed meta existence");
            let meta_fields = BTreeMap::from([
                ("id".to_string(), json!(sid)),
                ("machineId".to_string(), json!(MACHINE_ID)),
                ("userId".to_string(), json!(EXPECTED_USER_ID)),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("mock-cloud")),
                ("isArchived".to_string(), json!(false)),
                ("title".to_string(), json!(title)),
                ("createdAt".to_string(), json!(ts)),
                ("updatedAt".to_string(), json!(ts)),
                ("status".to_string(), json!({ "type": "idle" })),
                ("historyBackend".to_string(), json!("roost")),
            ]);
            hub.update_loro_session_meta_fields(&ws, sid, &meta_fields)
                .expect("seed cloud session meta");
        }
        hub.roost_append_raw_entry(
            &ws,
            seeded_sid,
            &json!({
                "id": "turn-seeded-1",
                "role": "user",
                "items": [{ "type": "text", "text": "initial cloud prompt" }],
                "status": "handled",
                "timestamp": "2026-12-15T10:00:01.000Z"
            }),
        )
        .expect("seed user turn");
        hub.roost_append_raw_entry(
            &ws,
            seeded_sid,
            &json!({
                "id": "asst-seeded-1",
                "role": "assistant",
                "userTurnId": "turn-seeded-1",
                "finished": true,
                "items": [{ "type": "text", "text": "initial cloud reply" }],
                "timestamp": "2026-12-15T10:00:02.000Z"
            }),
        )
        .expect("seed assistant turn");
    }

    // Spawn the real `lody daemon run` compiled with `--features connected`.
    let daemon_child = fresh_cloud_cli_cmd(lody_bin, &home_dir, &data_dir, &origin)
        .args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn connected lody daemon");
    let _daemon_guard = DaemonChildGuard {
        child: daemon_child,
        data_dir: data_dir.clone(),
    };

    let ready_deadline = Instant::now() + Duration::from_secs(15);
    let meta = loop {
        if let Some(m) = DaemonRunMetadata::read(&data_dir)
            && Path::new(&m.control_socket_path).exists()
        {
            break m;
        }
        assert!(
            Instant::now() < ready_deadline,
            "connected daemon did not become ready"
        );
        std::thread::sleep(Duration::from_millis(25));
    };

    // Wait for cloud workspace attachment in the live connected daemon before asserting reads.
    let list_deadline = Instant::now() + Duration::from_secs(15);
    let list_json = loop {
        let (out, val) = run_fresh_cli_json(
            lody_bin,
            &home_dir,
            &data_dir,
            &origin,
            &[
                "session",
                "list",
                "--workspace",
                CLOUD_WS_ALPHA,
                "--limit",
                "5",
                "--json",
            ],
        );
        if out.status.success()
            && let Some(ref parsed) = val
            && parsed["ok"] == true
            && parsed["sessions"].as_array().is_some_and(|s| !s.is_empty())
        {
            break parsed.clone();
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            !stderr.contains("invoking agent session is not active on this host"),
            "fresh-shell `lody session list` must never impersonate an invoking agent session: {stderr}"
        );
        assert!(
            Instant::now() < list_deadline,
            "lody session list did not succeed before timeout; status={} stdout={} stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stdout),
            stderr
        );
        std::thread::sleep(Duration::from_millis(50));
    };

    assert_eq!(list_json["workspaceId"], CLOUD_WS_ALPHA);
    let listed_ids: Vec<&str> = list_json["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .filter_map(|s| s["id"].as_str())
        .collect();
    assert!(listed_ids.contains(&seeded_sid), "listed={listed_ids:?}");
    assert!(listed_ids.contains(&alt_sid), "listed={listed_ids:?}");

    // Unauthorized workspace must fail closed.
    let (forbidden_out, _) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &["session", "list", "--workspace", "ws-forbidden", "--json"],
    );
    assert!(
        !forbidden_out.status.success(),
        "unauthorized workspace must fail closed, got stdout={}",
        String::from_utf8_lossy(&forbidden_out.stdout)
    );

    // Status without --workspace resolves the owning cloud workspace cleanly without impersonation.
    let (status_out, status_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &["session", "status", seeded_sid, "--json"],
    );
    assert!(
        status_out.status.success(),
        "session status failed: {}",
        String::from_utf8_lossy(&status_out.stderr)
    );
    let status_json = status_json.expect("status json");
    assert_eq!(status_json["ok"], true);
    assert_eq!(status_json["workspaceId"], CLOUD_WS_ALPHA);
    assert_eq!(status_json["sessionId"], seeded_sid);

    // History with explicit --workspace and --limit works, and also without --workspace.
    let (hist_out, hist_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &[
            "session",
            "history",
            seeded_sid,
            "--workspace",
            CLOUD_WS_ALPHA,
            "--limit",
            "5",
            "--json",
        ],
    );
    assert!(
        hist_out.status.success(),
        "session history failed: {}",
        String::from_utf8_lossy(&hist_out.stderr)
    );
    let hist_json = hist_json.expect("history json");
    assert_eq!(hist_json["ok"], true);
    assert_eq!(hist_json["workspaceId"], CLOUD_WS_ALPHA);
    assert_eq!(hist_json["sessionId"], seeded_sid);
    let items = hist_json["items"].as_array().expect("history items");
    assert!(
        items.iter().any(|i| i["id"] == "turn-seeded-1"),
        "expected turn-seeded-1 in history: {hist_json}"
    );

    let (hist_auto_out, hist_auto_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &["session", "history", seeded_sid, "--json"],
    );
    assert!(
        hist_auto_out.status.success(),
        "session history without --workspace failed: {}",
        String::from_utf8_lossy(&hist_auto_out.stderr)
    );
    assert_eq!(
        hist_auto_json.expect("hist auto")["workspaceId"],
        CLOUD_WS_ALPHA
    );

    // Create + chat + stop in the cloud workspace from fresh CLI shells.
    let (create_out, create_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &[
            "session",
            "create",
            "--workspace",
            CLOUD_WS_ALPHA,
            "--json",
            "fresh cli create prompt",
        ],
    );
    assert!(
        create_out.status.success(),
        "session create failed: {}",
        String::from_utf8_lossy(&create_out.stderr)
    );
    let create_json = create_json.expect("create json");
    assert_eq!(create_json["ok"], true);
    assert_eq!(create_json["workspaceId"], CLOUD_WS_ALPHA);
    let created_sid = create_json["sessionId"]
        .as_str()
        .expect("created sessionId")
        .to_string();

    let (chat_out, chat_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &[
            "session",
            "chat",
            &created_sid,
            "fresh cli follow-up prompt",
            "--json",
        ],
    );
    assert!(
        chat_out.status.success(),
        "session chat failed: {}",
        String::from_utf8_lossy(&chat_out.stderr)
    );
    let chat_json = chat_json.expect("chat json");
    assert_eq!(chat_json["ok"], true);
    assert_eq!(chat_json["workspaceId"], CLOUD_WS_ALPHA);
    assert_eq!(chat_json["sessionId"], created_sid);

    let (stop_out, stop_json) = run_fresh_cli_json(
        lody_bin,
        &home_dir,
        &data_dir,
        &origin,
        &[
            "session",
            "stop",
            &created_sid,
            "--turn-id",
            "stale-turn",
            "--json",
        ],
    );
    assert!(
        stop_out.status.success(),
        "session stop failed: {}",
        String::from_utf8_lossy(&stop_out.stderr)
    );
    let stop_json = stop_json.expect("stop json");
    assert_eq!(stop_json["ok"], true);
    assert_eq!(stop_json["turnId"], "stale-turn");
    assert_eq!(stop_json["stopped"], false);

    // Security preservation check: direct /mcp-control calls with an inactive AgentSession
    // ("cli-session") MUST still fail with Forbidden in connected cloud mode.
    let mcp_headers = encode_mcp_context_headers(&McpRequestContext {
        session_id: SessionId("cli-session".to_string()),
        workspace_id: WorkspaceId(CLOUD_WS_ALPHA.to_string()),
        machine_id: MACHINE_ID.to_string(),
        workdir: project_dir.display().to_string(),
        source_turn_id: None,
    });
    let (mcp_status, mcp_body) = send_unix_http_with_headers(
        Path::new(&meta.control_socket_path),
        "POST",
        "/mcp-control",
        meta.token.as_deref(),
        &mcp_headers,
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "lody_session_list",
                "arguments": { "limit": 5 }
            }
        })),
    )
    .expect("post /mcp-control");
    assert!(
        mcp_body.contains("invoking agent session is not active on this host"),
        "MCP caller auth must still reject inactive AgentSession: status={mcp_status} body={mcp_body}"
    );

    server_handle.abort();
}

#[test]
fn connected_daemon_records_managed_host_type_and_clears_it_on_ordinary_restart() {
    let bin = Path::new(env!("CARGO_BIN_EXE_lody"));
    let sandbox = TempDirGuard::new("machine-host-type");
    let home = sandbox.path.join("home");
    let data = sandbox.path.join("data");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    let (origin, _rt, server) = spawn_fake_cloud();
    let (out, _) = run_fresh_cli_json(
        bin,
        &home,
        &data,
        &origin,
        &["machine", "restore-id", MACHINE_ID, "--json"],
    );
    assert!(out.status.success());
    std::fs::write(
        data.join("credentials.json"),
        json!({
            "token": EXPECTED_CLI_TOKEN, "user": {"id": EXPECTED_USER_ID}
        })
        .to_string(),
    )
    .unwrap();

    for (setting, expected) in [(Some(" cloud "), "cloud"), (None, "user")] {
        let mut cmd = fresh_cloud_cli_cmd(bin, &home, &data, &origin);
        if let Some(value) = setting {
            cmd.env(lody_env::keys::LODY_MACHINE_HOST_TYPE, value);
        }
        let child = cmd
            .args(["daemon", "run"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let guard = DaemonChildGuard {
            child,
            data_dir: data.clone(),
        };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let (_, status) = run_fresh_cli_json(bin, &home, &data, &origin, &["status", "--json"]);
            if status
                .as_ref()
                .and_then(|v| v.pointer("/cloud/workspaces"))
                .and_then(Value::as_array)
                .is_some_and(|rooms| {
                    rooms
                        .iter()
                        .any(|w| w["workspaceId"] == CLOUD_WS_ALPHA && w["online"] == true)
                })
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "waiting for {expected} host registration"
            );
        }
        drop(guard);
        let hub = LoroEngineHub::open_dir(&data, MachineId(MACHINE_ID.to_string())).unwrap();
        let host_type = hub
            .flock_get_value(
                &WorkspaceId(CLOUD_WS_ALPHA.to_string()),
                &DataPlaneRoom::Meta,
                &["m", &format!("machine-{MACHINE_ID}"), "hostType"],
            )
            .unwrap();
        assert_eq!(host_type, Some(json!(expected)));
    }
    server.abort();
}
