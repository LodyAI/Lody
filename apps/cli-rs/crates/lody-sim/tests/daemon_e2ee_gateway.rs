use async_trait::async_trait;
use lody_agent::{
    SorbetAvailableModel, SorbetControlCommand, SorbetControlPort, SorbetControlResult,
    SorbetCredentialSummary, SorbetCustomProvider, SorbetHostSettings, SorbetPermissionModeCeiling,
    SorbetSandboxMode, SorbetStoreMirror, StoreMirrorSink, StoreMirrorSubscription,
};
use lody_app::RemoteE2eeRpcEnvelope;
use lody_core::{
    E2EE_LOCAL_ONLY_METHODS, E2eeFeatureTarget, ExecutionIntentSubject, IntentKind,
    MACHINE_SHARING_FRESHNESS_TTL_MS, MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION,
    MachineSharingHead, MachineSharingHeadStatus, MachineSharingOuterEnvelope,
    MachineSharingPolicyBody, MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4,
    RpcSecretRecipientV2, canonical_intent_digest, encrypt_rpc_secret_v2,
    seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort, ClockPort,
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort,
    HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
    MachineId, ManagedArtifactSource, PermissionDecision, PortError, PortErrorKind, PortResult,
    ProjectStorePort, SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict,
    StorageLeaseMode, SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, WorkspaceId,
    WorktreeLease, WorktreePort,
};
use lody_runtime::{
    DaemonDependencies, DaemonRuntime, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState,
    InMemoryE2eeWorkspaceTrust, sorbet_rpc_secret_context,
};
use lody_sim::SimClock;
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
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use zeroize::Zeroizing;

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

#[derive(Default)]
struct RecordingSorbetControl {
    commands: Mutex<Vec<SorbetControlCommand>>,
    mirror: Mutex<Option<SorbetStoreMirror>>,
    sinks: Mutex<Vec<Arc<dyn StoreMirrorSink>>>,
}

impl RecordingSorbetControl {
    fn recorded_commands(&self) -> Vec<SorbetControlCommand> {
        self.commands.lock().expect("commands lock").clone()
    }
}

#[async_trait]
impl SorbetControlPort for RecordingSorbetControl {
    async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
        let serialized = serde_json::to_string(&command).expect("serialize SorbetControlCommand");
        assert!(
            !serialized.contains("configId") && !serialized.contains("config_id"),
            "SorbetControlCommand must strip configId before reaching SorbetControlPort: {serialized}"
        );
        self.commands
            .lock()
            .expect("commands lock")
            .push(command.clone());

