#![cfg(feature = "connected")]

use axum::extract::{Path as AxumPath, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_telemetry::serde_json::{self, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;

static E2E_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let seq = E2E_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "lody-cloud-reg-e2e-{label}-{}-{seq}",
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

struct ChildGuard {
    child: Child,
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

#[derive(Default)]
struct E2eFakeCloud {
    user_id: parking_lot::Mutex<String>,
    valid_tokens: parking_lot::Mutex<BTreeSet<String>>,
    pairing_tokens: parking_lot::Mutex<BTreeMap<String, String>>,
    workspaces: parking_lot::Mutex<Vec<String>>,
    upsert_error_workspaces: parking_lot::Mutex<BTreeSet<String>>,
    upsert_error_tokens: parking_lot::Mutex<BTreeSet<String>>,
    presence_error_workspaces: parking_lot::Mutex<BTreeSet<String>>,
    registered: parking_lot::Mutex<BTreeSet<(String, String)>>,
    presence_posts: parking_lot::Mutex<Vec<String>>,
    ds_gets: parking_lot::Mutex<Vec<String>>,
    pending_rpc_requests: parking_lot::Mutex<BTreeMap<String, Vec<u8>>>,
    rpc_responses: parking_lot::Mutex<Vec<Value>>,
    validate_delay_ms: AtomicU64,
}

async fn e2e_query(State(st): State<Arc<E2eFakeCloud>>, Json(body): Json<Value>) -> Response {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let tok = args
        .get("token")
        .or_else(|| args.get("cliToken"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if path == "deviceAuth:validateCliToken" {
        assert!(
            body.get("format").is_none(),
            "site validateCliToken must omit 'format': {body}"
        );
        let delay_ms = st.validate_delay_ms.load(Ordering::SeqCst);
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        if st.valid_tokens.lock().contains(tok) {
            let uid = st.user_id.lock().clone();
            return Json(json!({
                "valid": true,
                "userId": uid,
                "user": { "id": uid, "email": "e2e@lody.test", "name": "E2E User" }
            }))
            .into_response();
        }
        return Json(json!({
            "valid": false,
            "reason": "invalid_token"
        }))
        .into_response();
    }

    if !st.valid_tokens.lock().contains(tok) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
        )
            .into_response();
    }

    match path {
        "deviceAuth:listMyWorkspacesForCliToken" => {
            let uid = st.user_id.lock().clone();
            let list: Vec<Value> = st
                .workspaces
                .lock()
                .iter()
                .map(|ws| json!({ "id": ws, "name": ws, "slug": ws, "role": "owner" }))
                .collect();
            Json(json!({
                "status": "success",
                "value": { "valid": true, "userId": uid, "workspaces": list }
            }))
            .into_response()
        }
        "machines:canUseMachineFromCliToken" => {
            let ws = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mid = args
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if st.registered.lock().contains(&(ws, mid)) {
                Json(json!({ "status": "success", "value": { "allowed": true } })).into_response()
            } else {
                Json(json!({
                    "status": "success",
                    "value": { "allowed": false, "reason": "machine_not_registered" }
                }))
                .into_response()
            }
        }
        "listWorkspaceRepositoriesForCliToken" => Json(json!({
            "status": "success",
            "value": { "valid": true, "repositories": [] }
        }))
        .into_response(),
        _ => Json(json!({ "status": "success", "value": null })).into_response(),
    }
}

async fn e2e_mutation(State(st): State<Arc<E2eFakeCloud>>, Json(body): Json<Value>) -> Response {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let tok = args
        .get("cliToken")
        .or_else(|| args.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !st.valid_tokens.lock().contains(tok) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
        )
            .into_response();
    }
    if path == "machines:upsertMachineRegistrationFromCliToken" {
        let ws = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mid = args
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if st.upsert_error_workspaces.lock().contains(&ws)
            || st.upsert_error_tokens.lock().contains(tok)
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "errorMessage": "Server Error" })),
            )
                .into_response();
        }
        st.registered.lock().insert((ws, mid));
        return Json(json!({
            "status": "success",
            "value": { "success": true, "existing": false, "sharedWithTeam": false }
        }))
        .into_response();
    }
    Json(json!({ "status": "success", "value": { "success": true } })).into_response()
}

async fn e2e_pairing_exchange(
    State(st): State<Arc<E2eFakeCloud>>,
    Json(body): Json<Value>,
) -> Response {
    let tok = body.get("token").and_then(Value::as_str).unwrap_or("");
    if let Some(api_key) = st.pairing_tokens.lock().remove(tok) {
        Json(json!({ "apiKey": api_key })).into_response()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid pairing token" })),
        )
            .into_response()
    }
}

async fn e2e_streams_token(
    State(st): State<Arc<E2eFakeCloud>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    if !st.valid_tokens.lock().contains(bearer) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized" })),
        )
            .into_response();
    }
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1");
    let ws = body
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    Json(json!({
        "token": format!("streams_{ws}"),
        "gatewayBaseUrl": format!("http://{host}"),
        "expiresInSecs": 300
    }))
    .into_response()
}

async fn e2e_ds_get(
    State(st): State<Arc<E2eFakeCloud>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
) -> Response {
    st.ds_gets.lock().push(tail.clone());
    if tail.contains("rpc:req") {
        let matched_key = st
            .pending_rpc_requests
            .lock()
            .keys()
            .find(|k| tail.contains(k.as_str()))
            .cloned();
        if let Some(key) = matched_key
            && let Some(rpc_bytes) = st.pending_rpc_requests.lock().remove(&key)
        {
            return (
                StatusCode::OK,
                [("stream-next-offset", "1"), ("stream-up-to-date", "true")],
                rpc_bytes,
            )
                .into_response();
        }
        if query
            .as_deref()
            .is_some_and(|q| q.contains("live=long-poll"))
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
            return (
                StatusCode::NO_CONTENT,
                [("stream-next-offset", "1")],
                Vec::<u8>::new(),
            )
                .into_response();
        }
    }
    (
        StatusCode::OK,
        [("stream-next-offset", "0"), ("stream-up-to-date", "true")],
        Vec::<u8>::new(),
    )
        .into_response()
}

async fn e2e_ds_put() -> Response {
    (StatusCode::CREATED, Vec::<u8>::new()).into_response()
}

async fn e2e_ds_post(
    State(st): State<Arc<E2eFakeCloud>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
    body: axum::body::Bytes,
) -> Response {
    if query
        .as_deref()
        .is_some_and(|q| q.contains("ephemeral=presence"))
    {
        if st
            .presence_error_workspaces
            .lock()
            .iter()
            .any(|ws| tail.contains(ws.as_str()))
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                b"presence Server Error".to_vec(),
            )
                .into_response();
        }
        st.presence_posts.lock().push(tail);
    } else if tail.contains("rpc:res")
        && let Ok(parsed) = serde_json::from_slice::<Value>(&body)
    {
        st.rpc_responses.lock().push(parsed);
    }
    (StatusCode::NO_CONTENT, Vec::<u8>::new()).into_response()
}

