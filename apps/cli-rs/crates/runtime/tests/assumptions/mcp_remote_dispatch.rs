use super::*;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, McpChatRequest, McpCreateRequest,
    McpOperationGetRequest, McpOrchestrationOutcome, McpSessionReadOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, AcpInboundEvent, AuthMethodDescriptor,
    BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, CloudMachineWakeDecision,
    CloudMachineWakeRequest, ControlPlanePort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    LocalMachineRegistration, LocalProjectId, LocalProjectRecord, MachineAccessCheck,
    MachineAccessDecision, MachineId, OperationItemError, OperationItemStatus, OperationState,
    PortError, PortErrorKind, PortResult, ProfileId, ProjectStorePort, RemoteMachinePresence,
    RemoteSyncHandle, RoomObserverGeneration, SequentialIdGenerator, StorageLeaseMode,
    StoredOperationRecord, StreamsSyncToken, UserId, VirtualClock, WellKnownDiscoveryDocument,
    WorkspaceId, build_operation_completion_value, format_iso_millis,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct StubRemoteArtifacts(ManagedArtifactSource);

impl ArtifactRegistryPort for StubRemoteArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }

    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("true"),
            args: Vec::new(),
            env: cfg.env.clone(),
            cwd: cwd.to_path_buf(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }

    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct SeedParentAcpSession {
    unresponsive_clock: Option<Arc<VirtualClock>>,
    sink: Arc<dyn AcpEventSink>,
    prompt_signal: tokio::sync::watch::Sender<u64>,
}

impl AcpSessionPort for SeedParentAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-seed-parent"
    }

    fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
        self.prompt_signal.send_modify(|n| *n += 1);
        Ok(())
    }

    fn steer(&self, _prompt_text: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }

    fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
        Ok(())
    }

    fn cancel_turn(&self) -> PortResult<()> {
        if let Some(clock) = &self.unresponsive_clock {
            // The remote agent never acknowledges cancellation with PromptFinished.
            clock.advance_ms(1_000);
            return Ok(());
        }
        self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".to_string(),
        });
        Ok(())
    }

    fn terminate(&self) -> PortResult<()> {
        Ok(())
    }
}

struct CountingRemoteAcpLauncher {
    unresponsive_clock: Option<Arc<VirtualClock>>,
    launches: Arc<AtomicUsize>,
    seed_prompt_signal: tokio::sync::watch::Sender<u64>,
}

impl AcpLauncherPort for CountingRemoteAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        1
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        if let Some(title_session) = maybe_launch_test_title_session(spec, &sink) {
            return Ok(title_session);
        }
        if spec.adapter_id == "seed-parent" || self.unresponsive_clock.is_some() {
            return Ok(Box::new(SeedParentAcpSession {
                unresponsive_clock: self.unresponsive_clock.clone(),
                sink,
                prompt_signal: self.seed_prompt_signal.clone(),
            }));
        }
        self.launches.fetch_add(1, Ordering::SeqCst);
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "local ACP must not launch for remote session",
        ))
    }
}

struct CallerLocalProjects(Vec<LocalProjectRecord>);

impl ProjectStorePort for CallerLocalProjects {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(CallerLocalProjects(self.0.clone())))
    }

    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p_unused".to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        })
    }

    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.0.iter().find(|p| &p.project_id == id).cloned())
    }

    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.0.clone())
    }
}

struct RemoteTestControlPlane {
    auth_user: Option<String>,
    denied_machines: BTreeSet<String>,
    denied_projects: BTreeSet<(String, String)>,
    fail_kind: Option<PortErrorKind>,
}

impl ControlPlanePort for RemoteTestControlPlane {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.verify_delegated_machine_access(check)
    }

    fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        if let Some(kind) = self.fail_kind {
            return Err(PortError::new(kind, "delegated access check failed"));
        }
        let Some(mid) = check.machine_id.as_ref() else {
            return Ok(MachineAccessDecision::Allowed);
        };
        if self.denied_machines.contains(&mid.0) {
            return Ok(MachineAccessDecision::Denied {
                reason: "not_visible".to_string(),
            });
        }
        if let Some(pid) = check.local_project_id.as_ref()
            && self
                .denied_projects
                .contains(&(mid.0.clone(), pid.0.clone()))
        {
            return Ok(MachineAccessDecision::Denied {
                reason: "project_not_shared".to_string(),
            });
        }
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        Some(self.auth_user.is_some())
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.auth_user.clone().map(UserId))
    }
}

struct RemoteTestBackend {
    profile: BackendProfile,
    cp: RemoteTestControlPlane,
}

impl RemoteTestBackend {
    fn new(cp: RemoteTestControlPlane) -> Self {
        Self {
            profile: BackendProfile {
                profile_id: ProfileId("prof-remote-test".to_string()),
                server_origin: "https://example.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-remote-test".to_string(),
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
            cp,
        }
    }
}

impl BackendPort for RemoteTestBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.cp
    }
}

struct WallTimeoutGuard {
    cancel_tx: Option<std::sync::mpsc::SyncSender<()>>,
    handle: Option<std::thread::JoinHandle<()>>,
    timeout_rx: tokio::sync::watch::Receiver<bool>,
}

impl WallTimeoutGuard {
    fn new(timeout: Duration) -> Self {
        let (cancel_tx, cancel_rx) = std::sync::mpsc::sync_channel::<()>(0);
        let (timeout_tx, timeout_rx) = tokio::sync::watch::channel(false);
        let handle = std::thread::Builder::new()
            .name("mcp-remote-wall-guard".to_string())
            .spawn(move || {
                if matches!(
                    cancel_rx.recv_timeout(timeout),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ) {
                    timeout_tx.send_replace(true);
                }
            })
            .expect("spawn wall timeout guard");
        Self {
            cancel_tx: Some(cancel_tx),
            handle: Some(handle),
            timeout_rx,
        }
    }
}

impl Drop for WallTimeoutGuard {
    fn drop(&mut self) {
        drop(self.cancel_tx.take());
        if let Some(h) = self.handle.take() {
            drop(h.join());
        }
    }
}

async fn wait_watch_until<T: Send + Sync>(
    rx: &mut tokio::sync::watch::Receiver<T>,
    mut pred: impl FnMut() -> bool,
    timeout: Duration,
    context: &str,
) {
    if pred() {
        return;
    }
    let guard = WallTimeoutGuard::new(timeout);
    let mut timeout_rx = guard.timeout_rx.clone();
    loop {
        if pred() {
            return;
        }
        if *timeout_rx.borrow_and_update() {
            panic!("timed out waiting for {context}");
        }
        tokio::select! {
            changed = rx.changed() => {
                changed.unwrap_or_else(|_| panic!("watch closed while waiting for {context}"));
            }
            expired = timeout_rx.wait_for(|v| *v) => {
                drop(expired);
                if pred() {
                    return;
                }
                panic!("timed out waiting for {context}");
            }
        }
    }
}

struct InMemoryOperationInbox {
    inner: MemoryInbox,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
    acked: Mutex<BTreeSet<(String, String)>>,
    receipts: Mutex<BTreeSet<(String, String)>>,
    ops_epoch_tx: tokio::sync::watch::Sender<u64>,
}

impl Default for InMemoryOperationInbox {
    fn default() -> Self {
        let (ops_epoch_tx, _) = tokio::sync::watch::channel(0u64);
        Self {
            inner: MemoryInbox::default(),
            ops: Mutex::default(),
            acked: Mutex::default(),
            receipts: Mutex::default(),
            ops_epoch_tx,
        }
    }
}

impl InMemoryOperationInbox {
    fn bump_ops_epoch(&self) {
        self.ops_epoch_tx
            .send_modify(|epoch| *epoch = epoch.wrapping_add(1));
    }

    fn is_acked(&self, requester_sid: &str, op_id: &str) -> bool {
        self.acked
            .lock()
            .expect("acked")
            .contains(&(requester_sid.to_string(), op_id.to_string()))
    }

    fn has_receipt(&self, requester_sid: &str, op_id: &str) -> bool {
        self.receipts
            .lock()
            .expect("receipts")
            .contains(&(requester_sid.to_string(), op_id.to_string()))
    }

    async fn wait_for_op<F>(
        &self,
        requester_sid: &str,
        op_id: &str,
        mut pred: F,
    ) -> StoredOperationRecord
    where
        F: FnMut(&StoredOperationRecord) -> bool,
    {
        let guard = WallTimeoutGuard::new(Duration::from_secs(5));
        let mut timeout_rx = guard.timeout_rx.clone();
        let mut ops_epoch_rx = self.ops_epoch_tx.subscribe();
        loop {
            drop(ops_epoch_rx.borrow_and_update());
            if let Some(op) = self
                .ops
                .lock()
                .expect("ops")
                .get(&(requester_sid.to_string(), op_id.to_string()))
                .cloned()
                && pred(&op)
            {
                return op;
            }
            if *timeout_rx.borrow_and_update() {
                panic!("timed out waiting for operation transition");
            }
            tokio::select! {
                changed = ops_epoch_rx.changed() => {
                    changed.expect("operation inbox watch open");
                }
                expired = timeout_rx.wait_for(|v| *v) => {
                    drop(expired);
                    if let Some(op) = self
                        .ops
                        .lock()
                        .expect("ops")
                        .get(&(requester_sid.to_string(), op_id.to_string()))
                        .cloned()
                        && pred(&op)
                    {
                        return op;
                    }
                    panic!("timed out waiting for operation transition");
                }
            }
        }
    }
}

