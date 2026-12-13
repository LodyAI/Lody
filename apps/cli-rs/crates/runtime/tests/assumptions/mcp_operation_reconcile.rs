use super::*;
use lody_app::{ApplicationService as _, McpOperationGetRequest, McpOrchestrationOutcome};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, DataPlaneRoom, DataPlaneSyncPort,
    LoroSessionDocMutation, OperationItemError, OperationItemRecord, OperationItemStatus,
    OperationKind, OperationState, SequentialIdGenerator, StoredOperationRecord, VirtualClock,
    build_operation_completion_value, format_iso_millis,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct ReconcileTestInbox {
    inner: MemoryInbox,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
    acked: Mutex<BTreeSet<(String, String)>>,
    receipts: Mutex<BTreeSet<(String, String)>>,
}

impl ReconcileTestInbox {
    fn seed_active_op(&self, req: &AcceptOperationRequest) {
        let rec = StoredOperationRecord {
            workspace_id: req.workspace_id.0.clone(),
            owner_machine_id: req.owner_machine_id.clone(),
            requester_session_id: req.requester_session_id.0.clone(),
            requester_user_id: req.requester_user_id.0.clone(),
            operation_id: req.operation_id.clone(),
            kind: req.kind,
            fingerprint: req.fingerprint.clone(),
            canonical_command_json: req.canonical_command_json.clone(),
            frozen_config_json: req.frozen_config_json.clone(),
            initiator_chain_depth: req.initiator_chain_depth,
            created_at: format_iso_millis(req.created_at_ms),
            deadline_at: format_iso_millis(req.deadline_at_ms),
            state: OperationState::Active,
            items: req.initial_items.clone(),
            completion_json: None,
            finished_at: None,
        };
        self.ops.lock().expect("ops").insert(
            (req.requester_session_id.0.clone(), req.operation_id.clone()),
            rec,
        );
    }

    fn get_op(&self, requester_sid: &str, op_id: &str) -> StoredOperationRecord {
        self.ops
            .lock()
            .expect("ops")
            .get(&(requester_sid.to_string(), op_id.to_string()))
            .cloned()
            .expect("operation present")
    }
}