fn lody_cmd_with_stdin(
    home: &Path,
    data_dir: &Path,
    locks_dir: &Path,
    base_url: &str,
    args: &[&str],
    stdin_payload: Option<&str>,
) -> std::process::Output {
    use std::io::Write as _;
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_lody"));
    cmd.env_clear()
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("USER", "lody-e2e")
        .env("PATH", "/usr/bin:/bin")
        .env("LODY_PLATFORM", "cloud")
        .env("LODY_DATA_DIR", data_dir)
        .env("LODY_LOCKS_DIR", locks_dir)
        .env("LODY_AUTH_URL", base_url)
        .env("LODY_AUTH_SITE_URL", base_url)
        .env("LODY_SERVER_URL", base_url)
        .env("LODY_MCP_HTTP_DISABLED", "1")
        .env("LODY_LOG_LEVEL", "debug")
        .args(args);
    if stdin_payload.is_some() {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn lody binary");
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(stdin_payload.unwrap_or("").as_bytes())
                .expect("write credential to stdin");
        }
        child.wait_with_output().expect("wait for lody binary")
    } else {
        cmd.output().expect("execute lody binary")
    }
}

fn lody_cmd(
    home: &Path,
    data_dir: &Path,
    locks_dir: &Path,
    base_url: &str,
    args: &[&str],
) -> std::process::Output {
    lody_cmd_with_stdin(home, data_dir, locks_dir, base_url, args, None)
}

