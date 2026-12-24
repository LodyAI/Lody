use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, LocalProjectRecord, MachineId,
    PortError, PortErrorKind, PortResult, RemoteE2eeRpcEnvelope, SessionId, UserId, WorkspaceId,
};
use lody_core::{
    MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineSharingAudience,
    MachineSharingOuterEnvelope, MachineSharingPolicyBody, MachineSharingReadHeadReply,
    MachineSharingScope, MachineSharingSessionGrant, MachineSharingSessionLevel, MachineSharingV4,
    e2ee_rpc_policy, seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort,
    DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, EnginePort, HistoryPort, HistoryTurnRecord,
    InboxStorePort, InstalledArtifact, LocalMachineRegistration, LocalProjectId, MachineHostType,
    ManagedArtifactSource, PermissionDecision, ProjectStorePort, SequentialIdGenerator,
    StaticMachineIdentity, SteerVerdict, StorageLeaseMode, SubmissionStage, TurnDiffSummary,
    TurnId, UnavailableAutomationSandbox, UnavailableAutomationStore,
    UnavailableGithubPollerClient, UnavailablePrPollerStore, UnavailablePtyPort,
    UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock, WorktreePort,
};
use lody_runtime::e2ee_gateway::{
    DaemonE2eeBusinessRpcExecutor, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState,
    InMemoryE2eeWorkspaceTrust, InMemoryRealtimeJournalStore, JournaledRpc, RealtimeJournal,
    RealtimeJournalRequest, RealtimeRequestKey,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime, E2eeWorkspaceTrustPort};
use lody_worktree::GitWorktreeManager;
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
use loro_e2ee_core::pq_sig::{
    RND_LEN, composite_sign, derive_control_public_key, derive_device_id, derive_device_p384_key,
    ed25519_public_key,
};
use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tempfile::TempDir;
use zeroize::Zeroizing;

struct StubService;
impl ApplicationService for StubService {
    fn execute(&self, _: &lody_ports::VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn query(&self, _: &lody_ports::VerifiedPrincipal, _: AppQuery) -> PortResult<AppResponse> {
        Err(PortError::capability_unavailable("unused"))
    }
}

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
    fn get_project(&self, project_id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.0.lock().get(project_id).cloned())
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

struct TestDeviceKeys {
    seed: [u8; 32],
    device_id: [u8; 32],
    p384_private_scalar: Zeroizing<[u8; 48]>,
    signing_pk: [u8; 97],
    ctrl_pk: Vec<u8>,
    enc_pk: Vec<u8>,
    tr_pk: Vec<u8>,
}

fn make_device_keys(byte: u8) -> TestDeviceKeys {
    let profile = ProtocolProfile::lody_v1();
    let seed = [byte; 32];
    let enc_seed = [byte.wrapping_add(0x40); 32];
    let tr_seed = [byte.wrapping_add(0x80); 32];
    let ctrl_pk = derive_control_public_key(&seed, &profile);
    let p384 = derive_device_p384_key(&seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let device_id = derive_device_id(&profile, &ctrl_pk, p384.public_key(), &enc_pk, &tr_pk);
    let p384_private_scalar: [u8; 48] = *p384.private_scalar();
    let signing_pk: [u8; 97] = *p384.public_key();
    TestDeviceKeys {
        seed,
        device_id,
        p384_private_scalar: Zeroizing::new(p384_private_scalar),
        signing_pk,
        ctrl_pk: ctrl_pk.to_vec(),
        enc_pk: enc_pk.to_vec(),
        tr_pk: tr_pk.to_vec(),
    }
}

fn init_git_repo(dir: &Path) {
    let run = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git command");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&["init", "-b", "main"]);
    fs::write(dir.join("README.md"), "# initial\n").unwrap();
    fs::create_dir_all(dir.join("src")).unwrap();
    for i in 0..8 {
        fs::write(
            dir.join(format!("src/file_{i:02}.rs")),
            format!("pub fn f{i}() -> i32 {{ {i} }}\n"),
        )
        .unwrap();
    }
    run(&["add", "."]);
    run(&["commit", "-m", "initial"]);
    for i in 0..8 {
        fs::write(
            dir.join(format!("src/file_{i:02}.rs")),
            format!("pub fn f{i}() -> i32 {{ {} }}\n", i + 100),
        )
        .unwrap();
    }
}

fn build_sharing_reply(
    owner: &TestDeviceKeys,
    scope: &MachineSharingScope,
    epoch: u32,
    epoch_key: &[u8; 32],
    revision: u64,
    previous_digest: Option<String>,
    sessions: Vec<MachineSharingSessionGrant>,
) -> (MachineSharingReadHeadReply, String) {
    build_project_sharing_reply(
        owner,
        scope,
        epoch,
        epoch_key,
        revision,
        previous_digest,
        &[],
        sessions,
    )
}

#[expect(clippy::too_many_arguments, reason = "mirrors the signed policy body")]
fn build_project_sharing_reply(
    owner: &TestDeviceKeys,
    scope: &MachineSharingScope,
    epoch: u32,
    epoch_key: &[u8; 32],
    revision: u64,
    previous_digest: Option<String>,
    projects: &[&str],
    sessions: Vec<MachineSharingSessionGrant>,
) -> (MachineSharingReadHeadReply, String) {
    let profile = ProtocolProfile::lody_v1();
    let req_id = hex::encode([revision as u8; 16]);
    let body = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision,
        previous_digest: previous_digest.clone(),
        shared_with_team: !projects.is_empty(),
        projects: projects.iter().map(|id| (*id).to_string()).collect(),
        signer: hex::encode(owner.device_id),
        issued_at: 1_700_000_000_000 + revision,
        request_id: req_id.clone(),
        sessions,
    };
    let policy_bytes = body.encode_cbor().expect("encode policy");
    let sig = composite_sign(
        &owner.seed,
        &profile,
        &[0u8; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("composite sign");
    let outer = MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: owner.ctrl_pk.clone(),
        device_signing_public_key: owner.signing_pk.to_vec(),
        encryption_public_key: owner.enc_pk.clone(),
        transport_public_key: owner.tr_pk.clone(),
        composite_signature: sig.to_vec(),
    };
    let nonce = [revision as u8; CONTENT_NONCE_BYTES];
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        scope,
        epoch,
        epoch_key,
        &owner.device_id,
        &owner.p384_private_scalar[..],
        &outer,
        &nonce,
    )
    .expect("seal sharing frame");
    let digest = hex::encode(Sha256::digest(&frame));
    let orig = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision,
        digest: digest.clone(),
        previous_digest,
        request_id: req_id,
        frame_hex: hex::encode(&frame),
    };
    (
        MachineSharingReadHeadReply::Active {
            scope: scope.clone(),
            revision,
            digest: digest.clone(),
            inline_version: Some(Box::new(orig)),
        },
        digest,
    )
}

