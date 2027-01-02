use super::*;

pub fn format_history_json(session_id: &str, turns: &[HistoryTurnRecord]) -> Value {
    let mut entries = Vec::with_capacity(turns.len() * 2);
    for turn in turns {
        let user_status = match turn.outcome {
            None => "pending",
            Some(TurnTerminalOutcome::Finished) => "handled",
            Some(TurnTerminalOutcome::Canceled) => "canceled",
            Some(TurnTerminalOutcome::Failed) => "failed",
        };
        entries.push(json!({
            "id": turn.turn_id.0,
            "role": "user",
            "status": user_status,
            "items": [
                { "type": "text", "text": turn.user_prompt }
            ]
        }));

        if !turn.assistant_blocks.is_empty()
            || matches!(turn.outcome, Some(TurnTerminalOutcome::Finished))
        {
            let items: Vec<Value> = turn
                .assistant_blocks
                .iter()
                .map(|block| match block {
                    HistoryBlock::Text { text } => json!({
                        "type": "text",
                        "text": text,
                    }),
                    HistoryBlock::ToolCall {
                        tool_call_id,
                        title,
                        status,
                        tool_kind,
                        raw_input,
                        raw_output,
                        content,
                        meta,
                        locations,
                        tool_name,
                    } => {
                        let mut obj = serde_json::Map::new();
                        obj.insert("type".to_string(), Value::String("tool_call".to_string()));
                        obj.insert(
                            "toolCallId".to_string(),
                            Value::String(tool_call_id.clone()),
                        );
                        obj.insert("title".to_string(), Value::String(title.clone()));
                        obj.insert("status".to_string(), Value::String(status.clone()));
                        if let Some(kind) = tool_kind {
                            obj.insert("kind".to_string(), Value::String(kind.clone()));
                        }
                        if let Some(ri) = raw_input {
                            obj.insert("rawInput".to_string(), ri.clone());
                        }
                        if let Some(ro) = raw_output {
                            obj.insert("rawOutput".to_string(), ro.clone());
                        }
                        if let Some(ct) = content {
                            obj.insert("content".to_string(), ct.clone());
                        }
                        if let Some(m) = meta {
                            obj.insert("_meta".to_string(), m.clone());
                        }
                        if !locations.is_empty() {
                            obj.insert("locations".to_string(), Value::Array(locations.clone()));
                        }
                        if let Some(tn) = tool_name {
                            obj.insert("toolName".to_string(), Value::String(tn.clone()));
                        }
                        Value::Object(obj)
                    }
                    HistoryBlock::PermissionRequest {
                        request_id,
                        tool_call_id,
                        resolved_option_id,
                    } => json!({
                        "type": "permission_request",
                        "permissionRequestId": request_id,
                        "toolCallId": tool_call_id,
                        "resolvedOptionId": resolved_option_id,
                    }),
                })
                .collect();
            entries.push(json!({
                "id": format!("assistant:{}", turn.turn_id.0),
                "userTurnId": turn.turn_id.0,
                "role": "assistant",
                "finished": turn.outcome.is_some(),
                "items": items,
            }));
        }
    }
    json!({
        "sessionId": session_id,
        "items": entries,
    })
}

pub(super) fn parse_custom_acp(cfg: Option<&Value>) -> Option<CustomCommandSpec> {
    let custom = cfg?.get("customAcp")?;
    let command = PathBuf::from(custom.get("command")?.as_str()?);
    let args = custom
        .get("args")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Some(CustomCommandSpec { command, args })
}

pub(crate) fn wants_ndjson(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("application/x-ndjson"))
        .unwrap_or(false)
}

use parking_lot::Mutex;
use std::collections::VecDeque;
use std::task::Waker;

const MAX_AUTH_NDJSON_FRAMES: usize = 1024;
const MAX_BINARY_PROGRESS_NDJSON_FRAMES: usize = 256;

