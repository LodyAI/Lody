use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService as _, McpChatRequest, McpCreateRequest,
    McpOperationCancelRequest, McpOperationListRequest, McpOrchestrationOutcome,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcceptOperationOutcome, AcceptOperationRequest, AcpEventSink, AcpInboundEvent, AcpLauncherPort,
    AcpSessionPort, AcpSpawnSpec, AdmissionVerdict, AdmittedTurnInput, ArtifactRegistryPort,
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    ClockPort, CloudAttachmentUploadPort, ControlPlanePort, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort, HistoryTurnRecord,
    InboxStorePort, InstalledArtifact, LocalMachineRegistration, LocalProjectId,
    LocalProjectRecord, MachineAccessCheck, MachineAccessDecision, MachineId,
    ManagedArtifactSource, OperationItemError, OperationItemStatus, OperationKind, OperationState,
    PermissionDecision, PortError, PortErrorKind, PortResult, ProfileId, ProjectStorePort,
    RemoteMachinePresence, RemoteSyncHandle, RoomObserverGeneration, SequentialIdGenerator,
    SessionId, StaticMachineIdentity, SteerVerdict, StorageLeaseMode, StoredOperationRecord,
    StreamsSyncToken, SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailablePrPollerStore, UnavailablePtyPort,
    UnavailableScheduleLedger, UnavailableScheduleRepo, UploadedSessionFile, UploadedSessionImage,
    UserId, VerifiedPrincipal, VirtualClock, WellKnownDiscoveryDocument, WorkspaceId,
    WorktreeLease, WorktreePort, build_operation_completion_value, format_iso_millis,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

// ---------------------------------------------------------------------------
// Minimal deterministic test stubs
// ---------------------------------------------------------------------------

