use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{
    ApplicationService, BackendProfile, EntitlementStatus, LocalE2eeControlPort,
    LocalProjectRecord, MachineId, PortError, PortResult, ProfileId, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort,
    BackendNetworkPolicy, BackendPort, CapabilitySet, ControlPlanePort, DataPlaneSyncPort,
    DiffCaptureScope, DiffStorePort, EntitlementPort, HistoryPort, HistoryTurnRecord,
    InboxStorePort, InstalledArtifact, LocalProjectId, ManagedArtifactSource, PermissionDecision,
    PlatformCapability, ProjectStorePort, SequentialIdGenerator, StaticMachineIdentity,
    SteerVerdict, StorageLeaseMode, StreamsSyncToken, SubmissionStage, TurnDiffSummary, TurnId,
    UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
    UnavailablePrPollerStore, UnavailablePtyPort, UnavailableScheduleLedger,
    UnavailableScheduleRepo, VirtualClock, WellKnownDiscoveryDocument, WorktreePort,
};
use lody_runtime::e2ee_gateway::{DaemonE2eeBusinessRpcExecutor, E2eeBusinessRpcExecutor};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::GitWorktreeManager;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;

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

struct InMemoryProjects(parking_lot::Mutex<BTreeMap<LocalProjectId, LocalProjectRecord>>);
impl ProjectStorePort for InMemoryProjects {
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        let rec = LocalProjectRecord {
            project_id: LocalProjectId(name.to_string()),
            name: name.to_string(),
            root_path: root.to_path_buf(),
            git_summary: None,
        };
        self.0.lock().insert(rec.project_id.clone(), rec.clone());
        Ok(rec)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.0.lock().values().cloned().collect())
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.0.lock().get(id).cloned())
    }
}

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

struct DummyControl;
impl ControlPlanePort for DummyControl {
    fn verify_machine_access(
        &self,
        _: &lody_ports::MachineAccessCheck,
    ) -> PortResult<lody_ports::MachineAccessDecision> {
        Err(PortError::capability_unavailable("control"))
    }
    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Err(PortError::capability_unavailable("control"))
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("control"))
    }
    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }
}

struct ToggleEntitlement {
    allow_large_download: Arc<AtomicBool>,
}

impl EntitlementPort for ToggleEntitlement {
    fn workspace_entitlement(&self, _: &WorkspaceId) -> PortResult<EntitlementStatus> {
        Ok(EntitlementStatus::Active)
    }

    fn allows_large_file_download(&self, _: &WorkspaceId) -> PortResult<bool> {
        Ok(self.allow_large_download.load(Ordering::SeqCst))
    }
}

struct ToggleBackend {
    profile: BackendProfile,
    control: DummyControl,
    entitlement: ToggleEntitlement,
}

impl BackendPort for ToggleBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control
    }
    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        Some(&self.entitlement)
    }
}

struct ToggleE2eeControl {
    encrypted: Arc<AtomicBool>,
}

impl LocalE2eeControlPort for ToggleE2eeControl {
    fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn is_workspace_encrypted(&self, _: &str) -> bool {
        self.encrypted.load(Ordering::SeqCst)
    }
}

struct Harness {
    _tmp: TempDir,
    runtime: DaemonRuntime,
    ws: WorkspaceId,
    sid: SessionId,
    machine_id: MachineId,
    repo_root: PathBuf,
    outside_dir: PathBuf,
    paid_plan: Arc<AtomicBool>,
    workspace_encrypted: Arc<AtomicBool>,
}

impl Harness {
    fn new(with_backend: bool) -> Self {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("data");
        let repo_root = tmp.path().join("repo");
        let outside_dir = tmp.path().join("outside");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&repo_root).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let ws = WorkspaceId("ws_files".to_string());
        let sid = SessionId("sess_files".to_string());
        let machine_id = MachineId("mach_files".to_string());

        let hub = LoroEngineHub::open_dir(&data_dir, machine_id.clone()).unwrap();
        let projects = Arc::new(InMemoryProjects(parking_lot::Mutex::new(BTreeMap::new())));
        let project = projects.register_project("repo", &repo_root).unwrap();
        let worktree: Arc<dyn WorktreePort> =
            Arc::new(GitWorktreeManager::new(tmp.path().join("worktrees")));