fn assert_secrets_absent_in_logs_and_text(data_dir: &Path, texts: &[&str], secrets: &[&str]) {
    for secret in secrets {
        for text in texts {
            assert!(
                !text.contains(secret),
                "command/diagnostic output leaked secret"
            );
        }
        let log_dir = data_dir.join("logs");
        if let Ok(entries) = std::fs::read_dir(&log_dir) {
            for entry in entries.flatten() {
                if entry.path().is_file()
                    && let Ok(content) = std::fs::read_to_string(entry.path())
                {
                    assert!(
                        !content.contains(secret),
                        "log file {} leaked secret",
                        entry.path().display()
                    );
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_pair_failure_diagnosis_sibling_isolation_and_live_recovery_e2e() {
    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = "u_e2e_1".to_string();
    st.pairing_tokens.lock().insert(
        "lody_pair_initial_e2e".to_string(),
        "lody_api_key_e2e_1".to_string(),
    );
    st.valid_tokens
        .lock()
        .insert("lody_api_key_e2e_1".to_string());
    st.valid_tokens
        .lock()
        .insert("lody_api_key_e2e_rotated".to_string());
    *st.workspaces.lock() = vec!["ws_broken".to_string(), "ws_ok".to_string()];
    st.upsert_error_workspaces
        .lock()
        .insert("ws_broken".to_string());

    let app = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
        .route(
            "/api/cli/machine-pairing/exchange",
            post(e2e_pairing_exchange),
        )
        .route("/api/loro-streams/token", post(e2e_streams_token))
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    let base_url = format!("http://{addr}");

    let home = TempDirGuard::new("home");
    let data_dir = TempDirGuard::new("data");
    let locks_dir = TempDirGuard::new("locks");

    // 1. Standalone machine pairing login reading credential safely from stdin (`--auth-stdin`).
    let login_out = lody_cmd_with_stdin(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "login",
            "--auth-stdin",
            "--machine-name",
            "IsolatedBox",
            "--json",
        ],
        Some("lody_pair_initial_e2e\n"),
    );
    assert!(
        login_out.status.success(),
        "login failed: stdout={} stderr={}",
        String::from_utf8_lossy(&login_out.stdout),
        String::from_utf8_lossy(&login_out.stderr)
    );
    let login_json: Value =
        serde_json::from_slice(&login_out.stdout).expect("parse login --json output");
    assert_eq!(login_json["ok"], true);
    assert_eq!(login_json["authMethod"], "machine_pairing");
    assert_eq!(login_json["userId"], "u_e2e_1");
    let machine_id = login_json["machineId"]
        .as_str()
        .expect("machineId string")
        .to_string();
    assert!(!machine_id.is_empty());
    // Exercise the CLI on a real headless host. A present vault helper stays authoritative.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    {
        let run = |args: &[&str], input: Option<&str>| {
            lody_cmd_with_stdin(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                args,
                input,
            )
        };
        let save = run(
            &[
                "mcp",
                "auth",
                "token",
                "metrics",
                "--workspace",
                "ws_ok",
                "--url",
                "https://metrics.example.test/mcp",
            ],
            Some("mcp-private-synthetic\n"),
        );
        for bytes in [&save.stdout, &save.stderr] {
            assert!(!String::from_utf8_lossy(bytes).contains("mcp-private-synthetic"));
        }
        let dir = data_dir.path.join("auth/mcp");
        #[cfg(target_os = "linux")]
        let file_expected = std::fs::symlink_metadata("/usr/bin/secret-tool").is_err();
        #[cfg(target_os = "macos")]
        let file_expected = false;
        #[cfg(windows)]
        let file_expected = true;
        if file_expected {
            assert!(
                save.status.success(),
                "{}",
                String::from_utf8_lossy(&save.stderr)
            );
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            let logout = run(
                &["mcp", "auth", "logout", "metrics", "--workspace", "ws_ok"],
                None,
            );
            assert!(logout.status.success());
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        } else {
            assert!(!save.status.success());
            assert!(!dir.exists());
        }
    }

    // 2. Start isolated daemon foreground subprocess with fail-on-ws_broken + healthy ws_ok.
    let mut daemon_cmd = Command::new(env!("CARGO_BIN_EXE_lody"));
    daemon_cmd
        .env_clear()
        .env("HOME", &home.path)
        .env("USERPROFILE", &home.path)
        .env("USER", "lody-e2e")
        .env("PATH", "/usr/bin:/bin")
        .env("LODY_PLATFORM", "cloud")
        .env("LODY_DATA_DIR", &data_dir.path)
        .env("LODY_LOCKS_DIR", &locks_dir.path)
        .env("LODY_AUTH_URL", &base_url)
        .env("LODY_AUTH_SITE_URL", &base_url)
        .env("LODY_SERVER_URL", &base_url)
        .env("LODY_MCP_HTTP_DISABLED", "1")
        .env("LODY_LOG_LEVEL", "debug")
        .args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _daemon = ChildGuard {
        child: daemon_cmd.spawn().expect("spawn isolated daemon"),
    };

    // Wait for ws_ok to register & online and ws_broken to report machine_not_registered.
    let degraded_status: Value = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st_out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["status", "--json"],
            );
            if st_out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&st_out.stdout)
                && val.get("running") == Some(&Value::Bool(true))
                && let Some(ws_list) = val.pointer("/cloud/workspaces").and_then(Value::as_array)
                && ws_list.iter().any(|w| {
                    w["workspaceId"] == "ws_ok" && w["state"] == "registered" && w["online"] == true
                })
                && ws_list.iter().any(|w| {
                    w["workspaceId"] == "ws_broken"
                        && w["state"] == "not_registered"
                        && w["online"] == false
                })
            {
                break val;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for degraded registration status");

    assert_eq!(degraded_status["cloud"]["backendReachable"], true);
    assert_eq!(degraded_status["cloud"]["connectionState"], "degraded");
    let issues = degraded_status["issues"].as_array().expect("issues array");
    assert!(
        issues
            .iter()
            .any(|i| { i["code"] == "machine_not_registered" && i["workspaceId"] == "ws_broken" }),
        "expected machine_not_registered issue in status --json: {issues:?}"
    );
    assert!(
        st.registered
            .lock()
            .contains(&("ws_ok".to_string(), machine_id.clone()))
    );
    assert!(
        !st.registered
            .lock()
            .contains(&("ws_broken".to_string(), machine_id.clone())),
        "ws_broken must not be registered while upsert fails"
    );
    let pres_posts = st.presence_posts.lock().clone();
    assert!(pres_posts.iter().any(|p| p.contains("ws_ok")));
    assert!(!pres_posts.iter().any(|p| p.contains("ws_broken")));
    assert!(
        st.ds_gets.lock().iter().any(|p| p.contains("ws_broken")),
        "degraded ws_broken must continue streams sync even when unregistered"
    );

    // `doctor --daemon --json` must also clearly surface machine_not_registered vs online sibling.
    let doc_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["doctor", "--daemon", "--json"],
    );
    assert!(doc_out.status.success());
    let doc_json: Value = serde_json::from_slice(&doc_out.stdout).expect("doctor json");
    assert_eq!(doc_json["cloud"]["connectionState"], "degraded");
    assert!(
        doc_json["workspaces"]["warnings"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|w| {
                w["code"] == "machine_not_registered" && w["workspaceId"] == "ws_broken"
            })),
        "doctor warnings missing machine_not_registered: {}",
        doc_json["workspaces"]
    );

    // 3. Recover backend registration and re-authorize live via `lody login --auth - --json` (stdin),
    //    preserving the exact same machineId and triggering immediate recovery.
    st.upsert_error_workspaces.lock().remove("ws_broken");
    let relogin = lody_cmd_with_stdin(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "login",
            "--auth",
            "-",
            "--machine-name",
            "IsolatedBox",
            "--json",
        ],
        Some("lody_api_key_e2e_rotated\n"),
    );
    assert!(relogin.status.success());
    let relogin_json: Value = serde_json::from_slice(&relogin.stdout).expect("relogin json");
    assert_eq!(relogin_json["machineId"], machine_id);
    assert_eq!(relogin_json["notifiedLiveDaemon"], true);

    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st_out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["status", "--json"],
            );
            if st_out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&st_out.stdout)
                && val
                    .pointer("/cloud/connectionState")
                    .and_then(Value::as_str)
                    == Some("connected")
                && val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.len() == 2
                            && arr
                                .iter()
                                .all(|w| w["state"] == "registered" && w["online"] == true)
                    })
                && st
                    .presence_posts
                    .lock()
                    .iter()
                    .any(|p| p.contains("ws_broken"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for recovery");

    assert!(
        st.registered
            .lock()
            .contains(&("ws_broken".to_string(), machine_id.clone()))
    );
    assert!(
        st.presence_posts
            .lock()
            .iter()
            .any(|p| p.contains("ws_broken"))
    );

    let stop_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["daemon", "stop"],
    );
    assert!(stop_out.status.success());

    let login_stdout = String::from_utf8_lossy(&login_out.stdout);
    let login_stderr = String::from_utf8_lossy(&login_out.stderr);
    let relogin_stdout = String::from_utf8_lossy(&relogin.stdout);
    let relogin_stderr = String::from_utf8_lossy(&relogin.stderr);
    let doc_text = String::from_utf8_lossy(&doc_out.stdout);
    let status_text = degraded_status.to_string();
    assert_secrets_absent_in_logs_and_text(
        &data_dir.path,
        &[
            &login_stdout,
            &login_stderr,
            &relogin_stdout,
            &relogin_stderr,
            &doc_text,
            &status_text,
        ],
        &[
            "lody_pair_initial_e2e",
            "lody_api_key_e2e_1",
            "lody_api_key_e2e_rotated",
        ],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_start_preflight_allows_unreachable_or_slow_timeout_cold_start_and_rejects_invalid_auth()
 {
    let home = TempDirGuard::new("home");
    let data_dir = TempDirGuard::new("data");
    let locks_dir = TempDirGuard::new("locks");

    // Create a reachable server for stdin login, then test closed port, slow timeout (>3s), and rejection.
    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = "u_preflight".to_string();
    st.valid_tokens.lock().insert("lody_api_pre_1".to_string());
    *st.workspaces.lock() = vec!["ws_preflight".to_string()];

    let app = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
        .route("/api/loro-streams/token", post(e2e_streams_token))
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let shutdown = tokio::sync::oneshot::channel::<()>();
    let srv = axum::serve(listener, app).with_graceful_shutdown(async move {
        drop(shutdown.1.await);
    });
    let srv_handle = tokio::spawn(async move {
        drop(srv.await);
    });
    let base_url = format!("http://{addr}");

    let login_out = lody_cmd_with_stdin(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["login", "--auth-stdin", "--json"],
        Some("lody_api_pre_1\n"),
    );
    assert!(login_out.status.success());

    // 1. Closed-port unreachable backend -> preflight warns and proceeds with cold start.
    shutdown.0.send(()).expect("shutdown fake server");
    drop(srv_handle.await);

    let h1 = home.path.clone();
    let d1 = data_dir.path.clone();
    let l1 = locks_dir.path.clone();
    let u1 = base_url.clone();
    let preflight_offline =
        tokio::task::spawn_blocking(move || lody_cmd(&h1, &d1, &l1, &u1, &["daemon", "start"]))
            .await
            .unwrap();
    assert!(
        preflight_offline.status.success(),
        "network outage must NOT block daemon cold start; stderr={}",
        String::from_utf8_lossy(&preflight_offline.stderr)
    );
    let stderr_offline = String::from_utf8_lossy(&preflight_offline.stderr);
    assert!(
        stderr_offline.contains("Warning:") && stderr_offline.contains("Cannot reach Lody backend"),
        "expected warning on unreachable preflight, got: {stderr_offline}"
    );
    assert!(
        data_dir.path.join("credentials.json").exists(),
        "network outage must NOT wipe existing credentials.json"
    );
    let st_offline = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["status", "--json"],
    );
    assert!(st_offline.status.success());
    let st_offline_json: Value = serde_json::from_slice(&st_offline.stdout).unwrap();
    assert_eq!(st_offline_json["running"], true);
    assert!(
        lody_cmd(
            &home.path,
            &data_dir.path,
            &locks_dir.path,
            &base_url,
            &["daemon", "stop"],
        )
        .status
        .success()
    );

    // 2. Slow/hanging backend (10s delay > 3s preflight timeout) -> daemon start completes within
    //    timeout, warns cleanly, and starts without blocking cold start.
    st.validate_delay_ms.store(10_000, Ordering::SeqCst);
    let listener2 = TcpListener::bind(&addr)
        .await
        .unwrap_or(TcpListener::bind("127.0.0.1:0").await.expect("rebind"));
    let addr2 = listener2.local_addr().expect("addr2");
    let app2 = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
        .route("/api/loro-streams/token", post(e2e_streams_token))
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    tokio::spawn(async move {
        drop(axum::serve(listener2, app2).await);
    });
    let url2 = format!("http://{addr2}");

    let h2 = home.path.clone();
    let d2 = data_dir.path.clone();
    let l2 = locks_dir.path.clone();
    let u2 = url2.clone();
    let preflight_timeout = tokio::time::timeout(
        Duration::from_secs(6),
        tokio::task::spawn_blocking(move || lody_cmd(&h2, &d2, &l2, &u2, &["daemon", "start"])),
    )
    .await
    .expect("daemon start must bound slow preflight with 3s timeout")
    .unwrap();
    assert!(
        preflight_timeout.status.success(),
        "slow preflight timeout must NOT block daemon cold start; stderr={}",
        String::from_utf8_lossy(&preflight_timeout.stderr)
    );
    let stderr_timeout = String::from_utf8_lossy(&preflight_timeout.stderr);
    assert!(
        stderr_timeout.contains("Warning:") && stderr_timeout.contains("Cannot reach Lody backend"),
        "expected timeout warning, got: {stderr_timeout}"
    );
    assert!(
        lody_cmd(
            &home.path,
            &data_dir.path,
            &locks_dir.path,
            &url2,
            &["daemon", "stop"],
        )
        .status
        .success()
    );

    // 3. Explicitly rejected token on live server -> fail closed with clear error.
    st.validate_delay_ms.store(0, Ordering::SeqCst);
    st.valid_tokens.lock().clear();
    let h3 = home.path.clone();
    let d3 = data_dir.path.clone();
    let l3 = locks_dir.path.clone();
    let u3 = url2.clone();
    let preflight_rejected =
        tokio::task::spawn_blocking(move || lody_cmd(&h3, &d3, &l3, &u3, &["daemon", "start"]))
            .await
            .unwrap();
    assert!(!preflight_rejected.status.success());
    let stderr_rej = String::from_utf8_lossy(&preflight_rejected.stderr);
    assert!(
        stderr_rej.contains("Stored cloud credentials were rejected"),
        "expected credentials_rejected message, got: {stderr_rej}"
    );
    assert_secrets_absent_in_logs_and_text(
        &data_dir.path,
        &[&stderr_offline, &stderr_timeout, &stderr_rej],
        &["lody_api_pre_1"],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn doctor_never_reports_online_on_initial_presence_failure_marks_sustained_degraded_and_recovers()
 {
    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = "u_pres_e2e".to_string();
    st.valid_tokens
        .lock()
        .insert("lody_api_key_pres_e2e".to_string());
    *st.workspaces.lock() = vec!["ws_pres_e2e".to_string()];
    st.presence_error_workspaces
        .lock()
        .insert("ws_pres_e2e".to_string());

    let app = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
        .route("/api/loro-streams/token", post(e2e_streams_token))
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    let base_url = format!("http://{addr}");

    let home = TempDirGuard::new("home");
    let data_dir = TempDirGuard::new("data");
    let locks_dir = TempDirGuard::new("locks");

    let login_out = lody_cmd_with_stdin(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["login", "--auth-stdin", "--json"],
        Some("lody_api_key_pres_e2e\n"),
    );
    assert!(login_out.status.success());

    let mut daemon_cmd = Command::new(env!("CARGO_BIN_EXE_lody"));
    daemon_cmd
        .env_clear()
        .env("HOME", &home.path)
        .env("USERPROFILE", &home.path)
        .env("USER", "lody-e2e")
        .env("PATH", "/usr/bin:/bin")
        .env("LODY_PLATFORM", "cloud")
        .env("LODY_DATA_DIR", &data_dir.path)
        .env("LODY_LOCKS_DIR", &locks_dir.path)
        .env("LODY_AUTH_URL", &base_url)
        .env("LODY_AUTH_SITE_URL", &base_url)
        .env("LODY_SERVER_URL", &base_url)
        .env("LODY_MCP_HTTP_DISABLED", "1")
        .env("LODY_LOG_LEVEL", "debug")
        .args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _daemon = ChildGuard {
        child: daemon_cmd.spawn().expect("spawn isolated daemon"),
    };

    // Wait for registration to succeed while continuous presence POST failures stay >= 2 attempts.
    let doc_degraded: Value = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["doctor", "--daemon", "--json"],
            );
            if out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&out.stdout)
                && let Some(ws) = val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.iter().find(|w| w["workspaceId"] == "ws_pres_e2e"))
                && ws["state"] == "registered"
                && ws["attempt"].as_u64().unwrap_or(0) >= 2
            {
                break val;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for degraded presence doctor report");

    assert_eq!(doc_degraded["cloud"]["backendReachable"], true);
    assert_eq!(doc_degraded["cloud"]["connectionState"], "degraded");
    let ws_diag = &doc_degraded["cloud"]["workspaces"][0];
    assert_eq!(ws_diag["state"], "registered");
    assert_eq!(ws_diag["online"], false);
    assert_eq!(ws_diag["errorCode"], "presence_publish_failed");
    assert!(
        doc_degraded["workspaces"]["warnings"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|w| {
                w["code"] == "presence_publish_failed" && w["workspaceId"] == "ws_pres_e2e"
            })),
        "doctor warnings missing presence_publish_failed: {}",
        doc_degraded["workspaces"]
    );

    let doc_human = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["doctor", "--daemon"],
    );
    assert!(doc_human.status.success());
    let human_stdout = String::from_utf8_lossy(&doc_human.stdout);
    assert!(
        human_stdout.contains("Cloud: state=degraded")
            && human_stdout.contains("ws_pres_e2e: state=registered online=false"),
        "doctor text output must not show online while presence fails: {human_stdout}"
    );
    assert!(
        st.presence_posts.lock().is_empty(),
        "failed presence endpoint must not have succeeded yet"
    );

    // Clear presence error and let background heartbeat retry recover automatically.
    st.presence_error_workspaces.lock().remove("ws_pres_e2e");
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["doctor", "--daemon", "--json"],
            );
            if out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&out.stdout)
                && val
                    .pointer("/cloud/connectionState")
                    .and_then(Value::as_str)
                    == Some("connected")
                && let Some(ws) = val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.iter().find(|w| w["workspaceId"] == "ws_pres_e2e"))
                && ws["state"] == "registered"
                && ws["online"] == true
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for automatic heartbeat recovery in doctor");

    assert!(
        st.presence_posts
            .lock()
            .iter()
            .any(|p| p.contains("ws_pres_e2e"))
    );
    assert!(
        lody_cmd(
            &home.path,
            &data_dir.path,
            &locks_dir.path,
            &base_url,
            &["daemon", "stop"],
        )
        .status
        .success()
    );
    assert_secrets_absent_in_logs_and_text(
        &data_dir.path,
        &[&human_stdout],
        &["lody_api_key_pres_e2e"],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dual_domain_site_auth_and_convex_registration_with_selfhost_compatibility_e2e() {
    use std::io::Write as _;

    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = "u_dual_e2e".to_string();
    st.pairing_tokens.lock().insert(
        "lody_pair_dual_e2e".to_string(),
        "lody_api_key_dual_e2e".to_string(),
    );
    st.valid_tokens
        .lock()
        .insert("lody_api_key_dual_e2e".to_string());
    *st.workspaces.lock() = vec!["ws_dual_live".to_string(), "ws_dual_unreg".to_string()];
    st.upsert_error_workspaces
        .lock()
        .insert("ws_dual_unreg".to_string());

    let site_requests: Arc<parking_lot::Mutex<Vec<String>>> =
        Arc::new(parking_lot::Mutex::new(Vec::new()));
    let convex_requests: Arc<parking_lot::Mutex<Vec<String>>> =
        Arc::new(parking_lot::Mutex::new(Vec::new()));

    // 1. Convex server: hosts catalog/registration/canUse & DS; rejects validateCliToken with 500!
    let cvx_st_q = Arc::clone(&st);
    let cvx_reqs_q = Arc::clone(&convex_requests);
    let cvx_st_m = Arc::clone(&st);
    let cvx_reqs_m = Arc::clone(&convex_requests);
    let convex_app = Router::new()
        .route(
            "/api/query",
            post(move |Json(body): Json<Value>| {
                let st = Arc::clone(&cvx_st_q);
                let reqs = Arc::clone(&cvx_reqs_q);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    reqs.lock().push(path.to_string());
                    if path == "deviceAuth:validateCliToken" {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "status": "error", "errorMessage": "Server Error" })),
                        )
                            .into_response();
                    }
                    e2e_query(State(st), Json(body)).await
                }
            }),
        )
        .route(
            "/api/mutation",
            post(move |Json(body): Json<Value>| {
                let st = Arc::clone(&cvx_st_m);
                let reqs = Arc::clone(&cvx_reqs_m);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    reqs.lock().push(path.to_string());
                    e2e_mutation(State(st), Json(body)).await
                }
            }),
        )
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    let convex_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind convex");
    let convex_url = format!("http://{}", convex_listener.local_addr().unwrap());
    tokio::spawn(async move {
        drop(axum::serve(convex_listener, convex_app).await);
    });

    // 2. Site server: hosts /api/cli/machine-pairing/exchange, site /api/query (top-level validateCliToken),
    //    and /api/loro-streams/token (returning convex_url as DS gatewayBaseUrl); rejects catalog/registration!
    let site_st_p = Arc::clone(&st);
    let site_reqs_p = Arc::clone(&site_requests);
    let site_st_q = Arc::clone(&st);
    let site_reqs_q = Arc::clone(&site_requests);
    let site_st_s = Arc::clone(&st);
    let site_reqs_s = Arc::clone(&site_requests);
    let ds_gateway = convex_url.clone();
    let site_app = Router::new()
        .route(
            "/api/cli/machine-pairing/exchange",
            post(move |Json(body): Json<Value>| {
                let st = Arc::clone(&site_st_p);
                let reqs = Arc::clone(&site_reqs_p);
                async move {
                    reqs.lock().push("pairing_exchange".to_string());
                    e2e_pairing_exchange(State(st), Json(body)).await
                }
            }),
        )
        .route(
            "/api/query",
            post(move |Json(body): Json<Value>| {
                let st = Arc::clone(&site_st_q);
                let reqs = Arc::clone(&site_reqs_q);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    reqs.lock().push(path.to_string());
                    if path != "deviceAuth:validateCliToken" {
                        return (StatusCode::NOT_FOUND, "convex rpc hit site_url").into_response();
                    }
                    assert!(
                        body.get("format").is_none(),
                        "site validateCliToken must omit format: {body}"
                    );
                    let tok = body
                        .pointer("/args/token")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if st.valid_tokens.lock().contains(tok) {
                        Json(json!({
                            "valid": true,
                            "userId": "u_dual_e2e",
                            "user": {
                                "id": "u_dual_e2e",
                                "email": "dual@lody.test",
                                "name": "Dual Domain User"
                            }
                        }))
                        .into_response()
                    } else {
                        Json(json!({
                            "valid": false,
                            "reason": "revoked_at_site"
                        }))
                        .into_response()
                    }
                }
            }),
        )
        .route(
            "/api/loro-streams/token",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let st = Arc::clone(&site_st_s);
                let reqs = Arc::clone(&site_reqs_s);
                let gw = ds_gateway.clone();
                async move {
                    reqs.lock().push("streams_token".to_string());
                    let bearer = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.strip_prefix("Bearer "))
                        .unwrap_or("");
                    if !st.valid_tokens.lock().contains(bearer) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "unauthorized" })),
                        )
                            .into_response();
                    }
                    let ws = body
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    Json(json!({
                        "token": format!("streams_{ws}"),
                        "gatewayBaseUrl": gw,
                        "expiresIn": 300
                    }))
                    .into_response()
                }
            }),
        );
    let site_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind site");
    let site_url = format!("http://{}", site_listener.local_addr().unwrap());
    tokio::spawn(async move {
        drop(axum::serve(site_listener, site_app).await);
    });

    let home = TempDirGuard::new("home-dual");
    let data_dir = TempDirGuard::new("data-dual");
    let locks_dir = TempDirGuard::new("locks-dual");

    let run_dual = |args: &[&str], stdin_payload: Option<&str>| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_lody"));
        cmd.env_clear()
            .env("HOME", &home.path)
            .env("USERPROFILE", &home.path)
            .env("USER", "lody-e2e")
            .env("PATH", "/usr/bin:/bin")
            .env("LODY_PLATFORM", "cloud")
            .env("LODY_DATA_DIR", &data_dir.path)
            .env("LODY_LOCKS_DIR", &locks_dir.path)
            .env("LODY_AUTH_SITE_URL", &site_url)
            .env("LODY_AUTH_URL", &convex_url)
            .env("LODY_SERVER_URL", &convex_url)
            .env("LODY_MCP_HTTP_DISABLED", "1")
            .env("LODY_LOG_LEVEL", "debug")
            .args(args);
        if let Some(payload) = stdin_payload {
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut child = cmd.spawn().expect("spawn dual lody");
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(payload.as_bytes()).expect("write stdin");
            }
            child.wait_with_output().expect("wait dual lody")
        } else {
            cmd.output().expect("run dual lody")
        }
    };

    // 3. Pair & validate across site_url; verify user/machine saved accurately in credentials.json.
    let login_out = run_dual(
        &[
            "login",
            "--auth-stdin",
            "--machine-name",
            "DualBox",
            "--json",
        ],
        Some("lody_pair_dual_e2e\n"),
    );
    assert!(
        login_out.status.success(),
        "dual login failed: {}",
        String::from_utf8_lossy(&login_out.stderr)
    );
    let login_json: Value = serde_json::from_slice(&login_out.stdout).expect("dual login json");
    assert_eq!(login_json["userId"], "u_dual_e2e");
    let machine_id = login_json["machineId"].as_str().unwrap().to_string();

    let creds: Value = serde_json::from_str(
        &std::fs::read_to_string(data_dir.path.join("credentials.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(creds["user"]["id"], "u_dual_e2e");
    assert_eq!(creds["user"]["email"], "dual@lody.test");
    assert_eq!(creds["user"]["name"], "Dual Domain User");
    assert_eq!(creds["machine"]["machineId"], machine_id);
    assert_eq!(creds["machine"]["machineName"], "DualBox");

    // 4. Start daemon (`daemon start` preflights site_url!), inspect degraded registration vs online sibling.
    let start_out = run_dual(&["daemon", "start"], None);
    assert!(
        start_out.status.success(),
        "dual daemon start failed: {}",
        String::from_utf8_lossy(&start_out.stderr)
    );

    let doc_degraded: Value = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let out = run_dual(&["doctor", "--daemon", "--json"], None);
            if out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&out.stdout)
                && let Some(ws_list) = val.pointer("/cloud/workspaces").and_then(Value::as_array)
                && ws_list.iter().any(|w| {
                    w["workspaceId"] == "ws_dual_live"
                        && w["state"] == "registered"
                        && w["online"] == true
                })
                && ws_list.iter().any(|w| {
                    w["workspaceId"] == "ws_dual_unreg"
                        && w["state"] == "not_registered"
                        && w["online"] == false
                })
            {
                break val;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for dual-domain doctor diagnostics");
    assert_eq!(doc_degraded["cloud"]["connectionState"], "degraded");

    // Clear ws_dual_unreg error on convex_url and recover cleanly.
    st.upsert_error_workspaces.lock().remove("ws_dual_unreg");
    let reauth = run_dual(
        &[
            "login",
            "--auth",
            "-",
            "--machine-name",
            "DualBox",
            "--json",
        ],
        Some("lody_api_key_dual_e2e\n"),
    );
    assert!(reauth.status.success());
    let reauth_json: Value = serde_json::from_slice(&reauth.stdout).unwrap();
    assert_eq!(reauth_json["machineId"], machine_id);

    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let out = run_dual(&["status", "--json"], None);
            if out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&out.stdout)
                && val
                    .pointer("/cloud/connectionState")
                    .and_then(Value::as_str)
                    == Some("connected")
                && val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.len() == 2
                            && arr
                                .iter()
                                .all(|w| w["state"] == "registered" && w["online"] == true)
                    })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for dual-domain recovery");

    assert!(run_dual(&["daemon", "stop"], None).status.success());

    // Confirm domain separation: validateCliToken ONLY hit site_url, workspace/machine RPC ONLY hit convex_url.
    assert!(
        site_requests
            .lock()
            .iter()
            .any(|p| p == "deviceAuth:validateCliToken")
    );
    assert!(
        !convex_requests
            .lock()
            .iter()
            .any(|p| p == "deviceAuth:validateCliToken")
    );
    assert!(
        convex_requests
            .lock()
            .iter()
            .any(|p| p == "machines:upsertMachineRegistrationFromCliToken")
    );

    // 5. Revoke on site_url -> readable rejection diagnostic, no secret leak.
    st.valid_tokens.lock().clear();
    let rej_out = run_dual(&["daemon", "start"], None);
    assert!(!rej_out.status.success());
    let rej_err = String::from_utf8_lossy(&rej_out.stderr);
    assert!(
        rej_err.contains("Stored cloud credentials were rejected")
            && rej_err.contains("revoked_at_site"),
        "expected readable site rejection diagnostic, got: {rej_err}"
    );
    assert_secrets_absent_in_logs_and_text(
        &data_dir.path,
        &[&rej_err],
        &["lody_pair_dual_e2e", "lody_api_key_dual_e2e"],
    );

    // 6. Self-hosted single-origin `--server` compatibility (discovery + Convex envelope validateCliToken).
    let self_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind selfhost");
    let self_url = format!("http://{}", self_listener.local_addr().unwrap());
    let self_origin = self_url.clone();
    let self_app = Router::new()
        .route(
            "/.well-known/lody-configuration",
            get(move || {
                let origin = self_origin.clone();
                async move {
                    Json(json!({
                        "schemaVersion": 1,
                        "instanceId": "selfhost-e2e",
                        "controlApiUrl": origin,
                        "authIssuerUrl": origin,
                        "siteOrigin": origin,
                        "capabilities": { "features": { "capabilities": ["cloudSync"] } }
                    }))
                }
            }),
        )
        .route(
            "/api/query",
            post(|Json(body): Json<Value>| async move {
                let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                let tok = body
                    .pointer("/args/token")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if path == "deviceAuth:validateCliToken" && tok == "lody_self_api_key_1" {
                    Json(json!({
                        "status": "success",
                        "value": {
                            "valid": true,
                            "userId": "u_self_e2e",
                            "user": {
                                "id": "u_self_e2e",
                                "email": "self@lody.test",
                                "name": "Self User"
                            }
                        }
                    }))
                    .into_response()
                } else {
                    Json(json!({ "valid": false, "reason": "invalid_selfhost" })).into_response()
                }
            }),
        );
    tokio::spawn(async move {
        drop(axum::serve(self_listener, self_app).await);
    });

    let self_home = TempDirGuard::new("home-self");
    let self_data = TempDirGuard::new("data-self");
    let self_locks = TempDirGuard::new("locks-self");
    let mut self_cmd = Command::new(env!("CARGO_BIN_EXE_lody"));
    self_cmd
        .env_clear()
        .env("HOME", &self_home.path)
        .env("USERPROFILE", &self_home.path)
        .env("USER", "lody-e2e")
        .env("PATH", "/usr/bin:/bin")
        .env("LODY_DATA_DIR", &self_data.path)
        .env("LODY_LOCKS_DIR", &self_locks.path)
        .env("LODY_MCP_HTTP_DISABLED", "1")
        .args([
            "login",
            "--server",
            &self_url,
            "--auth-stdin",
            "--machine-name",
            "SelfBox",
            "--json",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = self_cmd.spawn().expect("spawn selfhost login");
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(b"lody_self_api_key_1\n")
            .expect("write selfhost stdin");
    }
    let self_out = child.wait_with_output().expect("wait selfhost login");
    assert!(
        self_out.status.success(),
        "selfhost login failed: {}",
        String::from_utf8_lossy(&self_out.stderr)
    );
    let self_json: Value = serde_json::from_slice(&self_out.stdout).expect("selfhost login json");
    assert_eq!(self_json["userId"], "u_self_e2e");
}