fn meta_fields(
    machine_id: &str,
    local_project_id: &str,
    use_worktree: bool,
) -> BTreeMap<String, Value> {
    BTreeMap::from([
        ("machineId".to_string(), json!(machine_id)),
        ("isArchived".to_string(), json!(false)),
        ("isDeleted".to_string(), json!(false)),
        (
            "project".to_string(),
            json!({
                "kind": "local",
                "localProjectId": local_project_id,
                "useWorktree": use_worktree,
            }),
        ),
    ])
}

struct TestHarness {
    _tmp: TempDir,
    _executor: Arc<DaemonE2eeBusinessRpcExecutor>,
    runtime: DaemonRuntime,
    hub: Arc<LoroEngineHub>,
    trust: Arc<InMemoryE2eeWorkspaceTrust>,
    clock: Arc<VirtualClock>,
    ws: WorkspaceId,
    machine_id: String,
    owner: TestDeviceKeys,
    member: TestDeviceKeys,
    scope: MachineSharingScope,
    epoch_key: [u8; 32],
    initial_sharing_digest: String,
    exclusive_session: SessionId,
    shared_session: SessionId,
    req_seq: std::sync::atomic::AtomicU64,
}

impl TestHarness {
    fn new() -> Self {
        let tmp = TempDir::new().unwrap();
        let ws = WorkspaceId("ws-e2ee-v3".to_string());
        let machine_id = "machine-e2ee-v3".to_string();
        let genesis = [0x42u8; 32];
        let owner = make_device_keys(0x11);
        let member = make_device_keys(0x22);
        let epoch_key = [0xAA; 32];
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

        let shared_project_dir = tmp.path().join("shared-project");
        fs::create_dir_all(&shared_project_dir).unwrap();
        init_git_repo(&shared_project_dir);

        let repos_root = tmp.path().join("repos");
        let worktree = Arc::new(GitWorktreeManager::new(&repos_root));
        let exclusive_session = SessionId("sess-exclusive".to_string());
        let shared_session = SessionId("sess-shared".to_string());

        let exclusive_wt_dir = repos_root
            .join("local-project-shared")
            .join("worktrees")
            .join(&exclusive_session.0);
        fs::create_dir_all(&exclusive_wt_dir).unwrap();
        init_git_repo(&exclusive_wt_dir);
        let resolved_wt = worktree
            .resolve_session_worktree_path("local-project-shared", &exclusive_session)
            .expect("resolve worktree path");
        assert_eq!(
            resolved_wt.canonicalize().unwrap(),
            exclusive_wt_dir.canonicalize().unwrap()
        );

        let projects = Arc::new(InMemoryProjects(Default::default()));
        projects
            .register_project("local-project-shared", &shared_project_dir)
            .unwrap();

        let hub = LoroEngineHub::open_dir(
            tmp.path().join("engine-data"),
            MachineId(machine_id.clone()),
        )
        .unwrap();
        hub.configure_workspace_e2ee(&ws, genesis, [0x55u8; 32], &[])
            .unwrap();

        hub.create_loro_session_meta(
            &ws,
            &exclusive_session.0,
            &meta_fields(&machine_id, "local-project-shared", true),
        )
        .unwrap();
        hub.create_loro_session_meta(
            &ws,
            &shared_session.0,
            &meta_fields(&machine_id, "local-project-shared", false),
        )
        .unwrap();

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            generation: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .to_string(),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: owner.device_id,
                membership_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                user_id: UserId("owner-u".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: owner.signing_pk.to_vec(),
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member.device_id,
                membership_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
                user_id: UserId("member-u".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: member.signing_pk.to_vec(),
            },
        );
        trust.insert_epoch_key(ws.clone(), 0, Zeroizing::new(epoch_key));

        let scope = MachineSharingScope {
            workspace_id: ws.clone(),
            genesis_hash: hex::encode(genesis),
            machine_id: MachineId(machine_id.clone()),
            owner_membership_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            generation: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .to_string(),
        };
        let (initial_reply, initial_sharing_digest) = build_sharing_reply(
            &owner,
            &scope,
            0,
            &epoch_key,
            1,
            None,
            vec![
                MachineSharingSessionGrant {
                    session_id: exclusive_session.clone(),
                    level: MachineSharingSessionLevel::Read,
                    audience: MachineSharingAudience::Team,
                },
                MachineSharingSessionGrant {
                    session_id: shared_session.clone(),
                    level: MachineSharingSessionLevel::Read,
                    audience: MachineSharingAudience::Team,
                },
            ],
        );
        trust
            .set_machine_sharing_head(&scope, initial_reply)
            .unwrap();

        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let deps = DaemonDependencies {
            machine_id: MachineId(machine_id.clone()),
            identity: Arc::new(StaticMachineIdentity(MachineId(machine_id.clone()))),
            default_cwd: tmp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            engine,
            inbox: Arc::new(NoopInbox),
            history: Arc::new(NoopHistory),
            projects,
            worktree,
            diff_store: Arc::new(NoopDiffs),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            backend: None,
            clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            storage_lease: None,
        };
        let data_plane: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let runtime = DaemonRuntime::new(deps).with_data_plane(data_plane);
        runtime
            .e2ee_gateway()
            .set_trust_port(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);
        runtime.set_e2ee_remote_control_enabled(true);
        let rpc_port = runtime.code_collab_rpc().expect("code_collab_rpc");
        let executor = Arc::new(DaemonE2eeBusinessRpcExecutor::new(
            Arc::new(StubService),
            Some(rpc_port),
            MachineId(machine_id.clone()),
            Some(tmp.path().join("data")),
        ));
        runtime
            .e2ee_gateway()
            .set_business_rpc_executor(Arc::clone(&executor)
                as Arc<dyn lody_runtime::e2ee_gateway::E2eeBusinessRpcExecutor>);

        Self {
            _tmp: tmp,
            _executor: executor,
            runtime,
            hub,
            trust,
            clock,
            ws,
            machine_id,
            owner,
            member,
            scope,
            epoch_key,
            initial_sharing_digest,
            exclusive_session,
            shared_session,
            req_seq: std::sync::atomic::AtomicU64::new(1),
        }
    }