struct NoopArtifacts;
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
    fn resolve_acp_launch_spec(
        &self,
        config: &lody_ports::AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: config.id.clone(),
            command: PathBuf::from("/bin/echo"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            env: config.env.clone(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name: format!("session/{}", session_id.0),
            base_branch: base_branch.map(ToOwned::to_owned),
            worktree_path: project_root.join("wt").join(&session_id.0),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct NoopDiff;
impl DiffStorePort for NoopDiff {
    fn capture_turn_snapshot(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        _: &Path,
        _: &DiffCaptureScope,
        _: i64,
    ) -> PortResult<TurnDiffSummary> {
        Ok(TurnDiffSummary {
            session_id: sid.clone(),
            turn_id: tid.clone(),
            files: Vec::new(),
        })
    }
    fn read_turn_diff(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: i64,
    ) -> PortResult<Option<TurnDiffSummary>> {
        Ok(None)
    }
}

#[derive(Default)]
struct StubHistory {
    turns: Mutex<HashMap<(WorkspaceId, SessionId), Vec<HistoryTurnRecord>>>,
}

impl HistoryPort for StubHistory {
    fn backend_name(&self) -> &'static str {
        "memory"
    }
    fn is_user_turn_durable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<bool> {
        Ok(self
            .turns
            .lock()
            .expect("history lock")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|list| list.iter().any(|r| &r.turn_id == tid)))
    }
    fn read_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(self
            .turns
            .lock()
            .expect("history lock")
            .get(&(ws.clone(), sid.clone()))
            .cloned()
            .unwrap_or_default())
    }
    fn upsert_turn_record(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()> {
        let mut guard = self.turns.lock().expect("history lock");
        let list = guard.entry((ws.clone(), sid.clone())).or_default();
        if let Some(existing) = list.iter_mut().find(|r| r.turn_id == record.turn_id) {
            *existing = record.clone();
        } else {
            list.push(record.clone());
        }
        Ok(())
    }
}

struct StubProjects(Vec<LocalProjectRecord>);
impl ProjectStorePort for StubProjects {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(StubProjects(self.0.clone())))
    }
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        Ok(LocalProjectRecord {
            project_id: LocalProjectId("p-unused".to_string()),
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

struct AutoReplyAcpSession {
    sink: Arc<dyn AcpEventSink>,
    reply_text: Arc<Mutex<Option<String>>>,
    prompt_signal: tokio::sync::watch::Sender<u64>,
}

impl AcpSessionPort for AutoReplyAcpSession {
    fn acp_session_id(&self) -> &str {
        "acp-collab-test"
    }
    fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
        self.prompt_signal.send_modify(|n| *n += 1);
        let reply = self.reply_text.lock().expect("reply_text").clone();
        if let Some(reply) = reply {
            self.sink
                .on_acp_event(AcpInboundEvent::MessageChunk { text: reply });
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        }
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
        Ok(SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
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

struct TestAcpLauncher {
    auto_reply: Arc<Mutex<Option<String>>>,
    seed_signal: tokio::sync::watch::Sender<u64>,
}

impl AcpLauncherPort for TestAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        if spec.adapter_id == "seed-parent" {
            return Ok(Box::new(AutoReplyAcpSession {
                sink,
                reply_text: Arc::new(Mutex::new(None)),
                prompt_signal: self.seed_signal.clone(),
            }));
        }
        Ok(Box::new(AutoReplyAcpSession {
            sink,
            reply_text: Arc::clone(&self.auto_reply),
            prompt_signal: self.seed_signal.clone(),
        }))
    }
}

#[derive(Default)]
struct TestInbox {
    seen: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    queue: Mutex<HashMap<(WorkspaceId, SessionId), VecDeque<AdmittedTurnInput>>>,
    ended: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    canceled: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    paused: Mutex<BTreeSet<(WorkspaceId, SessionId)>>,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
}

impl TestInbox {
    fn recompute_op_state(op: &mut StoredOperationRecord, now_ms: i64) {
        if !op.items.is_empty() && op.items.iter().all(|it| it.status.is_terminal()) {
            let completion = build_operation_completion_value(&op.items);
            op.state = OperationState::Finished;
            op.completion_json = Some(completion.to_string());
            op.finished_at = Some(format_iso_millis(now_ms));
        }
    }
}

impl InboxStorePort for TestInbox {
    fn admit_turn(&self, input: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
        let key = (
            input.workspace_id.clone(),
            input.session_id.clone(),
            input.turn_id.clone(),
        );
        if !self.seen.lock().expect("seen").insert(key) {
            return Ok(AdmissionVerdict::DuplicateIgnored);
        }
        self.queue
            .lock()
            .expect("queue")
            .entry((input.workspace_id.clone(), input.session_id.clone()))
            .or_default()
            .push_back(input.clone());
        Ok(AdmissionVerdict::Admitted)
    }
    fn claim_next_runnable(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<AdmittedTurnInput>> {
        let sk = (ws.clone(), sid.clone());
        if self.paused.lock().expect("paused").contains(&sk) {
            return Ok(None);
        }
        Ok(self
            .queue
            .lock()
            .expect("queue")
            .get_mut(&sk)
            .and_then(VecDeque::pop_front))
    }
    fn update_submission_stage(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
        stage: SubmissionStage,
    ) -> PortResult<()> {
        let k = (ws.clone(), sid.clone(), tid.clone());
        match stage {
            SubmissionStage::Settled => {
                self.ended.lock().expect("ended").insert(k);
            }
            SubmissionStage::Retired => {
                self.canceled.lock().expect("canceled").insert(k);
            }
            _ => {}
        }
        Ok(())
    }
    fn is_input_ended(&self, ws: &WorkspaceId, sid: &SessionId, tid: &TurnId) -> PortResult<bool> {
        let k = (ws.clone(), sid.clone(), tid.clone());
        Ok(self.ended.lock().expect("ended").contains(&k)
            || self.canceled.lock().expect("canceled").contains(&k))
    }
    fn input_presence(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> PortResult<Option<lody_ports::InboxInputPresence>> {
        let k = (ws.clone(), sid.clone(), tid.clone());
        if self.canceled.lock().expect("canceled").contains(&k) {
            return Ok(Some(lody_ports::InboxInputPresence::Canceled));
        }
        if self.ended.lock().expect("ended").contains(&k) {
            return Ok(Some(lody_ports::InboxInputPresence::Finished));
        }
        if self
            .queue
            .lock()
            .expect("queue")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|q| q.iter().any(|it| &it.turn_id == tid))
        {
            return Ok(Some(lody_ports::InboxInputPresence::Pending));
        }
        if self.seen.lock().expect("seen").contains(&k) {
            return Ok(Some(lody_ports::InboxInputPresence::InFlight));
        }
        Ok(None)
    }
    fn set_inbox_paused(&self, ws: &WorkspaceId, sid: &SessionId, paused: bool) -> PortResult<()> {
        let sk = (ws.clone(), sid.clone());
        let mut g = self.paused.lock().expect("paused");
        if paused {
            g.insert(sk);
        } else {
            g.remove(&sk);
        }
        Ok(())
    }
    fn erase_workspace_inbox(&self, ws: &WorkspaceId) -> PortResult<()> {
        self.queue
            .lock()
            .expect("queue")
            .retain(|(w, _), _| w != ws);
        Ok(())
    }

    fn accept_or_match_operation(
        &self,
        req: &AcceptOperationRequest,
    ) -> PortResult<AcceptOperationOutcome> {
        let mut ops = self.ops.lock().expect("ops");
        let key = (req.requester_session_id.0.clone(), req.operation_id.clone());
        if let Some(existing) = ops.get(&key) {
            let src = lody_ports::extract_frozen_source_turn_id(&req.frozen_config_json);
            if lody_ports::operation_retry_identity_matches(
                existing,
                &req.workspace_id.0,
                req.kind,
                &req.fingerprint,
                &req.requester_user_id.0,
                src.as_deref(),
            ) {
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

    fn list_operations_for_requester(
        &self,
        requester_session_id: &str,
        state: Option<OperationState>,
        limit: usize,
        _cursor: Option<&str>,
    ) -> PortResult<(Vec<StoredOperationRecord>, Option<String>)> {
        let ops = self.ops.lock().expect("ops");
        let list: Vec<StoredOperationRecord> = ops
            .values()
            .filter(|op| {
                op.requester_session_id == requester_session_id
                    && state.is_none_or(|s| op.state == s)
            })
            .take(limit)
            .cloned()
            .collect();
        Ok((list, None))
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
        if let Some(it) = op.items.iter_mut().find(|i| i.index == item_index) {
            if let Some(sid) = target_session_id {
                it.target_session_id = Some(sid.to_string());
            }
            if let Some(tid) = user_turn_id {
                it.user_turn_id = Some(tid.to_string());
            }
            it.input_durable = input_durable;
        }
        Ok(Some(op.clone()))
    }

    fn settle_operation_by_target(
        &self,
        target_session_id: &str,
        user_turn_id: &str,
        status: OperationItemStatus,
        assistant_turn_id: Option<&str>,
        output_text: Option<&str>,
        error: Option<&OperationItemError>,
        standalone: bool,
        now_ms: i64,
    ) -> PortResult<Vec<lody_ports::SettledOperationNotice>> {
        let mut ops = self.ops.lock().expect("ops");
        let mut notices = Vec::new();
        for op in ops.values_mut() {
            if op.state != OperationState::Active {
                continue;
            }
            let mut changed = false;
            for item in &mut op.items {
                if item.target_session_id.as_deref() == Some(target_session_id)
                    && item.user_turn_id.as_deref() == Some(user_turn_id)
                    && !item.status.is_terminal()
                {
                    item.status = status;
                    item.input_durable = true;
                    item.standalone = standalone;
                    if let Some(aid) = assistant_turn_id {
                        item.assistant_turn_id = Some(aid.to_string());
                    }
                    if let Some(t) = output_text {
                        item.output_text = Some(t.to_string());
                    }
                    if let Some(e) = error {
                        item.error = Some(e.clone());
                    }
                    changed = true;
                }
            }
            if changed {
                Self::recompute_op_state(op, now_ms);
                if op.state == OperationState::Finished {
                    notices.push(lody_ports::SettledOperationNotice {
                        workspace_id: op.workspace_id.clone(),
                        requester_session_id: op.requester_session_id.clone(),
                        requester_user_id: op.requester_user_id.clone(),
                        operation_id: op.operation_id.clone(),
                        initiator_chain_depth: op.initiator_chain_depth,
                        standalone,
                        status,
                    });
                }
            }
        }
        Ok(notices)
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
        _skip_receipt: bool,
        now_ms: i64,
    ) -> PortResult<Option<StoredOperationRecord>> {
        let mut ops = self.ops.lock().expect("ops");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if let Some(item) = op.items.first_mut() {
            item.status = status;
            item.standalone = standalone;
            item.input_durable = true;
            if let Some(sid) = target_session_id {
                item.target_session_id = Some(sid.to_string());
            }
            if let Some(tid) = user_turn_id {
                item.user_turn_id = Some(tid.to_string());
            }
            if let Some(aid) = assistant_turn_id {
                item.assistant_turn_id = Some(aid.to_string());
            }
            if let Some(t) = output_text {
                item.output_text = Some(t.to_string());
            }
            if let Some(e) = error {
                item.error = Some(e.clone());
            }
        }
        let completion = build_operation_completion_value(&op.items);
        op.state = OperationState::Finished;
        op.completion_json = Some(completion.to_string());
        op.finished_at = Some(format_iso_millis(now_ms));
        Ok(Some(op.clone()))
    }

    fn cancel_operation_for_requester(
        &self,
        requester_session_id: &str,
        operation_id: &str,
        now_ms: i64,
    ) -> PortResult<Option<(StoredOperationRecord, bool)>> {
        let mut ops = self.ops.lock().expect("ops");
        let Some(op) = ops.get_mut(&(requester_session_id.to_string(), operation_id.to_string()))
        else {
            return Ok(None);
        };
        if op.state == OperationState::Finished {
            return Ok(Some((op.clone(), false)));
        }
        for it in &mut op.items {
            if !it.status.is_terminal() {
                it.status = OperationItemStatus::Cancelled;
            }
        }
        Self::recompute_op_state(op, now_ms);
        Ok(Some((op.clone(), true)))
    }
}

struct StubControlPlane;
impl ControlPlanePort for StubControlPlane {
    fn verify_machine_access(&self, _: &MachineAccessCheck) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    fn verify_delegated_machine_access(
        &self,
        _: &MachineAccessCheck,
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
        Some(true)
    }
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-1".to_string())))
    }
}

#[derive(Default)]
struct StubUploader {
    uploaded_images: Mutex<Vec<String>>,
    uploaded_files: Mutex<Vec<String>>,
}
impl CloudAttachmentUploadPort for StubUploader {
    fn upload_session_image(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        file_path: &Path,
        mime_hint: Option<&str>,
    ) -> PortResult<UploadedSessionImage> {
        let name = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("image.png")
            .to_string();
        self.uploaded_images
            .lock()
            .expect("up_img")
            .push(name.clone());
        Ok(UploadedSessionImage {
            image_id: format!("img-cloud-{}", name),
            local_image_id: None,
            transport: Some("r2".to_string()),
            machine_id: None,
            storage_id: Some("r2-img-1".to_string()),
            url: None,
            download_url: None,
            mime_type: mime_hint.unwrap_or("image/png").to_string(),
            file_name: Some(name),
            size_bytes: 16,
            width: None,
            height: None,
            storage_session_id: Some(sid.0.clone()),
            uploaded_at: Some(1_770_000_000_000),
        })
    }
    fn upload_session_file(
        &self,
        _: &WorkspaceId,
        sid: &SessionId,
        file_path: &Path,
        mime_hint: Option<&str>,
    ) -> PortResult<UploadedSessionFile> {
        let name = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("doc.txt")
            .to_string();
        self.uploaded_files
            .lock()
            .expect("up_file")
            .push(name.clone());
        Ok(UploadedSessionFile {
            block_type: "file".to_string(),
            file_id: format!("file-cloud-{}", name),
            file_name: name,
            mime_type: mime_hint.unwrap_or("text/plain").to_string(),
            size_bytes: 12,
            sha256: "abc123".to_string(),
            text_preview: true,
            storage_id: Some("r2-file-1".to_string()),
            download_url: None,
            transport: Some("r2".to_string()),
            storage_session_id: Some(sid.0.clone()),
            uploaded_at: 1_770_000_000_000,
        })
    }
}

struct StubBackend {
    profile: BackendProfile,
    control: StubControlPlane,
    uploader: Arc<StubUploader>,
}

impl StubBackend {
    fn new(uploader: Arc<StubUploader>) -> Self {
        Self {
            profile: BackendProfile {
                profile_id: ProfileId("cloud-test".to_string()),
                server_origin: "https://test.lody.local".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-collab-test".to_string(),
                    control_api_url: "https://test.lody.local/api".to_string(),
                    auth_issuer_url: "https://test.lody.local/auth".to_string(),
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
            control: StubControlPlane,
            uploader,
        }
    }
}

impl BackendPort for StubBackend {
    fn list_github_repositories(
        &self,
        _workspace: &WorkspaceId,
        _requester: &UserId,
        _query: Option<&str>,
        _limit: Option<usize>,
    ) -> PortResult<Vec<lody_ports::backend::GithubRepository>> {
        Ok(vec![lody_ports::backend::GithubRepository {
            full_name: "Fixture/Example".into(),
            default_branch: Some("trunk".into()),
        }])
    }

    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control
    }
    fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
        Some(self.uploader.as_ref())
    }
}

struct BridgedSync {
    caller_hub: Arc<LoroEngineHub>,
    remote_hub: Arc<LoroEngineHub>,
    presence: Mutex<BTreeMap<String, RemoteMachinePresence>>,
    link_gen: AtomicU64,
    steer_rpc_calls: std::sync::atomic::AtomicUsize,
    steer_saw_pending_apply: std::sync::atomic::AtomicBool,
}

impl BridgedSync {
    fn new(caller_hub: Arc<LoroEngineHub>, remote_hub: Arc<LoroEngineHub>) -> Self {
        Self {
            caller_hub,
            remote_hub,
            presence: Mutex::default(),
            link_gen: AtomicU64::new(1),
            steer_rpc_calls: std::sync::atomic::AtomicUsize::new(0),
            steer_saw_pending_apply: std::sync::atomic::AtomicBool::new(false),
        }
    }
    fn sync_room_to_remote(&self, ws: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let exported = self.caller_hub.export_room_delta(ws, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.remote_hub.import_room_delta(ws, room, payload)?);
        }
        Ok(())
    }
    fn sync_room_from_remote(&self, ws: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let exported = self.remote_hub.export_room_delta(ws, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.caller_hub.import_room_delta(ws, room, payload)?);
        }
        Ok(())
    }
}

impl DataPlanePushSink for BridgedSync {
    fn notify_room_updated(&self, ws: &str, room: DataPlaneRoom) {
        if matches!(room, DataPlaneRoom::Meta | DataPlaneRoom::Doc { .. }) {
            drop(self.sync_room_to_remote(&WorkspaceId(ws.to_string()), &room));
        }
    }
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    fn retain_room_observer(&self, _: &str, _: DataPlaneRoom) {}
    fn release_room_observer(&self, _: &str, _: DataPlaneRoom) {}
    fn room_observer_generation(&self, _: &str, _: &DataPlaneRoom) -> RoomObserverGeneration {
        RoomObserverGeneration::Active(self.link_gen.load(Ordering::SeqCst))
    }
    fn sync_room_for_read_blocking(
        &self,
        ws: &str,
        room: DataPlaneRoom,
        _: u64,
        _: u64,
    ) -> PortResult<()> {
        self.sync_room_from_remote(&WorkspaceId(ws.to_string()), &room)
    }
}

impl RemoteSyncHandle for BridgedSync {
    fn shutdown(&self) {}
    fn proxy_remote_machine_rpc(
        &self,
        input: lody_ports::RemoteMachineRpcProxyInput,
    ) -> PortResult<Value> {
        if input.method == "session/steer" {
            self.steer_rpc_calls.fetch_add(1, Ordering::SeqCst);
            if let (Some(sid), Some(tid)) = (
                input.params.get("sessionId").and_then(Value::as_str),
                input.params.get("userTurnId").and_then(Value::as_str),
            ) && let Ok(entries) = self
                .remote_hub
                .read_loro_session_history_entries(&WorkspaceId(input.workspace_id), sid)
                && entries
                    .iter()
                    .any(|e| e["id"].as_str() == Some(tid) && e["status"] == "pending_apply")
            {
                self.steer_saw_pending_apply.store(true, Ordering::SeqCst);
            }
            return Err(PortError::retryable("steer RPC timeout", None));
        }
        Err(PortError::capability_unavailable("machineRpcProxy"))
    }
    fn machine_presence(&self, _: &str, machine_id: &str) -> RemoteMachinePresence {
        self.presence
            .lock()
            .expect("presence")
            .get(machine_id)
            .copied()
            .unwrap_or(RemoteMachinePresence::Unknown)
    }
    fn refresh_workspace_meta(&self, ws_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(&WorkspaceId(ws_id.to_string()), &DataPlaneRoom::Meta)
    }
    fn ensure_remote_machine_flock_synced(&self, ws_id: &str, machine_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(
            &WorkspaceId(ws_id.to_string()),
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{ws_id}:mf:{machine_id}"),
            },
        )
    }
    fn ensure_remote_session_synced(&self, ws_id: &str, session_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(
            &WorkspaceId(ws_id.to_string()),
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        )
    }
    fn dispatch_remote_session_rooms(&self, ws_id: &str, session_id: &str) -> PortResult<()> {
        let ws = WorkspaceId(ws_id.to_string());
        self.sync_room_to_remote(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        )?;
        self.sync_room_to_remote(&ws, &DataPlaneRoom::Meta)
    }
}

struct CollabHarness {
    _dir: tempfile::TempDir,
    ws: WorkspaceId,
    caller_mid: MachineId,
    remote_mid: MachineId,
    caller_hub: Arc<LoroEngineHub>,
    remote_hub: Arc<LoroEngineHub>,
    bridge: Arc<BridgedSync>,
    inbox: Arc<TestInbox>,
    clock: Arc<VirtualClock>,
    launcher: Arc<TestAcpLauncher>,
    seed_signal: tokio::sync::watch::Sender<u64>,
    runtime: DaemonRuntime,
    principal: VerifiedPrincipal,
    seed_sid: SessionId,
    default_cwd: PathBuf,
}

async fn setup_harness(encrypted: bool, with_backend: bool) -> CollabHarness {
    let dir = tempfile::tempdir().expect("tempdir");
    let default_cwd = dir.path().join("workdir");
    fs::create_dir_all(&default_cwd).expect("mkdir workdir");

    let caller_mid = MachineId("mach-caller-0001".to_string());
    let remote_mid = MachineId("mach-remote-9999".to_string());
    let ws = WorkspaceId("ws-collab-1".to_string());

    let caller_hub = LoroEngineHub::in_memory(caller_mid.clone());
    let remote_hub = LoroEngineHub::in_memory(remote_mid.clone());
    if encrypted {
        caller_hub
            .configure_workspace_e2ee(&ws, [1u8; 32], [2u8; 32], &[])
            .expect("e2ee");
    }

    let inbox = Arc::new(TestInbox::default());
    let clock = Arc::new(VirtualClock::new(1_770_000_000_000));
    let (seed_signal, _) = tokio::sync::watch::channel(0u64);
    let launcher = Arc::new(TestAcpLauncher {
        auto_reply: Arc::new(Mutex::new(None)),
        seed_signal: seed_signal.clone(),
    });
    let uploader = Arc::new(StubUploader::default());
    let backend = with_backend
        .then(|| Arc::new(StubBackend::new(Arc::clone(&uploader))) as Arc<dyn BackendPort>);

    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: caller_mid.clone(),
            identity: Arc::new(StaticMachineIdentity(caller_mid.clone())),
            default_cwd: default_cwd.clone(),
            shell_command: ("/bin/sh".to_string(), vec!["-c".to_string()]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&caller_hub))),
            history: Arc::new(StubHistory::default()),
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(StubProjects(vec![LocalProjectRecord {
                project_id: LocalProjectId("proj-local-1".to_string()),
                name: "Local Project".to_string(),
                root_path: default_cwd.clone(),
                git_summary: None,
            }])),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts),
            acp: Arc::clone(&launcher) as Arc<dyn AcpLauncherPort>,
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(80),
    )
    .with_data_plane(Arc::clone(&caller_hub) as Arc<dyn DataPlaneSyncPort>);

    let bridge = Arc::new(BridgedSync::new(
        Arc::clone(&caller_hub),
        Arc::clone(&remote_hub),
    ));
    runtime.set_data_plane_push_sink(Arc::clone(&bridge) as Arc<dyn DataPlanePushSink>);
    runtime.set_remote_sync_handle(Arc::clone(&bridge) as Arc<dyn RemoteSyncHandle>);

    caller_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: caller_mid.0.clone(),
                machine_name: "Caller Workstation".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
            },
        )
        .expect("reg caller");

    let caller_mf = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, caller_mid.0),
    };
    let local_cfg = json!({
        "id": "cfg-local-1",
        "name": "Local Agent",
        "machineId": caller_mid.0,
        "cliType": "builtin",
        "agentType": "codex",
        "enabled": true,
    });
    let local_cap = json!({
        "cliType": "builtin",
        "agentType": "codex",
        "models": [
            { "id": "gpt-5", "name": "GPT-5" },
            { "id": "o3", "name": "O3" }
        ],
        "configOptions": [
            {
                "id": "reasoning_effort",
                "name": "Reasoning Effort",
                "category": "thought_level",
                "type": "select",
                "options": [
                    { "value": "low", "name": "Low" },
                    { "value": "medium", "name": "Medium" },
                    { "value": "high", "name": "High" }
                ]
            },
            {
                "id": "fast-mode",
                "name": "Fast Mode",
                "type": "boolean",
                "options": []
            },
            {
                "id": "plan_mode",
                "name": "Plan Mode",
                "type": "boolean",
                "options": []
            }
        ],
        "declaredModelControls": {
            "gpt-5": {
                "reasoningEfforts": ["low", "medium", "high"],
                "fastMode": true,
                "speedTiers": ["fast", "ultrafast"]
            },
            "o3": {
                "reasoningEfforts": ["medium", "high"],
                "fastMode": false,
                "speedTiers": []
            }
        }
    });
    caller_hub
        .flock_put_batch(
            &ws,
            &caller_mf,
            &[
                (&["agentConfig", "cfg-local-1"], &local_cfg),
                (
                    &["agentConfig", "cfg-custom-1"],
                    &json!({
                        "id": "cfg-custom-1",
                        "name": "Custom Test Agent",
                        "machineId": caller_mid.0,
                        "cliType": "custom",
                        "agentType": "custom",
                        "enabled": true,
                        "customAcp": {
                            "command": "/bin/echo",
                            "args": []
                        }
                    }),
                ),
                (&["acpCapability", "cfg-local-1"], &local_cap),
                (
                    &["localProject", "proj-local-1"],
                    &json!({
                        "id": "proj-local-1",
                        "name": "Local Project",
                        "rootPath": default_cwd.to_string_lossy(),
                        "machineId": caller_mid.0,
                    }),
                ),
            ],
        )
        .expect("caller flock");

    remote_hub
        .register_local_machine(
            &ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: remote_mid.0.clone(),
                machine_name: "Build Node".to_string(),
                owner_user_id: "user-1".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "linux".to_string(),
            },
        )
        .expect("reg remote");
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
        .expect("remote flock");

    bridge.refresh_workspace_meta(&ws.0).expect("refresh meta");
    bridge
        .presence
        .lock()
        .expect("presence")
        .insert(remote_mid.0.clone(), RemoteMachinePresence::Online);

    // Seed an active local parent session for delegation authorization.
    let mut rx = seed_signal.subscribe();
    let target = *rx.borrow() + 1;
    let seed_sid = SessionId("seed-sess-1".to_string());
    let mut seed_meta = BTreeMap::new();
    seed_meta.insert("id".to_string(), json!(seed_sid.0));
    seed_meta.insert("machineId".to_string(), json!(caller_mid.0));
    seed_meta.insert("userId".to_string(), json!("user-1"));
    seed_meta.insert("cliType".to_string(), json!("builtin"));
    seed_meta.insert("agentType".to_string(), json!("codex"));
    seed_meta.insert("agentConfigId".to_string(), json!("cfg-local-1"));
    seed_meta.insert("title".to_string(), json!("Coordinator"));
    seed_meta.insert("historyBackend".to_string(), json!("loro"));
    seed_meta.insert("status".to_string(), json!({ "type": "running" }));
    seed_meta.insert("processingUserMsgId".to_string(), json!("seed-turn-1"));
    caller_hub
        .create_loro_session_meta(&ws, &seed_sid.0, &seed_meta)
        .expect("create seed meta");

    let principal = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("user-1".to_string())),
    };
    runtime
        .execute_async(
            &principal,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: seed_sid.clone(),
                turn_id: TurnId("seed-turn-1".to_string()),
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
        .expect("seed create");
    tokio::time::timeout(Duration::from_secs(2), async {
        while *rx.borrow() < target {
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await
    .expect("seed active");

    CollabHarness {
        _dir: dir,
        ws,
        caller_mid,
        remote_mid,
        caller_hub,
        remote_hub,
        bridge,
        inbox,
        clock,
        launcher,
        seed_signal,
        runtime,
        principal,
        seed_sid,
        default_cwd,
    }
}

fn unwrap_json(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected Json outcome, got {other:?}"),
    }
}

fn unwrap_err(resp: AppResponse) -> (String, String) {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            (error.code, error.message)
        }
        other => panic!("expected Error outcome, got {other:?}"),
    }
}