        match command {
            SorbetControlCommand::CredentialsList => Ok(SorbetControlResult::CredentialsList {
                credentials: vec![SorbetCredentialSummary {
                    provider_id: "anthropic".to_string(),
                    credential_type: "api_key".to_string(),
                }],
                authentication_methods: Some(Vec::new()),
            }),
            SorbetControlCommand::CredentialsLogout { .. } => {
                Ok(SorbetControlResult::CredentialsLogout)
            }
            SorbetControlCommand::ProvidersList => Ok(SorbetControlResult::ProvidersList {
                providers: Vec::new(),
            }),
            SorbetControlCommand::ProvidersCreate { provider } => {
                let created = SorbetCustomProvider {
                    id: "sim-proxy-1".to_string(),
                    name: provider.name,
                    protocol: provider.protocol,
                    base_url: provider.base_url,
                    models: provider.models,
                };
                let snapshot = SorbetStoreMirror {
                    credentials: vec![SorbetCredentialSummary {
                        provider_id: "sim-proxy-1".to_string(),
                        credential_type: "api_key".to_string(),
                    }],
                    providers: vec![created.clone()],
                    models: vec![SorbetAvailableModel {
                        selector: "sim-proxy-1/gpt-5".to_string(),
                        provider_id: "sim-proxy-1".to_string(),
                        model_id: "gpt-5".to_string(),
                        display_name: "GPT-5".to_string(),
                    }],
                };
                *self.mirror.lock().expect("mirror lock") = Some(snapshot.clone());
                for sink in self.sinks.lock().expect("sinks lock").iter() {
                    sink.on_store_mirror_changed(snapshot.clone());
                }
                Ok(SorbetControlResult::ProvidersCreate { provider: created })
            }
            SorbetControlCommand::ProvidersUpdate {
                provider_id,
                provider,
            } => Ok(SorbetControlResult::ProvidersUpdate {
                provider: SorbetCustomProvider {
                    id: provider_id,
                    name: provider.name,
                    protocol: provider.protocol,
                    base_url: provider.base_url,
                    models: Vec::new(),
                },
            }),
            SorbetControlCommand::ProvidersDelete { .. } => {
                Ok(SorbetControlResult::ProvidersDelete)
            }
            SorbetControlCommand::ProvidersRefresh { .. } => {
                Ok(SorbetControlResult::ProvidersRefresh)
            }
            SorbetControlCommand::ModelsList { .. } => Ok(SorbetControlResult::ModelsList {
                models: vec![SorbetAvailableModel {
                    selector: "sim-proxy-1/gpt-5".to_string(),
                    provider_id: "sim-proxy-1".to_string(),
                    model_id: "gpt-5".to_string(),
                    display_name: "GPT-5".to_string(),
                }],
            }),
            SorbetControlCommand::HostSettingsGet { .. } => {
                Ok(SorbetControlResult::HostSettingsGet {
                    settings: SorbetHostSettings {
                        sandbox_mode: Some(SorbetSandboxMode::WorkspaceWrite),
                        permission_mode_ceiling: Some(SorbetPermissionModeCeiling::Auto),
                        ..Default::default()
                    },
                })
            }
            SorbetControlCommand::HostSettingsUpdate { patch } => {
                Ok(SorbetControlResult::HostSettingsUpdate {
                    settings: SorbetHostSettings {
                        sandbox_mode: patch.sandbox_mode,
                        permission_mode_ceiling: patch.permission_mode_ceiling,
                        network: patch.network,
                        approval_reviewer: patch.approval_reviewer.flatten(),
                        default_child_model: patch.default_child_model.flatten(),
                        harness_feedback: patch.harness_feedback,
                    },
                })
            }
        }
    }

    async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
        Ok(self.mirror.lock().expect("mirror lock").clone())
    }

    async fn subscribe_store_mirror(
        &self,
        sink: Arc<dyn StoreMirrorSink>,
    ) -> PortResult<StoreMirrorSubscription> {
        self.sinks.lock().expect("sinks lock").push(sink);
        Ok(StoreMirrorSubscription::noop())
    }
}

struct DeviceKeys {
    seed: [u8; 32],
    device_id: [u8; 32],
    signing_pk: Vec<u8>,
    ctrl_pk: Vec<u8>,
    enc_pk: Vec<u8>,
    tr_pk: Vec<u8>,
}

fn derive_keys(base: u8) -> DeviceKeys {
    let profile = ProtocolProfile::lody_v1();
    let seed = [base; 32];
    let enc_seed = [base.wrapping_add(0x40); 32];
    let tr_seed = [base.wrapping_add(0x80); 32];
    let ctrl_pk = derive_control_public_key(&seed, &profile);
    let dev_p384 = derive_device_p384_key(&seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let device_id = derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);
    DeviceKeys {
        seed,
        device_id,
        signing_pk: dev_p384.public_key().to_vec(),
        ctrl_pk: ctrl_pk.to_vec(),
        enc_pk: enc_pk.to_vec(),
        tr_pk: tr_pk.to_vec(),
    }
}

