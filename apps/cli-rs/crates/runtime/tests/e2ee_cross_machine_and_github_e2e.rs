#![forbid(unsafe_code)]

use async_trait::async_trait;
use lody_app::{
    AppCommand, AppResponse, ApplicationService, LocalE2eeControlPort, McpChatRequest,
    McpCreateRequest, McpOperationCancelRequest, McpOrchestrationOutcome, RemoteE2eeRpcEnvelope,
};
use lody_core::e2ee::ledger_authority::{LatestReadOutcome, LedgerAuthority};
use lody_core::{
    ExecutionIntentSubject, IntentKind, MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION,
    MachineSharingOuterEnvelope, MachineSharingPolicyBody, MachineSharingReadHeadReply,
    MachineSharingScope, MachineSharingV4, canonical_intent_digest,
    seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{backend::GithubRepository, *};
use lody_runtime::e2ee_gateway::{
    ContinuationProvenancePort, ContinuationSourceTurn, DaemonE2eeBusinessRpcExecutor,
    E2eeBusinessRpcExecutor, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort,
    E2eeWorkspaceTrustState, HumanExecutionRoot, InMemoryRealtimeJournalStore,
    LedgerE2eeWorkspaceTrust, MachineExecutionIntentAuthority, MachineKeyProvider,
    MachineSharingReadPort, MemberDerivationQuota, MemberDerivationQuotaStorePort,
    MemberDerivationReservation, MemberDerivationRootKey, RealtimeJournal, VerifiedLedgerSnapshot,
    VerifiedLedgerSnapshotSource, VerifiedWorkspaceLifecycle,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
use loro_e2ee_core::pq_sig::{RND_LEN, composite_sign, derive_device_p384_key};
use loro_e2ee_core::protocol::ledger::{
    DeviceKeySet, DeviceKind, LedgerTip, LedgerView, MemberAdmission, Operation,
    derive_device_key_set, sign_genesis_record_with_rnd, sign_ordinary_record_with_rnd,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use zeroize::Zeroizing;

fn caller_principal_ws(ws: &WorkspaceId, uid: &str) -> VerifiedPrincipal {
    VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: SessionId("invoker-1".to_string()),
        machine_id: MachineId("machine-caller".to_string()),
        account_id: Some(UserId(uid.to_string())),
    }
}

fn extract_err_code(resp: AppResponse) -> (String, String, bool) {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }) => {
            (error.code, error.message, error.retryable)
        }
        other => panic!("expected McpOrchestration Error, got {other:?}"),
    }
}

fn extract_json_payload(resp: AppResponse) -> Value {
    match resp {
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }) => payload,
        other => panic!("expected McpOrchestration Json, got {other:?}"),
    }
}

struct StubArtifacts;

impl ArtifactRegistryPort for StubArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &ManagedArtifactSource::Disabled
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
    fn resolve_acp_launch_spec(
        &self,
        _config: &AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Ok(AcpSpawnSpec {
            adapter_id: "cfg-1".to_string(),
            command: PathBuf::from("/opt/lody-test/custom-acp"),
            args: vec!["--acp".to_string()],
            cwd: cwd.to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
}

#[derive(Default)]
struct StubHistory {
    entries: Mutex<BTreeMap<(String, String), Vec<HistoryTurnRecord>>>,
}

impl HistoryPort for StubHistory {
    fn backend_name(&self) -> &'static str {
        "test-history"
    }
    fn upsert_turn_record(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        record: &HistoryTurnRecord,
    ) -> PortResult<()> {
        self.entries
            .lock()
            .expect("history lock")
            .entry((ws.0.clone(), sid.0.clone()))
            .or_default()
            .push(record.clone());
        Ok(())
    }
    fn read_session_turns(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(self
            .entries
            .lock()
            .expect("history lock")
            .get(&(ws.0.clone(), sid.0.clone()))
            .cloned()
            .unwrap_or_default())
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(false)
    }
}

struct StubProjectStore;

impl ProjectStorePort for StubProjectStore {
    fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort + '_>> {
        Some(Box::new(StubProjectStore))
    }
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::capability_unavailable("test"))
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

#[derive(Default)]
struct TestOpInbox {
    queue: Mutex<BTreeMap<(WorkspaceId, SessionId), VecDeque<AdmittedTurnInput>>>,
    seen: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    ended: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    canceled: Mutex<BTreeSet<(WorkspaceId, SessionId, TurnId)>>,
    paused: Mutex<BTreeSet<(WorkspaceId, SessionId)>>,
    ops: Mutex<BTreeMap<(String, String), StoredOperationRecord>>,
}

impl InboxStorePort for TestOpInbox {
    fn store_name(&self) -> &'static str {
        "test-op-inbox"
    }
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
    ) -> PortResult<Option<InboxInputPresence>> {
        let k = (ws.clone(), sid.clone(), tid.clone());
        if self.canceled.lock().expect("canceled").contains(&k) {
            return Ok(Some(InboxInputPresence::Canceled));
        }
        if self.ended.lock().expect("ended").contains(&k) {
            return Ok(Some(InboxInputPresence::Finished));
        }
        if self
            .queue
            .lock()
            .expect("queue")
            .get(&(ws.clone(), sid.clone()))
            .is_some_and(|q| q.iter().any(|it| &it.turn_id == tid))
        {
            return Ok(Some(InboxInputPresence::Pending));
        }
        if self.seen.lock().expect("seen").contains(&k) {
            return Ok(Some(InboxInputPresence::InFlight));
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
    fn list_operations_for_requester(
        &self,
        requester_session_id: &str,
        state: Option<OperationState>,
        limit: usize,
        _cursor: Option<&str>,
    ) -> PortResult<(Vec<StoredOperationRecord>, Option<String>)> {
        let ops = self.ops.lock().expect("ops");
        let list = ops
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
        if let Some(it) = op.items.first_mut() {
            it.status = status;
            it.standalone = standalone;
            if let Some(s) = target_session_id {
                it.target_session_id = Some(s.to_string());
            }
            if let Some(t) = user_turn_id {
                it.user_turn_id = Some(t.to_string());
            }
            if let Some(a) = assistant_turn_id {
                it.assistant_turn_id = Some(a.to_string());
            }
            if let Some(o) = output_text {
                it.output_text = Some(o.to_string());
            }
            if let Some(e) = error {
                it.error = Some(e.clone());
            }
            it.input_durable = true;
        }
        op.state = OperationState::Finished;
        op.completion_json = Some(build_operation_completion_value(&op.items).to_string());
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
        op.state = OperationState::Finished;
        op.completion_json = Some(build_operation_completion_value(&op.items).to_string());
        op.finished_at = Some(format_iso_millis(now_ms));
        Ok(Some((op.clone(), true)))
    }
}

struct TestControlPlane {
    auth_user: Option<String>,
}

impl ControlPlanePort for TestControlPlane {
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
        Some(self.auth_user.is_some())
    }
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.auth_user.clone().map(UserId))
    }
}

struct TestBackend {
    profile: BackendProfile,
    cp: Arc<TestControlPlane>,
    repos: Vec<GithubRepository>,
}

impl BackendPort for TestBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self.cp.as_ref()
    }
    fn list_github_repositories(
        &self,
        _ws: &WorkspaceId,
        _requester: &UserId,
        _query: Option<&str>,
        _limit: Option<usize>,
    ) -> PortResult<Vec<GithubRepository>> {
        Ok(self.repos.clone())
    }
}

fn make_backend(auth_user: Option<&str>, repos: Vec<GithubRepository>) -> Arc<dyn BackendPort> {
    let profile = BackendProfile {
        profile_id: ProfileId("test-profile".to_string()),
        server_origin: "https://test.lody.invalid".to_string(),
        discovery: WellKnownDiscoveryDocument {
            schema_version: 1,
            instance_id: "test-inst".to_string(),
            control_api_url: "https://test.lody.invalid/api".to_string(),
            auth_issuer_url: "https://test.lody.invalid/auth".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: CapabilitySet::new([PlatformCapability::ScmIntegration]),
        },
        network: BackendNetworkPolicy::default(),
    };
    Arc::new(TestBackend {
        profile,
        cp: Arc::new(TestControlPlane {
            auth_user: auth_user.map(ToOwned::to_owned),
        }),
        repos,
    })
}