impl InboxStorePort for InMemoryOperationInbox {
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
        drop(ops);
        self.bump_ops_epoch();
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
        if let Some(item) = op.items.iter_mut().find(|it| it.index == item_index) {
            if let Some(sid) = target_session_id {
                item.target_session_id = Some(sid.to_string());
            }
            if let Some(tid) = user_turn_id {
                item.user_turn_id = Some(tid.to_string());
            }
            item.input_durable = input_durable;
        }
        let out = Some(op.clone());
        drop(ops);
        self.bump_ops_epoch();
        Ok(out)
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
            if let Some(aid) = assistant_turn_id {
                item.assistant_turn_id = Some(aid.to_string());
            }
            if let Some(text) = output_text {
                item.output_text = Some(text.to_string());
            }
            if let Some(err) = error {
                item.error = Some(err.clone());
            }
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
        let out = Some(op.clone());
        drop(ops);
        self.bump_ops_epoch();
        Ok(out)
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
        drop(ops);
        if expired > 0 {
            self.bump_ops_epoch();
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

struct BridgedRemoteSyncHandle {
    caller_hub: Arc<LoroEngineHub>,
    remote_hub: Arc<LoroEngineHub>,
    presence: Mutex<BTreeMap<String, RemoteMachinePresence>>,
    dispatched_sessions: Mutex<Vec<(String, String)>>,
    flock_sync_calls: Mutex<Vec<(String, String)>>,
    session_sync_calls: Mutex<Vec<(String, String)>>,
    retained_observers: Mutex<BTreeMap<String, usize>>,
    fail_flock_sync: Mutex<bool>,
    fail_doc_push_remaining: Mutex<usize>,
    fail_meta_push_remaining: Mutex<usize>,
    link_gen: AtomicU64,
    link_torn_down: AtomicBool,
    observer_tx: tokio::sync::watch::Sender<u64>,
}

impl BridgedRemoteSyncHandle {
    fn new(caller_hub: Arc<LoroEngineHub>, remote_hub: Arc<LoroEngineHub>) -> Self {
        let (observer_tx, _) = tokio::sync::watch::channel(0u64);
        Self {
            caller_hub,
            remote_hub,
            presence: Mutex::new(BTreeMap::new()),
            dispatched_sessions: Mutex::new(Vec::new()),
            flock_sync_calls: Mutex::new(Vec::new()),
            session_sync_calls: Mutex::new(Vec::new()),
            retained_observers: Mutex::new(BTreeMap::new()),
            fail_flock_sync: Mutex::new(false),
            fail_doc_push_remaining: Mutex::new(0),
            fail_meta_push_remaining: Mutex::new(0),
            link_gen: AtomicU64::new(1),
            link_torn_down: AtomicBool::new(false),
            observer_tx,
        }
    }

    fn subscribe_observer_events(&self) -> tokio::sync::watch::Receiver<u64> {
        self.observer_tx.subscribe()
    }

    async fn wait_for_observer_count(
        &self,
        rx: &mut tokio::sync::watch::Receiver<u64>,
        session_id: &str,
        expected: usize,
    ) {
        wait_watch_until(
            rx,
            || self.observer_count(session_id) == expected,
            Duration::from_secs(5),
            &format!("observer_count({session_id}) == {expected}"),
        )
        .await;
    }

    async fn wait_for_observer_state(
        &self,
        rx: &mut tokio::sync::watch::Receiver<u64>,
        workspace_id: &str,
        session_id: &str,
        expected_count: usize,
        expected_gen: RoomObserverGeneration,
    ) {
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        wait_watch_until(
            rx,
            || {
                self.observer_count(session_id) == expected_count
                    && self.room_observer_generation(workspace_id, &room) == expected_gen
            },
            Duration::from_secs(5),
            &format!(
                "observer_count({session_id}) == {expected_count} and generation == {expected_gen:?}"
            ),
        )
        .await;
    }

    fn simulate_workspace_teardown(&self) {
        self.link_torn_down.store(true, Ordering::SeqCst);
        self.retained_observers
            .lock()
            .expect("retained_observers")
            .clear();
        self.observer_tx.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn simulate_workspace_rebuild(&self) {
        self.retained_observers
            .lock()
            .expect("retained_observers")
            .clear();
        self.link_gen.fetch_add(1, Ordering::SeqCst);
        self.link_torn_down.store(false, Ordering::SeqCst);
        self.observer_tx.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn observer_count(&self, session_id: &str) -> usize {
        self.retained_observers
            .lock()
            .expect("retained_observers")
            .get(&format!("session-{session_id}"))
            .copied()
            .unwrap_or(0)
    }

    fn wait_for_roost_observer_count(&self, session_id: &str) -> usize {
        self.retained_observers
            .lock()
            .expect("retained_observers")
            .get(&format!("roost:{session_id}"))
            .copied()
            .unwrap_or(0)
    }

    fn sync_roost_to_remote(&self, ws: &WorkspaceId, session_id: &str) -> PortResult<()> {
        let batch = self.caller_hub.roost_export_local_frames(
            lody_ports::RoostSyncScope::Plaintext(ws),
            session_id,
            0,
            1024 * 1024,
        )?;
        if !batch.frames.is_empty() {
            self.remote_hub.roost_import_remote_frames(
                lody_ports::RoostSyncScope::Plaintext(ws),
                session_id,
                &batch.frames,
            )?;
        }
        Ok(())
    }

    fn sync_roost_from_remote(&self, ws: &WorkspaceId, session_id: &str) -> PortResult<()> {
        let batch = self.remote_hub.roost_export_local_frames(
            lody_ports::RoostSyncScope::Plaintext(ws),
            session_id,
            0,
            1024 * 1024,
        )?;
        if !batch.frames.is_empty() {
            self.caller_hub.roost_import_remote_frames(
                lody_ports::RoostSyncScope::Plaintext(ws),
                session_id,
                &batch.frames,
            )?;
        }
        Ok(())
    }

    fn set_fail_doc_push_once(&self) {
        self.set_fail_doc_pushes(1);
    }

    /// Fails the next `remaining` session pushes. Background recovery of earlier operations
    /// pushes too, so use `usize::MAX` when a particular call must be the one that fails.
    fn set_fail_doc_pushes(&self, remaining: usize) {
        *self
            .fail_doc_push_remaining
            .lock()
            .expect("fail_doc_push_remaining") = remaining;
    }

    fn set_presence(&self, machine_id: &str, status: RemoteMachinePresence) {
        self.presence
            .lock()
            .expect("presence")
            .insert(machine_id.to_string(), status);
    }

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

impl DataPlanePushSink for BridgedRemoteSyncHandle {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let DataPlaneRoom::RoostStream { session_id } = room {
            drop(self.sync_roost_to_remote(&WorkspaceId(workspace_id.to_string()), &session_id));
        }
    }
    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }

    fn retain_room_observer(&self, _workspace_id: &str, room: DataPlaneRoom) {
        if self.link_torn_down.load(Ordering::SeqCst) {
            return;
        }
        let key = match room {
            DataPlaneRoom::Doc { doc_id } => Some(doc_id),
            DataPlaneRoom::RoostStream { session_id } => Some(format!("roost:{session_id}")),
            _ => None,
        };
        if let Some(key) = key {
            let mut map = self.retained_observers.lock().expect("retained_observers");
            *map.entry(key).or_insert(0) += 1;
            drop(map);
            self.observer_tx.send_modify(|n| *n = n.wrapping_add(1));
        }
    }

    fn release_room_observer(&self, _workspace_id: &str, room: DataPlaneRoom) {
        if self.link_torn_down.load(Ordering::SeqCst) {
            return;
        }
        let key = match room {
            DataPlaneRoom::Doc { doc_id } => Some(doc_id),
            DataPlaneRoom::RoostStream { session_id } => Some(format!("roost:{session_id}")),
            _ => None,
        };
        if let Some(key) = key {
            let mut map = self.retained_observers.lock().expect("retained_observers");
            if let Some(count) = map.get_mut(&key) {
                if *count <= 1 {
                    map.remove(&key);
                } else {
                    *count -= 1;
                }
            }
            drop(map);
            self.observer_tx.send_modify(|n| *n = n.wrapping_add(1));
        }
    }

    fn room_observer_generation(
        &self,
        _workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> RoomObserverGeneration {
        if self.link_torn_down.load(Ordering::SeqCst) {
            return RoomObserverGeneration::Inactive;
        }
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                if let Some(sid) = doc_id.strip_prefix("session-")
                    && self.observer_count(sid) > 0
                {
                    RoomObserverGeneration::Active(self.link_gen.load(Ordering::SeqCst))
                } else {
                    RoomObserverGeneration::Inactive
                }
            }
            DataPlaneRoom::RoostStream { session_id } => {
                if self.wait_for_roost_observer_count(session_id) > 0 {
                    RoomObserverGeneration::Active(self.link_gen.load(Ordering::SeqCst))
                } else {
                    RoomObserverGeneration::Inactive
                }
            }
            _ => RoomObserverGeneration::Inactive,
        }
    }

    fn sync_room_for_read_blocking(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        timeout_ms: u64,
        _retain_ms: u64,
    ) -> PortResult<()> {
        match room {
            DataPlaneRoom::Doc { doc_id } => {
                if let Some(sid) = doc_id.strip_prefix("session-") {
                    return self.ensure_remote_session_synced(workspace_id, sid);
                }
            }
            DataPlaneRoom::RoostStream { session_id } if timeout_ms > 0 => {
                return self
                    .sync_roost_from_remote(&WorkspaceId(workspace_id.to_string()), &session_id);
            }
            _ => {}
        }
        Ok(())
    }
}

impl RemoteSyncHandle for BridgedRemoteSyncHandle {
    fn shutdown(&self) {}

    fn machine_presence(&self, _workspace_id: &str, machine_id: &str) -> RemoteMachinePresence {
        self.presence
            .lock()
            .expect("presence")
            .get(machine_id)
            .copied()
            .unwrap_or(RemoteMachinePresence::Unknown)
    }

    fn refresh_workspace_meta(&self, workspace_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(&WorkspaceId(workspace_id.to_string()), &DataPlaneRoom::Meta)
    }

    fn ensure_remote_machine_flock_synced(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        if *self.fail_flock_sync.lock().expect("fail_flock_sync") {
            return Err(PortError::retryable("flock sync unavailable", None));
        }
        self.flock_sync_calls
            .lock()
            .expect("flock_sync_calls")
            .push((workspace_id.to_string(), machine_id.to_string()));
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{machine_id}"),
        };
        self.sync_room_from_remote(&WorkspaceId(workspace_id.to_string()), &room)
    }

    fn ensure_remote_session_synced(&self, workspace_id: &str, session_id: &str) -> PortResult<()> {
        self.session_sync_calls
            .lock()
            .expect("session_sync_calls")
            .push((workspace_id.to_string(), session_id.to_string()));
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
        self.dispatched_sessions
            .lock()
            .expect("dispatched")
            .push((workspace_id.to_string(), session_id.to_string()));
        {
            let mut rem = self
                .fail_doc_push_remaining
                .lock()
                .expect("fail_doc_push_remaining");
            if *rem > 0 {
                *rem -= 1;
                return Err(PortError::retryable(
                    "503 simulated session push failure",
                    None,
                ));
            }
        }
        let ws = WorkspaceId(workspace_id.to_string());
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        self.sync_room_to_remote(&ws, &doc_room)?;
        {
            let mut rem = self
                .fail_meta_push_remaining
                .lock()
                .expect("fail_meta_push_remaining");
            if *rem > 0 {
                *rem -= 1;
                return Err(PortError::retryable(
                    "503 simulated meta push failure",
                    None,
                ));
            }
        }
        self.sync_room_to_remote(&ws, &DataPlaneRoom::Meta)
    }
}

fn build_remote_runtime_with_signal(
    caller_hub: &Arc<LoroEngineHub>,
    inbox: &Arc<InMemoryOperationInbox>,
    launches: &Arc<AtomicUsize>,
    backend: Option<Arc<dyn BackendPort>>,
    clock: Arc<VirtualClock>,
) -> (DaemonRuntime, tokio::sync::watch::Sender<u64>) {
    let caller_mid = caller_hub.machine_id().clone();
    let is_remote = caller_mid.0 == "machine-remote";
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(caller_hub)));
    let caller_projects = Arc::new(CallerLocalProjects(vec![LocalProjectRecord {
        project_id: LocalProjectId("caller-only-proj".to_string()),
        name: "Caller Only Project".to_string(),
        root_path: PathBuf::from("/tmp/caller-only"),
        git_summary: None,
    }]));
    let (seed_prompt_signal, _) = tokio::sync::watch::channel(0u64);

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: caller_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(caller_mid)),
            default_cwd: std::env::temp_dir(),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(inbox) as Arc<dyn InboxStorePort>,
            projects: caller_projects,
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubRemoteArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(CountingRemoteAcpLauncher {
                unresponsive_clock: is_remote.then(|| Arc::clone(&clock)),
                launches: Arc::clone(launches),
                seed_prompt_signal: seed_prompt_signal.clone(),
            }),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend,
            clock,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(80),
    )
    .with_data_plane(Arc::clone(caller_hub) as Arc<dyn DataPlaneSyncPort>);
    (runtime, seed_prompt_signal)
}

fn build_remote_runtime_with_backend(
    caller_hub: &Arc<LoroEngineHub>,
    inbox: &Arc<InMemoryOperationInbox>,
    launches: &Arc<AtomicUsize>,
    backend: Option<Arc<dyn BackendPort>>,
    clock: Arc<VirtualClock>,
) -> DaemonRuntime {
    build_remote_runtime_with_signal(caller_hub, inbox, launches, backend, clock).0
}

async fn activate_seed_parent_session(
    runtime: &DaemonRuntime,
    prompt_signal: &tokio::sync::watch::Sender<u64>,
    ws: &WorkspaceId,
    user_id: &str,
    turn_id: &str,
) {
    let mut rx = prompt_signal.subscribe();
    let target = *rx.borrow() + 1;
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(user_id.to_string())),
    };
    runtime
        .execute_async(
            &host_caller,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: SessionId("seed-sess-1".to_string()),
                turn_id: TurnId(turn_id.to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "seed-parent".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "Seed parent session turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("activate seed parent session");
    tokio::time::timeout(Duration::from_secs(2), async {
        while *rx.borrow() < target {
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("seed parent session prompt started");
    let handle = runtime
        .session_handle(ws, &SessionId("seed-sess-1".to_string()))
        .expect("seed session handle");
    wait_for_running_or_idle(&handle, true).await;
}

fn build_remote_runtime_with_clock(
    caller_hub: &Arc<LoroEngineHub>,
    inbox: &Arc<InMemoryOperationInbox>,
    launches: &Arc<AtomicUsize>,
    cp: Option<RemoteTestControlPlane>,
    clock: Arc<VirtualClock>,
) -> DaemonRuntime {
    let backend: Option<Arc<dyn BackendPort>> =
        cp.map(|c| Arc::new(RemoteTestBackend::new(c)) as Arc<dyn BackendPort>);
    build_remote_runtime_with_backend(caller_hub, inbox, launches, backend, clock)
}

fn build_remote_runtime_from_stores(
    caller_hub: &Arc<LoroEngineHub>,
    inbox: &Arc<InMemoryOperationInbox>,
    launches: &Arc<AtomicUsize>,
    cp: Option<RemoteTestControlPlane>,
) -> DaemonRuntime {
    build_remote_runtime_with_clock(
        caller_hub,
        inbox,
        launches,
        cp,
        Arc::new(VirtualClock::new(1_770_000_000_000)),
    )
}

async fn setup_remote_env_with_backend(
    backend: Option<Arc<dyn BackendPort>>,
    encrypted: bool,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<LoroEngineHub>,
    Arc<BridgedRemoteSyncHandle>,
    Arc<InMemoryOperationInbox>,
    Arc<AtomicUsize>,
    Arc<VirtualClock>,
) {
    let caller_mid = MachineId("machine-caller".to_string());
    let remote_mid = MachineId("machine-remote".to_string());
    let ws = WorkspaceId("ws-remote-1".to_string());

    let caller_hub = LoroEngineHub::in_memory(caller_mid.clone());
    let remote_hub = LoroEngineHub::in_memory(remote_mid.clone());
    if encrypted {
        caller_hub
            .configure_workspace_e2ee(&ws, [7u8; 32], [9u8; 32], &[])
            .expect("configure caller e2ee");
    }

    let inbox = Arc::new(InMemoryOperationInbox::default());
    let launches = Arc::new(AtomicUsize::new(0));
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));
    let (runtime, seed_prompt_signal) = build_remote_runtime_with_signal(
        &caller_hub,
        &inbox,
        &launches,
        backend,
        Arc::clone(&clock),
    );

    let remote_handle = Arc::new(BridgedRemoteSyncHandle::new(
        Arc::clone(&caller_hub),
        Arc::clone(&remote_hub),
    ));
    runtime.set_data_plane_push_sink(Arc::clone(&remote_handle) as Arc<dyn DataPlanePushSink>);
    runtime.set_remote_sync_handle(Arc::clone(&remote_handle) as Arc<dyn RemoteSyncHandle>);

    caller_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: caller_mid.0.clone(),
                machine_name: "Caller Machine".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
            },
        )
        .expect("register caller");

    let mut seed_meta = BTreeMap::new();
    seed_meta.insert("id".to_string(), json!("seed-sess-1"));
    seed_meta.insert("machineId".to_string(), json!(caller_mid.0));
    seed_meta.insert("userId".to_string(), json!("user-1"));
    seed_meta.insert("cliType".to_string(), json!("custom"));
    seed_meta.insert("agentType".to_string(), json!("custom"));
    seed_meta.insert("agentConfigId".to_string(), json!("cfg-seed"));
    seed_meta.insert("title".to_string(), json!("Seed Session"));
    seed_meta.insert("historyBackend".to_string(), json!("loro"));
    seed_meta.insert("status".to_string(), json!({ "type": "running" }));
    seed_meta.insert("processingUserMsgId".to_string(), json!("seed-turn-1"));
    caller_hub
        .create_loro_session_meta(&ws, "seed-sess-1", &seed_meta)
        .expect("create seed meta");

    remote_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: remote_mid.0.clone(),
                machine_name: "Remote Executor".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "linux".to_string(),
            },
        )
        .expect("register remote");
    let remote_mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, remote_mid.0),
    };
    let proj_val = json!({
        "id": "remote-proj-1",
        "name": "Remote Repo",
        "rootPath": "/srv/remote/repo",
        "machineId": remote_mid.0,
    });
    let cfg_val = json!({
        "id": "cfg-remote-1",
        "name": "Remote Mock Agent",
        "machineId": remote_mid.0,
        "cliType": "custom",
        "agentType": "custom",
        "enabled": true,
    });
    remote_hub
        .flock_put_batch(
            &ws,
            &remote_mf,
            &[
                (&["localProject", "remote-proj-1"], &proj_val),
                (&["agentConfig", "cfg-remote-1"], &cfg_val),
            ],
        )
        .expect("populate remote flock");

    remote_handle
        .refresh_workspace_meta(&ws.0)
        .expect("sync meta");
    remote_handle.set_presence(&remote_mid.0, RemoteMachinePresence::Online);
    activate_seed_parent_session(&runtime, &seed_prompt_signal, &ws, "user-1", "seed-turn-1").await;

    (
        runtime,
        caller_hub,
        remote_hub,
        remote_handle,
        inbox,
        launches,
        clock,
    )
}