fn default_create_req(h: &CollabHarness) -> McpCreateRequest {
    McpCreateRequest {
        workspace_id: h.ws.clone(),
        invoking_session_id: h.seed_sid.clone(),
        operation_id: Some("op-default-1".to_string()),
        prompt: None,
        resume: None,
        standalone: None,
        parent_conversation_id: None,
        use_current_session_as_parent: None,
        work_context: Some(json!({ "kind": "chat" })),
        agent_config_id: Some("cfg-local-1".to_string()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: None,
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
        source_turn_id: Some("seed-turn-1".to_string()),
    }
}

fn default_chat_req(h: &CollabHarness, sid: &str, prompt: &str) -> McpChatRequest {
    McpChatRequest {
        workspace_id: h.ws.clone(),
        invoking_session_id: h.seed_sid.clone(),
        session_id: sid.to_string(),
        operation_id: Some("op-chat-1".to_string()),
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
        source_turn_id: Some("seed-turn-1".to_string()),
    }
}

// ---------------------------------------------------------------------------
// Parity Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn create_batch_merges_defaults_isolates_invalid_items_and_assigns_batch_id() {
    let h = setup_harness(false, false).await;

    let mut bad_single = default_create_req(&h);
    bad_single.operation_id = Some("op-batch-conflict".to_string());
    bad_single.prompt = Some("top level prompt forbidden".to_string());
    bad_single.items = Some(json!([{ "prompt": "child" }]));
    let (code, _) = unwrap_err(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: bad_single },
            )
            .await
            .expect("execute"),
    );
    assert_eq!(code, "INVALID_INPUT");

    let mut req = default_create_req(&h);
    req.work_context = None;
    req.agent_config_id = None;
    req.operation_id = Some("op-create-batch-1".to_string());
    req.defaults = Some(json!({
        "workContext": { "kind": "chat" },
        "agentConfigId": "cfg-local-1",
        "modelId": "gpt-5",
        "reasoningEffort": "medium",
        "planMode": true,
    }));
    req.items = Some(json!([
        {
            "label": "first",
            "prompt": "Research module A",
            "reasoningEffort": "high",
        },
        {
            "label": "broken",
            "prompt": "",
        },
        {
            "label": "third",
            "prompt": "Research module C",
            "standalone": true,
        }
    ]));

    let payload = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .expect("create batch"),
    );
    let batch_id = payload["batchId"]
        .as_str()
        .expect("batchId present")
        .to_string();
    assert!(!batch_id.is_empty());
    assert_eq!(payload["state"], "active");
    let items = payload["items"].as_array().expect("items array");
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["status"], "active");
    assert_eq!(items[1]["status"], "failed");
    assert_eq!(items[1]["error"]["code"], "INVALID_INPUT");
    assert_eq!(items[2]["status"], "succeeded");
    assert_eq!(items[2]["standalone"], true);

    let first_sid = items[0]["target"]["sessionId"].as_str().unwrap();
    let first_meta = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, first_sid)
        .expect("read first meta")
        .expect("first meta present");
    assert_eq!(
        first_meta.get("openedBySessionId"),
        Some(&json!(h.seed_sid.0))
    );
    assert!(
        !first_meta.contains_key("parentConversationId"),
        "non-standalone batch child omits parentConversationId so it inherits openedBySessionId"
    );

    let third_sid = items[2]["target"]["sessionId"].as_str().unwrap();
    let third_meta = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, third_sid)
        .expect("read standalone meta")
        .expect("standalone meta present");
    assert_eq!(
        third_meta.get("openedBySessionId"),
        Some(&json!(h.seed_sid.0))
    );
    assert_eq!(
        third_meta.get("parentConversationId"),
        Some(&Value::Null),
        "standalone batch create must persist parentConversationId: null rather than leaving it absent"
    );

    let entries = h
        .caller_hub
        .read_loro_session_history_entries(&h.ws, first_sid)
        .expect("history");
    // The child session may already have started its assistant reply.
    let user_turns: Vec<_> = entries.iter().filter(|e| e["role"] == "user").collect();
    assert_eq!(user_turns.len(), 1, "{entries:?}");
    let icfg = &user_turns[0]["inputConfig"];
    assert_eq!(icfg["modelId"], "gpt-5");
    assert_eq!(icfg["configOptionValues"]["reasoning_effort"], "high");
    assert_eq!(icfg["configOptionValues"]["plan_mode"], true);
}