#[derive(Default)]
struct NdjsonProgressState {
    /// Queued intermediate frames: `(coalesceable, ndjson_line)`.
    /// Only binary `"downloading"` frames set `coalesceable = true`.
    progress: VecDeque<(bool, String)>,
    terminal: VecDeque<Result<String, io::Error>>,
    max_progress_frames: usize,
    allow_downloading_coalesce: bool,
    overflowed: bool,
    active_senders: usize,
    waker: Option<Waker>,
}

/// Bounded FIFO sender for NDJSON streaming responses.
///
/// - Auth streams (`ndjson_auth_channel`) preserve every event in order and emit an explicit
///   `io::Error` if the cap is exceeded (never silently dropping URLs, user codes, forms, or output).
/// - Binary progress streams (`ndjson_binary_progress_channel`) coalesce only adjacent
///   `status == "downloading"` frames and preserve all status transitions, final responses, and
///   completion frames in order.
pub(crate) struct NdjsonProgressSender {
    state: Arc<Mutex<NdjsonProgressState>>,
}

impl Clone for NdjsonProgressSender {
    fn clone(&self) -> Self {
        self.state.lock().active_senders += 1;
        Self {
            state: Arc::clone(&self.state),
        }
    }
}

impl Drop for NdjsonProgressSender {
    fn drop(&mut self) {
        let waker = {
            let mut st = self.state.lock();
            st.active_senders = st.active_senders.saturating_sub(1);
            if st.active_senders == 0 {
                st.waker.take()
            } else {
                None
            }
        };
        if let Some(w) = waker {
            w.wake();
        }
    }
}

impl NdjsonProgressSender {
    pub(crate) fn send_progress(&self, resp: &Value) {
        if let Ok(mut line) = serde_json::to_string(&lody_wire::NdjsonResponseFrame::response(resp))
        {
            line.push('\n');
            let waker = {
                let mut st = self.state.lock();
                if st.overflowed {
                    return;
                }
                let is_downloading = st.allow_downloading_coalesce
                    && resp.get("status").and_then(Value::as_str) == Some("downloading");
                if is_downloading
                    && let Some((prev_coalesceable, prev_line)) = st.progress.back_mut()
                    && *prev_coalesceable
                {
                    *prev_line = line;
                } else if st.progress.len() >= st.max_progress_frames {
                    st.overflowed = true;
                    st.terminal.push_back(Err(io::Error::other(
                        "progress stream exceeded buffer limit",
                    )));
                } else {
                    st.progress.push_back((is_downloading, line));
                }
                st.waker.take()
            };
            if let Some(w) = waker {
                w.wake();
            }
        }
    }

