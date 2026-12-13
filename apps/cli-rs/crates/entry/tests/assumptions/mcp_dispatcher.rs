use serde_json::{Value, json};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_supports_targeted_help_preview_candidate_queue_and_operations() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, DelegatedResultRecord,
        InboxCategory, PendingInboxInputSummary, PortError, PortErrorKind, PortResult,
        PreviewCandidateRecord, SessionId, TurnId, UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use std::sync::{Arc, Mutex};

    struct StubService {
        previews: Mutex<Vec<PreviewCandidateRecord>>,
        withdrawn: Mutex<Vec<TurnId>>,
    }

    impl ApplicationService for StubService {
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            match cmd {
                AppCommand::ReportPreviewCandidate { candidate, .. } => {
                    self.previews.lock().unwrap().push(candidate.clone());
                    Ok(AppResponse::PreviewCandidateReported(candidate))
                }
                AppCommand::WithdrawQueuedInput {
                    session_id,
                    turn_id,
                    ..
                } => {
                    self.withdrawn.lock().unwrap().push(turn_id.clone());
                    Ok(AppResponse::QueuedInputWithdrawn {
                        session_id,
                        turn_id,
                        withdrawn: true,
                    })
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::ListSessionQueue { session_id, .. } => {
                    Ok(AppResponse::SessionQueueListed {
                        session_id,
                        items: vec![PendingInboxInputSummary {
                            turn_id: TurnId("t_queued_1".to_string()),
                            category: InboxCategory::Human,
                            requester: UserId("u_1".to_string()),
                            prompt_preview: "queued work".to_string(),
                            adapter_id: "claude".to_string(),
                        }],
                    })
                }
                AppQuery::ListOperations { workspace_id, .. } => {
                    Ok(AppResponse::OperationsListed {
                        operations: vec![DelegatedResultRecord {
                            workspace_id,
                            operation_id: "op_9".to_string(),
                            parent_session_id: SessionId("sess_p".to_string()),
                            user_id: UserId("u_1".to_string()),
                            child_session_id: SessionId("sess_c".to_string()),
                            source_turn_id: None,
                            chain_depth: 1,
                            succeeded: true,
                            summary_preview: "ok".to_string(),
                        }],
                    })
                }
                AppQuery::GetOperation {
                    workspace_id,
                    operation_id,
                } => Ok(AppResponse::OperationRead {
                    operation: Some(DelegatedResultRecord {
                        workspace_id,
                        operation_id,
                        parent_session_id: SessionId("sess_p".to_string()),
                        user_id: UserId("u_1".to_string()),
                        child_session_id: SessionId("sess_c".to_string()),
                        source_turn_id: None,
                        chain_depth: 1,
                        succeeded: true,
                        summary_preview: "ok".to_string(),
                    }),
                }),
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let stub = Arc::new(StubService {
        previews: Mutex::new(Vec::new()),
        withdrawn: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_p".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
        source_turn_id: None,
    };

    let help_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "lody_help", "arguments": { "command": "lody_operation" } }
            }),
        )
        .await
        .unwrap();
    let help_text = help_resp["result"]["content"][0]["text"].as_str().unwrap();
    let help_payload: Value = serde_json::from_str(help_text).unwrap();
    assert_eq!(help_payload["tool"]["name"], "lody_operation");

    let preview_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_report_preview_candidate",
                    "arguments": { "host": "127.0.0.1", "port": 5173, "devServerType": "vite" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(preview_resp["result"]["isError"], false);
    assert_eq!(stub.previews.lock().unwrap().len(), 1);
    assert_eq!(stub.previews.lock().unwrap()[0].port, 5173);

    let queue_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "lody_session_queue",
                    "arguments": { "action": "withdraw", "sessionId": "sess_p", "userTurnId": "t_queued_1" }
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(queue_resp["result"]["isError"], false);
    assert_eq!(
        stub.withdrawn.lock().unwrap().as_slice(),
        &[TurnId("t_queued_1".to_string())]
    );

    let op_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "lody_operation",
                    "arguments": { "action": "get", "arguments": { "operationId": "op_9" } }
                }
            }),
        )
        .await
        .unwrap();
    let op_text = op_resp["result"]["content"][0]["text"].as_str().unwrap();
    let op_payload: Value = serde_json::from_str(op_text).unwrap();
    assert_eq!(op_payload["operation"]["operation_id"], "op_9");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_routes_session_read_tools_and_enforces_input_contracts() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, MachineId, McpSessionCancelOutcome,
        McpSessionReadOutcome, McpStructuredError, PortError, PortErrorKind, PortResult, SessionId,
        VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use std::sync::{Arc, Mutex};

    struct SessionReadStub {
        captured: Mutex<Vec<String>>,
    }

    impl ApplicationService for SessionReadStub {
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            match cmd {
                AppCommand::McpCancelSession {
                    invoking_session_id,
                    session_id,
                    ..
                } => {
                    let inv = invoking_session_id
                        .map(|s| s.0)
                        .unwrap_or_else(|| "none".to_string());
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("cancel:{inv}:{session_id}"));
                    match session_id.as_str() {
                        "current" => Ok(AppResponse::McpSessionCancel(
                            McpSessionCancelOutcome::Json {
                                payload: json!({
                                    "ok": true,
                                    "sessionId": inv,
                                    "applied": true,
                                }),
                            },
                        )),
                        "idle-sess" => Ok(AppResponse::McpSessionCancel(
                            McpSessionCancelOutcome::Json {
                                payload: json!({
                                    "ok": true,
                                    "sessionId": "idle-sess",
                                    "applied": false,
                                    "alreadyStopped": true,
                                }),
                            },
                        )),
                        "bob-sess" => Ok(AppResponse::McpSessionCancel(
                            McpSessionCancelOutcome::Error {
                                error: McpStructuredError::new(
                                    "SESSION_MANAGEMENT_DENIED",
                                    "denied",
                                    false,
                                ),
                            },
                        )),
                        _ => Ok(AppResponse::McpSessionCancel(
                            McpSessionCancelOutcome::Error {
                                error: McpStructuredError::new(
                                    "SESSION_NOT_FOUND",
                                    format!("Session not found: {session_id}"),
                                    false,
                                ),
                            },
                        )),
                    }
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::McpListSessions { params, .. } => {
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("list:{:?}", params.execution_state));
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "workspaceId": "ws_1", "sessions": [], "totalReturned": 0, "hasMore": false }),
                    }))
                }
                AppQuery::McpGetSessionStatuses { session_ids, .. } => {
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("status:{}", session_ids.join(",")));
                    Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                        payload: json!({ "items": [{ "sessionId": session_ids[0], "ok": true, "value": { "execution": { "executionState": "busy" } } }] }),
                    }))
                }
                AppQuery::McpGetSessionHistory { params, .. } => {
                    let sid = params.session_id.clone().unwrap_or_default();
                    self.captured
                        .lock()
                        .unwrap()
                        .push(format!("history:{sid}:{:?}", params.format));
                    if params.format.as_deref() == Some("compact") {
                        Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Text {
                            text: format!("# Session {sid}\n\n## User\nhi"),
                        }))
                    } else {
                        Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
                            error: McpStructuredError::new(
                                "SESSION_HISTORY_DENIED",
                                "denied",
                                false,
                            ),
                        }))
                    }
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let stub = Arc::new(SessionReadStub {
        captured: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_cur".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
        source_turn_id: None,
    };

    // tools/list advertises TS schemas
    let list_tools = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
        )
        .await
        .unwrap();
    let tools = list_tools["result"]["tools"].as_array().unwrap();
    let list_schema = tools
        .iter()
        .find(|t| t["name"] == "lody_session_list")
        .unwrap();
    assert!(list_schema["inputSchema"]["properties"]["executionState"].is_object());
    assert!(list_schema["inputSchema"]["properties"]["pullRequest"].is_object());
    let hist_schema = tools
        .iter()
        .find(|t| t["name"] == "lody_session_history")
        .unwrap();
    assert!(hist_schema["inputSchema"]["properties"]["turnId"].is_object());
    assert!(hist_schema["inputSchema"]["properties"]["maxTokens"].is_object());

    // Valid list, status, compact history, and denied error mapping
    let r_list = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                "params": { "name": "lody_session_list", "arguments": { "executionState": "busy", "limit": 10 } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_list["result"]["isError"], false);

    let r_status = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": ["sess_cur"] } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_status["result"]["isError"], false);

    let r_compact = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                "params": { "name": "lody_session_history", "arguments": { "format": "compact" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_compact["result"]["isError"], false);
    assert_eq!(
        r_compact["result"]["content"][0]["text"],
        "# Session sess_cur\n\n## User\nhi"
    );

    let r_denied = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 5, "method": "tools/call",
                "params": { "name": "lody_session_history", "arguments": { "sessionId": "other" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_denied["result"]["isError"], true);
    let err_env: Value =
        serde_json::from_str(r_denied["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(err_env["ok"], false);
    assert_eq!(err_env["error"]["code"], "SESSION_HISTORY_DENIED");

    // Validation rejections: empty sessionIds, >50 sessionIds, unknown field
    let r_empty = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 6, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": [] } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_empty["result"]["isError"], true);
    let empty_env: Value =
        serde_json::from_str(r_empty["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(empty_env["error"]["code"], "INVALID_INPUT");

    let too_many: Vec<String> = (0..51).map(|i| format!("s_{i}")).collect();
    let r_many = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 7, "method": "tools/call",
                "params": { "name": "lody_session_status_many", "arguments": { "sessionIds": too_many } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_many["result"]["isError"], true);

    let r_unknown = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 8, "method": "tools/call",
                "params": { "name": "lody_session_list", "arguments": { "bogusField": 1 } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_unknown["result"]["isError"], true);

    // lody_session_cancel: schema, validation rejections, selector/error mapping, and applied vs alreadyStopped
    let cancel_schema = tools
        .iter()
        .find(|t| t["name"] == "lody_session_cancel")
        .unwrap();
    assert_eq!(cancel_schema["inputSchema"]["additionalProperties"], false);
    assert_eq!(
        cancel_schema["inputSchema"]["required"],
        json!(["sessionId"])
    );

    let r_cancel_empty = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "   " } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_empty["result"]["isError"], true);
    let cancel_empty_env: Value = serde_json::from_str(
        r_cancel_empty["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(cancel_empty_env["ok"], false);
    assert_eq!(cancel_empty_env["error"]["code"], "INVALID_INPUT");

    let r_cancel_extra = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 10, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "current", "bogus": true } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_extra["result"]["isError"], true);

    let r_cancel_cur = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 11, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "current" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_cur["result"]["isError"], false);
    let cancel_cur_env: Value = serde_json::from_str(
        r_cancel_cur["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(cancel_cur_env["ok"], true);
    assert_eq!(cancel_cur_env["sessionId"], "sess_cur");
    assert_eq!(cancel_cur_env["applied"], true);

    let r_cancel_idle = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 12, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "idle-sess" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_idle["result"]["isError"], false);
    let cancel_idle_env: Value = serde_json::from_str(
        r_cancel_idle["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(cancel_idle_env["ok"], true);
    assert_eq!(cancel_idle_env["applied"], false);
    assert_eq!(cancel_idle_env["alreadyStopped"], true);

    let r_cancel_denied = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 13, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "bob-sess" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_denied["result"]["isError"], true);
    let cancel_denied_env: Value = serde_json::from_str(
        r_cancel_denied["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        cancel_denied_env["error"]["code"],
        "SESSION_MANAGEMENT_DENIED"
    );

    let r_cancel_missing = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0", "id": 14, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "random-id" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_cancel_missing["result"]["isError"], true);
    let cancel_missing_env: Value = serde_json::from_str(
        r_cancel_missing["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(cancel_missing_env["error"]["code"], "SESSION_NOT_FOUND");

    // Cross-session principal spoof in context vs principal is rejected before service execution.
    let foreign_principal = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws_1".to_string()),
        session_id: SessionId("sess_other".to_string()),
        machine_id: MachineId("m_1".to_string()),
        account_id: None,
    };
    let r_spoof = dispatcher
        .dispatch_jsonrpc_with_principal(
            &ctx,
            &foreign_principal,
            json!({
                "jsonrpc": "2.0", "id": 15, "method": "tools/call",
                "params": { "name": "lody_session_cancel", "arguments": { "sessionId": "current" } }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r_spoof["result"]["isError"], true);
    let spoof_env: Value =
        serde_json::from_str(r_spoof["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(spoof_env["ok"], false);
    assert_eq!(spoof_env["code"], "FORBIDDEN");

    assert_eq!(
        stub.captured.lock().unwrap().as_slice(),
        &[
            "list:Some(\"busy\")",
            "status:sess_cur",
            "history:sess_cur:Some(\"compact\")",
            "history:other:None",
            "cancel:sess_cur:current",
            "cancel:sess_cur:idle-sess",
            "cancel:sess_cur:bob-sess",
            "cancel:sess_cur:random-id",
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_routes_lody_catalog_and_enforces_contracts() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, McpCatalogOutcome, McpCatalogQuery,
        McpCatalogResourceQuery, McpStructuredError, PortError, PortErrorKind, PortResult,
        ScheduleListResult, ScheduleRecord, SessionId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use lody_ports::{MachineId, ScheduleDestination, ScheduleSummary, UserId};
    use std::sync::{Arc, Mutex};

    struct CatalogStubService {
        calls: Mutex<Vec<String>>,
        fail_next: Mutex<Option<PortError>>,
    }

    impl ApplicationService for CatalogStubService {
        fn execute(
            &self,
            _caller: &VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> PortResult<AppResponse> {
            Err(PortError::new(PortErrorKind::Unavailable, "stub"))
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            if let Some(err) = self.fail_next.lock().unwrap().take() {
                return Err(err);
            }
            match query {
                AppQuery::McpCatalog { params, .. } => {
                    let label = match &params {
                        McpCatalogQuery::Machines(q) => {
                            format!("machines:{:?}:{:?}", q.online_status, q.include_resources)
                        }
                        McpCatalogQuery::Projects(q) => {
                            format!("projects:{:?}:{:?}", q.query, q.kind)
                        }
                        McpCatalogQuery::McpServers(q) => {
                            format!("mcp_servers:{:?}:{:?}", q.query, q.source)
                        }
                        McpCatalogQuery::AgentConfigs(McpCatalogResourceQuery::Get { id }) => {
                            format!("agent_configs:get:{id}")
                        }
                        McpCatalogQuery::AgentConfigs(McpCatalogResourceQuery::List(q)) => {
                            format!("agent_configs:list:{:?}:{:?}", q.query, q.machine_id)
                        }
                        McpCatalogQuery::AgentRoles(McpCatalogResourceQuery::Get { id }) => {
                            format!("agent_roles:get:{id}")
                        }
                        McpCatalogQuery::AgentRoles(McpCatalogResourceQuery::List(q)) => {
                            format!("agent_roles:list:{:?}:{:?}", q.query, q.machine_id)
                        }
                        McpCatalogQuery::Members => "members".to_string(),
                    };
                    self.calls.lock().unwrap().push(label.clone());
                    if matches!(
                        &params,
                        McpCatalogQuery::AgentConfigs(McpCatalogResourceQuery::Get { id })
                            if id == "missing-cfg"
                    ) {
                        return Ok(AppResponse::McpCatalog(McpCatalogOutcome::Error {
                            error: McpStructuredError::new(
                                "NOT_FOUND",
                                "Agent config missing-cfg not found",
                                false,
                            ),
                        }));
                    }
                    Ok(AppResponse::McpCatalog(McpCatalogOutcome::Json {
                        payload: json!({
                            "ok": true,
                            "routed": label,
                            "items": [],
                            "hasMore": false,
                        }),
                    }))
                }
                AppQuery::ListSchedules {
                    filter_query,
                    limit,
                    offset,
                    ..
                } => {
                    self.calls
                        .lock()
                        .unwrap()
                        .push(format!("schedules_list:{filter_query:?}:{limit}:{offset}"));
                    let summary = ScheduleSummary {
                        schedule_id: "sch_1".to_string(),
                        title: "Nightly Check".to_string(),
                        owner_id: UserId("u_1".to_string()),
                        machine_id: MachineId("m_1".to_string()),
                        enabled: true,
                        activation_id: "act_1".to_string(),
                        active_from: 1000,
                        trigger: json!({ "kind": "cron", "expr": "0 * * * *" }),
                        destination: ScheduleDestination::default(),
                        agent_config_id: "cfg_1".to_string(),
                        definition_fingerprint: "fp_1".to_string(),
                        elevated_permissions: false,
                        created_at: None,
                        updated_at: None,
                        scheduled_message: None,
                        project_kind: None,
                        project_key: None,
                    };
                    Ok(AppResponse::SchedulesListed {
                        result: ScheduleListResult {
                            schedules: vec![summary],
                            matched: 1,
                            next_offset: None,
                        },
                    })
                }
                AppQuery::GetSchedule { schedule_id, .. } => {
                    self.calls
                        .lock()
                        .unwrap()
                        .push(format!("schedules_get:{schedule_id}"));
                    if schedule_id == "missing-sch" {
                        return Ok(AppResponse::ScheduleRead { schedule: None });
                    }
                    let rec: ScheduleRecord = serde_json::from_value(json!({
                        "scheduleId": schedule_id,
                        "workspaceId": "ws_1",
                        "sessionId": null,
                        "authorUserId": "u_1",
                        "title": "Nightly Check",
                        "rule": { "kind": "cron", "expr": "0 * * * *" },
                        "promptText": "Run health check",
                        "enabled": true,
                        "contentRevision": 2
                    }))
                    .expect("schedule record");
                    Ok(AppResponse::ScheduleRead {
                        schedule: Some(rec),
                    })
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let stub = Arc::new(CatalogStubService {
        calls: Mutex::new(Vec::new()),
        fail_next: Mutex::new(None),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_cur".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
        source_turn_id: None,
    };

    // 1. Verify lody_catalog schema advertised in tools/list.
    let list_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
        )
        .await
        .expect("tools/list");
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    let catalog_tool = tools
        .iter()
        .find(|t| t["name"] == "lody_catalog")
        .expect("lody_catalog tool definition");
    assert_eq!(catalog_tool["inputSchema"]["additionalProperties"], false);
    assert_eq!(
        catalog_tool["inputSchema"]["properties"]["action"]["enum"],
        json!([
            "machines",
            "projects",
            "mcp_servers",
            "agent_configs",
            "agent_roles",
            "schedules",
            "members"
        ])
    );

    let parse_envelope = |resp: &Value| -> Value {
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text envelope");
        serde_json::from_str(text).expect("valid envelope json")
    };

    // 2. Route each supported catalog action cleanly.
    let valid_calls = [
        (
            2,
            json!({ "action": "machines", "arguments": { "onlineStatus": "offline", "includeResources": true } }),
        ),
        (
            3,
            json!({ "action": "projects", "arguments": { "query": "missing-repo", "kind": "local" } }),
        ),
        (
            4,
            json!({ "action": "mcp_servers", "arguments": { "source": "official" } }),
        ),
        (
            5,
            json!({ "action": "agent_configs", "arguments": { "machineId": "m_1" } }),
        ),
        (
            6,
            json!({ "action": "agent_roles", "arguments": { "id": "role-1" } }),
        ),
        (7, json!({ "action": "members" })),
        (
            8,
            json!({ "action": "schedules", "arguments": { "query": "nightly", "limit": 5, "offset": 0 } }),
        ),
        (
            9,
            json!({ "action": "schedules", "arguments": { "scheduleId": "sch_1" } }),
        ),
    ];
    for (id, args) in valid_calls {
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/call",
                    "params": { "name": "lody_catalog", "arguments": args }
                }),
            )
            .await
            .expect("valid catalog dispatch");
        assert_eq!(resp["result"]["isError"], false, "id {id}: {resp}");
    }

    assert_eq!(
        stub.calls.lock().unwrap().as_slice(),
        &[
            "machines:Some(Offline):Some(true)",
            "projects:Some(\"missing-repo\"):Some(Local)",
            "mcp_servers:None:Some(Official)",
            "agent_configs:list:None:Some(\"m_1\")",
            "agent_roles:get:role-1",
            "members",
            "schedules_list:Some(\"nightly\"):5:0",
            "schedules_get:sch_1",
        ]
    );

    // 3. Schedule missing returns structured NOT_FOUND; Outcome::Error propagates cleanly.
    let missing_sch = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": { "name": "lody_catalog", "arguments": { "action": "schedules", "arguments": { "scheduleId": "missing-sch" } } }
            }),
        )
        .await
        .expect("missing schedule");
    assert_eq!(missing_sch["result"]["isError"], true);
    assert_eq!(parse_envelope(&missing_sch)["error"]["code"], "NOT_FOUND");

    let missing_cfg = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": { "name": "lody_catalog", "arguments": { "action": "agent_configs", "arguments": { "id": "missing-cfg" } } }
            }),
        )
        .await
        .expect("missing cfg");
    assert_eq!(missing_cfg["result"]["isError"], true);
    assert_eq!(parse_envelope(&missing_cfg)["error"]["code"], "NOT_FOUND");

    // 4. Reject invalid actions, unknown fields, null fields, and incompatible filters BEFORE calling service.
    let calls_before = stub.calls.lock().unwrap().len();
    let invalid_cases = [
        json!({}),
        json!({ "action": "unknown_action" }),
        json!({ "action": "machines", "bogusField": 1 }),
        json!({ "action": "machines", "arguments": { "bogusNested": true } }),
        json!({ "action": "machines", "arguments": { "onlineStatus": null } }),
        json!({ "action": "projects", "arguments": { "kind": "github", "machineId": "m_1" } }),
        json!({ "action": "agent_configs", "arguments": { "id": "cfg_1", "query": "claude" } }),
        json!({ "action": "schedules", "arguments": { "limit": 0 } }),
        json!({ "action": "schedules", "arguments": { "scheduleId": "sch_1", "query": "x" } }),
    ];
    for (idx, bad_args) in invalid_cases.into_iter().enumerate() {
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 100 + idx,
                    "method": "tools/call",
                    "params": { "name": "lody_catalog", "arguments": bad_args }
                }),
            )
            .await
            .expect("invalid catalog call");
        assert_eq!(resp["result"]["isError"], true, "case {idx}: {resp}");
        assert_eq!(parse_envelope(&resp)["error"]["code"], "INVALID_INPUT");
    }
    assert_eq!(
        stub.calls.lock().unwrap().len(),
        calls_before,
        "invalid lody_catalog inputs must not reach ApplicationService"
    );

    // 5. Forbidden / unavailable port errors map to structured MCP errors.
    *stub.fail_next.lock().unwrap() = Some(PortError::new(
        PortErrorKind::Forbidden,
        "session scope denied",
    ));
    let forbidden_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 200,
                "method": "tools/call",
                "params": { "name": "lody_catalog", "arguments": { "action": "machines" } }
            }),
        )
        .await
        .expect("forbidden dispatch");
    assert_eq!(forbidden_resp["result"]["isError"], true);
    let forbidden_env = parse_envelope(&forbidden_resp);
    assert_eq!(forbidden_env["error"]["code"], "FORBIDDEN");
    assert_eq!(forbidden_env["error"]["retryable"], false);

    *stub.fail_next.lock().unwrap() =
        Some(PortError::capability_unavailable("githubRepositoryCatalog"));
    let cap_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 201,
                "method": "tools/call",
                "params": { "name": "lody_catalog", "arguments": { "action": "projects", "arguments": { "kind": "github" } } }
            }),
        )
        .await
        .expect("capability unavailable dispatch");
    assert_eq!(cap_resp["result"]["isError"], true);
    let cap_env = parse_envelope(&cap_resp);
    assert_eq!(cap_env["error"]["retryable"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_dispatcher_advertises_18_tools_and_routes_d20_extra_tools() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, ApplicationService, McpAgentRoleProposalCommand,
        McpOrchestrationOutcome, McpSessionManageAction, PortError, PortErrorKind, PortResult,
        SessionId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_entry::{McpDispatcher, McpRequestContext};
    use std::sync::{Arc, Mutex};

    struct ExtraToolsStub {
        calls: Mutex<Vec<String>>,
    }

    impl ApplicationService for ExtraToolsStub {
        fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            match cmd {
                AppCommand::McpOperationCancel { req } => {
                    let label = format!("operation_cancel:{}", req.operation_id);
                    self.calls.lock().unwrap().push(label.clone());
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "ok": true, "routed": label }),
                        },
                    ))
                }
                AppCommand::McpConfigureServer { req } => {
                    let label = format!("mcp_configure:{}", req.name);
                    self.calls.lock().unwrap().push(label.clone());
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "ok": true, "routed": label }),
                        },
                    ))
                }
                AppCommand::McpAgentRolePropose { req } => {
                    let action_str = match req.command {
                        McpAgentRoleProposalCommand::Create { .. } => "create",
                        McpAgentRoleProposalCommand::Update { .. } => "update",
                    };
                    let label = format!("agent_role:{action_str}");
                    self.calls.lock().unwrap().push(label.clone());
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "ok": true, "routed": label }),
                        },
                    ))
                }
                AppCommand::McpSessionManage { req } => {
                    let action_str = match req.action {
                        McpSessionManageAction::RenameSingle { .. }
                        | McpSessionManageAction::RenameMany { .. } => "rename",
                        McpSessionManageAction::ArchiveSingle { .. }
                        | McpSessionManageAction::ArchiveMany { .. } => "archive",
                        McpSessionManageAction::SetParent { .. } => "set_parent",
                        McpSessionManageAction::SettleSingle { .. }
                        | McpSessionManageAction::SettleMany { .. } => "settle",
                        McpSessionManageAction::Share { .. } => "share",
                        McpSessionManageAction::PrLink { .. } => "pr_link",
                        McpSessionManageAction::PrUnlink { .. } => "pr_unlink",
                        McpSessionManageAction::PrList => "pr_list",
                    };
                    let label = format!("session_manage:{action_str}");
                    self.calls.lock().unwrap().push(label.clone());
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "ok": true, "routed": label }),
                        },
                    ))
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }

        fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
            match query {
                AppQuery::McpSessionCreateOptions { req } => {
                    let label = format!("create_options:{:?}", req.machine_id);
                    self.calls.lock().unwrap().push(label.clone());
                    Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Json {
                            payload: json!({ "ok": true, "routed": label }),
                        },
                    ))
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
            }
        }
    }

    let parse_text_env = |resp: &Value| -> Value {
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("mcp text content");
        serde_json::from_str(text).expect("valid envelope json")
    };

    let stub = Arc::new(ExtraToolsStub {
        calls: Mutex::new(Vec::new()),
    });
    let dispatcher = McpDispatcher::new(Arc::clone(&stub) as Arc<dyn ApplicationService>, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess_cur".to_string()),
        workspace_id: WorkspaceId("ws_1".to_string()),
        machine_id: "m_1".to_string(),
        workdir: "/tmp".to_string(),
        source_turn_id: None,
    };

    // 1. Inventory & readOnlyHint contract.
    let list_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
        )
        .await
        .expect("tools/list");
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    let mut names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().expect("tool name"))
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        vec![
            "lody_agent_role",
            "lody_automation",
            "lody_catalog",
            "lody_help",
            "lody_mcp_configure",
            "lody_operation",
            "lody_operation_cancel",
            "lody_report_preview_candidate",
            "lody_schedule",
            "lody_session_cancel",
            "lody_session_chat",
            "lody_session_create",
            "lody_session_create_options",
            "lody_session_history",
            "lody_session_list",
            "lody_session_manage",
            "lody_session_queue",
            "lody_session_status_many",
        ]
    );
    for unimplemented in [
        "lody_feedback",
        "lody_simulator_preview",
        "lody_today",
        "lody_today_edit",
        "lody_upload",
    ] {
        assert!(
            !names.contains(&unimplemented),
            "unimplemented tool {unimplemented} must not be exposed"
        );
    }
    let manage_tool = tools
        .iter()
        .find(|t| t["name"] == "lody_session_manage")
        .expect("lody_session_manage advertised");
    let expected_manage_actions = json!([
        "rename",
        "archive",
        "set_parent",
        "settle",
        "pr_link",
        "pr_unlink",
        "pr_list"
    ]);
    assert_eq!(
        manage_tool["inputSchema"]["properties"]["action"]["enum"],
        expected_manage_actions
    );
    assert!(
        !manage_tool["description"]
            .as_str()
            .unwrap_or_default()
            .contains("share"),
        "lody_session_manage description must not advertise share"
    );
    assert!(
        !manage_tool["inputSchema"]["properties"]["action"]["description"]
            .as_str()
            .unwrap_or_default()
            .contains("share"),
        "lody_session_manage action description must not advertise share"
    );
    let help_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "lody_help", "arguments": { "command": "lody_session_manage" } }
            }),
        )
        .await
        .expect("lody_help lody_session_manage");
    assert_eq!(help_resp["result"]["isError"], false);
    let help_env = parse_text_env(&help_resp);
    assert_eq!(
        help_env["tool"]["inputSchema"]["properties"]["action"]["enum"],
        expected_manage_actions
    );
    assert!(
        !help_env["tool"]["description"]
            .as_str()
            .unwrap_or_default()
            .contains("share"),
        "lody_help description must not advertise share"
    );
    let mut readonly_names: Vec<&str> = tools
        .iter()
        .filter(|t| t["annotations"]["readOnlyHint"] == true)
        .map(|t| t["name"].as_str().expect("tool name"))
        .collect();
    readonly_names.sort_unstable();
    assert_eq!(
        readonly_names,
        vec![
            "lody_catalog",
            "lody_help",
            "lody_operation",
            "lody_session_history",
            "lody_session_list",
            "lody_session_status_many",
        ]
    );

    // 2. Client/parser validation rejects bad arguments before ApplicationService.
    let invalid_cases = [
        ("lody_operation_cancel", json!({})),
        ("lody_operation_cancel", json!({ "operationId": "   " })),
        ("lody_session_create_options", json!({ "extra": 1 })),
        (
            "lody_mcp_configure",
            json!({
                "name": "bad",
                "connection": {
                    "transport": "stdio",
                    "command": "node",
                    "env": { "SECRET": "plaintext-must-fail" }
                }
            }),
        ),
        (
            "lody_agent_role",
            json!({ "action": "delete", "arguments": { "roleId": "r_1" } }),
        ),
        (
            "lody_session_manage",
            json!({ "action": "rename", "arguments": { "sessionId": "s_1", "title": "t", "items": [] } }),
        ),
        (
            "lody_session_manage",
            json!({ "action": "share", "arguments": {} }),
        ),
        (
            "lody_session_manage",
            json!({ "action": "share", "arguments": { "requestId": "req_s1", "purpose": "review" } }),
        ),
        (
            "lody_session_manage",
            json!({ "action": "bogus", "arguments": {} }),
        ),
    ];
    for (idx, (tool, bad_args)) in invalid_cases.into_iter().enumerate() {
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 100 + idx,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": bad_args }
                }),
            )
            .await
            .expect("invalid call");
        assert_eq!(
            resp["result"]["isError"], true,
            "case {idx} ({tool}): {resp}"
        );
        let env = parse_text_env(&resp);
        assert_eq!(env["error"]["code"], "INVALID_INPUT");
        if tool == "lody_session_manage" {
            let msg = env["error"]["message"].as_str().unwrap_or_default();
            if let Some((_, supported)) = msg.split_once("actions:") {
                assert!(
                    !supported.contains("share"),
                    "lody_session_manage help must not list share: {msg}"
                );
            }
        }
    }
    assert!(
        stub.calls.lock().unwrap().is_empty(),
        "invalid inputs must not reach ApplicationService"
    );

    // 3. Valid calls dispatch cleanly to ApplicationService.
    let valid_cases = [
        (
            "lody_operation_cancel",
            json!({ "operationId": "op_cancel_1" }),
            "operation_cancel:op_cancel_1",
        ),
        (
            "lody_session_create_options",
            json!({ "machineId": "m_target" }),
            "create_options:Some(\"m_target\")",
        ),
        (
            "lody_mcp_configure",
            json!({
                "name": "Linear",
                "description": "Issue sync",
                "connection": {
                    "transport": "http",
                    "url": "https://mcp.example.com/sse",
                    "bearerToken": "${LINEAR_API_KEY}"
                }
            }),
            "mcp_configure:Linear",
        ),
        (
            "lody_agent_role",
            json!({
                "action": "create",
                "arguments": {
                    "requestId": "req_role_1",
                    "name": "Reviewer",
                    "machineId": "m_1",
                    "agentConfigId": "cfg_1",
                    "promptPrefix": "Review PR diffs carefully."
                }
            }),
            "agent_role:create",
        ),
        (
            "lody_session_manage",
            json!({ "action": "pr_list", "arguments": {} }),
            "session_manage:pr_list",
        ),
    ];
    for (idx, (tool, args, expected)) in valid_cases.into_iter().enumerate() {
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 200 + idx,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": args }
                }),
            )
            .await
            .expect("valid call");
        assert_eq!(
            resp["result"]["isError"], false,
            "case {idx} ({tool}): {resp}"
        );
        assert_eq!(parse_text_env(&resp)["routed"], expected);
    }
}