impl InboxStorePort for ReconcileTestInbox {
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

    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        self.inner.is_input_ended(ws, sid, tid)
    }

    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        self.inner.input_presence(ws, sid, tid)
    }

    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        self.inner.set_inbox_paused(ws, sid, paused)
    }

    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.inner.erase_workspace_inbox(ws)
    }

    fn accept_or_match_operation(
        &self,
        req: &AcceptOperationRequest,
    ) -> PortResult<AcceptOperationOutcome> {
        let mut ops = self.ops.lock().expect("ops");
        let key = (req.requester_session_id.0.clone(), req.operation_id.clone());
        if let Some(existing) = ops.get(&key) {
            if existing.fingerprint == req.fingerprint && existing.kind == req.kind {
                return Ok(AcceptOperationOutcome::MatchedExisting(existing.clone()));
            }
            return Ok(AcceptOperationOutcome::ReusedConflict);
        }
        let rec = StoredOperationRecord {
            workspace_id: req.workspace_id.0.clone(),
            owner_machine_id: req.owner_machine_id.clone(),
            requester_session_id: req.requester_session_id.0.clone(),
            requester_user_id: req.requester_user_id.0.clone(),
            operation_id: req.operation_id.clone(),
            kind: req.kind,
            fingerprint: req.fingerprint.clone(),
            canonical_command_json: req.canonical_command_json.clone(),
            frozen_config_json: req.frozen_config_json.clone(),
            initiator_chain_depth: req.initiator_chain_depth,
            created_at: format_iso_millis(req.created_at_ms),
            deadline_at: format_iso_millis(req.deadline_at_ms),
            state: OperationState::Active,
            items: req.initial_items.clone(),
            completion_json: None,
            finished_at: None,
        };
        ops.insert(key, rec.clone());
        Ok(AcceptOperationOutcome::Created(rec))
    }

    fn get_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
    ) -> PortResult<Option<StoredOperationRecord>> {
        Ok(self
            .ops
            .lock()
            .expect("ops")
            .get(&(requester_session_id.to_string(), operation_id.to_string()))
            .cloned())
    }

    fn settle_operation_direct(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        status: OperationItemStatus,
        target_session_id: Option<&str>,
        user_turn_id: Option<&str>,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        standalone: bool,
        skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        let mut ops = self.ops.lock().expect("ops");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if op.state == OperationState::Finished {
            return Ok(Some(op.clone()));
        }
        if let Some(item) = op.items.first_mut() {
            item.status = status;
            item.standalone = standalone;
            if let Some(sid) = target_session_id {
                item.target_session_id = Some(sid.to_string());
            }
            if let Some(tid) = user_turn_id {
                item.user_turn_id = Some(tid.to_string());
            }
            item.assistant_turn_id = assistant_turn_id.map(ToOwned::to_owned);
            item.output_text = output_text.map(ToOwned::to_owned);
            item.error = error.cloned();
            item.input_durable = true;
        }
        let completion_json =
            serde_json::to_string(&build_operation_completion_value(&op.items))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        op.state = OperationState::Finished;
        op.completion_json = Some(completion_json);
        op.finished_at = Some(format_iso_millis(now_ms));
        if !skip_receipt && !standalone {
            self.receipts
                .lock()
                .expect("receipts")
                .insert((requester_session_id.to_string(), operation_id.to_string()));
        }
        Ok(Some(op.clone()))
    }

    fn update_operation_item_target(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        item_index: u32,
        target_session_id: Option<&str>,
        user_turn_id: Option<&str>,
        input_durable: bool,
        _now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        let mut ops = self.ops.lock().expect("ops");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if op.state != OperationState::Active {
            return Ok(Some(op.clone()));
        }
        if let Some(item) = op.items.get_mut(item_index as usize) {
            if let Some(sid) = target_session_id {
                item.target_session_id = Some(sid.to_string());
            }
            if let Some(tid) = user_turn_id {
                item.user_turn_id = Some(tid.to_string());
            }
            item.input_durable = input_durable;
        }
        Ok(Some(op.clone()))
    }

    fn expire_overdue_operations(&self, now_ms: i64) -> PortResult<usize> {
        let now_iso = format_iso_millis(now_ms);
        let mut expired = 0usize;
        let mut ops = self.ops.lock().expect("ops");
        for op in ops.values_mut() {
            if op.state != OperationState::Active || op.deadline_at > now_iso {
                continue;
            }
            let mut standalone = false;
            for item in &mut op.items {
                if item.standalone {
                    standalone = true;
                }
                if !item.status.is_terminal() {
                    item.status = OperationItemStatus::TimedOut;
                    item.error = Some(OperationItemError {
                        code: "OPERATION_TIMED_OUT".to_string(),
                        message: "Operation timed out before target turn completed".to_string(),
                        retryable: true,
                    });
                }
            }
            let completion_json =
                serde_json::to_string(&build_operation_completion_value(&op.items))
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            op.state = OperationState::Finished;
            op.completion_json = Some(completion_json);
            op.finished_at = Some(now_iso.clone());
            if !standalone {
                self.receipts
                    .lock()
                    .expect("receipts")
                    .insert((op.requester_session_id.clone(), op.operation_id.clone()));
            }
            expired += 1;
        }
        Ok(expired)
    }

    fn acknowledge_operation_receipt(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        _now_ms: i64,
    ) -> PortResult<()> {
        self.acked
            .lock()
            .expect("acked")
            .insert((requester_session_id.to_string(), operation_id.to_string()));
        Ok(())
    }

    fn list_active_operations(&self) -> PortResult<Vec<StoredOperationRecord>> {
        Ok(self
            .ops
            .lock()
            .expect("ops")
            .values()
            .filter(|op| op.state == OperationState::Active)
            .cloned()
            .collect())
    }
}

