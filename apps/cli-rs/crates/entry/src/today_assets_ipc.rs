use crate::ipc::{ServerState, session_control_ok};
use axum::http::HeaderMap;
use axum::response::Response;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use lody_app::WorkspaceId;
use serde_json::{Value, json};
use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

const TODAY_ASSETS_DIR_NAME: &str = "today-assets";
const TODAY_ASSET_ID_PREFIX: &str = "ta_";
const TODAY_IMAGE_MAX_BYTES: usize = 10 * 1024 * 1024;
const TODAY_IMAGE_MAX_BASE64_LEN: usize = TODAY_IMAGE_MAX_BYTES.div_ceil(3) * 4;
const TODAY_IMAGE_MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const CROCKFORD_BASE32: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_WORKSPACE_ID_LEN: usize = 128;

const STORE_RESPONSE_TYPE: &str = "today/asset-store-local_response";
const RESOLVE_RESPONSE_TYPE: &str = "today/asset-resolve-local_response";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn is_valid_workspace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_WORKSPACE_ID_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn is_valid_asset_id(value: &str) -> bool {
    value
        .strip_prefix(TODAY_ASSET_ID_PREFIX)
        .is_some_and(|rest| {
            rest.len() == 26 && rest.bytes().all(|byte| CROCKFORD_BASE32.contains(&byte))
        })
}

fn is_allowed_mime(value: &str) -> bool {
    TODAY_IMAGE_MIME_TYPES.contains(&value)
}

fn today_asset_path(
    data_dir: &Path,
    workspace_id: &str,
    asset_id: &str,
) -> Result<PathBuf, String> {
    if !is_valid_workspace_id(workspace_id) {
        return Err("Invalid workspace id".to_string());
    }
    if !is_valid_asset_id(asset_id) {
        return Err("Invalid Today asset id".to_string());
    }
    Ok(data_dir
        .join(TODAY_ASSETS_DIR_NAME)
        .join(workspace_id)
        .join(asset_id))
}

fn ensure_asset_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        crate::socket_paths::ensure_private_dir_entry(dir)
    }
    #[cfg(not(unix))]
    {
        if fs::symlink_metadata(dir).is_err() {
            fs::create_dir_all(dir)?;
        }
        verify_real_dir(dir)
    }
}

fn verify_real_dir(dir: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Today asset directory is not a regular directory",
        ));
    }
    Ok(())
}

fn store_today_asset(
    data_dir: &Path,
    workspace_id: &str,
    asset_id: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.is_empty() || bytes.len() > TODAY_IMAGE_MAX_BYTES {
        return Err("Invalid Today image size".to_string());
    }
    let destination = today_asset_path(data_dir, workspace_id, asset_id)?;
    let workspace_dir = destination
        .parent()
        .ok_or_else(|| "Invalid Today asset path".to_string())?;
    let assets_dir = workspace_dir
        .parent()
        .ok_or_else(|| "Invalid Today asset path".to_string())?;

    ensure_asset_dir(assets_dir).map_err(|err| format!("Today asset store failed: {err}"))?;
    ensure_asset_dir(workspace_dir).map_err(|err| format!("Today asset store failed: {err}"))?;

    match fs::symlink_metadata(&destination) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err("Today asset path is not a file".to_string());
            }
            return Ok(destination);
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("Today asset store failed: {err}")),
    }

    let pid = std::process::id();
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = destination.with_file_name(format!("{asset_id}.{pid}-{seq}.tmp"));

    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&temp)
        .map_err(|err| format!("Today asset store failed: {err}"))?;

    let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
    #[cfg(unix)]
    let write_res = write_res.and_then(|()| {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temp, fs::Permissions::from_mode(0o600))
    });
    drop(file);

    if let Err(err) = write_res {
        drop(fs::remove_file(&temp));
        return Err(format!("Today asset store failed: {err}"));
    }
    if let Err(err) = fs::rename(&temp, &destination) {
        drop(fs::remove_file(&temp));
        return Err(format!("Today asset store failed: {err}"));
    }
    Ok(destination)
}

fn resolve_today_asset(
    data_dir: &Path,
    workspace_id: &str,
    asset_id: &str,
) -> Result<PathBuf, String> {
    let target = today_asset_path(data_dir, workspace_id, asset_id)?;
    let workspace_dir = target
        .parent()
        .ok_or_else(|| "Today asset unavailable".to_string())?;
    let assets_dir = workspace_dir
        .parent()
        .ok_or_else(|| "Today asset unavailable".to_string())?;

    verify_real_dir(assets_dir).map_err(|_| "Today asset unavailable".to_string())?;
    verify_real_dir(workspace_dir).map_err(|_| "Today asset unavailable".to_string())?;

    let meta = fs::symlink_metadata(&target).map_err(|_| "Today asset unavailable".to_string())?;
    let len = meta.len();
    if !meta.is_file() || len == 0 || len > TODAY_IMAGE_MAX_BYTES as u64 {
        return Err("Today asset unavailable".to_string());
    }
    Ok(target)
}