    async fn call_feature(
        &self,
        caller: &TestDeviceKeys,
        method: &str,
        params: Value,
    ) -> PortResult<Value> {
        let seq = self
            .req_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let env = RemoteE2eeRpcEnvelope {
            workspace_id: self.ws.clone(),
            machine_id: MachineId(self.machine_id.clone()),
            request_id: format!("{seq:032x}"),
            method: method.to_string(),
            params,
            requester_device_id_hex: hex::encode(caller.device_id),
            e2ee_intent: None,
        };
        if method == "code-collab/v3-save" {
            let gateway = self.runtime.e2ee_gateway();
            let journal = self.runtime.realtime_journal().unwrap();
            let request = RealtimeJournalRequest {
                key: RealtimeRequestKey {
                    genesis: [0x42; 32],
                    workspace_id: self.ws.clone(),
                    target_machine_id: self.machine_id.clone(),
                    request_id: env.request_id.clone(),
                },
                requester_device_id: caller.device_id,
                expires_at_ms: 900_001,
                encrypted_frame: seq.to_be_bytes().to_vec(),
            };
            // The in-memory fixture round-trips synthetic replies. Daemon E2E checks wire ciphertext.
            let reply = gateway
                .authorize_and_execute_idempotent_async(
                    JournaledRpc::Feature(env),
                    &journal,
                    request,
                    1,
                    Some(1),
                    |auth, req| async move {
                        let result = self
                            .runtime
                            .e2ee_gateway()
                            .execute_authorized_async(&auth, req)
                            .await?;
                        Ok(serde_json::to_vec(&result).unwrap())
                    },
                )
                .await?;
            return Ok(serde_json::from_slice(&reply).unwrap());
        }
        let authorized = self
            .runtime
            .e2ee_gateway()
            .authorize_feature_request_async(&env)
            .await?;
        self.runtime
            .e2ee_gateway()
            .execute_authorized_async(&authorized, env)
            .await
    }
}