async fn setup_remote_env_with_clock(
    cp: RemoteTestControlPlane,
    with_backend: bool,
    encrypted: bool,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<LoroEngineHub>,
    Arc<BridgedRemoteSyncHandle>,
    Arc<InMemoryOperationInbox>,
    Arc<AtomicUsize>,
    Arc<VirtualClock>,
) {
    let backend =
        with_backend.then(|| Arc::new(RemoteTestBackend::new(cp)) as Arc<dyn BackendPort>);
    setup_remote_env_with_backend(backend, encrypted).await
}

fn complete_remote_assistant_turn(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    assistant_id: &str,
    user_turn_id: &str,
    text: &str,
    ts: &str,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: assistant_id.to_string(),
            user_turn_id: user_turn_id.to_string(),
            timestamp: ts.to_string(),
            started_at: 1_760_000_000_000,
            model_info: None,
        },
    )
    .expect("ensure assistant turn");
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendAssistantText {
            assistant_id: assistant_id.to_string(),
            text: text.to_string(),
        },
    )
    .expect("append assistant text");
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: assistant_id.to_string(),
            ended_at: 1_760_000_001_000,
            error_text: None,
        },
    )
    .expect("finish assistant turn");
}

async fn setup_remote_env(
    cp: RemoteTestControlPlane,
    with_backend: bool,
    encrypted: bool,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<LoroEngineHub>,
    Arc<BridgedRemoteSyncHandle>,
    Arc<InMemoryOperationInbox>,
    Arc<AtomicUsize>,
) {
    let (runtime, caller_hub, remote_hub, remote_handle, inbox, launches, _clock) =
        setup_remote_env_with_clock(cp, with_backend, encrypted).await;
    (
        runtime,
        caller_hub,
        remote_hub,
        remote_handle,
        inbox,
        launches,
    )
}

fn caller_principal(account: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws-remote-1".to_string()),
        session_id: SessionId("seed-sess-1".to_string()),
        machine_id: MachineId("machine-caller".to_string()),
        account_id: Some(UserId(account.to_string())),
    }
}

fn make_create_req(
    op_id: &str,
    machine_id: Option<&str>,
    project_id: Option<&str>,
) -> McpCreateRequest {
    let work_context = match project_id {
        Some(pid) => json!({ "kind": "local", "projectId": pid }),
        None => json!({ "kind": "chat" }),
    };
    McpCreateRequest {
        workspace_id: WorkspaceId("ws-remote-1".to_string()),
        invoking_session_id: SessionId("seed-sess-1".to_string()),
        operation_id: Some(op_id.to_string()),
        prompt: Some("Execute remote task".to_string()),
        resume: None,
        standalone: None,
        parent_conversation_id: None,
        use_current_session_as_parent: Some(false),
        work_context: Some(work_context),
        agent_config_id: Some("cfg-remote-1".to_string()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: machine_id.map(ToOwned::to_owned),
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
    }
}

fn make_chat_req(op_id: &str, session_id: &str, prompt: &str) -> McpChatRequest {
    McpChatRequest {
        workspace_id: WorkspaceId("ws-remote-1".to_string()),
        invoking_session_id: SessionId("seed-sess-1".to_string()),
        session_id: session_id.to_string(),
        operation_id: Some(op_id.to_string()),
        prompt: prompt.to_string(),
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
    }
}

fn extract_json_payload(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected Json payload, got {other:?}"),
    }
}