#[tokio::test]
async fn batch_create_rejects_malformed_work_contexts_like_single_create() {
    let h = setup_harness(false, false).await;
    let malformed = [
        json!({ "kind": "chat", "branch": "main" }),
        json!({ "kind": "local", "projectId": "proj-local-1", "worktree": "yes" }),
        json!({ "kind": "local", "projectId": "proj-local-1", "branch": "" }),
    ];

    let mut batch = default_create_req(&h);
    batch.work_context = None;
    batch.agent_config_id = None;
    batch.operation_id = Some("op-malformed-batch".to_string());
    batch.defaults = Some(json!({ "agentConfigId": "cfg-local-1" }));
    batch.items = Some(Value::Array(
        malformed
            .iter()
            .map(|context| json!({ "prompt": "Work", "workContext": context }))
            .collect(),
    ));
    let payload = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req: batch })
            .await
            .expect("batch create"),
    );
    for (index, context) in malformed.iter().enumerate() {
        let mut single = default_create_req(&h);
        single.operation_id = Some(format!("op-malformed-{index}"));
        single.prompt = Some("Work".to_string());
        single.work_context = Some(context.clone());
        let (code, message) = unwrap_err(
            h.runtime
                .execute_async(&h.principal, AppCommand::McpSessionCreate { req: single })
                .await
                .expect("single create"),
        );
        let item = &payload["completion"]["value"]["items"][index];
        assert_eq!(item["status"], "failed", "{context}");
        assert_eq!(item["error"]["code"], json!(code), "{context}");
        assert_eq!(item["error"]["message"], json!(message), "{context}");
    }
}

