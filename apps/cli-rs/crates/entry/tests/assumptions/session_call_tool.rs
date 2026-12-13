use super::*;

#[cfg(unix)]
#[test]
fn live_daemon_machine_rpc_session_call_tool_parity_and_guards() {
    let lody_bin = build_workspace_binary("lody", "lody");
    let acp_bin = build_workspace_binary("lody-scripted-acp", "lody-scripted-acp");

    let sandbox = tempfile::tempdir().unwrap();
    let data_dir = sandbox.path().join("d-call-tool");
    let home_dir = sandbox.path().join("h-call-tool");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let fixed_machine_id = "machine-rpc-call-tool-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let event_log = sandbox.path().join("call-tool-acp-events.jsonl");
    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody daemon");
    let _guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };

    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon did not become ready");
        std::thread::yield_now();
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    // 1. Self-claimed ownerSessionId for a nonexistent session must fail closed (never self-authorize).
    let (missing_code, missing_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": "nonexistent-call-tool-sid",
            "params": {
                "sessionId": "nonexistent-call-tool-sid",
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": ["nonexistent-call-tool-sid"] }
            }
        })),
    )
    .unwrap();
    assert_eq!(missing_code, 403, "{missing_body}");
    let missing_json: Value = serde_json::from_str(&missing_body).unwrap();
    assert_eq!(missing_json["ok"], false);
    assert_eq!(missing_json["code"], "forbidden");

    // 2. Start a real active session held inside a turn.
    let barrier_dir = sandbox.path().join("call-tool-barrier");
    fs::create_dir_all(&barrier_dir).unwrap();
    let active_sid = "call-tool-live-sess-1";
    let (create_code, create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": active_sid,
            "userTurnId": "turn-call-hold-1",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(create_code, 200, "{create_body}");

    let entered_path = barrier_dir.join("entered");
    let hold_deadline = Instant::now() + Duration::from_secs(10);
    while !entered_path.exists() {
        assert!(
            Instant::now() < hold_deadline,
            "scripted ACP did not enter HOLD barrier"
        );
        std::thread::yield_now();
    }

    // 3. Legitimate call: lody_session_status_many returns real active state via session/tool-result.
    let (ok_code, ok_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [active_sid] }
            }
        })),
    )
    .unwrap();
    assert_eq!(ok_code, 200, "{ok_body}");
    let ok_json: Value = serde_json::from_str(&ok_body).unwrap();
    assert_eq!(ok_json["ok"], true, "{ok_body}");
    assert_eq!(
        ok_json["result"]["type"], "session/tool-result",
        "{ok_body}"
    );
    assert_eq!(ok_json["result"]["isError"], false, "{ok_body}");
    let content_text = ok_json["result"]["content"][0]["text"]
        .as_str()
        .expect("session/tool-result text");
    let status_payload: Value = serde_json::from_str(content_text).expect("parse status payload");
    let item = &status_payload["items"][0];
    assert_eq!(item["sessionId"], active_sid, "{status_payload}");
    assert_eq!(item["ok"], true, "{status_payload}");
    assert_eq!(
        item["value"]["execution"]["executionState"], "busy",
        "{status_payload}"
    );
    assert_eq!(
        item["value"]["execution"]["phase"], "running",
        "{status_payload}"
    );
    assert_eq!(
        item["value"]["execution"]["activeTurnId"], "turn-call-hold-1",
        "{status_payload}"
    );

    // 4. Real side-effecting call: lody_report_preview_candidate persists candidate observable via /session-control.
    let (preview_code, preview_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_report_preview_candidate",
                "arguments": {
                    "host": "127.0.0.1",
                    "port": 4321,
                    "protocol": "http",
                    "path": "/preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(preview_code, 200, "{preview_body}");
    let preview_json: Value = serde_json::from_str(&preview_body).unwrap();
    assert_eq!(preview_json["ok"], true, "{preview_body}");
    assert_eq!(
        preview_json["result"]["type"], "session/tool-result",
        "{preview_body}"
    );
    assert_eq!(preview_json["result"]["isError"], false, "{preview_body}");
    let preview_tool_out: Value = serde_json::from_str(
        preview_json["result"]["content"][0]["text"]
            .as_str()
            .expect("preview tool text"),
    )
    .unwrap();
    assert_eq!(preview_tool_out["ok"], true, "{preview_tool_out}");
    assert_eq!(
        preview_tool_out["candidate"]["sessionId"], active_sid,
        "{preview_tool_out}"
    );
    assert_eq!(preview_tool_out["candidate"]["port"], 4321);

    // 5. Tool-level failure returns session/tool-result with isError: true.
    let (tool_err_code, tool_err_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [] }
            }
        })),
    )
    .unwrap();
    assert_eq!(tool_err_code, 200, "{tool_err_body}");
    let tool_err_json: Value = serde_json::from_str(&tool_err_body).unwrap();
    assert_eq!(tool_err_json["ok"], true, "{tool_err_body}");
    assert_eq!(tool_err_json["result"]["type"], "session/tool-result");
    assert_eq!(tool_err_json["result"]["isError"], true);
    let err_payload: Value = serde_json::from_str(
        tool_err_json["result"]["content"][0]["text"]
            .as_str()
            .expect("tool err text"),
    )
    .unwrap();
    assert_eq!(
        err_payload["error"]["code"], "INVALID_INPUT",
        "{err_payload}"
    );

    // 6. Disallowed / nonexistent tools, malformed params, and missing workdir for attachments fail explicitly.
    for (label, req_payload, expected_status) in [
        (
            "nonexistent tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "nonexistent_tool", "arguments": {} }
            }),
            400,
        ),
        (
            "non-session host tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "read_file", "arguments": { "path": "a" } }
            }),
            400,
        ),
        (
            "lody_help excluded from session/call-tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_help", "arguments": {} }
            }),
            400,
        ),
        (
            "lody_session_manage share excluded from session/call-tool",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": {
                    "sessionId": active_sid,
                    "name": "lody_session_manage",
                    "arguments": { "action": "share", "arguments": {} }
                }
            }),
            400,
        ),
        (
            "non-object arguments",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": ["bad"] }
            }),
            400,
        ),
        (
            "extra params.userId field rejected",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {}, "userId": "spoof" }
            }),
            400,
        ),
        (
            "missing ownerSessionId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "mismatched ownerSessionId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": "other-session-id",
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "wrong workspaceId",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "ws-other",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "wrong machineId",
            json!({
                "method": "session/call-tool",
                "machineId": "other-machine",
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
            }),
            403,
        ),
        (
            "attachments without session workdir",
            json!({
                "method": "session/call-tool",
                "machineId": fixed_machine_id,
                "workspaceId": "local",
                "ownerSessionId": active_sid,
                "params": {
                    "sessionId": active_sid,
                    "name": "lody_session_chat",
                    "arguments": { "sessionId": active_sid, "prompt": "hi", "attachments": [] }
                }
            }),
            503,
        ),
    ] {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&req_payload),
        )
        .unwrap();
        assert_eq!(code, expected_status, "case '{label}' body={body}");
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["ok"], false, "case '{label}' body={body}");
    }

    // Wrong local IPC token rejected.
    let (unauth_code, _) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        Some("wrong-token"),
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": { "sessionId": active_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(unauth_code, 401);

    // 7. Session driven by a different local userId is rejected in local platform mode.
    let other_barrier = sandbox.path().join("call-tool-other-user-barrier");
    fs::create_dir_all(&other_barrier).unwrap();
    let other_sid = "call-tool-other-user-sess";
    let (other_create_code, other_create_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/create",
            "workspaceId": "local",
            "sessionId": other_sid,
            "userTurnId": "turn-other-user-1",
            "userId": "different-local-user",
            "acpSessionConfig": {
                "cliType": "custom",
                "customAcp": {
                    "command": acp_bin,
                    "args": [&event_log],
                },
                "prompt": format!("[SCRIPTED:HOLD:{}]", other_barrier.display()),
            }
        })),
    )
    .unwrap();
    assert_eq!(other_create_code, 200, "{other_create_body}");
    let other_entered = other_barrier.join("entered");
    let other_deadline = Instant::now() + Duration::from_secs(10);
    while !other_entered.exists() {
        assert!(
            Instant::now() < other_deadline,
            "other-user ACP did not enter HOLD"
        );
        std::thread::yield_now();
    }
    let (other_user_code, other_user_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": { "sessionId": other_sid, "name": "lody_session_list", "arguments": {} }
        })),
    )
    .unwrap();
    assert_eq!(other_user_code, 403, "{other_user_body}");
    let (other_preview_code, other_preview_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": {
                "sessionId": other_sid,
                "name": "lody_report_preview_candidate",
                "arguments": {
                    "targetUrl": "http://127.0.0.1:4321",
                    "label": "forbidden-preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(other_preview_code, 403, "{other_preview_body}");
    let (spoof_param_code, spoof_param_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": other_sid,
            "params": {
                "sessionId": other_sid,
                "name": "lody_report_preview_candidate",
                "userId": "other-user",
                "arguments": {
                    "targetUrl": "http://127.0.0.1:4321",
                    "label": "spoofed-param-preview"
                }
            }
        })),
    )
    .unwrap();
    assert_eq!(spoof_param_code, 400, "{spoof_param_body}");
    fs::write(other_barrier.join("release"), "done").unwrap();

    // 7b. lody_session_manage (non-share action) succeeds over session/call-tool while active.
    let (manage_code, manage_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_manage",
                "arguments": { "action": "pr_list", "arguments": {} }
            }
        })),
    )
    .unwrap();
    assert_eq!(manage_code, 200, "{manage_body}");
    let manage_json: Value = serde_json::from_str(&manage_body).unwrap();
    assert_eq!(manage_json["ok"], true, "{manage_body}");
    assert_eq!(manage_json["result"]["type"], "session/tool-result");
    assert_eq!(manage_json["result"]["isError"], false);

    // 8. Release the active session's HOLD barrier; once idle, session/call-tool must reject.
    fs::write(barrier_dir.join("release"), "done").unwrap();
    let idle_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (hist_code, hist_body) = send_unix_http(
            control_sock,
            "POST",
            "/session-control",
            tok,
            Some(&json!({
                "type": "session/history",
                "workspaceId": "local",
                "sessionId": active_sid,
            })),
        )
        .unwrap();
        let handled = hist_code == 200
            && serde_json::from_str::<Value>(&hist_body)
                .ok()
                .and_then(|v| {
                    v["responses"][0]["items"].as_array().map(|items| {
                        items.iter().any(|item| {
                            item["id"] == "turn-call-hold-1" && item["status"] == "handled"
                        })
                    })
                })
                .unwrap_or(false);
        if handled {
            break;
        }
        assert!(
            Instant::now() < idle_deadline,
            "session did not settle after barrier release"
        );
        std::thread::yield_now();
    }

    let (idle_code, idle_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "method": "session/call-tool",
            "machineId": fixed_machine_id,
            "workspaceId": "local",
            "ownerSessionId": active_sid,
            "params": {
                "sessionId": active_sid,
                "name": "lody_session_status_many",
                "arguments": { "sessionIds": [active_sid] }
            }
        })),
    )
    .unwrap();
    assert_eq!(idle_code, 403, "idle session must be rejected: {idle_body}");
    let idle_json: Value = serde_json::from_str(&idle_body).unwrap();
    assert_eq!(idle_json["ok"], false, "{idle_body}");
    assert_eq!(idle_json["code"], "forbidden", "{idle_body}");
}