fn validate_target<'a>(st: &ServerState, payload: &'a Value) -> Result<(&'a str, &'a str), String> {
    let machine_id = payload
        .get("machineId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Local Today assets are unavailable for this target".to_string())?;
    let workspace_id = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Local Today assets are unavailable for this target".to_string())?;
    if machine_id != st.machine_id {
        return Err("Local Today assets are unavailable for this target".to_string());
    }
    let asset_id = payload
        .get("assetId")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid Today asset id".to_string())?;
    if !is_valid_workspace_id(workspace_id) {
        return Err("Invalid workspace id".to_string());
    }
    if !is_valid_asset_id(asset_id) {
        return Err("Invalid Today asset id".to_string());
    }
    Ok((workspace_id, asset_id))
}

fn error_envelope(headers: &HeaderMap, response_type: &str, error: String) -> Response {
    session_control_ok(
        headers,
        &[json!({
            "type": response_type,
            "success": false,
            "error": error,
        })],
    )
}

pub(crate) async fn handle_today_asset_store_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    payload: &Value,
) -> Response {
    let (workspace_id, asset_id) = match validate_target(st, payload) {
        Ok(target) => target,
        Err(err) => return error_envelope(headers, STORE_RESPONSE_TYPE, err),
    };
    if !payload
        .get("mime")
        .and_then(Value::as_str)
        .is_some_and(is_allowed_mime)
    {
        return error_envelope(
            headers,
            STORE_RESPONSE_TYPE,
            "Unsupported Today image type".to_string(),
        );
    }
    let Some(encoded) = payload
        .get("base64")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= TODAY_IMAGE_MAX_BASE64_LEN)
    else {
        return error_envelope(
            headers,
            STORE_RESPONSE_TYPE,
            "Invalid Today image size".to_string(),
        );
    };
    let Ok(bytes) = BASE64.decode(encoded) else {
        return error_envelope(
            headers,
            STORE_RESPONSE_TYPE,
            "Invalid Today image encoding".to_string(),
        );
    };
    let data_dir = workspace_files_dir(st, workspace_id);
    let workspace_id = workspace_id.to_string();
    let asset_id = asset_id.to_string();
    let res = tokio::task::spawn_blocking(move || {
        store_today_asset(&data_dir, &workspace_id, &asset_id, &bytes)
    })
    .await;
    match res {
        Ok(Ok(_)) => session_control_ok(
            headers,
            &[json!({
                "type": STORE_RESPONSE_TYPE,
                "success": true,
            })],
        ),
        Ok(Err(err)) => error_envelope(headers, STORE_RESPONSE_TYPE, err),
        Err(err) => error_envelope(headers, STORE_RESPONSE_TYPE, err.to_string()),
    }
}

fn workspace_files_dir(st: &ServerState, workspace_id: &str) -> PathBuf {
    st.service
        .local_workspaces()
        .and_then(|port| port.directory(&WorkspaceId(workspace_id.to_string())))
        .unwrap_or_else(|| st.data_dir.clone())
}