#[tokio::test]
async fn e2ee_v3_query_and_diff_auth_allowlist_and_context_mismatch() {
    let h = TestHarness::new();
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();
    assert_eq!(snap.capability_generation, 1);
    assert_eq!(snap.capabilities.code_collab_v3_e2ee_browse, Some(1));
    assert_eq!(snap.capabilities.code_collab_v3_e2ee_diff_list, Some(1));
    assert_eq!(snap.capabilities.code_collab_v3_local_browse, None);
    assert_eq!(snap.capabilities.code_collab_v3_local_diff_list, None);

    // 1. LocalOnly `code-collab/v3-context` is strictly forbidden on E2EE.
    let ctx_err = h
        .call_feature(
            &h.owner,
            "code-collab/v3-context",
            json!({ "sessionId": h.exclusive_session.0 }),
        )
        .await
        .expect_err("v3-context must be unreachable on E2EE");
    assert_eq!(ctx_err.kind, PortErrorKind::Forbidden);

    // 2. Owner can run v3-query (dir, search, check) with valid hostInstance.
    let dir_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "dir",
                "path": "",
            }),
        )
        .await
        .expect("owner v3-query dir");
    assert_eq!(dir_res["status"], "ok");

    let search_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "search",
                "q": "file_0",
            }),
        )
        .await
        .expect("owner v3-query search");
    assert_eq!(search_res["status"], "ok");

    let check_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "check",
                "paths": ["README.md"],
            }),
        )
        .await
        .expect("owner v3-query check");
    assert_eq!(check_res["status"], "ok");

    // 3. Non-owner member with SessionRead grant is DENIED v3-query (MachineRead)
    // and original sessionRead scope did not expand.
    let member_query_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "dir",
                "path": "",
            }),
        )
        .await
        .expect_err("member with SessionRead must not run v3-query");
    assert_eq!(member_query_err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        e2ee_rpc_policy("code-collab/open-text").map(|p| p.scope),
        Some(lody_core::E2eeRpcScope::Machine)
    );
    assert_eq!(
        e2ee_rpc_policy("code-collab/v3-query").map(|p| p.scope),
        Some(lody_core::E2eeRpcScope::Machine)
    );
    assert_eq!(
        e2ee_rpc_policy("code-collab/v3-diff").map(|p| p.scope),
        Some(lody_core::E2eeRpcScope::SessionRead)
    );

    // 4. Context mismatch on E2EE returns E2EE read capabilities only.
    let mismatch = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": "0".repeat(32),
                "capabilityGeneration": 1,
                "kind": "dir",
                "path": "",
            }),
        )
        .await
        .expect("context_mismatch returns structured error payload");
    assert_eq!(mismatch["status"], "error");
    assert_eq!(mismatch["code"], "context_mismatch");
    assert_eq!(mismatch["hostInstance"], snap.host_instance);
    assert_eq!(mismatch["capabilityGeneration"], 1);
    assert_eq!(mismatch["capabilities"]["codeCollabV3E2eeBrowse"], 1);
    assert_eq!(mismatch["capabilities"]["codeCollabV3E2eeDiffList"], 1);
    assert_eq!(mismatch["capabilities"]["codeCollabV3E2eeFiles"], 1);
    assert_eq!(mismatch["capabilities"]["codeCollabV3E2eeDiff"], 1);
    assert!(
        mismatch["capabilities"]
            .get("codeCollabV3E2eeSave")
            .is_none()
    );
    assert!(
        mismatch["capabilities"]
            .get("codeCollabV3LocalBrowse")
            .is_none()
    );

    // 5. Invalid schema fields (`inlineBudgetBytes` on `dir`, `deltaFrom`, `paths` + `inlineBudgetBytes`)
    // are strictly rejected, and members cannot save.
    let bad_dir_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "dir",
                "path": "",
                "inlineBudgetBytes": 4096,
            }),
        )
        .await
        .expect("unknown field on dir returns structured invalid_request error");
    assert_eq!(bad_dir_res["status"], "error");
    assert_eq!(bad_dir_res["code"], "invalid_request");

    for bad_diff in [
        json!({
            "sessionId": h.exclusive_session.0,
            "rootId": "main",
            "hostInstance": snap.host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "deltaFrom": "some-turn",
        }),
        json!({
            "sessionId": h.exclusive_session.0,
            "rootId": "main",
            "hostInstance": snap.host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "paths": ["src/file_00.rs"],
            "inlineBudgetBytes": 1024,
        }),
    ] {
        let res = h
            .call_feature(&h.owner, "code-collab/v3-diff", bad_diff)
            .await
            .expect("invalid diff params return structured invalid_request error");
        assert_eq!(res["status"], "error");
        assert_eq!(res["code"], "invalid_request");
    }

    h.runtime
        .set_realtime_journal(Arc::new(RealtimeJournal::new(Arc::new(
            InMemoryRealtimeJournalStore::new(),
        ))));
    let save_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-save",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "op": "status",
                "saveId": "0123456789abcdef0123456789abcdef",
            }),
        )
        .await
        .expect_err("member cannot look up an owner save");
    assert_eq!(save_err.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn encrypted_save_stages_bounded_blocks_and_reconciles_without_overwriting_external_edits() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let mut h = TestHarness::new();
    h.runtime = h.runtime.clone().with_data_dir(h._tmp.path().join("data"));
    assert_eq!(
        h.runtime
            .e2ee_code_collab_v3_context_snapshot()
            .capabilities
            .code_collab_v3_e2ee_save,
        None
    );
    h.runtime
        .set_realtime_journal(Arc::new(RealtimeJournal::new(Arc::new(
            InMemoryRealtimeJournalStore::new(),
        ))));
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();
    assert_eq!(snap.capabilities.code_collab_v3_e2ee_save, Some(1));
    let path = h
        ._tmp
        .path()
        .join("repos/local-project-shared/worktrees/sess-exclusive/README.md");
    let digest = |bytes: &[u8]| format!("sha256:{}", hex::encode(Sha256::digest(bytes)));
    let route = |mut body: Value| {
        body["hostInstance"] = json!(snap.host_instance);
        body["capabilityGeneration"] = json!(1);
        body["sessionId"] = json!(h.exclusive_session.0);
        body["rootId"] = json!("main");
        body
    };
    let file = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            route(json!({
                "kind":"file", "path":"README.md", "requireDigest":true
            })),
        )
        .await
        .unwrap();
    let save = |mut body: Value| {
        body["saveId"] = json!("a".repeat(32));
        h.call_feature(&h.owner, "code-collab/v3-save", route(body))
    };
    let denied = save(json!({
        "op":"begin", "path":".ssh/config", "baseVersion":file["file"]["version"],
        "baseDigest":file["file"]["digest"], "newDigest":digest(b"x"),
        "rawBytes":1, "maxBlockBytes":65536
    }))
    .await
    .unwrap();
    assert_eq!(denied["code"], "permission_denied", "{denied}");
    // Maximum text size at the smallest block size that fits the 640-block bitmap.
    let draft = vec![b'x'; 10 * 1024 * 1024];
    let begin = save(json!({
        "op":"begin", "path":"README.md", "baseVersion":file["file"]["version"],
        "baseDigest":file["file"]["digest"], "newDigest":digest(&draft),
        "rawBytes":draft.len(), "maxBlockBytes":16384
    }))
    .await
    .unwrap();
    assert_eq!(begin["blockBytes"], 16384, "{begin}");
    let upload = &begin["uploadId"];
    for (index, block) in draft.chunks(16384).enumerate() {
        let put = save(json!({"op":"put","uploadId":upload,"index":index,"data":STANDARD.encode(block),"blockDigest":digest(block)})).await.unwrap();
        assert_eq!(put["status"], "ok", "{put}");
    }
    assert_eq!(fs::read(&path).unwrap(), b"# initial\n");
    fs::write(&path, b"external edit").unwrap();
    let conflict = save(json!({"op":"commit","uploadId":upload}))
        .await
        .unwrap();
    assert_eq!(conflict["status"], "conflict", "{conflict}");
    let disk = &conflict["diskRef"];
    assert!(disk["handle"].is_string(), "{conflict}");
    let read_conflict = || {
        h.call_feature(
            &h.owner,
            "code-collab/v3-read",
            route(json!({
                "handle": disk["handle"], "offset": 0, "length": disk["rawBytes"]
            })),
        )
    };
    let comparison = read_conflict().await.unwrap();
    assert_eq!(
        comparison["blocks"][0]["data"],
        STANDARD.encode(b"external edit"),
        "{comparison}"
    );
    let receipt = save(json!({"op":"status"})).await.unwrap();
    assert_eq!(receipt["status"], "conflict", "{receipt}");

    let mut next = h.trust.workspace_trust(&h.ws).unwrap().unwrap();
    next.generation = "ab".repeat(32);
    h.trust.set_workspace_trust(next);
    let denied = read_conflict().await.unwrap();
    assert_eq!(denied["code"], "permission_denied", "{denied}");
    let unknown = save(json!({"op":"status"})).await.unwrap();
    assert_eq!(unknown["status"], "unknown", "{unknown}");
    assert_eq!(fs::read(&path).unwrap(), b"external edit");
}

