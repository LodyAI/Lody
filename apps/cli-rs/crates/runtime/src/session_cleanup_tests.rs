use crate::kernel_action_exec::WarmLoroAgent;
use crate::loro_session_runner::LoroSessionRunner;
use crate::{DaemonDependencies, SystemClock, SystemIdGenerator};
use lody_app::{MachineId, WorkspaceId};
use lody_kernel::{FrozenTurnInvocation, Generation, KernelEvent, TurnSourceKind, WarmAgentHandle};
use lody_ports::{
    AcpSessionPort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    LoroMetaSessionInfo, MachineSessionLifecycleScan, PermissionDecision, PortResult, PtyPort,
    SessionId, SteerVerdict, TerminalAttachReplay, TerminalEventSink, TerminalOpenOutcome,
    TerminalOpenSpec, TerminalSnapshot,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

#[derive(Default)]
struct RecordingPty {
    closed_sessions: Mutex<Vec<String>>,
}

impl PtyPort for RecordingPty {
    fn list_session_terminals(&self, _: &SessionId) -> Vec<TerminalSnapshot> {
        Vec::new()
    }
    fn open_terminal(&self, _: TerminalOpenSpec) -> PortResult<TerminalOpenOutcome> {
        unreachable!("not used in cleanup unit tests")
    }
    fn attach_terminal(&self, _: &str, _: u16, _: u16) -> PortResult<TerminalAttachReplay> {
        unreachable!("not used in cleanup unit tests")
    }
    fn write_terminal_input(&self, _: &str, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn resize_terminal(&self, _: &str, _: u16, _: u16) -> PortResult<()> {
        Ok(())
    }
    fn close_terminal(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn close_session_terminals(&self, session_id: &SessionId) {
        self.closed_sessions.lock().push(session_id.0.clone());
    }
    fn close_all_terminals(&self) {}
    fn register_sink(&self, _: u64, _: Arc<dyn TerminalEventSink>) {}
    fn unregister_sink(&self, _: u64) {}
}

struct RecordingPort {
    cancel_calls: AtomicUsize,
    terminate_calls: AtomicUsize,
}

impl RecordingPort {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            cancel_calls: AtomicUsize::new(0),
            terminate_calls: AtomicUsize::new(0),
        })
    }
}

