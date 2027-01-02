#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::super::*;

#[cfg(unix)]
#[tokio::test]
async fn d04_machine_rpc_and_ipc_cancel_propagate_target_fields_and_pause_inbox() {
    use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct RecordedCancel {
        session_id: String,
        turn_id: Option<String>,
        subagent_task_id: Option<String>,
        cancel_id: Option<String>,
        pause_inbox: bool,
    }

    struct RecordingCancelService {
        ids: Arc<SequentialIdGenerator>,
        clock: Arc<VirtualClock>,
        cancels: parking_lot::Mutex<Vec<RecordedCancel>>,
        fail_conflict: std::sync::atomic::AtomicBool,
    }

    impl ApplicationService for RecordingCancelService {
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            match cmd {
                AppCommand::CancelSession {
                    session_id,
                    turn_id,
                    subagent_task_id,
                    cancel_id,
                    pause_inbox,
                    ..
                } => {
                    self.cancels.lock().push(RecordedCancel {
                        session_id: session_id.0.clone(),
                        turn_id: turn_id.map(|t| t.0),
                        subagent_task_id,
                        cancel_id,
                        pause_inbox,
                    });
                    if self.fail_conflict.load(std::sync::atomic::Ordering::SeqCst) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "The parent turn is no longer active.",
                        ));
                    }
                    Ok(AppResponse::SessionCancelled {
                        session_id,
                        applied: true,
                    })
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "unused")),
            }
        }

        fn query(&self, _caller: &VerifiedPrincipal, _query: AppQuery) -> PortResult<AppResponse> {
            Ok(AppResponse::TerminalAck)
        }

        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }

        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }
    }

    let svc = Arc::new(RecordingCancelService {
        ids: Arc::new(SequentialIdGenerator::new(1)),
        clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        cancels: parking_lot::Mutex::new(Vec::new()),
        fail_conflict: std::sync::atomic::AtomicBool::new(false),
    });
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let app_svc = Arc::clone(&svc) as Arc<dyn ApplicationService>;

    // 1. machine-rpc (`dispatch_machine_rpc_value`) cases:
    let rpc_res_1 = crate::host::dispatch_machine_rpc_value(
        Arc::clone(&app_svc),
        "m-local",
        caller.clone(),
        lody_app::WorkspaceId("ws-d04".to_string()),
        "session/cancel",
        None,
        &json!({
            "sessionId": "s-1",
            "turnId": "turn-a",
            "subagentTaskId": "sub-1",
            "cancelId": "cid-1"
        }),
    )
    .await
    .expect("rpc cancel 1");
    assert_eq!(
        rpc_res_1,
        json!({
            "type": "session/cancel_response",
            "sessionId": "s-1",
            "success": true
        })
    );

    let _ = crate::host::dispatch_machine_rpc_value(
        Arc::clone(&app_svc),
        "m-local",
        caller.clone(),
        lody_app::WorkspaceId("ws-d04".to_string()),
        "session/cancel",
        None,
        &json!({ "sessionId": "s-1", "turnId": "turn-a" }),
    )
    .await
    .expect("rpc cancel legacy no cancelId");

    let _ = crate::host::dispatch_machine_rpc_value(
        Arc::clone(&app_svc),
        "m-local",
        caller,
        lody_app::WorkspaceId("ws-d04".to_string()),
        "session/cancel",
        None,
        &json!({ "sessionId": "s-1", "cancelId": "cid-2", "pauseInbox": false }),
    )
    .await
    .expect("rpc cancel pauseInbox false");

    // 2. HTTP `/session-control` UDS server cases:
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("d04.sock");
    ensure_private_dir_entry(sock_path.parent().expect("parent")).expect("0700 dir");
    let listener = tokio::net::UnixListener::bind(&sock_path).expect("bind uds");
    fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).expect("0600 sock");
    let owner_uid = fs::metadata(&sock_path).expect("stat sock").uid();

    let shutdown = CancellationToken::new();
    let tracker = TaskTracker::new();
    let token = "tok-d04".to_string();
    let shared = Arc::new(ServerState {
        service: Arc::clone(&app_svc),
        mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
            Arc::clone(&app_svc),
            "0.1.0",
        )),
        data_plane: None,
        machine_id: "m-local".to_string(),
        local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
        data_dir: dir.path().to_path_buf(),
        home_dir: dir.path().to_string_lossy().into_owned(),
        version: "0.1.0".to_string(),
        token: token.clone(),
        supervisor: None,
        shutdown: shutdown.clone(),
        task_tracker: tracker.clone(),
    });
    let server_shutdown = shutdown.clone();
    let server_task = tokio::spawn(async move {
        axum::serve(
            PeerCredUnixListener {
                inner: listener,
                owner_uid,
            },
            build_control_router(shared),
        )
        .with_graceful_shutdown(async move {
            server_shutdown.cancelled().await;
        })
        .await
        .expect("serve control");
    });

    let send_ctrl = |payload: Value| {
        let sock = sock_path.clone();
        let tok = token.clone();
        tokio::task::spawn_blocking(move || {
            send_unix_http(
                &sock,
                "POST",
                "/session-control",
                Some(&tok),
                Some(&payload),
            )
        })
    };

    let (st_empty, body_empty) = send_ctrl(json!({
        "type": "session/cancel",
        "workspaceId": "ws-d04",
        "sessionId": "   "
    }))
    .await
    .unwrap()
    .unwrap();
    assert_eq!(st_empty, 400);
    let parsed_empty: Value = serde_json::from_str(&body_empty).unwrap();
    assert!(
        parsed_empty["error"].as_str().is_some()
            || parsed_empty["error"]["message"].as_str().is_some(),
        "empty sessionId must return error payload: {body_empty}"
    );

    let (st_ok, body_ok) = send_ctrl(json!({
        "type": "session/cancel",
        "workspaceId": "ws-d04",
        "sessionId": "s-1",
        "turnId": "assistant-turn-b",
        "pauseInbox": true
    }))
    .await
    .unwrap()
    .unwrap();
    assert_eq!(st_ok, 200);
    let ok_json: Value = serde_json::from_str(&body_ok).unwrap();
    assert_eq!(ok_json["ok"], true);
    assert_eq!(ok_json["responses"][0]["type"], "session/cancel_response");
    assert_eq!(ok_json["responses"][0]["success"], true);

    svc.fail_conflict
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let (st_sub, body_sub) = send_ctrl(json!({
        "type": "session/cancel",
        "workspaceId": "ws-d04",
        "sessionId": "s-1",
        "turnId": "turn-stale",
        "subagentTaskId": "sub-9"
    }))
    .await
    .unwrap()
    .unwrap();
    assert_eq!(st_sub, 200);
    let sub_json: Value = serde_json::from_str(&body_sub).unwrap();
    assert_eq!(sub_json["ok"], true);
    assert_eq!(sub_json["responses"][0]["type"], "session/cancel_response");
    assert_eq!(sub_json["responses"][0]["success"], false);
    assert_eq!(
        sub_json["responses"][0]["error"],
        "The parent turn is no longer active."
    );

    shutdown.cancel();
    server_task.await.expect("server join");

    let recorded = svc.cancels.lock().clone();
    assert_eq!(
        recorded,
        vec![
            RecordedCancel {
                session_id: "s-1".into(),
                turn_id: Some("turn-a".into()),
                subagent_task_id: Some("sub-1".into()),
                cancel_id: Some("cid-1".into()),
                pause_inbox: true,
            },
            RecordedCancel {
                session_id: "s-1".into(),
                turn_id: Some("turn-a".into()),
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
            RecordedCancel {
                session_id: "s-1".into(),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("cid-2".into()),
                pause_inbox: false,
            },
            RecordedCancel {
                session_id: "s-1".into(),
                turn_id: Some("assistant-turn-b".into()),
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: true,
            },
            RecordedCancel {
                session_id: "s-1".into(),
                turn_id: Some("turn-stale".into()),
                subagent_task_id: Some("sub-9".into()),
                cancel_id: None,
                pause_inbox: false,
            },
        ]
    );
}