#[tokio::test]
async fn e2ee_v3_body_read_query_file_read_diff_detail_and_diff_read_auth_and_isolation() {
    let h = TestHarness::new();
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();
    assert_eq!(snap.capabilities.code_collab_v3_e2ee_files, Some(1));
    assert_eq!(snap.capabilities.code_collab_v3_e2ee_diff, Some(1));

    // 1. Owner can run `v3-query(kind: "file")` and `v3-read` via minted handle.
    let file_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "file",
                "path": "README.md",
                "requireDigest": true,
            }),
        )
        .await
        .expect("owner v3-query(file)");
    assert_eq!(file_res["status"], "ok", "file_res={file_res}");
    let file_handle = file_res["file"]["handle"]
        .as_str()
        .expect("file handle")
        .to_string();

    let read_res = h
        .call_feature(
            &h.owner,
            "code-collab/v3-read",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "handle": file_handle,
                "offset": 0,
                "length": file_res["file"]["rawBytes"],
            }),
        )
        .await
        .expect("owner v3-read");
    assert_eq!(read_res["status"], "ok", "read_res={read_res}");
    assert_eq!(read_res["blocks"][0]["data"], "IyBpbml0aWFsCg==");

    // 2. Non-owner member (even with SessionRead) is DENIED `v3-query(file)` and `v3-read`.
    let member_file_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-query",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "kind": "file",
                "path": "README.md",
            }),
        )
        .await
        .expect_err("member must be denied v3-query(file)");
    assert_eq!(member_file_err.kind, PortErrorKind::Forbidden);

    let member_read_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-read",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "handle": file_handle,
                "offset": 0,
                "length": file_res["file"]["rawBytes"],
            }),
        )
        .await
        .expect_err("member must be denied v3-read");
    assert_eq!(member_read_err.kind, PortErrorKind::Forbidden);

    // 3. Owner `v3-diff(detail)` on shared root succeeds; non-owner on shared root is DENIED.
    let owner_shared_detail = h
        .call_feature(
            &h.owner,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.shared_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "path": "src/file_00.rs",
            }),
        )
        .await
        .expect("owner v3-diff detail on shared root");
    assert_eq!(
        owner_shared_detail["status"], "ok",
        "owner_shared_detail={owner_shared_detail}"
    );
    let owner_cmp_id = owner_shared_detail["comparisonId"]
        .as_str()
        .expect("comparisonId")
        .to_string();
    let owner_head_handle = owner_shared_detail["details"][0]["head"]["handle"]
        .as_str()
        .expect("head handle")
        .to_string();

    let owner_diff_read = h
        .call_feature(
            &h.owner,
            "code-collab/v3-diff-read",
            json!({
                "sessionId": h.shared_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "comparisonId": owner_cmp_id,
                "reads": [{ "handle": owner_head_handle, "offset": 0, "length": owner_shared_detail["details"][0]["head"]["rawBytes"] }],
            }),
        )
        .await
        .expect("owner v3-diff-read on shared root");
    assert_eq!(
        owner_diff_read["status"], "ok",
        "owner_diff_read={owner_diff_read}"
    );

    let member_shared_detail = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.shared_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "path": "src/file_00.rs",
            }),
        )
        .await
        .expect("member v3-diff detail on shared root returns permission_denied");
    assert_eq!(member_shared_detail["status"], "error");
    assert_eq!(member_shared_detail["code"], "permission_denied");

    // 4. Non-owner cannot read owner's diff handle via `v3-diff-read` (principal mismatch).
    let cross_principal_read = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff-read",
            json!({
                "sessionId": h.shared_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "comparisonId": owner_cmp_id,
                "reads": [{ "handle": owner_head_handle, "offset": 0, "length": owner_shared_detail["details"][0]["head"]["rawBytes"] }],
            }),
        )
        .await
        .expect("cross-principal v3-diff-read returns structured error");
    assert_eq!(cross_principal_read["status"], "error");
    assert!(
        matches!(
            cross_principal_read["code"].as_str(),
            Some("permission_denied" | "handle_expired" | "stale")
        ),
        "unexpected cross-principal error: {cross_principal_read}"
    );

    // 5. Non-owner `v3-diff(detail)` + `v3-diff-read` on exclusive worktree root succeeds,
    // and fails closed once SessionRead grant is revoked.
    let member_detail = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "path": "src/file_00.rs",
            }),
        )
        .await
        .expect("member v3-diff detail on exclusive worktree");
    assert_eq!(
        member_detail["status"], "ok",
        "member_detail={member_detail}"
    );
    let member_cmp_id = member_detail["comparisonId"]
        .as_str()
        .expect("member comparisonId")
        .to_string();
    let member_head_handle = member_detail["details"][0]["head"]["handle"]
        .as_str()
        .expect("member head handle")
        .to_string();

    let member_diff_read = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff-read",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "comparisonId": member_cmp_id,
                "reads": [{ "handle": member_head_handle, "offset": 0, "length": member_detail["details"][0]["head"]["rawBytes"] }],
            }),
        )
        .await
        .expect("member v3-diff-read on exclusive worktree");
    assert_eq!(
        member_diff_read["status"], "ok",
        "member_diff_read={member_diff_read}"
    );

    for response in [&owner_diff_read, &member_diff_read] {
        assert_eq!(
            response["results"][0]["blocks"][0]["data"],
            "cHViIGZuIGYwKCkgLT4gaTMyIHsgMTAwIH0K"
        );
    }

    // Revoke SessionRead grant -> v3-diff-read fails closed at gateway auth.
    let (rev2_reply, _) = build_sharing_reply(
        &h.owner,
        &h.scope,
        0,
        &h.epoch_key,
        2,
        Some(h.initial_sharing_digest.clone()),
        vec![],
    );
    h.trust
        .set_machine_sharing_head(&h.scope, rev2_reply)
        .unwrap();
    h.clock
        .advance_ms(lody_core::MACHINE_SHARING_FRESHNESS_TTL_MS + 1);
    let revoked_diff_read = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff-read",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "comparisonId": member_cmp_id,
                "reads": [{ "handle": member_head_handle, "offset": 0, "length": member_detail["details"][0]["head"]["rawBytes"] }],
            }),
        )
        .await
        .expect_err("revoked SessionRead grant must deny v3-diff-read");
    assert_eq!(revoked_diff_read.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn e2ee_v3_diff_session_read_enforces_root_exclusivity_across_rebinding_cached_cursor_and_revocation()
 {
    let h = TestHarness::new();
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();

    // 1. Non-owner member with SessionRead can read v3-diff on session-exclusive worktree root.
    let page1 = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "limit": 2,
            }),
        )
        .await
        .expect("member v3-diff page 1 on exclusive worktree");
    assert_eq!(page1["status"], "ok", "page1={page1}");
    let cursor = page1["nextCursor"]
        .as_str()
        .expect("page 1 must return nextCursor for 8 modified files with limit=2")
        .to_string();

    // 2. Non-owner member is DENIED v3-diff on a non-worktree shared project root.
    let shared_res = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.shared_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
            }),
        )
        .await
        .expect("non-exclusive root returns permission_denied");
    assert_eq!(shared_res["status"], "error");
    assert_eq!(shared_res["code"], "permission_denied");

    // 3. Rebind the session's root to non-worktree (shared project) so it loses exclusivity,
    // then replay the cached cursor from page 1. MUST fail closed!
    h.hub
        .create_loro_session_meta(
            &h.ws,
            &h.exclusive_session.0,
            &meta_fields(&h.machine_id, "local-project-shared", false),
        )
        .unwrap();

    let rebound_cursor_res = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "cursor": cursor,
                "limit": 2,
            }),
        )
        .await
        .expect("cached cursor replay after rebinding returns permission_denied");
    assert_eq!(rebound_cursor_res["status"], "error");
    assert_eq!(rebound_cursor_res["code"], "permission_denied");

    // Restore exclusivity (rebind back to worktree); cursor replay works again.
    h.hub
        .create_loro_session_meta(
            &h.ws,
            &h.exclusive_session.0,
            &meta_fields(&h.machine_id, "local-project-shared", true),
        )
        .unwrap();

    let page2 = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
                "cursor": cursor,
                "limit": 2,
            }),
        )
        .await
        .expect("cursor replay succeeds once exclusivity is restored");
    assert_eq!(page2["status"], "ok", "page2={page2}");

    // 4. Revoke SessionRead grant and advance clock past cache TTL: must fail closed.
    let (rev2_reply, rev2_digest) = build_sharing_reply(
        &h.owner,
        &h.scope,
        0,
        &h.epoch_key,
        2,
        Some(h.initial_sharing_digest.clone()),
        vec![],
    );
    h.trust
        .set_machine_sharing_head(&h.scope, rev2_reply)
        .unwrap();
    h.clock
        .advance_ms(lody_core::MACHINE_SHARING_FRESHNESS_TTL_MS + 1);
    let revoked_grant_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
            }),
        )
        .await
        .expect_err("revoked SessionRead grant must fail closed");
    assert_eq!(revoked_grant_err.kind, PortErrorKind::Forbidden);

    // 5. Revoke member device in ledger: must fail closed even if grant is restored.
    let (rev3_reply, _) = build_sharing_reply(
        &h.owner,
        &h.scope,
        0,
        &h.epoch_key,
        3,
        Some(rev2_digest),
        vec![MachineSharingSessionGrant {
            session_id: h.exclusive_session.clone(),
            level: MachineSharingSessionLevel::Read,
            audience: MachineSharingAudience::Team,
        }],
    );
    h.trust
        .set_machine_sharing_head(&h.scope, rev3_reply)
        .unwrap();
    h.trust.upsert_device(
        h.ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: h.member.device_id,
            membership_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            user_id: UserId("member-u".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: true,
            signing_public_key: h.member.signing_pk.to_vec(),
        },
    );
    let revoked_dev_err = h
        .call_feature(
            &h.member,
            "code-collab/v3-diff",
            json!({
                "sessionId": h.exclusive_session.0,
                "rootId": "main",
                "hostInstance": snap.host_instance,
                "capabilityGeneration": 1,
                "source": { "kind": "current" },
            }),
        )
        .await
        .expect_err("revoked member device must fail closed");
    assert_eq!(revoked_dev_err.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn e2ee_v3_rechecks_the_same_identity_before_returning_a_page() {
    let h = TestHarness::new();
    let gateway = h.runtime.e2ee_gateway();
    let request = RemoteE2eeRpcEnvelope {
        workspace_id: h.ws.clone(),
        machine_id: MachineId(h.machine_id.clone()),
        request_id: format!("{:032x}", 1),
        method: "code-collab/v3-query".to_string(),
        params: json!({
            "sessionId": h.exclusive_session.0,
            "rootId": "main",
            "hostInstance": h.runtime.e2ee_code_collab_v3_context_snapshot().host_instance,
            "capabilityGeneration": 1,
            "kind": "dir", "path": ""
        }),
        requester_device_id_hex: hex::encode(h.owner.device_id),
        e2ee_intent: None,
    };
    let admitted = gateway
        .authorize_feature_request_async(&request)
        .await
        .unwrap();
    h.trust.upsert_device(
        h.ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: h.owner.device_id,
            membership_id: h.scope.owner_membership_id.clone(),
            user_id: UserId("replacement-owner".into()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: h.owner.signing_pk.to_vec(),
        },
    );
    let err = gateway
        .execute_authorized_async(&admitted, request)
        .await
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Forbidden);
}