fn setup_reconcile_runtime() -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<ReconcileTestInbox>,
    Arc<VirtualClock>,
) {
    let mid = MachineId("m-reconcile-1".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let inbox = Arc::new(ReconcileTestInbox::default());
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: PathBuf::from("/tmp/lody-reconcile-test"),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(FakeAcpLauncher {
                cancel_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: None,
            clock: clock.clone(),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(80),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub, inbox, clock)
}

fn seed_session_meta(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str, backend: &str) {
    let mut meta = BTreeMap::new();
    meta.insert("id".to_string(), json!(sid));
    meta.insert("machineId".to_string(), json!("m-reconcile-1"));
    meta.insert("userId".to_string(), json!("user-1"));
    meta.insert("historyBackend".to_string(), json!(backend));
    meta.insert("status".to_string(), json!({ "type": "idle" }));
    hub.create_loro_session_meta(ws, sid, &meta)
        .expect("seed target meta");
}

fn seed_op(
    inbox: &ReconcileTestInbox,
    ws: &WorkspaceId,
    op_id: &str,
    target_sid: &str,
    turn_id: &str,
    standalone: bool,
    input_durable: bool,
) {
    inbox.seed_active_op(&AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: "m-reconcile-1".to_string(),
        requester_session_id: SessionId("sess-caller".to_string()),
        requester_user_id: UserId("user-1".to_string()),
        operation_id: op_id.to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: format!("fp-{op_id}"),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at_ms: 1_770_000_000_000,
        deadline_at_ms: 1_770_000_120_000,
        initial_items: vec![OperationItemRecord {
            index: 0,
            key: "target-0".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some(target_sid.to_string()),
            user_turn_id: Some(turn_id.to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone,
            input_durable,
        }],
    });
}

async fn query_op_json(runtime: &DaemonRuntime, ws: &WorkspaceId, op_id: &str) -> Value {
    let principal = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId("sess-caller".to_string()),
        machine_id: MachineId("m-reconcile-1".to_string()),
        account_id: Some(UserId("user-1".to_string())),
    };
    let resp = runtime
        .query_async(
            &principal,
            AppQuery::McpOperationGet {
                req: McpOperationGetRequest {
                    workspace_id: ws.clone(),
                    invoking_session_id: SessionId("sess-caller".to_string()),
                    operation_id: op_id.to_string(),
                },
            },
        )
        .await
        .expect("query_async McpOperationGet");
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected Json payload, got {other:?}"),
    }
}

#[tokio::test]
async fn loro_and_roost_wait_for_terminal_assistant_and_support_reverse_arrival() {
    let (runtime, hub, inbox, _clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-reconcile-1".to_string());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    // 1. Loro user-first arrival (`handled`) -> stays active -> streaming unfinished -> still active -> finished -> succeeds.
    seed_session_meta(&hub, &ws, "child-loro-order", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-loro-order",
        "child-loro-order",
        "turn-order-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-order",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-order-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "hi".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append user handled");
    let snap_user_only = query_op_json(&runtime, &ws, "op-loro-order").await;
    assert_eq!(snap_user_only["state"], json!("active"));
    assert_eq!(snap_user_only["items"][0]["status"], json!("active"));
    assert_eq!(snap_user_only["items"][0]["inputDurable"], json!(true));

    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-order",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-real-order-1".to_string(),
            user_turn_id: "turn-order-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure streaming assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-order",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-real-order-1".to_string(),
            text: "streaming partial".to_string(),
        },
    )
    .expect("append streaming text");
    let snap_streaming = query_op_json(&runtime, &ws, "op-loro-order").await;
    assert_eq!(snap_streaming["state"], json!("active"));
    assert_eq!(snap_streaming["items"][0]["status"], json!("active"));

    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-order",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-real-order-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish assistant");
    let snap_done = query_op_json(&runtime, &ws, "op-loro-order").await;
    assert_eq!(snap_done["state"], json!("finished"));
    assert_eq!(
        snap_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        snap_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-real-order-1")
    );
    assert_eq!(
        snap_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("streaming partial")
    );

    // 2. Loro reverse arrival: finished assistant arrives before any user turn entry -> settles on notification.
    seed_session_meta(&hub, &ws, "child-loro-rev", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-loro-rev",
        "child-loro-rev",
        "turn-rev-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-rev",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-rev-loro".to_string(),
            user_turn_id: "turn-rev-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure reverse assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-rev",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-rev-loro".to_string(),
            text: "reverse loro reply".to_string(),
        },
    )
    .expect("append reverse text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-loro-rev",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-rev-loro".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish reverse assistant");
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-child-loro-rev".to_string(),
        },
    );
    let rev_rec = inbox.get_op("sess-caller", "op-loro-rev");
    assert_eq!(rev_rec.state, OperationState::Finished);
    assert_eq!(
        rev_rec.items[0].assistant_turn_id.as_deref(),
        Some("asst-rev-loro")
    );
    assert_eq!(
        rev_rec.items[0].output_text.as_deref(),
        Some("reverse loro reply")
    );

    // 3. Roost: `handled` user entry waits; reverse-arriving ended assistant settles with real ID + text.
    seed_session_meta(&hub, &ws, "child-roost-rev", "roost");
    seed_op(
        &inbox,
        &ws,
        "op-roost-rev",
        "child-roost-rev",
        "turn-roost-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-roost-rev",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-roost-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "roost hi".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append roost user handled");
    let roost_mid = query_op_json(&runtime, &ws, "op-roost-rev").await;
    assert_eq!(roost_mid["state"], json!("active"));

    hub.mutate_loro_session_doc(
        &ws,
        "child-roost-rev",
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-roost-1".to_string(),
            user_turn_id: "turn-roost-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure roost assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-roost-rev",
        true,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-roost-1".to_string(),
            text: "roost done".to_string(),
        },
    )
    .expect("append roost text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-roost-rev",
        true,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-roost-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish roost assistant");
    let roost_done = query_op_json(&runtime, &ws, "op-roost-rev").await;
    assert_eq!(roost_done["state"], json!("finished"));
    assert_eq!(
        roost_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-roost-1")
    );
    assert_eq!(
        roost_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("roost done")
    );
}