fn run_git(cwd: &Path, args: &[&str]) -> PortResult<String> {
    let out = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .output()
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    if !out.status.success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!(
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Real git bare-repo WorktreePort mirroring `lody_worktree::github` against a local `origin.git`
/// directory (zero network calls, zero process env mutation).
struct OfflineBareGithubWorktreePort {
    inner: GitWorktreeManager,
    repos_root: PathBuf,
    local_origin: PathBuf,
}

impl OfflineBareGithubWorktreePort {
    fn new(repos_root: PathBuf, local_origin: PathBuf) -> Self {
        Self {
            inner: GitWorktreeManager::new(repos_root.clone()),
            repos_root,
            local_origin,
        }
    }
}

impl WorktreePort for OfflineBareGithubWorktreePort {
    fn supports_git_worktree(&self) -> bool {
        true
    }
    fn resolve_session_worktree_path(
        &self,
        repo_key: &str,
        session_id: &SessionId,
    ) -> PortResult<PathBuf> {
        self.inner
            .resolve_session_worktree_path(repo_key, session_id)
    }
    fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()> {
        self.inner.release_worktree(lease)
    }
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        if !project_id.0.starts_with("github---") {
            return self
                .inner
                .acquire_worktree(project_id, project_root, session_id, base_branch);
        }
        if let Some(b) = base_branch
            && (b.starts_with('-')
                || b == "HEAD"
                || run_git(
                    Path::new("."),
                    &["check-ref-format", &format!("refs/heads/{b}")],
                )
                .is_err())
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Invalid GitHub branch",
            ));
        }
        let repo_dir = self.repos_root.join(&project_id.0);
        fs::create_dir_all(repo_dir.join("worktrees"))
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        let bare = repo_dir.join("bare.git");
        let wt = repo_dir.join("worktrees").join(&session_id.0);
        if wt.exists() {
            let current = run_git(&wt, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
            return Ok(WorktreeLease {
                session_id: session_id.clone(),
                project_id: project_id.clone(),
                branch_name: current,
                base_branch: base_branch.map(str::to_owned),
                worktree_path: wt,
            });
        }
        if !bare.exists() {
            run_git(
                &repo_dir,
                &[
                    "clone",
                    "--bare",
                    "--no-local",
                    "--",
                    self.local_origin.to_str().expect("utf8"),
                    "bare.git",
                ],
            )?;
            run_git(
                &bare,
                &[
                    "config",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ],
            )?;
        }
        run_git(&bare, &["fetch", "--prune", "--no-tags", "origin"])?;
        let resolved_base = match base_branch {
            Some(b) => {
                let ref_name = format!("refs/remotes/origin/{b}");
                if run_git(&bare, &["rev-parse", "--verify", "--quiet", &ref_name]).is_err() {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("BRANCH_NOT_FOUND: Remote branch '{b}' not found on origin"),
                    ));
                }
                b.to_string()
            }
            None => {
                let sym = run_git(&bare, &["symbolic-ref", "--quiet", "HEAD"])?;
                let b = sym.strip_prefix("refs/heads/").unwrap_or(&sym).to_string();
                let ref_name = format!("refs/remotes/origin/{b}");
                if run_git(&bare, &["rev-parse", "--verify", "--quiet", &ref_name]).is_err() {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("BRANCH_NOT_FOUND: Remote HEAD branch '{b}' not found on origin"),
                    ));
                }
                b
            }
        };
        let branch_name = format!("session/{}", session_id.0);
        let start_point = format!("refs/remotes/origin/{resolved_base}");
        run_git(
            &bare,
            &[
                "worktree",
                "add",
                "-b",
                &branch_name,
                wt.to_str().expect("utf8"),
                &start_point,
            ],
        )?;
        Ok(WorktreeLease {
            session_id: session_id.clone(),
            project_id: project_id.clone(),
            branch_name,
            base_branch: Some(resolved_base),
            worktree_path: wt,
        })
    }
}

struct BridgedRemoteSync {
    caller_hub: Arc<LoroEngineHub>,
    remote_hub: Arc<LoroEngineHub>,
}

impl BridgedRemoteSync {
    fn new(caller_hub: Arc<LoroEngineHub>, remote_hub: Arc<LoroEngineHub>) -> Self {
        Self {
            caller_hub,
            remote_hub,
        }
    }

    fn sync_room(&self, ws: &str, room: &DataPlaneRoom) -> PortResult<()> {
        let ws_id = WorkspaceId(ws.to_string());
        let exported = self.caller_hub.export_room_delta(&ws_id, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.remote_hub.import_room_delta(&ws_id, room, payload)?);
        }
        Ok(())
    }

    fn sync_room_from_remote(&self, ws: &str, room: &DataPlaneRoom) -> PortResult<()> {
        let ws_id = WorkspaceId(ws.to_string());
        let exported = self.remote_hub.export_room_delta(&ws_id, room, None)?;
        if let Some(payload) = exported.payload {
            drop(self.caller_hub.import_room_delta(&ws_id, room, payload)?);
        }
        Ok(())
    }
}

impl DataPlanePushSink for BridgedRemoteSync {
    fn notify_room_updated(&self, ws: &str, room: DataPlaneRoom) {
        drop(self.sync_room(ws, &room));
    }
    fn push_session_presence(&self, _ws: &str, _sid: &str, _payload: Option<Value>) {}
}

impl RemoteSyncHandle for BridgedRemoteSync {
    fn machine_presence(&self, _ws: &str, _machine_id: &str) -> RemoteMachinePresence {
        RemoteMachinePresence::Online
    }
    fn refresh_workspace_meta(&self, ws: &str) -> PortResult<()> {
        self.sync_room_from_remote(ws, &DataPlaneRoom::Meta)
    }
    fn ensure_remote_machine_flock_synced(&self, ws: &str, machine_id: &str) -> PortResult<()> {
        self.sync_room_from_remote(
            ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{ws}:mf:{machine_id}"),
            },
        )
    }
    fn ensure_remote_session_synced(&self, ws: &str, sid: &str) -> PortResult<()> {
        self.sync_room_from_remote(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        )
    }
    fn dispatch_remote_session_rooms(&self, ws: &str, sid: &str) -> PortResult<()> {
        self.sync_room(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        )?;
        self.sync_room(ws, &DataPlaneRoom::Meta)?;
        Ok(())
    }
    fn shutdown(&self) {}
}

struct RecordingAcpSession {
    acp_sid: String,
    stay_running: bool,
    sink: Arc<dyn AcpEventSink>,
}

impl AcpSessionPort for RecordingAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_sid
    }
    fn send_prompt(&self, _prompt: &str) -> PortResult<()> {
        if !self.stay_running {
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
        }
        Ok(())
    }
    fn steer(&self, _prompt: &str) -> PortResult<SteerVerdict> {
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

struct RecordingAcpLauncher {
    launch_cwds: Mutex<Vec<(String, PathBuf)>>,
    launch_tx: watch::Sender<usize>,
}

impl RecordingAcpLauncher {
    fn new() -> Self {
        let (launch_tx, _) = watch::channel(0usize);
        Self {
            launch_cwds: Mutex::new(Vec::new()),
            launch_tx,
        }
    }

    async fn wait_for_launch_count(&self, target: usize) {
        let mut rx = self.launch_tx.subscribe();
        tokio::time::timeout(
            Duration::from_secs(5),
            rx.wait_for(|count| *count >= target),
        )
        .await
        .expect("timed out waiting for ACP launch")
        .expect("watch channel closed");
    }
}

impl AcpLauncherPort for RecordingAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        2
    }
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let stay_running = spec.adapter_id == "seed-invoker";
        if !stay_running {
            self.launch_cwds
                .lock()
                .expect("launch lock")
                .push((spec.adapter_id.clone(), spec.cwd.clone()));
            self.launch_tx.send_modify(|n| *n += 1);
        }
        Ok(Box::new(RecordingAcpSession {
            acp_sid: format!("acp-{}", spec.cwd.display()),
            stay_running,
            sink,
        }))
    }
}

