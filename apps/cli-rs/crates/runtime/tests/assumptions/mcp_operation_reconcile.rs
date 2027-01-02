#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::support::StaticBackend;
use crate::support::UserOneControlPlane;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, McpChatRequest, McpCreateRequest,
    McpOperationGetRequest, McpOrchestrationOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, AcpInboundEvent, AuthMethodDescriptor,
    BackendNetworkPolicy, BackendProfile, CapabilitySet, ClockPort, DataPlanePushSink,
    DataPlaneRoom, DataPlaneSyncPort, LocalMachineRegistration, LoroSessionDocMutation,
    OperationItemError, OperationItemRecord, OperationItemStatus, OperationKind, OperationState,
    ProfileId, RemoteMachinePresence, RemoteSyncHandle, RoomObserverGeneration,
    SequentialIdGenerator, StoredOperationRecord, VirtualClock, WellKnownDiscoveryDocument,
    build_operation_completion_value, format_iso_millis,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct ReconcileTestInbox {
    inner: MemoryInbox,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
    get_overrides: Mutex<VecDeque<PortResult<Option<StoredOperationRecord>>>>,
    acked: Mutex<BTreeSet<(String, String)>>,
    paused_sessions: Mutex<BTreeSet<(String, String)>>,
    set_inbox_paused_calls: AtomicUsize,
    receipt_delivered: tokio::sync::Notify,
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
        self.set_inbox_paused_calls.fetch_add(1, Ordering::SeqCst);
        let mut set = self.paused_sessions.lock().expect("paused_sessions");
        let key = (ws.0.clone(), sid.0.clone());
        if paused {
            set.insert(key);
        } else {
            set.remove(&key);
        }
        self.inner.set_inbox_paused(ws, sid, paused)
    }

    fn is_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId) -> PortResult<bool> {
        Ok(self
            .paused_sessions
            .lock()
            .expect("paused_sessions")
            .contains(&(ws.0.clone(), sid.0.clone())))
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
        if let Some(next) = self
            .get_overrides
            .lock()
            .expect("get_overrides")
            .pop_front()
        {
            return next;
        }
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
        self.receipt_delivered.notify_one();
        Ok(())
    }

    fn pending_operation_receipts(
        &self,
        workspace: &WorkspaceId,
        machine: &str,
    ) -> PortResult<Vec<StoredOperationRecord>> {
        let ops = self.ops.lock().unwrap();
        let receipts = self.receipts.lock().unwrap();
        let acked = self.acked.lock().unwrap();
        Ok(receipts
            .difference(&acked)
            .filter_map(|k| ops.get(k))
            .filter(|op| op.workspace_id == workspace.0 && op.owner_machine_id == machine)
            .cloned()
            .collect())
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
    setup_reconcile_runtime_with(Arc::new(FakeAcpLauncher {
        cancel_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    }))
}

fn setup_reconcile_runtime_with(
    acp: Arc<dyn AcpLauncherPort>,
) -> (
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
            default_cwd: PathBuf::from("/tmp/lody-reconcile-test"),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            acp,
            worktree: Arc::new(RecordingWorktree::default()),
            clock: clock.clone(),
            ids: Arc::new(SequentialIdGenerator::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(80),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, hub, inbox, clock)
}

/// Finishes every prompt, so a session is idle again once its turn has run.
struct FinishingAcpLauncher;
struct FinishingAcpSession(Arc<dyn AcpEventSink>);

impl AcpLauncherPort for FinishingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(FinishingAcpSession(sink)))
    }
}

impl AcpSessionPort for FinishingAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-finishing"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        let sink = Arc::clone(&self.0);
        drop(tokio::spawn(async move {
            sink.on_acp_event(lody_ports::AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        }));
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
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

/// `lody_operation(get)` is read-only, so first deliver the room-changed
/// notification a real writer of the target session would produce.
async fn query_op_json(runtime: &DaemonRuntime, ws: &WorkspaceId, op_id: &str) -> Value {
    let before = read_op_json(runtime, ws, op_id).await;
    let targets: Vec<String> = before["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.pointer("/target/sessionId").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .collect();
    if targets.is_empty() {
        return before;
    }
    for sid in targets {
        runtime.notify_data_plane_room_changed(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
    }
    read_op_json(runtime, ws, op_id).await
}

async fn read_op_json(runtime: &DaemonRuntime, ws: &WorkspaceId, op_id: &str) -> Value {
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

    // Unstarted `pending` steer without successor assistant also keeps original reply (TS :400-408).
    seed_session_meta(&hub, &ws, "child-steer-pending", "loro");
    seed_op(
        &inbox,
        &ws,
        "op-steer-pending",
        "child-steer-pending",
        "turn-steer-p-base",
        false,
        true,
    );
    let mut pending_ledger = BTreeMap::new();
    pending_ledger.insert(
        "steerOperationLedger".to_string(),
        json!({
            "steer:turn-steer-p-succ": {
                "expectedTurnId": "asst-steer-p-base",
                "delivery": "applied",
                "userTurnId": "turn-steer-p-succ",
            }
        }),
    );
    hub.update_loro_session_meta_fields(&ws, "child-steer-pending", &pending_ledger)
        .expect("set pending steer ledger");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-pending",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-steer-p-base".to_string(),
            user_turn_id: "turn-steer-p-base".to_string(),
            timestamp: "2026-12-13T10:00:01.000Z".to_string(),
            started_at: 1_770_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure pending base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-pending",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-steer-p-base".to_string(),
            text: "pending steer leaves base".to_string(),
        },
    )
    .expect("append pending base text");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-pending",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-steer-p-base".to_string(),
            ended_at: 1_770_000_002_000,
            error_text: None,
        },
    )
    .expect("finish pending base assistant");
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-pending",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-steer-p-succ".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "unstarted pending steer".to_string(),
            items: None,
            input_config: json!({}),
            timestamp: "2026-12-13T10:00:02.500Z".to_string(),
        },
    )
    .expect("append pending unstarted steer");
    let pending_done = query_op_json(&runtime, &ws, "op-steer-pending").await;
    assert_eq!(pending_done["state"], json!("finished"));
    assert_eq!(
        pending_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        pending_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-steer-p-base")
    );
    assert_eq!(
        pending_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("pending steer leaves base")
    );

    // 6. Steer handoff with processing/pending_apply successor user row waits until successor assistant arrives, then settles with it.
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

    // `pending_apply` without successor assistant also keeps waiting.
    hub.mutate_loro_session_doc(
        &ws,
        "child-steer-wait",
        false,
        &LoroSessionDocMutation::SetUserTurnStatus {
            turn_id: "turn-steer-w-succ".to_string(),
            status: "pending_apply".to_string(),
            mark_read: false,
        },
    )
    .expect("set pending_apply steer user");
    let wait_pending_apply = query_op_json(&runtime, &ws, "op-steer-wait").await;
    assert_eq!(wait_pending_apply["state"], json!("active"));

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

fn reconcile_remote_backend() -> StaticBackend<UserOneControlPlane> {
    StaticBackend {
        profile: BackendProfile {
            profile_id: ProfileId("prof-reconcile-remote".to_string()),
            server_origin: "https://example.invalid".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst-reconcile-remote".to_string(),
                control_api_url: "https://example.invalid/api".to_string(),
                auth_issuer_url: "https://example.invalid/auth".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        control: Arc::new(UserOneControlPlane),
    }
}

struct ReconcileRemoteSyncHandle {
    caller_hub: Arc<LoroEngineHub>,
    remote_hub: Arc<LoroEngineHub>,
    fail_push: Arc<AtomicBool>,
    push_attempts: Arc<AtomicUsize>,
    push_ok_tx: tokio::sync::watch::Sender<u64>,
}

impl ReconcileRemoteSyncHandle {
    fn sync_room_from_remote(&self, ws: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let exported = self.remote_hub.export_room_delta(ws, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.caller_hub.import_room_delta(ws, room, payload)?);
        }
        Ok(())
    }

    fn sync_room_to_remote(&self, ws: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let exported = self.caller_hub.export_room_delta(ws, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.remote_hub.import_room_delta(ws, room, payload)?);
        }
        Ok(())
    }
}

impl DataPlanePushSink for ReconcileRemoteSyncHandle {
    fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}

    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }

    fn room_observer_generation(
        &self,
        _workspace_id: &str,
        _room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        RoomObserverGeneration::Active(1)
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        _timeout_ms: u64,
        _retain_ms: u64,
    ) -> PortResult<()> {
        if let DataPlaneRoom::Doc { doc_id } = room
            && let Some(sid) = doc_id.strip_prefix("session-")
        {
            return self.ensure_remote_session_synced(workspace_id, sid);
        }
        Ok(())
    }
}

impl RemoteSyncHandle for ReconcileRemoteSyncHandle {
    fn shutdown(&self) {}

    fn machine_presence(&self, _workspace_id: &str, machine_id: &str) -> RemoteMachinePresence {
        if machine_id == "machine-remote" {
            RemoteMachinePresence::Online
        } else {
            RemoteMachinePresence::Unknown
        }
    }

    fn refresh_workspace_meta(&self, workspace_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(&WorkspaceId(workspace_id.to_string()), &DataPlaneRoom::Meta)
    }