#[test]
fn publish_e2ee_v3_context_requires_encrypted_workspace_and_survives_registration() {
    let h = TestHarness::new();
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();

    // Encrypted workspace with business executor/remote control wired: publish succeeds and
    // advertises `e2eeRemoteControl: 1`, surviving register_local_machine.
    let lease = h
        .hub
        .publish_e2ee_code_collab_v3_context(&h.ws, &h.machine_id, &snap, true)
        .expect("publish on encrypted workspace");
    let registration = LocalMachineRegistration {
        machine_id: h.machine_id.clone(),
        machine_name: "Test Machine".to_string(),
        owner_user_id: "owner-u".to_string(),
        host_type: MachineHostType::User,
        cli_version: "0.121.0".to_string(),
        os: "macos".to_string(),
    };
    h.hub
        .register_local_machine(&h.ws, &registration)
        .expect("register_local_machine");

    let (published_ctx, published_caps) = h
        .hub
        .read_e2ee_code_collab_v3_context(&h.ws, &h.machine_id)
        .expect("read published e2ee v3 context");
    assert_eq!(published_ctx, Some(snap.clone()));
    let published_caps = published_caps.expect("protocolCapabilities present");
    assert_eq!(published_caps["codeCollabV3E2eeBrowse"], 1);
    assert_eq!(published_caps["codeCollabV3E2eeDiffList"], 1);
    assert_eq!(published_caps["e2eeRemoteControl"], 1);
    assert!(published_caps.get("codeCollabV3E2eeSave").is_none());

    drop(lease);
    h.hub.register_local_machine(&h.ws, &registration).unwrap();
    let (_, caps) = h
        .hub
        .read_e2ee_code_collab_v3_context(&h.ws, &h.machine_id)
        .unwrap();
    let caps = caps.unwrap();
    assert!(caps.get("codeCollabV3E2eeBrowse").is_none());
    assert!(caps.get("codeCollabV3E2eeDiffList").is_none());
    assert!(caps.get("e2eeRemoteControl").is_none());

    // Without business executor / remote control, `e2eeRemoteControl` must NOT be advertised.
    let lease_no_rc = h
        .hub
        .publish_e2ee_code_collab_v3_context(&h.ws, &h.machine_id, &snap, false)
        .expect("publish without remote control");
    let (_, caps_no_rc) = h
        .hub
        .read_e2ee_code_collab_v3_context(&h.ws, &h.machine_id)
        .unwrap();
    let caps_no_rc = caps_no_rc.unwrap();
    assert_eq!(caps_no_rc["codeCollabV3E2eeBrowse"], 1);
    assert!(caps_no_rc.get("e2eeRemoteControl").is_none());
    drop(lease_no_rc);

    // Ordinary (non-encrypted) workspace: publish MUST be refused.
    let plain_ws = WorkspaceId("ws-plain".to_string());
    let err = h
        .hub
        .publish_e2ee_code_collab_v3_context(&plain_ws, &h.machine_id, &snap, true)
        .expect_err("plain workspace must refuse E2EE v3 context publication");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
}