    pub(crate) fn send_final_line(&self, line: String) {
        let waker = {
            let mut st = self.state.lock();
            if st.overflowed {
                return;
            }
            st.terminal.push_back(Ok(line));
            st.waker.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
    }

    pub(crate) fn send_final_response(&self, resp: &Value) {
        if let Ok(mut line) = serde_json::to_string(&lody_wire::NdjsonResponseFrame::response(resp))
        {
            line.push('\n');
            self.send_final_line(line);
        }
    }
}

fn ndjson_channel_with_policy(
    max_progress_frames: usize,
    allow_downloading_coalesce: bool,
) -> (NdjsonProgressSender, NdjsonChannelStream) {
    let state = Arc::new(Mutex::new(NdjsonProgressState {
        max_progress_frames,
        allow_downloading_coalesce,
        active_senders: 1,
        ..NdjsonProgressState::default()
    }));
    (
        NdjsonProgressSender {
            state: Arc::clone(&state),
        },
        NdjsonChannelStream { state },
    )
}

pub(crate) fn ndjson_auth_channel() -> (NdjsonProgressSender, NdjsonChannelStream) {
    ndjson_channel_with_policy(MAX_AUTH_NDJSON_FRAMES, false)
}

pub(crate) fn ndjson_binary_progress_channel() -> (NdjsonProgressSender, NdjsonChannelStream) {
    ndjson_channel_with_policy(MAX_BINARY_PROGRESS_NDJSON_FRAMES, true)
}

pub(crate) struct NdjsonChannelStream {
    state: Arc<Mutex<NdjsonProgressState>>,
}

impl Stream for NdjsonChannelStream {
    type Item = Result<String, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let mut st = self.state.lock();
        if let Some((_, line)) = st.progress.pop_front() {
            return Poll::Ready(Some(Ok(line)));
        }
        if let Some(item) = st.terminal.pop_front() {
            return Poll::Ready(Some(item));
        }
        if st.active_senders == 0 {
            return Poll::Ready(None);
        }
        st.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

pub(crate) fn session_control_ok(
    headers: &HeaderMap,
    responses: &[Value],
) -> axum::response::Response {
    if wants_ndjson(headers) {
        ndjson_frames(responses).into_response()
    } else {
        Json(lody_wire::SessionControlHttpResponse::new(
            responses.to_vec(),
        ))
        .into_response()
    }
}

pub(crate) fn session_control_err(headers: &HeaderMap, msg: &str) -> axum::response::Response {
    session_control_port_err(headers, &PortError::new(PortErrorKind::InvalidInput, msg))
}

pub(crate) fn session_control_port_err(
    headers: &HeaderMap,
    err: &PortError,
) -> axum::response::Response {
    if wants_ndjson(headers) {
        crate::error_map::log_if_server_error(err);
        ndjson_error(&err.message).into_response()
    } else {
        crate::error_map::http_json_error(err)
    }
}

pub(super) fn ndjson_frames(responses: &[Value]) -> impl IntoResponse {
    let mut body = String::new();
    for resp in responses {
        if let Ok(line) = serde_json::to_string(&json!({
            "kind": "response",
            "response": resp,
        })) {
            body.push_str(&line);
            body.push('\n');
        }
    }
    body.push_str("{\"kind\":\"complete\"}\n");
    ([(header::CONTENT_TYPE, "application/x-ndjson")], body)
}

pub(super) fn ndjson_error(msg: &str) -> impl IntoResponse {
    let line = serde_json::to_string(&json!({
        "kind": "error",
        "error": msg,
    }))
    .unwrap_or_else(|_| "{\"kind\":\"error\",\"error\":\"internal\"}".to_string());
    (
        StatusCode::BAD_REQUEST,
        [(header::CONTENT_TYPE, "application/x-ndjson")],
        format!("{line}\n"),
    )
}

pub(super) async fn handle_healthz(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<lody_wire::HealthzResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    Ok(Json(lody_wire::HealthzResponse {
        ok: true,
        machine_id: st.machine_id.clone(),
        pid: std::process::id(),
        cli_version: st.version.clone(),
        home_dir: st.home_dir.clone(),
        protocol_capabilities: lody_wire::ProtocolCapabilitiesWire::default(),
    }))
}

/// Takes the unused body so the reply is not sent, and the connection closed, while the client is
/// still writing it.
pub(super) async fn handle_daemon_shutdown(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    _body: axum::body::Bytes,
) -> Result<Json<lody_wire::DaemonShutdownResponse>, (StatusCode, Json<Value>)> {
    check_token(&headers, &st.token)?;
    lody_telemetry::tracing::info!("received /daemon-shutdown request; shutting down daemon");
    st.shutdown.cancel();
    Ok(Json(lody_wire::DaemonShutdownResponse { ok: true }))
}

pub(super) fn optional_workspace_id(payload: &Value) -> WorkspaceId {
    payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| WorkspaceId(s.to_string()))
        .unwrap_or_else(|| WorkspaceId("*".to_string()))
}

pub(crate) fn derive_local_hex_id(domain: &str, seed: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    hasher.update(b"\0");
    hasher.update(seed.as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..16])
}

pub(crate) fn resolve_host_os_name() -> String {
    match std::env::consts::OS {
        "macos" => "darwin".to_string(),
        "windows" => "win32".to_string(),
        other => other.to_string(),
    }
}

pub(super) fn is_usable_hostname(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    !matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "localhost" | "localhost.localdomain" | "bogon"
    )
}