    fn ensure_remote_machine_flock_synced(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{machine_id}"),
        };
        self.sync_room_from_remote(&WorkspaceId(workspace_id.to_string()), &room)
    }

    fn ensure_remote_session_synced(&self, workspace_id: &str, session_id: &str) -> PortResult<()> {
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        self.sync_room_from_remote(&WorkspaceId(workspace_id.to_string()), &room)
    }

    fn dispatch_remote_session_rooms(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        self.push_attempts.fetch_add(1, Ordering::SeqCst);
        if self.fail_push.load(Ordering::SeqCst) {
            return Err(PortError::retryable(
                "503 simulated remote push failure",
                None,
            ));
        }
        let ws = WorkspaceId(workspace_id.to_string());
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        self.sync_room_to_remote(&ws, &doc_room)?;
        self.sync_room_to_remote(&ws, &DataPlaneRoom::Meta)?;
        self.push_ok_tx.send_modify(|n| *n += 1);
        Ok(())
    }
}

struct WatchingAcpLauncher {
    launches: tokio::sync::watch::Sender<u64>,
    cancel_calls: Arc<AtomicUsize>,
}

impl AcpLauncherPort for WatchingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.launches.send_modify(|n| *n += 1);
        FakeAcpLauncher {
            cancel_calls: Arc::clone(&self.cancel_calls),
        }
        .launch_session(spec, sink)
    }
}

fn build_e2e_remote_runtime(
    caller_hub: &Arc<LoroEngineHub>,
    inbox: &Arc<ReconcileTestInbox>,
    clock: Arc<VirtualClock>,
) -> (DaemonRuntime, tokio::sync::watch::Receiver<u64>) {
    let mid = MachineId("machine-caller".to_string());
    let (launch_tx, launch_rx) = tokio::sync::watch::channel(0u64);
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: PathBuf::from("/tmp/lody-reconcile-e2e"),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            engine: Arc::new(RepoEngineClient::new(Arc::clone(caller_hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            acp: Arc::new(WatchingAcpLauncher {
                launches: launch_tx,
                cancel_calls: Arc::new(AtomicUsize::new(0)),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: Some(Arc::new(reconcile_remote_backend())),
            clock,
            ids: Arc::new(SequentialIdGenerator::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(80),
    )
    .with_data_plane(Arc::clone(caller_hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, launch_rx)
}

async fn query_e2e_op(runtime: &DaemonRuntime, ws: &WorkspaceId, op_id: &str) -> Value {
    let caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId("seed-sess-1".to_string()),
        machine_id: MachineId("machine-caller".to_string()),
        account_id: Some(UserId("user-1".to_string())),
    };
    let resp = runtime
        .query_async(
            &caller,
            AppQuery::McpOperationGet {
                req: McpOperationGetRequest {
                    workspace_id: ws.clone(),
                    invoking_session_id: SessionId("seed-sess-1".to_string()),
                    operation_id: op_id.to_string(),
                },
            },
        )
        .await
        .expect("query e2e op");
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected Json payload, got {other:?}"),
    }
}

#[tokio::test]
async fn remote_push_failure_preserves_retry_and_restart_without_settling_pending() {
    let caller_mid = MachineId("machine-caller".to_string());
    let remote_mid = MachineId("machine-remote".to_string());
    let ws = WorkspaceId("ws-reconcile-e2e".to_string());

    let caller_hub = LoroEngineHub::in_memory(caller_mid.clone());
    let remote_hub = LoroEngineHub::in_memory(remote_mid.clone());
    let inbox = Arc::new(ReconcileTestInbox::default());
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));

    let fail_push = Arc::new(AtomicBool::new(true));
    let push_attempts = Arc::new(AtomicUsize::new(0));
    let (push_ok_tx, mut push_ok_rx) = tokio::sync::watch::channel(0u64);

    let (runtime1, mut launch_rx) =
        build_e2e_remote_runtime(&caller_hub, &inbox, Arc::clone(&clock));
    let handle1 = Arc::new(ReconcileRemoteSyncHandle {
        caller_hub: Arc::clone(&caller_hub),
        remote_hub: Arc::clone(&remote_hub),
        fail_push: Arc::clone(&fail_push),
        push_attempts: Arc::clone(&push_attempts),
        push_ok_tx: push_ok_tx.clone(),
    });
    runtime1.set_data_plane_push_sink(Arc::clone(&handle1) as Arc<dyn DataPlanePushSink>);
    runtime1.set_remote_sync_handle(Arc::clone(&handle1) as Arc<dyn RemoteSyncHandle>);

    caller_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: caller_mid.0.clone(),
                machine_name: "Caller".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
            },
        )
        .expect("register caller");
    remote_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: remote_mid.0.clone(),
                machine_name: "Remote".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "linux".to_string(),
            },
        )
        .expect("register remote");
    let remote_mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, remote_mid.0),
    };
    remote_hub
        .flock_put_batch(
            &ws,
            &remote_mf,
            &[(
                &["agentConfig", "cfg-remote-1"],
                &json!({
                    "id": "cfg-remote-1",
                    "name": "Remote Agent",
                    "machineId": remote_mid.0,
                    "cliType": "custom",
                    "agentType": "custom",
                    "enabled": true,
                }),
            )],
        )
        .expect("seed remote cfg flock");
    handle1.refresh_workspace_meta(&ws.0).expect("sync meta");

    let mut seed_meta = BTreeMap::new();
    seed_meta.insert("id".to_string(), json!("seed-sess-1"));
    seed_meta.insert("machineId".to_string(), json!(caller_mid.0));
    seed_meta.insert("userId".to_string(), json!("user-1"));
    seed_meta.insert("cliType".to_string(), json!("custom"));
    seed_meta.insert("agentType".to_string(), json!("custom"));
    seed_meta.insert("agentConfigId".to_string(), json!("cfg-seed"));
    seed_meta.insert("title".to_string(), json!("Seed"));
    seed_meta.insert("historyBackend".to_string(), json!("loro"));
    caller_hub
        .create_loro_session_meta(&ws, "seed-sess-1", &seed_meta)
        .expect("seed parent meta");
    let host = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("user-1".to_string())),
    };
    runtime1
        .execute_async(
            &host,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: SessionId("seed-sess-1".to_string()),
                turn_id: TurnId("seed-turn-1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "seed-parent".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "Activate parent".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("activate parent");
    tokio::time::timeout(Duration::from_secs(2), async {
        while *launch_rx.borrow() < 1 {
            if launch_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("parent active");

    let agent_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId("seed-sess-1".to_string()),
        machine_id: caller_mid.clone(),
        account_id: Some(UserId("user-1".to_string())),
    };
    let make_req = |op_id: &str, standalone: bool| McpCreateRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId("seed-sess-1".to_string()),
        operation_id: Some(op_id.to_string()),
        prompt: Some("Remote turn".to_string()),
        resume: None,
        standalone: Some(standalone),
        parent_conversation_id: None,
        use_current_session_as_parent: Some(false),
        work_context: Some(json!({ "kind": "chat" })),
        agent_config_id: Some("cfg-remote-1".to_string()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: Some(remote_mid.0.clone()),
        delivery_mode: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
        session_id: None,
        adapter_id: None,
        source_turn_id: None,
    };

    // 1. Standalone remote create whose initial push fails: caller prewrote `latestUserMsgId` and
    //    `pending` user turn locally, so it must stay `active` with `inputDurable: false`.
    let sa_resp = runtime1
        .execute_async(
            &agent_caller,
            AppCommand::McpSessionCreate {
                req: make_req("op-remote-sa-fail", true),
            },
        )
        .await
        .expect("create standalone remote op");
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: sa_init }) = sa_resp
    else {
        panic!("expected json create response");
    };
    assert_eq!(sa_init["state"], json!("active"));
    assert_eq!(sa_init["items"][0]["inputDurable"], json!(false));

    // 2. Normal remote create whose initial push fails: must stay `active` + `inputDurable: false`.
    let norm_resp = runtime1
        .execute_async(
            &agent_caller,
            AppCommand::McpSessionCreate {
                req: make_req("op-remote-norm-fail", false),
            },
        )
        .await
        .expect("create normal remote op");
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: norm_init }) =
        norm_resp
    else {
        panic!("expected json create response");
    };
    assert_eq!(norm_init["state"], json!("active"));
    assert_eq!(norm_init["items"][0]["inputDurable"], json!(false));
    let norm_target_sid = norm_init["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("norm target sid")
        .to_string();
    let norm_user_turn_id = norm_init["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("norm user turn id")
        .to_string();

    // Reconnect retry while push still fails: neither standalone nor normal promotes/settles
    // from `pending`. `lody_operation(get)` is read-only, so the retry comes from the Meta
    // reconnect signal.
    let attempts_before_retry = push_attempts.load(Ordering::SeqCst);
    runtime1.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(2), async {
        while push_attempts.load(Ordering::SeqCst) < attempts_before_retry + 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reconnect retried both pending remote pushes");
    let sa_retry = query_e2e_op(&runtime1, &ws, "op-remote-sa-fail").await;
    let norm_retry = query_e2e_op(&runtime1, &ws, "op-remote-norm-fail").await;
    assert_eq!(sa_retry["state"], json!("active"));
    assert_eq!(sa_retry["items"][0]["inputDurable"], json!(false));
    assert_eq!(norm_retry["state"], json!("active"));
    assert_eq!(norm_retry["items"][0]["inputDurable"], json!(false));
    assert!(push_attempts.load(Ordering::SeqCst) >= attempts_before_retry + 2);
    assert!(
        remote_hub
            .read_loro_session_history_entries(&ws, &norm_target_sid)
            .unwrap_or_default()
            .is_empty()
    );

    // 3. Simulated daemon restart onto persisted `caller_hub` and `inbox` while push recovers.
    runtime1.shutdown().await;
    let (runtime2, _launch_rx2) = build_e2e_remote_runtime(&caller_hub, &inbox, Arc::clone(&clock));
    let handle2 = Arc::new(ReconcileRemoteSyncHandle {
        caller_hub: Arc::clone(&caller_hub),
        remote_hub: Arc::clone(&remote_hub),
        fail_push: Arc::clone(&fail_push),
        push_attempts: Arc::clone(&push_attempts),
        push_ok_tx,
    });
    runtime2.set_data_plane_push_sink(Arc::clone(&handle2) as Arc<dyn DataPlanePushSink>);

    // While still disconnected/failing, restart poll does not falsely mark `pending` durable.
    let norm_restarted_fail = query_e2e_op(&runtime2, &ws, "op-remote-norm-fail").await;
    assert_eq!(norm_restarted_fail["state"], json!("active"));
    assert_eq!(
        norm_restarted_fail["items"][0]["inputDurable"],
        json!(false)
    );

    // Recover transport and attach sync handle on restarted daemon; startup recovery flushes both.
    let target_ok = *push_ok_rx.borrow() + 2;
    fail_push.store(false, Ordering::SeqCst);
    runtime2.set_remote_sync_handle(Arc::clone(&handle2) as Arc<dyn RemoteSyncHandle>);
    tokio::time::timeout(Duration::from_secs(2), async {
        while *push_ok_rx.borrow() < target_ok {
            if push_ok_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("restarted runtime flushed both pending remote pushes");

    // Standalone now settles succeeded once remote push succeeded; normal promotes `inputDurable`
    // and continues waiting until remote target finishes matching assistant turn.
    let sa_done = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let snap = query_e2e_op(&runtime2, &ws, "op-remote-sa-fail").await;
            if snap["state"] == json!("finished") {
                break snap;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("standalone remote op settles after recovered push");
    assert_eq!(
        sa_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        sa_done["completion"]["value"]["items"][0]["standalone"],
        json!(true)
    );

    let norm_after_push = query_e2e_op(&runtime2, &ws, "op-remote-norm-fail").await;
    assert_eq!(norm_after_push["state"], json!("active"));
    assert_eq!(norm_after_push["items"][0]["inputDurable"], json!(true));
    assert!(
        remote_hub
            .read_loro_session_history_entries(&ws, &norm_target_sid)
            .unwrap_or_default()
            .iter()
            .any(|e| {
                e.get("role").and_then(Value::as_str) == Some("user")
                    && e.get("id").and_then(Value::as_str) == Some(norm_user_turn_id.as_str())
            })
    );

    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &norm_target_sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-remote-e2e-1".to_string(),
                user_turn_id: norm_user_turn_id.clone(),
                timestamp: "2026-12-13T10:00:05.000Z".to_string(),
                started_at: 1_770_000_005_000,
                model_info: None,
            },
        )
        .expect("ensure remote e2e assistant");
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &norm_target_sid,
            false,
            &LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "asst-remote-e2e-1".to_string(),
                text: "remote completed".to_string(),
            },
        )
        .expect("append remote e2e text");
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &norm_target_sid,
            false,
            &LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst-remote-e2e-1".to_string(),
                ended_at: 1_770_000_006_000,
                error_text: None,
            },
        )
        .expect("finish remote e2e assistant");
    // The remote turn arrives the way sync delivers it: pull the room, then signal the change.
    let norm_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{norm_target_sid}"),
    };
    handle2
        .sync_room_from_remote(&ws, &norm_room)
        .expect("pull remote target room");
    runtime2.notify_data_plane_room_changed(&ws, &norm_room);
    let norm_done = query_e2e_op(&runtime2, &ws, "op-remote-norm-fail").await;
    assert_eq!(norm_done["state"], json!("finished"));
    assert_eq!(
        norm_done["completion"]["value"]["items"][0]["assistantTurnId"],
        json!("asst-remote-e2e-1")
    );
    assert_eq!(
        norm_done["completion"]["value"]["items"][0]["output"]["text"],
        json!("remote completed")
    );

    // 4. Local operation with `inputDurable: false` + `latestUserMsgId` + `pending` user turn is NOT blocked.
    let mut local_meta = BTreeMap::new();
    local_meta.insert("id".to_string(), json!("local-child-pending"));
    local_meta.insert("machineId".to_string(), json!(caller_mid.0));
    local_meta.insert("userId".to_string(), json!("user-1"));
    local_meta.insert("historyBackend".to_string(), json!("loro"));
    local_meta.insert("latestUserMsgId".to_string(), json!("turn-local-nd"));
    caller_hub
        .create_loro_session_meta(&ws, "local-child-pending", &local_meta)
        .expect("seed local meta");
    caller_hub
        .mutate_loro_session_doc(
            &ws,
            "local-child-pending",
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: "turn-local-nd".to_string(),
                user_id: "user-1".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "local pending".to_string(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-13T10:00:00.000Z".to_string(),
            },
        )
        .expect("append local pending user");
    inbox.seed_active_op(&AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: caller_mid.0.clone(),
        requester_session_id: SessionId("seed-sess-1".to_string()),
        requester_user_id: UserId("user-1".to_string()),
        operation_id: "op-local-sa-pending".to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: "fp-local-sa".to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: json!({ "targetMachineId": caller_mid.0 }).to_string(),
        initiator_chain_depth: 0,
        created_at_ms: 1_770_000_000_000,
        deadline_at_ms: 1_770_000_120_000,
        initial_items: vec![OperationItemRecord {
            index: 0,
            key: "session".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("local-child-pending".to_string()),
            user_turn_id: Some("turn-local-nd".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: true,
            input_durable: false,
        }],
    });
    runtime2.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-local-child-pending".to_string(),
        },
    );
    let local_done = query_e2e_op(&runtime2, &ws, "op-local-sa-pending").await;
    assert_eq!(local_done["state"], json!("finished"));
    assert_eq!(
        local_done["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        local_done["completion"]["value"]["items"][0]["standalone"],
        json!(true)
    );
    runtime2.shutdown().await;
}