async fn activate_invoker_session(runtime: &DaemonRuntime, ws: &WorkspaceId, user_id: &str) {
    let host_caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(user_id.to_string())),
    };
    runtime
        .execute_async(
            &host_caller,
            AppCommand::CreateSession {
                workspace_id: ws.clone(),
                session_id: SessionId("invoker-1".to_string()),
                turn_id: TurnId("seed-turn-1".to_string()),
                local_project_id: None,
                base_branch: None,
                use_worktree: false,
                adapter_id: "seed-invoker".to_string(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "Seed invoker turn".to_string(),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("activate seed invoker session");
    let handle = runtime
        .session_handle(ws, &SessionId("invoker-1".to_string()))
        .expect("invoker handle");
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Ok(phase) = handle.inspect_phase().await
                && !matches!(phase, lody_kernel::SessionPhase::Idle { .. })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for invoker session to enter Running");
}

fn init_bare_origin_repo(base_dir: &Path) -> PathBuf {
    let seed = base_dir.join("seed");
    fs::create_dir_all(&seed).unwrap();
    run_git(&seed, &["init", "-b", "trunk"]).unwrap();
    let commit = |msg: &str| {
        fs::write(seed.join("README.md"), msg).unwrap();
        run_git(&seed, &["add", "README.md"]).unwrap();
        run_git(
            &seed,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                msg,
            ],
        )
        .unwrap();
    };
    commit("trunk-commit");
    run_git(&seed, &["checkout", "-b", "feature/topic"]).unwrap();
    commit("feature-commit");
    run_git(&seed, &["checkout", "trunk"]).unwrap();
    let origin = base_dir.join("origin.git");
    run_git(
        base_dir,
        &[
            "clone",
            "--bare",
            seed.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    )
    .unwrap();
    origin
}

fn build_test_runtime(
    mid: MachineId,
    dir: &Path,
    hub: Arc<LoroEngineHub>,
    inbox: Arc<dyn InboxStorePort>,
    acp: Arc<dyn AcpLauncherPort>,
    worktree: Arc<dyn WorktreePort>,
    backend: Arc<dyn BackendPort>,
) -> DaemonRuntime {
    DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.to_path_buf(),
            shell_command: ("sh".into(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(StubHistory::default()),
            inbox,
            projects: Arc::new(StubProjectStore),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(LocalTurnDiffStore::new(dir)),
            artifacts: Arc::new(StubArtifacts),
            acp,
            pty: Arc::new(UnavailablePtyPort),
            worktree,
            backend: Some(backend),
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        Duration::from_millis(20),
    )
    .with_data_plane(hub as Arc<dyn DataPlaneSyncPort>)
}

fn seed_hub_fixtures(hub: &Arc<LoroEngineHub>, ws: &WorkspaceId, owner_uid: &str) {
    for mid_str in ["machine-caller", "machine-remote"] {
        hub.register_local_machine(
            ws,
            &LocalMachineRegistration {
                host_type: lody_ports::MachineHostType::User,
                machine_id: mid_str.to_string(),
                machine_name: mid_str.to_string(),
                owner_user_id: owner_uid.to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
            },
        )
        .unwrap();
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:{}:{}", ws.0, "mf", mid_str),
        };
        let cfg_val = json!({
            "id": "cfg-1",
            "name": "Test Agent",
            "machineId": mid_str,
            "cliType": "custom",
            "agentType": "custom",
            "customAcp": {
                "command": "/opt/lody-test/custom-acp",
                "args": ["--acp"],
            },
            "enabled": true,
        });
        hub.flock_put_batch(ws, &mf_room, &[(&["agentConfig", "cfg-1"], &cfg_val)])
            .unwrap();
    }
    hub.create_loro_session_meta(
        ws,
        "invoker-1",
        &BTreeMap::from([
            ("id".into(), json!("invoker-1")),
            ("machineId".into(), json!("machine-caller")),
            ("userId".into(), json!(owner_uid)),
            ("agentConfigId".into(), json!("cfg-1")),
            ("historyBackend".into(), json!("loro")),
            ("status".into(), json!({ "type": "running" })),
            ("processingUserMsgId".into(), json!("seed-turn-1")),
        ]),
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn github_workcontext_local_and_remote_session_create_and_first_execution_e2e() {
    let tmp = tempfile::tempdir().unwrap();
    let origin_git = init_bare_origin_repo(tmp.path());
    let ws = WorkspaceId("ws-gh-1".to_string());
    let caller_mid = MachineId("machine-caller".to_string());
    let remote_mid = MachineId("machine-remote".to_string());
    let principal = caller_principal_ws(&ws, "user-1");

    let caller_dir = tmp.path().join("caller");
    let remote_dir = tmp.path().join("remote");
    let caller_repos = tmp.path().join("caller-repos");
    let remote_repos = tmp.path().join("remote-repos");
    fs::create_dir_all(&caller_dir).unwrap();
    fs::create_dir_all(&remote_dir).unwrap();

    let caller_hub = Arc::new(LoroEngineHub::open_dir(&caller_dir, caller_mid.clone()).unwrap());
    let remote_hub = Arc::new(LoroEngineHub::open_dir(&remote_dir, remote_mid.clone()).unwrap());
    seed_hub_fixtures(&caller_hub, &ws, "user-1");
    seed_hub_fixtures(&remote_hub, &ws, "user-1");

    let repos = vec![GithubRepository {
        full_name: "Org/Repo".to_string(),
        default_branch: Some("trunk".to_string()),
    }];
    let backend = make_backend(Some("user-1"), repos);

    let caller_launcher = Arc::new(RecordingAcpLauncher::new());
    let caller_runtime = build_test_runtime(
        caller_mid,
        &caller_dir,
        Arc::clone(&caller_hub),
        Arc::new(TestOpInbox::default()),
        Arc::clone(&caller_launcher) as Arc<dyn AcpLauncherPort>,
        Arc::new(OfflineBareGithubWorktreePort::new(
            caller_repos.clone(),
            origin_git.clone(),
        )),
        Arc::clone(&backend),
    );
    let bridge = Arc::new(BridgedRemoteSync::new(
        Arc::clone(&caller_hub),
        Arc::clone(&remote_hub),
    ));
    caller_runtime.set_data_plane_push_sink(Arc::clone(&bridge) as Arc<dyn DataPlanePushSink>);
    caller_runtime.set_remote_sync_handle(Arc::clone(&bridge) as Arc<dyn RemoteSyncHandle>);
    caller_runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("user-1".into())),
            },
            AppCommand::AttachWorkspace {
                workspace_id: ws.clone(),
                security_mode: Some(WorkspaceSecurityMode::Plaintext),
            },
        )
        .await
        .unwrap();
    activate_invoker_session(&caller_runtime, &ws, "user-1").await;

    let remote_launcher = Arc::new(RecordingAcpLauncher::new());
    let remote_runtime = build_test_runtime(
        remote_mid,
        &remote_dir,
        Arc::clone(&remote_hub),
        Arc::new(TestOpInbox::default()),
        Arc::clone(&remote_launcher) as Arc<dyn AcpLauncherPort>,
        Arc::new(OfflineBareGithubWorktreePort::new(
            remote_repos.clone(),
            origin_git,
        )),
        backend,
    );
    remote_runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("user-1".into())),
            },
            AppCommand::AttachWorkspace {
                workspace_id: ws.clone(),
                security_mode: Some(WorkspaceSecurityMode::Plaintext),
            },
        )
        .await
        .unwrap();

    let make_req = |op_id: &str,
                    mid: Option<&str>,
                    wc: Option<Value>,
                    as_parent: Option<bool>,
                    items: Option<Value>| McpCreateRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId("invoker-1".into()),
        operation_id: Some(op_id.into()),
        prompt: Some("inspect repo".into()),
        resume: None,
        standalone: None,
        parent_conversation_id: None,
        use_current_session_as_parent: as_parent,
        work_context: wc,
        agent_config_id: Some("cfg-1".into()),
        agent_role_id: None,
        agent_role_machine_id: None,
        title: None,
        machine_id: mid.map(str::to_owned),
        delivery_mode: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items,
        defaults: None,
        wait: None,
        session_id: None,
        adapter_id: None,
        source_turn_id: None,
    };

    // 1. Local GitHub session create with omitted branch resolves remote HEAD ("trunk") & creates worktree on first execution.
    let local_ok = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_req(
                        "op-gh-local-default",
                        None,
                        Some(json!({ "kind": "github", "repo": "Org/Repo" })),
                        None,
                        None,
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let local_sid = local_ok["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("local sessionId");
    caller_launcher.wait_for_launch_count(1).await;
    let expected_local_wt = caller_repos
        .join("github---org---repo/worktrees")
        .join(local_sid);
    assert!(expected_local_wt.is_dir(), "local github worktree created");
    assert_eq!(
        fs::read_to_string(expected_local_wt.join("README.md")).unwrap(),
        "trunk-commit"
    );
    let local_meta = caller_hub
        .read_session_meta_fields_map(&ws, local_sid)
        .unwrap()
        .unwrap();
    assert_eq!(local_meta.get("isWorktree"), Some(&json!(true)));
    assert_eq!(local_meta.get("baseBranch"), Some(&json!("trunk")));

    // 2. Local GitHub session create with missing branch fails closed with BRANCH_NOT_FOUND on execution.
    let local_missing = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_req(
                        "op-gh-local-missing-branch",
                        None,
                        Some(json!({ "kind": "github", "repo": "Org/Repo", "branch": "does-not-exist" })),
                        None,
                        None,
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let local_missing_sid = local_missing["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("local missing sessionId");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let hist = caller_hub
                .read_loro_session_history_entries(&ws, local_missing_sid)
                .unwrap_or_default();
            if hist.iter().any(|e| {
                e.get("role").and_then(Value::as_str) == Some("system")
                    && e.get("items")
                        .and_then(Value::as_array)
                        .is_some_and(|items| {
                            items.iter().any(|it| {
                                it.get("meta")
                                    .and_then(|m| m.get("message"))
                                    .and_then(Value::as_str)
                                    .is_some_and(|t| t.contains("BRANCH_NOT_FOUND"))
                            })
                        })
            }) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for local BRANCH_NOT_FOUND failure notice");
    assert!(
        !caller_repos
            .join("github---org---repo/worktrees")
            .join(local_missing_sid)
            .exists(),
        "missing local branch must not leave an orphan worktree"
    );

    // 3. Invalid owner/repo injection and parent conflict fail closed with INVALID_INPUT.
    for (op_id, bad_wc, as_parent) in [
        (
            "op-gh-bad-1",
            json!({ "kind": "github", "repo": "../escape" }),
            None,
        ),
        (
            "op-gh-bad-2",
            json!({ "kind": "github", "repo": "org/repo;rm" }),
            None,
        ),
        (
            "op-gh-bad-3",
            json!({ "kind": "github", "repo": "Org/Repo" }),
            Some(true),
        ),
    ] {
        let (code, _, _) = extract_err_code(
            caller_runtime
                .execute_async(
                    &principal,
                    AppCommand::McpSessionCreate {
                        req: make_req(op_id, None, Some(bad_wc), as_parent, None),
                    },
                )
                .await
                .unwrap(),
        );
        assert_eq!(code, "INVALID_INPUT", "bad input {op_id}");
    }

    // 4. Remote GitHub session create dispatches without caller filesystem touch, and target prepares on first execution!
    let remote_ok = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_req(
                        "op-gh-remote-feature",
                        Some("machine-remote"),
                        Some(json!({ "kind": "github", "repo": "Org/Repo", "branch": "feature/topic" })),
                        None,
                        None,
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let remote_sid = remote_ok["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("remote sessionId")
        .to_string();
    let expected_remote_wt = remote_repos
        .join("github---org---repo/worktrees")
        .join(&remote_sid);
    assert!(
        !caller_repos
            .join("github---org---repo/worktrees")
            .join(&remote_sid)
            .exists()
    );
    assert!(!expected_remote_wt.exists());

    remote_runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    remote_launcher.wait_for_launch_count(1).await;
    let recorded = remote_launcher.launch_cwds.lock().unwrap().clone();
    assert!(
        recorded.iter().any(|(_, cwd)| cwd == &expected_remote_wt),
        "remote daemon should auto-prepare GitHub worktree on first execution: {recorded:?}"
    );
    assert_eq!(
        fs::read_to_string(expected_remote_wt.join("README.md")).unwrap(),
        "feature-commit"
    );

    // 5. Batch remote create with explicit branch="HEAD" resolves remote HEAD ("trunk") on target execution.
    let mut batch_req = make_req(
        "op-gh-remote-batch",
        None,
        None,
        None,
        Some(Value::Array(vec![json!({
            "machineId": "machine-remote",
            "prompt": "batch remote default branch",
            "workContext": { "kind": "github", "repo": "Org/Repo", "branch": "HEAD" },
            "agentConfigId": "cfg-1"
        })])),
    );
    batch_req.prompt = None;
    batch_req.agent_config_id = None;
    let batch_ok = extract_json_payload(
        caller_runtime
            .execute_async(&principal, AppCommand::McpSessionCreate { req: batch_req })
            .await
            .unwrap(),
    );
    let batch_sid = batch_ok["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("batch sid")
        .to_string();
    let expected_batch_wt = remote_repos
        .join("github---org---repo/worktrees")
        .join(&batch_sid);
    remote_runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    remote_launcher.wait_for_launch_count(2).await;
    assert_eq!(
        fs::read_to_string(expected_batch_wt.join("README.md")).unwrap(),
        "trunk-commit"
    );

    // 6. Remote GitHub session with missing branch fails closed with BRANCH_NOT_FOUND on target execution.
    let remote_missing = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: make_req(
                        "op-gh-remote-missing-branch",
                        Some("machine-remote"),
                        Some(json!({ "kind": "github", "repo": "Org/Repo", "branch": "missing-remote-branch" })),
                        None,
                        None,
                    ),
                },
            )
            .await
            .unwrap(),
    );
    let missing_sid = remote_missing["items"][0]["target"]["sessionId"]
        .as_str()
        .expect("missing branch sid")
        .to_string();
    remote_runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let hist = remote_hub
                .read_loro_session_history_entries(&ws, &missing_sid)
                .unwrap_or_default();
            if hist.iter().any(|e| {
                e.get("role").and_then(Value::as_str) == Some("system")
                    && e.get("items")
                        .and_then(Value::as_array)
                        .is_some_and(|items| {
                            items.iter().any(|it| {
                                it.get("meta")
                                    .and_then(|m| m.get("message"))
                                    .and_then(Value::as_str)
                                    .is_some_and(|t| t.contains("BRANCH_NOT_FOUND"))
                            })
                        })
            }) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("timed out waiting for remote BRANCH_NOT_FOUND failure notice");
    assert!(
        !remote_repos
            .join("github---org---repo/worktrees")
            .join(&missing_sid)
            .exists(),
        "missing branch must never leave an orphan worktree"
    );

    caller_runtime.shutdown().await;
    remote_runtime.shutdown().await;
}

// ---------------------------------------------------------------------------
// E2EE Cross-Machine Collaboration + Security Regression Suite
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct DeviceKeys {
    seed: [u8; 32],
    key_set: DeviceKeySet,
}

fn device_keys(seed_byte: u8) -> DeviceKeys {
    let profile = ProtocolProfile::lody_v1();
    let seed = [seed_byte; 32];
    let encryption_seed = [seed_byte.wrapping_add(0x40); 32];
    let transport_seed = [seed_byte.wrapping_add(0x80); 32];
    let key_set = derive_device_key_set(&seed, &encryption_seed, &transport_seed, &profile)
        .expect("derive device keys");
    DeviceKeys { seed, key_set }
}

struct LedgerBuilder {
    profile: ProtocolProfile,
    genesis: [u8; 32],
    records: Vec<Vec<u8>>,
    last_hash: [u8; 32],
}

impl LedgerBuilder {
    fn new(
        owner: &DeviceKeys,
        owner_user_id: loro_e2ee_core::protocol::ledger::UserId,
        owner_membership: [u8; 16],
    ) -> Self {
        let profile = ProtocolProfile::lody_v1();
        let (genesis_record, genesis) = sign_genesis_record_with_rnd(
            &owner.seed,
            &owner.key_set.bundle,
            &owner_user_id,
            &owner_membership,
            &[0x11; 32],
            &[0; RND_LEN],
            &profile,
        )
        .expect("sign genesis");
        let (capabilities, last_hash) = sign_ordinary_record_with_rnd(
            &owner.seed,
            &owner.key_set.device_id,
            &genesis,
            &Operation::DeclareCapabilities {
                capabilities: vec![1, 2],
            },
            &[0; RND_LEN],
            &profile,
        )
        .expect("declare capabilities");
        Self {
            profile,
            genesis,
            records: vec![genesis_record, capabilities],
            last_hash,
        }
    }

    fn append(&mut self, signer: &DeviceKeys, operation: Operation) {
        let (record, hash) = sign_ordinary_record_with_rnd(
            &signer.seed,
            &signer.key_set.device_id,
            &self.last_hash,
            &operation,
            &[0; RND_LEN],
            &self.profile,
        )
        .expect("sign ledger operation");
        self.records.push(record);
        self.last_hash = hash;
    }

    fn view(&self) -> LedgerView {
        let records: Vec<_> = self.records.iter().map(Vec::as_slice).collect();
        LedgerView::verify_ledger(
            self.genesis,
            &records,
            LedgerTip {
                head: self.last_hash,
                length: self.records.len() as u64,
            },
            &self.profile,
        )
        .expect("verified test ledger")
    }
}

struct MockLedgerSource {
    snapshot: RwLock<Option<VerifiedLedgerSnapshot>>,
    machine_device: DeviceKeys,
    head_reply: RwLock<Option<MachineSharingReadHeadReply>>,
    authority: Arc<LedgerAuthority>,
}

#[async_trait]
impl VerifiedLedgerSnapshotSource for MockLedgerSource {
    fn read_verified_snapshot(
        &self,
        _ws: &WorkspaceId,
    ) -> PortResult<Option<VerifiedLedgerSnapshot>> {
        Ok(self.snapshot.read().clone())
    }

    fn ledger_authority(&self) -> Arc<LedgerAuthority> {
        Arc::clone(&self.authority)
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        let genesis = self
            .snapshot
            .read()
            .as_ref()
            .expect("snapshot")
            .ledger
            .genesis();
        let read = self.authority.begin_read(workspace_id, genesis);
        self.authority
            .finish_read(read, LatestReadOutcome::Confirmed);
    }
}

impl MachineKeyProvider for MockLedgerSource {
    fn rpc_secret_seed(
        &self,
        _ws: &WorkspaceId,
        _dev: &[u8; 32],
        _k: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(Some(Zeroizing::new([0x77; 32])))
    }
    fn workspace_epoch_key(
        &self,
        _ws: &WorkspaceId,
        _dev: &[u8; 32],
        _e: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(Some(Zeroizing::new([0x42; 32])))
    }
    fn p384_private_scalar(
        &self,
        _ws: &WorkspaceId,
        dev: &[u8; 32],
    ) -> PortResult<Option<Zeroizing<[u8; 48]>>> {
        if *dev == self.machine_device.key_set.device_id {
            let p384 =
                derive_device_p384_key(&self.machine_device.seed, &ProtocolProfile::lody_v1());
            return Ok(Some(Zeroizing::new(*p384.private_scalar())));
        }
        Ok(None)
    }
}

#[async_trait]
impl MachineSharingReadPort for MockLedgerSource {
    async fn read_machine_sharing_head(
        &self,
        _scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        self.head_reply
            .read()
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "missing sharing head"))
    }
    async fn read_machine_sharing_version(
        &self,
        _scope: &MachineSharingScope,
        _rev: u64,
    ) -> PortResult<MachineSharingV4> {
        let reply = self
            .head_reply
            .read()
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "missing sharing head"))?;
        match reply {
            MachineSharingReadHeadReply::Active {
                inline_version: Some(version),
                ..
            } => Ok(*version),
            _ => Err(PortError::new(PortErrorKind::NotFound, "version missing")),
        }
    }
}