fn extract_err_code(resp: AppResponse) -> (String, bool) {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            (error.code, error.retryable)
        }
        other => panic!("expected Error payload, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_create_chat_settle_idempotency_and_single_executor() {
    let cp = RemoteTestControlPlane {
        auth_user: Some("user-1".to_string()),
        denied_machines: BTreeSet::new(),
        denied_projects: BTreeSet::new(),
        fail_kind: None,
    };
    let (runtime, _, remote_hub, remote_handle, inbox, launches) =
        setup_remote_env(cp, true, false).await;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    // 1. Remote create with target machine's local project.
    let create_payload = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-create-1",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .expect("execute remote create"),
    );
    let target_sid = create_payload["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("target sessionId")
        .to_string();
    let turn1_id = create_payload["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("turn 1 id")
        .to_string();
    assert_eq!(create_payload["items"][0]["inputDurable"], json!(true));
    assert_eq!(
        launches.load(Ordering::SeqCst),
        0,
        "caller must not execute remote turn"
    );

    // Verify synced session metadata and doc on remote hub.
    let remote_meta = remote_hub
        .read_session_meta_fields_map(&ws, &target_sid)
        .expect("read remote meta")
        .expect("remote meta exists");
    assert_eq!(remote_meta.get("machineId"), Some(&json!("machine-remote")));
    assert_eq!(remote_meta.get("historyBackend"), Some(&json!("loro")));
    assert_eq!(remote_meta.get("latestUserMsgId"), Some(&json!(turn1_id)));
    assert_eq!(
        remote_meta.get("project"),
        Some(&json!({ "kind": "local", "localProjectId": "remote-proj-1" }))
    );
    assert!(
        remote_meta
            .get("createdAt")
            .and_then(Value::as_str)
            .is_some()
    );

    let remote_entries = remote_hub
        .read_loro_session_history_entries(&ws, &target_sid)
        .expect("read remote entries");
    assert_eq!(remote_entries.len(), 1);
    assert_eq!(remote_entries[0]["id"], json!(turn1_id));
    assert_eq!(remote_entries[0]["status"], json!("pending"));
    assert_eq!(remote_entries[0]["author"]["kind"], json!("agent"));

    // 2. Retry create with same operationId is idempotent; different machineId is OPERATION_ID_REUSED.
    let retry_payload = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-create-1",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .expect("retry remote create"),
    );
    assert_eq!(
        retry_payload["items"][0]["target"]["sessionId"],
        json!(target_sid)
    );
    assert_eq!(
        remote_hub
            .read_loro_session_history_entries(&ws, &target_sid)
            .unwrap()
            .len(),
        1
    );

    let (reused_code, _) = extract_err_code(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-create-1",
                        Some("machine-caller"),
                        Some("caller-only-proj"),
                    ),
                },
            )
            .expect("reused create"),
    );
    assert_eq!(reused_code, "OPERATION_ID_REUSED");

    // 3. Simulate remote executor completing Turn 1 and caller receiving Doc room update.
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &target_sid,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: turn1_id.clone(),
                status: "handled".to_string(),
                mark_read: true,
            },
        )
        .expect("mark turn 1 handled");
    complete_remote_assistant_turn(
        &remote_hub,
        &ws,
        &target_sid,
        "asst-turn-1",
        &turn1_id,
        "Remote turn 1 done",
        "2026-12-13T10:00:05.000Z",
    );
    remote_handle
        .ensure_remote_session_synced(&ws.0, &target_sid)
        .expect("sync assistant turn back to caller");
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{target_sid}"),
        },
    );

    let op_snap = extract_json_payload(
        runtime
            .query(
                &principal,
                AppQuery::McpOperationGet {
                    req: McpOperationGetRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("seed-sess-1".to_string()),
                        operation_id: "op-create-1".to_string(),
                    },
                },
            )
            .expect("operation get"),
    );
    assert_eq!(op_snap["state"], json!("finished"));
    assert_eq!(
        op_snap["completion"]["value"]["items"][0]["status"],
        json!("succeeded")
    );
    assert_eq!(
        op_snap["completion"]["value"]["items"][0]["output"]["text"],
        json!("Remote turn 1 done")
    );
    assert!(inbox.is_acked("seed-sess-1", "op-create-1"));

    // 4. Remote lody_session_chat sends Turn 2 while idle -> delivery="dispatched".
    let chat_payload = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-chat-1", &target_sid, "Follow up on remote"),
                },
            )
            .expect("execute remote chat"),
    );
    assert_eq!(chat_payload["delivery"], json!("dispatched"));
    let turn2_id = chat_payload["items"][0]["target"]["userTurnId"]
        .as_str()
        .expect("turn 2 id")
        .to_string();
    assert_eq!(launches.load(Ordering::SeqCst), 0);

    // Retry same remote chat op-chat-1 -> idempotent, no duplicate entry, still single executor.
    let chat_retry = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-chat-1", &target_sid, "Follow up on remote"),
                },
            )
            .expect("retry remote chat"),
    );
    assert_eq!(
        chat_retry["items"][0]["target"]["userTurnId"],
        json!(turn2_id)
    );
    assert_eq!(launches.load(Ordering::SeqCst), 0);

    let remote_entries_after_chat = remote_hub
        .read_loro_session_history_entries(&ws, &target_sid)
        .expect("entries after chat");
    assert_eq!(remote_entries_after_chat.len(), 3);
    assert_eq!(remote_entries_after_chat[2]["id"], json!(turn2_id));
    let remote_meta_after_chat = remote_hub
        .read_session_meta_fields_map(&ws, &target_sid)
        .unwrap()
        .unwrap();
    assert_eq!(
        remote_meta_after_chat.get("latestUserMsgId"),
        Some(&json!(turn2_id))
    );

    // 5. User "processing" + lagging Meta alone (no unfinished assistant entry) still reports "dispatched"
    //    per TS `resolveActiveAssistantTurnId`, while an unfinished remote assistant turn reports "queued".
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &target_sid,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: turn2_id.clone(),
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("mark turn 2 processing on remote");
    let mut lagging_proc_patch = BTreeMap::new();
    lagging_proc_patch.insert("processingUserMsgId".to_string(), json!(turn2_id));
    remote_hub
        .update_loro_session_meta_fields(&ws, &target_sid, &lagging_proc_patch)
        .expect("seed lagging processingUserMsgId");
    let chat_proc_only = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req(
                        "op-chat-processing-only",
                        &target_sid,
                        "Processing user only remote follow up",
                    ),
                },
            )
            .expect("chat with only user processing"),
    );
    assert_eq!(chat_proc_only["delivery"], json!("dispatched"));
    assert_eq!(launches.load(Ordering::SeqCst), 0);

    // Create real unfinished assistant entry via remote session doc mutation (without finishing it),
    // then sync via prepare_remote_chat_target and verify next chat reports delivery="queued".
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &target_sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-turn-2".to_string(),
                user_turn_id: turn2_id,
                timestamp: "2026-12-13T10:01:00.000Z".to_string(),
                started_at: 1_770_000_005_000,
                model_info: None,
            },
        )
        .expect("create unfinished remote assistant entry");
    let chat_busy = extract_json_payload(
        runtime
            .execute(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-chat-2", &target_sid, "Queued remote follow up"),
                },
            )
            .expect("queued remote chat"),
    );
    assert_eq!(chat_busy["delivery"], json!("queued"));
    assert_eq!(launches.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_dispatch_enforces_official_permissions_presence_ownership_and_rejections() {
    let principal = caller_principal("user-1");

    // Offline machine -> MACHINE_OFFLINE (retryable=true) before acceptance.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, remote_handle, inbox, _) = setup_remote_env(cp, true, false).await;
        remote_handle.set_presence("machine-remote", RemoteMachinePresence::Offline);
        let (code, retryable) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-offline", Some("machine-remote"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "MACHINE_OFFLINE");
        assert!(retryable);
        assert!(inbox.list_active_operations().unwrap().is_empty());
    }

    // Unknown presence is NOT blocked as MACHINE_OFFLINE.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, remote_handle, _, _) = setup_remote_env(cp, true, false).await;
        remote_handle.set_presence("machine-remote", RemoteMachinePresence::Unknown);
        let ok = extract_json_payload(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-unknown-pres", Some("machine-remote"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(ok["state"], json!("active"));
    }

    // Caller-only project must NEVER masquerade as remote project.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, true, false).await;
        let (code, _) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-local-spoof",
                            Some("machine-remote"),
                            Some("caller-only-proj"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "PROJECT_NOT_FOUND");
    }

    // Official backend denial and transient backend outage both fail closed.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::from([(
                "machine-remote".to_string(),
                "remote-proj-1".to_string(),
            )]),
            fail_kind: None,
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, true, false).await;
        let (code, retryable) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-denied",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "SESSION_PERMISSION_DENIED");
        assert!(!retryable);
    }
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: Some(PortErrorKind::Unavailable),
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, true, false).await;
        let (code, retryable) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-outage",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "MACHINE_ACCESS_UNAVAILABLE");
        assert!(retryable);
    }

    // Cross-account escalation is forbidden even if machine access check would return Allowed.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("different-account".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, true, false).await;
        let (code, _) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-cross-account", Some("machine-remote"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "SESSION_PERMISSION_DENIED");
    }

    // Encrypted workspace and local-only (unconnected) composition stay UNSUPPORTED.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, true, true).await;
        let (code, _) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-e2ee", Some("machine-remote"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "UNSUPPORTED");
    }
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, _, _, _, _) = setup_remote_env(cp, false, false).await;
        let (code, _) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-local-only", Some("machine-remote"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "UNSUPPORTED");
    }

    // Unregistered machines are rejected. Idle remote targets accept all delivery modes.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, caller_hub, _, _, _, _) = setup_remote_env(cp, true, false).await;
        let (code, _) = extract_err_code(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req("op-unreg", Some("machine-missing"), None),
                    },
                )
                .unwrap(),
        );
        assert_eq!(code, "MACHINE_NOT_FOUND");

        let ws = WorkspaceId("ws-remote-1".to_string());
        let mut roost_meta = BTreeMap::new();
        roost_meta.insert("id".to_string(), json!("remote-roost-1"));
        roost_meta.insert("machineId".to_string(), json!("machine-remote"));
        roost_meta.insert("userId".to_string(), json!("user-1"));
        roost_meta.insert("agentConfigId".to_string(), json!("cfg-remote-1"));
        roost_meta.insert("historyBackend".to_string(), json!("roost"));
        caller_hub
            .create_loro_session_meta(&ws, "remote-roost-1", &roost_meta)
            .expect("seed roost meta");
        let roost_ok = extract_json_payload(
            runtime
                .execute_async(
                    &principal,
                    AppCommand::McpSessionChat {
                        req: make_chat_req("op-roost-chat", "remote-roost-1", "hi"),
                    },
                )
                .await
                .expect("remote roost chat dispatches cleanly"),
        );
        assert_eq!(roost_ok["state"], json!("active"));
        assert_eq!(roost_ok["delivery"], json!("dispatched"));

        let mut loro_meta = BTreeMap::new();
        loro_meta.insert("id".to_string(), json!("remote-loro-1"));
        loro_meta.insert("machineId".to_string(), json!("machine-remote"));
        loro_meta.insert("userId".to_string(), json!("user-1"));
        loro_meta.insert("agentConfigId".to_string(), json!("cfg-remote-1"));
        loro_meta.insert("historyBackend".to_string(), json!("loro"));
        caller_hub
            .create_loro_session_meta(&ws, "remote-loro-1", &loro_meta)
            .expect("seed loro meta");
        let mut steer_req = make_chat_req("op-steer-remote", "remote-loro-1", "hi");
        steer_req.delivery_mode = Some("steer".to_string());
        let steered = extract_json_payload(
            runtime
                .execute_async(&principal, AppCommand::McpSessionChat { req: steer_req })
                .await
                .expect("remote steer dispatch"),
        );
        assert_eq!(steered["delivery"], "dispatched");
        let mut interrupt = make_chat_req("op-interrupt-remote", "remote-loro-1", "hi");
        interrupt.delivery_mode = Some("interrupt".to_string());
        let idle = extract_json_payload(
            runtime
                .execute_async(&principal, AppCommand::McpSessionChat { req: interrupt })
                .await
                .unwrap(),
        );
        assert_eq!(idle["delivery"], "dispatched");
        assert!(
            caller_hub
                .read_loro_session_control(&ws, "remote-loro-1")
                .unwrap()
                .cancel_request_id
                .is_none()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_dispatch_recovers_failed_push_on_retry_and_startup_with_revalidation() {
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    // 1. Create: initial push fails (simulated 503) -> same operationId retry recovers cleanly.
    let (sess_retry_sid, turn_retry_id, caller_hub, remote_hub, inbox, launches) = {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, caller_hub, remote_hub, remote_handle, inbox, launches) =
            setup_remote_env(cp, true, false).await;
        remote_handle.set_fail_doc_push_once();

        let first = extract_json_payload(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-fail-retry",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(first["state"], json!("active"));
        assert_eq!(first["items"][0]["inputDurable"], json!(false));
        let sid = first["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let tid = first["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            remote_hub
                .read_loro_session_history_entries(&ws, &sid)
                .unwrap_or_default()
                .is_empty(),
            "failed session doc push must leave remote doc empty"
        );
        assert!(
            remote_hub
                .read_session_meta_entry(&ws, &sid)
                .unwrap()
                .is_none(),
            "failed session doc push must NOT publish Meta to remote"
        );

        let retried = extract_json_payload(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-fail-retry",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(retried["items"][0]["inputDurable"], json!(true));
        let remote_entries = remote_hub
            .read_loro_session_history_entries(&ws, &sid)
            .unwrap();
        assert_eq!(
            remote_entries
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(tid.as_str()))
                .count(),
            1,
            "same-operationId retry must push turn exactly once"
        );
        let remote_meta = remote_hub
            .read_session_meta_entry(&ws, &sid)
            .unwrap()
            .expect("remote meta present after retry");
        assert_eq!(
            remote_meta.latest_user_msg_id.as_deref(),
            Some(tid.as_str())
        );
        (sid, tid, caller_hub, remote_hub, inbox, launches)
    };

    // 2. Create: push fails -> rebuild runtime on persisted stores + set_remote_sync_handle recovers.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime1, caller_hub2, remote_hub2, remote_handle1, inbox2, launches2) =
            setup_remote_env(cp, true, false).await;
        remote_handle1.set_fail_doc_push_once();

        let first = extract_json_payload(
            runtime1
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-fail-restart-create",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(first["items"][0]["inputDurable"], json!(false));
        let sid2 = first["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let tid2 = first["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            remote_hub2
                .read_session_meta_entry(&ws, &sid2)
                .unwrap()
                .is_none()
        );

        let cp_restarted = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let runtime2 =
            build_remote_runtime_from_stores(&caller_hub2, &inbox2, &launches2, Some(cp_restarted));
        let remote_handle2 = Arc::new(BridgedRemoteSyncHandle::new(
            Arc::clone(&caller_hub2),
            Arc::clone(&remote_hub2),
        ));
        remote_handle2.set_presence("machine-remote", RemoteMachinePresence::Online);
        runtime2.set_remote_sync_handle(Arc::clone(&remote_handle2) as Arc<dyn RemoteSyncHandle>);

        let recovered = inbox2
            .wait_for_op("seed-sess-1", "op-fail-restart-create", |op| {
                op.items.first().is_some_and(|it| it.input_durable)
            })
            .await;
        assert_eq!(recovered.state, OperationState::Active);
        let remote_entries = remote_hub2
            .read_loro_session_history_entries(&ws, &sid2)
            .unwrap();
        assert_eq!(
            remote_entries
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(tid2.as_str()))
                .count(),
            1
        );
        let remote_meta = remote_hub2
            .read_session_meta_entry(&ws, &sid2)
            .unwrap()
            .expect("remote meta recovered on startup");
        assert_eq!(
            remote_meta.latest_user_msg_id.as_deref(),
            Some(tid2.as_str())
        );
    }

    // 3. Chat: first push fails -> same-operationId retry AND restart recovery both deliver turn once.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime_chat, seed_chat_signal) = build_remote_runtime_with_signal(
            &caller_hub,
            &inbox,
            &launches,
            Some(Arc::new(RemoteTestBackend::new(cp)) as Arc<dyn BackendPort>),
            Arc::new(VirtualClock::new(1_770_000_000_000)),
        );
        let handle_chat = Arc::new(BridgedRemoteSyncHandle::new(
            Arc::clone(&caller_hub),
            Arc::clone(&remote_hub),
        ));
        handle_chat.set_presence("machine-remote", RemoteMachinePresence::Online);
        runtime_chat
            .set_data_plane_push_sink(Arc::clone(&handle_chat) as Arc<dyn DataPlanePushSink>);
        runtime_chat.set_remote_sync_handle(Arc::clone(&handle_chat) as Arc<dyn RemoteSyncHandle>);
        activate_seed_parent_session(
            &runtime_chat,
            &seed_chat_signal,
            &ws,
            "user-1",
            "seed-turn-chat",
        )
        .await;

        // Mark turn 1 completed so chat sees idle target.
        complete_remote_assistant_turn(
            &remote_hub,
            &ws,
            &sess_retry_sid,
            "asst-turn-retry-1",
            &turn_retry_id,
            "done",
            "2026-12-13T10:00:05.000Z",
        );
        handle_chat.refresh_workspace_meta(&ws.0).expect("meta");
        handle_chat
            .ensure_remote_session_synced(&ws.0, &sess_retry_sid)
            .expect("sync session");

        handle_chat.set_fail_doc_pushes(usize::MAX);
        let chat1 = extract_json_payload(
            runtime_chat
                .execute(
                    &principal,
                    AppCommand::McpSessionChat {
                        req: make_chat_req("op-chat-fail-retry", &sess_retry_sid, "Turn 2 retry"),
                    },
                )
                .unwrap(),
        );
        assert_eq!(chat1["items"][0]["inputDurable"], json!(false));
        let turn2_id = chat1["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            !remote_hub
                .read_loro_session_history_entries(&ws, &sess_retry_sid)
                .unwrap()
                .iter()
                .any(|e| e.get("id").and_then(Value::as_str) == Some(turn2_id.as_str())),
            "failed chat push must not reach remote yet"
        );
        handle_chat.set_fail_doc_pushes(0);

        let chat1_retry = extract_json_payload(
            runtime_chat
                .execute(
                    &principal,
                    AppCommand::McpSessionChat {
                        req: make_chat_req("op-chat-fail-retry", &sess_retry_sid, "Turn 2 retry"),
                    },
                )
                .unwrap(),
        );
        assert_eq!(chat1_retry["items"][0]["inputDurable"], json!(true));
        let entries_after_chat_retry = remote_hub
            .read_loro_session_history_entries(&ws, &sess_retry_sid)
            .unwrap();
        assert_eq!(
            entries_after_chat_retry
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(turn2_id.as_str()))
                .count(),
            1
        );

        // Now fail a 3rd chat push and recover via rebuild + set_remote_sync_handle.
        handle_chat.set_fail_doc_pushes(usize::MAX);
        let chat2 = extract_json_payload(
            runtime_chat
                .execute(
                    &principal,
                    AppCommand::McpSessionChat {
                        req: make_chat_req(
                            "op-chat-fail-restart",
                            &sess_retry_sid,
                            "Turn 3 restart",
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(chat2["items"][0]["inputDurable"], json!(false));
        let turn3_id = chat2["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();

        let cp_after = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let runtime_restarted =
            build_remote_runtime_from_stores(&caller_hub, &inbox, &launches, Some(cp_after));
        let handle_restarted = Arc::new(BridgedRemoteSyncHandle::new(
            Arc::clone(&caller_hub),
            Arc::clone(&remote_hub),
        ));
        handle_restarted.set_presence("machine-remote", RemoteMachinePresence::Online);
        runtime_restarted
            .set_data_plane_push_sink(Arc::clone(&handle_restarted) as Arc<dyn DataPlanePushSink>);
        runtime_restarted
            .set_remote_sync_handle(Arc::clone(&handle_restarted) as Arc<dyn RemoteSyncHandle>);

        let recovered_chat = inbox
            .wait_for_op("seed-sess-1", "op-chat-fail-restart", |op| {
                op.items.first().is_some_and(|it| it.input_durable)
            })
            .await;
        assert_eq!(recovered_chat.state, OperationState::Active);
        let remote_entries = remote_hub
            .read_loro_session_history_entries(&ws, &sess_retry_sid)
            .unwrap();
        assert_eq!(
            remote_entries
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(turn3_id.as_str()))
                .count(),
            1
        );
        let remote_meta = remote_hub
            .read_session_meta_entry(&ws, &sess_retry_sid)
            .unwrap()
            .expect("remote meta updated");
        assert_eq!(
            remote_meta.latest_user_msg_id.as_deref(),
            Some(turn3_id.as_str())
        );
    }

    // 4. Startup recovery MUST re-validate account/permissions and settle Failed instead of pushing.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime_a, caller_hub_r, remote_hub_r, handle_a, inbox_r, launches_r) =
            setup_remote_env(cp, true, false).await;
        handle_a.set_fail_doc_push_once();

        let first = extract_json_payload(
            runtime_a
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-revoked-after-crash",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        let revoked_sid = first["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();

        // Account switched / machine permission revoked before restart recovery runs.
        let cp_switched = RemoteTestControlPlane {
            auth_user: Some("other-user".to_string()),
            denied_machines: BTreeSet::from(["machine-remote".to_string()]),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let runtime_b = build_remote_runtime_from_stores(
            &caller_hub_r,
            &inbox_r,
            &launches_r,
            Some(cp_switched),
        );
        let handle_b = Arc::new(BridgedRemoteSyncHandle::new(
            Arc::clone(&caller_hub_r),
            Arc::clone(&remote_hub_r),
        ));
        handle_b.set_presence("machine-remote", RemoteMachinePresence::Online);
        runtime_b.set_data_plane_push_sink(Arc::clone(&handle_b) as Arc<dyn DataPlanePushSink>);
        runtime_b.set_remote_sync_handle(Arc::clone(&handle_b) as Arc<dyn RemoteSyncHandle>);

        let failed = inbox_r
            .wait_for_op("seed-sess-1", "op-revoked-after-crash", |op| {
                op.state == OperationState::Finished
            })
            .await;
        assert_eq!(failed.items[0].status, OperationItemStatus::Failed);
        assert_eq!(handle_b.observer_count(&revoked_sid), 0);
        assert!(
            remote_hub_r
                .read_loro_session_history_entries(&ws, &revoked_sid)
                .unwrap_or_default()
                .is_empty(),
            "revoked/cross-account recovery must never push session doc to remote"
        );
    }

    // 5. Anti-double-send: if remote ALREADY completed the turn before retry while local
    //    `input_durable == false`, same-operationId retry settles cleanly without duplicate turns.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime_c, _, remote_hub_c, handle_c, _, launches_c) =
            setup_remote_env(cp, true, false).await;
        handle_c.set_fail_doc_push_once();

        let first = extract_json_payload(
            runtime_c
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-remote-already-finished",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(first["items"][0]["inputDurable"], json!(false));
        let sid_c = first["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let tid_c = first["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();

        // Simulate late cloud arrival already processed & completed on remote.
        remote_hub_c
            .mutate_loro_session_doc(
                &ws,
                &sid_c,
                false,
                &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                    turn_id: tid_c.clone(),
                    user_id: "user-1".to_string(),
                    author: None,
                    status: "handled".to_string(),
                    text: "Execute remote task".to_string(),
                    items: None,
                    input_config: json!({}),
                    timestamp: "2026-12-13T10:00:00.000Z".to_string(),
                },
            )
            .expect("seed remote user turn");
        complete_remote_assistant_turn(
            &remote_hub_c,
            &ws,
            &sid_c,
            "asst-already-done",
            &tid_c,
            "Already finished on remote",
            "2026-12-13T10:00:05.000Z",
        );

        let dispatch_count_before = handle_c.dispatched_sessions.lock().expect("disp").len();
        let settled = extract_json_payload(
            runtime_c
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-remote-already-finished",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        assert_eq!(settled["state"], json!("finished"));
        assert_eq!(
            settled["completion"]["value"]["items"][0]["status"],
            json!("succeeded")
        );
        assert_eq!(
            handle_c.dispatched_sessions.lock().expect("disp").len(),
            dispatch_count_before,
            "already-finished remote op must NOT re-push to cloud"
        );
        assert_eq!(launches_c.load(Ordering::SeqCst), 0);
    }

    assert_eq!(
        launches.load(Ordering::SeqCst),
        0,
        "remote retry/recovery must never launch local ACP"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_dispatch_recovers_on_reconnect_and_releases_observer() {
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    // Meta reconnect signal wakes bounded recovery, retains observer while Active, and releases
    //    when operation transitions out of Active.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, remote_hub, remote_handle, inbox, launches) =
            setup_remote_env(cp, true, false).await;
        remote_handle.set_fail_doc_push_once();

        let created = extract_json_payload(
            runtime
                .execute(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-reconnect-wake",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .unwrap(),
        );
        let sid = created["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let tid = created["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(created["items"][0]["inputDurable"], json!(false));

        // Simulate cloud reconnect Meta room update.
        let mut observer_rx = remote_handle.subscribe_observer_events();
        runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

        let recovered = inbox
            .wait_for_op("seed-sess-1", "op-reconnect-wake", |op| {
                op.items.first().is_some_and(|it| it.input_durable)
            })
            .await;
        assert_eq!(recovered.state, OperationState::Active);
        remote_handle
            .wait_for_observer_count(&mut observer_rx, &sid, 1)
            .await;
        assert_eq!(remote_handle.observer_count(&sid), 1);
        assert_eq!(
            remote_hub
                .read_loro_session_history_entries(&ws, &sid)
                .unwrap()
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(tid.as_str()))
                .count(),
            1
        );

        // Simulate external settlement / cancellation and verify stale observer cleanup releases it.
        inbox
            .settle_operation_direct(
                "seed-sess-1",
                "op-reconnect-wake",
                OperationItemStatus::Cancelled,
                Some(&sid),
                Some(&tid),
                None,
                None,
                None,
                false,
                true,
                1_770_000_005_000,
            )
            .expect("cancel op");
        // A recovery task still finishing may re-hold the watch; the next room change releases it.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                runtime.notify_data_plane_room_changed(
                    &ws,
                    &DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                );
                if remote_handle.observer_count(&sid) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("room change releases the cancelled operation's observer");
        assert_eq!(
            remote_handle.observer_count(&sid),
            0,
            "cancelled operation must release held remote observer"
        );
        assert_eq!(launches.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn remote_dispatch_recovers_after_60s_outage_and_expires_past_deadline() {
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    // 1. Outage lasting >60s (1s+2s+4s+8s+16s+30s = 61s, exceeding old 6-attempt limit) still
    //    recovers via capped 1-30s backoff without polling, delivering the turn once.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, remote_hub, remote_handle, inbox, launches, clock) =
            setup_remote_env_with_clock(cp, true, false).await;
        *remote_handle
            .fail_doc_push_remaining
            .lock()
            .expect("fail_doc_push_remaining") = 6;

        let created = extract_json_payload(
            runtime
                .execute_async(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_create_req(
                            "op-60s-outage",
                            Some("machine-remote"),
                            Some("remote-proj-1"),
                        ),
                    },
                )
                .await
                .unwrap(),
        );
        assert_eq!(created["state"], json!("active"));
        assert_eq!(created["items"][0]["inputDurable"], json!(false));
        let sid = created["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();
        let tid = created["items"][0]["target"]["userTurnId"]
            .as_str()
            .unwrap()
            .to_string();

        // Advance through 62s of simulated virtual time + clock while 5xx failures clear after
        // 5 retry attempts (1+2+4+8+16=31s -> 6th attempt at 61s succeeds).
        let mut observer_rx = remote_handle.subscribe_observer_events();
        for step_ms in [1_000u64, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000] {
            clock.advance_ms(step_ms);
            tokio::time::advance(Duration::from_millis(step_ms)).await;
            tokio::task::yield_now().await;
        }

        let recovered = inbox
            .wait_for_op("seed-sess-1", "op-60s-outage", |op| {
                op.items.first().is_some_and(|it| it.input_durable)
            })
            .await;
        assert_eq!(recovered.state, OperationState::Active);
        remote_handle
            .wait_for_observer_count(&mut observer_rx, &sid, 1)
            .await;
        assert_eq!(remote_handle.observer_count(&sid), 1);
        assert_eq!(
            remote_hub
                .read_loro_session_history_entries(&ws, &sid)
                .unwrap()
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str) == Some(tid.as_str()))
                .count(),
            1,
            "turn must be delivered once after >60s outage"
        );
        assert_eq!(launches.load(Ordering::SeqCst), 0);
    }

    // 2. Permanent 5xx past deadline settles TimedOut and releases any held observer.
    {
        let cp = RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        };
        let (runtime, _, remote_hub, remote_handle, inbox, _, clock) =
            setup_remote_env_with_clock(cp, true, false).await;
        *remote_handle
            .fail_doc_push_remaining
            .lock()
            .expect("fail_doc_push_remaining") = 100;

        let mut req = make_create_req(
            "op-deadline-exp",
            Some("machine-remote"),
            Some("remote-proj-1"),
        );
        req.deadline_seconds = Some(json!(90));
        let created = extract_json_payload(
            runtime
                .execute_async(&principal, AppCommand::McpSessionCreate { req })
                .await
                .unwrap(),
        );
        let sid = created["items"][0]["target"]["sessionId"]
            .as_str()
            .unwrap()
            .to_string();

        let mut observer_rx = remote_handle.subscribe_observer_events();
        for step_ms in [1_000u64, 2_000, 4_000, 8_000, 16_000, 30_000, 35_000] {
            clock.advance_ms(step_ms);
            tokio::time::advance(Duration::from_millis(step_ms)).await;
            tokio::task::yield_now().await;
        }

        let timed_out = inbox
            .wait_for_op("seed-sess-1", "op-deadline-exp", |op| {
                op.state == OperationState::Finished
            })
            .await;
        assert_eq!(timed_out.items[0].status, OperationItemStatus::TimedOut);
        remote_handle
            .wait_for_observer_count(&mut observer_rx, &sid, 0)
            .await;
        assert_eq!(remote_handle.observer_count(&sid), 0);
        assert!(
            remote_hub
                .read_loro_session_history_entries(&ws, &sid)
                .unwrap_or_default()
                .is_empty()
        );
    }
}

#[tokio::test(start_paused = true)]
async fn remote_dispatch_long_turn_over_120s_auto_settles_receipt_multi_op_and_shutdown() {
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    let cp = RemoteTestControlPlane {
        auth_user: Some("user-1".to_string()),
        denied_machines: BTreeSet::new(),
        denied_projects: BTreeSet::new(),
        fail_kind: None,
    };
    let (runtime, _, remote_hub, remote_handle, inbox, launches, clock) =
        setup_remote_env_with_clock(cp, true, false).await;

    // 1. Dispatch turn 1 + queued turn 2 on SAME remote session -> holds 2 observer refs.
    let op1 = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-long-1",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let sid = op1["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let tid1 = op1["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(remote_handle.observer_count(&sid), 1);

    let op2 = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-long-2", &sid, "Queued turn 2"),
                },
            )
            .await
            .unwrap(),
    );
    let tid2 = op2["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        remote_handle.observer_count(&sid),
        2,
        "two active operations on same session must hold 2 observer refs"
    );

    // 2. Advance 180s (>120s transient lease) with zero lody_operation polling; both refs held.
    for _ in 0..6 {
        clock.advance_ms(30_000);
        tokio::time::advance(Duration::from_millis(30_000)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(
        remote_handle.observer_count(&sid),
        2,
        "observers must survive past 120s while delegated operations are Active"
    );

    // 3. Remote completes turn 1 after >120s (`finished: true`); SSE room update settles op1,
    //    writes completion receipt, and decrements observer refcount 2 -> 1 (keeping op2 live!).
    complete_remote_assistant_turn(
        &remote_hub,
        &ws,
        &sid,
        "asst-long-1",
        &tid1,
        "Done after 3 minutes",
        "2026-12-13T10:03:00.000Z",
    );
    remote_handle
        .sync_room_from_remote(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        )
        .expect("deliver turn 1 SSE delta");
    let mut observer_rx = remote_handle.subscribe_observer_events();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    let settled1 = inbox
        .wait_for_op("seed-sess-1", "op-long-1", |op| {
            op.state == OperationState::Finished
        })
        .await;
    assert_eq!(settled1.items[0].status, OperationItemStatus::Succeeded);
    assert!(
        inbox.has_receipt("seed-sess-1", "op-long-1"),
        "remote completion without polling must emit inbox receipt automatically"
    );
    remote_handle
        .wait_for_observer_count(&mut observer_rx, &sid, 1)
        .await;
    assert_eq!(
        remote_handle.observer_count(&sid),
        1,
        "settling op1 must decrement refcount from 2 to 1 while op2 remains Active"
    );

    // 4. Remote completes turn 2 -> receipt emitted and final observer ref released (1 -> 0).
    complete_remote_assistant_turn(
        &remote_hub,
        &ws,
        &sid,
        "asst-long-2",
        &tid2,
        "Turn 2 complete",
        "2026-12-13T10:03:30.000Z",
    );
    remote_handle
        .sync_room_from_remote(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        )
        .expect("deliver turn 2 SSE delta");
    let mut observer_rx = remote_handle.subscribe_observer_events();
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    let settled2 = inbox
        .wait_for_op("seed-sess-1", "op-long-2", |op| {
            op.state == OperationState::Finished
        })
        .await;
    assert_eq!(settled2.items[0].status, OperationItemStatus::Succeeded);
    assert!(inbox.has_receipt("seed-sess-1", "op-long-2"));
    remote_handle
        .wait_for_observer_count(&mut observer_rx, &sid, 0)
        .await;
    assert_eq!(
        remote_handle.observer_count(&sid),
        0,
        "final completed operation must release session observer back to 0"
    );

    // 5. Process shutdown releases any remaining held remote observer.
    let op3 = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-shutdown-rel",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let sid3 = op3["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(remote_handle.observer_count(&sid3), 1);
    runtime.shutdown().await;
    assert_eq!(
        remote_handle.observer_count(&sid3),
        0,
        "process shutdown must release all held remote observers"
    );
    assert_eq!(launches.load(Ordering::SeqCst), 0);
}

struct DynamicControlPlaneSlot {
    deny_machine_access: AtomicBool,
    cp: Mutex<RemoteTestControlPlane>,
    profile: BackendProfile,
    auth_checks_tx: tokio::sync::watch::Sender<u64>,
    delegated_checks_tx: tokio::sync::watch::Sender<u64>,
}

impl DynamicControlPlaneSlot {
    fn new(cp: RemoteTestControlPlane) -> Arc<Self> {
        let profile = RemoteTestBackend::new(RemoteTestControlPlane {
            auth_user: None,
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        })
        .profile;
        let (auth_checks_tx, _) = tokio::sync::watch::channel(0u64);
        let (delegated_checks_tx, _) = tokio::sync::watch::channel(0u64);
        Arc::new(Self {
            cp: Mutex::new(cp),
            deny_machine_access: AtomicBool::new(false),
            profile,
            auth_checks_tx,
            delegated_checks_tx,
        })
    }

    fn subscribe_auth_checks(&self) -> tokio::sync::watch::Receiver<u64> {
        self.auth_checks_tx.subscribe()
    }

    fn subscribe_delegated_checks(&self) -> tokio::sync::watch::Receiver<u64> {
        self.delegated_checks_tx.subscribe()
    }

    async fn wait_for_auth_checks_since(
        &self,
        rx: &mut tokio::sync::watch::Receiver<u64>,
        min_count: u64,
    ) {
        let probe = rx.clone();
        wait_watch_until(
            rx,
            || *probe.borrow() >= min_count,
            Duration::from_secs(5),
            "control plane authenticated_user_id revalidation",
        )
        .await;
    }

    async fn wait_for_delegated_checks_since(
        &self,
        rx: &mut tokio::sync::watch::Receiver<u64>,
        min_count: u64,
    ) {
        let probe = rx.clone();
        wait_watch_until(
            rx,
            || *probe.borrow() >= min_count,
            Duration::from_secs(5),
            "control plane verify_delegated_machine_access revalidation",
        )
        .await;
    }
}

struct DynamicControlPlanePort(Arc<DynamicControlPlaneSlot>);

impl ControlPlanePort for DynamicControlPlanePort {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        if self.0.deny_machine_access.load(Ordering::SeqCst) {
            return Ok(MachineAccessDecision::Denied {
                reason: "denied".to_owned(),
            });
        }
        self.verify_delegated_machine_access(check)
    }

    fn verify_delegated_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        let out = self
            .0
            .cp
            .lock()
            .expect("dynamic cp")
            .verify_delegated_machine_access(check);
        self.0
            .delegated_checks_tx
            .send_modify(|n| *n = n.wrapping_add(1));
        out
    }

    fn register_machine(&self, ws: &WorkspaceId, mid: &MachineId) -> PortResult<()> {
        self.0
            .cp
            .lock()
            .expect("dynamic cp")
            .register_machine(ws, mid)
    }

    fn mint_streams_sync_token(&self, ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        self.0
            .cp
            .lock()
            .expect("dynamic cp")
            .mint_streams_sync_token(ws)
    }

    fn verify_session_history_read(
        &self,
        ws: &WorkspaceId,
        mid: &MachineId,
        sid: &SessionId,
        uid: &str,
    ) -> PortResult<bool> {
        self.0
            .cp
            .lock()
            .expect("dynamic cp")
            .verify_session_history_read(ws, mid, sid, uid)
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        self.0
            .cp
            .lock()
            .expect("dynamic cp")
            .has_authenticated_session()
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        let out = self
            .0
            .cp
            .lock()
            .expect("dynamic cp")
            .authenticated_user_id();
        self.0
            .auth_checks_tx
            .send_modify(|n| *n = n.wrapping_add(1));
        out
    }
}

struct DynamicRemoteBackend {
    slot: Arc<DynamicControlPlaneSlot>,
    cp_adapter: DynamicControlPlanePort,
}

impl DynamicRemoteBackend {
    fn new(slot: Arc<DynamicControlPlaneSlot>) -> Self {
        Self {
            cp_adapter: DynamicControlPlanePort(Arc::clone(&slot)),
            slot,
        }
    }
}

impl BackendPort for DynamicRemoteBackend {
    fn profile(&self) -> &BackendProfile {
        &self.slot.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.cp_adapter
    }
}

async fn setup_dynamic_remote_env(
    cp: RemoteTestControlPlane,
) -> (
    DaemonRuntime,
    Arc<DynamicControlPlaneSlot>,
    Arc<LoroEngineHub>,
    Arc<LoroEngineHub>,
    Arc<BridgedRemoteSyncHandle>,
    Arc<InMemoryOperationInbox>,
    Arc<AtomicUsize>,
    Arc<VirtualClock>,
) {
    let slot = DynamicControlPlaneSlot::new(cp);
    let backend: Arc<dyn BackendPort> = Arc::new(DynamicRemoteBackend::new(Arc::clone(&slot)));
    let (runtime, caller_hub, remote_hub, remote_handle, inbox, launches, clock) =
        setup_remote_env_with_backend(Some(backend), false).await;
    (
        runtime,
        slot,
        caller_hub,
        remote_hub,
        remote_handle,
        inbox,
        launches,
        clock,
    )
}

#[tokio::test(start_paused = true)]
async fn remote_connection_rebuild_revalidates_and_resumes_observer_past_120s() {
    let (runtime, cp_slot, _caller_hub, remote_hub, remote_handle, inbox, launches, clock) =
        setup_dynamic_remote_env(RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        })
        .await;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    let accepted = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-rebuild-1",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .expect("accepted"),
    );
    let sid = accepted["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let tid = accepted["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    assert_eq!(remote_handle.observer_count(&sid), 1);
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(1)
    );

    // Revoke auth and simulate remove_workspace clearing active link + session watchers.
    cp_slot.cp.lock().expect("cp").auth_user = None;
    remote_handle.simulate_workspace_teardown();
    assert_eq!(remote_handle.observer_count(&sid), 0);
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Inactive
    );

    // Re-authenticate with the owning account and rebuild workspace link -> Meta room change triggers revalidation + rebuild.
    cp_slot.cp.lock().expect("cp").auth_user = Some("user-1".to_string());
    remote_handle.simulate_workspace_rebuild();
    let mut observer_rx = remote_handle.subscribe_observer_events();
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    remote_handle
        .wait_for_observer_state(
            &mut observer_rx,
            &ws.0,
            &sid,
            1,
            RoomObserverGeneration::Active(2),
        )
        .await;
    assert_eq!(
        remote_handle.observer_count(&sid),
        1,
        "valid re-auth + Meta rebuild must re-acquire observer on new link generation"
    );
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(2)
    );

    // Advance virtual clock beyond 120s without polling: rebuilt observer stays retained and receives completion receipt.
    clock.advance_ms(180_000);
    tokio::time::advance(Duration::from_secs(180)).await;
    tokio::task::yield_now().await;
    assert_eq!(remote_handle.observer_count(&sid), 1);
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(2)
    );

    complete_remote_assistant_turn(
        &remote_hub,
        &ws,
        &sid,
        "asst-rebuild-1",
        &tid,
        "Completed after link rebuild",
        "2026-12-13T10:03:00.000Z",
    );
    remote_handle
        .sync_room_from_remote(&ws, &room)
        .expect("deliver remote completion");
    let mut observer_rx = remote_handle.subscribe_observer_events();
    runtime.notify_data_plane_room_changed(&ws, &room);

    let settled = inbox
        .wait_for_op("seed-sess-1", "op-rebuild-1", |op| {
            op.state == OperationState::Finished
        })
        .await;
    assert_eq!(settled.items[0].status, OperationItemStatus::Succeeded);
    assert!(inbox.has_receipt("seed-sess-1", "op-rebuild-1"));
    remote_handle
        .wait_for_observer_count(&mut observer_rx, &sid, 0)
        .await;
    assert_eq!(remote_handle.observer_count(&sid), 0);
    assert_eq!(launches.load(Ordering::SeqCst), 0);
}