#[tokio::test]
async fn retrying_a_single_create_returns_its_session_whatever_settings_it_used() {
    let h = setup_harness(false, false).await;
    std::fs::write(h.default_cwd.join("notes.txt"), "notes").expect("notes");
    std::fs::write(h.default_cwd.join("other.txt"), "other").expect("other");
    let create = async |req: &McpCreateRequest| {
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: req.clone() },
            )
            .await
            .expect("create")
    };
    let request = |operation_id: &str| {
        let mut req = default_create_req(&h);
        req.operation_id = Some(operation_id.to_string());
        req.prompt = Some("Work".to_string());
        req
    };

    let mut with_attachment = request("op-retry-attachment");
    with_attachment.attachments = Some(json!(["notes.txt"]));
    let mut with_effort = request("op-retry-effort");
    with_effort.defaults = Some(json!({ "__lodyMeta": { "reasoningEffort": "high" } }));
    let mut with_empty_options = request("op-retry-empty-options");
    with_empty_options.config_option_values = Some(BTreeMap::new());

    let mut refused = Vec::new();
    for req in [&with_attachment, &with_effort, &with_empty_options] {
        let first = unwrap_json(create(req).await);
        match create(req).await {
            AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => assert_eq!(
                payload["items"][0]["target"]["sessionId"],
                first["items"][0]["target"]["sessionId"]
            ),
            other => refused.push((req.operation_id.clone(), unwrap_err(other))),
        }
    }
    assert!(refused.is_empty(), "{refused:?}");

    let mut other_attachment = with_attachment;
    other_attachment.attachments = Some(json!(["other.txt"]));
    let mut other_effort = with_effort;
    other_effort.defaults = Some(json!({ "__lodyMeta": { "reasoningEffort": "low" } }));
    for req in [&other_attachment, &other_effort] {
        let (code, _) = unwrap_err(create(req).await);
        assert_eq!(code, "OPERATION_ID_REUSED", "{:?}", req.operation_id);
    }
}