struct RevocableTrustWrapper {
    inner: Arc<LedgerE2eeWorkspaceTrust>,
    revoked_device_id: [u8; 32],
    member_revoked: AtomicBool,
}

#[async_trait]
impl E2eeWorkspaceTrustPort for RevocableTrustWrapper {
    fn ledger_authority(&self) -> Option<Arc<LedgerAuthority>> {
        self.inner.ledger_authority()
    }
    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        self.inner.read_latest_ledger(workspace_id).await;
    }
    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
        self.inner.workspace_trust(workspace_id)
    }
    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
        let mut rec = self.inner.resolve_device(workspace_id, device_id)?;
        if let Some(ref mut d) = rec
            && d.device_id == self.revoked_device_id
            && self.member_revoked.load(Ordering::SeqCst)
        {
            d.revoked = true;
        }
        Ok(rec)
    }
    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        self.inner
            .verify_ledger_position(workspace_id, ledger_position, ledger_head)
    }
    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        self.inner.rpc_secret_seed_for_key(workspace_id, key_id)
    }
    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        self.inner.workspace_epoch_key(workspace_id, epoch)
    }
    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        self.inner.read_machine_sharing_head(scope).await
    }
    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        self.inner
            .read_machine_sharing_version(scope, revision)
            .await
    }
}

