use lody_app::{ApplicationService, ErrorCode, LocalE2eeControlPort, PortError, PortResult};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort,
    DiffCaptureScope, DiffStorePort, EnginePort, HistoryPort, HistoryTurnRecord, InboxStorePort,
    InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineId, ManagedArtifactSource,
    PermissionDecision, PortErrorKind, ProjectStorePort, SequentialIdGenerator, SessionId,
    StaticMachineIdentity, SteerVerdict, StorageLeaseMode, SubmissionStage, TurnDiffSummary,
    TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
    UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock, WorkspaceId, WorktreeLease,
    WorktreePort,
};
use lody_runtime::e2ee_gateway::{
    ContinuationSourceTurn, HumanExecutionRoot, InMemoryMemberDerivationQuotaStore,
    InMemoryRealtimeJournalStore,
};
use lody_runtime::{
    ContinuationProvenancePort, DaemonDependencies, DaemonRuntime, MemberDerivationQuota,
    RealtimeJournal,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct NoopInbox;
impl InboxStorePort for NoopInbox {
    fn store_name(&self) -> &'static str {
        "noop"
    }
    fn admit_turn(
        &self,
        _: &lody_ports::AdmittedTurnInput,
    ) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
        Ok(None)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &TurnId,
        _: SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct NoopHistory;
impl HistoryPort for NoopHistory {
    fn backend_name(&self) -> &'static str {
        "noop"
    }
    fn is_user_turn_durable(&self, _: &WorkspaceId, _: &SessionId, _: &TurnId) -> PortResult<bool> {
        Ok(true)
    }
    fn read_session_turns(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Vec<HistoryTurnRecord>> {
        Ok(Vec::new())
    }
    fn upsert_turn_record(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &HistoryTurnRecord,
    ) -> PortResult<()> {
        Ok(())
    }
}

#[derive(Default)]
struct NoopProjects;
impl ProjectStorePort for NoopProjects {
    fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
        Err(PortError::capability_unavailable("projects"))
    }
    fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(None)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(Vec::new())
    }
}

#[derive(Default)]
struct NoopDiffs;
impl DiffStorePort for NoopDiffs {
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

struct NoopArtifacts(ManagedArtifactSource);
impl ArtifactRegistryPort for NoopArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
        Err(PortError::capability_unavailable("artifacts"))
    }
}

struct NoopSession;
impl AcpSessionPort for NoopSession {
    fn acp_session_id(&self) -> &str {
        "noop"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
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

struct NoopAcp;
impl AcpLauncherPort for NoopAcp {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _: &AcpSpawnSpec,
        _: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Ok(Box::new(NoopSession))
    }
}

struct NoopWorktree;
impl WorktreePort for NoopWorktree {
    fn supports_git_worktree(&self) -> bool {
        false
    }
    fn acquire_worktree(
        &self,
        pid: &LocalProjectId,
        root: &Path,
        sid: &SessionId,
        base: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        Ok(WorktreeLease {
            session_id: sid.clone(),
            project_id: pid.clone(),
            branch_name: "main".to_string(),
            base_branch: base.map(ToOwned::to_owned),
            worktree_path: root.to_path_buf(),
        })
    }
    fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
        Ok(())
    }
}

struct NoopProvenance;
impl ContinuationProvenancePort for NoopProvenance {
    fn resolve_human_root(
        &self,
        _: &WorkspaceId,
        _: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>> {
        Ok(None)
    }
    fn authorize_local_project(&self, _: &HumanExecutionRoot, _: Option<&str>) -> PortResult<bool> {
        Ok(false)
    }
}

fn build_test_runtime() -> DaemonRuntime {
    let machine_id = MachineId("m-e2ee-control-test".to_string());
    let hub = LoroEngineHub::in_memory(machine_id.clone());
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(hub));
    DaemonRuntime::new(DaemonDependencies {
        machine_id: machine_id.clone(),
        identity: Arc::new(StaticMachineIdentity(machine_id)),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiffs),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        ids: Arc::new(SequentialIdGenerator::default()),
    })
}

#[derive(Default)]
struct RecordingLocalE2eeControl {
    pairing_calls: Mutex<Vec<Value>>,
    reset_calls: Mutex<Vec<Value>>,
    offer_calls: Mutex<Vec<(String, bool)>>,
    fail_pairing_with_conflict: bool,
    custom_summary: Option<Value>,
}

impl LocalE2eeControlPort for RecordingLocalE2eeControl {
    fn handle_local_e2ee_pairing(&self, payload: Value) -> PortResult<Value> {
        self.pairing_calls
            .lock()
            .expect("pairing calls lock")
            .push(payload.clone());
        if self.fail_pairing_with_conflict {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }
        Ok(json!({
            "ok": true,
            "kind": "pairing",
            "echo": payload,
        }))
    }

    fn handle_local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value> {
        self.reset_calls
            .lock()
            .expect("reset calls lock")
            .push(payload.clone());
        Ok(json!({
            "ok": true,
            "kind": "reset",
            "echo": payload,
        }))
    }

    fn pair_remote_machine_offer(&self, offer_token: &str, json_output: bool) -> PortResult<Value> {
        self.offer_calls
            .lock()
            .expect("offer calls lock")
            .push((offer_token.to_string(), json_output));
        Ok(json!({
            "workspaceId": "ws-paired",
            "reference": "acct-1/ws-paired",
            "jsonOutput": json_output,
        }))
    }