impl AcpSessionPort for RecordingPort {
    fn acp_session_id(&self) -> &str {
        "acp-test"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::NotApplied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        self.cancel_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        self.terminate_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[derive(Default)]
struct FakeMetaDataPlane {
    sessions: Mutex<BTreeMap<(String, String), serde_json::Map<String, Value>>>,
    deleted: Mutex<BTreeMap<(String, String), serde_json::Map<String, Value>>>,
    snapshot: Mutex<Option<MachineSessionLifecycleScan>>,
}

impl FakeMetaDataPlane {
    fn set_session(&self, ws: &str, sid: &str, fields: Value) {
        let map = fields.as_object().cloned().unwrap_or_default();
        self.deleted
            .lock()
            .remove(&(ws.to_string(), sid.to_string()));
        self.sessions
            .lock()
            .insert((ws.to_string(), sid.to_string()), map);
    }

    fn tombstone_session(&self, ws: &str, sid: &str) {
        if let Some(mut map) = self
            .sessions
            .lock()
            .remove(&(ws.to_string(), sid.to_string()))
        {
            map.insert("isDeleted".to_string(), json!(true));
            self.deleted
                .lock()
                .insert((ws.to_string(), sid.to_string()), map);
        }
    }

    fn info_from_fields(
        sid: &str,
        fields: &serde_json::Map<String, Value>,
        tombstoned: bool,
    ) -> LoroMetaSessionInfo {
        LoroMetaSessionInfo {
            session_id: sid.to_string(),
            machine_id: fields
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("m1")
                .to_string(),
            owner_user_id: fields
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_config_id: None,
            cli_type: "custom".to_string(),
            agent_type: "ok".to_string(),
            project_kind: None,
            local_project_id: None,
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: fields
                .get("parentSessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: tombstoned
                || fields
                    .get("isArchived")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            is_deleted: tombstoned
                || fields
                    .get("isDeleted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
        }
    }
}

impl DataPlaneSyncPort for FakeMetaDataPlane {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
        })
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn read_session_meta_fields_map(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        Ok(self
            .sessions
            .lock()
            .get(&(ws.0.clone(), sid.to_string()))
            .cloned())
    }

    fn read_session_meta_entry(
        &self,
        ws: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<LoroMetaSessionInfo>> {
        if let Some(fields) = self.sessions.lock().get(&(ws.0.clone(), sid.to_string())) {
            return Ok(Some(Self::info_from_fields(sid, fields, false)));
        }
        Ok(None)
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(self
            .sessions
            .lock()
            .iter()
            .filter(|((w, _), fields)| {
                w == &ws.0 && fields.get("machineId").and_then(Value::as_str) == Some(machine_id)
            })
            .map(|((_, sid), fields)| Self::info_from_fields(sid, fields, false))
            .collect())
    }

    fn scan_machine_session_lifecycle(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<MachineSessionLifecycleScan> {
        if let Some(scan) = self.snapshot.lock().take() {
            return Ok(scan);
        }
        let active = self.list_machine_sessions_needing_dispatch(ws, machine_id)?;
        let tombstoned = self
            .deleted
            .lock()
            .iter()
            .filter(|((w, _), fields)| {
                w == &ws.0 && fields.get("machineId").and_then(Value::as_str) == Some(machine_id)
            })
            .map(|((_, sid), fields)| Self::info_from_fields(sid, fields, true))
            .collect();
        Ok(MachineSessionLifecycleScan { active, tombstoned })
    }
}

struct TestHarness {
    runner: LoroSessionRunner,
    dp: Arc<FakeMetaDataPlane>,
    pty: Arc<RecordingPty>,
    closed_previews: Arc<Mutex<Vec<String>>>,
}

fn build_harness() -> TestHarness {
    let mid = MachineId("m1".to_string());
    let pty = Arc::new(RecordingPty::default());
    let dp = Arc::new(FakeMetaDataPlane::default());
    let attachments = Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
        mid.0.clone(),
        std::env::temp_dir().join("lody-test-cleanup-attachments"),
        Arc::new(SystemClock::new()),
        Arc::new(SystemIdGenerator::new()),
    ));
    let deps = Arc::new(DaemonDependencies {
        pty: Arc::clone(&pty) as Arc<dyn PtyPort>,
        ..crate::test_support::noop_deps(mid.clone())
    });
    let runner = LoroSessionRunner::new(
        deps,
        Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
        attachments,
        Arc::new(RwLock::new(None)),
        None,
        Duration::from_millis(50),
        Duration::from_secs(1),
        Duration::from_millis(50),
    );
    let closed_previews: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let previews_cb = Arc::clone(&closed_previews);
    runner.set_preview_cleanup_callback(Arc::new(move |_, sid, _, _, _| {
        previews_cb.lock().push(sid.to_string());
    }));
    TestHarness {
        runner,
        dp,
        pty,
        closed_previews,
    }
}

async fn install_warm_slot(
    runner: &LoroSessionRunner,
    ws: &WorkspaceId,
    sid: &str,
    port: Arc<RecordingPort>,
    running_turn_id: Option<&str>,
) {
    let slot = runner.slot_for(ws, sid);
    {
        let mut guard = slot.lock();
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        guard.warm = Some(WarmLoroAgent {
            instance_id: format!("w-{sid}"),
            fingerprint: "fp-1".to_string(),
            mcp_selection_digest: String::new(),
            cwd: PathBuf::from("/tmp"),
            port: port as Arc<dyn AcpSessionPort>,
            active_generation: Arc::new(AtomicU64::new(1)),
            events_rx: Arc::new(tokio::sync::Mutex::new(rx)),
            exited: Arc::new(AtomicBool::new(false)),
            is_builtin_grok: false,
            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
            github_credential_lease: None,
            _mcp_relay_leases: Vec::new(),
            credential_owner_user_id: None,
        });
    }
    if let Some(turn_id) = running_turn_id {
        let invocation = FrozenTurnInvocation {
            turn_id: turn_id.to_string(),
            requester_user_id: "u1".to_string(),
            prompt_text: "work".to_string(),
            source: TurnSourceKind::Human,
            adapter_id: "codex".to_string(),
            mcp_selection_digest: String::new(),
            signed_intent_verified: true,
            from_inbox: false,
        };
        drop(
            runner
                .handle_kernel_event(ws, sid, KernelEvent::SubmitInput { invocation })
                .await,
        );
        drop(
            runner
                .handle_kernel_event(
                    ws,
                    sid,
                    KernelEvent::AgentPrepared {
                        generation: Generation(1),
                        agent: WarmAgentHandle {
                            agent_instance_id: format!("w-{sid}"),
                            adapter_id: "codex".to_string(),
                            mcp_selection_digest: String::new(),
                            owner_user_id: "u1".to_string(),
                            advertises_session_activity: false,
                            reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
                        },
                    },
                )
                .await,
        );
        slot.lock().in_flight_turn_id = Some(turn_id.to_string());
    }
}

#[tokio::test]
async fn archive_via_meta_closes_terminals_preview_and_agent_even_without_slot() {
    let h = build_harness();
    let ws = WorkspaceId("ws-1".to_string());
    h.dp.set_session(
        "ws-1",
        "s-with-slot",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-terminal-only",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    let port = RecordingPort::new();
    install_warm_slot(&h.runner, &ws, "s-with-slot", Arc::clone(&port), None).await;
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    h.dp.set_session(
        "ws-1",
        "s-with-slot",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true }),
    );
    h.dp.set_session(
        "ws-1",
        "s-terminal-only",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true }),
    );
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    let closed_pty = h.pty.closed_sessions.lock().clone();
    let closed_prev = h.closed_previews.lock().clone();
    assert!(
        closed_pty.contains(&"s-with-slot".to_string()),
        "archived session with slot must close terminals, got {closed_pty:?}"
    );
    assert!(
        closed_pty.contains(&"s-terminal-only".to_string()),
        "archived session without slot must also close terminals, got {closed_pty:?}"
    );
    assert!(
        closed_prev.contains(&"s-with-slot".to_string()),
        "archived session with slot must close preview, got {closed_prev:?}"
    );
    assert!(
        closed_prev.contains(&"s-terminal-only".to_string()),
        "archived session without slot must also close preview, got {closed_prev:?}"
    );
    assert!(!h.runner.has_session(&ws, "s-with-slot"));
    assert_eq!(port.terminate_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_meta_scan_started_before_session_creation_keeps_the_new_owners_input()
-> Result<(), Box<dyn std::error::Error>> {
    let h = build_harness();
    let ws = WorkspaceId("ws".into());
    let sid = "new-session";
    // The workspace scan captures an empty list. Before its result is
    // processed, a new local Session accepts a turn behind a busy drain.
    let empty = || MachineSessionLifecycleScan {
        active: vec![],
        tombstoned: vec![],
    };
    *h.dp.snapshot.lock() = Some(empty());
    h.dp.set_session(&ws.0, sid, json!({"machineId":"m1","userId":"u1"}));
    install_warm_slot(&h.runner, &ws, sid, RecordingPort::new(), Some("running")).await;
    let slot = h.runner.slot_for(&ws, sid);
    slot.lock().set_drain_active(true);
    let next = serde_json::from_value(json!({
        "turnId":"next", "userId":"u1", "prompt":"second", "status":"pending", "configOptionValues":{}
    }))?;
    let accepted = h.runner.offer_rpc_turn(&ws, sid, next)?;
    assert_eq!(accepted, "accepted");
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert!(h.runner.has_rpc_pending_turn(&ws.0, sid));
    assert!(!slot.lock().turn_cancel.is_cancelled());
    assert!(h.pty.closed_sessions.lock().is_empty());

    // Repeat after the owner has been observed by a full scan. Changing
    // the owning account in a point read must still revoke this work.
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    *h.dp.snapshot.lock() = Some(empty());
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert!(h.runner.has_rpc_pending_turn(&ws.0, sid));
    assert!(!slot.lock().turn_cancel.is_cancelled());
    slot.lock().set_drain_active(false);
    *h.dp.snapshot.lock() = Some(empty());
    h.dp.set_session(&ws.0, sid, json!({"machineId":"m1","userId":"u2"}));
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    // A queued rescan may already have created a slot for the new owner.
    // The old provider and the accepted offer cannot move to that slot.
    assert!(!h.runner.has_rpc_pending_turn(&ws.0, sid));
    assert!(
        h.runner
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_owned()))
            .is_none_or(|current| !Arc::ptr_eq(current, &slot))
    );
    assert!(slot.lock().turn_cancel.is_cancelled());
    assert!(h.pty.closed_sessions.lock().iter().any(|id| id == sid));
    Ok(())
}