struct ToggleLocalE2eeControl {
    encrypted_ws: RwLock<BTreeSet<String>>,
}

impl LocalE2eeControlPort for ToggleLocalE2eeControl {
    fn handle_local_e2ee_pairing(&self, _payload: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("test"))
    }
    fn handle_local_e2ee_reset_identity(&self, _payload: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("test"))
    }
    fn pair_remote_machine_offer(&self, _offer: &str, _json: bool) -> PortResult<Value> {
        Err(PortError::capability_unavailable("test"))
    }
    fn is_workspace_encrypted(&self, workspace_id: &str) -> bool {
        self.encrypted_ws.read().contains(workspace_id)
    }
}

#[derive(Serialize, Deserialize, Default)]
struct PersistedQuotaData {
    rows: BTreeMap<String, Vec<StoredQuotaRow>>,
}

#[derive(Serialize, Deserialize, Clone)]
struct StoredQuotaRow {
    input_id: String,
    target_machine_id: String,
}

struct FileBackedQuotaStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl FileBackedQuotaStore {
    fn open(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    fn load_locked(&self) -> PortResult<PersistedQuotaData> {
        if !self.path.exists() {
            return Ok(PersistedQuotaData::default());
        }
        let bytes = fs::read(&self.path)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        serde_json::from_slice(&bytes)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    }

    fn save_locked(&self, data: &PersistedQuotaData) -> PortResult<()> {
        let bytes = serde_json::to_vec(data)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        fs::write(&self.path, bytes)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    }

    fn scope_key(root: &MemberDerivationRootKey) -> String {
        format!(
            "{}:{}:{}:{}",
            root.workspace_id.0,
            hex::encode(root.genesis),
            root.session_id,
            root.turn_id
        )
    }
}

impl MemberDerivationQuotaStorePort for FileBackedQuotaStore {
    fn reserve_many(
        &self,
        reservations: &[MemberDerivationReservation],
        limit: usize,
    ) -> PortResult<()> {
        let _guard = self.lock.lock().expect("quota file lock");
        let mut data = self.load_locked()?;
        for res in reservations {
            let key = Self::scope_key(&res.root);
            let rows = data.rows.entry(key).or_default();
            if let Some(existing) = rows.iter().find(|r| r.input_id == res.input_id) {
                if existing.target_machine_id != res.target_machine_id.0 {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_derivation_identity_conflict",
                    ));
                }
                continue;
            }
            if rows.len() >= limit {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "e2ee_derivation_quota_exceeded: a shared member root is limited to {limit} active reservations"
                    ),
                ));
            }
            rows.push(StoredQuotaRow {
                input_id: res.input_id.clone(),
                target_machine_id: res.target_machine_id.0.clone(),
            });
        }
        self.save_locked(&data)
    }

    fn release(&self, reservation: &MemberDerivationReservation) -> PortResult<bool> {
        let _guard = self.lock.lock().expect("quota file lock");
        let mut data = self.load_locked()?;
        let key = Self::scope_key(&reservation.root);
        let Some(rows) = data.rows.get_mut(&key) else {
            return Ok(false);
        };
        let before = rows.len();
        rows.retain(|r| {
            !(r.input_id == reservation.input_id
                && r.target_machine_id == reservation.target_machine_id.0)
        });
        let removed = rows.len() != before;
        if removed {
            self.save_locked(&data)?;
        }
        Ok(removed)
    }
}

struct AllowProvenance {
    root: Option<HumanExecutionRoot>,
}