#[tokio::test]
async fn execute_session_call_tool_rejects_unauth_or_mismatched_account_before_tool_dispatch() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, MachineId, McpSessionReadOutcome,
        PortError, PortErrorKind, PortResult, SessionId, SessionToolInvocationContext, TurnId,
        UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, SessionCallToolRequest, execute_session_call_tool};
    use parking_lot::Mutex;
    use std::path::PathBuf;
    use std::sync::Arc;

    struct IsolatedAuthService {
        active_turn_user: Mutex<String>,
        authenticated: Mutex<bool>,
        reported_candidates: Mutex<Vec<String>>,
    }

    impl ApplicationService for IsolatedAuthService {
        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::McpGetSessionStatuses { session_ids, .. } => {
                    let items: Vec<Value> = session_ids
                        .into_iter()
                        .map(|sid| json!({ "sessionId": sid, "ok": true, "value": { "execution": { "executionState": "busy" } } }))
                        .collect();
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": items }),
                    }))
                }
                AppQuery::McpListSessions { .. } => {
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": [] }),
                    }))
                }
                _ => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unexpected query in isolated session/call-tool test",
                )),
            }
        }

        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            command: AppCommand,
        ) -> PortResult<AppResponse> {
            match command {
                AppCommand::ReportPreviewCandidate { candidate, .. } => {
                    self.reported_candidates
                        .lock()
                        .push(format!("{}:{}", candidate.session_id.0, candidate.port));
                    Ok(AppResponse::PreviewCandidateReported(candidate))
                }
                _ => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "unexpected command in isolated session/call-tool test",
                )),
            }
        }

        fn resolve_session_tool_invocation_context(
            &self,
            caller: &VerifiedPrincipal,
            workspace_id: &WorkspaceId,
            session_id: &SessionId,
        ) -> PortResult<SessionToolInvocationContext> {
            if !*self.authenticated.lock() {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an authenticated account",
                ));
            }
            let expected_uid = match caller {
                VerifiedPrincipal::LocalHost { account_id, .. }
                | VerifiedPrincipal::AgentSession { account_id, .. } => account_id
                    .as_ref()
                    .map(|u| u.0.trim())
                    .filter(|u| !u.is_empty()),
                _ => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "remote principals cannot invoke local session/call-tool",
                    ));
                }
            }
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an established daemon account",
                )
            })?;
            let turn_uid = self.active_turn_user.lock().clone();
            if turn_uid != expected_uid {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Session tool caller does not match active Turn user",
                ));
            }
            Ok(SessionToolInvocationContext {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                machine_id: MachineId("m-isolated".to_string()),
                turn_id: Some(TurnId("t-1".to_string())),
                requester_user_id: UserId(turn_uid),
                workdir: None,
                fallback_workdir: PathBuf::from("."),
            })
        }
    }

    let svc = Arc::new(IsolatedAuthService {
        active_turn_user: Mutex::new("u-owner".to_string()),
        authenticated: Mutex::new(true),
        reported_candidates: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&svc) as Arc<dyn ApplicationService>, "0.1.0");
    let ws = WorkspaceId("ws-isolated".to_string());
    let sid = SessionId("sess-isolated".to_string());

    // Authorized read-only tool returns real status.
    let ok = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        expected_turn_id: Some("t-1"),
        tool_name: "lody_session_status_many",
        arguments: &json!({ "sessionIds": ["sess-isolated"] }),
    })
    .await
    .expect("authorized user must succeed");
    assert!(!ok.is_error);

    // Mismatched turn user rejects before dispatch and produces zero tool side effects.
    *svc.active_turn_user.lock() = "u-other".to_string();
    let mismatch = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::AgentSession {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            machine_id: MachineId("m-isolated".to_string()),
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        expected_turn_id: Some("t-1"),
        tool_name: "lody_report_preview_candidate",
        arguments: &json!({
            "targetUrl": "http://127.0.0.1:4321",
            "label": "must-not-run"
        }),
    })
    .await
    .expect_err("mismatched turn user must fail");
    assert_eq!(mismatch.kind, PortErrorKind::Forbidden);
    assert!(
        svc.reported_candidates.lock().is_empty(),
        "rejected mismatch must not trigger tool side effects"
    );

    // Unauthenticated daemon fails closed with zero side effects even when turn user matches.
    *svc.active_turn_user.lock() = "u-owner".to_string();
    *svc.authenticated.lock() = false;
    let unauth = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u-owner".to_string())),
        },
        expected_machine_id: "m-isolated",
        workspace_id: ws,
        session_id: sid,
        expected_turn_id: Some("t-1"),
        tool_name: "lody_report_preview_candidate",
        arguments: &json!({
            "targetUrl": "http://127.0.0.1:4321",
            "label": "must-not-run-unauth"
        }),
    })
    .await
    .expect_err("unauthenticated daemon must fail closed");
    assert_eq!(unauth.kind, PortErrorKind::Unauthorized);
    assert!(
        svc.reported_candidates.lock().is_empty(),
        "rejected unauth call must not trigger tool side effects"
    );
}