/// A group holds several projects; sharing one of them must not open the others.
#[tokio::test]
async fn project_group_session_needs_every_project_shared() {
    let h = TestHarness::new();
    let snap = h.runtime.e2ee_code_collab_v3_context_snapshot();
    let session = "sess-group";
    let member = |order: u32, dir: &str, project: &str| {
        json!({
            "o": order,
            "src": { "kind": "local", "machineId": h.machine_id, "localProjectId": project },
            "placement": { "kind": "root", "dir": dir },
            "path": dir,
            "base": "main",
        })
    };
    let mut meta = meta_fields(&h.machine_id, "local-project-shared", true);
    meta.insert(
        "projectRun".to_string(),
        json!({
            "id": "7d3f1c2a-0000-4000-8000-000000000001",
            "name": "Shop",
            "root": "project-shop-7d3f1c2a-0000-4000-8000-000000000001",
            "members": {
                "web": member(0, "web", "local-project-shared"),
                "api": member(1, "api", "local-project-private"),
            },
        }),
    );
    h.hub
        .create_loro_session_meta(&h.ws, session, &meta)
        .unwrap();
    let request = json!({
        "sessionId": session,
        "rootId": "main",
        "hostInstance": snap.host_instance,
        "capabilityGeneration": 1,
        "source": { "kind": "current" },
    });

    let mut previous = h.initial_sharing_digest.clone();
    for (revision, projects, allowed) in [
        (2, &["local-project-shared"][..], false),
        (
            3,
            &["local-project-private", "local-project-shared"][..],
            true,
        ),
    ] {
        let (reply, digest) = build_project_sharing_reply(
            &h.owner,
            &h.scope,
            0,
            &h.epoch_key,
            revision,
            Some(previous),
            projects,
            vec![],
        );
        previous = digest;
        h.trust.set_machine_sharing_head(&h.scope, reply).unwrap();
        h.clock
            .advance_ms(lody_core::MACHINE_SHARING_FRESHNESS_TTL_MS + 1);
        let answer = h
            .call_feature(&h.member, "code-collab/v3-diff", request.clone())
            .await;
        if allowed {
            answer.expect("every project of the group is shared");
        } else {
            let denied = answer.expect_err("a private project keeps the group closed");
            assert_eq!(denied.kind, PortErrorKind::Forbidden);
            assert!(denied.message().contains("ProjectNotShared"), "{denied:?}");
        }
    }
}