        let paid_plan = Arc::new(AtomicBool::new(true));
        let workspace_encrypted = Arc::new(AtomicBool::new(false));
        let backend: Option<Arc<dyn BackendPort>> = with_backend.then(|| {
            Arc::new(ToggleBackend {
                profile: BackendProfile {
                    profile_id: ProfileId("test".into()),
                    server_origin: "https://example.invalid".into(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "test".into(),
                        control_api_url: "https://example.invalid".into(),
                        auth_issuer_url: "https://example.invalid".into(),
                        site_origin: None,
                        auth_methods: vec![],
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::new([PlatformCapability::Billing]),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                control: DummyControl,
                entitlement: ToggleEntitlement {
                    allow_large_download: Arc::clone(&paid_plan),
                },
            }) as Arc<dyn BackendPort>
        });

        let deps = DaemonDependencies {
            machine_id: machine_id.clone(),
            identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
            default_cwd: tmp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            inbox: Arc::new(NoopInbox),
            history: Arc::new(NoopHistory),
            projects,
            worktree,
            diff_store: Arc::new(NoopDiffs),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            backend,
            clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            storage_lease: None,
        };
        let runtime = DaemonRuntime::new(deps)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
            .with_local_e2ee_control(Arc::new(ToggleE2eeControl {
                encrypted: Arc::clone(&workspace_encrypted),
            }));

        let meta_fields: BTreeMap<String, Value> = BTreeMap::from([
            ("machineId".to_string(), json!(machine_id.0)),
            ("isArchived".to_string(), json!(false)),
            ("isDeleted".to_string(), json!(false)),
            (
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": project.project_id.0,
                    "useWorktree": false,
                }),
            ),
        ]);
        hub.create_loro_session_meta(&ws, &sid.0, &meta_fields)
            .unwrap();

        Self {
            _tmp: tmp,
            runtime,
            ws,
            sid,
            machine_id,
            repo_root,
            outside_dir,
            paid_plan,
            workspace_encrypted,
        }
    }

    fn local_caller(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: Some(1234),
            account_id: Some(UserId("usr_owner".to_string())),
        }
    }

    fn remote_member(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("prof_1".to_string()),
            user_id: UserId("usr_owner".to_string()),
        }
    }

    fn encrypted_member(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId("prof_1".to_string()),
            account_id: UserId("usr_owner".to_string()),
            execution_user_id: UserId("usr_owner".to_string()),
            device_pubkey_hex: "00".repeat(32),
        }
    }

    fn call(&self, caller: &VerifiedPrincipal, method: &str, params: Value) -> Value {
        self.runtime
            .code_collab_extended_rpc(caller, &self.ws, None, method, &params)
            .expect("rpc ok")
    }
}

fn attachment_json(machine_id: &str, path: &Path, file_name: &str, size_bytes: usize) -> Value {
    json!({
        "type": "local_attachment",
        "machineId": machine_id,
        "path": path.to_string_lossy(),
        "kind": "file",
        "fileName": file_name,
        "mimeType": "application/octet-stream",
        "sizeBytes": size_bytes,
    })
}