#[tokio::test(start_paused = true)]
async fn remote_connection_rebuild_refuses_resubscribe_when_revoked_or_cross_account() {
    let (runtime, cp_slot, _caller_hub, _remote_hub, remote_handle, _inbox, _launches, _clock) =
        setup_dynamic_remote_env(RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        })
        .await;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    // 1. Revoked machine permission must refuse re-subscribing after link rebuild.
    let op1 = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-revoked-rebuild",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .expect("op1 accepted"),
    );
    let sid1 = op1["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let room1 = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid1}"),
    };
    assert_eq!(remote_handle.observer_count(&sid1), 1);

    remote_handle.simulate_workspace_teardown();
    cp_slot
        .cp
        .lock()
        .expect("cp")
        .denied_machines
        .insert("machine-remote".to_string());
    remote_handle.simulate_workspace_rebuild();
    let mut delegated_rx = cp_slot.subscribe_delegated_checks();
    let expected_delegated = *delegated_rx.borrow_and_update() + 1;
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    cp_slot
        .wait_for_delegated_checks_since(&mut delegated_rx, expected_delegated)
        .await;
    tokio::time::advance(Duration::from_secs(5)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        remote_handle.observer_count(&sid1),
        0,
        "revoked machine permission must never re-acquire observer on rebuild"
    );
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room1),
        RoomObserverGeneration::Inactive
    );

    // 2. Restore machine access, create op2, then switch account -> must refuse cross-account re-subscribe.
    cp_slot.cp.lock().expect("cp").denied_machines.clear();
    let op2 = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-account-switch",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .expect("op2 accepted"),
    );
    let sid2 = op2["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let room2 = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid2}"),
    };
    assert_eq!(remote_handle.observer_count(&sid2), 1);

    remote_handle.simulate_workspace_teardown();
    cp_slot.cp.lock().expect("cp").auth_user = Some("user-other".to_string());
    remote_handle.simulate_workspace_rebuild();
    let mut auth_rx = cp_slot.subscribe_auth_checks();
    let expected_auth = *auth_rx.borrow_and_update() + 1;
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    cp_slot
        .wait_for_auth_checks_since(&mut auth_rx, expected_auth)
        .await;
    tokio::time::advance(Duration::from_secs(5)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        remote_handle.observer_count(&sid2),
        0,
        "account switch must never re-subscribe another user's delegated session"
    );
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room2),
        RoomObserverGeneration::Inactive
    );
}