    fn e2ee_doctor_summary(&self) -> Value {
        self.custom_summary
            .clone()
            .unwrap_or_else(|| json!({ "enabled": false, "workspaces": [] }))
    }
}

struct DefaultDoctorPort;
impl LocalE2eeControlPort for DefaultDoctorPort {
    fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
        Ok(json!({ "ok": true }))
    }
    fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
        Ok(json!({ "ok": true }))
    }
    fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
        Ok(json!({ "ok": true }))
    }
}

#[test]
fn runtime_without_local_e2ee_control_fails_closed_and_reports_disabled_doctor_summary() {
    let runtime = build_test_runtime();
    let service: &dyn ApplicationService = &runtime;

    for err in [
        service
            .local_e2ee_pairing(json!({ "type": "prepare" }))
            .expect_err("pairing must fail closed without LocalE2eeControlPort"),
        service
            .local_e2ee_reset_identity(json!({ "workspaceId": "ws-1" }))
            .expect_err("reset must fail closed without LocalE2eeControlPort"),
        service
            .pair_remote_machine_offer("offer-token-1", true)
            .expect_err("offer claim must fail closed without LocalE2eeControlPort"),
    ] {
        assert_eq!(err.code(), ErrorCode::CapabilityUnavailable);
        assert_eq!(err.message(), "e2ee_pairing_unavailable");
    }

    assert_eq!(
        service.e2ee_doctor_summary(),
        json!({ "enabled": false, "workspaces": [] })
    );
    assert!(runtime.local_e2ee_control().is_none());
    assert!(runtime.realtime_journal().is_none());
    assert!(runtime.member_derivation_quota().is_none());
}

#[test]
fn runtime_forwards_local_e2ee_control_port_and_binds_gateway_stores() {
    let control = Arc::new(RecordingLocalE2eeControl {
        custom_summary: Some(json!({
            "enabled": true,
            "workspaces": [{ "workspaceId": "ws-paired", "state": "ready" }],
        })),
        ..Default::default()
    });
    let journal = Arc::new(RealtimeJournal::new(Arc::new(
        InMemoryRealtimeJournalStore::new(),
    )));
    let quota = Arc::new(MemberDerivationQuota::new(
        MachineId("m-e2ee-control-test".to_string()),
        Arc::new(InMemoryMemberDerivationQuotaStore::new()),
        Arc::new(NoopProvenance),
    ));

    let runtime = build_test_runtime()
        .with_local_e2ee_control(Arc::clone(&control) as Arc<dyn LocalE2eeControlPort>)
        .with_realtime_journal(Arc::clone(&journal))
        .with_member_derivation_quota(Arc::clone(&quota));
    let service: &dyn ApplicationService = &runtime;

    let pairing_payload = json!({ "type": "prepare", "workspaceId": "ws-paired" });
    let pairing_res = service
        .local_e2ee_pairing(pairing_payload.clone())
        .expect("pairing forwards");
    assert_eq!(
        pairing_res,
        json!({ "ok": true, "kind": "pairing", "echo": pairing_payload })
    );

    let reset_payload = json!({ "workspaceId": "ws-paired", "machineId": "m-e2ee-control-test" });
    let reset_res = service
        .local_e2ee_reset_identity(reset_payload.clone())
        .expect("reset forwards");
    assert_eq!(
        reset_res,
        json!({ "ok": true, "kind": "reset", "echo": reset_payload })
    );

    let offer_res = service
        .pair_remote_machine_offer("offer-abc-123", false)
        .expect("offer forwards");
    assert_eq!(
        offer_res,
        json!({
            "workspaceId": "ws-paired",
            "reference": "acct-1/ws-paired",
            "jsonOutput": false,
        })
    );
    assert_eq!(
        service.e2ee_doctor_summary(),
        json!({
            "enabled": true,
            "workspaces": [{ "workspaceId": "ws-paired", "state": "ready" }],
        })
    );

    assert_eq!(control.pairing_calls.lock().unwrap().len(), 1);
    assert_eq!(control.reset_calls.lock().unwrap().len(), 1);
    assert_eq!(
        *control.offer_calls.lock().unwrap(),
        vec![("offer-abc-123".to_string(), false)]
    );

    // Runtime setters also work post-construction and update gateway state cleanly.
    runtime.set_e2ee_remote_control_enabled(false);
    assert!(!runtime.e2ee_gateway().is_remote_control_enabled());
    runtime.set_e2ee_remote_control_enabled(true);
    assert!(runtime.e2ee_gateway().is_remote_control_enabled());

    assert!(runtime.realtime_journal().is_some());
    assert!(runtime.e2ee_gateway().realtime_journal().is_some());
    assert!(runtime.member_derivation_quota().is_some());
    assert!(runtime.e2ee_gateway().member_derivation_quota().is_some());

    let failing_control = Arc::new(RecordingLocalE2eeControl {
        fail_pairing_with_conflict: true,
        ..Default::default()
    });
    runtime.set_local_e2ee_control(failing_control);
    let err = service
        .local_e2ee_pairing(json!({ "type": "activate" }))
        .expect_err("handler error should propagate");
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert_eq!(err.message(), "e2ee_conflict");

    runtime.set_local_e2ee_control(Arc::new(DefaultDoctorPort));
    assert_eq!(
        service.e2ee_doctor_summary(),
        json!({ "enabled": false, "workspaces": [] })
    );
}