fn git_in(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
fn local_attachment_download_chunks_and_enforces_machine_size_and_revision() {
    let h = Harness::new(true);
    let outside_file = h.outside_dir.join("report.bin");
    let payload: Vec<u8> = (0..(512 * 1024 + 137)).map(|i| (i % 251) as u8).collect();
    fs::write(&outside_file, &payload).unwrap();

    // Only LocalHost can download an owner-local attachment outside the workspace root.
    let local = h.local_caller();
    let att = attachment_json(&h.machine_id.0, &outside_file, "report.bin", payload.len());
    let first = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(first["status"], "ok", "{first}");
    assert_eq!(first["path"], "report.bin");
    assert_eq!(first["sizeBytes"], payload.len());
    let rev = first["revision"].as_str().unwrap().to_string();
    let mut collected = STANDARD.decode(first["data"].as_str().unwrap()).unwrap();
    let next_offset = collected.len();

    let second = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": next_offset,
            "revision": rev,
        }),
    );
    assert_eq!(second["status"], "ok", "{second}");
    collected.extend(STANDARD.decode(second["data"].as_str().unwrap()).unwrap());
    assert_eq!(collected, payload);

    // ConnectedMember (plaintext remote over Streams) is restricted to workspace-contained,
    // plan-gated downloads even when supplying a local_attachment object.
    let remote = h.remote_member();
    let remote_outside = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_outside["status"], "error", "{remote_outside}");
    assert_eq!(remote_outside["code"], "invalid_path", "{remote_outside}");

    let inside_file = h.repo_root.join("inside-report.bin");
    fs::write(&inside_file, &payload).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_file, h.repo_root.join("escape-att.bin")).unwrap();
    let inside_att = attachment_json(
        &h.machine_id.0,
        &inside_file,
        "inside-report.bin",
        payload.len(),
    );
    #[cfg(unix)]
    {
        let remote_escape = h.call(
            &remote,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "escape-att.bin",
                "attachment": attachment_json(
                    &h.machine_id.0,
                    &h.repo_root.join("escape-att.bin"),
                    "escape-att.bin",
                    payload.len(),
                ),
                "offset": 0,
            }),
        );
        assert_eq!(remote_escape["status"], "error", "{remote_escape}");
        assert_eq!(remote_escape["code"], "path_not_allowed", "{remote_escape}");
    }
    h.paid_plan.store(false, Ordering::SeqCst);
    let remote_unpaid = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "inside-report.bin",
            "attachment": inside_att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_unpaid["status"], "error", "{remote_unpaid}");
    assert_eq!(
        remote_unpaid["code"], "paid_plan_required",
        "{remote_unpaid}"
    );

    h.paid_plan.store(true, Ordering::SeqCst);
    let remote_inside = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "inside-report.bin",
            "attachment": inside_att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_inside["status"], "ok", "{remote_inside}");
    assert_eq!(remote_inside["sizeBytes"], payload.len());

    // Wrong machineId, relative path, malformed attachment, missing file, directory, stale rev, offset > size.
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": attachment_json("other_machine", &outside_file, "report.bin", payload.len()),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": attachment_json(&h.machine_id.0, Path::new("rel/report.bin"), "report.bin", 1),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": json!({ "type": "local_attachment", "machineId": h.machine_id.0 }),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "missing.bin",
                "attachment": attachment_json(&h.machine_id.0, &h.outside_dir.join("missing.bin"), "missing.bin", 1),
                "offset": 0,
            })
        )["code"],
        "file_not_found"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "dir",
                "attachment": attachment_json(&h.machine_id.0, &h.outside_dir, "dir", 0),
                "offset": 0,
            })
        )["code"],
        "not_a_file"
    );
    let att = attachment_json(&h.machine_id.0, &outside_file, "report.bin", payload.len());
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": 0,
                "revision": "0".repeat(64),
            })
        )["code"],
        "file_changed"
    );
    let ok = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": payload.len() + 1,
                "revision": ok["revision"],
            })
        )["code"],
        "file_changed"
    );

    // Sparse > 100 MiB file is rejected as too_large without reading into memory.
    let huge = h.outside_dir.join("huge.bin");
    fs::File::create(&huge)
        .unwrap()
        .set_len(100 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "huge.bin",
                "attachment": attachment_json(&h.machine_id.0, &huge, "huge.bin", 100 * 1024 * 1024 + 1),
                "offset": 0,
            })
        )["code"],
        "too_large"
    );

    // Encrypted workspace refuses owner-local attachment download on local/plaintext callers.
    h.workspace_encrypted.store(true, Ordering::SeqCst);
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": 0,
            })
        )["code"],
        "unsupported_protocol"
    );
}