#[tokio::test(start_paused = true)]
async fn stale_handle_release_after_rebuild_never_drops_new_subscription() {
    let (runtime, _cp_slot, caller_hub, remote_hub, remote_handle, _inbox, _launches, clock) =
        setup_dynamic_remote_env(RemoteTestControlPlane {
            auth_user: Some("user-1".to_string()),
            denied_machines: BTreeSet::new(),
            denied_projects: BTreeSet::new(),
            fail_kind: None,
        })
        .await;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    let mut req1 = make_create_req(
        "op-stale-release",
        Some("machine-remote"),
        Some("remote-proj-1"),
    );
    req1.deadline_seconds = Some(json!(60));
    let accepted = extract_json_payload(
        runtime
            .execute_async(&principal, AppCommand::McpSessionCreate { req: req1 })
            .await
            .expect("accepted"),
    );
    let sid = accepted["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(1)
    );

    // Rebuild link (generation 2) and retain a fresh subscriber on the new link BEFORE old hold expires.
    remote_handle.simulate_workspace_teardown();
    remote_handle.simulate_workspace_rebuild();
    remote_handle.retain_room_observer(&ws.0, room.clone());
    assert_eq!(remote_handle.observer_count(&sid), 1);
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(2)
    );

    // Advance past deadline and reconcile via official McpOperationGet so gen-1 hold expires & cleans up;
    // gen-2's active observer must remain untouched.
    clock.advance_ms(65_000);
    let expired1 = extract_json_payload(
        runtime
            .query_async(
                &principal,
                AppQuery::McpOperationGet {
                    req: McpOperationGetRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("seed-sess-1".to_string()),
                        operation_id: "op-stale-release".to_string(),
                    },
                },
            )
            .await
            .expect("query expired op1"),
    );
    assert_eq!(expired1["state"], json!("finished"));
    assert_eq!(
        remote_handle.observer_count(&sid),
        1,
        "stale gen-1 release must not decrement gen-2 subscription"
    );
    assert_eq!(
        remote_handle.room_observer_generation(&ws.0, &room),
        RoomObserverGeneration::Active(2)
    );

    // Same guarantee when push sink handle itself is swapped out.
    let mut req2 = make_create_req(
        "op-sink-swap",
        Some("machine-remote"),
        Some("remote-proj-1"),
    );
    req2.deadline_seconds = Some(json!(60));
    let op2 = extract_json_payload(
        runtime
            .execute_async(&principal, AppCommand::McpSessionCreate { req: req2 })
            .await
            .expect("op2 accepted"),
    );
    let sid2 = op2["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let room2 = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid2}"),
    };
    let sink2 = Arc::new(BridgedRemoteSyncHandle::new(caller_hub, remote_hub));
    sink2.retain_room_observer(&ws.0, room2.clone());
    runtime.set_data_plane_push_sink(Arc::clone(&sink2) as Arc<dyn DataPlanePushSink>);

    clock.advance_ms(65_000);
    let expired2 = extract_json_payload(
        runtime
            .query_async(
                &principal,
                AppQuery::McpOperationGet {
                    req: McpOperationGetRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("seed-sess-1".to_string()),
                        operation_id: "op-sink-swap".to_string(),
                    },
                },
            )
            .await
            .expect("query expired op2"),
    );
    assert_eq!(expired2["state"], json!("finished"));
    assert_eq!(
        sink2.observer_count(&sid2),
        1,
        "releasing old sink hold must not decrement new sink's observer"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_roost_create_and_chat_dispatch_sync_watch_and_reconcile() {
    use lody_ports::LoroSessionDocMutation;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let cp = RemoteTestControlPlane {
        auth_user: Some("user-1".to_string()),
        denied_machines: BTreeSet::new(),
        denied_projects: BTreeSet::new(),
        fail_kind: None,
    };
    let (runtime, caller_hub, remote_hub, remote_handle, _inbox, _launches) =
        setup_remote_env(cp, true, false).await;

    // Promote invoking session to Roost; `machine-remote` was registered with `sessionHistory: 5`
    // via `register_local_machine`. Register an older sibling machine `machine-legacy` whose
    // `protocolCapabilities` lacks `sessionHistory >= 5` to verify Loro fallback negotiation.
    caller_hub
        .update_loro_session_meta_fields(
            &ws,
            "seed-sess-1",
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .unwrap();
    remote_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: "machine-legacy".to_string(),
                machine_name: "Legacy Machine".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "linux".to_string(),
            },
        )
        .unwrap();
    remote_hub
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", "machine-machine-legacy", "protocolCapabilities"],
                &json!({ "sessionHistory": 1 }),
            )],
        )
        .unwrap();
    remote_hub
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:machine-legacy", ws.0),
            },
            &[(
                &["agentConfig", "cfg-legacy-1"],
                &json!({
                    "id": "cfg-legacy-1",
                    "machineId": "machine-legacy",
                    "cliType": "claude",
                    "agentType": "claude-code",
                    "name": "Legacy Agent",
                    "enabled": true,
                }),
            )],
        )
        .unwrap();
    remote_handle.set_presence("machine-legacy", RemoteMachinePresence::Online);
    remote_handle.refresh_workspace_meta(&ws.0).unwrap();
    remote_handle
        .ensure_remote_machine_flock_synced(&ws.0, "machine-legacy")
        .unwrap();

    let principal = caller_principal("user-1");

    // 1. Remote create targeting Roost-capable machine negotiates historyBackend="roost"
    //    and writes initial turn to `:sh:` stream synced to remote_hub + Meta.
    let created = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-roost-create-1",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .expect("remote roost create"),
    );
    assert_eq!(created["state"], json!("active"));
    assert_eq!(created["items"][0]["inputDurable"], json!(true));
    let target_sid = created["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    let create_turn_id = created["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();

    let meta = caller_hub
        .read_session_meta_entry(&ws, &target_sid)
        .unwrap()
        .expect("created roost meta");
    assert_eq!(meta.history_backend.as_deref(), Some("roost"));
    let remote_entries_after_create = remote_hub
        .roost_read_raw_entries(&ws, &target_sid)
        .expect("remote roost entries after create");
    assert_eq!(remote_entries_after_create.len(), 1);
    assert_eq!(remote_entries_after_create[0]["id"], json!(create_turn_id));
    assert_eq!(
        remote_handle.wait_for_roost_observer_count(&target_sid),
        1,
        "remote Roost create must retain RoostStream observer"
    );

    // 2. Older machine without sessionHistory>=5 negotiates fallback "loro".
    let legacy_created = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        agent_config_id: Some("cfg-legacy-1".to_string()),
                        ..make_create_req("op-roost-fallback", Some("machine-legacy"), None)
                    },
                },
            )
            .await
            .expect("remote fallback create"),
    );
    let legacy_sid = legacy_created["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        caller_hub
            .read_session_meta_entry(&ws, &legacy_sid)
            .unwrap()
            .and_then(|m| m.history_backend),
        Some("loro".to_string())
    );

    // 3. Remote Roost assistant reply completes create operation and releases RoostStream observer.
    for mutation in [
        LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-roost-1".to_string(),
            user_turn_id: create_turn_id.clone(),
            timestamp: "2026-01-01T00:00:05.000Z".to_string(),
            started_at: 1_760_000_005_000,
            model_info: None,
        },
        LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-roost-1".to_string(),
            text: "Roost create done".to_string(),
        },
        LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "asst-roost-1".to_string(),
            ended_at: 1_760_000_006_000,
            error_text: None,
        },
    ] {
        remote_hub
            .mutate_loro_session_doc(&ws, &target_sid, true, &mutation)
            .unwrap();
    }
    remote_handle
        .refresh_workspace_meta(&ws.0)
        .expect("sync meta back");
    remote_handle
        .sync_roost_from_remote(&ws, &target_sid)
        .expect("sync roost from remote");
    runtime.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::RoostStream {
            session_id: target_sid.clone(),
        },
    );
    let settled = extract_json_payload(
        runtime
            .query_async(
                &principal,
                AppQuery::McpOperationGet {
                    req: McpOperationGetRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("seed-sess-1".to_string()),
                        operation_id: "op-roost-create-1".to_string(),
                    },
                },
            )
            .await
            .expect("query settled roost create"),
    );
    assert_eq!(settled["state"], json!("finished"));
    assert_eq!(
        settled["completion"]["value"]["items"][0]["output"]["text"],
        json!("Roost create done")
    );
    assert_eq!(
        remote_handle.wait_for_roost_observer_count(&target_sid),
        0,
        "settling remote Roost operation must release RoostStream observer"
    );

    // 4. Remote Roost lody_session_chat dispatches when idle, syncs remote `:sh:` turn,
    //    and settles via remote Roost assistant response.
    let chat_res = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-roost-chat-follow", &target_sid, "follow up roost"),
                },
            )
            .await
            .expect("remote roost chat"),
    );
    assert_eq!(chat_res["state"], json!("active"));
    assert_eq!(chat_res["delivery"], json!("dispatched"));
    let chat_turn_id = chat_res["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();
    let remote_entries_after_chat = remote_hub
        .roost_read_raw_entries(&ws, &target_sid)
        .expect("remote roost entries after chat");
    assert!(remote_entries_after_chat.iter().any(|e| {
        e["id"] == json!(chat_turn_id)
            && e["role"] == json!("user")
            && e["items"][0]["text"] == json!("follow up roost")
    }));
    assert_eq!(
        remote_handle.wait_for_roost_observer_count(&target_sid),
        1,
        "remote Roost chat must retain RoostStream observer"
    );

    // Simulate active remote assistant turn in progress -> busy follow-up enqueues into MQ cleanly.
    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &target_sid,
            true,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst-roost-busy".to_string(),
                user_turn_id: chat_turn_id.clone(),
                timestamp: "2026-01-01T00:01:00.000Z".to_string(),
                started_at: 1_760_000_060_000,
                model_info: None,
            },
        )
        .unwrap();
    let busy_res = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-roost-chat-busy", &target_sid, "queued roost prompt"),
                },
            )
            .await
            .expect("remote roost busy chat"),
    );
    assert_eq!(busy_res["delivery"], json!("queued"));
    let busy_turn_id = busy_res["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();
    let remote_entries_after_busy = remote_hub
        .roost_read_raw_entries(&ws, &target_sid)
        .expect("remote roost entries after busy chat");
    assert!(remote_entries_after_busy.iter().any(|e| {
        e["id"] == json!(busy_turn_id)
            && e["role"] == json!("user")
            && e["items"][0]["text"] == json!("queued roost prompt")
    }));
}