#[tokio::test]
async fn terminal_empty_text_failed_cancelled_standalone_missing_id_and_deadline_contracts() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-reconcile-2".to_string());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    // 1. Terminal assistant with empty text succeeds with real assistantTurnId and no `output`.
    seed_session_meta(&hub, &ws, "child-empty", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-empty-text",
        "child-empty",
        "turn-empty-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-empty",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-empty-1".to_string(),
            user_turn_id: "turn-empty-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure empty assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-empty",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-empty-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish empty assistant");
    let empty_done = query_op_json(&runtime, &ws, "op-empty-text").await;
    assert_eq!(empty_done["state"], json!("finished"));
    assert_eq!(
        empty_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        empty_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-empty-1")
    );
    assert!(
        empty_done["completion"]["value"]["items"][0]
            .get("output")
            .is_none()
    );

    // 2. Failed and cancelled user turns settle failed / cancelled even if an assistant entry exists.
    seed_session_meta(&hub, &ws, "child-fail", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-fail-user",
        "child-fail",
        "turn-fail-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-fail",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-fail-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "failed".to_string(),
            text: "fail".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append failed user");
    hub.mutate_loro_session_doc(
        &ws,
        "child-fail",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-fail-1".to_string(),
            user_turn_id: "turn-fail-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure failed assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-fail",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-fail-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: Some("provider err".to_string()),
        },
    )
    .expect("finish failed assistant");
    let fail_done = query_op_json(&runtime, &ws, "op-fail-user").await;
    assert_eq!(fail_done["state"], json!("finished"));
    assert_eq!(
        fail_done["completion"]["value"]["items"][0]["status"],
        json!("failed")
    );
    assert!(
        fail_done["completion"]["value"]["items"][0]
            .get("assistantTurnId")
            .is_none()
    );

    seed_session_meta(&hub, &ws, "child-cancel", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-cancel-user",
        "child-cancel",
        "turn-cancel-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-cancel",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-cancel-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "canceled".to_string(),
            text: "cancel".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append cancelled user");
    let cancel_done = query_op_json(&runtime, &ws, "op-cancel-user").await;
    assert_eq!(cancel_done["state"], json!("finished"));
    assert_eq!(
        cancel_done["completion"]["value"]["items"][0]["status"],
        json!("cancelled")
    );

    // 3. Finished assistant missing non-empty `id` never fabricates an `assistantTurnId`.
    seed_session_meta(&hub, &ws, "child-no-id", "roost");
    seed_op(
        &inbox,
        &ws,
        "op-no-id",
        "child-no-id",
        "turn-no-id-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-no-id",
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: " ".to_string(),
            user_turn_id: "turn-no-id-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure blank-id assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-no-id",
        true,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: " ".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish blank-id assistant");
    let no_id_snap = query_op_json(&runtime, &ws, "op-no-id").await;
    assert_eq!(no_id_snap["state"], json!("active"));

    // 4. Steer handoff: wait while successor turn is unfinished; settle with successor's reply once ended.
    seed_session_meta(&hub, &ws, "child-steer", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-steer",
        "child-steer",
        "turn-steer-base",
        false,
        true,
    );
    let mut ledger = BTreeMap::new();
    ledger.insert(
        "steerOperationLedger".to_string(),
        json!({
            "steer:turn-steer-succ": {
                "expectedTurnId": "asst-steer-base",
                "delivery": "applied",
                "userTurnId": "turn-steer-succ",
            }
        }),
    );
    hub.update_loro_session_meta_fields(&ws, "child-steer", &ledger)
        .expect("set steer ledger");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-base".to_string(),
            user_turn_id: "turn-steer-base".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure base steer assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-base".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish base steer assistant");
    let steer_waiting = query_op_json(&runtime, &ws, "op-steer").await;
    assert_eq!(steer_waiting["state"], json!("active"));

    hub.mutate_loro_session_doc(
        &ws,
        "child-steer",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-succ".to_string(),
            user_turn_id: "turn-steer-succ".to_string(),
            timestamp: "2026-12-13T10:00:03.000Z".to_string(),
            started_at: 1_770_000_003_000,
            model_info: None,
        },
    )
    .expect("ensure successor assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-steer-succ".to_string(),
            text: "steered final reply".to_string(),
        },
    )
    .expect("append successor text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-succ".to_string(),
            ended_at: 1_770_000_004_000,
            error_text: None,
        },
    )
    .expect("finish successor assistant");
    let steer_done = query_op_json(&runtime, &ws, "op-steer").await;
    assert_eq!(steer_done["state"], json!("finished"));
    assert_eq!(
        steer_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-steer-succ")
    );
    assert_eq!(
        steer_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("steered final reply")
    );

    // 5. Standalone durable settles without assistant turn; non-terminal turn hits deadline TARGET_TIMEOUT.
    seed_session_meta(&hub, &ws, "child-sa", "loro");
    seed_op(&inbox, &ws, "op-sa", "child-sa", "turn-sa-1", true, true);
    let sa_done = query_op_json(&runtime, &ws, "op-sa").await;
    assert_eq!(sa_done["state"], json!("finished"));
    assert_eq!(
        sa_done["completion"]["value"]["items"][0]["standalone"],
        json!(true)
    );
    assert!(
        sa_done["completion"]["value"]["items"][0]
            .get("assistantTurnId")
            .is_none()
    );

    seed_session_meta(&hub, &ws, "child-timeout", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-timeout",
        "child-timeout",
        "turn-timeout-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-timeout",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-timeout-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "stuck after handled".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append timeout user handled");
    clock.advance_ms(125_000);
    let to_done = query_op_json(&runtime, &ws, "op-timeout").await;
    assert_eq!(to_done["state"], json!("finished"));
    assert_eq!(
        to_done["completion"]["value"]["items"][0]["status"],
        json!("failed")
    );
    assert_eq!(
        to_done["completion"]["value"]["items"][0]["error"]["code"],
        json!("TARGET_TIMEOUT")
    );
    assert_eq!(
        to_done["completion"]["value"]["items"][0]["error"]["retryable"],
        json!(false)
    );
    // Repeated query remains idempotent even after completion.
    let to_again = query_op_json(&runtime, &ws, "op-timeout").await;
    assert_eq!(to_again["completion"], to_done["completion"]);
}