#[allow(clippy::too_many_arguments)]
fn sign_intent_for_rpc(
    keys: &DeviceKeys,
    genesis: [u8; 32],
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    scope: &str,
    request_id: &str,
    method: &str,
    params: &Value,
    ledger_position: u64,
    ledger_head: [u8; 32],
) -> String {
    let profile = ProtocolProfile::lody_v1();
    let content_digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": params,
    }))
    .expect("canonical digest");
    let subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: machine_id.0.clone(),
        scope: scope.to_string(),
        message_id: request_id.to_string(),
        content_digest,
        ledger_position,
        ledger_head,
    };
    subject
        .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode intent base64url")
}

fn build_signed_machine_sharing_version(
    owner_keys: &DeviceKeys,
    scope: &MachineSharingScope,
    revision: u64,
    previous_digest: Option<String>,
    shared_with_team: bool,
    projects: Vec<&str>,
) -> (MachineSharingHead, MachineSharingV4) {
    let profile = ProtocolProfile::lody_v1();
    let req_id = hex::encode([revision as u8; 16]);
    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision,
        previous_digest: previous_digest.clone(),
        shared_with_team,
        projects: projects.into_iter().map(String::from).collect(),
        signer: hex::encode(owner_keys.device_id),
        issued_at: 1_760_000_000_000 + revision,
        request_id: req_id.clone(),
        sessions: Vec::new(),
    };
    let policy_bytes = policy.encode_cbor().expect("encode policy cbor");
    let sig = composite_sign(
        &owner_keys.seed,
        &profile,
        &[0u8; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("composite sign policy");
    let outer = MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: owner_keys.ctrl_pk.clone(),
        device_signing_public_key: owner_keys.signing_pk.clone(),
        encryption_public_key: owner_keys.enc_pk.clone(),
        transport_public_key: owner_keys.tr_pk.clone(),
        composite_signature: sig.to_vec(),
    };
    let p384 = derive_device_p384_key(&owner_keys.seed, &profile);
    let epoch_key = [0x42u8; 32];
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        scope,
        1,
        &epoch_key,
        &owner_keys.device_id,
        p384.private_scalar().as_slice(),
        &outer,
        &[revision as u8; CONTENT_NONCE_BYTES],
    )
    .expect("seal machine sharing frame content-v1");
    let digest = hex::encode(Sha256::digest(&frame));
    let head = MachineSharingHead {
        scope: scope.clone(),
        status: MachineSharingHeadStatus::Active,
        revision,
        digest: Some(digest.clone()),
    };
    let original = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision,
        digest,
        previous_digest,
        request_id: req_id,
        frame_hex: hex::encode(frame),
    };
    (head, original)
}

fn seed_agent_config_in_flock(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    config_id: &str,
    owner_machine_id: &str,
    cli_type: &str,
    agent_type: &str,
) {
    let mut flock = flock::Flock::create(flock::FormatConfig::v1(), "seed-peer").expect("flock");
    flock
        .put(
            vec![json!("agentConfig"), json!(config_id)],
            json!({
                "id": config_id,
                "machineId": owner_machine_id,
                "cliType": cli_type,
                "agentType": agent_type,
                "name": "Sorbet",
            }),
            None,
        )
        .expect("put agentConfig");
    let bundle = flock.export_json(None, None, None);
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
    };
    hub.import_room_delta(
        workspace_id,
        &room,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(&bundle).expect("bundle value"),
        },
    )
    .expect("import agentConfig bundle");
}

fn read_sorbet_mirror_flock(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
) -> (flock::Flock, Value) {
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
    };
    let delta = hub
        .export_room_delta(workspace_id, &room, None)
        .expect("export mf");
    let Some(DataPlaneDelta::FlockJson { bundle }) = delta.payload else {
        panic!("expected FlockJson payload");
    };
    let parsed: flock::ExportBundle =
        serde_json::from_value(bundle.clone()).expect("parse ExportBundle");
    let mut flock =
        flock::Flock::create(flock::FormatConfig::v1(), "reader").expect("reader flock");
    flock.import_json(parsed).expect("import flock");
    (flock, bundle)
}