struct CloudWakeTestControlPlane {
    auth_user: Option<String>,
    wake_responses: Mutex<BTreeMap<String, PortResult<CloudMachineWakeDecision>>>,
    default_wake_response: Mutex<PortResult<CloudMachineWakeDecision>>,
    recorded_wakes: Mutex<Vec<CloudMachineWakeRequest>>,
    wake_tx: tokio::sync::watch::Sender<u64>,
}

impl CloudWakeTestControlPlane {
    fn new(auth_user: Option<&str>) -> Arc<Self> {
        let (wake_tx, _) = tokio::sync::watch::channel(0u64);
        Arc::new(Self {
            auth_user: auth_user.map(ToOwned::to_owned),
            wake_responses: Mutex::new(BTreeMap::new()),
            default_wake_response: Mutex::new(Ok(CloudMachineWakeDecision::NotCloudMachine)),
            recorded_wakes: Mutex::new(Vec::new()),
            wake_tx,
        })
    }

    fn set_wake_result(&self, machine_id: &str, res: PortResult<CloudMachineWakeDecision>) {
        self.wake_responses
            .lock()
            .expect("wake_responses")
            .insert(machine_id.to_string(), res);
    }

    fn take_wakes(&self) -> Vec<CloudMachineWakeRequest> {
        std::mem::take(&mut *self.recorded_wakes.lock().expect("recorded_wakes"))
    }

    async fn wait_for_wake_count(&self, min: usize) {
        let mut rx = self.wake_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if self.recorded_wakes.lock().expect("recorded_wakes").len() >= min {
                    return;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .expect("completion wake called for remote cloud requester");
    }
}

impl ControlPlanePort for CloudWakeTestControlPlane {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        self.verify_delegated_machine_access(check)
    }

    fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }

    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "unused"))
    }

    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        Some(self.auth_user.is_some())
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.auth_user.clone().map(UserId))
    }

    fn ensure_cloud_machine_awake(
        &self,
        request: &CloudMachineWakeRequest,
    ) -> PortResult<CloudMachineWakeDecision> {
        self.recorded_wakes
            .lock()
            .expect("recorded_wakes")
            .push(request.clone());
        let res = self
            .wake_responses
            .lock()
            .expect("wake_responses")
            .get(&request.machine_id.0)
            .cloned()
            .unwrap_or_else(|| {
                self.default_wake_response
                    .lock()
                    .expect("default_wake_response")
                    .clone()
            });
        self.wake_tx.send_modify(|n| *n = n.wrapping_add(1));
        res
    }
}

struct CloudWakeTestBackend {
    profile: BackendProfile,
    cp: Arc<CloudWakeTestControlPlane>,
}

impl CloudWakeTestBackend {
    fn new(cp: Arc<CloudWakeTestControlPlane>) -> Self {
        Self {
            profile: BackendProfile {
                profile_id: ProfileId("prof-cloud-wake-test".to_string()),
                server_origin: "https://example.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-cloud-wake-test".to_string(),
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
            cp,
        }
    }
}

impl BackendPort for CloudWakeTestBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        self.cp.as_ref()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_dispatch_wakes_offline_and_guards_online_cloud_machines() {
    let cp = CloudWakeTestControlPlane::new(Some("user-1"));
    let backend: Arc<dyn BackendPort> = Arc::new(CloudWakeTestBackend::new(Arc::clone(&cp)));
    let (runtime, caller_hub, remote_hub, remote_handle, _inbox, _launches, _clock) =
        setup_remote_env_with_backend(Some(backend), false).await;
    let ws = WorkspaceId("ws-remote-1".to_string());
    let principal = caller_principal("user-1");

    let wakeable_decision = CloudMachineWakeDecision::CloudMachine {
        wakeable: true,
        wake_scheduled: true,
        lifecycle_state: "waking".to_string(),
        power_state: "starting".to_string(),
    };