#[tokio::test]
async fn non_durable_input_strict_assistant_match_and_steer_no_successor() {
    let (runtime, hub, inbox, _clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-reconcile-1".to_string());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    // 1. `inputDurable = false`: assistant arriving out of order without matching durable user row must NOT settle.
    seed_session_meta(&hub, &ws, "child-nondurable-ooo", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-nondurable-ooo",
        "child-nondurable-ooo",
        "turn-nd-1",
        false,
        false,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-nondurable-ooo",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-nd-1".to_string(),
            user_turn_id: "turn-nd-1".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure nondurable assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-nondurable-ooo",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-nd-1".to_string(),
            text: "premature reply".to_string(),
        },
    )
    .expect("append nondurable text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-nondurable-ooo",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-nd-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish nondurable assistant");
    let wait_user = query_op_json(&runtime, &ws, "op-nondurable-ooo").await;
    assert_eq!(wait_user["state"], json!("active"));
    assert_eq!(wait_user["items"][0]["inputDurable"], json!(false));

    hub.mutate_loro_session_doc(
        &ws,
        "child-nondurable-ooo",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-nd-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "confirmed input".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append handled user turn");
    let nd_done = query_op_json(&runtime, &ws, "op-nondurable-ooo").await;
    assert_eq!(nd_done["state"], json!("finished"));
    assert_eq!(
        nd_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        nd_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-nd-1")
    );

    // 2. `inputDurable = false` without target metadata does not promote; promotes and waits once meta exists.
    seed_op(
        &inbox,
        &ws,
        "op-no-meta",
        "child-no-meta",
        "turn-nometa-1",
        false,
        false,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-no-meta",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-nometa-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "hello".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append user without meta");
    let no_meta = query_op_json(&runtime, &ws, "op-no-meta").await;
    assert_eq!(no_meta["state"], json!("active"));
    assert_eq!(no_meta["items"][0]["inputDurable"], json!(false));

    seed_session_meta(&hub, &ws, "child-no-meta", "loro");
    let promoted = query_op_json(&runtime, &ws, "op-no-meta").await;
    assert_eq!(promoted["state"], json!("active"));
    assert_eq!(promoted["items"][0]["inputDurable"], json!(true));

    // 3. `standalone = true` with `inputDurable = false`: stays active until target meta + user turn confirm durability.
    seed_session_meta(&hub, &ws, "child-sa-nd", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-sa-nd",
        "child-sa-nd",
        "turn-sa-nd-1",
        true,
        false,
    );
    let sa_waiting = query_op_json(&runtime, &ws, "op-sa-nd").await;
    assert_eq!(sa_waiting["state"], json!("active"));
    assert_eq!(sa_waiting["items"][0]["inputDurable"], json!(false));

    hub.mutate_loro_session_doc(
        &ws,
        "child-sa-nd",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-sa-nd-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            text: "standalone input".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:00.000Z".to_string(),
        },
    )
    .expect("append standalone durable user turn");
    let sa_done = query_op_json(&runtime, &ws, "op-sa-nd").await;
    assert_eq!(sa_done["state"], json!("finished"));
    assert_eq!(
        sa_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        sa_done["completion"]["value"]["items"][0]["standalone"],
        json!(true)
    );

    // 4. Conflicting `userTurnId` is never claimed even if `assistant-{userTurnId}` matches.
    seed_session_meta(&hub, &ws, "child-conflict", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-conflict",
        "child-conflict",
        "turn-conflict-1",
        false,
        true,
    );
    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "assistant-turn-conflict-1".to_string(),
            user_turn_id: "turn-OTHER".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure conflicting assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "assistant-turn-conflict-1".to_string(),
            text: "wrong turn reply".to_string(),
        },
    )
    .expect("append conflicting text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "assistant-turn-conflict-1".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish conflicting assistant");
    let conflict_snap = query_op_json(&runtime, &ws, "op-conflict").await;
    assert_eq!(conflict_snap["state"], json!("active"));

    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-real-conflict-1".to_string(),
            user_turn_id: "turn-conflict-1".to_string(),
            timestamp: "2026-12-13T10:00:03.000Z".to_string(),
            started_at: 1_770_000_003_000,
            model_info: None,
        },
    )
    .expect("ensure real assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-real-conflict-1".to_string(),
            text: "matched turn reply".to_string(),
        },
    )
    .expect("append real text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-conflict",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-real-conflict-1".to_string(),
            ended_at: 1_770_000_004_000,
            error_text: None,
        },
    )
    .expect("finish real assistant");
    let conflict_done = query_op_json(&runtime, &ws, "op-conflict").await;
    assert_eq!(conflict_done["state"], json!("finished"));
    assert_eq!(
        conflict_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-real-conflict-1")
    );
    assert_eq!(
        conflict_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("matched turn reply")
    );

    // 5. Steer handoff with NO successor assistant: canceled/failed unstarted steer keeps original assistant (TS :400-409).
    seed_session_meta(&hub, &ws, "child-steer-lost", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-steer-lost",
        "child-steer-lost",
        "turn-steer-lost-base",
        false,
        true,
    );
    let mut lost_ledger = BTreeMap::new();
    lost_ledger.insert(
        "steerOperationLedger".to_string(),
        json!({
            "steer:turn-steer-lost-succ": {
                "expectedTurnId": "asst-steer-lost-base",
                "delivery": "applied",
                "userTurnId": "turn-steer-lost-succ",
            }
        }),
    );
    hub.update_loro_session_meta_fields(&ws, "child-steer-lost", &lost_ledger)
        .expect("set lost steer ledger");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-lost",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-lost-base".to_string(),
            user_turn_id: "turn-steer-lost-base".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure lost base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-lost",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-steer-lost-base".to_string(),
            text: "base wins".to_string(),
        },
    )
    .expect("append lost base text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-lost",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-lost-base".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish lost base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-lost",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-steer-lost-succ".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "canceled".to_string(),
            text: "late steer".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:02.500Z".to_string(),
        },
    )
    .expect("append canceled unstarted steer");
    let lost_done = query_op_json(&runtime, &ws, "op-steer-lost").await;
    assert_eq!(lost_done["state"], json!("finished"));
    assert_eq!(
        lost_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        lost_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-steer-lost-base")
    );
    assert_eq!(
        lost_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("base wins")
    );

    // 6. Steer handoff with processing successor user row waits until successor assistant arrives, then fails/succeeds with it.
    seed_session_meta(&hub, &ws, "child-steer-wait", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-steer-wait",
        "child-steer-wait",
        "turn-steer-w-base",
        false,
        true,
    );
    let mut wait_ledger = BTreeMap::new();
    wait_ledger.insert(
        "steerOperationLedger".to_string(),
        json!({
            "steer:turn-steer-w-succ": {
                "expectedTurnId": "asst-steer-w-base",
                "delivery": "applied",
                "userTurnId": "turn-steer-w-succ",
            }
        }),
    );
    hub.update_loro_session_meta_fields(&ws, "child-steer-wait", &wait_ledger)
        .expect("set wait steer ledger");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-w-base".to_string(),
            user_turn_id: "turn-steer-w-base".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure wait base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-w-base".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish wait base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-steer-w-succ".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "processing".to_string(),
            text: "active steer".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:02.500Z".to_string(),
        },
    )
    .expect("append processing steer user");
    let wait_snap = query_op_json(&runtime, &ws, "op-steer-wait").await;
    assert_eq!(wait_snap["state"], json!("active"));

    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-w-succ".to_string(),
            user_turn_id: "turn-steer-w-succ".to_string(),
            timestamp: "2026-12-13T10:00:03.000Z".to_string(),
            started_at: 1_770_000_003_000,
            model_info: None,
        },
    )
    .expect("ensure wait successor assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-steer-w-succ".to_string(),
            text: "successor arrived".to_string(),
        },
    )
    .expect("append wait successor text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-w-succ".to_string(),
            ended_at: 1_770_000_004_000,
            error_text: None,
        },
    )
    .expect("finish wait successor assistant");
    let wait_done = query_op_json(&runtime, &ws, "op-steer-wait").await;
    assert_eq!(wait_done["state"], json!("finished"));
    assert_eq!(
        wait_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-steer-w-succ")
    );
    assert_eq!(
        wait_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("successor arrived")
    );
}