#[test]
fn file_download_enforces_entitlement_offset_bounds_and_symlinks() {
    let h = Harness::new(true);
    let data: Vec<u8> = (0..(512 * 1024 + 19)).map(|i| (i % 199) as u8).collect();
    let inside = h.repo_root.join("big.bin");
    let secret = h.outside_dir.join("secret.txt");
    fs::write(&inside, &data).unwrap();
    fs::write(&secret, "top secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&secret, h.repo_root.join("escape.txt")).unwrap();
        std::os::unix::fs::symlink(&inside, h.repo_root.join("alias.bin")).unwrap();
    }

    let caller = h.remote_member();
    // Free / pending plan fails closed with paid_plan_required.
    h.paid_plan.store(false, Ordering::SeqCst);
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": 0 })
        )["code"],
        "paid_plan_required"
    );

    // No backend/billing port also fails closed with paid_plan_required.
    let no_billing = Harness::new(false);
    fs::write(no_billing.repo_root.join("a.txt"), "hello").unwrap();
    assert_eq!(
        no_billing.call(
            &no_billing.local_caller(),
            "file/download-chunk",
            json!({ "sessionId": no_billing.sid.0, "path": "a.txt", "offset": 0 })
        )["code"],
        "paid_plan_required"
    );

    // Paid plan downloads across chunks and returns file_changed when offset > sizeBytes.
    h.paid_plan.store(true, Ordering::SeqCst);
    let c1 = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": 0 }),
    );
    assert_eq!(c1["status"], "ok", "{c1}");
    let rev = c1["revision"].as_str().unwrap().to_string();
    let mut got = STANDARD.decode(c1["data"].as_str().unwrap()).unwrap();
    let c2 = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": got.len(), "revision": rev }),
    );
    assert_eq!(c2["status"], "ok", "{c2}");
    got.extend(STANDARD.decode(c2["data"].as_str().unwrap()).unwrap());
    assert_eq!(got, data);

    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": data.len() + 1, "revision": rev })
        )["code"],
        "file_changed"
    );

    // Outside path, traversal, and escaping symlink are rejected.
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": secret.to_string_lossy(), "offset": 0 })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "../outside/secret.txt", "offset": 0 })
        )["code"],
        "invalid_path"
    );
    #[cfg(unix)]
    {
        assert_eq!(
            h.call(
                &caller,
                "file/download-chunk",
                json!({ "sessionId": h.sid.0, "path": "escape.txt", "offset": 0 })
            )["code"],
            "path_not_allowed"
        );
        // Symlink staying inside workspace root is permitted.
        let alias = h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "alias.bin", "offset": 0 }),
        );
        assert_eq!(alias["status"], "ok", "{alias}");
    }

    // Sparse > 100 MiB file returns too_large.
    let huge = h.repo_root.join("huge.bin");
    fs::File::create(&huge)
        .unwrap()
        .set_len(100 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "huge.bin", "offset": 0 })
        )["code"],
        "too_large"
    );
}

#[test]
fn markdown_file_links_discovers_contained_worktrees_and_blocks_escapes_and_e2ee() {
    let h = Harness::new(true);
    let doc = h.repo_root.join("docs/guide.md");
    fs::create_dir_all(doc.parent().unwrap()).unwrap();
    fs::write(&doc, "# Root Guide\n").unwrap();
    git_in(&h.repo_root, &["init", "-b", "main"]);
    git_in(&h.repo_root, &["add", "."]);
    git_in(&h.repo_root, &["commit", "-m", "initial"]);

    let nested_wt = h.repo_root.join(".worktrees/feature");
    fs::create_dir_all(nested_wt.parent().unwrap()).unwrap();
    git_in(
        &h.repo_root,
        &[
            "worktree",
            "add",
            "-b",
            "feature",
            nested_wt.to_str().unwrap(),
        ],
    );
    fs::write(nested_wt.join("docs/guide.md"), "# Feature Guide\n").unwrap();

    // External worktree symlinked into repo must NOT appear in candidates.
    let external_wt = h.outside_dir.join("external-wt");
    git_in(
        &h.repo_root,
        &[
            "worktree",
            "add",
            "-b",
            "external",
            external_wt.to_str().unwrap(),
        ],
    );
    fs::write(external_wt.join("docs/guide.md"), "# External\n").unwrap();
    let outside_secret = h.outside_dir.join("secret.md");
    fs::write(&outside_secret, "secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&external_wt, h.repo_root.join(".worktrees/ext-link")).unwrap();
        std::os::unix::fs::symlink(&outside_secret, h.repo_root.join("escape.md")).unwrap();
    }

    let caller = h.local_caller();
    let resolved = h.call(
        &caller,
        "file/preview",
        json!({
            "v": 3,
            "sessionId": h.sid.0,
            "path": "docs/guide.md",
            "resolveMarkdownLink": true,
        }),
    );
    assert_eq!(resolved["status"], "resolved-link", "{resolved}");
    assert_eq!(resolved["v"], 3);
    let candidates = resolved["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 2, "{resolved}");
    assert!(
        candidates
            .iter()
            .any(|c| c["path"] == "docs/guide.md" && c["branch"] == "refs/heads/main")
    );
    assert!(candidates.iter().any(|c| {
        c["path"] == ".worktrees/feature/docs/guide.md" && c["branch"] == "refs/heads/feature"
    }));
    assert!(
        candidates
            .iter()
            .all(|c| c["head"].as_str().is_some_and(|s| s.len() == 40) && c["mtimeMs"].is_f64())
    );

    // Traversal and escaping symlink are rejected.
    assert_eq!(
        h.call(
            &caller,
            "file/preview",
            json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "../outside/secret.md",
                "resolveMarkdownLink": true,
            })
        )["code"],
        "invalid_path"
    );
    #[cfg(unix)]
    assert_eq!(
        h.call(
            &caller,
            "file/preview",
            json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "escape.md",
                "resolveMarkdownLink": true,
            })
        )["code"],
        "path_not_allowed"
    );

    // Encrypted caller is explicitly refused markdown worktree discovery.
    let e2ee_err = h.call(
        &h.encrypted_member(),
        "file/preview",
        json!({
            "v": 3,
            "sessionId": h.sid.0,
            "path": "docs/guide.md",
            "resolveMarkdownLink": true,
        }),
    );
    assert_eq!(e2ee_err["status"], "error", "{e2ee_err}");
    assert_eq!(e2ee_err["code"], "unsupported_protocol", "{e2ee_err}");
    assert_eq!(e2ee_err["retryable"], false, "{e2ee_err}");
}