struct DaemonSimHarness {
    _tmp: TempDir,
    data_dir: PathBuf,
    runtime: DaemonRuntime,
    hub: Arc<LoroEngineHub>,
    trust: Arc<InMemoryE2eeWorkspaceTrust>,
    sorbet: Arc<RecordingSorbetControl>,
    clock: Arc<SimClock>,
    workspace_id: WorkspaceId,
    machine_id: MachineId,
    genesis: [u8; 32],
    owner_membership_id: String,
    generation: String,
    owner_keys: DeviceKeys,
    member_keys: DeviceKeys,
    recovery_keys: DeviceKeys,
    ledger_position: u64,
    ledger_head: [u8; 32],
    recipient: RpcSecretRecipientV2,
}

fn build_daemon_harness() -> DaemonSimHarness {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().to_path_buf();
    let machine_id = MachineId("machine-sim-daemon-1".to_string());
    let workspace_id = WorkspaceId("ws-sim-daemon-e2ee".to_string());
    let clock = Arc::new(SimClock::default());
    let ids = Arc::new(SequentialIdGenerator::default());
    let hub = LoroEngineHub::open_dir(&data_dir, machine_id.clone()).expect("open LoroEngineHub");

    let genesis = [0x11u8; 32];
    let hub_seed = [0x09u8; 32];
    hub.configure_workspace_e2ee(&workspace_id, genesis, hub_seed, &[])
        .expect("configure workspace e2ee");

    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    let sorbet = Arc::new(RecordingSorbetControl::default());

    let owner_membership_id = hex::encode([0x22u8; 16]);
    let member_membership_id = hex::encode([0x33u8; 16]);
    let generation = hex::encode([0xAAu8; 32]);

    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: workspace_id.clone(),
        genesis,
        owner_membership_id: owner_membership_id.clone(),
        generation: generation.clone(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.insert_epoch_key(workspace_id.clone(), 1, Zeroizing::new([0x42u8; 32]));

    let owner_keys = derive_keys(0x01);
    let member_keys = derive_keys(0x02);
    let recovery_keys = derive_keys(0x03);

    trust.upsert_device(
        workspace_id.clone(),
        E2eeLedgerDeviceRecord {
            device_id: owner_keys.device_id,
            membership_id: owner_membership_id.clone(),
            user_id: UserId("u_owner".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner_keys.signing_pk.clone(),
        },
    );
    trust.upsert_device(
        workspace_id.clone(),
        E2eeLedgerDeviceRecord {
            device_id: member_keys.device_id,
            membership_id: member_membership_id.clone(),
            user_id: UserId("u_member".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: member_keys.signing_pk.clone(),
        },
    );
    trust.upsert_device(
        workspace_id.clone(),
        E2eeLedgerDeviceRecord {
            device_id: recovery_keys.device_id,
            membership_id: owner_membership_id.clone(),
            user_id: UserId("u_owner".to_string()),
            is_owner: true,
            is_recovery: true,
            revoked: false,
            signing_public_key: recovery_keys.signing_pk.clone(),
        },
    );

    let ledger_position = 7;
    let ledger_head = [0x77u8; 32];
    trust.insert_ledger_head(workspace_id.clone(), ledger_position, ledger_head);

    let recipient_seed = [0x55u8; 32];
    let recipient =
        RpcSecretRecipientV2::from_seed_and_key_id(recipient_seed, "rpc-key-sim-v2".to_string())
            .expect("create recipient");
    trust.insert_rpc_secret_seed(
        workspace_id.clone(),
        recipient.public_key().key_id.clone(),
        Zeroizing::new(recipient_seed),
    );

    seed_agent_config_in_flock(
        &hub,
        &workspace_id,
        &machine_id,
        "cfg-sorbet-1",
        &machine_id.0,
        "builtin",
        "sorbet",
    );

    let runtime = DaemonRuntime::new(DaemonDependencies {
        machine_id: machine_id.clone(),
        identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), vec![]),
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
        clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
        ids,
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_e2ee_trust(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>)
    .with_sorbet_control(Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>);

    runtime
        .store_mirror_sink()
        .register_workspace(workspace_id.clone());

    DaemonSimHarness {
        _tmp: tmp,
        data_dir,
        runtime,
        hub,
        trust,
        sorbet,
        clock,
        workspace_id,
        machine_id,
        genesis,
        owner_membership_id,
        generation,
        owner_keys,
        member_keys,
        recovery_keys,
        ledger_position,
        ledger_head,
        recipient,
    }
}

#[tokio::test]
async fn loop_7_daemon_e2ee_gateway_sorbet_rpc_secret_v2_and_zero_secret_mirror() {
    tokio::time::pause();
    let h = build_daemon_harness();
    h.runtime
        .start_sorbet_store_mirror()
        .await
        .expect("start mirror");

    // Seed MachineSharingV4 policy for this machine & shared project.
    let scope = MachineSharingScope {
        workspace_id: h.workspace_id.clone(),
        genesis_hash: hex::encode(h.genesis),
        machine_id: h.machine_id.clone(),
        owner_membership_id: h.owner_membership_id.clone(),
        generation: h.generation.clone(),
    };
    let (head_r1, orig_r1) = build_signed_machine_sharing_version(
        &h.owner_keys,
        &scope,
        1,
        None,
        true,
        vec!["proj-sim-1"],
    );
    h.trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: head_r1.revision,
                digest: head_r1.digest.clone().expect("digest"),
                inline_version: Some(Box::new(orig_r1)),
            },
        )
        .expect("set MachineSharingV4 head");

    // 1. Owner A seals apiKey with X-Wing rpc-secret v2 and signs ExecutionIntentV2 for sorbet/providers-create.
    let req_id = "req-sim-sorbet-create";
    let method = "sorbet/providers-create";
    let secret_ctx = sorbet_rpc_secret_context(&h.workspace_id.0, &h.machine_id.0, method, req_id)
        .expect("secret ctx");
    let api_key_envelope = encrypt_rpc_secret_v2(
        h.recipient.public_key(),
        "sk-sim-unsealed-secret-42",
        &secret_ctx,
    )
    .expect("seal apiKey with rpc-secret v2");

    let params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "Sim Gateway",
            "protocol": "openai-responses",
            "baseUrl": "http://127.0.0.1:4100/v1",
            "models": [{ "id": "gpt-5", "name": "GPT-5" }]
        },
        "apiKey": api_key_envelope,
    });
    let intent_b64 = sign_intent_for_rpc(
        &h.owner_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        req_id,
        method,
        &params,
        h.ledger_position,
        h.ledger_head,
    );

    let resp = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.to_string(),
            params,
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(intent_b64),
        })
        .await
        .expect("sorbet/providers-create succeeds");
    assert_eq!(resp["type"], "sorbet/providers-create");
    assert_eq!(resp["provider"]["id"], "sim-proxy-1");

    // 2. Verify all 9 remaining sorbet/* commands also strip configId and route cleanly.
    let other_methods: Vec<(&str, Value)> = vec![
        (
            "sorbet/credentials-list",
            json!({ "configId": "cfg-sorbet-1" }),
        ),
        (
            "sorbet/credentials-logout",
            json!({ "configId": "cfg-sorbet-1", "providerId": "anthropic" }),
        ),
        (
            "sorbet/providers-list",
            json!({ "configId": "cfg-sorbet-1" }),
        ),
        (
            "sorbet/providers-update",
            json!({
                "configId": "cfg-sorbet-1",
                "providerId": "sim-proxy-1",
                "provider": {
                    "name": "Updated Sim Gateway",
                    "protocol": "anthropic-messages",
                    "baseUrl": "http://127.0.0.1:4101"
                }
            }),
        ),
        (
            "sorbet/providers-delete",
            json!({ "configId": "cfg-sorbet-1", "providerId": "sim-proxy-1" }),
        ),
        (
            "sorbet/providers-refresh",
            json!({ "configId": "cfg-sorbet-1", "providerId": "sim-proxy-1" }),
        ),
        (
            "sorbet/models-list",
            json!({ "configId": "cfg-sorbet-1", "providerId": "sim-proxy-1" }),
        ),
        (
            "sorbet/host-settings-get",
            json!({ "includeHarnessFeedback": true }),
        ),
        (
            "sorbet/host-settings-update",
            json!({
                "patch": {
                    "sandboxMode": "workspace-write",
                    "permissionModeCeiling": "auto",
                    "network": { "mode": "allowlist", "allowedDomains": ["api.anthropic.com"] },
                    "approvalReviewer": null
                }
            }),
        ),
    ];

    for (idx, (m, p)) in other_methods.into_iter().enumerate() {
        let rid = format!("req-sim-sorbet-{idx}");
        let intent = sign_intent_for_rpc(
            &h.owner_keys,
            h.genesis,
            &h.workspace_id,
            &h.machine_id,
            &h.machine_id.0,
            &rid,
            m,
            &p,
            h.ledger_position,
            h.ledger_head,
        );
        let out = h
            .runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: h.workspace_id.clone(),
                machine_id: h.machine_id.clone(),
                request_id: rid,
                method: m.to_string(),
                params: p,
                requester_device_id_hex: hex::encode(h.owner_keys.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .unwrap_or_else(|e| panic!("{m} failed: {e}"));
        assert_eq!(out["type"], m);
    }
    assert_eq!(h.sorbet.recorded_commands().len(), 10);

    // 3. Verify DaemonStoreMirrorSink wrote sorbetStore to Machine Flock with ZERO plaintext secrets (in memory & on disk!).
    let (mut flock, bundle_json) = read_sorbet_mirror_flock(&h.hub, &h.workspace_id, &h.machine_id);
    let providers_row = flock
        .get(vec![json!("sorbetStore"), json!("providers")])
        .expect("sorbetStore providers row");
    assert_eq!(providers_row["providers"][0]["id"], "sim-proxy-1");
    let bundle_str = serde_json::to_string(&bundle_json).expect("bundle str");
    assert!(!bundle_str.contains("sk-sim-unsealed-secret-42"));
    assert!(!bundle_str.contains("apiKey"));

    // Scan SQLite files under data_dir/loro to guarantee zero secret leakage on disk.
    fn collect_bytes_recursive(dir: &Path, needle: &[u8]) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    collect_bytes_recursive(&p, needle);
                } else if let Ok(bytes) = std::fs::read(&p) {
                    assert!(
                        !bytes.windows(needle.len()).any(|w| w == needle),
                        "plaintext secret leaked on disk in {}",
                        p.display()
                    );
                }
            }
        }
    }
    collect_bytes_recursive(&h.data_dir, b"sk-sim-unsealed-secret-42");

    // 4. All 10 E2EE_LOCAL_ONLY_METHODS fail closed with Forbidden without touching SorbetControlPort!
    let count_before_neg = h.sorbet.recorded_commands().len();
    assert_eq!(E2EE_LOCAL_ONLY_METHODS.len(), 10);
    for local_method in E2EE_LOCAL_ONLY_METHODS {
        let m = local_method.as_str();
        let params = json!({ "sessionId": "s-1" });
        let rid = format!("req-local-only-{m}");
        let intent = sign_intent_for_rpc(
            &h.owner_keys,
            h.genesis,
            &h.workspace_id,
            &h.machine_id,
            &h.machine_id.0,
            &rid,
            m,
            &params,
            h.ledger_position,
            h.ledger_head,
        );
        let err = h
            .runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: h.workspace_id.clone(),
                machine_id: h.machine_id.clone(),
                request_id: rid,
                method: m.to_string(),
                params,
                requester_device_id_hex: hex::encode(h.owner_keys.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .expect_err("E2EE_LOCAL_ONLY_METHODS must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "method {m}");
    }

    // 5. Rejects v1 P-256 envelope, tampered intent, recovery device, non-owner ownerOnly RPC, and unshared project.
    let v1_params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "Legacy",
            "protocol": "openai-completions",
            "baseUrl": "http://127.0.0.1:4100/v1",
            "models": []
        },
        "apiKey": {
            "type": "rpc-secret-envelope-v1",
            "algorithm": "ECDH-P256-AES-256-GCM",
            "keyId": "k1",
            "ephemeralPublicKey": { "kty": "EC", "crv": "P-256", "x": "AA", "y": "BB" },
            "iv": "AA",
            "ciphertext": "BB"
        }
    });
    let v1_intent = sign_intent_for_rpc(
        &h.owner_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-v1-reject",
        "sorbet/providers-create",
        &v1_params,
        h.ledger_position,
        h.ledger_head,
    );
    let v1_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-v1-reject".to_string(),
            method: "sorbet/providers-create".to_string(),
            params: v1_params,
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(v1_intent),
        })
        .await
        .expect_err("rpc-secret v1 rejected");
    assert_eq!(v1_err.kind, PortErrorKind::InvalidInput);

    // Tampered ExecutionIntentV2 rejected.
    let signed_p = json!({ "configId": "cfg-sorbet-1" });
    let good_intent = sign_intent_for_rpc(
        &h.owner_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-tampered",
        "sorbet/providers-list",
        &signed_p,
        h.ledger_position,
        h.ledger_head,
    );
    let tamper_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-tampered".to_string(),
            method: "sorbet/providers-list".to_string(),
            params: json!({ "configId": "cfg-sorbet-1", "injected": true }),
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(good_intent),
        })
        .await
        .expect_err("tampered params rejected");
    assert_eq!(tamper_err.kind, PortErrorKind::Unauthorized);

    // Recovery device rejected.
    let rec_intent = sign_intent_for_rpc(
        &h.recovery_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-rec-dev",
        "sorbet/providers-list",
        &signed_p,
        h.ledger_position,
        h.ledger_head,
    );
    let rec_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-rec-dev".to_string(),
            method: "sorbet/providers-list".to_string(),
            params: signed_p,
            requester_device_id_hex: hex::encode(h.recovery_keys.device_id),
            e2ee_intent: Some(rec_intent),
        })
        .await
        .expect_err("recovery device rejected");
    assert_eq!(rec_err.kind, PortErrorKind::Forbidden);

    // Non-owner rejected on ownerOnly method.
    let member_owner_only_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-member-owner-only".to_string(),
            method: "machine/list-fork-conflicts".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("non-owner rejected on ownerOnly method");
    assert_eq!(member_owner_only_err.kind, PortErrorKind::Forbidden);

    // Cross-member project read allowed for shared project, denied for unshared project, and fails closed after 15m TTL when trust unavailable!
    let proj_ok = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-proj-ok".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-sim-1" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect("shared project authorized");
    assert_eq!(
        proj_ok.target,
        E2eeFeatureTarget::Project {
            local_project_id: "proj-sim-1".to_string(),
        }
    );

    let proj_denied = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-proj-no".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-unshared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("unshared project denied");
    assert_eq!(proj_denied.kind, PortErrorKind::Forbidden);

    // Advance SimClock past 15m TTL with stale/absent head -> fail closed!
    h.clock
        .advance(Duration::from_millis(MACHINE_SHARING_FRESHNESS_TTL_MS + 1))
        .await;
    h.trust
        .set_machine_sharing_head(&scope, MachineSharingReadHeadReply::Absent)
        .expect("clear head");
    let ttl_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-ttl-expired".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-sim-1" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("expired MachineSharingV4 cache without fresh head must fail closed");
    assert_eq!(ttl_err.kind, PortErrorKind::Conflict);

    assert_eq!(
        h.sorbet.recorded_commands().len(),
        count_before_neg,
        "SorbetControlPort must never be called on rejected requests"
    );

    h.runtime.shutdown().await;
}