    // (a) Offline wakeable Cloud Machine succeeds on remote create + chat instead of MACHINE_OFFLINE.
    caller_hub
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", "machine-machine-remote", "hostType"],
                &json!("cloud"),
            )],
        )
        .expect("mark machine-remote as cloud");
    remote_handle.set_presence("machine-remote", RemoteMachinePresence::Offline);
    cp.set_wake_result("machine-remote", Ok(wakeable_decision.clone()));

    let cloud_create = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req(
                        "op-cloud-create",
                        Some("machine-remote"),
                        Some("remote-proj-1"),
                    ),
                },
            )
            .await
            .expect("offline wakeable cloud machine create"),
    );
    assert_eq!(cloud_create["state"], json!("active"));
    let cloud_sid = cloud_create["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("cloud session id")
        .to_string();
    let wakes = cp.take_wakes();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0].machine_id.0, "machine-remote");
    assert_eq!(
        wakes[0].requester_user_id,
        Some(UserId("user-1".to_string()))
    );
    assert_eq!(
        wakes[0].local_project_id,
        Some(LocalProjectId("remote-proj-1".to_string()))
    );
    assert!(wakes[0].caller_observed_offline);

    let cloud_chat = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-cloud-chat", &cloud_sid, "wake and continue"),
                },
            )
            .await
            .expect("offline wakeable cloud machine chat"),
    );
    assert_eq!(cloud_chat["state"], json!("active"));
    let chat_wakes = cp.take_wakes();
    assert_eq!(chat_wakes.len(), 1);
    assert!(chat_wakes[0].caller_observed_offline);

    // Offline machine with missing hostType also probes wake and succeeds when wakeable.
    for hub in [&caller_hub, &remote_hub] {
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "machine-machine-no-host"], &json!(true)),
                (
                    &["m", "machine-machine-no-host", "id"],
                    &json!("machine-no-host"),
                ),
                (
                    &["m", "machine-machine-no-host", "name"],
                    &json!("No HostType"),
                ),
                (
                    &["m", "machine-machine-no-host", "ownerUserId"],
                    &json!("user-1"),
                ),
            ],
        )
        .expect("seed machine without hostType");
    }
    remote_hub
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:machine-no-host", ws.0),
            },
            &[(
                &["agentConfig", "cfg-no-host"],
                &json!({
                    "id": "cfg-no-host",
                    "name": "Agent",
                    "machineId": "machine-no-host",
                    "cliType": "custom",
                    "agentType": "custom",
                    "enabled": true,
                }),
            )],
        )
        .expect("seed cfg-no-host");
    remote_handle.set_presence("machine-no-host", RemoteMachinePresence::Offline);
    cp.set_wake_result("machine-no-host", Ok(wakeable_decision));
    let no_host_create = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        agent_config_id: Some("cfg-no-host".to_string()),
                        ..make_create_req("op-no-host-create", Some("machine-no-host"), None)
                    },
                },
            )
            .await
            .expect("offline missing hostType cloud machine create"),
    );
    assert_eq!(no_host_create["state"], json!("active"));
    assert_eq!(cp.take_wakes().len(), 1);

    // (g) lody_session_status_many & lody_session_cancel on offline Cloud Machine do NOT wake.
    let status_res = runtime
        .query_async(
            &principal,
            AppQuery::McpGetSessionStatuses {
                workspace_id: ws.clone(),
                session_ids: vec![cloud_sid.clone()],
            },
        )
        .await
        .expect("status_many cloud offline");
    let AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
        payload: status_json,
    }) = status_res
    else {
        panic!("expected McpSessionRead Json");
    };
    assert_eq!(
        status_json["items"][0]["value"]["machine"]["state"],
        json!("offline")
    );
    assert_eq!(
        status_json["items"][0]["value"]["actions"]["chat"],
        json!("allowed")
    );
    assert!(cp.take_wakes().is_empty());

    let cancel_res = runtime
        .execute_async(
            &principal,
            AppCommand::McpCancelSession {
                workspace_id: ws.clone(),
                invoking_session_id: Some(SessionId("seed-sess-1".to_string())),
                session_id: cloud_sid.clone(),
                turn_id: None,
                subagent_task_id: None,
            },
        )
        .await
        .expect("cancel remote cloud session");
    assert!(matches!(
        cancel_res,
        AppResponse::McpSessionCancel(lody_app::McpSessionCancelOutcome::Json { .. })
    ));
    assert!(cp.take_wakes().is_empty());

    // (e) Batch create targeting same offline Cloud Machine deduplicates wake calls.
    let mut batch_req = make_create_req("op-cloud-batch", None, None);
    batch_req.prompt = None;
    batch_req.work_context = None;
    batch_req.agent_config_id = None;
    batch_req.use_current_session_as_parent = None;
    batch_req.defaults = Some(json!({
        "machineId": "machine-remote",
        "agentConfigId": "cfg-remote-1",
        "workContext": { "kind": "chat" },
        "useCurrentSessionAsParent": false,
    }));
    batch_req.items = Some(json!([
        { "label": "b1", "prompt": "Task one" },
        { "label": "b2", "prompt": "Task two" },
    ]));
    let batch_res = extract_json_payload(
        runtime
            .execute_async(&principal, AppCommand::McpSessionCreate { req: batch_req })
            .await
            .expect("batch create offline cloud"),
    );
    assert_eq!(batch_res["state"], json!("active"));
    assert_eq!(cp.take_wakes().len(), 1);

    // (b) Non-wakeable Cloud Machine, NotCloudMachine, transient error, and personal hostType="user".
    cp.set_wake_result(
        "machine-remote",
        Ok(CloudMachineWakeDecision::CloudMachine {
            wakeable: false,
            wake_scheduled: false,
            lifecycle_state: "stopped".to_string(),
            power_state: "stopped".to_string(),
        }),
    );
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req("op-cloud-not-wakeable", Some("machine-remote"), None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "MACHINE_OFFLINE");
    assert!(retryable);
    assert_eq!(cp.take_wakes().len(), 1);

    cp.set_wake_result(
        "machine-remote",
        Ok(CloudMachineWakeDecision::NotCloudMachine),
    );
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-cloud-not-cloud", &cloud_sid, "hi"),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "MACHINE_OFFLINE");
    assert!(retryable);
    assert_eq!(cp.take_wakes().len(), 1);

    cp.set_wake_result(
        "machine-remote",
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "control plane temporarily unavailable",
        )),
    );
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req("op-cloud-transient", Some("machine-remote"), None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "MACHINE_ACCESS_UNAVAILABLE");
    assert!(retryable);
    assert_eq!(cp.take_wakes().len(), 1);

    // (d) Forbidden wake response maps to SESSION_PERMISSION_DENIED (non-retryable) when offline.
    cp.set_wake_result(
        "machine-remote",
        Err(PortError::new(PortErrorKind::Forbidden, "not authorized")),
    );
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req("op-cloud-forbidden-off", Some("machine-remote"), None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "SESSION_PERMISSION_DENIED");
    assert!(!retryable);
    assert_eq!(cp.take_wakes().len(), 1);

    // (c) & (d) Online Cloud Machine STILL triggers wake guard (`caller_observed_offline: false`),
    // continues on transient error, and rejects Forbidden.
    remote_handle.set_presence("machine-remote", RemoteMachinePresence::Online);
    cp.set_wake_result(
        "machine-remote",
        Err(PortError::new(PortErrorKind::Unavailable, "transient")),
    );
    let online_transient = extract_json_payload(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req("op-cloud-online-transient", Some("machine-remote"), None),
                },
            )
            .await
            .expect("online cloud machine transient wake continues"),
    );
    assert_eq!(online_transient["state"], json!("active"));
    let guard_wakes = cp.take_wakes();
    assert_eq!(guard_wakes.len(), 1);
    assert!(!guard_wakes[0].caller_observed_offline);

    cp.set_wake_result(
        "machine-remote",
        Err(PortError::new(PortErrorKind::Forbidden, "forbidden")),
    );
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat_req("op-cloud-forbidden-on", &cloud_sid, "blocked"),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "SESSION_PERMISSION_DENIED");
    assert!(!retryable);
    assert_eq!(cp.take_wakes().len(), 1);

    // (b) & (g) Offline personal (`hostType = "user"`) returns MACHINE_OFFLINE with 0 wake calls,
    // and status_many marks chat temporarily_blocked.
    caller_hub
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["m", "machine-machine-remote", "hostType"], &json!("user"))],
        )
        .expect("mark machine-remote as user");
    remote_handle.set_presence("machine-remote", RemoteMachinePresence::Offline);
    let (code, retryable) = extract_err_code(
        runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_create_req("op-personal-offline", Some("machine-remote"), None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(code, "MACHINE_OFFLINE");
    assert!(retryable);
    assert!(cp.take_wakes().is_empty());

    let personal_status = runtime
        .query_async(
            &principal,
            AppQuery::McpGetSessionStatuses {
                workspace_id: ws.clone(),
                session_ids: vec![cloud_sid],
            },
        )
        .await
        .expect("status_many personal offline");
    let AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
        payload: personal_json,
    }) = personal_status
    else {
        panic!("expected McpSessionRead Json");
    };
    assert_eq!(
        personal_json["items"][0]["value"]["actions"]["chat"],
        json!("temporarily_blocked")
    );
    assert_eq!(
        personal_json["items"][0]["value"]["actions"]["reason"]["code"],
        json!("MACHINE_OFFLINE")
    );
    assert!(cp.take_wakes().is_empty());
}

struct SettleSignalInbox {
    inner: MemoryInbox,
    settled_turns: Mutex<Vec<String>>,
    settle_tx: tokio::sync::watch::Sender<u64>,
}

impl SettleSignalInbox {
    fn new() -> Arc<Self> {
        let (settle_tx, _) = tokio::sync::watch::channel(0u64);
        Arc::new(Self {
            inner: MemoryInbox::default(),
            settled_turns: Mutex::new(Vec::new()),
            settle_tx,
        })
    }

    async fn wait_for_settled_turn(&self, turn_id: &str) {
        let mut rx = self.settle_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if self
                    .settled_turns
                    .lock()
                    .expect("settled_turns")
                    .iter()
                    .any(|id| id == turn_id)
                {
                    return;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .expect("turn settlement hook fired");
    }
}

impl InboxStorePort for SettleSignalInbox {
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
    fn settle_operation_by_target(
        &self,
        _target_session_id: &str,
        user_turn_id: &str,
        _status: OperationItemStatus,
        _assistant_turn_id: Option<&str>,
        _output_text: Option<&str>,
        _error: Option<&OperationItemError>,
        _skip_receipt: bool,
        _now_ms: i64,
    ) -> PortResult<Vec<lody_ports::SettledOperationNotice>> {
        self.settled_turns
            .lock()
            .expect("settled_turns")
            .push(user_turn_id.to_string());
        self.settle_tx.send_modify(|n| *n = n.wrapping_add(1));
        Ok(Vec::new())
    }
}

struct CompletingWakeTestAcpSession {
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for CompletingWakeTestAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-completing-wake-test"
    }
    fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
        let sink = Arc::clone(&self.sink);
        drop(tokio::spawn(async move {
            sink.on_acp_event(AcpInboundEvent::MessageChunk {
                text: "completed".to_string(),
            });
            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        }));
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

struct CompletingWakeTestAcpLauncher;

impl AcpLauncherPort for CompletingWakeTestAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(CompletingWakeTestAcpSession { sink }))
    }
}

struct OfflineRequesterPresenceHandle;

impl DataPlanePushSink for OfflineRequesterPresenceHandle {
    fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}
    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }
}

impl RemoteSyncHandle for OfflineRequesterPresenceHandle {
    fn shutdown(&self) {}
    fn machine_presence(&self, _workspace_id: &str, machine_id: &str) -> RemoteMachinePresence {
        match machine_id {
            "machine-req-cloud" | "machine-req-user" => RemoteMachinePresence::Offline,
            _ => RemoteMachinePresence::Unknown,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delegated_turn_completion_wakes_remote_cloud_requester_only_for_non_standalone() {
    let exec_mid = MachineId("machine-exec".to_string());
    let ws = WorkspaceId("ws-completion-wake".to_string());
    let hub = LoroEngineHub::in_memory(exec_mid.clone());
    let cp = CloudWakeTestControlPlane::new(Some("user-1"));
    cp.set_wake_result(
        "machine-req-cloud",
        Ok(CloudMachineWakeDecision::CloudMachine {
            wakeable: true,
            wake_scheduled: true,
            lifecycle_state: "waking".to_string(),
            power_state: "starting".to_string(),
        }),
    );
    let backend: Arc<dyn BackendPort> = Arc::new(CloudWakeTestBackend::new(Arc::clone(&cp)));
    let inbox = SettleSignalInbox::new();
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: exec_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(exec_mid)),
            default_cwd: PathBuf::from("/tmp/lody-completion-wake-test"),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(MemoryHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(CallerLocalProjects(Vec::new())),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(RecordingDiff::default()),
            artifacts: Arc::new(StubRemoteArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(CompletingWakeTestAcpLauncher),
            pty: Arc::new(lody_ports::UnavailablePtyPort),
            worktree: Arc::new(RecordingWorktree::default()),
            backend: Some(backend),
            clock: Arc::new(VirtualClock::new(1_770_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(20),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.set_remote_sync_handle(Arc::new(OfflineRequesterPresenceHandle));

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "machine-machine-exec"], &json!(true)),
            (&["m", "machine-machine-exec", "id"], &json!("machine-exec")),
            (&["m", "machine-machine-exec", "hostType"], &json!("user")),
            (&["e", "machine-machine-req-cloud"], &json!(true)),
            (
                &["m", "machine-machine-req-cloud", "id"],
                &json!("machine-req-cloud"),
            ),
            (
                &["m", "machine-machine-req-cloud", "hostType"],
                &json!("cloud"),
            ),
            (&["e", "machine-machine-req-user"], &json!(true)),
            (
                &["m", "machine-machine-req-user", "id"],
                &json!("machine-req-user"),
            ),
            (
                &["m", "machine-machine-req-user", "hostType"],
                &json!("user"),
            ),
        ],
    )
    .expect("seed machines");

    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:machine-exec", ws.0),
        },
        &[(
            &["agentConfig", "cfg-local"],
            &json!({
                "id": "cfg-local",
                "name": "Local Completing Agent",
                "machineId": "machine-exec",
                "cliType": "custom",
                "agentType": "custom",
                "enabled": true,
            }),
        )],
    )
    .expect("seed local agentConfig");

    for (req_sid, req_mid) in [
        ("sess-req-cloud", "machine-req-cloud"),
        ("sess-req-user", "machine-req-user"),
    ] {
        let mut meta = BTreeMap::new();
        meta.insert("id".to_string(), json!(req_sid));
        meta.insert("machineId".to_string(), json!(req_mid));
        meta.insert("userId".to_string(), json!("user-1"));
        hub.create_loro_session_meta(&ws, req_sid, &meta)
            .expect("seed requester session");
    }

    let seed_delegated_turn = |exec_sid: &str, turn_id: &str, req_sid: &str, standalone: bool| {
        let mut meta = BTreeMap::new();
        meta.insert("id".to_string(), json!(exec_sid));
        meta.insert("machineId".to_string(), json!("machine-exec"));
        meta.insert("userId".to_string(), json!("user-1"));
        meta.insert("cliType".to_string(), json!("custom"));
        meta.insert("agentType".to_string(), json!("custom"));
        meta.insert("agentConfigId".to_string(), json!("cfg-local"));
        meta.insert("latestUserMsgId".to_string(), json!(turn_id));
        meta.insert("status".to_string(), json!({ "type": "idle" }));
        hub.create_loro_session_meta(&ws, exec_sid, &meta)
            .expect("seed exec session");

        let mut cfg = serde_json::Map::from_iter([
            ("prompt".to_string(), json!("run delegated")),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("custom")),
            ("agentConfigId".to_string(), json!("cfg-local")),
        ]);
        if standalone {
            cfg.insert("_lodyStandaloneCreate".to_string(), json!(true));
        }
        hub.mutate_loro_session_doc(
            &ws,
            exec_sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: turn_id.to_string(),
                user_id: "user-1".to_string(),
                author: Some(json!({
                    "v": 1,
                    "kind": "agent",
                    "sessionId": req_sid,
                    "turnId": "t-parent",
                })),
                status: "pending".to_string(),
                text: "run delegated".to_string(),
                items: Some(vec![json!({ "type": "text", "text": "run delegated" })]),
                input_config: Value::Object(cfg),
                timestamp: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .expect("append delegated turn");
    };

    // 1. Standalone cloud-requested turn settles without waking requester.
    seed_delegated_turn(
        "sess-exec-standalone",
        "turn-standalone",
        "sess-req-cloud",
        true,
    );
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    inbox.wait_for_settled_turn("turn-standalone").await;
    assert!(cp.take_wakes().is_empty());

    // 2. Non-standalone personal-machine-requested turn settles without waking requester.
    seed_delegated_turn("sess-exec-user", "turn-user-req", "sess-req-user", false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    inbox.wait_for_settled_turn("turn-user-req").await;
    assert!(cp.take_wakes().is_empty());

    // 3. Non-standalone Cloud-Machine-requested turn settles and fires best-effort wake.
    seed_delegated_turn("sess-exec-cloud", "turn-cloud-req", "sess-req-cloud", false);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    inbox.wait_for_settled_turn("turn-cloud-req").await;
    cp.wait_for_wake_count(1).await;
    let wakes = cp.take_wakes();
    assert_eq!(wakes.len(), 1);
    assert_eq!(wakes[0].machine_id.0, "machine-req-cloud");
    assert_eq!(
        wakes[0].requester_user_id,
        Some(UserId("user-1".to_string()))
    );
    assert!(wakes[0].caller_observed_offline);
}

#[path = "mcp_remote_dispatch/interrupt.rs"]
mod interrupt;