pub fn resolve_local_machine_name(fallback: &str) -> String {
    if let Ok(output) = std::process::Command::new("hostname").output()
        && output.status.success()
    {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if is_usable_hostname(&text) {
            return text;
        }
    }
    #[cfg(target_os = "macos")]
    for key in ["ComputerName", "LocalHostName"] {
        if let Ok(output) = std::process::Command::new("scutil")
            .args(["--get", key])
            .output()
            && output.status.success()
        {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if is_usable_hostname(&text) {
                return text;
            }
        }
    }
    fallback.to_string()
}

#[allow(clippy::too_many_arguments)]
pub(super) fn read_local_machine_data_plane_config(
    catalog_path: &Path,
    machine_id: &str,
    cli_version: &str,
    default_user_id: &str,
    default_machine_name: &str,
    verified_bootstrap: Option<&lody_app::RemoteCatalogBootstrap>,
    desktop_host_managed: bool,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> crate::data_plane::LocalMachineDataPlaneConfig {
    let mut owner_user_id = verified_bootstrap
        .map(|boot| boot.user_id.clone())
        .unwrap_or_else(|| default_user_id.to_string());
    let mut machine_name = verified_bootstrap
        .and_then(|boot| boot.machine_name.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| default_machine_name.to_string());
    let mut workspace_owners = BTreeMap::new();

    if let Ok(raw) = fs::read_to_string(catalog_path)
        && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
    {
        let cached_uid = parsed
            .pointer("/identity/userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        // When we have a verified bootstrap (e.g. offline start after switching accounts) or are in
        // DesktopHost-managed mode, ignore any cached catalog file whose identity does not match
        // the current account so a previous account's ownerUserId/workspace_owners can never leak
        // into data-plane machine registration.
        let expected_uid = verified_bootstrap
            .map(|boot| boot.user_id.as_str())
            .or_else(|| desktop_host_managed.then_some(default_user_id));
        let catalog_matches_account = match expected_uid {
            Some(expected) => cached_uid == Some(expected),
            None => true,
        };
        let local_owner = catalog_path
            .parent()
            .and_then(crate::startup_workspaces::local_identity_user_id);
        let rows = parsed.get("workspaces").and_then(Value::as_array);
        for ws in rows.into_iter().flatten() {
            if let Some(owner) = &local_owner
                && ws.get("state").and_then(Value::as_str) == Some("active")
                && let Some(id) = ws.get("workspaceId").and_then(Value::as_str)
                && lody_ports::is_local_workspace_id(id)
            {
                workspace_owners.insert(id.to_string(), owner.clone());
            }
        }
        if catalog_matches_account {
            if verified_bootstrap.is_none()
                && let Some(uid) = cached_uid
            {
                owner_user_id = uid.to_string();
            }
            if let Some(mname) = parsed
                .pointer("/machine/machineName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                machine_name = mname.to_string();
            }
            if let Some(workspaces) = rows {
                for ws in workspaces {
                    let state = ws.get("state").and_then(Value::as_str).unwrap_or("active");
                    if state != "active" {
                        continue;
                    }
                    let Some(ws_id) = ws
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let disk_evidence = if lody_ports::names_local_workspace(ws_id) {
                        lody_ports::CatalogE2eeEvidence::None
                    } else {
                        catalog_path
                            .parent()
                            .map_or(lody_ports::CatalogE2eeEvidence::None, |dir| {
                                crate::startup_workspaces::classify_disk_e2ee_catalog_or_binding(
                                    dir, ws_id,
                                )
                            })
                    };
                    if !lody_ports::allows_cached_plaintext_catalog_workspace(
                        &parsed,
                        ws,
                        ws_id,
                        disk_evidence,
                    ) {
                        continue;
                    }
                    let ws_owner = ws
                        .pointer("/accessSnapshot/ownerUserId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&owner_user_id)
                        .to_string();
                    workspace_owners
                        .entry(ws_id.to_string())
                        .or_insert(ws_owner);
                }
            }
        }
    }

    crate::data_plane::LocalMachineDataPlaneConfig {
        registration: LocalMachineRegistration {
            host_type: if lody_env::is_managed_cloud_host() {
                lody_ports::MachineHostType::Cloud
            } else {
                lody_ports::MachineHostType::User
            },
            machine_id: machine_id.to_string(),
            machine_name,
            owner_user_id,
            cli_version: cli_version.to_string(),
            os: resolve_host_os_name(),
        },
        workspace_owners,
        machine_monitor_sampler: None,
        defer_initial_registration: false,
        clock,
        ids,
    }
}

#[cfg(test)]
mod ndjson_progress_tests {
    use super::*;
    use serde_json::json;

    async fn drain_stream(mut rx: NdjsonChannelStream) -> Vec<Result<String, io::Error>> {
        let mut frames = Vec::new();
        while let Some(item) = std::future::poll_fn(|cx| Pin::new(&mut rx).poll_next(cx)).await {
            frames.push(item);
        }
        frames
    }

    #[tokio::test(flavor = "current_thread")]
    async fn binary_progress_coalesces_only_downloading_and_preserves_transitions() {
        let (tx, rx) = ndjson_binary_progress_channel();
        tx.send_progress(&json!({ "status": "unsupported-platform", "platformArch": "arm64" }));
        for pct in 1..=100 {
            tx.send_progress(&json!({ "status": "downloading", "percent": pct }));
        }
        tx.send_progress(&json!({ "status": "error", "error": "checksum mismatch" }));
        tx.send_final_response(&json!({ "success": false }));
        tx.send_final_line("{\"kind\":\"complete\"}\n".to_string());
        drop(tx);

        let frames: Vec<String> = drain_stream(rx)
            .await
            .into_iter()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(frames.len(), 5, "unexpected frames: {frames:?}");
        assert!(
            frames
                .first()
                .is_some_and(|f| f.contains("unsupported-platform"))
        );
        assert!(frames.get(1).is_some_and(|f| f.contains("\"percent\":100")));
        assert!(
            frames
                .get(2)
                .is_some_and(|f| f.contains("checksum mismatch"))
        );
        assert!(
            frames
                .get(3)
                .is_some_and(|f| f.contains("\"success\":false"))
        );
        assert!(
            frames
                .get(4)
                .is_some_and(|f| f.contains("\"kind\":\"complete\""))
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn auth_stream_preserves_all_events_in_order_and_errors_on_overflow() {
        let (tx, rx) = ndjson_auth_channel();
        tx.send_progress(&json!({
            "status": "awaiting-user",
            "authorizationUrl": "https://example.test/device",
            "userCode": "ABCD-1234",
            "interactionId": "int-1"
        }));
        tx.send_progress(&json!({ "status": "output", "stream": "stdout", "output": "line 1\n" }));
        tx.send_progress(&json!({
            "status": "form",
            "interactionId": "int-2",
            "form": { "fields": ["code"] }
        }));
        tx.send_progress(&json!({ "status": "output", "stream": "stderr", "output": "line 2\n" }));
        tx.send_final_response(&json!({ "success": true }));
        tx.send_final_line("{\"kind\":\"complete\"}\n".to_string());
        drop(tx);

        let frames: Vec<String> = drain_stream(rx)
            .await
            .into_iter()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(frames.len(), 6, "unexpected auth frames: {frames:?}");
        assert!(frames.first().is_some_and(|f| f.contains("ABCD-1234")));
        assert!(frames.get(1).is_some_and(|f| f.contains("line 1")));
        assert!(frames.get(2).is_some_and(|f| f.contains("int-2")));
        assert!(frames.get(3).is_some_and(|f| f.contains("line 2")));
        assert!(
            frames
                .get(4)
                .is_some_and(|f| f.contains("\"success\":true"))
        );
        assert!(
            frames
                .get(5)
                .is_some_and(|f| f.contains("\"kind\":\"complete\""))
        );

        let (tx2, rx2) = ndjson_channel_with_policy(2, false);
        tx2.send_progress(&json!({ "status": "output", "output": "a" }));
        tx2.send_progress(&json!({ "status": "output", "output": "b" }));
        tx2.send_progress(&json!({ "status": "output", "output": "c" }));
        drop(tx2);
        let items = drain_stream(rx2).await;
        assert_eq!(items.len(), 3);
        assert!(items.get(2).is_some_and(Result::is_err));
    }
}