#[tokio::test]
async fn single_standalone_create_persists_explicit_null_parent_conversation_id() {
    let h = setup_harness(false, false).await;
    let mut req = default_create_req(&h);
    req.standalone = Some(true);
    req.prompt = Some("Independent standalone task".to_string());

    let payload = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .expect("create standalone session"),
    );
    let sid = payload["completion"]["value"]["items"][0]["target"]["sessionId"]
        .as_str()
        .or_else(|| payload["items"][0]["target"]["sessionId"].as_str())
        .expect("standalone sessionId")
        .to_string();

    let meta = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, &sid)
        .expect("read standalone meta")
        .expect("standalone meta present");
    assert_eq!(meta.get("openedBySessionId"), Some(&json!(h.seed_sid.0)));
    assert_eq!(
        meta.get("parentConversationId"),
        Some(&Value::Null),
        "standalone create must persist parentConversationId: null instead of undefined/absent"
    );

    // Verify lody_session_list treats the standalone session as top-level (parentConversation="none")
    // rather than nested under the invoking conversation.
    let unwrap_read_json = |resp: AppResponse| match resp {
        AppResponse::McpSessionRead(lody_app::McpSessionReadOutcome::Json { payload }) => payload,
        other => panic!("expected McpSessionRead Json outcome, got {other:?}"),
    };
    let list_none = unwrap_read_json(
        h.runtime
            .query_async(
                &h.principal,
                AppQuery::McpListSessions {
                    workspace_id: h.ws.clone(),
                    params: lody_app::McpSessionListQuery {
                        parent_conversation: Some("none".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("list standalone sessions"),
    );
    let none_item = list_none["items"]
        .as_array()
        .expect("items array")
        .iter()
        .find(|item| item["id"].as_str() == Some(sid.as_str()))
        .expect("standalone session must appear under parentConversation=none");
    assert_eq!(none_item["openedBySessionId"], json!(h.seed_sid.0));
    assert_eq!(none_item.get("parentConversationId"), Some(&Value::Null));

    let list_children = unwrap_read_json(
        h.runtime
            .query_async(
                &h.principal,
                AppQuery::McpListSessions {
                    workspace_id: h.ws.clone(),
                    params: lody_app::McpSessionListQuery {
                        parent_conversation: Some(h.seed_sid.0.clone()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("list opener children"),
    );
    assert!(
        !list_children["items"]
            .as_array()
            .expect("items array")
            .iter()
            .any(|item| item["id"].as_str() == Some(sid.as_str())),
        "standalone session must not appear as a child of the invoking conversation"
    );
}

#[tokio::test]
async fn github_create_preserves_enabled_repo_and_base_for_local_and_remote_targets() {
    let h = setup_harness(false, true).await;
    let mut req = default_create_req(&h);
    req.work_context = None;
    req.agent_config_id = None;
    req.items = Some(json!([
       {"prompt":"Local", "agentConfigId":"cfg-local-1","workContext":{"kind":"github","repo":"fixture/example"}},
       {"prompt":"Denied","agentConfigId":"cfg-local-1","workContext":{"kind":"github","repo":"fixture/exam"}}
    ]));
    let batch = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    assert_eq!(batch["items"][1]["error"]["code"], "PROJECT_NOT_FOUND");
    let sid = batch["items"][0]["target"]["sessionId"].as_str().unwrap();
    let meta = h
        .caller_hub
        .read_session_meta_entry(&h.ws, sid)
        .unwrap()
        .unwrap();
    assert_eq!(meta.repo_full_name.as_deref(), Some("Fixture/Example"));
    assert_eq!(meta.project_branch.as_deref(), Some("trunk"));

    let mut req = default_create_req(&h);
    req.operation_id = Some("github-remote".into());
    req.prompt = Some("Remote".into());
    req.machine_id = Some(h.remote_mid.0.clone());
    req.agent_config_id = Some("cfg-remote-1".into());
    req.work_context =
        Some(json!({"kind":"github","repo":"Fixture/Example","branch":"feature/demo"}));
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let meta = h
        .remote_hub
        .read_session_meta_entry(&h.ws, sid)
        .unwrap()
        .unwrap();
    assert_eq!(meta.machine_id, h.remote_mid.0);
    assert_eq!(meta.repo_full_name.as_deref(), Some("Fixture/Example"));
    assert_eq!(meta.project_branch.as_deref(), Some("feature/demo"));
}

#[tokio::test]
async fn create_omitted_work_context_gitlab_local_branch_and_role_inheritance() {
    let h = setup_harness(false, true).await;

    // 1. Omitted workContext without agentRoleId defaults to chat.
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-omitted-wc".into());
    req.prompt = Some("Plain chat".into());
    req.work_context = None;
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let chat_sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let chat_meta = h
        .caller_hub
        .read_session_meta_entry(&h.ws, chat_sid)
        .unwrap()
        .unwrap();
    assert!(chat_meta.project_kind.is_none());

    // 2. workContext.kind="gitlab" succeeds locally and on remote targets with gitHostControl >= 2.
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-gitlab-local".into());
    req.prompt = Some("GitLab local".into());
    req.work_context = Some(json!({
        "kind": "gitlab",
        "repo": "team/sub/app.git",
        "baseUrl": "https://git.example.com/",
        "branch": "develop",
    }));
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let gl_sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let gl_raw = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, gl_sid)
        .unwrap()
        .unwrap();
    assert_eq!(
        gl_raw.get("project"),
        Some(&json!({
            "kind": "gitlab",
            "remoteRepo": {
                "provider": "gitlab",
                "baseUrl": "https://git.example.com",
                "repoPath": "team/sub/app",
            },
            "branch": "develop",
        }))
    );
    assert!(gl_raw.get("repoFullName").is_none());

    // 3. workContext.kind="local" allows branch without worktree=true.
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-local-branch-no-wt".into());
    req.prompt = Some("Switch branch".into());
    req.work_context = Some(json!({
        "kind": "local",
        "projectId": "proj-local-1",
        "branch": "feature/no-wt",
    }));
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let local_sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let local_raw = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, local_sid)
        .unwrap()
        .unwrap();
    assert_eq!(local_raw["project"]["kind"], "local");
    assert_eq!(local_raw["project"]["branch"], "feature/no-wt");
    assert!(local_raw["project"].get("useWorktree").is_none());

    // 4. Role inheritance: seed an agentRole on caller machine and verify GitLab + local Tab inheritance.
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", h.ws.0),
    };
    let role_val = json!({
        "id": "role-inherit",
        "revision": 1,
        "name": "Reviewer",
        "emoji": "🔍",
        "visibility": "workspace",
        "ownerUserId": "user-1",
        "machineId": h.caller_mid.0,
        "agentConfigId": "cfg-local-1",
        "runConfig": {},
    });
    h.caller_hub
        .flock_put_batch(
            &h.ws,
            &wf_room,
            &[(&["agentRole", "role-inherit"], &role_val)],
        )
        .unwrap();

    // 4a. GitLab caller session + Role + omitted workContext inherits GitLab project.
    let gl_proj_patch = BTreeMap::from([(
        "project".to_string(),
        gl_raw.get("project").cloned().unwrap(),
    )]);
    h.caller_hub
        .update_loro_session_meta_fields(&h.ws, &h.seed_sid.0, &gl_proj_patch)
        .unwrap();
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-role-inherit-gl".into());
    req.prompt = Some("Review MR".into());
    req.work_context = None;
    req.agent_role_id = Some("role-inherit".into());
    req.agent_config_id = None;
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let gl_child_sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let gl_child_raw = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, gl_child_sid)
        .unwrap()
        .unwrap();
    assert_eq!(gl_child_raw["project"]["kind"], "gitlab");
    assert_eq!(
        gl_child_raw["project"]["remoteRepo"]["repoPath"],
        "team/sub/app"
    );
    assert_eq!(gl_child_raw["project"]["branch"], "develop");

    // 4b. Local caller session + same-machine Role + omitted parent/workContext creates a Tab.
    let local_proj_patch = BTreeMap::from([(
        "project".to_string(),
        local_raw.get("project").cloned().unwrap(),
    )]);
    h.caller_hub
        .update_loro_session_meta_fields(&h.ws, &h.seed_sid.0, &local_proj_patch)
        .unwrap();
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-role-inherit-local-tab".into());
    req.prompt = Some("Local Tab".into());
    req.work_context = None;
    req.agent_role_id = Some("role-inherit".into());
    req.agent_config_id = None;
    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .unwrap(),
    );
    let tab_child_sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let tab_child_raw = h
        .caller_hub
        .read_session_meta_fields_map(&h.ws, tab_child_sid)
        .unwrap()
        .unwrap();
    assert_eq!(tab_child_raw["parentSessionId"], h.seed_sid.0);
    assert!(tab_child_raw.get("project").is_none());
}

#[tokio::test]
async fn create_and_chat_with_attachments_and_quotes_including_attachment_only_turn() {
    let h = setup_harness(false, false).await;

    let img_path = h.default_cwd.join("snap.png");
    let txt_path = h.default_cwd.join("notes.txt");
    fs::write(&img_path, b"PNGDATA").expect("write png");
    fs::write(&txt_path, b"context lines\nsecond line").expect("write txt");

    // 1. Over-limit (>8 attachments) rejects BEFORE acceptance.
    let mut too_many = default_create_req(&h);
    too_many.operation_id = Some("op-att-too-many".to_string());
    too_many.prompt = Some("check files".to_string());
    too_many.attachments = Some(json!(vec!["notes.txt"; 9]));
    let (code, _) = unwrap_err(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req: too_many })
            .await
            .expect("too many"),
    );
    assert_eq!(code, "INVALID_INPUT");
    assert!(
        h.inbox
            .get_operation_for_requester(&h.seed_sid.0, "op-att-too-many")
            .expect("lookup")
            .is_none(),
        "rejected invalid attachments must not persist operation"
    );

    // 2. Single create with relative image + file attachments resolved via callerWorkdir.
    let mut create_req = default_create_req(&h);
    create_req.operation_id = Some("op-att-create-1".to_string());
    create_req.prompt = Some("Inspect both files".to_string());
    create_req.attachments = Some(json!(["snap.png", "notes.txt"]));
    create_req.defaults = Some(json!({
        "__lodyMeta": {
            "callerWorkdir": h.default_cwd.to_string_lossy(),
        }
    }));

    let created = unwrap_json(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: create_req },
            )
            .await
            .expect("create with att"),
    );
    let target_sid = created["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("target sid")
        .to_string();
    let entries = h
        .caller_hub
        .read_loro_session_history_entries(&h.ws, &target_sid)
        .expect("child history");
    let input_blocks = entries[0]["inputConfig"]["inputBlocks"]
        .as_array()
        .expect("inputBlocks array");
    assert!(input_blocks.iter().any(|b| b["type"] == "image"));
    assert!(input_blocks.iter().any(|b| b["type"] == "file"));
    assert_eq!(input_blocks.len(), 2);

    // 3. Add a quote source turn to seed-sess-1.
    h.caller_hub
        .mutate_loro_session_doc(
            &h.ws,
            &h.seed_sid.0,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "q-turn-1".to_string(),
                user_id: "user-1".to_string(),
                author: Some(json!({ "v": 1, "kind": "human", "userId": "user-1" })),
                status: "handled".to_string(),
                text: "Original human instruction\nLine two".to_string(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-15T00:00:00.000Z".to_string(),
            },
        )
        .expect("append quote turn");

    // 4. Attachment-only chat turn (empty prompt) + quotes (1 readable + 1 missing).
    let mut chat_req = default_chat_req(&h, &target_sid, "");
    chat_req.operation_id = Some("op-att-chat-only".to_string());
    chat_req.attachments = Some(json!(["notes.txt"]));
    chat_req.quotes = Some(json!([
        { "messageId": "q-turn-1" },
        { "sessionId": "missing-sess", "messageId": "no-such-msg" }
    ]));
    chat_req.defaults = Some(json!({
        "__lodyMeta": {
            "callerWorkdir": h.default_cwd.to_string_lossy(),
        }
    }));

    let chat_snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionChat { req: chat_req })
            .await
            .expect("chat with att and quote"),
    );
    assert!(matches!(
        chat_snap["delivery"].as_str(),
        Some("queued" | "dispatched")
    ));

    let after_chat = h
        .caller_hub
        .read_loro_session_history_entries(&h.ws, &target_sid)
        .expect("after chat history");
    // The agent may already have started its reply.
    let chat_turn = after_chat
        .iter()
        .rfind(|entry| entry["role"] == "user")
        .expect("chat user turn");
    let chat_prompt = chat_turn["inputConfig"]["prompt"].as_str().unwrap_or("");
    assert!(chat_prompt.contains("[Lody] Quoted from human user user-1"));
    assert!(chat_prompt.contains("> Original human instruction"));
    assert!(chat_prompt.contains(
        "[Lody] Quoted message missing-sess/no-such-msg could not be read; treat it as an unverified relay."
    ));
    let chat_blocks = chat_turn["inputConfig"]["inputBlocks"]
        .as_array()
        .expect("chat inputBlocks");
    assert_eq!(chat_blocks.len(), 1);
    assert_eq!(chat_blocks[0]["type"], "file");
}

#[tokio::test]
async fn run_config_full_fields_and_boolean_config_option_values() {
    let h = setup_harness(false, false).await;

    // 1. Valid semantic fields + explicit bool & string configOptionValues.
    let mut req = default_create_req(&h);
    req.operation_id = Some("op-rc-valid".to_string());
    req.prompt = Some("Run with custom controls".to_string());
    req.model_id = Some("gpt-5".to_string());
    req.config_option_values = Some(BTreeMap::from([
        ("custom_flag".to_string(), json!(true)),
        ("custom_str".to_string(), json!("enabled")),
    ]));
    req.defaults = Some(json!({
        "__lodyMeta": {
            "reasoningEffort": "high",
            "fastMode": true,
            "planMode": true,
        }
    }));

    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req })
            .await
            .expect("create rc"),
    );
    let sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let entries = h
        .caller_hub
        .read_loro_session_history_entries(&h.ws, sid)
        .expect("entries");
    let cov = &entries[0]["inputConfig"]["configOptionValues"];
    assert_eq!(cov["reasoning_effort"], "high");
    assert_eq!(cov["fast-mode"], true);
    assert_eq!(cov["plan_mode"], true);
    assert_eq!(cov["custom_flag"], true);
    assert_eq!(cov["custom_str"], "enabled");

    // 2. Conflicting fastMode + speedTier returns INVALID_INPUT.
    let mut conflict = default_create_req(&h);
    conflict.operation_id = Some("op-rc-conflict".to_string());
    conflict.prompt = Some("Bad combo".to_string());
    conflict.model_id = Some("gpt-5".to_string());
    conflict.defaults = Some(json!({
        "__lodyMeta": {
            "fastMode": true,
            "speedTier": "off",
        }
    }));
    let (code, _) = unwrap_err(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req: conflict })
            .await
            .expect("conflict"),
    );
    assert_eq!(code, "INVALID_INPUT");

    // 3. Unsupported speedTier="ultrafast" on o3 returns INVALID_INPUT.
    let mut bad_tier = default_create_req(&h);
    bad_tier.operation_id = Some("op-rc-tier".to_string());
    bad_tier.prompt = Some("Unsupported tier".to_string());
    bad_tier.model_id = Some("o3".to_string());
    bad_tier.defaults = Some(json!({
        "__lodyMeta": {
            "speedTier": "ultrafast",
        }
    }));
    let (code, _) = unwrap_err(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req: bad_tier })
            .await
            .expect("bad tier"),
    );
    assert_eq!(code, "INVALID_INPUT");
}