impl ContinuationProvenancePort for AllowProvenance {
    fn resolve_human_root(
        &self,
        ws: &WorkspaceId,
        src: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>> {
        Ok(self.root.as_ref().and_then(|root| {
            (root.workspace_id == *ws
                && root.session_id == src.session_id
                && root.turn_id == src.turn_id)
                .then(|| root.clone())
        }))
    }
    fn authorize_local_project(
        &self,
        _root: &HumanExecutionRoot,
        _pid: Option<&str>,
    ) -> PortResult<bool> {
        Ok(true)
    }
}

fn sign_intent(device: &DeviceKeys, subject: &ExecutionIntentSubject) -> String {
    let profile = ProtocolProfile::lody_v1();
    subject
        .sign_record_with_device_seed(&device.seed, device.key_set.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode intent")
}

fn sign_team_sharing_head(
    ws: &WorkspaceId,
    genesis: [u8; 32],
    machine_id: &MachineId,
    owner: &DeviceKeys,
    owner_membership_hex: &str,
    generation: &str,
    now_ms: u64,
) -> MachineSharingReadHeadReply {
    let profile = ProtocolProfile::lody_v1();
    let scope = MachineSharingScope {
        workspace_id: ws.clone(),
        genesis_hash: hex::encode(genesis),
        machine_id: machine_id.clone(),
        owner_membership_id: owner_membership_hex.to_string(),
        generation: generation.to_string(),
    };
    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: 1,
        previous_digest: None,
        shared_with_team: true,
        projects: Vec::new(),
        signer: hex::encode(owner.key_set.device_id),
        issued_at: now_ms,
        request_id: hex::encode([1u8; 16]),
        sessions: Vec::new(),
    };
    let policy_bytes = policy.encode_cbor().expect("encode policy");
    let signature = composite_sign(
        &owner.seed,
        &profile,
        &[0; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("sign policy");
    let bundle = &owner.key_set.bundle;
    let outer = MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: bundle.control_public_key().to_vec(),
        device_signing_public_key: bundle.signing_public_key().to_vec(),
        encryption_public_key: bundle.encryption_public_key().to_vec(),
        transport_public_key: bundle.transport_public_key().to_vec(),
        composite_signature: signature.to_vec(),
    };
    let p384 = derive_device_p384_key(&owner.seed, &profile);
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        1,
        &[0x42; 32],
        &owner.key_set.device_id,
        p384.private_scalar().as_slice(),
        &outer,
        &[1u8; CONTENT_NONCE_BYTES],
    )
    .expect("seal sharing frame");
    let digest = hex::encode(Sha256::digest(&frame));
    let version = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision: 1,
        digest: digest.clone(),
        previous_digest: None,
        request_id: hex::encode([1u8; 16]),
        frame_hex: hex::encode(frame),
    };
    MachineSharingReadHeadReply::Active {
        scope,
        revision: 1,
        digest,
        inline_version: Some(Box::new(version)),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e2ee_cross_machine_mcp_dispatch_and_fail_closed_security_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-e2ee-1".to_string());
    let caller_mid = MachineId("machine-caller".to_string());
    let remote_mid = MachineId("machine-remote".to_string());

    let owner = device_keys(1);
    let owner_machine = device_keys(2);
    let remote_machine_dev = device_keys(3);
    let member_dev = device_keys(4);
    let owner_uid_str = "teamacct1";
    let member_uid_str = "memberacct";
    let owner_ledger_uid =
        lody_runtime::e2ee_gateway::ledger_user_id_from_account_id(owner_uid_str)
            .expect("owner uid");
    let member_ledger_uid =
        lody_runtime::e2ee_gateway::ledger_user_id_from_account_id(member_uid_str)
            .expect("member uid");
    let owner_membership = [0x10; 16];
    let member_membership = [0x20; 16];

    let mut lb = LedgerBuilder::new(&owner, owner_ledger_uid, owner_membership);
    lb.append(
        &owner,
        Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: owner_machine.key_set.bundle.clone(),
            possession_digest: [0xA1; 32],
            machine_id: Some(caller_mid.0.clone()),
            replaces: None,
        },
    );
    lb.append(
        &owner,
        Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: remote_machine_dev.key_set.bundle.clone(),
            possession_digest: [0xA2; 32],
            machine_id: Some(remote_mid.0.clone()),
            replaces: None,
        },
    );
    lb.append(
        &owner,
        Operation::AdmitMember {
            membership_id: member_membership,
            request: MemberAdmission {
                request_id: [0x44; 16],
                user_id: member_ledger_uid,
                key_bundle: member_dev.key_set.bundle.clone(),
                expires_at: None,
                possession_digest: [0xA4; 32],
            },
        },
    );
    let ledger = lb.view();
    let genesis = ledger.genesis();

    let caller_machine_dev_id = owner_machine.key_set.device_id;
    let caller_generation = hex::encode(
        ledger
            .historical_device(&caller_machine_dev_id)
            .and_then(|d| d.generation_id)
            .unwrap_or(caller_machine_dev_id),
    );
    let caller_sharing_head = sign_team_sharing_head(
        &ws,
        genesis,
        &caller_mid,
        &owner,
        &hex::encode(owner_membership),
        &caller_generation,
        1_760_000_000_000,
    );
    let caller_source = Arc::new(MockLedgerSource {
        snapshot: RwLock::new(Some(VerifiedLedgerSnapshot {
            ledger: ledger.clone(),
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        })),
        machine_device: owner_machine,
        head_reply: RwLock::new(Some(caller_sharing_head)),
        authority: Arc::new(LedgerAuthority::new(Arc::new(
            lody_runtime::SystemClock::new(),
        ))),
    });
    let caller_trust: Arc<dyn E2eeWorkspaceTrustPort> = Arc::new(LedgerE2eeWorkspaceTrust::new(
        caller_mid.clone(),
        Arc::clone(&caller_source) as Arc<dyn VerifiedLedgerSnapshotSource>,
        Arc::clone(&caller_source) as Arc<dyn MachineKeyProvider>,
        Some(Arc::clone(&caller_source) as Arc<dyn MachineSharingReadPort>),
    ));

    let remote_generation = hex::encode(
        ledger
            .historical_device(&remote_machine_dev.key_set.device_id)
            .and_then(|d| d.generation_id)
            .unwrap_or(remote_machine_dev.key_set.device_id),
    );
    let sharing_head = sign_team_sharing_head(
        &ws,
        genesis,
        &remote_mid,
        &owner,
        &hex::encode(owner_membership),
        &remote_generation,
        1_760_000_000_000,
    );
    let remote_source = Arc::new(MockLedgerSource {
        snapshot: RwLock::new(Some(VerifiedLedgerSnapshot {
            ledger: ledger.clone(),
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        })),
        machine_device: remote_machine_dev,
        head_reply: RwLock::new(Some(sharing_head)),
        authority: Arc::new(LedgerAuthority::new(Arc::new(
            lody_runtime::SystemClock::new(),
        ))),
    });
    let base_remote_trust = Arc::new(LedgerE2eeWorkspaceTrust::new(
        remote_mid.clone(),
        Arc::clone(&remote_source) as Arc<dyn VerifiedLedgerSnapshotSource>,
        Arc::clone(&remote_source) as Arc<dyn MachineKeyProvider>,
        Some(Arc::clone(&remote_source) as Arc<dyn MachineSharingReadPort>),
    ));
    let remote_trust = Arc::new(RevocableTrustWrapper {
        inner: Arc::clone(&base_remote_trust),
        revoked_device_id: member_dev.key_set.device_id,
        member_revoked: AtomicBool::new(false),
    });

    let caller_dir = tmp.path().join("caller");
    let remote_dir = tmp.path().join("remote");
    fs::create_dir_all(&caller_dir).unwrap();
    fs::create_dir_all(&remote_dir).unwrap();

    let caller_hub = Arc::new(LoroEngineHub::open_dir(&caller_dir, caller_mid.clone()).unwrap());
    let remote_hub = Arc::new(LoroEngineHub::open_dir(&remote_dir, remote_mid.clone()).unwrap());
    for hub in [&caller_hub, &remote_hub] {
        hub.configure_workspace_e2ee(&ws, genesis, [0x09; 32], &[])
            .unwrap();
        seed_hub_fixtures(hub, &ws, owner_uid_str);
    }

    let backend = make_backend(Some(owner_uid_str), Vec::new());
    let caller_ctrl = Arc::new(ToggleLocalE2eeControl {
        encrypted_ws: RwLock::new(BTreeSet::from([ws.0.clone()])),
    });

    let caller_runtime = build_test_runtime(
        caller_mid.clone(),
        &caller_dir,
        Arc::clone(&caller_hub),
        Arc::new(TestOpInbox::default()),
        Arc::new(RecordingAcpLauncher::new()),
        Arc::new(GitWorktreeManager::new(caller_dir.join("repos"))),
        Arc::clone(&backend),
    )
    .with_e2ee_trust(Arc::clone(&caller_trust))
    .with_e2ee_remote_control(true)
    .with_local_e2ee_control(Arc::clone(&caller_ctrl) as Arc<dyn LocalE2eeControlPort>);

    let bridge = Arc::new(BridgedRemoteSync::new(
        Arc::clone(&caller_hub),
        Arc::clone(&remote_hub),
    ));
    caller_runtime.set_data_plane_push_sink(Arc::clone(&bridge) as Arc<dyn DataPlanePushSink>);
    caller_runtime.set_remote_sync_handle(Arc::clone(&bridge) as Arc<dyn RemoteSyncHandle>);

    let principal = caller_principal_ws(&ws, owner_uid_str);
    activate_invoker_session(&caller_runtime, &ws, owner_uid_str).await;
    let seed_invoker_cfg = json!({
        "prompt": "Seed invoker turn",
        "cliType": "builtin",
        "agentType": "claude"
    });
    let seed_invoker_digest: [u8; 32] = Sha256::digest(
        lody_core::turn_execution_content(&seed_invoker_cfg, None, None)
            .expect("invoker content")
            .as_bytes(),
    )
    .into();
    let seed_invoker_intent = sign_intent(
        &owner,
        &ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: caller_mid.0.clone(),
            scope: "invoker-1".to_string(),
            message_id: "seed-turn-1".to_string(),
            content_digest: seed_invoker_digest,
            ledger_position: ledger.position(),
            ledger_head: ledger.head(),
        },
    );
    caller_hub
        .create_loro_session_meta(
            &ws,
            "invoker-1",
            &BTreeMap::from([
                ("id".into(), json!("invoker-1")),
                ("machineId".into(), json!(caller_mid.0)),
                ("userId".into(), json!(owner_uid_str)),
                ("agentConfigId".into(), json!("cfg-1")),
                ("historyBackend".into(), json!("loro")),
            ]),
        )
        .unwrap();
    caller_hub
        .mutate_loro_session_doc(
            &ws,
            "invoker-1",
            false,
            &lody_ports::LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "seed-turn-1".into(),
                user_id: owner_uid_str.into(),
                author: None,
                status: "handled".into(),
                text: "Seed invoker turn".into(),
                items: None,
                input_config: seed_invoker_cfg,
                timestamp: "2026-01-01T00:00:00.000Z".into(),
                e2ee_intent: Some(seed_invoker_intent),
                derived_from: None,
            },
        )
        .unwrap();

    // 1. Unlocked, LedgerE2eeWorkspaceTrust-verified E2EE cross-machine create, chat, steer, and cancel SUCCEED!
    let created = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("invoker-1".into()),
                        operation_id: Some("op-e2ee-create-ok".into()),
                        prompt: Some("hello e2ee remote".into()),
                        resume: None,
                        standalone: None,
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: Some(json!({ "kind": "chat" })),
                        agent_config_id: Some("cfg-1".into()),
                        agent_role_id: None,
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: Some("machine-remote".into()),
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
                    },
                },
            )
            .await
            .unwrap(),
    );
    let remote_sid = created["items"][0]["target"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(created["state"], json!("active"));
    assert!(
        remote_hub
            .read_session_meta_fields_map(&ws, &remote_sid)
            .unwrap()
            .is_some()
    );
    // Verify Machine A signed the cross-machine turn for Machine B with MachineDerived and no derivedFrom,
    // and Machine B's trust verifier accepts it.
    let remote_entries = remote_hub
        .read_loro_session_history_entries(&ws, &remote_sid)
        .unwrap();
    let remote_user_turn = remote_entries
        .iter()
        .find(|e| e["role"] == "user")
        .expect("remote created session must have a user turn");
    assert!(
        remote_user_turn.get("derivedFrom").is_none() || remote_user_turn["derivedFrom"].is_null(),
        "owner cross-machine delegation must omit derivedFrom"
    );
    let remote_tid = remote_user_turn["id"].as_str().expect("remote turn id");
    let verified_remote = lody_runtime::verify_stored_turn_intent(
        remote_trust.as_ref(),
        &ws,
        genesis,
        &remote_mid,
        &remote_sid,
        remote_tid,
        remote_user_turn,
        false,
    )
    .expect("remote verify stored turn")
    .expect("Machine B must verify Machine A's MachineDerived signature");
    assert_eq!(verified_remote.kind, IntentKind::MachineDerived);
    assert_eq!(verified_remote.device.device_id, caller_machine_dev_id);

    let make_chat = |op_id: &str, mode: Option<&str>| McpChatRequest {
        workspace_id: ws.clone(),
        invoking_session_id: SessionId("invoker-1".into()),
        session_id: remote_sid.clone(),
        operation_id: Some(op_id.into()),
        prompt: "follow-up".into(),
        delivery_mode: mode.map(str::to_owned),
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

    let chatted = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-e2ee-chat-ok", None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(chatted["state"], json!("active"));

    let steered = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-e2ee-steer-ok", Some("steer")),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(steered["state"], json!("active"));

    let canceled = caller_runtime
        .execute_async(
            &principal,
            AppCommand::McpOperationCancel {
                req: McpOperationCancelRequest {
                    workspace_id: ws.clone(),
                    invoking_session_id: SessionId("invoker-1".into()),
                    operation_id: "op-e2ee-chat-ok".into(),
                },
            },
        )
        .await
        .unwrap();
    let cancel_payload = extract_json_payload(canceled);
    assert_eq!(cancel_payload["id"], json!("op-e2ee-chat-ok"));
    assert!(
        remote_hub
            .read_session_meta_fields_map(&ws, &remote_sid)
            .unwrap()
            .and_then(|m| m.get("lastCanceledTurn").cloned())
            .is_some(),
        "remote E2EE cancel must sync lastCanceledTurn to target hub"
    );

    remote_hub
        .mutate_loro_session_doc(
            &ws,
            &remote_sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "assistant:e2ee-running".into(),
                user_turn_id: "e2ee-running".into(),
                timestamp: "2026-01-01T00:00:00Z".into(),
                started_at: 1_767_225_600_000,
                model_info: None,
            },
        )
        .unwrap();
    bridge
        .ensure_remote_session_synced(&ws.0, &remote_sid)
        .unwrap();
    let interrupted = extract_json_payload(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-e2ee-interrupt-ok", Some("interrupt")),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(
        interrupted["delivery"], "interrupt_requested",
        "{interrupted}"
    );
    let control = remote_hub
        .read_loro_session_control(&ws, &remote_sid)
        .unwrap();
    assert_eq!(
        control.cancel_turn_id.as_deref(),
        Some("assistant:e2ee-running")
    );
    assert_eq!(control.cancel_pause_inbox, Some(false));
    assert_eq!(control.queued_count, 1);

    // 2. Unknown security mode MUST fail closed (UNSUPPORTED)!
    let ws_unknown = WorkspaceId("ws-unknown-1".to_string());
    let unknown_hub =
        Arc::new(LoroEngineHub::open_dir(tmp.path().join("unknown"), caller_mid.clone()).unwrap());
    seed_hub_fixtures(&unknown_hub, &ws_unknown, owner_uid_str);
    unknown_hub
        .flock_put_batch(
            &ws_unknown,
            &DataPlaneRoom::Meta,
            &[(
                &["workspace", "securityMode"],
                &serde_json::to_value(WorkspaceSecurityMode::Unknown).unwrap(),
            )],
        )
        .unwrap();
    unknown_hub
        .create_loro_session_meta(
            &ws_unknown,
            "unknown-target",
            &BTreeMap::from([
                ("id".into(), json!("unknown-target")),
                ("machineId".into(), json!("machine-remote")),
                ("userId".into(), json!(owner_uid_str)),
                ("agentConfigId".into(), json!("cfg-1")),
            ]),
        )
        .unwrap();
    let unknown_runtime = build_test_runtime(
        caller_mid,
        &tmp.path().join("unknown"),
        Arc::clone(&unknown_hub),
        Arc::new(TestOpInbox::default()),
        Arc::new(RecordingAcpLauncher::new()),
        Arc::new(GitWorktreeManager::new(tmp.path().join("unknown-repos"))),
        Arc::clone(&backend),
    )
    .with_e2ee_trust(Arc::clone(&caller_trust))
    .with_e2ee_remote_control(true);
    unknown_runtime.set_remote_sync_handle(Arc::clone(&bridge) as Arc<dyn RemoteSyncHandle>);
    let unknown_principal = caller_principal_ws(&ws_unknown, owner_uid_str);
    activate_invoker_session(&unknown_runtime, &ws_unknown, owner_uid_str).await;
    let (unk_create_code, _, _) = extract_err_code(
        unknown_runtime
            .execute_async(
                &unknown_principal,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws_unknown.clone(),
                        invoking_session_id: SessionId("invoker-1".into()),
                        operation_id: Some("op-unknown-create".into()),
                        prompt: Some("blocked".into()),
                        resume: None,
                        standalone: None,
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: Some(json!({ "kind": "chat" })),
                        agent_config_id: Some("cfg-1".into()),
                        agent_role_id: None,
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: Some("machine-remote".into()),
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
                    },
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(unk_create_code, "UNSUPPORTED");
    let (unk_chat_code, _, _) = extract_err_code(
        unknown_runtime
            .execute_async(
                &unknown_principal,
                AppCommand::McpSessionChat {
                    req: McpChatRequest {
                        workspace_id: ws_unknown,
                        invoking_session_id: SessionId("invoker-1".into()),
                        session_id: "unknown-target".into(),
                        operation_id: Some("op-unknown-chat".into()),
                        prompt: "blocked".into(),
                        delivery_mode: Some("steer".into()),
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
                    },
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(unk_chat_code, "UNSUPPORTED");
    drop(unknown_runtime);

    // 3. Locked, PendingWipe, Revoked, UpgradeRequired, disabled remote_control,
    // and local controller mismatch MUST all fail closed (UNSUPPORTED)!
    for lifecycle in [
        VerifiedWorkspaceLifecycle::Locked,
        VerifiedWorkspaceLifecycle::PendingWipe,
        VerifiedWorkspaceLifecycle::Revoked,
        VerifiedWorkspaceLifecycle::UpgradeRequired,
    ] {
        caller_source.snapshot.write().as_mut().unwrap().lifecycle = lifecycle;
        let (code, _, _) = extract_err_code(
            caller_runtime
                .execute_async(
                    &principal,
                    AppCommand::McpSessionChat {
                        req: make_chat(&format!("op-bad-{lifecycle:?}"), None),
                    },
                )
                .await
                .unwrap(),
        );
        assert_eq!(
            code, "UNSUPPORTED",
            "lifecycle {lifecycle:?} must fail closed"
        );
    }
    caller_source.snapshot.write().as_mut().unwrap().lifecycle = VerifiedWorkspaceLifecycle::Ready;
    caller_ctrl.encrypted_ws.write().clear();
    let (mismatch_code, _, _) = extract_err_code(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-ctrl-mismatch", None),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(mismatch_code, "UNSUPPORTED");
    caller_ctrl.encrypted_ws.write().insert(ws.0.clone());

    caller_runtime.set_e2ee_remote_control_enabled(false);
    let (disabled_code, _, _) = extract_err_code(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-rc-disabled", Some("steer")),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(disabled_code, "UNSUPPORTED");
    let (interrupt_code, _, _) = extract_err_code(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionChat {
                    req: make_chat("op-rc-interrupt-disabled", Some("interrupt")),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(interrupt_code, "UNSUPPORTED");
    assert_eq!(
        remote_hub
            .read_loro_session_control(&ws, &remote_sid)
            .unwrap(),
        control
    );
    caller_runtime.set_e2ee_remote_control_enabled(true);

    // 3b. Member-rooted cross-machine delegation from Machine A -> Machine B MUST be refused
    // even when the member's signed turn sits inside the owner's own session (`invoker-1`).
    let member_drive_cfg = json!({
        "prompt": "member driving turn in shared session",
        "cliType": "builtin",
        "agentType": "claude"
    });
    let member_drive_digest: [u8; 32] = Sha256::digest(
        lody_core::turn_execution_content(&member_drive_cfg, None, None)
            .expect("member content")
            .as_bytes(),
    )
    .into();
    let member_drive_intent = sign_intent(
        &member_dev,
        &ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: "machine-caller".to_string(),
            scope: "invoker-1".to_string(),
            message_id: "member-drive-1".to_string(),
            content_digest: member_drive_digest,
            ledger_position: ledger.position(),
            ledger_head: ledger.head(),
        },
    );
    caller_hub
        .mutate_loro_session_doc(
            &ws,
            "invoker-1",
            false,
            &lody_ports::LoroSessionDocMutation::AppendSignedUserTurn {
                turn_id: "member-drive-1".into(),
                user_id: member_uid_str.into(),
                author: None,
                status: "handled".into(),
                text: "member driving turn in shared session".into(),
                items: None,
                input_config: member_drive_cfg,
                timestamp: "2026-01-01T00:00:01.000Z".into(),
                e2ee_intent: Some(member_drive_intent),
                derived_from: None,
            },
        )
        .unwrap();
    let (member_root_code, member_root_msg, _) = extract_err_code(
        caller_runtime
            .execute_async(
                &principal,
                AppCommand::McpSessionCreate {
                    req: McpCreateRequest {
                        workspace_id: ws.clone(),
                        invoking_session_id: SessionId("invoker-1".into()),
                        operation_id: Some("op-e2ee-member-root-xmachine-refused".into()),
                        prompt: Some("member-rooted must not delegate A->B".into()),
                        resume: None,
                        standalone: None,
                        parent_conversation_id: None,
                        use_current_session_as_parent: None,
                        work_context: Some(json!({ "kind": "chat" })),
                        agent_config_id: Some("cfg-1".into()),
                        agent_role_id: None,
                        agent_role_machine_id: None,
                        title: None,
                        machine_id: Some("machine-remote".into()),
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
                        source_turn_id: Some("member-drive-1".into()),
                    },
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(
        member_root_code, "SESSION_PERMISSION_DENIED",
        "expected SESSION_PERMISSION_DENIED for unsupported cross-machine member delegation, got {member_root_code}: {member_root_msg}"
    );
    assert!(
        member_root_msg.contains("e2ee_derivation_cross_machine_unsupported"),
        "member-rooted A->B delegation must fail with e2ee_derivation_cross_machine_unsupported, got: {member_root_msg}"
    );

    // 4. Target daemon `E2eeRemoteRpcGateway` + `RealtimeJournal` + `MemberDerivationQuota`:
    // enforce ExecutionIntentV2 signature verification, revoked device denial, and non-Owner 20-cap!
    let quota_path = tmp.path().join("quota-store.json");
    let member_root_initial = HumanExecutionRoot {
        workspace_id: ws.clone(),
        genesis,
        session_id: remote_sid.clone(),
        turn_id: "turn-active-1".into(),
        requester: lody_ports::UserId(member_uid_str.to_string()),
        target_machine_id: remote_mid.clone(),
        owner: false,
    };
    let quota = Arc::new(MemberDerivationQuota::new(
        remote_mid.clone(),
        Arc::new(FileBackedQuotaStore::open(quota_path.clone())),
        Arc::new(AllowProvenance {
            root: Some(member_root_initial),
        }),
    ));
    let journal = Arc::new(RealtimeJournal::new(Arc::new(
        InMemoryRealtimeJournalStore::default(),
    )));

    let remote_trust_port: Arc<dyn E2eeWorkspaceTrustPort> = Arc::clone(&remote_trust) as _;
    let remote_runtime = build_test_runtime(
        remote_mid.clone(),
        &remote_dir,
        Arc::clone(&remote_hub),
        Arc::new(TestOpInbox::default()),
        Arc::new(RecordingAcpLauncher::new()),
        Arc::new(GitWorktreeManager::new(remote_dir.join("repos"))),
        backend,
    )
    .with_e2ee_trust(remote_trust_port)
    .with_e2ee_remote_control(true)
    .with_realtime_journal(journal)
    .with_member_derivation_quota(quota);
    let exec: Arc<dyn E2eeBusinessRpcExecutor> = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
        Arc::new(remote_runtime.clone()) as Arc<dyn ApplicationService>,
        None,
        remote_mid.clone(),
        None,
    ));
    remote_runtime
        .e2ee_gateway()
        .set_business_rpc_executor(Arc::clone(&exec));

    let _authority_check = MachineExecutionIntentAuthority::new(base_remote_trust);
    let tip_pos = ledger.position();
    let tip_head = ledger.head();
    let steer_params = json!({
        "sessionId": remote_sid,
        "expectedTurnId": "turn-active-1",
        "userTurnId": "user-steer-0",
        "userId": member_uid_str,
        "timestamp": "2026-12-15T00:00:00.000Z",
        "inputConfig": { "prompt": "hi" }
    });

    // Missing ExecutionIntentV2 MUST fail closed!
    let missing_intent_err = remote_runtime
        .e2ee_gateway()
        .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
            workspace_id: ws.clone(),
            machine_id: remote_mid.clone(),
            request_id: "req-no-intent".into(),
            method: "session/steer".into(),
            params: steer_params.clone(),
            requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
            e2ee_intent: None,
        })
        .await
        .unwrap_err();
    assert_eq!(missing_intent_err.kind, PortErrorKind::Unauthorized);

    // Tampered ExecutionIntentV2 MUST fail closed!
    let bad_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: remote_mid.0.clone(),
        scope: remote_sid.clone(),
        message_id: "req-tampered".into(),
        content_digest: canonical_intent_digest(&json!({
            "v": 1,
            "method": "session/steer",
            "params": { "wrong": true }
        }))
        .unwrap(),
        ledger_position: tip_pos,
        ledger_head: tip_head,
    };
    let bad_intent = sign_intent(&member_dev, &bad_subject);
    let tampered_err = remote_runtime
        .e2ee_gateway()
        .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
            workspace_id: ws.clone(),
            machine_id: remote_mid.clone(),
            request_id: "req-tampered".into(),
            method: "session/steer".into(),
            params: steer_params,
            requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
            e2ee_intent: Some(bad_intent),
        })
        .await
        .unwrap_err();
    assert!(matches!(
        tampered_err.kind,
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden | PortErrorKind::InvalidInput
    ));

    // Non-Owner 20-derivation persistent quota: 20 derived RPCs under a verified human root succeed, 21st denied!
    for i in 0..20usize {
        let req_id = format!("req-member-{i}");
        let p = json!({
            "sessionId": remote_sid,
            "rootTurnId": "turn-active-1",
            "expectedTurnId": "turn-active-1",
            "userTurnId": format!("user-steer-{i}"),
            "userId": member_uid_str,
            "timestamp": "2026-12-15T00:00:00.000Z",
            "inputConfig": { "prompt": format!("hi-{i}") }
        });
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: remote_mid.0.clone(),
            scope: remote_sid.clone(),
            message_id: req_id.clone(),
            content_digest: canonical_intent_digest(&json!({
                "v": 1,
                "method": "session/steer",
                "params": p,
            }))
            .unwrap(),
            ledger_position: tip_pos,
            ledger_head: tip_head,
        };
        let intent = sign_intent(&member_dev, &subject);
        let res = remote_runtime
            .e2ee_gateway()
            .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: remote_mid.clone(),
                request_id: req_id,
                method: "session/steer".into(),
                params: p,
                requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .expect("member derivation within 20 limit should pass gateway + quota");
        assert_eq!(res["type"], json!("session/steer_response"));
    }

    // Reopen quota store to prove persistence across restart, then attempt #21!
    let member_root = HumanExecutionRoot {
        workspace_id: ws.clone(),
        genesis,
        session_id: remote_sid.clone(),
        turn_id: "turn-active-1".into(),
        requester: lody_ports::UserId(member_uid_str.to_string()),
        target_machine_id: remote_mid.clone(),
        owner: false,
    };
    let restarted_quota = Arc::new(MemberDerivationQuota::new(
        remote_mid.clone(),
        Arc::new(FileBackedQuotaStore::open(quota_path)),
        Arc::new(AllowProvenance {
            root: Some(member_root),
        }),
    ));
    remote_runtime.set_member_derivation_quota(restarted_quota);
    let req_21 = "req-member-20".to_string();
    let p_21 = json!({
        "sessionId": remote_sid,
        "rootTurnId": "turn-active-1",
        "expectedTurnId": "turn-active-1",
        "userTurnId": "user-steer-20",
        "userId": member_uid_str,
        "timestamp": "2026-12-15T00:00:00.000Z",
        "inputConfig": { "prompt": "hi-20" }
    });
    let subject_21 = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: remote_mid.0.clone(),
        scope: remote_sid.clone(),
        message_id: req_21.clone(),
        content_digest: canonical_intent_digest(&json!({
            "v": 1,
            "method": "session/steer",
            "params": p_21,
        }))
        .unwrap(),
        ledger_position: tip_pos,
        ledger_head: tip_head,
    };
    let intent_21 = sign_intent(&member_dev, &subject_21);
    let quota_err = remote_runtime
        .e2ee_gateway()
        .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
            workspace_id: ws.clone(),
            machine_id: remote_mid.clone(),
            request_id: req_21,
            method: "session/steer".into(),
            params: p_21,
            requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
            e2ee_intent: Some(intent_21),
        })
        .await
        .expect_err("21st non-owner derivation must be rejected even after restart");
    assert_eq!(quota_err.kind, PortErrorKind::Forbidden);
    assert!(
        quota_err
            .message()
            .contains("e2ee_derivation_quota_exceeded")
    );

    // Owner remains unbounded!
    let req_owner = "req-owner-21".to_string();
    let p_owner = json!({
        "sessionId": remote_sid,
        "turnId": "turn-active-1"
    });
    let owner_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: remote_mid.0.clone(),
        scope: remote_sid.clone(),
        message_id: req_owner.clone(),
        content_digest: canonical_intent_digest(&json!({
            "v": 1,
            "method": "session/cancel",
            "params": p_owner,
        }))
        .unwrap(),
        ledger_position: tip_pos,
        ledger_head: tip_head,
    };
    let owner_intent = sign_intent(&owner, &owner_subject);
    let owner_res = remote_runtime
        .e2ee_gateway()
        .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
            workspace_id: ws.clone(),
            machine_id: remote_mid.clone(),
            request_id: req_owner,
            method: "session/cancel".into(),
            params: p_owner,
            requester_device_id_hex: hex::encode(owner.key_set.device_id),
            e2ee_intent: Some(owner_intent),
        })
        .await
        .expect("owner remote cancel succeeds");
    assert_eq!(owner_res["type"], json!("session/cancel_response"));

    // Revoked device MUST be refused fail-closed!
    remote_trust.member_revoked.store(true, Ordering::SeqCst);
    let rev_req = "req-revoked-member".to_string();
    let rev_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: ws.0.clone(),
        target_machine_id: remote_mid.0.clone(),
        scope: remote_sid.clone(),
        message_id: rev_req.clone(),
        content_digest: canonical_intent_digest(&json!({
            "v": 1,
            "method": "session/cancel",
            "params": { "sessionId": remote_sid, "turnId": "turn-active-1" },
        }))
        .unwrap(),
        ledger_position: tip_pos,
        ledger_head: tip_head,
    };
    let rev_intent = sign_intent(&member_dev, &rev_subject);
    let rev_err = remote_runtime
        .e2ee_gateway()
        .authorize_and_execute_async(RemoteE2eeRpcEnvelope {
            workspace_id: ws.clone(),
            machine_id: remote_mid.clone(),
            request_id: rev_req,
            method: "session/cancel".into(),
            params: json!({ "sessionId": remote_sid, "turnId": "turn-active-1" }),
            requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
            e2ee_intent: Some(rev_intent),
        })
        .await
        .expect_err("revoked member device must be denied");
    assert_eq!(rev_err.kind, PortErrorKind::Forbidden);

    drop(exec);
    caller_runtime.shutdown().await;
    remote_runtime.shutdown().await;
}
