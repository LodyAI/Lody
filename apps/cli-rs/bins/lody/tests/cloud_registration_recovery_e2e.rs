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
    registered: parking_lot::Mutex<BTreeSet<(String, String)>>,
    presence_posts: parking_lot::Mutex<Vec<String>>,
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
        if st.valid_tokens.lock().contains(tok) {
            let uid = st.user_id.lock().clone();
            return Json(json!({
                "status": "success",
                "value": {
                    "valid": true,
                    "userId": uid,
                    "user": { "id": uid, "email": "e2e@lody.test", "name": "E2E User" }
                }
            }))
            .into_response();
        }
        return Json(json!({
            "status": "success",
            "value": { "valid": false, "reason": "invalid_token" }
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
        if st.upsert_error_workspaces.lock().contains(&ws) {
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

async fn e2e_ds_get(AxumPath(_tail): AxumPath<String>) -> Response {
    (
        StatusCode::OK,
        [("stream-next-offset", "0"), ("stream-up-to-date", "true")],
        Vec::<u8>::new(),
    )
        .into_response()
}

async fn e2e_ds_post(
    State(st): State<Arc<E2eFakeCloud>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
) -> Response {
    if query
        .as_deref()
        .is_some_and(|q| q.contains("ephemeral=presence"))
    {
        st.presence_posts.lock().push(tail);
    }
    (StatusCode::NO_CONTENT, Vec::<u8>::new()).into_response()
}

fn lody_cmd(
    home: &Path,
    data_dir: &Path,
    locks_dir: &Path,
    base_url: &str,
    args: &[&str],
) -> std::process::Output {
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
        .args(args);
    cmd.output().expect("execute lody binary")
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
        .route("/ds/{*tail}", get(e2e_ds_get).post(e2e_ds_post))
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

    // 1. Standalone machine pairing login (`lody login --auth lody_pair_... --machine-name ... --json`).
    let login_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "login",
            "--auth",
            "lody_pair_initial_e2e",
            "--machine-name",
            "IsolatedBox",
            "--json",
        ],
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

    // 3. Recover backend registration and re-authorize live via `lody login --auth ... --json`,
    //    preserving the exact same machineId and triggering immediate recovery.
    st.upsert_error_workspaces.lock().remove("ws_broken");
    let relogin = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &[
            "login",
            "--auth",
            "lody_api_key_e2e_rotated",
            "--machine-name",
            "IsolatedBox",
            "--json",
        ],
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

    let doc_text = String::from_utf8_lossy(&doc_out.stdout);
    let status_text = degraded_status.to_string();
    for secret in [
        "lody_pair_initial_e2e",
        "lody_api_key_e2e_1",
        "lody_api_key_e2e_rotated",
    ] {
        assert!(!doc_text.contains(secret), "doctor output leaked secret");
        assert!(!status_text.contains(secret), "status output leaked secret");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_start_preflight_distinguishes_unreachable_backend_from_rejected_auth() {
    let home = TempDirGuard::new("home");
    let data_dir = TempDirGuard::new("data");
    let locks_dir = TempDirGuard::new("locks");

    // Create a reachable server just for initial login, then shut it down to test network outage.
    let st = Arc::new(E2eFakeCloud::default());
    *st.user_id.lock() = "u_preflight".to_string();
    st.valid_tokens.lock().insert("lody_api_pre_1".to_string());
    *st.workspaces.lock() = vec!["ws_preflight".to_string()];

    let app = Router::new()
        .route("/api/query", post(e2e_query))
        .route("/api/mutation", post(e2e_mutation))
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

    let login_out = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["login", "--auth", "lody_api_pre_1", "--json"],
    );
    assert!(login_out.status.success());

    // Stop server -> simulate genuine network/backend unreachable.
    shutdown.0.send(()).expect("shutdown fake server");
    drop(srv_handle.await);

    let preflight_offline = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &base_url,
        &["daemon", "start"],
    );
    assert!(!preflight_offline.status.success());
    let stderr = String::from_utf8_lossy(&preflight_offline.stderr);
    assert!(
        stderr.contains("Cannot reach Lody backend"),
        "expected network unreachable error, got: {stderr}"
    );
    assert!(
        data_dir.path.join("credentials.json").exists(),
        "network outage must NOT wipe existing credentials.json"
    );

    // Explicitly rejected token on live server -> clear credentials_rejected message.
    let listener2 = TcpListener::bind(&addr)
        .await
        .unwrap_or(TcpListener::bind("127.0.0.1:0").await.expect("rebind"));
    let addr2 = listener2.local_addr().expect("addr2");
    st.valid_tokens.lock().clear();
    let app2 = Router::new()
        .route("/api/query", post(e2e_query))
        .with_state(Arc::clone(&st));
    tokio::spawn(async move {
        drop(axum::serve(listener2, app2).await);
    });
    let url2 = format!("http://{addr2}");
    let preflight_rejected = lody_cmd(
        &home.path,
        &data_dir.path,
        &locks_dir.path,
        &url2,
        &["daemon", "start"],
    );
    assert!(!preflight_rejected.status.success());
    let stderr2 = String::from_utf8_lossy(&preflight_rejected.stderr);
    assert!(
        stderr2.contains("Stored cloud credentials were rejected"),
        "expected credentials_rejected message, got: {stderr2}"
    );
}