#[tokio::test]
async fn execute_session_call_tool_propagates_frozen_turn_id_without_trusting_payload() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, MachineId, McpOrchestrationOutcome,
        PortError, PortErrorKind, PortResult, SessionId, SessionToolInvocationContext, TurnId,
        UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, SessionCallToolRequest, execute_session_call_tool};
    use parking_lot::Mutex;
    use std::path::PathBuf;
    use std::sync::Arc;

    struct CaptureOrchestrationService {
        captured_sources: Mutex<Vec<Option<String>>>,
    }

    impl ApplicationService for CaptureOrchestrationService {
        fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused query"))
        }

        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            command: AppCommand,
        ) -> PortResult<AppResponse> {
            match command {
                AppCommand::McpSessionCreate { req } => {
                    self.captured_sources.lock().push(req.source_turn_id);
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "state": "active" }),
                        },
                    ))
                }
                AppCommand::McpSessionChat { req } => {
                    self.captured_sources.lock().push(req.source_turn_id);
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "state": "active" }),
                        },
                    ))
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "unexpected cmd")),
            }
        }

        fn resolve_session_tool_invocation_context(
            &self,
            _caller: &VerifiedPrincipal,
            workspace_id: &WorkspaceId,
            session_id: &SessionId,
        ) -> PortResult<SessionToolInvocationContext> {
            Ok(SessionToolInvocationContext {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                machine_id: MachineId("m-call-tool".to_string()),
                turn_id: Some(TurnId("turn-frozen-42".to_string())),
                requester_user_id: UserId("u-owner".to_string()),
                workdir: None,
                fallback_workdir: PathBuf::from("."),
            })
        }
    }

    let svc = Arc::new(CaptureOrchestrationService {
        captured_sources: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&svc) as Arc<dyn ApplicationService>, "0.1.0");
    let ws = WorkspaceId("ws-call-tool".to_string());
    let sid = SessionId("sess-call-tool".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("u-owner".to_string())),
    };

    let create_out = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &caller,
        expected_machine_id: "m-call-tool",
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        expected_turn_id: Some("turn-frozen-42"),
        tool_name: "lody_session_create",
        arguments: &json!({
            "operationId": "op-ct-1",
            "prompt": "delegate",
            "workContext": { "kind": "chat" },
            "sourceTurnId": "turn-payload-spoof"
        }),
    })
    .await
    .expect("session/call-tool create succeeds");
    assert!(!create_out.is_error);

    let chat_out = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&svc) as Arc<dyn ApplicationService>,
        dispatcher: &dispatcher,
        caller: &caller,
        expected_machine_id: "m-call-tool",
        workspace_id: ws,
        session_id: sid,
        expected_turn_id: Some("turn-frozen-42"),
        tool_name: "lody_session_chat",
        arguments: &json!({
            "operationId": "op-ct-2",
            "sessionId": "target-sess",
            "prompt": "chat",
            "sourceTurnId": "turn-payload-spoof"
        }),
    })
    .await
    .expect("session/call-tool chat succeeds");
    assert!(!chat_out.is_error);

    let captured = svc.captured_sources.lock();
    assert_eq!(
        *captured,
        vec![
            Some("turn-frozen-42".to_string()),
            Some("turn-frozen-42".to_string()),
        ]
    );
}
