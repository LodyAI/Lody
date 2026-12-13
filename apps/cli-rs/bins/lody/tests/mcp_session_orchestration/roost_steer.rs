use super::*;

struct CrashableInbox {
    inner: Arc<SqliteStore>,
    fail_durable_ops: Mutex<BTreeSet<String>>,
    fail_settle_ops: Mutex<BTreeSet<String>>,
    captured_accepts: Mutex<BTreeMap<String, AcceptOperationRequest>>,
}

impl CrashableInbox {
    fn new(inner: Arc<SqliteStore>) -> Self {
        Self {
            inner,
            fail_durable_ops: Mutex::new(BTreeSet::new()),
            fail_settle_ops: Mutex::new(BTreeSet::new()),
            captured_accepts: Mutex::new(BTreeMap::new()),
        }
    }
}

impl InboxStorePort for CrashableInbox {
    fn store_name(&self) -> &'static str {
        self.inner.store_name()
    }
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        self.inner.admit_turn(input)
    }
    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        self.inner.claim_next_runnable(ws, sid)
    }
    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        self.inner.update_submission_stage(ws, sid, tid, stage)
    }
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.inner.set_inbox_paused(ws, sid, paused)
    }
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }
    fn find_ended_active_claims(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<TurnId>> {
        self.inner.find_ended_active_claims(ws, sid)
    }
    fn record_delegated_result(&self, record: &DelegatedResultRecord) -> PortResult<bool> {
        self.inner.record_delegated_result(record)
    }
    fn list_pending_inbox_inputs(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<lody_ports::PendingInboxInputSummary>> {
        self.inner.list_pending_inbox_inputs(ws, sid)
    }
    fn withdraw_pending_inbox_input(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        self.inner.withdraw_pending_inbox_input(ws, sid, tid)
    }
    fn list_delegated_results(
        &self,
        ws: &WorkspaceId,
        parent: Option<&SessionId>,
        limit: usize,
    ) -> PortResult<Vec<DelegatedResultRecord>> {
        self.inner.list_delegated_results(ws, parent, limit)
    }
    fn get_delegated_result_by_operation(
        &self,
        ws: &WorkspaceId,
        op_id: &str,
    ) -> PortResult<Option<DelegatedResultRecord>> {
        self.inner.get_delegated_result_by_operation(ws, op_id)
    }
    fn is_unbatched_automation_orphan_candidate(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        self.inner
            .is_unbatched_automation_orphan_candidate(ws, sid, tid)
    }
    fn adopt_unbatched_automation_turn(
        &self,
        input: &AdmittedTurnInput,
    ) -> PortResult<AdmissionVerdict> {
        self.inner.adopt_unbatched_automation_turn(input)
    }
    fn accept_or_match_operation(
        &self,
        req: &AcceptOperationRequest,
    ) -> PortResult<AcceptOperationOutcome> {
        self.captured_accepts
            .lock()
            .expect("captured")
            .insert(req.operation_id.clone(), req.clone());
        self.inner.accept_or_match_operation(req)
    }
    fn get_operation_for_requester(
        &self,
        req_sid: &str,
        op_id: &str,
    ) -> PortResult<Option<StoredOperationRecord>> {
        self.inner.get_operation_for_requester(req_sid, op_id)
    }
    fn list_operations_for_requester(
        &self,
        req_sid: &str,
        state: Option<OperationState>,
        limit: usize,
        cursor: Option<&str>,
    ) -> PortResult<(Vec<StoredOperationRecord>, Option<String>)> {
        self.inner
            .list_operations_for_requester(req_sid, state, limit, cursor)
    }
    fn update_operation_item_target(
        &self,
        req_sid: &str,
        op_id: &str,
        idx: u32,
        target_sid: Option<&str>,
        user_turn_id: Option<&str>,
        input_durable: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        if input_durable
            && self
                .fail_durable_ops
                .lock()
                .expect("fail_durable")
                .remove(op_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated crash before input_durable",
            ));
        }
        self.inner.update_operation_item_target(
            req_sid,
            op_id,
            idx,
            target_sid,
            user_turn_id,
            input_durable,
            now_ms,
        )
    }
    fn settle_operation_by_target(
        &self,
        target_sid: &str,
        user_turn_id: &str,
        status: OperationItemStatus,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Vec<SettledOperationNotice>> {
        self.inner.settle_operation_by_target(
            target_sid,
            user_turn_id,
            status,
            assistant_turn_id,
            output_text,
            error,
            skip_receipt,
            now_ms,
        )
    }
    fn settle_operation_direct(
        &self,
        req_sid: &str,
        op_id: &str,
        status: OperationItemStatus,
        target_sid: Option<&str>,
        user_turn_id: Option<&str>,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        standalone: bool,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        if self
            .fail_settle_ops
            .lock()
            .expect("fail_settle")
            .remove(op_id)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated crash before settle_operation_direct",
            ));
        }
        self.inner.settle_operation_direct(
            req_sid,
            op_id,
            status,
            target_sid,
            user_turn_id,
            assistant_turn_id,
            output_text,
            error,
            standalone,
            skip_receipt,
            now_ms,
        )
    }
    fn acknowledge_operation_receipt(
        &self,
        req_sid: &str,
        op_id: &str,
        now_ms: i64,
    ) -> PortResult<()> {
        self.inner
            .acknowledge_operation_receipt(req_sid, op_id, now_ms)
    }
    fn expire_overdue_operations(&self, now_ms: i64) -> PortResult<usize> {
        self.inner.expire_overdue_operations(now_ms)
    }
    fn list_active_operations(&self) -> PortResult<Vec<StoredOperationRecord>> {
        self.inner.list_active_operations()
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_mcp_steer_applied_unknown_crash_retry_and_idle_followup() {
    let temp = tempfile::tempdir().expect("tempdir");
    let default_cwd = temp.path().join("workdir");
    std::fs::create_dir_all(&default_cwd).expect("mkdir workdir");
    let data_dir = temp.path().join("data");
    let worktree_base = temp.path().join("worktrees");
    std::fs::create_dir_all(&worktree_base).expect("mkdir worktrees");
    let mid = MachineId("mach_roost_steer".to_string());
    let ws = WorkspaceId("ws_test".to_string());
    let uid = UserId("user_alice".to_string());
    let sqlite = Arc::new(
        SqliteStore::open(SqliteDataLayout::with_machine_id(&data_dir, &mid.0))
            .expect("open sqlite"),
    );
    let inbox = Arc::new(CrashableInbox::new(Arc::clone(&sqlite)));
    let hub = LoroEngineHub::in_memory(mid.clone());
    let projects = Arc::new(NoopProjects::default());
    let acp_state = Arc::new(MockAcpState::default());

    let build_rt = |inbox_port: Arc<dyn InboxStorePort>| {
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        Arc::new(
            DaemonRuntime::with_settling_timeout(
                DaemonDependencies {
                    machine_id: mid.clone(),
                    identity: Arc::new(StaticMachineIdentity(mid.clone())),
                    default_cwd: default_cwd.clone(),
                    shell_command: ("/bin/sh".to_string(), vec![]),
                    agent_env_builder: Arc::new(|_| BTreeMap::new()),
                    terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                    storage_lease_mode: StorageLeaseMode::OnlineHost,
                    storage_lease: None,
                    engine,
                    history: Arc::new(StubHistory::default()),
                    inbox: inbox_port,
                    projects: Arc::clone(&projects) as Arc<dyn ProjectStorePort>,
                    schedule_repo: Arc::new(UnavailableScheduleRepo),
                    schedule_ledger: Arc::new(UnavailableScheduleLedger),
                    automation_store: Arc::new(UnavailableAutomationStore),
                    automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                    pr_poller_store: Arc::new(UnavailablePrPollerStore),
                    github_poller: Arc::new(UnavailableGithubPollerClient),
                    diff_store: Arc::new(NoopDiff),
                    artifacts: Arc::new(TestArtifacts(ManagedArtifactSource::Disabled)),
                    acp: Arc::new(MockAcpLauncher {
                        state: Arc::clone(&acp_state),
                    }),
                    pty: Arc::new(UnavailablePtyPort),
                    worktree: Arc::new(NoopWorktree {
                        base_dir: worktree_base.clone(),
                    }),
                    backend: None,
                    clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                    ids: Arc::new(SequentialIdGenerator::default()),
                },
                Duration::from_millis(50),
            )
            .with_data_dir(data_dir.clone())
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
        )
    };

    let rt = build_rt(Arc::clone(&inbox) as Arc<dyn InboxStorePort>);
    let call = |caller_sid: &str, tool: &str, args: Value| {
        let d = McpDispatcher::new(Arc::clone(&rt) as Arc<dyn ApplicationService>, "0.1.0");
        let ws = ws.clone();
        let mid_s = mid.0.clone();
        let cwd_s = default_cwd.display().to_string();
        let c_sid = caller_sid.to_string();
        let t = tool.to_string();
        async move {
            let ctx = McpRequestContext {
                workspace_id: ws,
                session_id: SessionId(c_sid),
                machine_id: mid_s,
                workdir: cwd_s,
                source_turn_id: None,
            };
            let resp = d
                .dispatch_jsonrpc(
                    &ctx,
                    json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": { "name": t, "arguments": args }
                    }),
                )
                .await
                .expect("mcp response");
            let is_err = resp["result"]["isError"].as_bool().unwrap_or(true);
            let payload: Value =
                serde_json::from_str(resp["result"]["content"][0]["text"].as_str().expect("text"))
                    .expect("json");
            (is_err, payload)
        }
    };

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        },
        &[(
            &["agentConfig", "cfg-parity-v2"],
            &json!({
                "id": "cfg-parity-v2",
                "machineId": mid.0,
                "name": "cfg-parity-v2",
                "cliType": "custom",
                "agentType": "parity-mock",
                "env": {},
            }),
        )],
    )
    .expect("seed cfg");

    for sid in [
        "sess_caller_r",
        "sess_roost_worker",
        "sess_roost_unsub",
        "sess_roost_mid_crash",
    ] {
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("machineId".to_string(), json!(mid.0)),
                ("userId".to_string(), json!(uid.0)),
                ("agentConfigId".to_string(), json!("cfg-parity-v2")),
                ("cliType".to_string(), json!("custom")),
                ("agentType".to_string(), json!("parity-mock")),
                ("title".to_string(), json!(format!("Session {sid}"))),
                ("historyBackend".to_string(), json!("roost")),
                ("isArchived".to_string(), json!(false)),
                ("status".to_string(), json!({ "type": "idle" })),
            ]),
        )
        .expect("seed roost session");
    }

    let dispatch_roost = |sid: &str, tid: &str, prompt: &str| {
        hub.mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: tid.to_string(),
                user_id: uid.0.clone(),
                author: None,
                status: "pending".to_string(),
                text: prompt.to_string(),
                items: None,
                input_config: json!({
                    "prompt": prompt,
                    "cliType": "custom",
                    "agentType": "parity-mock",
                    "agentConfigId": "cfg-parity-v2",
                }),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("append roost turn");
        hub.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([
                ("latestUserMsgId".to_string(), json!(tid)),
                ("lastMessageAt".to_string(), json!(1_760_000_000_000_i64)),
            ]),
        )
        .expect("update latestUserMsgId");
        rt.notify_data_plane_room_changed(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    };

    let (caller_tx, caller_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller_rx,
        reply: "caller done".to_string(),
    });
    dispatch_roost("sess_caller_r", "turn_c_r", "caller active");
    acp_state.prompt_signal.wait_for_at_least(1).await;

    let (w1_tx, w1_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: w1_rx,
        reply: "worker turn 1 done".to_string(),
    });
    dispatch_roost("sess_roost_worker", "turn_w_r1", "worker base 1");
    acp_state.prompt_signal.wait_for_at_least(2).await;

    let (steer_gate, mut steer_entered_rx) = SyncGate::new();
    acp_state.set_steer_gate(Arc::clone(&steer_gate));
    let steer_gate_rel = Arc::clone(&steer_gate);
    let op1_call = tokio::spawn({
        let ws = ws.clone();
        let mid_s = mid.0.clone();
        let cwd_s = default_cwd.display().to_string();
        let rt_c = Arc::clone(&rt);
        async move {
            let d = McpDispatcher::new(rt_c as Arc<dyn ApplicationService>, "0.1.0");
            d.dispatch_jsonrpc(
                &McpRequestContext {
                    workspace_id: ws,
                    session_id: SessionId("sess_caller_r".to_string()),
                    machine_id: mid_s,
                    workdir: cwd_s,
                    source_turn_id: None,
                },
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "lody_session_chat",
                        "arguments": {
                            "sessionId": "sess_roost_worker",
                            "prompt": "roost steer applied msg",
                            "operationId": "op_r_applied",
                            "deliveryMode": "steer",
                        }
                    }
                }),
            )
            .await
            .expect("op1 resp")
        }
    });

    while !*steer_entered_rx.borrow() {
        assert!(steer_entered_rx.changed().await.is_ok());
    }

    let op1_tid = sqlite
        .get_operation_for_requester("sess_caller_r", "op_r_applied")
        .expect("get op1")
        .expect("op1 present")
        .items[0]
        .user_turn_id
        .clone()
        .expect("op1 tid");
    let in_flight_meta = hub
        .read_session_meta_fields_map(&ws, "sess_roost_worker")
        .expect("meta")
        .expect("meta fields");
    assert_eq!(
        in_flight_meta["steerTurnStatuses"][&op1_tid],
        "delivery_unknown"
    );
    assert_eq!(
        in_flight_meta["steerOperationLedger"][format!("steer:{op1_tid}")]["phase"],
        "dispatched"
    );

    let (get1_err, get1_res) = call(
        "sess_caller_r",
        "lody_operation",
        json!({ "action": "get", "operationId": "op_r_applied" }),
    )
    .await;
    assert!(!get1_err);
    assert_eq!(get1_res["state"], "active");

    steer_gate_rel.open();
    let op1_raw = op1_call.await.expect("op1 join");
    let op1_res: Value = serde_json::from_str(
        op1_raw["result"]["content"][0]["text"]
            .as_str()
            .expect("text"),
    )
    .expect("json");
    assert_eq!(op1_res["delivery"], "steered", "{op1_res}");

    let applied_meta = hub
        .read_session_meta_fields_map(&ws, "sess_roost_worker")
        .expect("meta")
        .expect("fields");
    assert_eq!(applied_meta["steerTurnStatuses"][&op1_tid], "processing");
    assert_eq!(
        applied_meta["steerOperationLedger"][format!("steer:{op1_tid}")]["delivery"],
        "applied"
    );
    assert!(applied_meta.get("lastActivityAt").is_some());
    assert!(applied_meta.get("lastMessageAt").is_some());
    let applied_entries = hub
        .roost_read_raw_entries(&ws, "sess_roost_worker")
        .expect("roost entries");
    let applied_entry = applied_entries
        .iter()
        .find(|e| e["id"] == op1_tid)
        .expect("applied entry");
    assert_eq!(applied_entry["status"], "processing");
    assert_eq!(applied_entry["inputConfig"]["_lodyDeliveryKind"], "steer");

    // Crash before SQLite durability for BOTH Applied and Unknown outcomes while busy:
    inbox
        .fail_durable_ops
        .lock()
        .expect("lock")
        .insert("op_r_crash_applied".to_string());
    let (ca_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after applied",
            "operationId": "op_r_crash_applied",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        ca_err,
        "simulated crash must fail update_operation_item_target"
    );

    inbox
        .fail_settle_ops
        .lock()
        .expect("lock")
        .insert("op_r_crash_unknown".to_string());
    acp_state.push_steer_verdict(SteerVerdict::Unknown);
    let (cu_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after unknown",
            "operationId": "op_r_crash_unknown",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(cu_err, "simulated crash must fail settle_operation_direct");

    let wait_idle = |sid: &str| {
        let rt_c = Arc::clone(&rt);
        let ws_c = ws.clone();
        let mid_c = mid.clone();
        let hub_c = Arc::clone(&hub);
        let sid_s = sid.to_string();
        async move {
            let caller = lody_ports::VerifiedPrincipal::AgentSession {
                workspace_id: ws_c.clone(),
                session_id: SessionId(sid_s.clone()),
                machine_id: mid_c,
                account_id: None,
            };
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if let Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload })) =
                        rt_c.query_async(
                            &caller,
                            AppQuery::McpGetSessionStatuses {
                                workspace_id: ws_c.clone(),
                                session_ids: vec![sid_s.clone()],
                            },
                        )
                        .await
                        && payload["items"][0]["value"]["execution"]["executionState"].as_str()
                            == Some("idle")
                    {
                        let meta = hub_c.read_session_meta_entry(&ws_c, &sid_s).ok().flatten();
                        if meta
                            .as_ref()
                            .and_then(|m| m.latest_user_msg_id.as_deref())
                            == meta
                                .as_ref()
                                .and_then(|m| m.last_handled_user_msg_id.as_deref())
                        {
                            return;
                        }
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("session {sid_s} did not become idle"));
        }
    };

    w1_tx.send_replace(true);
    wait_idle("sess_roost_worker").await;

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (e, p) = call(
                "sess_caller_r",
                "lody_operation",
                json!({ "action": "get", "operationId": "op_r_applied" }),
            )
            .await;
            assert!(!e);
            if p["state"] == "finished" {
                assert_eq!(p["completion"]["value"]["items"][0]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("op_r_applied finished");

    // Retry BOTH crash operations NOW WHILE TARGET SESSION IS IDLE!
    let prompts_before_retries = acp_state.prompts().len();

    let (r_ca_err, r_ca_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after applied",
            "operationId": "op_r_crash_applied",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !r_ca_err,
        "applied crash retry must succeed idempotently: {r_ca_res}"
    );
    assert!(
        r_ca_res["delivery"] == "steered"
            || (r_ca_res["state"] == "finished"
                && r_ca_res["completion"]["value"]["items"][0]["status"] == "succeeded"),
        "expected steered or finished succeeded snapshot: {r_ca_res}"
    );

    let (r_cu_err, r_cu_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_worker",
            "prompt": "crash after unknown",
            "operationId": "op_r_crash_unknown",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(r_cu_err, "unknown crash retry must reject: {r_cu_res}");
    assert_eq!(r_cu_res["error"]["code"], "STEER_DELIVERY_UNKNOWN");

    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        acp_state.prompts().len(),
        prompts_before_retries,
        "retries of applied/unknown steer when target is idle must NEVER execute as ordinary turns"
    );

    // Unsubmitted input BEFORE ACP attempt / NotApplied crash STILL recovers when idle!
    let (tmp_tx, tmp_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: tmp_rx,
        reply: "tmp done".to_string(),
    });
    dispatch_roost("sess_roost_unsub", "turn_u_base", "unsub base");
    acp_state
        .prompt_signal
        .wait_for_at_least((prompts_before_retries + 1) as u64)
        .await;

    inbox
        .fail_durable_ops
        .lock()
        .expect("lock")
        .insert("op_r_unsubmitted".to_string());
    acp_state.push_steer_verdict(SteerVerdict::NotApplied);
    acp_state.push_script(PromptScript::ImmediateReply(
        "recovered unsubmitted ok".to_string(),
    ));
    let (u1_err, _) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_unsubmitted",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(u1_err, "simulated crash after NotApplied");

    tmp_tx.send_replace(true);
    wait_idle("sess_roost_unsub").await;
    let (u2_err, u2_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_unsubmitted",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !u2_err,
        "unsubmitted crash retry must recover cleanly: {u2_res}"
    );
    wait_idle("sess_roost_unsub").await;
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        1,
        "NotApplied steer after crash must recover and execute exactly once"
    );

    // 4b. Pre-ACP crash ("pending_apply", NO Meta ledger/status, input_durable=false) STILL recovers when idle!
    let mut pre_acp_req = inbox
        .captured_accepts
        .lock()
        .expect("captured")
        .get("op_r_unsubmitted")
        .expect("captured accept")
        .clone();
    pre_acp_req.operation_id = "op_r_pre_acp_pending".to_string();
    pre_acp_req.initial_items[0].target_session_id = Some("sess_roost_unsub".to_string());
    pre_acp_req.initial_items[0].user_turn_id = Some("turn_pre_acp_pending_1".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&pre_acp_req)
            .expect("accept pre_acp"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_pre_acp_pending_1".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "unsubmitted input must recover".to_string(),
            items: None,
            input_config: json!({
                "prompt": "unsubmitted input must recover",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append pre_acp pending_apply");
    acp_state.push_script(PromptScript::ImmediateReply(
        "recovered pre-acp pending_apply ok".to_string(),
    ));
    let (pa_err, pa_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_pre_acp_pending",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !pa_err,
        "pre-ACP pending_apply crash retry must recover cleanly: {pa_res}"
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (e, p) = call(
                "sess_caller_r",
                "lody_operation",
                json!({ "action": "get", "operationId": "op_r_pre_acp_pending" }),
            )
            .await;
            assert!(!e);
            if p["state"] == "finished" {
                assert_eq!(p["completion"]["value"]["items"][0]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pre-acp pending_apply finished");
    wait_idle("sess_roost_unsub").await;
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        2,
        "pre-ACP unsubmitted pending_apply must recover and run once when idle"
    );

    // 4c. Busy `pending_apply` crash retry MUST NOT steer a second time; queues follow-up once.
    let (busy_tx, busy_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: busy_rx,
        reply: "busy base done".to_string(),
    });
    let prompts_before_busy = acp_state.prompts().len();
    dispatch_roost("sess_roost_unsub", "turn_u_busy_base", "busy base");
    acp_state
        .prompt_signal
        .wait_for_at_least((prompts_before_busy + 1) as u64)
        .await;

    let mut busy_pa_req = inbox
        .captured_accepts
        .lock()
        .expect("captured")
        .get("op_r_unsubmitted")
        .expect("captured accept")
        .clone();
    busy_pa_req.operation_id = "op_r_busy_pre_acp".to_string();
    busy_pa_req.initial_items[0].target_session_id = Some("sess_roost_unsub".to_string());
    busy_pa_req.initial_items[0].user_turn_id = Some("turn_busy_pa_1".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&busy_pa_req)
            .expect("accept busy_pre_acp"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_busy_pa_1".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "unsubmitted input must recover".to_string(),
            items: None,
            input_config: json!({
                "prompt": "unsubmitted input must recover",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append busy pending_apply");

    let steers_before_busy_retry = acp_state.steer_calls.load(Ordering::SeqCst);
    acp_state.push_script(PromptScript::ImmediateReply(
        "recovered busy pending_apply ok".to_string(),
    ));
    let (bpa_err, bpa_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_busy_pre_acp",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(
        !bpa_err,
        "busy pending_apply retry must enqueue cleanly: {bpa_res}"
    );
    assert_eq!(bpa_res["delivery"], "queued", "{bpa_res}");
    assert_eq!(
        acp_state.steer_calls.load(Ordering::SeqCst),
        steers_before_busy_retry,
        "existing pending_apply retry while target is busy must NEVER re-steer"
    );

    busy_tx.send_replace(true);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let (e, p) = call(
                "sess_caller_r",
                "lody_operation",
                json!({ "action": "get", "operationId": "op_r_busy_pre_acp" }),
            )
            .await;
            assert!(!e);
            if p["state"] == "finished" {
                assert_eq!(p["completion"]["value"]["items"][0]["status"], "succeeded");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("busy pending_apply followup finished");
    wait_idle("sess_roost_unsub").await;
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        3,
        "busy pending_apply retry must promote and run exactly once"
    );

    // 4d. Local pre-ACP retry MUST NOT mutate a pending_apply turn already settled by assistant.
    let mut settled_race_req = busy_pa_req.clone();
    settled_race_req.operation_id = "op_r_settled_pa_race".to_string();
    settled_race_req.initial_items[0].user_turn_id = Some("turn_settled_pa_race".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&settled_race_req)
            .expect("accept settled_pa_race"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_settled_pa_race".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "unsubmitted input must recover".to_string(),
            items: None,
            input_config: json!({
                "prompt": "unsubmitted input must recover",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append settled_pa_race user");
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst_settled_pa_race".to_string(),
            user_turn_id: "turn_settled_pa_race".to_string(),
            timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            started_at: 1_760_000_000_010,
            model_info: None,
        },
    )
    .expect("append settled_pa_race assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_unsub",
        true,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst_settled_pa_race".to_string(),
            ended_at: 1_760_000_000_020,
            error_text: None,
        },
    )
    .expect("finish settled_pa_race assistant");
    let (sr_err, sr_res) = call(
        "sess_caller_r",
        "lody_session_chat",
        json!({
            "sessionId": "sess_roost_unsub",
            "prompt": "unsubmitted input must recover",
            "operationId": "op_r_settled_pa_race",
            "deliveryMode": "steer",
        }),
    )
    .await;
    assert!(!sr_err, "settled race retry should not fail: {sr_res}");
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    let settled_race_entries = hub
        .roost_read_raw_entries(&ws, "sess_roost_unsub")
        .expect("read entries after settled race");
    let settled_race_row = settled_race_entries
        .iter()
        .rev()
        .find(|e| e["id"] == "turn_settled_pa_race")
        .expect("settled_pa_race row");
    assert_eq!(
        settled_race_row["status"], "pending_apply",
        "local execution recovery must not flip already-settled pending_apply to pending"
    );
    assert_eq!(
        acp_state
            .prompts()
            .iter()
            .filter(|p| p.prompt == "unsubmitted input must recover")
            .count(),
        3,
        "already-settled pending_apply must never re-execute ACP"
    );

    // 5. Mid-ACP crash simulation (steerTurnStatuses="delivery_unknown", phase="dispatched"):
    let mut mid_req = inbox
        .captured_accepts
        .lock()
        .expect("captured")
        .get("op_r_unsubmitted")
        .expect("captured accept")
        .clone();
    mid_req.operation_id = "op_r_mid_crash".to_string();
    mid_req.initial_items[0].target_session_id = Some("sess_roost_mid_crash".to_string());
    mid_req.initial_items[0].user_turn_id = Some("turn_mid_crash_1".to_string());
    drop(
        sqlite
            .accept_or_match_operation(&mid_req)
            .expect("accept mid"),
    );
    hub.mutate_loro_session_doc(
        &ws,
        "sess_roost_mid_crash",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_mid_crash_1".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending_apply".to_string(),
            text: "mid crash steer".to_string(),
            items: None,
            input_config: json!({ "prompt": "mid crash steer" }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append pending_apply");
    hub.update_loro_session_meta_fields(
        &ws,
        "sess_roost_mid_crash",
        &BTreeMap::from([
            (
                "steerTurnStatuses".to_string(),
                json!({ "turn_mid_crash_1": "delivery_unknown" }),
            ),
            (
                "steerOperationLedger".to_string(),
                json!({
                    "steer:turn_mid_crash_1": {
                        "operationId": "steer:turn_mid_crash_1",
                        "userTurnId": "turn_mid_crash_1",
                        "phase": "dispatched",
                        "delivery": "unknown",
                        "status": "delivery_unknown",
                    }
                }),
            ),
        ]),
    )
    .expect("seed mid-crash meta");

    caller_tx.send_replace(true);
    wait_idle("sess_caller_r").await;
    rt.shutdown().await;

    let prompts_before_restart = acp_state.prompts().len();
    let restarted = build_rt(Arc::clone(&sqlite) as Arc<dyn InboxStorePort>);
    restarted.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        acp_state.prompts().len(),
        prompts_before_restart,
        "restart must not dispatch mid-crash delivery_unknown or already-applied entries"
    );

    let mid_op_after_restart = sqlite
        .get_operation_for_requester("sess_caller_r", "op_r_mid_crash")
        .expect("get mid")
        .expect("mid exists");
    assert_eq!(mid_op_after_restart.state, OperationState::Finished);
    assert_eq!(
        mid_op_after_restart.items[0]
            .error
            .as_ref()
            .map(|e| e.code.as_str()),
        Some("STEER_DELIVERY_UNKNOWN")
    );

    // Normal follow-up when idle on sess_roost_worker MUST still succeed!
    let (caller2_tx, caller2_rx) = watch::channel(false);
    acp_state.push_script(PromptScript::HoldUntilRelease {
        release: caller2_rx,
        reply: "caller2 done".to_string(),
    });
    let count_before_c2 = acp_state.prompts().len();
    hub.mutate_loro_session_doc(
        &ws,
        "sess_caller_r",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn_c_r2".to_string(),
            user_id: uid.0.clone(),
            author: None,
            status: "pending".to_string(),
            text: "caller active on restarted".to_string(),
            items: None,
            input_config: json!({
                "prompt": "caller active on restarted",
                "cliType": "custom",
                "agentType": "parity-mock",
                "agentConfigId": "cfg-parity-v2",
            }),
            timestamp: "2026-01-01T00:00:00.000Z".to_string(),
        },
    )
    .expect("append caller2 turn");
    hub.update_loro_session_meta_fields(
        &ws,
        "sess_caller_r",
        &BTreeMap::from([
            ("latestUserMsgId".to_string(), json!("turn_c_r2")),
            ("lastMessageAt".to_string(), json!(1_760_000_000_001_i64)),
        ]),
    )
    .expect("update caller2 meta");
    restarted.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-sess_caller_r".to_string(),
        },
    );
    acp_state
        .prompt_signal
        .wait_for_at_least((count_before_c2 + 1) as u64)
        .await;

    let restarted_dispatcher = McpDispatcher::new(
        Arc::clone(&restarted) as Arc<dyn ApplicationService>,
        "0.1.0",
    );
    acp_state.push_script(PromptScript::ImmediateReply(
        "normal followup ok".to_string(),
    ));
    let fu_resp = restarted_dispatcher
        .dispatch_jsonrpc(
            &McpRequestContext {
                workspace_id: ws.clone(),
                session_id: SessionId("sess_caller_r".to_string()),
                machine_id: mid.0.clone(),
                workdir: default_cwd.display().to_string(),
                source_turn_id: None,
            },
            json!({
                "jsonrpc": "2.0",
                "id": 200,
                "method": "tools/call",
                "params": {
                    "name": "lody_session_chat",
                    "arguments": {
                        "sessionId": "sess_roost_worker",
                        "prompt": "normal followup after roost steer",
                        "operationId": "op_r_followup_after_restart",
                    }
                }
            }),
        )
        .await
        .expect("followup resp");
    let fu_payload: Value = serde_json::from_str(
        fu_resp["result"]["content"][0]["text"]
            .as_str()
            .expect("text"),
    )
    .expect("json");
    assert_eq!(fu_payload["delivery"], "dispatched", "{fu_payload}");

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let get_fu = restarted_dispatcher
                .dispatch_jsonrpc(
                    &McpRequestContext {
                        workspace_id: ws.clone(),
                        session_id: SessionId("sess_caller_r".to_string()),
                        machine_id: mid.0.clone(),
                        workdir: default_cwd.display().to_string(),
                        source_turn_id: None,
                    },
                    json!({
                        "jsonrpc": "2.0",
                        "id": 201,
                        "method": "tools/call",
                        "params": {
                            "name": "lody_operation",
                            "arguments": {
                                "action": "get",
                                "operationId": "op_r_followup_after_restart",
                            }
                        }
                    }),
                )
                .await
                .expect("get fu");
            let get_val: Value = serde_json::from_str(
                get_fu["result"]["content"][0]["text"]
                    .as_str()
                    .expect("text"),
            )
            .expect("json");
            if get_val["state"] == "finished" {
                assert_eq!(
                    get_val["completion"]["value"]["items"][0]["status"],
                    "succeeded"
                );
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("normal followup finished");

    assert!(
        acp_state
            .prompts()
            .iter()
            .any(|p| p.prompt == "normal followup after roost steer")
    );
    caller2_tx.send_replace(true);
    restarted.shutdown().await;
}