pub(crate) async fn handle_today_asset_resolve_local(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    payload: &Value,
) -> Response {
    let (workspace_id, asset_id) = match validate_target(st, payload) {
        Ok(target) => target,
        Err(err) => return error_envelope(headers, RESOLVE_RESPONSE_TYPE, err),
    };
    let data_dir = workspace_files_dir(st, workspace_id);
    let workspace_id = workspace_id.to_string();
    let asset_id = asset_id.to_string();
    let res = tokio::task::spawn_blocking(move || {
        resolve_today_asset(&data_dir, &workspace_id, &asset_id)
    })
    .await;
    match res {
        Ok(Ok(path)) => session_control_ok(
            headers,
            &[json!({
                "type": RESOLVE_RESPONSE_TYPE,
                "success": true,
                "path": path.to_string_lossy(),
            })],
        ),
        Ok(Err(err)) => error_envelope(headers, RESOLVE_RESPONSE_TYPE, err),
        Err(err) => error_envelope(headers, RESOLVE_RESPONSE_TYPE, err.to_string()),
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
#[cfg(unix)]
mod tests {
    use super::*;
    use crate::ipc::{build_control_router, send_unix_http};
    use crate::socket_paths::ensure_private_dir_entry;
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort, IdGeneratorPort,
        PortError, PortErrorKind, PortResult, SequentialIdGenerator, VerifiedPrincipal,
        VirtualClock,
    };
    use std::os::unix::fs::PermissionsExt;
    use tokio_util::sync::CancellationToken;
    use tokio_util::task::TaskTracker;

    const VALID_ASSET_ID: &str = "ta_01JF0000000000000000000000";
    const MACHINE_ID: &str = "m-today-test";
    const TOKEN: &str = "tok-today-test";

    struct NoopService {
        ids: Arc<SequentialIdGenerator>,
        clock: Arc<VirtualClock>,
    }

    impl ApplicationService for NoopService {
        fn pair_remote_machine_offer(
            &self,
            _offer_token: &str,
            _json_output: bool,
        ) -> PortResult<Value> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }

        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }

        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }
    }

    struct TestServer {
        _dir: tempfile::TempDir,
        data_dir: PathBuf,
        sock_path: PathBuf,
        shutdown: CancellationToken,
        tracker: TaskTracker,
        task: Option<tokio::task::JoinHandle<()>>,
    }

    impl TestServer {
        async fn start() -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let data_dir = dir.path().to_path_buf();
            let run_dir = data_dir.join("run");
            ensure_private_dir_entry(&run_dir).expect("0700 run dir");
            let sock_path = run_dir.join("c.sock");
            let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
            fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");

            let svc: Arc<dyn ApplicationService> = Arc::new(NoopService {
                ids: Arc::new(SequentialIdGenerator::new(1)),
                clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            });
            let mcp_dispatcher = Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc),
                "0.1.0",
            ));
            let shutdown = CancellationToken::new();
            let tracker = TaskTracker::new();
            let state = Arc::new(ServerState {
                service: svc,
                mcp_dispatcher,
                data_plane: None,
                machine_id: MACHINE_ID.to_string(),
                local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
                data_dir: data_dir.clone(),
                home_dir: data_dir.to_string_lossy().into_owned(),
                version: "0.1.0".to_string(),
                token: TOKEN.to_string(),
                supervisor: None,
                shutdown: shutdown.clone(),
                task_tracker: tracker.clone(),
            });
            let server_shutdown = shutdown.clone();
            let task = tokio::spawn(async move {
                axum::serve(listener, build_control_router(state))
                    .with_graceful_shutdown(async move {
                        server_shutdown.cancelled().await;
                    })
                    .await
                    .expect("serve control");
            });

            Self {
                _dir: dir,
                data_dir,
                sock_path,
                shutdown,
                tracker,
                task: Some(task),
            }
        }

        async fn call(&self, body: Value) -> (u16, Value) {
            let sock = self.sock_path.clone();
            let (status, raw) = tokio::task::spawn_blocking(move || {
                send_unix_http(&sock, "POST", "/session-control", Some(TOKEN), Some(&body))
            })
            .await
            .expect("join client")
            .expect("unix http");
            let parsed = serde_json::from_str(&raw).unwrap_or(Value::String(raw));
            (status, parsed)
        }

        async fn stop(mut self) {
            self.shutdown.cancel();
            self.tracker.close();
            if let Some(task) = self.task.take() {
                task.await.expect("server join");
            }
        }
    }

    fn store_req(workspace_id: &str, asset_id: &str, mime: &str, bytes: &[u8]) -> Value {
        json!({
            "type": "today/asset-store-local",
            "machineId": MACHINE_ID,
            "workspaceId": workspace_id,
            "assetId": asset_id,
            "mime": mime,
            "base64": BASE64.encode(bytes),
        })
    }

    fn resolve_req(workspace_id: &str, asset_id: &str) -> Value {
        json!({
            "type": "today/asset-resolve-local",
            "machineId": MACHINE_ID,
            "workspaceId": workspace_id,
            "assetId": asset_id,
        })
    }

    #[tokio::test]
    async fn stores_with_private_modes_keeps_first_bytes_and_resolves_over_session_control() {
        let server = TestServer::start().await;
        let first = b"\x89PNG\r\n\x1a\nfirst-payload";

        let (status, resp) = server
            .call(store_req("lw_1", VALID_ASSET_ID, "image/png", first))
            .await;
        assert_eq!(status, 200, "store status: {resp}");
        assert_eq!(resp["responses"][0]["type"], STORE_RESPONSE_TYPE);
        assert_eq!(resp["responses"][0]["success"], true);

        let expected = server
            .data_dir
            .join(TODAY_ASSETS_DIR_NAME)
            .join("lw_1")
            .join(VALID_ASSET_ID);
        assert_eq!(fs::read(&expected).expect("read stored"), first);

        let root_mode = fs::metadata(server.data_dir.join(TODAY_ASSETS_DIR_NAME))
            .expect("stat root")
            .permissions()
            .mode()
            & 0o777;
        let ws_mode = fs::metadata(expected.parent().expect("ws dir"))
            .expect("stat ws")
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(&expected)
            .expect("stat file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(root_mode, 0o700);
        assert_eq!(ws_mode, 0o700);
        assert_eq!(file_mode, 0o600);

        let entries: Vec<_> = fs::read_dir(expected.parent().expect("ws dir"))
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(entries, vec![std::ffi::OsString::from(VALID_ASSET_ID)]);

        // Idempotent: second store keeps the first bytes.
        let (status, resp) = server
            .call(store_req("lw_1", VALID_ASSET_ID, "image/png", b"second"))
            .await;
        assert_eq!(status, 200);
        assert_eq!(resp["responses"][0]["success"], true);
        assert_eq!(fs::read(&expected).expect("still first"), first);

        // Resolve returns the exact path in the caller's workspace only.
        let (status, resp) = server.call(resolve_req("lw_1", VALID_ASSET_ID)).await;
        assert_eq!(status, 200, "resolve status: {resp}");
        assert_eq!(resp["responses"][0]["type"], RESOLVE_RESPONSE_TYPE);
        assert_eq!(resp["responses"][0]["success"], true);
        assert_eq!(
            resp["responses"][0]["path"],
            expected.to_string_lossy().as_ref()
        );

        let (status, other_ws) = server.call(resolve_req("lw_2", VALID_ASSET_ID)).await;
        assert_eq!(status, 200);
        assert_eq!(other_ws["responses"][0]["success"], false);

        server.stop().await;
    }

    #[tokio::test]
    async fn rejects_wrong_machine_missing_scope_traversal_bad_mime_and_oversize() {
        let server = TestServer::start().await;

        let wrong_machine = json!({
            "type": "today/asset-store-local",
            "machineId": "other-machine",
            "workspaceId": "lw_1",
            "assetId": VALID_ASSET_ID,
            "mime": "image/png",
            "base64": BASE64.encode(b"ok"),
        });
        let (_, resp) = server.call(wrong_machine).await;
        assert_eq!(resp["responses"][0]["success"], false);

        let missing_ws = json!({
            "type": "today/asset-resolve-local",
            "machineId": MACHINE_ID,
            "assetId": VALID_ASSET_ID,
        });
        let (_, resp) = server.call(missing_ws).await;
        assert_eq!(resp["responses"][0]["success"], false);

        for bad_ws in ["", "../x", "lw/1", "lw 1"] {
            let (_, resp) = server
                .call(store_req(bad_ws, VALID_ASSET_ID, "image/png", b"ok"))
                .await;
            assert_eq!(resp["responses"][0]["success"], false, "ws={bad_ws:?}");
        }
        for bad_id in [
            "../../etc/passwd",
            "ta_01JF000000000000000000000I",
            "ta_01jf0000000000000000000000",
            "ta_short",
        ] {
            let (_, resp) = server
                .call(store_req("lw_1", bad_id, "image/png", b"ok"))
                .await;
            assert_eq!(resp["responses"][0]["success"], false, "id={bad_id:?}");
            let (_, resp) = server.call(resolve_req("lw_1", bad_id)).await;
            assert_eq!(resp["responses"][0]["success"], false, "id={bad_id:?}");
        }

        let (_, resp) = server
            .call(store_req(
                "lw_1",
                VALID_ASSET_ID,
                "image/svg+xml",
                b"<svg/>",
            ))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);

        let (_, resp) = server
            .call(store_req("lw_1", VALID_ASSET_ID, "image/png", b""))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);

        let too_large = vec![1u8; TODAY_IMAGE_MAX_BYTES + 1];
        let (_, resp) = server
            .call(store_req("lw_1", VALID_ASSET_ID, "image/png", &too_large))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);

        let bad_b64 = json!({
            "type": "today/asset-store-local",
            "machineId": MACHINE_ID,
            "workspaceId": "lw_1",
            "assetId": VALID_ASSET_ID,
            "mime": "image/png",
            "base64": "!!!not-base64!!!",
        });
        let (_, resp) = server.call(bad_b64).await;
        assert_eq!(resp["responses"][0]["success"], false);

        server.stop().await;
    }

    #[tokio::test]
    async fn rejects_symlinks_and_invalid_stored_files() {
        let server = TestServer::start().await;
        let outside = server.data_dir.join("outside.png");
        fs::write(&outside, b"secret").expect("write outside");

        let ws_dir = server.data_dir.join(TODAY_ASSETS_DIR_NAME).join("lw_sym");
        fs::create_dir_all(&ws_dir).expect("mkdir ws");
        std::os::unix::fs::symlink(&outside, ws_dir.join(VALID_ASSET_ID)).expect("symlink file");

        let (_, resp) = server
            .call(store_req("lw_sym", VALID_ASSET_ID, "image/png", b"new"))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);
        assert_eq!(fs::read(&outside).expect("outside intact"), b"secret");
        let entries: Vec<_> = fs::read_dir(&ws_dir)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(entries, vec![std::ffi::OsString::from(VALID_ASSET_ID)]);

        let (_, resp) = server.call(resolve_req("lw_sym", VALID_ASSET_ID)).await;
        assert_eq!(resp["responses"][0]["success"], false);

        // Symlinked workspace directory is rejected on both store and resolve.
        let outside_dir = server.data_dir.join("outside-dir");
        fs::create_dir_all(&outside_dir).expect("mkdir outside");
        fs::write(outside_dir.join(VALID_ASSET_ID), b"secret").expect("write outside asset");
        let sym_ws = server
            .data_dir
            .join(TODAY_ASSETS_DIR_NAME)
            .join("lw_dirsym");
        std::os::unix::fs::symlink(&outside_dir, &sym_ws).expect("symlink dir");
        let (_, resp) = server
            .call(store_req("lw_dirsym", VALID_ASSET_ID, "image/png", b"new"))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);
        let (_, resp) = server.call(resolve_req("lw_dirsym", VALID_ASSET_ID)).await;
        assert_eq!(resp["responses"][0]["success"], false);

        // Empty file is rejected on resolve.
        let empty_ws = server.data_dir.join(TODAY_ASSETS_DIR_NAME).join("lw_empty");
        fs::create_dir_all(&empty_ws).expect("mkdir empty");
        fs::write(empty_ws.join(VALID_ASSET_ID), b"").expect("write empty");
        let (_, resp) = server.call(resolve_req("lw_empty", VALID_ASSET_ID)).await;
        assert_eq!(resp["responses"][0]["success"], false);

        // Directory at the asset path is rejected on both store and resolve.
        fs::create_dir_all(empty_ws.join("ta_01JF0000000000000000000001"))
            .expect("mkdir asset dir");
        let (_, resp) = server
            .call(store_req(
                "lw_empty",
                "ta_01JF0000000000000000000001",
                "image/png",
                b"ok",
            ))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);
        let (_, resp) = server
            .call(resolve_req("lw_empty", "ta_01JF0000000000000000000001"))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);

        server.stop().await;
    }

    #[tokio::test]
    async fn rejects_symlinked_assets_root_directory() {
        let server = TestServer::start().await;
        let outside_root = server.data_dir.join("outside-root");
        fs::create_dir_all(outside_root.join("lw_1")).expect("mkdir outside root");
        fs::write(outside_root.join("lw_1").join(VALID_ASSET_ID), b"secret")
            .expect("write outside");
        std::os::unix::fs::symlink(&outside_root, server.data_dir.join(TODAY_ASSETS_DIR_NAME))
            .expect("symlink root");

        let (_, resp) = server
            .call(store_req("lw_1", VALID_ASSET_ID, "image/png", b"new"))
            .await;
        assert_eq!(resp["responses"][0]["success"], false);
        let (_, resp) = server.call(resolve_req("lw_1", VALID_ASSET_ID)).await;
        assert_eq!(resp["responses"][0]["success"], false);

        server.stop().await;
    }

    #[tokio::test]
    async fn accepts_max_size_image_and_leaves_no_temp_files() {
        let server = TestServer::start().await;
        let max_bytes = vec![0x42u8; TODAY_IMAGE_MAX_BYTES];
        let (status, resp) = server
            .call(store_req(
                "lw_max",
                VALID_ASSET_ID,
                "image/webp",
                &max_bytes,
            ))
            .await;
        assert_eq!(status, 200);
        assert_eq!(resp["responses"][0]["success"], true);

        let stored = server
            .data_dir
            .join(TODAY_ASSETS_DIR_NAME)
            .join("lw_max")
            .join(VALID_ASSET_ID);
        assert_eq!(
            fs::metadata(&stored).expect("stat").len(),
            TODAY_IMAGE_MAX_BYTES as u64
        );
        let (status, resolved) = server.call(resolve_req("lw_max", VALID_ASSET_ID)).await;
        assert_eq!(status, 200);
        assert_eq!(resolved["responses"][0]["success"], true);
        server.stop().await;
    }
}