#[tokio::test]
async fn machine_rpc_session_fork_round_trips_the_fork_response_envelope() {
    use lody_app::{
        ClockPort, IdGeneratorPort, SequentialIdGenerator, SessionForkPort, SessionForkResponse,
        SessionForkSpec, VirtualClock,
    };

    struct RecordingFork(parking_lot::Mutex<Vec<(String, SessionForkSpec)>>);
    impl SessionForkPort for RecordingFork {
        fn fork_session(
            &self,
            _caller: &VerifiedPrincipal,
            workspace_id: &lody_app::WorkspaceId,
            spec: &SessionForkSpec,
        ) -> PortResult<SessionForkResponse> {
            self.0.lock().push((workspace_id.0.clone(), spec.clone()));
            Ok(SessionForkResponse::completed(
                &spec.source_session_id,
                &spec.target_session_id,
                Vec::new(),
            ))
        }
    }
    struct ForkService {
        fork: Option<Arc<RecordingFork>>,
    }
    impl ApplicationService for ForkService {
        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::new(VirtualClock::new(1))
        }
        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::new(SequentialIdGenerator::new(1))
        }
        fn session_fork(&self) -> Option<Arc<dyn SessionForkPort>> {
            self.fork
                .as_ref()
                .map(|f| Arc::clone(f) as Arc<dyn SessionForkPort>)
        }
    }

    async fn call(svc: Arc<dyn ApplicationService>, params: Value) -> (u16, Value) {
        let dir = tempfile::tempdir().expect("tempdir");
        let shared = Arc::new(ServerState {
            mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
                Arc::clone(&svc),
                "0.1.0",
            )),
            service: svc,
            data_plane: None,
            supervisor: None,
            machine_id: "m-local".to_string(),
            local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
            data_dir: dir.path().to_path_buf(),
            home_dir: dir.path().to_string_lossy().into_owned(),
            version: "0.1.0".to_string(),
            token: "tok".to_string(),
            shutdown: CancellationToken::new(),
            task_tracker: TaskTracker::new(),
        });
        let mut headers = HeaderMap::new();
        headers.insert(IPC_TOKEN_HEADER, "tok".parse().expect("header"));
        let raw_body = serde_json::to_vec(&json!({
            "machineId": "m-local",
            "workspaceId": "ws-fork",
            "method": "session/fork",
            "params": params,
        }))
        .expect("serialize request");
        let resp = crate::machine_rpc_ipc::handle_machine_rpc(
            State(shared),
            headers,
            axum::body::Bytes::from(raw_body),
        )
        .await
        .into_response();
        let status = resp.status().as_u16();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("body");
        (status, serde_json::from_slice(&bytes).expect("json body"))
    }

    let params = json!({
        "sourceSessionId": "src",
        "sourceTurnId": "a1",
        "targetSessionId": "dst",
        "requestedByUserId": "u-local",
        "targetContext": { "kind": "new-worktree", "acknowledgeDirtySource": true },
    });
    let fork = Arc::new(RecordingFork(parking_lot::Mutex::new(Vec::new())));
    let (status, body) = call(
        Arc::new(ForkService {
            fork: Some(Arc::clone(&fork)),
        }),
        params.clone(),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], true, "{body}");
    assert_eq!(body["result"]["type"], "session/fork_response");
    assert_eq!(body["result"]["disposition"], "completed");
    assert_eq!(body["result"]["targetSessionId"], "dst");
    let recorded = fork.0.lock().clone();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].0, "ws-fork");
    assert!(recorded[0].1.is_new_worktree());

    let (_, unavailable) = call(Arc::new(ForkService { fork: None }), params).await;
    assert_eq!(unavailable["result"]["success"], false);
    assert_eq!(unavailable["result"]["error"]["code"], "FORK_UNAVAILABLE");

    let (bad_status, _) = call(
        Arc::new(ForkService { fork: None }),
        json!({ "sourceSessionId": "src" }),
    )
    .await;
    assert_eq!(bad_status, 400, "invalid fork params are rejected");
}