#[tokio::test]
async fn machine_selector_resolves_display_name_unique_prefix_and_ambiguity() {
    let h = setup_harness(false, true).await;

    // 1. Resolve remote machine by display name ("Build Node" -> mach-remote-9999).
    let mut by_name = default_create_req(&h);
    by_name.operation_id = Some("op-mach-name".to_string());
    by_name.prompt = Some("Run on named remote".to_string());
    by_name.machine_id = Some("Build Node".to_string());
    by_name.agent_config_id = Some("cfg-remote-1".to_string());

    let snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionCreate { req: by_name })
            .await
            .expect("by name"),
    );
    let sid = snap["items"][0]["target"]["sessionId"].as_str().unwrap();
    let meta = h
        .caller_hub
        .read_session_meta_entry(&h.ws, sid)
        .expect("meta")
        .unwrap();
    assert_eq!(meta.machine_id, h.remote_mid.0);

    // 2. Resolve caller machine by unique ID prefix ("mach-caller").
    let mut by_prefix = default_create_req(&h);
    by_prefix.operation_id = Some("op-mach-prefix".to_string());
    by_prefix.prompt = Some("Run on prefixed local".to_string());
    by_prefix.machine_id = Some("mach-caller".to_string());
    let snap2 = unwrap_json(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: by_prefix },
            )
            .await
            .expect("by prefix"),
    );
    let sid2 = snap2["items"][0]["target"]["sessionId"].as_str().unwrap();
    let meta2 = h
        .caller_hub
        .read_session_meta_entry(&h.ws, sid2)
        .expect("meta2")
        .unwrap();
    assert_eq!(meta2.machine_id, h.caller_mid.0);

    // 3. Ambiguous prefix ("mach-") matches both mach-caller-0001 and mach-remote-9999 -> MACHINE_AMBIGUOUS.
    let mut ambiguous = default_create_req(&h);
    ambiguous.operation_id = Some("op-mach-ambig".to_string());
    ambiguous.prompt = Some("Ambiguous".to_string());
    ambiguous.machine_id = Some("mach-".to_string());
    let (code, msg) = unwrap_err(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: ambiguous },
            )
            .await
            .expect("ambiguous"),
    );
    assert_eq!(code, "MACHINE_AMBIGUOUS");
    assert!(msg.contains("mach-caller-0001") && msg.contains("mach-remote-9999"));
}

#[tokio::test]
async fn remote_steer_and_operation_cancel_dispatch_remotely_and_keep_e2ee_gate() {
    let h = setup_harness(false, true).await;

    // Seed a remote busy session on remote_hub and sync to caller_hub.
    let remote_sid = "remote-busy-sess-1";
    let mut rmeta = BTreeMap::new();
    rmeta.insert("id".to_string(), json!(remote_sid));
    rmeta.insert("machineId".to_string(), json!(h.remote_mid.0));
    rmeta.insert("userId".to_string(), json!("user-1"));
    rmeta.insert("agentConfigId".to_string(), json!("cfg-remote-1"));
    rmeta.insert("cliType".to_string(), json!("custom"));
    rmeta.insert("agentType".to_string(), json!("custom"));
    rmeta.insert("historyBackend".to_string(), json!("loro"));
    rmeta.insert("status".to_string(), json!({ "type": "running" }));
    rmeta.insert("isArchived".to_string(), json!(false));
    h.remote_hub
        .create_loro_session_meta(&h.ws, remote_sid, &rmeta)
        .expect("remote meta");
    h.remote_hub
        .mutate_loro_session_doc(
            &h.ws,
            remote_sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "active-remote-turn".to_string(),
                user_id: "user-1".to_string(),
                author: None,
                status: "processing".to_string(),
                text: "working".to_string(),
                items: None,
                input_config: json!({}),
                timestamp: "2026-12-15T00:00:00.000Z".to_string(),
            },
        )
        .expect("append active turn");
    h.remote_hub
        .mutate_loro_session_doc(
            &h.ws,
            remote_sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant:active-remote-turn".to_string(),
                user_turn_id: "active-remote-turn".to_string(),
                timestamp: "2026-12-15T00:00:01.000Z".to_string(),
                started_at: 1_770_000_001_000,
                model_info: None,
            },
        )
        .expect("ensure active assistant");
    h.bridge.refresh_workspace_meta(&h.ws.0).expect("sync meta");
    h.bridge
        .ensure_remote_session_synced(&h.ws.0, remote_sid)
        .expect("sync remote doc");

    // 1. Remote deliveryMode="steer" without an answering steer RPC falls back to
    // ordinary queued delivery and reports "queued" honestly (never falsely "steered").
    let mut steer_req = default_chat_req(&h, remote_sid, "Steer focus to tests");
    steer_req.operation_id = Some("op-remote-steer-1".to_string());
    steer_req.delivery_mode = Some("steer".to_string());
    let steer_snap = unwrap_json(
        h.runtime
            .execute_async(&h.principal, AppCommand::McpSessionChat { req: steer_req })
            .await
            .expect("remote steer"),
    );
    assert_eq!(steer_snap["delivery"], "queued");
    assert_eq!(
        h.bridge.steer_rpc_calls.load(Ordering::SeqCst),
        1,
        "remote steer RPC must be attempted when active turn and handle exist"
    );
    assert!(
        h.bridge.steer_saw_pending_apply.load(Ordering::SeqCst),
        "pending_apply row must be pushed before session/steer RPC"
    );
    let steered_turn_id = steer_snap["items"][0]["target"]["userTurnId"]
        .as_str()
        .unwrap()
        .to_string();

    let remote_entries = h
        .remote_hub
        .read_loro_session_history_entries(&h.ws, remote_sid)
        .expect("remote entries synced");
    let steered_entry = remote_entries
        .iter()
        .find(|e| e["id"].as_str() == Some(steered_turn_id.as_str()))
        .expect("steered entry reached remote hub");
    assert_eq!(steered_entry["status"], "pending");
    let steered_meta = h
        .remote_hub
        .read_session_meta_fields_map(&h.ws, remote_sid)
        .expect("remote meta fields")
        .unwrap();
    assert_eq!(
        steered_meta.get("latestUserMsgId").and_then(Value::as_str),
        Some(steered_turn_id.as_str())
    );
    assert!(
        steered_meta
            .get("lastMessageAt")
            .and_then(Value::as_i64)
            .is_some()
    );
    assert!(
        steered_meta
            .get("lastActivityAt")
            .and_then(Value::as_i64)
            .is_some()
    );

    // 2. Cancel the remote operation -> remote Meta receives lastCanceledTurn!
    let cancel_snap = unwrap_json(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpOperationCancel {
                    req: McpOperationCancelRequest {
                        workspace_id: h.ws.clone(),
                        invoking_session_id: h.seed_sid.clone(),
                        operation_id: "op-remote-steer-1".to_string(),
                    },
                },
            )
            .await
            .expect("cancel op"),
    );
    assert_eq!(cancel_snap["state"], "finished");
    let remote_fields = h
        .remote_hub
        .read_session_meta_fields_map(&h.ws, remote_sid)
        .expect("remote meta fields")
        .unwrap();
    assert_eq!(
        remote_fields
            .get("lastCanceledTurn")
            .and_then(Value::as_str),
        Some(steered_turn_id.as_str())
    );

    // 3. Encrypted (E2EE) workspace preserves UNSUPPORTED gate on remote chat/cancel!
    let enc = setup_harness(true, true).await;
    let mut enc_rmeta = Map::new();
    enc_rmeta.insert("id".to_string(), json!("enc-remote-1"));
    enc_rmeta.insert("machineId".to_string(), json!(enc.remote_mid.0));
    enc_rmeta.insert("userId".to_string(), json!("user-1"));
    enc_rmeta.insert("agentConfigId".to_string(), json!("cfg-remote-1"));
    enc_rmeta.insert("isArchived".to_string(), json!(false));
    enc.caller_hub
        .create_loro_session_meta(&enc.ws, "enc-remote-1", &enc_rmeta.into_iter().collect())
        .expect("enc remote meta");
    let mut enc_steer = default_chat_req(&enc, "enc-remote-1", "Blocked steer");
    enc_steer.operation_id = Some("op-enc-steer".to_string());
    enc_steer.delivery_mode = Some("steer".to_string());
    let (code, _) = unwrap_err(
        enc.runtime
            .execute_async(
                &enc.principal,
                AppCommand::McpSessionChat { req: enc_steer },
            )
            .await
            .expect("enc reject"),
    );
    assert_eq!(code, "UNSUPPORTED");
}