#[tokio::test]
async fn delete_and_ownership_change_close_terminals_preview_and_agent() {
    let h = build_harness();
    let ws = WorkspaceId("ws-1".to_string());
    h.dp.set_session(
        "ws-1",
        "s-deleted",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-moved-machine",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-moved-user",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    let p_del = RecordingPort::new();
    let p_mach = RecordingPort::new();
    let p_user = RecordingPort::new();
    install_warm_slot(&h.runner, &ws, "s-deleted", Arc::clone(&p_del), None).await;
    install_warm_slot(&h.runner, &ws, "s-moved-machine", Arc::clone(&p_mach), None).await;
    install_warm_slot(&h.runner, &ws, "s-moved-user", Arc::clone(&p_user), None).await;
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    h.dp.tombstone_session("ws-1", "s-deleted");
    h.dp.set_session(
        "ws-1",
        "s-moved-machine",
        json!({ "machineId": "m2", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-moved-user",
        json!({ "machineId": "m1", "userId": "u2", "isArchived": false }),
    );
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    let closed_pty = h.pty.closed_sessions.lock().clone();
    let closed_prev = h.closed_previews.lock().clone();
    for sid in ["s-deleted", "s-moved-machine", "s-moved-user"] {
        assert!(
            closed_pty.contains(&sid.to_string()),
            "{sid} must close terminals, got {closed_pty:?}"
        );
        assert!(
            closed_prev.contains(&sid.to_string()),
            "{sid} must close preview, got {closed_prev:?}"
        );
        assert!(
            !h.runner.has_session(&ws, sid),
            "{sid} slot must be evicted"
        );
    }
    assert_eq!(p_del.terminate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(p_mach.terminate_calls.load(Ordering::SeqCst), 1);
    assert_eq!(p_user.terminate_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn collaboration_stopped_cancels_running_turns_on_parent_and_child() {
    let h = build_harness();
    let ws = WorkspaceId("ws-1".to_string());
    h.dp.set_session(
        "ws-1",
        "s-parent",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-child",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false, "parentSessionId": "s-parent" }),
    );
    h.dp.set_session(
        "ws-1",
        "s-unrelated",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    let p_parent = RecordingPort::new();
    let p_child = RecordingPort::new();
    let p_other = RecordingPort::new();
    install_warm_slot(
        &h.runner,
        &ws,
        "s-parent",
        Arc::clone(&p_parent),
        Some("t-1"),
    )
    .await;
    install_warm_slot(&h.runner, &ws, "s-child", Arc::clone(&p_child), Some("t-2")).await;
    install_warm_slot(
        &h.runner,
        &ws,
        "s-unrelated",
        Arc::clone(&p_other),
        Some("t-3"),
    )
    .await;

    h.dp.set_session(
        "ws-1",
        "s-parent",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false, "collaborationStopped": true }),
    );
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    assert!(
        p_parent.cancel_calls.load(Ordering::SeqCst) >= 1,
        "parent running turn must be canceled on collaborationStopped"
    );
    assert!(
        p_child.cancel_calls.load(Ordering::SeqCst) >= 1,
        "child running turn must be canceled when parent has collaborationStopped"
    );
    assert_eq!(
        p_other.cancel_calls.load(Ordering::SeqCst),
        0,
        "unrelated session must not be canceled"
    );
}

#[tokio::test]
async fn archiving_parent_session_terminates_active_child_sessions() {
    let h = build_harness();
    let ws = WorkspaceId("ws-1".to_string());
    h.dp.set_session(
        "ws-1",
        "s-parent",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.set_session(
        "ws-1",
        "s-child",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false, "parentSessionId": "s-parent" }),
    );
    h.dp.set_session(
        "ws-1",
        "s-unrelated",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    let p_parent = RecordingPort::new();
    let p_child = RecordingPort::new();
    let p_other = RecordingPort::new();
    install_warm_slot(&h.runner, &ws, "s-parent", Arc::clone(&p_parent), None).await;
    install_warm_slot(&h.runner, &ws, "s-child", Arc::clone(&p_child), None).await;
    install_warm_slot(&h.runner, &ws, "s-unrelated", Arc::clone(&p_other), None).await;
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    h.dp.set_session(
        "ws-1",
        "s-parent",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true }),
    );
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;

    let closed_pty = h.pty.closed_sessions.lock().clone();
    let closed_prev = h.closed_previews.lock().clone();
    assert!(
        closed_pty.contains(&"s-child".to_string()),
        "child terminals must be closed when parent is archived, got {closed_pty:?}"
    );
    assert!(
        closed_prev.contains(&"s-child".to_string()),
        "child preview must be closed when parent is archived, got {closed_prev:?}"
    );
    assert!(
        !h.runner.has_session(&ws, "s-child"),
        "child agent slot must be evicted when parent is archived"
    );
    assert_eq!(p_child.terminate_calls.load(Ordering::SeqCst), 1);
    assert!(
        h.runner.has_session(&ws, "s-unrelated"),
        "unrelated session must stay alive"
    );
    assert_eq!(p_other.terminate_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn startup_with_archived_and_deleted_sessions_does_no_cleanup_while_previously_active_terminal_only_does()
 {
    let h = build_harness();
    let ws = WorkspaceId("ws-1".to_string());
    // Seed already-archived, already-deleted, and one active (terminal-only, no agent slot)
    // session before the very first Meta scan at daemon startup.
    h.dp.set_session(
        "ws-1",
        "s-old-archived",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true }),
    );
    h.dp.set_session(
        "ws-1",
        "s-old-deleted",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true, "isDeleted": true }),
    );
    h.dp.set_session(
        "ws-1",
        "s-old-tombstoned",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );
    h.dp.tombstone_session("ws-1", "s-old-tombstoned");
    h.dp.set_session(
        "ws-1",
        "s-active-terminal-only",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": false }),
    );

    // First Meta scan at startup: must NOT run cleanup for pre-existing archived/deleted sessions.
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert!(
        h.pty.closed_sessions.lock().is_empty(),
        "startup scan must not close terminals for already-archived/deleted sessions"
    );
    assert!(
        h.closed_previews.lock().is_empty(),
        "startup scan must not close previews for already-archived/deleted sessions"
    );

    // Now remotely archive the session that was seen active earlier (still no agent slot).
    h.dp.set_session(
        "ws-1",
        "s-active-terminal-only",
        json!({ "machineId": "m1", "userId": "u1", "isArchived": true }),
    );
    h.runner
        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
        .await;
    assert_eq!(
        h.pty.closed_sessions.lock().as_slice(),
        &["s-active-terminal-only".to_string()]
    );
    assert_eq!(
        h.closed_previews.lock().as_slice(),
        &["s-active-terminal-only".to_string()]
    );
}