#[tokio::test]
async fn machine_rpc_preserves_session_controls_and_binds_queue_authority() {
    use lody_app::{ClockPort, IdGeneratorPort, SequentialIdGenerator, VirtualClock};

    struct ControlService;
    impl ApplicationService for ControlService {
        fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn query(&self, _: &VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::new(VirtualClock::new(1))
        }
        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::new(SequentialIdGenerator::new(1))
        }
        fn verified_session_control(
            &self,
            principal: &VerifiedPrincipal,
            workspace_id: &lody_app::WorkspaceId,
            method: &str,
            params: Value,
        ) -> PortResult<Value> {
            Ok(json!([
                workspace_id.0,
                method,
                params,
                principal.effective_user_id().map(|id| &id.0)
            ]))
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let svc: Arc<dyn ApplicationService> = Arc::new(ControlService);
    let shared = Arc::new(ServerState {
        mcp_dispatcher: Arc::new(crate::mcp_http::McpDispatcher::new(
            Arc::clone(&svc),
            "0.1.0",
        )),
        service: svc,
        data_plane: None,
        supervisor: None,
        machine_id: "m-local".to_string(),
        local_user_id: Arc::new(parking_lot::RwLock::new("u-local".to_string())),
        data_dir: dir.path().to_path_buf(),
        home_dir: dir.path().to_string_lossy().into_owned(),
        version: "0.1.0".to_string(),
        token: "tok".to_string(),
        shutdown: CancellationToken::new(),
        task_tracker: TaskTracker::new(),
    });
    let mut headers = HeaderMap::new();
    headers.insert(IPC_TOKEN_HEADER, "tok".parse().expect("header"));
    for (method, bound) in [
        ("session/terminate", "s1"),
        ("session/edit-and-resend", "s1"),
        ("session/queue-operation", "s1"),
        ("session/queue-operation", "s2"),
    ] {
        let params = if method == "session/queue-operation" {
            // A supplied userId must never become the principal.
            json!({"sessionId":"s1","userId":"another","machineId":"m-local",
                "operationId":"resolve:q","command":{"action":"resolveEnqueue","inputId":"q"}})
        } else {
            json!({"sessionId":"s1"})
        };
        let raw_body = serde_json::to_vec(&json!({
            "machineId": "m-local",
            "workspaceId": "ws-control",
            "method": method,
            "ownerSessionId": bound,
            "params": params,
        }))
        .expect("serialize request");
        let resp = crate::machine_rpc_ipc::handle_machine_rpc(
            State(Arc::clone(&shared)),
            headers.clone(),
            axum::body::Bytes::from(raw_body),
        )
        .await
        .into_response();
        if bound != "s1" {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            continue;
        }
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("body");
        let body: Value = serde_json::from_slice(&bytes).expect("json body");
        assert_eq!(body["ok"], true, "{body}");
        assert_eq!(
            body["result"],
            json!(["ws-control", method, params, "u-local"])
        );
    }
}