#[tokio::test]
async fn mcp_create_and_chat_enforce_source_turn_id_and_cross_account_reuse() {
    type RecordedSinks = Arc<Mutex<Vec<(String, Arc<dyn AcpEventSink>)>>>;

    struct MultiTurnAcpLauncher {
        prompt_tx: tokio::sync::watch::Sender<u64>,
        sinks: RecordedSinks,
    }

    struct MultiTurnAcpSession {
        adapter_id: String,
        prompt_tx: tokio::sync::watch::Sender<u64>,
        sink: Arc<dyn AcpEventSink>,
    }

    impl AcpSessionPort for MultiTurnAcpSession {
        fn acp_session_id(&self) -> &str {
            "acp-multi-turn"
        }
        fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
            if self.adapter_id == "seed-shared-adapter" || self.adapter_id == "seed-owned-adapter" {
                self.prompt_tx.send_modify(|n| *n += 1);
            }
            Ok(())
        }
        fn steer(&self, _prompt_text: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".to_string(),
            });
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    impl AcpLauncherPort for MultiTurnAcpLauncher {
        fn max_concurrent_starts(&self) -> usize {
            4
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            let adapter_id = spec.adapter_id.clone();
            self.sinks
                .lock()
                .expect("sinks")
                .push((adapter_id.clone(), Arc::clone(&sink)));
            Ok(Box::new(MultiTurnAcpSession {
                adapter_id,
                prompt_tx: self.prompt_tx.clone(),
                sink,
            }))
        }
    }

    let mid = MachineId("machine-caller".to_string());
    let ws = WorkspaceId("ws-reuse-identity".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let inbox = Arc::new(ReconcileTestInbox::default());
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));
    let (prompt_tx, mut prompt_rx) = tokio::sync::watch::channel(0u64);
    let sinks: RecordedSinks = Arc::new(Mutex::new(Vec::new()));

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: PathBuf::from("/tmp/lody-reuse-test"),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(FixedProjects),
            diff_store: Arc::new(RecordingDiff::default()),
            acp: Arc::new(MultiTurnAcpLauncher {
                prompt_tx,
                sinks: Arc::clone(&sinks),
            }),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: Some(Arc::new(reconcile_remote_backend())),
            clock,
            ids: Arc::new(SequentialIdGenerator::default()),
            ..crate::support::noop_deps(mid.clone())
        },
        Duration::from_millis(20),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    hub.register_local_machine(
        &ws,
        &LocalMachineRegistration {
            host_type: lody_ports::MachineHostType::User,
            machine_id: mid.0.clone(),
            machine_name: "Caller".to_string(),
            owner_user_id: "user-1".to_string(),
            cli_version: "0.0.0-test".to_string(),
            os: "macos".to_string(),
        },
    )
    .expect("register local");
    let local_mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    hub.flock_put_batch(
        &ws,
        &local_mf,
        &[(
            &["agentConfig", "cfg-local"],
            &json!({
                "id": "cfg-local",
                "name": "Local Agent",
                "machineId": mid.0,
                "cliType": "custom",
                "agentType": "custom",
                "enabled": true,
            }),
        )],
    )
    .expect("seed local cfg");

    // Seed shared (no explicit owner) invoking session + shared target + owned session + owned target.
    for (sid, owner) in [
        ("seed-shared", None),
        ("target-shared", None),
        ("seed-owned", Some("user-1")),
        ("target-owned", Some("user-1")),
    ] {
        let mut meta = BTreeMap::new();
        meta.insert("id".to_string(), json!(sid));
        meta.insert("machineId".to_string(), json!(mid.0));
        if let Some(uid) = owner {
            meta.insert("userId".to_string(), json!(uid));
        }
        meta.insert("cliType".to_string(), json!("custom"));
        meta.insert("agentType".to_string(), json!("custom"));
        meta.insert("agentConfigId".to_string(), json!("cfg-local"));
        meta.insert("title".to_string(), json!(sid));
        // The two parent actors are created below via CreateSession. Only the
        // targets use Loro history, otherwise the second chat bypasses the parent actor.
        if sid.starts_with("target-") {
            meta.insert("historyBackend".to_string(), json!("loro"));
        }
        hub.create_loro_session_meta(&ws, sid, &meta)
            .expect("seed session meta");
    }

    let activate = |sid: &str, tid: &str, uid: Option<&str>, adapter_id: &str| {
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: uid.map(|u| UserId(u.to_string())),
        };
        let ws = ws.clone();
        let sid = SessionId(sid.to_string());
        let tid = TurnId(tid.to_string());
        let adapter_id = adapter_id.to_string();
        let rt = &runtime;
        async move {
            rt.execute_async(
                &caller,
                AppCommand::CreateSession {
                    workspace_id: ws,
                    session_id: sid,
                    turn_id: tid,
                    local_project_id: None,
                    base_branch: None,
                    new_branch: None,
                    use_worktree: false,
                    adapter_id,
                    custom_acp: None,
                    mcp_server_ids: Vec::new(),
                    prompt: "Start parent".to_string(),
                    title: None,
                    mode_id: None,
                    model_id: None,
                },
            )
            .await
            .expect("activate session");
        }
    };

    activate("seed-shared", "shared-turn-1", None, "seed-shared-adapter").await;
    drop(
        tokio::time::timeout(Duration::from_secs(2), prompt_rx.wait_for(|&n| n >= 1))
            .await
            .expect("shared-turn-1 timeout")
            .expect("shared-turn-1 watch closed"),
    );
    let shared_handle = runtime
        .session_handle(&ws, &SessionId("seed-shared".to_string()))
        .expect("seed-shared handle");
    wait_for_running_or_idle(&shared_handle, true).await;

    activate(
        "seed-owned",
        "owned-turn-1",
        Some("user-1"),
        "seed-owned-adapter",
    )
    .await;
    drop(
        tokio::time::timeout(Duration::from_secs(2), prompt_rx.wait_for(|&n| n >= 2))
            .await
            .expect("owned-turn-1 timeout")
            .expect("owned-turn-1 watch closed"),
    );
    let owned_handle = runtime
        .session_handle(&ws, &SessionId("seed-owned".to_string()))
        .expect("seed-owned handle");
    wait_for_running_or_idle(&owned_handle, true).await;

    let make_create = |sid: &str, op_id: &str, source_turn_id: Option<&str>| McpCreateRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId(sid.to_string()),
        operation_id: Some(op_id.to_string()),
        prompt: Some("Subtask".to_string()),
        resume: None,
        standalone: Some(false),
        parent_conversation_id: None,
        use_current_session_as_parent: Some(false),
        work_context: Some(json!({ "kind": "chat" })),
        agent_config_id: Some("cfg-local".to_string()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: Some(mid.0.clone()),
        delivery_mode: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
        session_id: None,
        adapter_id: None,
        source_turn_id: source_turn_id.map(ToOwned::to_owned),
    };
    let make_chat =
        |sid: &str, target: &str, op_id: &str, source_turn_id: Option<&str>| McpChatRequest {
            workspace_id: ws.clone(),
            invoking_session_id: SessionId(sid.to_string()),
            session_id: target.to_string(),
            operation_id: Some(op_id.to_string()),
            prompt: "Follow up".to_string(),
            delivery_mode: None,
            steer_active_turn: None,
            quotes: None,
            mode_id: None,
            model_id: None,
            config_option_values: None,
            mcp_server_ids: None,
            deadline_seconds: None,
            attachments: None,
            items: None,
            defaults: None,
            wait: None,
            source_turn_id: source_turn_id.map(ToOwned::to_owned),
        };
    let agent_for = |sid: &str, uid: &str| VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId(sid.to_string()),
        machine_id: mid.clone(),
        account_id: Some(UserId(uid.to_string())),
    };
    let expect_json = |resp: AppResponse| -> Value {
        match resp {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
            other => panic!("expected Json payload, got {other:?}"),
        }
    };
    let expect_err_code = |resp: AppResponse| -> String {
        match resp {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => error.code,
            other => panic!("expected Error payload, got {other:?}"),
        }
    };

    let shared_u1 = agent_for("seed-shared", "user-1");
    let shared_u2 = agent_for("seed-shared", "user-2");
    let owned_u1 = agent_for("seed-owned", "user-1");
    let owned_u2 = agent_for("seed-owned", "user-2");

    // 1. Live turn `shared-turn-1` creates `op-turn-create` and retries idempotently.
    let c1 = expect_json(
        runtime
            .execute_async(
                &shared_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-shared", "op-turn-create", None),
                },
            )
            .await
            .expect("create in turn 1"),
    );
    let stored_c1 = inbox.get_op("seed-shared", "op-turn-create");
    assert_eq!(
        lody_ports::extract_frozen_source_turn_id(&stored_c1.frozen_config_json).as_deref(),
        Some("shared-turn-1")
    );
    let c1_retry = expect_json(
        runtime
            .execute_async(
                &shared_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-shared", "op-turn-create", None),
                },
            )
            .await
            .expect("retry create in same turn"),
    );
    assert_eq!(
        c1_retry["items"][0]["target"]["sessionId"],
        c1["items"][0]["target"]["sessionId"]
    );

    // 2. Chat in `shared-turn-1` also persists `sourceTurnId` and retries idempotently.
    let ch1 = expect_json(
        runtime
            .execute_async(
                &shared_u1,
                AppCommand::McpSessionChat {
                    req: make_chat("seed-shared", "target-shared", "op-turn-chat", None),
                },
            )
            .await
            .expect("chat in turn 1"),
    );
    let stored_ch1 = inbox.get_op("seed-shared", "op-turn-chat");
    assert_eq!(
        lody_ports::extract_frozen_source_turn_id(&stored_ch1.frozen_config_json).as_deref(),
        Some("shared-turn-1")
    );
    let ch1_retry = expect_json(
        runtime
            .execute_async(
                &shared_u1,
                AppCommand::McpSessionChat {
                    req: make_chat("seed-shared", "target-shared", "op-turn-chat", None),
                },
            )
            .await
            .expect("retry chat in same turn"),
    );
    assert_eq!(
        ch1_retry["items"][0]["target"]["userTurnId"],
        ch1["items"][0]["target"]["userTurnId"]
    );

    // 3. Advance `seed-shared` to a new live turn `shared-turn-2`: reusing same operationId + params MUST fail.
    let sink_shared = {
        let guard = sinks.lock().expect("sinks");
        guard
            .iter()
            .find(|(aid, _)| aid == "seed-shared-adapter")
            .map(|(_, sink)| Arc::clone(sink))
            .expect("seed-shared sink")
    };
    sink_shared.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_for_running_or_idle(&shared_handle, false).await;
    runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: None,
            },
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: SessionId("seed-shared".to_string()),
                turn_id: TurnId("shared-turn-2".to_string()),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "Second turn".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("start shared-turn-2");
    drop(
        tokio::time::timeout(Duration::from_secs(2), prompt_rx.wait_for(|&n| n >= 3))
            .await
            .expect("shared-turn-2 timeout")
            .expect("shared-turn-2 watch closed"),
    );
    wait_for_running_or_idle(&shared_handle, true).await;

    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-shared", "op-turn-create", None),
                    },
                )
                .await
                .expect("create turn-2 reuse check"),
        ),
        "OPERATION_ID_REUSED"
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionChat {
                        req: make_chat("seed-shared", "target-shared", "op-turn-chat", None),
                    },
                )
                .await
                .expect("chat turn-2 reuse check"),
        ),
        "OPERATION_ID_REUSED"
    );

    // Frozen trusted sourceTurnId overrides live turn when present (same turn succeeds, other turn rejects).
    let trusted_retry = expect_json(
        runtime
            .execute_async(
                &shared_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-shared", "op-turn-create", Some("shared-turn-1")),
                },
            )
            .await
            .expect("frozen sourceTurnId retry"),
    );
    assert_eq!(
        trusted_retry["items"][0]["target"]["sessionId"],
        c1["items"][0]["target"]["sessionId"]
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-shared", "op-turn-create", Some("shared-turn-3")),
                    },
                )
                .await
                .expect("mismatched frozen sourceTurnId rejected"),
        ),
        "OPERATION_ID_REUSED"
    );

    // 4. Cross-account mismatch on authorized session returns OPERATION_ID_REUSED (not SESSION_PERMISSION_DENIED).
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u2,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-shared", "op-turn-create", Some("shared-turn-1")),
                    },
                )
                .await
                .expect("cross-account create reuse check"),
        ),
        "OPERATION_ID_REUSED"
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u2,
                    AppCommand::McpSessionChat {
                        req: make_chat(
                            "seed-shared",
                            "target-shared",
                            "op-turn-chat",
                            Some("shared-turn-1"),
                        ),
                    },
                )
                .await
                .expect("cross-account chat reuse check"),
        ),
        "OPERATION_ID_REUSED"
    );

    // 5. Real authorization errors still take precedence over OPERATION_ID_REUSED.
    drop(expect_json(
        runtime
            .execute_async(
                &owned_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-owned", "op-owned-create", None),
                },
            )
            .await
            .expect("owned create"),
    ));
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &owned_u2,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-owned", "op-owned-create", Some("owned-turn-1")),
                    },
                )
                .await
                .expect("unauthorized invoking session rejected first"),
        ),
        "SESSION_PERMISSION_DENIED"
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u2,
                    AppCommand::McpSessionChat {
                        req: make_chat(
                            "seed-shared",
                            "target-owned",
                            "op-turn-chat",
                            Some("shared-turn-1"),
                        ),
                    },
                )
                .await
                .expect("unauthorized target session rejected first"),
        ),
        "SESSION_PERMISSION_DENIED"
    );

    // 6. Unscoped compatibility & no unstable latestUserMsgId fallback:
    //    An active session via pre-start pointer (`latestUserMsgId` set, no active turn id) keeps
    //    `sourceTurnId` absent (`None`), retries idempotently when unscoped, and rejects scoped reuse.
    let mut unscoped_meta = BTreeMap::new();
    unscoped_meta.insert("id".to_string(), json!("seed-unscoped"));
    unscoped_meta.insert("machineId".to_string(), json!(mid.0));
    unscoped_meta.insert("cliType".to_string(), json!("custom"));
    unscoped_meta.insert("agentType".to_string(), json!("custom"));
    unscoped_meta.insert("agentConfigId".to_string(), json!("cfg-local"));
    unscoped_meta.insert("title".to_string(), json!("Unscoped"));
    unscoped_meta.insert("historyBackend".to_string(), json!("loro"));
    unscoped_meta.insert("latestUserMsgId".to_string(), json!("history-turn-99"));
    unscoped_meta.insert("lastMessageAt".to_string(), json!(1_770_000_000_000i64));
    unscoped_meta.insert("lastActivityAt".to_string(), json!(1_770_000_000_000i64));
    hub.create_loro_session_meta(&ws, "seed-unscoped", &unscoped_meta)
        .expect("seed unscoped session");
    let unscoped_u1 = agent_for("seed-unscoped", "user-1");

    let u1_created = expect_json(
        runtime
            .execute_async(
                &unscoped_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-unscoped", "op-unscoped-create", None),
                },
            )
            .await
            .expect("unscoped create succeeds"),
    );
    let stored_unscoped = inbox.get_op("seed-unscoped", "op-unscoped-create");
    assert_eq!(
        lody_ports::extract_frozen_source_turn_id(&stored_unscoped.frozen_config_json),
        None,
        "must not fall back to unstable latestUserMsgId"
    );
    let u1_retry = expect_json(
        runtime
            .execute_async(
                &unscoped_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-unscoped", "op-unscoped-create", None),
                },
            )
            .await
            .expect("unscoped retry remains idempotent"),
    );
    assert_eq!(
        u1_retry["items"][0]["target"]["sessionId"],
        u1_created["items"][0]["target"]["sessionId"]
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &unscoped_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-unscoped", "op-unscoped-create", Some("turn-1")),
                    },
                )
                .await
                .expect("scoped caller cannot claim unscoped op"),
        ),
        "OPERATION_ID_REUSED"
    );
    // Scoped op cannot be claimed by an unscoped active caller (`None` vs `Some`).
    drop(expect_json(
        runtime
            .execute_async(
                &unscoped_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-unscoped", "op-scoped-on-unscoped", Some("turn-1")),
                },
            )
            .await
            .expect("scoped create"),
    ));
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &unscoped_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-unscoped", "op-scoped-on-unscoped", None),
                    },
                )
                .await
                .expect("unscoped caller cannot claim scoped op"),
        ),
        "OPERATION_ID_REUSED"
    );

    // 7. Unparseable canonical_command_json on an existing operation fails closed as
    //    OPERATION_ID_REUSED before target lookup/preparation rather than entering selector normalization.
    inbox.seed_active_op(&AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: mid.0.clone(),
        requester_session_id: SessionId("seed-unscoped".to_string()),
        requester_user_id: UserId("user-1".to_string()),
        operation_id: "op-corrupt-canonical".to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: "non-matching-fingerprint".to_string(),
        canonical_command_json: "{corrupt-json".to_string(),
        frozen_config_json: json!({
            "targetMachineId": mid.0,
            "agentConfigId": "cfg-local",
        })
        .to_string(),
        initiator_chain_depth: 1,
        created_at_ms: 1_770_000_000_000,
        deadline_at_ms: 1_770_000_060_000,
        initial_items: Vec::new(),
    });
    let mut corrupt_req = make_create("seed-unscoped", "op-corrupt-canonical", None);
    corrupt_req.machine_id = Some("missing-remote-machine".to_string());
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &unscoped_u1,
                    AppCommand::McpSessionCreate { req: corrupt_req }
                )
                .await
                .expect("corrupt canonical_command_json must fail closed"),
        ),
        "OPERATION_ID_REUSED"
    );

    // 8. `userId: "local-host"` must never mask an explicit `ownerUserId`: cross-account caller fails.
    let mut masked_meta = BTreeMap::new();
    masked_meta.insert("id".to_string(), json!("seed-masked-owner"));
    masked_meta.insert("machineId".to_string(), json!(mid.0));
    masked_meta.insert("userId".to_string(), json!("local-host"));
    masked_meta.insert("ownerUserId".to_string(), json!("user-1"));
    masked_meta.insert("cliType".to_string(), json!("custom"));
    masked_meta.insert("agentType".to_string(), json!("custom"));
    masked_meta.insert("agentConfigId".to_string(), json!("cfg-local"));
    masked_meta.insert("title".to_string(), json!("Masked Owner"));
    masked_meta.insert("historyBackend".to_string(), json!("loro"));
    masked_meta.insert("latestUserMsgId".to_string(), json!("history-turn-masked"));
    masked_meta.insert("lastMessageAt".to_string(), json!(1_770_000_000_000i64));
    masked_meta.insert("lastActivityAt".to_string(), json!(1_770_000_000_000i64));
    hub.create_loro_session_meta(&ws, "seed-masked-owner", &masked_meta)
        .expect("seed masked owner session");
    let masked_u1 = agent_for("seed-masked-owner", "user-1");
    let masked_u2 = agent_for("seed-masked-owner", "user-2");
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &masked_u2,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-masked-owner", "op-masked-deny", None),
                    },
                )
                .await
                .expect("foreign caller must be denied even when userId is local-host"),
        ),
        "SESSION_PERMISSION_DENIED"
    );
    drop(expect_json(
        runtime
            .execute_async(
                &masked_u1,
                AppCommand::McpSessionCreate {
                    req: make_create("seed-masked-owner", "op-masked-allow", None),
                },
            )
            .await
            .expect("explicit ownerUserId caller succeeds when userId is local-host"),
    ));

    // 9. Corrupt canonical_command_json with matching fingerprint (Finished / durable, pre-lock and
    //    in-lock reload) must reject with OPERATION_ID_REUSED for both create and chat.
    let mut corrupt_same_create = stored_c1.clone();
    corrupt_same_create.operation_id = "op-corrupt-same-fp-create".to_string();
    corrupt_same_create.state = OperationState::Finished;
    corrupt_same_create.canonical_command_json = "{corrupt-same-fp".to_string();
    inbox.ops.lock().expect("ops").insert(
        (
            "seed-shared".to_string(),
            "op-corrupt-same-fp-create".to_string(),
        ),
        corrupt_same_create,
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create(
                            "seed-shared",
                            "op-corrupt-same-fp-create",
                            Some("shared-turn-1"),
                        ),
                    },
                )
                .await
                .expect("matching fingerprint create with corrupt JSON must fail"),
        ),
        "OPERATION_ID_REUSED"
    );

    let mut corrupt_same_chat = stored_ch1.clone();
    corrupt_same_chat.operation_id = "op-corrupt-same-fp-chat".to_string();
    corrupt_same_chat.state = OperationState::Finished;
    corrupt_same_chat.canonical_command_json = "null".to_string();
    inbox.ops.lock().expect("ops").insert(
        (
            "seed-shared".to_string(),
            "op-corrupt-same-fp-chat".to_string(),
        ),
        corrupt_same_chat,
    );
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionChat {
                        req: make_chat(
                            "seed-shared",
                            "target-shared",
                            "op-corrupt-same-fp-chat",
                            Some("shared-turn-1"),
                        ),
                    },
                )
                .await
                .expect("matching fingerprint chat with non-object JSON must fail"),
        ),
        "OPERATION_ID_REUSED"
    );

    let mut valid_precheck = stored_c1.clone();
    valid_precheck.state = OperationState::Finished;
    if let Some(item) = valid_precheck.items.first_mut() {
        item.input_durable = true;
    }
    let mut corrupt_in_lock = valid_precheck.clone();
    corrupt_in_lock.canonical_command_json = "{corrupt-in-lock".to_string();
    {
        let mut overrides = inbox.get_overrides.lock().expect("get_overrides");
        overrides.push_back(Ok(Some(valid_precheck)));
        overrides.push_back(Ok(Some(corrupt_in_lock)));
    }
    assert_eq!(
        expect_err_code(
            runtime
                .execute_async(
                    &shared_u1,
                    AppCommand::McpSessionCreate {
                        req: make_create("seed-shared", "op-turn-create", Some("shared-turn-1")),
                    },
                )
                .await
                .expect("in-lock reload with corrupt canonical_command_json must fail"),
        ),
        "OPERATION_ID_REUSED"
    );
    assert!(
        inbox
            .get_overrides
            .lock()
            .expect("get_overrides")
            .is_empty()
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn mcp_create_and_chat_in_lock_reload_rejects_error_and_missing_without_using_stale_active() {
    let caller_mid = MachineId("machine-caller".to_string());
    let remote_mid = MachineId("machine-remote".to_string());
    let ws = WorkspaceId("ws-lock-reload".to_string());

    let caller_hub = LoroEngineHub::in_memory(caller_mid.clone());
    let remote_hub = LoroEngineHub::in_memory(remote_mid.clone());
    let inbox = Arc::new(ReconcileTestInbox::default());
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));

    let fail_push = Arc::new(AtomicBool::new(false));
    let push_attempts = Arc::new(AtomicUsize::new(0));
    let (push_ok_tx, _push_ok_rx) = tokio::sync::watch::channel(0u64);

    let (runtime, mut launch_rx) =
        build_e2e_remote_runtime(&caller_hub, &inbox, Arc::clone(&clock));
    let handle = Arc::new(ReconcileRemoteSyncHandle {
        caller_hub: Arc::clone(&caller_hub),
        remote_hub: Arc::clone(&remote_hub),
        fail_push: Arc::clone(&fail_push),
        push_attempts: Arc::clone(&push_attempts),
        push_ok_tx,
    });
    runtime.set_data_plane_push_sink(Arc::clone(&handle) as Arc<dyn DataPlanePushSink>);
    runtime.set_remote_sync_handle(Arc::clone(&handle) as Arc<dyn RemoteSyncHandle>);

    caller_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: caller_mid.0.clone(),
                machine_name: "Caller".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
            },
        )
        .expect("register caller");
    remote_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: remote_mid.0.clone(),
                machine_name: "Remote".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "linux".to_string(),
            },
        )
        .expect("register remote");
    let remote_mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, remote_mid.0),
    };
    remote_hub
        .flock_put_batch(
            &ws,
            &remote_mf,
            &[(
                &["agentConfig", "cfg-remote-1"],
                &json!({
                    "id": "cfg-remote-1",
                    "name": "Remote Agent",
                    "machineId": remote_mid.0,
                    "cliType": "custom",
                    "agentType": "custom",
                    "enabled": true,
                }),
            )],
        )
        .expect("seed remote cfg");
    handle.refresh_workspace_meta(&ws.0).expect("sync meta");

    let mut seed_meta = BTreeMap::new();
    seed_meta.insert("id".to_string(), json!("seed-sess-1"));
    seed_meta.insert("machineId".to_string(), json!(caller_mid.0));
    seed_meta.insert("userId".to_string(), json!("user-1"));
    seed_meta.insert("cliType".to_string(), json!("custom"));
    seed_meta.insert("agentType".to_string(), json!("custom"));
    seed_meta.insert("agentConfigId".to_string(), json!("cfg-seed"));
    seed_meta.insert("title".to_string(), json!("Seed"));
    seed_meta.insert("historyBackend".to_string(), json!("loro"));
    caller_hub
        .create_loro_session_meta(&ws, "seed-sess-1", &seed_meta)
        .expect("seed parent meta");

    let host = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("user-1".to_string())),
    };
    runtime
        .execute_async(
            &host,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: SessionId("seed-sess-1".to_string()),
                turn_id: TurnId("seed-turn-1".to_string()),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "seed-parent".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "Activate parent".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("activate parent");
    tokio::time::timeout(Duration::from_secs(2), async {
        while *launch_rx.borrow() < 1 {
            if launch_rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("parent active");

    let mut remote_meta = BTreeMap::new();
    remote_meta.insert("id".to_string(), json!("remote-chat-target"));
    remote_meta.insert("machineId".to_string(), json!(remote_mid.0));
    remote_meta.insert("userId".to_string(), json!("user-1"));
    remote_meta.insert("cliType".to_string(), json!("custom"));
    remote_meta.insert("agentType".to_string(), json!("custom"));
    remote_meta.insert("agentConfigId".to_string(), json!("cfg-remote-1"));
    remote_meta.insert("title".to_string(), json!("Remote Target"));
    remote_meta.insert("historyBackend".to_string(), json!("loro"));
    remote_hub
        .create_loro_session_meta(&ws, "remote-chat-target", &remote_meta)
        .expect("seed remote target meta");
    handle.refresh_workspace_meta(&ws.0).expect("sync meta 2");

    let caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId("seed-sess-1".to_string()),
        machine_id: caller_mid,
        account_id: Some(UserId("user-1".to_string())),
    };
    let create_req = McpCreateRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId("seed-sess-1".to_string()),
        operation_id: Some("op-lock-create".to_string()),
        prompt: Some("Remote create".to_string()),
        resume: None,
        standalone: Some(false),
        parent_conversation_id: None,
        use_current_session_as_parent: Some(false),
        work_context: Some(json!({ "kind": "chat" })),
        agent_config_id: Some("cfg-remote-1".to_string()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: Some(remote_mid.0.clone()),
        delivery_mode: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
        session_id: None,
        adapter_id: None,
        source_turn_id: None,
    };
    let chat_req = McpChatRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId("seed-sess-1".to_string()),
        session_id: "remote-chat-target".to_string(),
        operation_id: Some("op-lock-chat".to_string()),
        prompt: "Remote chat".to_string(),
        delivery_mode: None,
        steer_active_turn: None,
        quotes: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
        source_turn_id: None,
    };

    // Establish durable active create & chat ops with remote target turns still processing.
    let c_init = runtime
        .execute_async(
            &caller,
            AppCommand::McpSessionCreate {
                req: create_req.clone(),
            },
        )
        .await
        .expect("create active remote op");
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: c_payload }) =
        c_init
    else {
        panic!("expected json create payload");
    };
    let create_child_sid = c_payload["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("child sid")
        .to_string();
    let create_turn_id = c_payload["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("turn id")
        .to_string();
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &create_child_sid,
            false,
            &LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: create_turn_id,
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("mark remote create processing");

    let ch_init = runtime
        .execute_async(
            &caller,
            AppCommand::McpSessionChat {
                req: chat_req.clone(),
            },
        )
        .await
        .expect("chat active remote op");
    let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json {
        payload: ch_payload,
    }) = ch_init
    else {
        panic!("expected json chat payload");
    };
    let chat_turn_id = ch_payload["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("chat turn id")
        .to_string();
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            "remote-chat-target",
            false,
            &LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: chat_turn_id,
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("mark remote chat processing");

    let active_create = inbox.get_op("seed-sess-1", "op-lock-create");
    let active_chat = inbox.get_op("seed-sess-1", "op-lock-chat");
    let pushes_before = push_attempts.load(Ordering::SeqCst);

    // 1. In-lock reload Err on create must fail explicitly instead of reusing stale pre-lock Active.
    {
        let mut overrides = inbox.get_overrides.lock().expect("get_overrides");
        overrides.push_back(Ok(Some(active_create.clone())));
        overrides.push_back(Err(PortError::retryable(
            "simulated inbox read failure under lock",
            None,
        )));
    }
    let err_create = runtime
        .execute_async(
            &caller,
            AppCommand::McpSessionCreate {
                req: create_req.clone(),
            },
        )
        .await
        .expect("create returns structured error");
    match err_create {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            assert_eq!(error.code, "UNAVAILABLE");
            assert!(error.retryable);
        }
        other => panic!("expected Error on in-lock reload failure, got {other:?}"),
    }
    assert_eq!(push_attempts.load(Ordering::SeqCst), pushes_before);

    // 2. In-lock reload Ok(None) on chat must fail explicitly instead of reusing stale pre-lock Active.
    {
        let mut overrides = inbox.get_overrides.lock().expect("get_overrides");
        overrides.push_back(Ok(Some(active_chat.clone())));
        overrides.push_back(Ok(None));
    }
    let missing_chat = runtime
        .execute_async(
            &caller,
            AppCommand::McpSessionChat {
                req: chat_req.clone(),
            },
        )
        .await
        .expect("chat returns structured error");
    match missing_chat {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            assert_eq!(error.code, "OPERATION_NOT_FOUND");
        }
        other => panic!("expected OPERATION_NOT_FOUND on missing reload, got {other:?}"),
    }
    assert_eq!(push_attempts.load(Ordering::SeqCst), pushes_before);

    // 3. Cancel finishes while remote user turn is still `processing`: reloaded Finished wins over
    //    stale pre-lock Active on both create and chat, with no remote push/resubscribe.
    let mut cancelled_create = active_create.clone();
    cancelled_create.state = OperationState::Finished;
    cancelled_create.completion_json = Some(
        json!({
            "type": "cancelled",
            "partial": { "items": [] },
        })
        .to_string(),
    );
    cancelled_create.finished_at = Some(format_iso_millis(1_770_000_005_000));

    let mut cancelled_chat = active_chat.clone();
    cancelled_chat.state = OperationState::Finished;
    cancelled_chat.completion_json = Some(
        json!({
            "type": "cancelled",
            "partial": { "items": [] },
        })
        .to_string(),
    );
    cancelled_chat.finished_at = Some(format_iso_millis(1_770_000_005_000));

    {
        let mut overrides = inbox.get_overrides.lock().expect("get_overrides");
        overrides.push_back(Ok(Some(active_create)));
        overrides.push_back(Ok(Some(cancelled_create)));
        overrides.push_back(Ok(Some(active_chat)));
        overrides.push_back(Ok(Some(cancelled_chat)));
    }
    for resp in [
        runtime
            .execute_async(&caller, AppCommand::McpSessionCreate { req: create_req })
            .await
            .expect("create sees cancelled under lock"),
        runtime
            .execute_async(&caller, AppCommand::McpSessionChat { req: chat_req })
            .await
            .expect("chat sees cancelled under lock"),
    ] {
        let AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) = resp else {
            panic!("expected cancelled finished snapshot, got {resp:?}");
        };
        assert_eq!(payload["state"], json!("finished"));
        assert_eq!(payload["completion"]["type"], json!("cancelled"));
    }
    assert_eq!(push_attempts.load(Ordering::SeqCst), pushes_before);

    runtime.shutdown().await;
}