#[tokio::test]
async fn e2ee_gateway_blocks_markdown_discovery_and_contains_attachments_to_workspace() {
    let h = Harness::new(true);
    let inside = h.repo_root.join("note.txt");
    let outside = h.outside_dir.join("secret.txt");
    fs::write(&inside, "inside workspace").unwrap();
    fs::write(&outside, "outside secret").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, h.repo_root.join("escape.txt")).unwrap();

    let service: Arc<dyn ApplicationService> = Arc::new(h.runtime.clone());
    let executor = DaemonE2eeBusinessRpcExecutor::new(
        service,
        h.runtime.code_collab_rpc(),
        h.machine_id.clone(),
        None,
    );
    let caller = h.encrypted_member();

    // 1. resolveMarkdownLink is rejected at the gateway before principal scoping.
    let md_err = executor
        .execute(
            &caller,
            &h.ws,
            "file/preview",
            &json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "note.txt",
                "resolveMarkdownLink": true,
            }),
        )
        .await
        .expect("gateway returns preview error");
    assert_eq!(md_err["status"], "error", "{md_err}");
    assert_eq!(md_err["code"], "unsupported_protocol", "{md_err}");
    assert_eq!(md_err["retryable"], false, "{md_err}");

    // 2. Attachment matching machineId inside workspace succeeds through contained download.
    let ok = executor
        .execute(
            &caller,
            &h.ws,
            "file/download-chunk",
            &json!({
                "sessionId": h.sid.0,
                "path": "note.txt",
                "attachment": attachment_json(&h.machine_id.0, &inside, "note.txt", 16),
                "offset": 0,
            }),
        )
        .await
        .expect("inside workspace attachment");
    assert_eq!(ok["status"], "ok", "{ok}");
    assert_eq!(
        STANDARD.decode(ok["data"].as_str().unwrap()).unwrap(),
        b"inside workspace"
    );

    // 3. Attachment for another machine, outside root, or escaping symlink is blocked.
    for (att, expected_code) in [
        (
            attachment_json("other_machine", &inside, "note.txt", 16),
            "invalid_path",
        ),
        (
            attachment_json(&h.machine_id.0, &outside, "secret.txt", 14),
            "invalid_path",
        ),
        #[cfg(unix)]
        (
            attachment_json(
                &h.machine_id.0,
                &h.repo_root.join("escape.txt"),
                "escape.txt",
                14,
            ),
            "path_not_allowed",
        ),
    ] {
        let resp = executor
            .execute(
                &caller,
                &h.ws,
                "file/download-chunk",
                &json!({
                    "sessionId": h.sid.0,
                    "path": "ignored",
                    "attachment": att,
                    "offset": 0,
                }),
            )
            .await
            .expect("gateway error value");
        assert_eq!(resp["status"], "error", "{resp}");
        assert_eq!(resp["code"], expected_code, "{resp}");
    }
}