struct DaemonStopGuard {
    home: PathBuf,
    data_dir: PathBuf,
    locks_dir: PathBuf,
    base_url: String,
    active: bool,
}

impl Drop for DaemonStopGuard {
    fn drop(&mut self) {
        if self.active {
            drop(lody_cmd(
                &self.home,
                &self.data_dir,
                &self.locks_dir,
                &self.base_url,
                &["daemon", "stop"],
            ));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_unbound_credential_500_recovers_via_same_machine_id_pairing_preserving_projects_agents_and_remote_rpc()
 {
    let home = TempDirGuard::new("home-repro");
    let data_dir = TempDirGuard::new("data-repro");
    let locks_dir = TempDirGuard::new("locks-repro");
    let project_dir = TempDirGuard::new("project-repro");

    let old_token = "lody_old_unbound_key_1";
    let pairing_token = "lody_pair_repro_live";
    let new_token = "lody_api_key_repro_new";
    let user_id = "u_repro_dual_ws";
    let initial_machine_id = "01955555-5555-7555-8555-555555555555";

    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = user_id.to_string();
    st.valid_tokens.lock().insert(old_token.to_string());
    st.upsert_error_tokens.lock().insert(old_token.to_string());
    *st.workspaces.lock() = vec!["ws_alpha".to_string(), "ws_beta".to_string()];

    let app = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
        .route(
            "/api/cli/machine-pairing/exchange",
            post(e2e_pairing_exchange),
        )
        .route("/api/loro-streams/token", post(e2e_streams_token))
        .route(
            "/ds/{*tail}",
            get(e2e_ds_get).put(e2e_ds_put).post(e2e_ds_post),
        )
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    let base_url = format!("http://{addr}");

    // 1. Restore fixed machineId + pre-existing ordinary-cloud credential.
    let restore_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["machine", "restore-id", initial_machine_id, "--json"],
    );
    assert!(
        restore_out.status.success(),
        "machine restore-id failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );
    std::fs::write(
        data_dir.path.join("credentials.json"),
        serde_json::to_vec(&json!({
            "version": 3,
            "token": old_token,
            "user": { "id": user_id },
            "machine": { "machineId": initial_machine_id, "machineName": "RealBox" }
        }))
        .expect("serialize old credentials"),
    )
    .expect("write old credentials");

    // 2. Start daemon with the old credential.
    let start_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["daemon", "start"],
    );
    assert!(
        start_out.status.success(),
        "daemon start failed: {}",
        String::from_utf8_lossy(&start_out.stderr)
    );
    let mut daemon_guard = DaemonStopGuard {
        home: home.path.clone(),
        data_dir: data_dir.path.clone(),
        locks_dir: locks_dir.path.clone(),
        base_url: base_url.clone(),
        active: true,
    };

    // 3. Observe exact reproduction of the real-machine failure:
    // validateCliToken passes, upsert returns 500, canUse returns machine_not_registered, online == false,
    // and zero presence heartbeats are emitted.
    let mut broken_status = Value::Null;
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st_out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["status", "--json"],
            );
            if st_out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&st_out.stdout)
                && val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.len() == 2
                            && arr
                                .iter()
                                .all(|w| w["state"] == "not_registered" && w["online"] == false)
                    })
            {
                broken_status = val;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for dual-workspace not_registered diagnostics");
    assert!(
        st.presence_posts.lock().is_empty(),
        "unregistered workspaces must never post online presence: {:?}",
        *st.presence_posts.lock()
    );
    assert_eq!(broken_status["machineId"], initial_machine_id);

    // Seed an existing local project and an existing custom Agent BEFORE recovery to prove
    // safe re-pairing preserves both projects and agents on the same machineId.
    let proj_str = project_dir.path.to_str().expect("project utf8 path");
    let add_proj_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "project",
            "add",
            "--workspace",
            "ws_alpha",
            proj_str,
            "--json",
        ],
    );
    assert!(
        add_proj_out.status.success(),
        "project add failed: {}",
        String::from_utf8_lossy(&add_proj_out.stderr)
    );
    let add_proj_json: Value = serde_json::from_slice(&add_proj_out.stdout).expect("project json");
    assert_eq!(add_proj_json["ok"], true);
    let saved_project_id = add_proj_json["result"]["localProjectId"]
        .as_str()
        .expect("localProjectId")
        .to_string();

    let meta_before = lody_entry::probe_live_daemon(&data_dir.path).expect("probe live daemon");
    let (save_agent_code, save_agent_body) = lody_entry::send_unix_http(
        Path::new(&meta_before.control_socket_path),
        "POST",
        "/machine-rpc",
        meta_before.token.as_deref(),
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": initial_machine_id,
            "workspaceId": "ws_alpha",
            "params": {
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000201",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-repro-agent",
                    "machineId": initial_machine_id,
                    "name": "Existing Custom Agent",
                    "description": "Must survive re-pairing",
                    "cliType": "custom",
                    "agentType": "custom-repro-test",
                    "customAcp": { "command": "/opt/synthetic/repro-acp", "args": ["--stdio"] },
                    "env": {}
                }
            }
        })),
    )
    .expect("save agent config over unix http");
    assert_eq!(save_agent_code, 200, "{save_agent_body}");
    let save_agent_json: Value =
        serde_json::from_str(&save_agent_body).expect("save agent response json");
    assert_eq!(save_agent_json["result"]["outcome"]["ok"], true);
    assert_eq!(save_agent_json["result"]["outcome"]["revision"], 1);

    let broken_doctor_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["doctor", "--daemon", "--json"],
    );
    assert!(broken_doctor_out.status.success());
    let broken_doctor: Value =
        serde_json::from_slice(&broken_doctor_out.stdout).expect("doctor json");
    let broken_doctor_text = broken_doctor.to_string();
    assert!(
        broken_doctor_text.contains("machine_not_registered"),
        "doctor should surface machine_not_registered: {broken_doctor_text}"
    );

    // 4. Operator mints a new pairing token on web/Cloud and runs `lody login --auth-stdin --json`
    // WITHOUT touching machineId or restarting the daemon; fake cloud revokes old_token.
    st.valid_tokens.lock().remove(old_token);
    st.valid_tokens.lock().insert(new_token.to_string());
    st.pairing_tokens
        .lock()
        .insert(pairing_token.to_string(), new_token.to_string());

    let relogin_out = lody_cmd_with_stdin(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "login",
            "--auth-stdin",
            "--machine-name",
            "RealBox",
            "--json",
        ],
        Some(&format!("{pairing_token}\n")),
    );
    assert!(
        relogin_out.status.success(),
        "relogin failed: {}",
        String::from_utf8_lossy(&relogin_out.stderr)
    );
    let relogin_json: Value = serde_json::from_slice(&relogin_out.stdout).expect("relogin json");
    assert_eq!(relogin_json["machineId"], initial_machine_id);
    assert_eq!(relogin_json["notifiedLiveDaemon"], true);

    // 5. Wait for BOTH workspaces to recover online presence with the exact same machineId.
    let mut recovered_status = Value::Null;
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let st_out = lody_cmd(
                &home.path,
                &data_dir.path,
                &locks_dir.path,
                &base_url,
                &["status", "--json"],
            );
            let posts = st.presence_posts.lock().clone();
            if st_out.status.success()
                && let Ok(val) = serde_json::from_slice::<Value>(&st_out.stdout)
                && val
                    .pointer("/cloud/connectionState")
                    .and_then(Value::as_str)
                    == Some("connected")
                && val
                    .pointer("/cloud/workspaces")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.len() == 2
                            && arr
                                .iter()
                                .all(|w| w["state"] == "registered" && w["online"] == true)
                    })
                && posts.iter().any(|p| p.contains("ws_alpha"))
                && posts.iter().any(|p| p.contains("ws_beta"))
            {
                recovered_status = val;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("timed out waiting for dual-workspace registration + presence recovery");
    assert_eq!(recovered_status["machineId"], initial_machine_id);
    assert!(
        st.registered
            .lock()
            .contains(&("ws_alpha".to_string(), initial_machine_id.to_string()))
    );
    assert!(
        st.registered
            .lock()
            .contains(&("ws_beta".to_string(), initial_machine_id.to_string()))
    );

    // 6. Execute real remote RPCs (`machine/status`) over Loro Streams in both recovered workspaces.
    let now_ms =
        lody_ports::ClockPort::now_epoch_ms(&lody_runtime::SystemClock::default()).as_u64();
    for ws in ["ws_alpha", "ws_beta"] {
        let req_id = format!("rpc-repro-{ws}");
        let req_bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "rpcVersion": "1",
            "id": req_id,
            "method": "machine/status",
            "workspaceId": ws,
            "machineId": initial_machine_id,
            "expiresAt": now_ms + 60_000,
            "replyTo": format!("{ws}:rpc:res")
        }))
        .expect("serialize rpc req");
        st.pending_rpc_requests
            .lock()
            .insert(format!("{ws}:rpc:req:{initial_machine_id}"), req_bytes);
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let both_ok = {
                let resps = st.rpc_responses.lock();
                let alpha_ok = resps.iter().any(|v| {
                    v["id"] == "rpc-repro-ws_alpha"
                        && v["result"]["success"] == true
                        && v["result"]["machineId"] == initial_machine_id
                });
                let beta_ok = resps.iter().any(|v| {
                    v["id"] == "rpc-repro-ws_beta"
                        && v["result"]["success"] == true
                        && v["result"]["machineId"] == initial_machine_id
                });
                alpha_ok && beta_ok
            };
            if both_ok {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("timed out waiting for remote machine/status RPC responses on both workspaces");

    // 7. Verify existing local project & existing saved agent survived intact with same machineId.
    let list_proj_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["project", "list", "--workspace", "ws_alpha", "--json"],
    );
    assert!(
        list_proj_out.status.success(),
        "project list failed: {}",
        String::from_utf8_lossy(&list_proj_out.stderr)
    );
    let list_proj_json: Value =
        serde_json::from_slice(&list_proj_out.stdout).expect("project list json");
    let projects_arr = list_proj_json
        .pointer("/result/workspaces/0/projects")
        .and_then(Value::as_array)
        .expect("projects array under result.workspaces[0].projects");
    assert!(
        projects_arr
            .iter()
            .any(|p| p["localProjectId"] == saved_project_id),
        "saved project missing after recovery: {list_proj_json}"
    );

    let meta_after =
        lody_entry::probe_live_daemon(&data_dir.path).expect("probe live daemon after");
    let (list_agent_code, list_agent_body) = lody_entry::send_unix_http(
        Path::new(&meta_after.control_socket_path),
        "POST",
        "/machine-rpc",
        meta_after.token.as_deref(),
        Some(&json!({
            "method": "machine/agent-config",
            "machineId": initial_machine_id,
            "workspaceId": "ws_alpha",
            "params": { "action": "list" }
        })),
    )
    .expect("list agent configs after recovery");
    assert_eq!(list_agent_code, 200, "{list_agent_body}");
    let list_agent_json: Value = serde_json::from_str(&list_agent_body).expect("agent list json");
    let configs = list_agent_json["result"]["outcome"]["configs"]
        .as_array()
        .expect("agent configs array");
    assert!(
        configs
            .iter()
            .any(|c| c["id"] == "cfg-repro-agent" && c["revision"] == 1),
        "saved agent missing after recovery: {list_agent_json}"
    );

    let stop_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["daemon", "stop"],
    );
    assert!(stop_out.status.success());
    daemon_guard.active = false;

    let relogin_stdout = String::from_utf8_lossy(&relogin_out.stdout);
    let relogin_stderr = String::from_utf8_lossy(&relogin_out.stderr);
    let doctor_text = broken_doctor.to_string();
    let broken_status_text = broken_status.to_string();
    let recovered_status_text = recovered_status.to_string();
    assert_secrets_absent_in_logs_and_text(
        &data_dir.path,
        &[
            &relogin_stdout,
            &relogin_stderr,
            &doctor_text,
            &broken_status_text,
            &recovered_status_text,
            &list_agent_body,
        ],
        &[old_token, pairing_token, new_token],
    );
}