#[tokio::test]
async fn mounting_a_workspace_delivers_a_missed_child_result_without_operation_get() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-receipt".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");
    seed_op(
        &inbox,
        &ws,
        "child-result",
        "child",
        "child-turn",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "child-result",
            OperationItemStatus::Succeeded,
            Some("child"),
            Some("child-turn"),
            Some("answer"),
            Some("synthetic child reply"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    runtime.attach_workspace(&ws, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("automatic delivery before any MCP query");
    let snapshot = hub
        .read_session_doc_snapshot_fields(&ws, "sess-caller")
        .unwrap()
        .unwrap();
    // Queue promotion can happen before this read. Either way there must be
    // exactly one durable continuation at the point of acknowledgement.
    let replies = snapshot
        .history
        .iter()
        .filter(|turn| {
            turn["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("inbox-"))
        })
        .count();
    assert_eq!(snapshot.queued_count + replies, 1);
    assert!(
        inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty()
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn cancelled_operation_receipt_delivers_cancelled_status_and_deduplicates_after_unacked_retry()
 {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-cancel-receipt".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");
    seed_op(
        &inbox,
        &ws,
        "child-cancel-op",
        "child-c",
        "child-turn-c",
        false,
        true,
    );
    {
        let mut ops = inbox.ops.lock().expect("ops");
        let rec = ops
            .get_mut(&("sess-caller".to_string(), "child-cancel-op".to_string()))
            .expect("op");
        rec.state = OperationState::Finished;
        rec.completion_json = Some(json!({ "type": "cancelled" }).to_string());
        rec.finished_at = Some(format_iso_millis(clock.now_epoch_ms().as_i64()));
    }
    inbox
        .receipts
        .lock()
        .expect("receipts")
        .insert(("sess-caller".to_string(), "child-cancel-op".to_string()));

    runtime.attach_workspace(&ws, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("cancelled receipt delivered");

    let snapshot = hub
        .read_session_doc_snapshot_fields(&ws, "sess-caller")
        .unwrap()
        .unwrap();
    let count_inbox_turns = |queued_count: usize, history: &[Value]| -> usize {
        queued_count
            + history
                .iter()
                .filter(|turn| {
                    turn["id"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("inbox-"))
                })
                .count()
    };
    assert_eq!(
        count_inbox_turns(snapshot.queued_count, &snapshot.history),
        1
    );
    let combined_text = format!(
        "{:?} {:?}",
        snapshot.history,
        hub.read_loro_session_history_entries(&ws, "sess-caller")
            .unwrap_or_default()
    );
    // If already promoted to history, verify status=cancelled is present and status=accepted is not.
    if combined_text.contains("child-cancel-op") {
        assert!(combined_text.contains("status=cancelled"));
        assert!(!combined_text.contains("status=accepted"));
    }

    // Simulate crash between queue write and SQLite ack: re-arm unconsumed receipt and notify Meta.
    inbox
        .acked
        .lock()
        .expect("acked")
        .remove(&("sess-caller".to_string(), "child-cancel-op".to_string()));
    inbox
        .receipts
        .lock()
        .expect("receipts")
        .insert(("sess-caller".to_string(), "child-cancel-op".to_string()));
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("unacked retry re-acknowledges without duplicating");

    let snapshot_after = hub
        .read_session_doc_snapshot_fields(&ws, "sess-caller")
        .unwrap()
        .unwrap();
    assert_eq!(
        count_inbox_turns(snapshot_after.queued_count, &snapshot_after.history),
        1,
        "retry after crash before ack must never duplicate the inbox continuation"
    );
    assert!(
        inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty()
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn meta_unpause_wakes_deferred_receipt_without_waiting_for_fallback_timer() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-unpause".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");
    hub.update_loro_session_meta_fields(
        &ws,
        "sess-caller",
        &BTreeMap::from([("queuePaused".to_string(), json!(true))]),
    )
    .unwrap();
    seed_op(
        &inbox,
        &ws,
        "paused-child-op",
        "child-p",
        "child-turn-p",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "paused-child-op",
            OperationItemStatus::Succeeded,
            Some("child-p"),
            Some("child-turn-p"),
            Some("ans-p"),
            Some("paused child reply"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    runtime.attach_workspace(&ws, None).unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty(),
        "receipt must remain deferred while parent queuePaused=true"
    );

    hub.update_loro_session_meta_fields(
        &ws,
        "sess-caller",
        &BTreeMap::from([("queuePaused".to_string(), json!(false))]),
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("Meta unpause immediately wakes supervisor to deliver deferred receipt");
    assert!(
        inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty()
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn offline_remote_completion_signaled_in_meta_reconciles_and_wakes_parent_once() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-remote-meta-reconnect".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    // Seed a remote child session owned by m-remote-peer and an Active durable op on m-reconcile-1.
    let child_room = "session-child-remote-1";
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", child_room], &json!(true)),
            (&["m", child_room, "id"], &json!("child-remote-1")),
            (&["m", child_room, "machineId"], &json!("m-remote-peer")),
            (&["m", child_room, "userId"], &json!("user-1")),
            (&["m", child_room, "historyBackend"], &json!("loro")),
            (&["m", child_room, "latestUserMsgId"], &json!("turn-rem-1")),
        ],
    )
    .unwrap();
    let op_req = AcceptOperationRequest {
        workspace_id: ws.clone(),
        owner_machine_id: "m-reconcile-1".to_string(),
        requester_session_id: SessionId("sess-caller".to_string()),
        requester_user_id: UserId("user-1".to_string()),
        operation_id: "remote-meta-op-1".to_string(),
        kind: OperationKind::SessionCreate,
        fingerprint: "fp-remote-meta-op-1".to_string(),
        canonical_command_json: json!({ "machineId": "m-remote-peer" }).to_string(),
        frozen_config_json: json!({ "targetMachineId": "m-remote-peer" }).to_string(),
        initiator_chain_depth: 0,
        created_at_ms: clock.now_epoch_ms().as_i64(),
        deadline_at_ms: clock.now_epoch_ms().as_i64() + 60_000,
        initial_items: vec![OperationItemRecord {
            index: 0,
            key: "target-0".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("child-remote-1".to_string()),
            user_turn_id: Some("turn-rem-1".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone: false,
            input_durable: true,
        }],
    };
    inbox.seed_active_op(&op_req);

    runtime.attach_workspace(&ws, None).unwrap();

    // Remote peer finishes while our Doc SSE was offline, writing terminal assistant entry and updating Meta.
    hub.mutate_loro_session_doc(
        &ws,
        "child-remote-1",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-rem-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "handled".to_string(),
            timestamp: format_iso_millis(clock.now_epoch_ms().as_i64()),
            text: "do remote work".to_string(),
            items: Some(vec![json!({ "type": "text", "text": "do remote work" })]),
            input_config: json!({ "prompt": "do remote work" }),
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        "child-remote-1",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "assistant-turn-rem-1".to_string(),
            user_turn_id: "turn-rem-1".to_string(),
            timestamp: format_iso_millis(clock.now_epoch_ms().as_i64()),
            started_at: clock.now_epoch_ms().as_u64(),
            model_info: None,
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        "child-remote-1",
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "assistant-turn-rem-1".to_string(),
            text: "remote peer completed".to_string(),
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        "child-remote-1",
        false,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "assistant-turn-rem-1".to_string(),
            ended_at: clock.now_epoch_ms().as_u64() + 50,
            error_text: None,
        },
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        "child-remote-1",
        &BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("turn-rem-1"))]),
    )
    .unwrap();

    // Only Meta room change arrives after reconnect (Doc SSE missed while offline).
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("Meta reconnect reconciles offline remote completion and delivers receipt");

    let settled = inbox.get_op("sess-caller", "remote-meta-op-1");
    assert_eq!(settled.state, OperationState::Finished);
    assert_eq!(settled.items[0].status, OperationItemStatus::Succeeded);
    assert_eq!(
        settled.items[0].output_text.as_deref(),
        Some("remote peer completed")
    );
    let snapshot = hub
        .read_session_doc_snapshot_fields(&ws, "sess-caller")
        .unwrap()
        .unwrap();
    let inbox_turns = snapshot.queued_count
        + snapshot
            .history
            .iter()
            .filter(|turn| {
                turn["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("inbox-"))
            })
            .count();
    assert_eq!(inbox_turns, 1);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_then_human_message_unpauses_and_delivers_pending_receipt_once() {
    // Delivery waits for the human turn to end, so this agent has to end it.
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime_with(Arc::new(FinishingAcpLauncher));
    let ws = WorkspaceId("ws-inbox-human-resume".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");
    seed_session_meta(&hub, &ws, "sess-never-paused", "loro");

    // A human message in a never-paused session must not write SQLite pause state or SessionMeta.queuePaused.
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("user-1".into())),
    };
    let never_paused_turn = lody_ports::LoroPendingUserTurn {
        turn_id: "never-paused-human-turn-1".to_string(),
        user_id: Some("user-1".to_string()),
        prompt: "ordinary message".to_string(),
        input_blocks: vec![json!({"type": "text", "text": "ordinary message"})],
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let disp_np = runtime
        .dispatch_session_turn_with_origin(
            &caller,
            &ws,
            &SessionId("sess-never-paused".into()),
            never_paused_turn,
            Some("human"),
        )
        .unwrap();
    assert_eq!(disp_np, "accepted");
    assert_eq!(
        inbox.set_inbox_paused_calls.load(Ordering::SeqCst),
        0,
        "never-paused session must not write SQLite inbox pause state"
    );
    let np_meta_fields = hub
        .list_workspace_session_meta_fields(&ws)
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == "sess-never-paused")
        .unwrap()
        .1;
    assert_eq!(
        np_meta_fields.get("queuePaused"),
        None,
        "never-paused session must not write SessionMeta.queuePaused"
    );

    // Stop the session while a delegated result is pending.
    runtime
        .execute(
            &caller,
            lody_app::AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId("sess-caller".into()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("00000000-0000-4000-8000-000000000101".into()),
                pause_inbox: true,
            },
        )
        .unwrap();

    seed_op(
        &inbox,
        &ws,
        "resume-human-op",
        "child-h",
        "child-turn-h",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "resume-human-op",
            OperationItemStatus::Succeeded,
            Some("child-h"),
            Some("child-turn-h"),
            Some("ans-h"),
            Some("delegated reply after stop"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    runtime.attach_workspace(&ws, None).unwrap();
    // Send a human message via RPC with inputOrigin = "human".
    let human_turn = lody_ports::LoroPendingUserTurn {
        turn_id: "human-turn-1".to_string(),
        user_id: Some("user-1".to_string()),
        prompt: "please continue".to_string(),
        input_blocks: vec![json!({"type": "text", "text": "please continue"})],
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let disp = runtime
        .dispatch_session_turn_with_origin(
            &caller,
            &ws,
            &SessionId("sess-caller".into()),
            human_turn,
            Some("human"),
        )
        .unwrap();
    assert_eq!(disp, "accepted");
    // The message itself syncs in after the offer. The turn waits for it, and the
    // receipt waits for the turn to end.
    hub.mutate_loro_session_doc(
        &ws,
        "sess-caller",
        false,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "human-turn-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "please continue".to_string(),
            items: None,
            input_config: json!({ "prompt": "please continue" }),
            timestamp: "2026-12-23T10:00:00.000Z".to_string(),
        },
    )
    .unwrap();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-sess-caller".to_string(),
        },
    );

    // Pending receipt must now be delivered once after the human message unpauses the inbox.
    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("human message must unpause inbox and deliver pending receipt");
    assert!(
        !inbox
            .is_inbox_paused(&ws, &SessionId("sess-caller".into()))
            .unwrap(),
        "SQLite inbox pause must be cleared"
    );
    let meta_fields = hub
        .list_workspace_session_meta_fields(&ws)
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == "sess-caller")
        .unwrap()
        .1;
    assert_eq!(
        meta_fields.get("queuePaused").and_then(Value::as_bool),
        Some(false),
        "SessionMeta.queuePaused must be cleared"
    );
    assert!(
        inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty()
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_then_agent_message_keeps_pending_receipt_held() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-inbox-agent-stays-paused".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("user-1".into())),
    };
    runtime
        .execute(
            &caller,
            lody_app::AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId("sess-caller".into()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("00000000-0000-4000-8000-000000000102".into()),
                pause_inbox: true,
            },
        )
        .unwrap();
    // Simulate SQLite pause even if Meta queuePaused was cleared externally.
    hub.update_loro_session_meta_fields(
        &ws,
        "sess-caller",
        &BTreeMap::from([("queuePaused".to_string(), json!(false))]),
    )
    .unwrap();
    inbox
        .set_inbox_paused(&ws, &SessionId("sess-caller".into()), true)
        .unwrap();

    seed_op(
        &inbox,
        &ws,
        "agent-held-op",
        "child-a",
        "child-turn-a",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "agent-held-op",
            OperationItemStatus::Succeeded,
            Some("child-a"),
            Some("child-turn-a"),
            Some("ans-a"),
            Some("held reply"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    runtime.attach_workspace(&ws, None).unwrap();
    let agent_turn = lody_ports::LoroPendingUserTurn {
        turn_id: "agent-turn-1".to_string(),
        user_id: Some("user-1".to_string()),
        prompt: "agent ping".to_string(),
        input_blocks: vec![json!({"type": "text", "text": "agent ping"})],
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let disp = runtime
        .dispatch_session_turn_with_origin(
            &caller,
            &ws,
            &SessionId("sess-caller".into()),
            agent_turn,
            Some("agent"),
        )
        .unwrap();
    assert_eq!(disp, "accepted");

    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        inbox
            .is_inbox_paused(&ws, &SessionId("sess-caller".into()))
            .unwrap(),
        "agent message must not clear SQLite inbox pause"
    );
    assert!(
        !inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty(),
        "pending receipt must stay held when SQLite inbox is paused and only an agent message arrived"
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn restart_with_only_pending_operation_receipt_bootstraps_supervisor_and_delivers_once() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-restart-pending-receipt".into());
    seed_session_meta(&hub, &ws, "sess-caller", "loro");

    seed_op(
        &inbox,
        &ws,
        "restart-op-1",
        "child-r",
        "child-turn-r",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "restart-op-1",
            OperationItemStatus::Succeeded,
            Some("child-r"),
            Some("child-turn-r"),
            Some("ans-r"),
            Some("post-restart reply"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    // Cold-start supervisor bootstrap (no automations, no schedules — only pending receipt).
    let started = runtime
        .bootstrap_trusted_local_workspace_supervisor(&ws, &UserId("user-1".into()))
        .unwrap();
    assert!(
        started,
        "cold-start bootstrap must attach supervisor when pending operation receipts exist"
    );

    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("restarted supervisor must deliver pending receipt once");
    assert!(
        inbox
            .pending_operation_receipts(&ws, "m-reconcile-1")
            .unwrap()
            .is_empty()
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_then_roost_human_turn_from_history_clears_queue_paused() {
    let (runtime, hub, inbox, clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-roost-human-unpause".into());
    seed_session_meta(&hub, &ws, "sess-caller", "roost");

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("user-1".into())),
    };
    runtime
        .execute(
            &caller,
            lody_app::AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId("sess-caller".into()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("00000000-0000-4000-8000-000000000103".into()),
                pause_inbox: true,
            },
        )
        .unwrap();
    let paused_meta = hub
        .list_workspace_session_meta_fields(&ws)
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == "sess-caller")
        .unwrap()
        .1;
    assert_eq!(
        paused_meta.get("queuePaused").and_then(Value::as_bool),
        Some(true)
    );

    seed_op(
        &inbox,
        &ws,
        "roost-resume-op",
        "child-rh",
        "child-turn-rh",
        false,
        true,
    );
    inbox
        .settle_operation_direct(
            "sess-caller",
            "roost-resume-op",
            OperationItemStatus::Succeeded,
            Some("child-rh"),
            Some("child-turn-rh"),
            Some("ans-rh"),
            Some("delegated reply after roost stop"),
            None,
            false,
            false,
            clock.now_epoch_ms().as_i64(),
        )
        .unwrap();

    // Roost human turn lands in `:sh:<sid>` and activates via Meta before any RPC offer arrives.
    hub.mutate_loro_session_doc(
        &ws,
        "sess-caller",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "roost-human-after-stop".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "continue roost".to_string(),
            items: None,
            input_config: json!({ "prompt": "continue roost" }),
            timestamp: "2026-12-23T10:00:00.000Z".to_string(),
        },
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        "sess-caller",
        &BTreeMap::from([(
            "latestUserMsgId".to_string(),
            json!("roost-human-after-stop"),
        )]),
    )
    .unwrap();
    runtime.attach_workspace(&ws, None).unwrap();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::RoostStream {
            session_id: "sess-caller".to_string(),
        },
    );
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    tokio::time::timeout(Duration::from_secs(5), inbox.receipt_delivered.notified())
        .await
        .expect("roost human turn from history must unpause inbox and deliver pending receipt");
    let meta_fields = hub
        .list_workspace_session_meta_fields(&ws)
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == "sess-caller")
        .unwrap()
        .1;
    assert_eq!(
        meta_fields.get("queuePaused").and_then(Value::as_bool),
        Some(false),
        "SessionMeta.queuePaused must be cleared for Roost human turn from history"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_then_duplicate_human_rpc_clears_queue_paused() {
    let (runtime, hub, inbox, _clock) = setup_reconcile_runtime();
    let ws = WorkspaceId("ws-roost-dup-human-rpc".into());
    seed_session_meta(&hub, &ws, "sess-caller", "roost");

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("user-1".into())),
    };
    runtime
        .execute(
            &caller,
            lody_app::AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: SessionId("sess-caller".into()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: Some("00000000-0000-4000-8000-000000000104".into()),
                pause_inbox: true,
            },
        )
        .unwrap();
    // Simulate a late-arriving RPC offer after the turn is already in history / active.
    hub.mutate_loro_session_doc(
        &ws,
        "sess-caller",
        true,
        &LoroSessionDocMutation::AppendUserTurn {
            turn_id: "roost-dup-human-1".to_string(),
            user_id: "user-1".to_string(),
            author: None,
            status: "processing".to_string(),
            text: "continue".to_string(),
            items: None,
            input_config: json!({ "prompt": "continue" }),
            timestamp: "2026-12-23T10:00:00.000Z".to_string(),
        },
    )
    .unwrap();
    let turn = lody_ports::LoroPendingUserTurn {
        turn_id: "roost-dup-human-1".to_string(),
        user_id: Some("user-1".to_string()),
        prompt: "continue".to_string(),
        input_blocks: vec![json!({"type": "text", "text": "continue"})],
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let disp = runtime
        .dispatch_session_turn_with_origin(
            &caller,
            &ws,
            &SessionId("sess-caller".into()),
            turn,
            Some("human"),
        )
        .unwrap();
    assert_eq!(disp, "duplicate");
    assert!(
        !inbox
            .is_inbox_paused(&ws, &SessionId("sess-caller".into()))
            .unwrap()
    );
    let meta_fields = hub
        .list_workspace_session_meta_fields(&ws)
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == "sess-caller")
        .unwrap()
        .1;
    assert_eq!(
        meta_fields.get("queuePaused").and_then(Value::as_bool),
        Some(false),
        "SessionMeta.queuePaused must be cleared on duplicate human RPC"
    );
    runtime.shutdown().await;
}