#[tokio::test]
async fn operation_batch_action_paginates_and_fragments_over_128kb() {
    let h = setup_harness(false, false).await;

    // Accept a 3-item chat batch and settle each item, including 1 huge (>128 KiB) output.
    let big_output = "x".repeat(150 * 1024);
    let batch_id = "batch-test-128k".to_string();
    let op_id = "op-batch-read-1".to_string();
    let now_ms = h.clock.now_epoch_ms().as_i64();
    h.inbox
        .accept_or_match_operation(&AcceptOperationRequest {
            workspace_id: h.ws.clone(),
            owner_machine_id: h.caller_mid.0.clone(),
            requester_session_id: h.seed_sid.clone(),
            requester_user_id: UserId("user-1".to_string()),
            operation_id: op_id.clone(),
            kind: OperationKind::SessionChat,
            fingerprint: "fp-batch".to_string(),
            canonical_command_json: "{}".to_string(),
            frozen_config_json: json!({
                "batchId": batch_id,
                "sourceTurnId": "seed-turn-1",
            })
            .to_string(),
            initiator_chain_depth: 0,
            created_at_ms: now_ms,
            deadline_at_ms: now_ms + 60_000,
            initial_items: vec![
                lody_ports::OperationItemRecord {
                    index: 0,
                    key: "small-1".to_string(),
                    status: OperationItemStatus::Succeeded,
                    target_session_id: Some("t-1".to_string()),
                    user_turn_id: Some("ut-1".to_string()),
                    assistant_turn_id: Some("at-1".to_string()),
                    output_text: Some("short reply".to_string()),
                    error: None,
                    standalone: false,
                    input_durable: true,
                },
                lody_ports::OperationItemRecord {
                    index: 1,
                    key: "huge-2".to_string(),
                    status: OperationItemStatus::Succeeded,
                    target_session_id: Some("t-2".to_string()),
                    user_turn_id: Some("ut-2".to_string()),
                    assistant_turn_id: Some("at-2".to_string()),
                    output_text: Some(big_output.clone()),
                    error: None,
                    standalone: false,
                    input_durable: true,
                },
                lody_ports::OperationItemRecord {
                    index: 2,
                    key: "small-3".to_string(),
                    status: OperationItemStatus::Succeeded,
                    target_session_id: Some("t-3".to_string()),
                    user_turn_id: Some("ut-3".to_string()),
                    assistant_turn_id: Some("at-3".to_string()),
                    output_text: Some("tail reply".to_string()),
                    error: None,
                    standalone: false,
                    input_durable: true,
                },
            ],
        })
        .expect("accept batch");

    // 1. Unknown batchId returns BATCH_NOT_FOUND.
    let (code, _) = unwrap_err(
        h.runtime
            .query_async(
                &h.principal,
                AppQuery::McpOperationList {
                    req: McpOperationListRequest {
                        workspace_id: h.ws.clone(),
                        invoking_session_id: h.seed_sid.clone(),
                        state: None,
                        limit: None,
                        cursor: None,
                        batch_id: Some("nonexistent-batch".to_string()),
                    },
                },
            )
            .await
            .expect("query"),
    );
    assert_eq!(code, "BATCH_NOT_FOUND");

    // 2. Page through the batch collecting items and reconstructing fragmented member #2!
    let mut cursor: Option<String> = None;
    let mut normal_items = Vec::new();
    let mut reconstructed_member2 = String::new();
    let mut pages = 0usize;
    loop {
        pages += 1;
        assert!(pages < 32, "too many pages");
        let page = unwrap_json(
            h.runtime
                .query_async(
                    &h.principal,
                    AppQuery::McpOperationList {
                        req: McpOperationListRequest {
                            workspace_id: h.ws.clone(),
                            invoking_session_id: h.seed_sid.clone(),
                            state: None,
                            limit: Some(10),
                            cursor: cursor.clone(),
                            batch_id: Some(batch_id.clone()),
                        },
                    },
                )
                .await
                .expect("page query"),
        );
        assert_eq!(page["batchId"], batch_id);
        assert_eq!(page["total"], 3);
        for entry in page["items"].as_array().unwrap() {
            if entry.get("encoding").and_then(Value::as_str) == Some("member-json") {
                reconstructed_member2.push_str(entry["jsonChunk"].as_str().unwrap());
            } else {
                normal_items.push(entry.clone());
            }
        }
        if page["hasMore"].as_bool() == Some(true) {
            cursor = page["nextCursor"].as_str().map(ToOwned::to_owned);
            assert!(cursor.is_some());
        } else {
            break;
        }
    }
    assert_eq!(normal_items.len(), 2);
    let parsed_big: Value =
        serde_json::from_str(&reconstructed_member2).expect("reconstructed member-json parses");
    assert_eq!(
        parsed_big["completion"]["value"]["items"][0]["output"]["text"]
            .as_str()
            .unwrap()
            .len(),
        big_output.len()
    );
}

#[tokio::test]
async fn wait_true_and_timeout_seconds_completion_and_timeout() {
    let h = setup_harness(false, false).await;

    // 1. Invalid timeoutSeconds returns INVALID_INPUT even without operationId.
    let mut invalid_timeout = default_create_req(&h);
    invalid_timeout.operation_id = None;
    invalid_timeout.wait = Some(true);
    invalid_timeout.prompt = Some("Bad timeout".to_string());
    invalid_timeout.defaults = Some(json!({
        "__lodyMeta": {
            "timeoutSeconds": "not-a-number"
        }
    }));
    let (code, _) = unwrap_err(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate {
                    req: invalid_timeout,
                },
            )
            .await
            .expect("invalid timeout"),
    );
    assert_eq!(code, "INVALID_INPUT");

    // 2. Backwards-compat wait=true WITHOUT operationId succeeds when ACP turn finishes cleanly.
    *h.launcher.auto_reply.lock().expect("lock") = Some("Completed via wait=true".to_string());
    let mut wait_create = default_create_req(&h);
    wait_create.operation_id = None;
    wait_create.agent_config_id = Some("cfg-custom-1".to_string());
    wait_create.wait = Some(true);
    wait_create.prompt = Some("Say hello".to_string());
    wait_create.defaults = Some(json!({
        "__lodyMeta": {
            "timeoutSeconds": 30
        }
    }));

    let wait_resp = unwrap_json(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionCreate { req: wait_create },
            )
            .await
            .expect("wait create"),
    );
    assert_eq!(wait_resp["ok"], true);
    assert_eq!(wait_resp["state"], "finished");
    assert_eq!(wait_resp["content"], "Completed via wait=true");
    assert!(wait_resp["sessionId"].is_string());
    assert!(wait_resp["userTurnId"].is_string());

    // 3. Timeout path when target never completes within VirtualClock deadline!
    *h.launcher.auto_reply.lock().expect("lock") = None;
    let target_sid = wait_resp["sessionId"].as_str().unwrap().to_string();
    let mut timeout_chat = default_chat_req(&h, &target_sid, "Never finishes");
    timeout_chat.operation_id = None;
    timeout_chat.wait = Some(true);
    timeout_chat.defaults = Some(json!({
        "__lodyMeta": {
            "timeoutSeconds": 1
        }
    }));
    let clock_advance = Arc::clone(&h.clock);
    let mut rx = h.seed_signal.subscribe();
    let target_sig = *rx.borrow() + 1;
    let advancer = tokio::spawn(async move {
        while *rx.borrow() < target_sig {
            if rx.changed().await.is_err() {
                break;
            }
        }
        clock_advance.advance_ms(2_000);
    });
    let (code, msg) = unwrap_err(
        h.runtime
            .execute_async(
                &h.principal,
                AppCommand::McpSessionChat { req: timeout_chat },
            )
            .await
            .expect("timeout chat"),
    );
    advancer.await.expect("advancer");
    assert_eq!(code, "TIMEOUT");
    assert!(msg.contains(&target_sid));
}
