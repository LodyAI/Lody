mod common;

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
            SorbetControlCommand::HostSettingsUpdate { patch, .. } => {
                Ok(SorbetControlResult::HostSettingsUpdate {
                    settings: SorbetHostSettings {
                        sandbox_mode: patch.sandbox_mode,
                        permission_mode_ceiling: patch.permission_mode_ceiling,
                        network: patch.network,
                        approval_reviewer: patch.approval_reviewer.flatten(),
                        default_child_model: patch.default_child_model.flatten(),
                        harness_feedback: patch.harness_feedback,
                        ..Default::default()
                    },
                })
            }
            SorbetControlCommand::PluginsScan { workspace, .. } => {
                Ok(SorbetControlResult::PluginsScan {
                    scan: json!({ "workspace": workspace, "entries": [] }),
                })
            }
            SorbetControlCommand::PluginsConfigGet => {
                Ok(SorbetControlResult::PluginsConfigGet { config: json!({}) })
            }
            SorbetControlCommand::PluginsConfigUpdate { patch } => {
                Ok(SorbetControlResult::PluginsConfigUpdate { config: patch })
            }
            SorbetControlCommand::PluginsEntryConfigure { entry } => {
                Ok(SorbetControlResult::PluginsEntryConfigure {
                    config: json!({ "entries": { "echo": entry } }),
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

/// An encrypted workspace reads this machine's own agent configs from its private store, not from
/// the synced Machine Flock.
fn save_own_agent_config(hub: &LoroEngineHub, workspace_id: &WorkspaceId, machine_id: &MachineId) {
    let saved = DataPlaneSyncPort::control_machine_agents_with_capabilities(
        hub,
        workspace_id,
        json!({
            "action": "save",
            "operationId": "00000000-0000-4000-8000-000000000001",
            "expectedRevision": null,
            "config": {
                "id": "cfg-sorbet-1",
                "machineId": machine_id.0,
                "cliType": "builtin",
                "agentType": "sorbet",
                "name": "Sorbet",
                "env": {},
            },
        }),
        &["machineAgentConfig"],
    )
    .expect("save agent config");
    assert_eq!(saved["ok"], true, "{saved}");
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

    // The store mirror also shares the Machine Flock, where the same row must survive.
    save_own_agent_config(&hub, &workspace_id, &machine_id);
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
        ("sorbet/plugins-scan", json!({ "workspace": "/work" })),
        ("sorbet/plugins-config-get", json!({})),
        (
            "sorbet/plugins-config-update",
            json!({ "patch": { "discovery": { "piUser": true } } }),
        ),
        (
            "sorbet/plugins-entry-configure",
            json!({ "entryId": "directory:lint", "enabled": null, "config": { "apiKey": "x" } }),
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
    assert_eq!(h.sorbet.recorded_commands().len(), 14);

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

    // 4. All E2EE_LOCAL_ONLY_METHODS fail closed with Forbidden without touching SorbetControlPort!
    let count_before_neg = h.sorbet.recorded_commands().len();
    assert_eq!(E2EE_LOCAL_ONLY_METHODS.len(), 11);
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

#[tokio::test]
async fn lody_client_session_mq_declares_movable_list_interoperably() {
    use lody_client::{
        ClientCommand, ClientHostBridge, ClientReply, ClientStartConfig, LodyClientPort,
        LodyClientRuntime, PlaintextStubE2eeEngine,
    };
    use lody_core::LodyControlBackend;
    use loro::{Container, ContainerType, LoroDoc, LoroValue, ValueOrContainer};
    use loro_repo_client::loro_repo_types::{
        DocNodeKind, DocRootContainerKind, DocSchema, EncryptionPolicy, WirePatch, WirePath,
        WirePatternSeg, WireValue,
    };
    use loro_repo_client::{ClientOptions, NamespaceConfig, ReadMode};

    let tmp = TempDir::new().expect("tempdir");
    let machine_id = MachineId("m-mq-schema".to_string());
    let ws = WorkspaceId("ws-mq-schema".to_string());
    let sid = SessionId("sess-mq-1".to_string());
    let clock = Arc::new(SimClock::default());
    let kek = Arc::new(common::InMemoryKekCustody::default());

    let start_rt = |hub: &LoroEngineHub, data_dir: &Path| {
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let backend: Arc<dyn LodyControlBackend> = common::make_backend("user-mq-1");
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(common::SimHostBridge {
            token: Some("tok-mq-1".to_string()),
            kek: Arc::clone(&kek),
            passkey: common::MockPasskeyPort,
        });
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            backend,
            host_bridge,
            Arc::new(PlaintextStubE2eeEngine::default()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));
        let cfg = ClientStartConfig {
            server_profile: common::test_profile(),
            base_data_dir: data_dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        };
        (runtime, cfg)
    };

    let hub1 = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open hub1");
    let (rt1, cfg1) = start_rt(&hub1, tmp.path());
    rt1.start(cfg1).await.expect("start rt1");
    drop(
        rt1.execute(ClientCommand::Workspace {
            action: "attach".into(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": { "mode": "plaintext" } }),
        })
        .await
        .expect("attach"),
    );
    drop(
        rt1.execute(ClientCommand::Session {
            action: "create".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({ "title": "MQ Schema Session" }),
        })
        .await
        .expect("create"),
    );
    drop(
        rt1.execute(ClientCommand::Session {
            action: "subscribe".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("subscribe"),
    );
    for (tid, body) in [("t-1", "first mq prompt"), ("t-2", "second mq prompt")] {
        drop(
            rt1.execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId(tid.into())),
                payload: json!({ "prompt": body }),
            })
            .await
            .expect("send_message"),
        );
    }
    rt1.stop().await.expect("stop rt1");
    drop(rt1);
    hub1.engine()
        .suspend(Default::default())
        .await
        .expect("release engine storage before cold reopen");
    drop(hub1);

    // Cold reopen across engine + runtime restart.
    let hub2 = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("reopen hub2");
    let (rt2, cfg2) = start_rt(&hub2, tmp.path());
    rt2.start(cfg2).await.expect("start rt2");
    drop(
        rt2.execute(ClientCommand::Workspace {
            action: "attach".into(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": { "mode": "plaintext" } }),
        })
        .await
        .expect("reattach workspace after reopen"),
    );
    let ClientReply::Json { data: got2, .. } = rt2
        .execute(ClientCommand::Session {
            action: "get".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("get after reopen")
    else {
        panic!("json reply");
    };
    let got_mq = got2["doc"]["mq"].as_array().expect("reopened mq array");
    assert_eq!(got_mq.len(), 2);
    assert_eq!(got_mq[0]["userTurnId"], "t-1");
    assert_eq!(got_mq[1]["userTurnId"], "t-2");

    // Independent TS-convention reader: raw LoroDoc movable_list + RepoClient TS schema.
    let reader_client = hub2.engine().connect_in_process(ClientOptions::default());
    let plain_ns = reader_client.namespace(
        &ws.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );
    let read_movable_items = |raw_bytes: &[u8]| -> Vec<(String, String)> {
        let doc = LoroDoc::new();
        doc.import(raw_bytes).expect("import raw session bytes");
        let shallow = doc.get_value();
        let LoroValue::Map(roots) = shallow else {
            panic!("expected root map");
        };
        let Some(LoroValue::Container(mq_cid)) = roots.get("mq") else {
            panic!("expected mq root container");
        };
        assert_eq!(mq_cid.container_type(), ContainerType::MovableList);
        let ml = doc.get_movable_list("mq");
        (0..ml.len())
            .map(|i| {
                let Some(ValueOrContainer::Container(Container::Map(m))) = ml.get(i) else {
                    panic!("expected LoroMap item at mq[{i}]");
                };
                let Some(ValueOrContainer::Value(LoroValue::String(tid))) = m.get("userTurnId")
                else {
                    panic!("userTurnId must be atomic Value string");
                };
                let Some(ValueOrContainer::Value(LoroValue::String(prompt))) = m.get("task") else {
                    panic!("task must be atomic Value string");
                };
                (tid.to_string(), prompt.to_string())
            })
            .collect()
    };

    let raw_before = plain_ns
        .doc("session-sess-mq-1", None)
        .export_raw()
        .await
        .expect("export raw before promote");
    assert_eq!(
        read_movable_items(&raw_before.bytes),
        vec![
            ("t-1".to_string(), "first mq prompt".to_string()),
            ("t-2".to_string(), "second mq prompt".to_string()),
        ]
    );

    let ts_schema = DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    };
    let ts_roots = ts_schema.roots.clone();
    let ts_mq_path: WirePath = serde_json::from_value(json!(["mq"])).expect("mq path");
    let ts_snap = plain_ns
        .doc("session-sess-mq-1", Some(ts_schema.clone()))
        .with_root_containers(ts_roots.clone())
        .read(ts_mq_path.0.clone(), ReadMode::PullOnce)
        .await
        .expect("independent TS schema DocRead on mq");
    let ts_items: Value =
        serde_json::to_value(WireValue(ts_snap.value)).expect("encode ts mq snapshot value");
    let ts_arr = ts_items.as_array().expect("ts mq array");
    assert_eq!(ts_arr.len(), 2);
    assert!(
        ts_arr[0]["$cid"].as_str().is_some_and(|s| !s.is_empty()),
        "expected $cid on mq[0], got {ts_arr:?}"
    );
    assert_eq!(ts_arr[0]["userTurnId"], "t-1");
    assert_eq!(ts_arr[0]["task"], "first mq prompt");
    assert_eq!(ts_arr[1]["userTurnId"], "t-2");
    assert_eq!(ts_arr[1]["task"], "second mq prompt");

    // Dequeue head item (`t-1`), then enqueue `t-3`, and verify independent reader sees `[t-2, t-3]` once each.
    let ClientReply::Json { data: prom, .. } = rt2
        .execute(ClientCommand::Session {
            action: "promote_queued_message".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("promote_queued_message")
    else {
        panic!("json reply");
    };
    assert_eq!(prom["promoted"]["userTurnId"], "t-1");
    drop(
        rt2.execute(ClientCommand::Session {
            action: "send_message".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: Some(TurnId("t-3".into())),
            payload: json!({ "prompt": "third mq prompt" }),
        })
        .await
        .expect("send_message t-3"),
    );
    let raw_after = plain_ns
        .doc("session-sess-mq-1", None)
        .export_raw()
        .await
        .expect("export raw after promote");
    assert_eq!(
        read_movable_items(&raw_after.bytes),
        vec![
            ("t-2".to_string(), "second mq prompt".to_string()),
            ("t-3".to_string(), "third mq prompt".to_string()),
        ]
    );

    // TS-created session without `mq` initialized yet allows Rust `send_message` to initialize `MovableList`.
    let ts_sid = SessionId("sess-ts-no-mq".to_string());
    let ts_init: WirePatch = serde_json::from_value(json!([
        { "op": "set", "path": ["session", "id"], "value": "sess-ts-no-mq" }
    ]))
    .expect("ts init");
    plain_ns
        .doc("session-sess-ts-no-mq", Some(ts_schema))
        .with_root_containers(ts_roots)
        .apply_patch(ts_init.0, None)
        .await
        .expect("seed ts session without mq");
    drop(
        rt2.execute(ClientCommand::Session {
            action: "send_message".into(),
            workspace_id: ws,
            session_id: Some(ts_sid),
            turn_id: Some(TurnId("ts-1".into())),
            payload: json!({ "prompt": "queued after ts create" }),
        })
        .await
        .expect("send_message into uninitialized mq"),
    );
    let ts_raw = plain_ns
        .doc("session-sess-ts-no-mq", None)
        .export_raw()
        .await
        .expect("export ts-created raw");
    assert_eq!(
        read_movable_items(&ts_raw.bytes),
        vec![("ts-1".to_string(), "queued after ts create".to_string())]
    );

    rt2.stop().await.expect("stop rt2");
}

fn ts_session_doc_schema() -> (
    loro_repo_client::loro_repo_types::DocSchema,
    BTreeMap<String, loro_repo_client::loro_repo_types::DocRootContainerKind>,
) {
    use loro_repo_client::loro_repo_types::{
        DocNodeKind, DocRootContainerKind, DocSchema, DocSchemaRule, WirePatternSeg,
    };

    let schema = DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
            ("cancelRequest".to_string(), DocRootContainerKind::Map),
            ("forkOperation".to_string(), DocRootContainerKind::Map),
            ("notification".to_string(), DocRootContainerKind::Map),
            ("preview".to_string(), DocRootContainerKind::Map),
            (
                "externalHistoryCursor".to_string(),
                DocRootContainerKind::Map,
            ),
            ("acpRuntimeConfig".to_string(), DocRootContainerKind::Map),
        ]),
        rules: vec![DocSchemaRule {
            pattern: vec![
                WirePatternSeg::Key("history".into()),
                WirePatternSeg::Any,
                WirePatternSeg::Key("items".into()),
                WirePatternSeg::Any,
                WirePatternSeg::Key("text".into()),
            ],
            kind: DocNodeKind::Text,
        }],
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    };
    let roots = schema.roots.clone();
    (schema, roots)
}

fn ts_mq_item(user_turn_id: &str, task: &str, timestamp: &str) -> Value {
    json!({
        "userTurnId": user_turn_id,
        "task": task,
        "userId": "user-mq-dual",
        "timestamp": timestamp,
        "operationId": format!("queue:{user_turn_id}"),
        "acpSessionConfig": { "agentName": "codex" },
    })
}

fn mq_item_id_and_body(item: &Value) -> (String, String) {
    let id = item
        .get("userTurnId")
        .and_then(Value::as_str)
        .expect("mq item must expose userTurnId");
    let body = item
        .get("task")
        .and_then(Value::as_str)
        .expect("mq item must expose task");
    (id.to_string(), body.to_string())
}

fn read_raw_movable_mq_entries(raw_bytes: &[u8]) -> Vec<(String, String)> {
    use loro::{Container, ContainerType, LoroDoc, LoroValue, ValueOrContainer};

    let doc = LoroDoc::new();
    doc.import(raw_bytes).expect("import raw session bytes");
    let LoroValue::Map(roots) = doc.get_value() else {
        panic!("expected root map");
    };
    let Some(LoroValue::Container(mq_cid)) = roots.get("mq") else {
        panic!("expected mq root container");
    };
    assert_eq!(mq_cid.container_type(), ContainerType::MovableList);
    let ml = doc.get_movable_list("mq");
    (0..ml.len())
        .map(|i| {
            let Some(ValueOrContainer::Container(Container::Map(m))) = ml.get(i) else {
                panic!("expected LoroMap item at mq[{i}]");
            };
            let id = match m.get("userTurnId") {
                Some(ValueOrContainer::Value(LoroValue::String(s))) => s.to_string(),
                other => panic!("expected atomic string turn id at mq[{i}], got {other:?}"),
            };
            let body = match m.get("task") {
                Some(ValueOrContainer::Value(LoroValue::String(s))) => s.to_string(),
                other => panic!("expected atomic string body at mq[{i}], got {other:?}"),
            };
            (id, body)
        })
        .collect()
}

async fn assert_ts_reads_mq_exact(
    ns: &loro_repo_client::Namespace,
    doc_id: &str,
    expected: &[(&str, &str)],
) {
    use loro_repo_client::ReadMode;
    use loro_repo_client::loro_repo_types::{WirePath, WireValue};
    use std::collections::BTreeSet;

    let (schema, roots) = ts_session_doc_schema();
    let mq_path: WirePath = serde_json::from_value(json!(["mq"])).expect("mq path");
    let snap = ns
        .doc(doc_id, Some(schema))
        .with_root_containers(roots)
        .read(mq_path.0, ReadMode::PullOnce)
        .await
        .expect("TS schema DocRead on mq");
    let encoded: Value = serde_json::to_value(WireValue(snap.value)).expect("encode mq snapshot");
    let arr = encoded.as_array().expect("ts mq array");

    let mut seen_cids = BTreeSet::new();
    let mut seen_ids = BTreeSet::new();
    let mut actual = Vec::with_capacity(arr.len());
    for item in arr {
        let cid = item
            .get("$cid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| panic!("expected non-empty $cid on ts mq item: {item:?}"));
        assert!(
            seen_cids.insert(cid.to_string()),
            "duplicate $cid '{cid}' in ts mq: {arr:?}"
        );
        let (id, body) = mq_item_id_and_body(item);
        assert!(
            seen_ids.insert(id.clone()),
            "duplicate mq id '{id}' in ts mq: {arr:?}"
        );
        actual.push((id, body));
    }
    let expected_vec: Vec<(String, String)> = expected
        .iter()
        .map(|(id, body)| ((*id).to_string(), (*body).to_string()))
        .collect();
    assert_eq!(actual, expected_vec, "TS DocRead mq order/IDs mismatch");

    let raw = ns
        .doc(doc_id, None)
        .export_raw()
        .await
        .expect("export raw session doc");
    assert_eq!(
        read_raw_movable_mq_entries(&raw.bytes),
        expected_vec,
        "raw LoroMovableList mq order/IDs mismatch"
    );
}

async fn assert_rust_reads_mq_exact(
    rt: &lody_client::LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    expected: &[(&str, &str)],
) {
    use lody_client::{ClientCommand, ClientReply, LodyClientPort};
    use std::collections::BTreeSet;

    let ClientReply::Json { data: got, .. } = rt
        .execute(ClientCommand::Session {
            action: "get".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("Rust Session::get")
    else {
        panic!("expected json reply for Session::get");
    };
    assert_eq!(got["deleted"], json!(false));
    if got["doc"]["session"].is_object() {
        assert_eq!(got["doc"]["session"]["id"], sid.0);
    } else {
        assert_eq!(got["doc"]["meta"]["sessionId"], sid.0);
    }
    let arr = got["doc"]["mq"].as_array().expect("Rust mq array");
    let mut seen_ids = BTreeSet::new();
    let mut actual = Vec::with_capacity(arr.len());
    for item in arr {
        let (id, body) = mq_item_id_and_body(item);
        assert!(
            seen_ids.insert(id.clone()),
            "duplicate mq id '{id}' in Rust Session::get: {arr:?}"
        );
        actual.push((id, body));
    }
    let expected_vec: Vec<(String, String)> = expected
        .iter()
        .map(|(id, body)| ((*id).to_string(), (*body).to_string()))
        .collect();
    assert_eq!(
        actual, expected_vec,
        "Rust Session::get mq order/IDs mismatch"
    );
}

#[tokio::test]
async fn lody_client_ts_write_then_rust_repeat_create_and_first_send_preserve_mq_order_and_ids() {
    use lody_client::{
        ClientCommand, ClientHostBridge, ClientReply, ClientStartConfig, LodyClientPort,
        LodyClientRuntime, PlaintextStubE2eeEngine,
    };
    use lody_core::LodyControlBackend;
    use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;
    use loro_repo_client::loro_repo_types::{EncryptionPolicy, WirePatch, WireValue};
    use loro_repo_client::{ClientOptions, NamespaceConfig};

    let tmp = TempDir::new().expect("tempdir");
    let machine_id = MachineId("m-mq-dual".to_string());
    let ws = WorkspaceId("ws-mq-dual".to_string());
    let clock = Arc::new(SimClock::default());
    let kek = Arc::new(common::InMemoryKekCustody::default());

    let start_rt = |hub: &LoroEngineHub, data_dir: &Path| {
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let backend: Arc<dyn LodyControlBackend> = common::make_backend("user-mq-dual");
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(common::SimHostBridge {
            token: Some("tok-mq-dual".to_string()),
            kek: Arc::clone(&kek),
            passkey: common::MockPasskeyPort,
        });
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            backend,
            host_bridge,
            Arc::new(PlaintextStubE2eeEngine::default()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));
        let cfg = ClientStartConfig {
            server_profile: common::test_profile(),
            base_data_dir: data_dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        };
        (runtime, cfg)
    };

    let repeat_sid = SessionId("sess-dual-repeat-create".to_string());
    let repeat_doc_id = format!("session-{}", repeat_sid.0);
    let first_send_sid = SessionId("sess-dual-first-send".to_string());
    let first_send_doc_id = format!("session-{}", first_send_sid.0);

    let expected_repeat_final = [
        ("ts-r1", "ts pre-create 1"),
        ("ts-r2", "ts pre-create 2"),
        ("rs-r3", "rust first send after repeat create"),
        ("ts-r4", "ts append after rust"),
    ];
    let expected_first_send_final = [
        ("rs-f1", "rust first send on ts doc"),
        ("ts-f2", "ts append after rust first send"),
        ("rs-f3", "rust second send after repeat create"),
    ];

    {
        let hub1 = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open hub1");
        let (rt1, cfg1) = start_rt(&hub1, tmp.path());
        rt1.start(cfg1).await.expect("start rt1");
        let attach_reply = rt1
            .execute(ClientCommand::Workspace {
                action: "attach".into(),
                workspace_id: Some(ws.clone()),
                payload: json!({ "securityMode": { "mode": "plaintext" } }),
            })
            .await
            .expect("attach rt1");
        assert!(matches!(attach_reply, ClientReply::Json { .. }));

        let ts_client1 = hub1.engine().connect_in_process(ClientOptions::default());
        let ts_ns1 = ts_client1.namespace(
            &ws.0,
            NamespaceConfig {
                encryption: EncryptionPolicy::Plaintext,
                ..NamespaceConfig::default()
            },
        );
        let (ts_schema, ts_roots) = ts_session_doc_schema();

        // Case 1: TS creates session + queues two items first -> Rust executes repeat create -> Rust first send -> TS append.
        let ts_seed_patch: WirePatch = serde_json::from_value(json!([
            { "op": "set", "path": ["session"], "value": { "id": repeat_sid.0.as_str() } },
            {
                "op": "set",
                "path": ["mq"],
                "value": [
                    ts_mq_item("ts-r1", "ts pre-create 1", "1000"),
                    ts_mq_item("ts-r2", "ts pre-create 2", "1001"),
                ]
            }
        ]))
        .expect("ts seed patch");
        let ts_seed_ack = ts_ns1
            .doc(repeat_doc_id.as_str(), Some(ts_schema.clone()))
            .with_root_containers(ts_roots.clone())
            .apply_patch(ts_seed_patch.0, None)
            .await
            .expect("ts apply seed mq");
        assert!(ts_seed_ack.tx_id.0 > 0);
        let title_val: WireValue =
            serde_json::from_value(json!("TS Seeded Repeat Create")).expect("title wire");
        let latest_val: WireValue = serde_json::from_value(json!("ts-r2")).expect("latest wire");
        let ts_meta_ack = ts_ns1
            .meta()
            .batch(
                upsert_doc(
                    repeat_doc_id.as_str(),
                    [("title", title_val), ("latestUserMsgId", latest_val)],
                    std::iter::empty::<String>(),
                ),
                None,
            )
            .await
            .expect("ts upsert meta");
        assert!(ts_meta_ack.tx_id.0 > 0);

        let after_ts_seed = [("ts-r1", "ts pre-create 1"), ("ts-r2", "ts pre-create 2")];
        assert_ts_reads_mq_exact(&ts_ns1, repeat_doc_id.as_str(), &after_ts_seed).await;

        // Rust executes repeat `Session::create` on the already TS-populated session: must NOT wipe or duplicate `mq`.
        let repeat_create_reply = rt1
            .execute(ClientCommand::Session {
                action: "create".into(),
                workspace_id: ws.clone(),
                session_id: Some(repeat_sid.clone()),
                turn_id: None,
                payload: json!({ "title": "TS Seeded Repeat Create" }),
            })
            .await
            .expect("rust repeat create on ts-populated session");
        assert!(matches!(repeat_create_reply, ClientReply::Json { .. }));
        assert_rust_reads_mq_exact(&rt1, &ws, &repeat_sid, &after_ts_seed).await;
        assert_ts_reads_mq_exact(&ts_ns1, repeat_doc_id.as_str(), &after_ts_seed).await;

        // Rust performs its first `send_message` after repeat create.
        let rs_r3_reply = rt1
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(repeat_sid.clone()),
                turn_id: Some(TurnId("rs-r3".into())),
                payload: json!({ "prompt": "rust first send after repeat create" }),
            })
            .await
            .expect("rust first send_message on repeat_sid");
        assert!(matches!(rs_r3_reply, ClientReply::Json { .. }));
        let after_rs_r3 = [
            ("ts-r1", "ts pre-create 1"),
            ("ts-r2", "ts pre-create 2"),
            ("rs-r3", "rust first send after repeat create"),
        ];
        assert_rust_reads_mq_exact(&rt1, &ws, &repeat_sid, &after_rs_r3).await;
        assert_ts_reads_mq_exact(&ts_ns1, repeat_doc_id.as_str(), &after_rs_r3).await;

        // TS appends one more queued entry via `arr_splice` after Rust write.
        let ts_append_patch: WirePatch = serde_json::from_value(json!([
            {
                "op": "arr_splice",
                "path": ["mq"],
                "at": 3,
                "del": 0,
                "items": [ts_mq_item("ts-r4", "ts append after rust", "1002")]
            }
        ]))
        .expect("ts append patch");
        let ts_append_ack = ts_ns1
            .doc(repeat_doc_id.as_str(), Some(ts_schema.clone()))
            .with_root_containers(ts_roots.clone())
            .apply_patch(ts_append_patch.0, None)
            .await
            .expect("ts append after rust");
        assert!(ts_append_ack.tx_id.0 > 0);
        assert_rust_reads_mq_exact(&rt1, &ws, &repeat_sid, &expected_repeat_final).await;
        assert_ts_reads_mq_exact(&ts_ns1, repeat_doc_id.as_str(), &expected_repeat_final).await;

        // Case 2: TS creates session without `mq` -> Rust performs first `send_message` -> TS appends -> Rust repeat `create` -> Rust second send.
        let ts_no_mq_patch: WirePatch = serde_json::from_value(json!([
            { "op": "set", "path": ["session"], "value": { "id": first_send_sid.0.as_str() } }
        ]))
        .expect("ts no-mq init patch");
        let no_mq_ack = ts_ns1
            .doc(first_send_doc_id.as_str(), Some(ts_schema.clone()))
            .with_root_containers(ts_roots.clone())
            .apply_patch(ts_no_mq_patch.0, None)
            .await
            .expect("ts init session without mq");
        assert!(no_mq_ack.tx_id.0 > 0);
        let fs_title: WireValue =
            serde_json::from_value(json!("TS Created First Send")).expect("fs title");
        let fs_meta_ack = ts_ns1
            .meta()
            .batch(
                upsert_doc(
                    first_send_doc_id.as_str(),
                    [("title", fs_title)],
                    std::iter::empty::<String>(),
                ),
                None,
            )
            .await
            .expect("ts upsert first-send meta");
        assert!(fs_meta_ack.tx_id.0 > 0);

        let rs_f1_reply = rt1
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(first_send_sid.clone()),
                turn_id: Some(TurnId("rs-f1".into())),
                payload: json!({ "prompt": "rust first send on ts doc" }),
            })
            .await
            .expect("rust first send_message on ts-created session");
        assert!(matches!(rs_f1_reply, ClientReply::Json { .. }));
        let after_rs_f1 = [("rs-f1", "rust first send on ts doc")];
        assert_rust_reads_mq_exact(&rt1, &ws, &first_send_sid, &after_rs_f1).await;
        assert_ts_reads_mq_exact(&ts_ns1, first_send_doc_id.as_str(), &after_rs_f1).await;

        let ts_f2_patch: WirePatch = serde_json::from_value(json!([
            {
                "op": "arr_splice",
                "path": ["mq"],
                "at": 1,
                "del": 0,
                "items": [ts_mq_item("ts-f2", "ts append after rust first send", "2000")]
            }
        ]))
        .expect("ts f2 append patch");
        let ts_f2_ack = ts_ns1
            .doc(first_send_doc_id.as_str(), Some(ts_schema))
            .with_root_containers(ts_roots)
            .apply_patch(ts_f2_patch.0, None)
            .await
            .expect("ts append f2");
        assert!(ts_f2_ack.tx_id.0 > 0);

        let repeat_create_fs = rt1
            .execute(ClientCommand::Session {
                action: "create".into(),
                workspace_id: ws.clone(),
                session_id: Some(first_send_sid.clone()),
                turn_id: None,
                payload: json!({ "title": "TS Created First Send" }),
            })
            .await
            .expect("rust repeat create on first_send_sid");
        assert!(matches!(repeat_create_fs, ClientReply::Json { .. }));
        let after_ts_f2 = [
            ("rs-f1", "rust first send on ts doc"),
            ("ts-f2", "ts append after rust first send"),
        ];
        assert_rust_reads_mq_exact(&rt1, &ws, &first_send_sid, &after_ts_f2).await;
        assert_ts_reads_mq_exact(&ts_ns1, first_send_doc_id.as_str(), &after_ts_f2).await;

        let rs_f3_reply = rt1
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(first_send_sid.clone()),
                turn_id: Some(TurnId("rs-f3".into())),
                payload: json!({ "prompt": "rust second send after repeat create" }),
            })
            .await
            .expect("rust second send_message on first_send_sid");
        assert!(matches!(rs_f3_reply, ClientReply::Json { .. }));
        assert_rust_reads_mq_exact(&rt1, &ws, &first_send_sid, &expected_first_send_final).await;
        assert_ts_reads_mq_exact(
            &ts_ns1,
            first_send_doc_id.as_str(),
            &expected_first_send_final,
        )
        .await;

        rt1.stop().await.expect("stop rt1");
        hub1.engine()
            .suspend(Default::default())
            .await
            .expect("release engine storage before cold reopen");
    }

    // Cold reopen verifies persistence and both readers' consistent order/ID view.
    let hub2 = LoroEngineHub::open_dir(tmp.path(), machine_id).expect("reopen hub2");
    let (rt2, cfg2) = start_rt(&hub2, tmp.path());
    rt2.start(cfg2).await.expect("start rt2");
    let reattach_reply = rt2
        .execute(ClientCommand::Workspace {
            action: "attach".into(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": { "mode": "plaintext" } }),
        })
        .await
        .expect("reattach rt2");
    assert!(matches!(reattach_reply, ClientReply::Json { .. }));

    let ts_client2 = hub2.engine().connect_in_process(ClientOptions::default());
    let ts_ns2 = ts_client2.namespace(
        &ws.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );

    assert_rust_reads_mq_exact(&rt2, &ws, &repeat_sid, &expected_repeat_final).await;
    assert_ts_reads_mq_exact(&ts_ns2, repeat_doc_id.as_str(), &expected_repeat_final).await;
    assert_rust_reads_mq_exact(&rt2, &ws, &first_send_sid, &expected_first_send_final).await;
    assert_ts_reads_mq_exact(
        &ts_ns2,
        first_send_doc_id.as_str(),
        &expected_first_send_final,
    )
    .await;

    rt2.stop().await.expect("stop rt2");
}

fn drain_queued_activity_events(
    rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> usize {
    use lody_client::{ClientEventKind, SessionEvent};
    use tokio::sync::broadcast::error::TryRecvError;

    let mut count = 0;
    loop {
        match rx.try_recv() {
            Ok(ev) => {
                if let ClientEventKind::Session(SessionEvent::ActivityChanged {
                    workspace_id,
                    session_id,
                    state,
                }) = ev.kind
                    && &workspace_id == ws
                    && &session_id == sid
                    && state == "queued"
                {
                    count += 1;
                }
            }
            Err(TryRecvError::Empty | TryRecvError::Closed) => break,
            Err(TryRecvError::Lagged(skipped)) => {
                panic!("client event receiver lagged by {skipped} events");
            }
        }
    }
    count
}

async fn read_ts_mq_cids(ns: &loro_repo_client::Namespace, doc_id: &str) -> Vec<String> {
    use loro_repo_client::ReadMode;
    use loro_repo_client::loro_repo_types::{WirePath, WireValue};

    let (schema, roots) = ts_session_doc_schema();
    let mq_path: WirePath = serde_json::from_value(json!(["mq"])).expect("mq path");
    let snap = ns
        .doc(doc_id, Some(schema))
        .with_root_containers(roots)
        .read(mq_path.0, ReadMode::PullOnce)
        .await
        .expect("TS DocRead on mq");
    let encoded: Value = serde_json::to_value(WireValue(snap.value)).expect("encode mq snapshot");
    encoded
        .as_array()
        .expect("ts mq array")
        .iter()
        .map(|item| {
            item.get("$cid")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| panic!("expected non-empty $cid on ts mq item: {item:?}"))
                .to_string()
        })
        .collect()
}

async fn assert_both_sides_latest_user_msg_id(
    rt: &lody_client::LodyClientRuntime,
    ts_ns: &loro_repo_client::Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    doc_id: &str,
    expected_latest_turn_id: &str,
) {
    use lody_client::{ClientCommand, ClientReply, LodyClientPort};
    use loro_repo_client::ReadMode;
    use loro_repo_client::loro_repo_types::WireValue;

    let ClientReply::Json { data: got, .. } = rt
        .execute(ClientCommand::Session {
            action: "get".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("Rust Session::get for latestUserMsgId")
    else {
        panic!("expected json reply for Session::get");
    };
    assert_eq!(
        got["meta"]["latestUserMsgId"],
        json!(expected_latest_turn_id),
        "Rust meta.latestUserMsgId mismatch"
    );

    let meta_snap = ts_ns
        .meta()
        .read(ReadMode::PullOnce)
        .await
        .expect("TS meta read");
    let doc_meta = meta_snap
        .docs
        .get(doc_id)
        .unwrap_or_else(|| panic!("missing doc '{doc_id}' in TS repo-meta"));
    let raw_latest = doc_meta
        .meta
        .get("latestUserMsgId")
        .unwrap_or_else(|| panic!("missing latestUserMsgId in TS meta for '{doc_id}'"));
    let ts_latest =
        serde_json::to_value(WireValue(raw_latest.clone())).expect("encode TS latestUserMsgId");
    assert_eq!(
        ts_latest,
        json!(expected_latest_turn_id),
        "TS meta.latestUserMsgId mismatch"
    );
}

#[tokio::test]
async fn lody_client_send_message_idempotency_preserves_order_latest_and_rejects_conflicts() {
    use lody_client::{
        ClientCommand, ClientHostBridge, ClientReply, ClientStartConfig, LodyClientPort,
        LodyClientRuntime, PlaintextStubE2eeEngine,
    };
    use lody_core::LodyControlBackend;
    use loro_repo_client::loro_repo_types::EncryptionPolicy;
    use loro_repo_client::{ClientOptions, NamespaceConfig};

    let tmp = TempDir::new().expect("tempdir");
    let machine_id = MachineId("m-mq-idem".to_string());
    let ws = WorkspaceId("ws-mq-idem".to_string());
    let sid = SessionId("sess-mq-idem".to_string());
    let doc_id = format!("session-{}", sid.0);
    let clock = Arc::new(SimClock::default());
    let kek = Arc::new(common::InMemoryKekCustody::default());
    let expected_ab = [("turn-a", "prompt A"), ("turn-b", "prompt B")];
    let blocks_a = json!([{ "type": "text", "text": "block-a" }]);

    let start_rt = |hub: &LoroEngineHub, data_dir: &Path| {
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let backend: Arc<dyn LodyControlBackend> = common::make_backend("user-mq-idem");
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(common::SimHostBridge {
            token: Some("tok-mq-idem".to_string()),
            kek: Arc::clone(&kek),
            passkey: common::MockPasskeyPort,
        });
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            backend,
            host_bridge,
            Arc::new(PlaintextStubE2eeEngine::default()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));
        let cfg = ClientStartConfig {
            server_profile: common::test_profile(),
            base_data_dir: data_dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        };
        (runtime, cfg)
    };

    let cids_before_retry = {
        let hub1 = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open hub1");
        let (rt, cfg) = start_rt(&hub1, tmp.path());
        rt.start(cfg).await.expect("start rt1");
        let mut event_rx = rt.subscribe_events().await.expect("subscribe events");
        let attach_reply = rt
            .execute(ClientCommand::Workspace {
                action: "attach".into(),
                workspace_id: Some(ws.clone()),
                payload: json!({ "securityMode": { "mode": "plaintext" } }),
            })
            .await
            .expect("attach workspace");
        assert!(matches!(attach_reply, ClientReply::Json { .. }));
        let create_reply = rt
            .execute(ClientCommand::Session {
                action: "create".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({ "title": "MQ Idempotency Session" }),
            })
            .await
            .expect("create session");
        assert!(matches!(create_reply, ClientReply::Json { .. }));
        assert_eq!(drain_queued_activity_events(&mut event_rx, &ws, &sid), 0);

        let ts_client = hub1.engine().connect_in_process(ClientOptions::default());
        let ts_ns = ts_client.namespace(
            &ws.0,
            NamespaceConfig {
                encryption: EncryptionPolicy::Plaintext,
                ..NamespaceConfig::default()
            },
        );

        let send_a_reply = rt
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId("turn-a".into())),
                payload: json!({
                    "prompt": "prompt A",
                    "userId": "user-alpha",
                    "inputBlocks": blocks_a.clone(),
                }),
            })
            .await
            .expect("send A");
        assert!(matches!(send_a_reply, ClientReply::Json { .. }));
        assert_eq!(drain_queued_activity_events(&mut event_rx, &ws, &sid), 1);

        clock.advance_sync_ms(500);
        let send_b_reply = rt
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId("turn-b".into())),
                payload: json!({
                    "prompt": "prompt B",
                    "userId": "user-alpha",
                    "inputBlocks": [{ "type": "text", "text": "block-b" }],
                }),
            })
            .await
            .expect("send B");
        assert!(matches!(send_b_reply, ClientReply::Json { .. }));
        assert_eq!(drain_queued_activity_events(&mut event_rx, &ws, &sid), 1);

        assert_rust_reads_mq_exact(&rt, &ws, &sid, &expected_ab).await;
        assert_ts_reads_mq_exact(&ts_ns, doc_id.as_str(), &expected_ab).await;
        assert_both_sides_latest_user_msg_id(&rt, &ts_ns, &ws, &sid, doc_id.as_str(), "turn-b")
            .await;
        let cids_before_retry = read_ts_mq_cids(&ts_ns, doc_id.as_str()).await;
        assert_eq!(cids_before_retry.len(), 2);

        // Retry still-queued A at a newer clock tick with identical stable user inputs:
        // must be idempotent without reverting latestUserMsgId from B to A or re-emitting queued event.
        clock.advance_sync_ms(1_000);
        let ClientReply::Json {
            data: retry_a_data, ..
        } = rt
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId("turn-a".into())),
                payload: json!({
                    "prompt": "prompt A",
                    "userId": "user-alpha",
                    "inputBlocks": blocks_a.clone(),
                }),
            })
            .await
            .expect("idempotent retry of still-queued A")
        else {
            panic!("expected json reply for idempotent retry A");
        };
        assert_eq!(retry_a_data["turnId"], "turn-a");
        assert_eq!(
            drain_queued_activity_events(&mut event_rx, &ws, &sid),
            0,
            "idempotent retry must not emit duplicate queued notification"
        );
        assert_rust_reads_mq_exact(&rt, &ws, &sid, &expected_ab).await;
        assert_ts_reads_mq_exact(&ts_ns, doc_id.as_str(), &expected_ab).await;
        assert_both_sides_latest_user_msg_id(&rt, &ts_ns, &ws, &sid, doc_id.as_str(), "turn-b")
            .await;
        assert_eq!(
            read_ts_mq_cids(&ts_ns, doc_id.as_str()).await,
            cids_before_retry
        );

        // Same turnId (`turn-a`) with mutated prompt, inputBlocks, or authorUserId must reject as Conflict.
        clock.advance_sync_ms(1_000);
        let conflict_cases = [
            (
                "changed prompt",
                json!({
                    "prompt": "prompt A mutated",
                    "userId": "user-alpha",
                    "inputBlocks": blocks_a.clone(),
                }),
            ),
            (
                "changed inputBlocks",
                json!({
                    "prompt": "prompt A",
                    "userId": "user-alpha",
                    "inputBlocks": [{ "type": "text", "text": "block-a-mutated" }],
                }),
            ),
            (
                "changed author",
                json!({
                    "prompt": "prompt A",
                    "userId": "user-beta",
                    "inputBlocks": blocks_a.clone(),
                }),
            ),
        ];
        for (label, conflict_payload) in conflict_cases {
            let Err(err) = rt
                .execute(ClientCommand::Session {
                    action: "send_message".into(),
                    workspace_id: ws.clone(),
                    session_id: Some(sid.clone()),
                    turn_id: Some(TurnId("turn-a".into())),
                    payload: conflict_payload,
                })
                .await
            else {
                panic!("conflicting payload for same turnId ({label}) must be rejected");
            };
            assert_eq!(
                err.kind,
                PortErrorKind::Conflict,
                "expected Conflict error kind for {label}, got {err:?}"
            );
            assert_eq!(
                drain_queued_activity_events(&mut event_rx, &ws, &sid),
                0,
                "rejected conflict ({label}) must not emit queued notification"
            );
        }

        assert_rust_reads_mq_exact(&rt, &ws, &sid, &expected_ab).await;
        assert_ts_reads_mq_exact(&ts_ns, doc_id.as_str(), &expected_ab).await;
        assert_both_sides_latest_user_msg_id(&rt, &ts_ns, &ws, &sid, doc_id.as_str(), "turn-b")
            .await;
        assert_eq!(
            read_ts_mq_cids(&ts_ns, doc_id.as_str()).await,
            cids_before_retry
        );

        rt.stop().await.expect("stop rt1");
        hub1.engine()
            .suspend(Default::default())
            .await
            .expect("release engine storage before cold reopen");
        cids_before_retry
    };

    // Cold reopen preserves persisted [A, B], $cid identities, latestUserMsgId == B, and idempotent retry.
    let hub2 = LoroEngineHub::open_dir(tmp.path(), machine_id).expect("reopen hub2");
    let (rt2, cfg2) = start_rt(&hub2, tmp.path());
    rt2.start(cfg2).await.expect("start rt2");
    let mut event_rx2 = rt2.subscribe_events().await.expect("subscribe events rt2");
    let reattach_reply = rt2
        .execute(ClientCommand::Workspace {
            action: "attach".into(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": { "mode": "plaintext" } }),
        })
        .await
        .expect("reattach rt2");
    assert!(matches!(reattach_reply, ClientReply::Json { .. }));
    assert_eq!(drain_queued_activity_events(&mut event_rx2, &ws, &sid), 0);

    let ts_client2 = hub2.engine().connect_in_process(ClientOptions::default());
    let ts_ns2 = ts_client2.namespace(
        &ws.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );

    clock.advance_sync_ms(1_000);
    let ClientReply::Json {
        data: retry_after_reopen,
        ..
    } = rt2
        .execute(ClientCommand::Session {
            action: "send_message".into(),
            workspace_id: ws.clone(),
            session_id: Some(sid.clone()),
            turn_id: Some(TurnId("turn-a".into())),
            payload: json!({
                "prompt": "prompt A",
                "userId": "user-alpha",
                "inputBlocks": blocks_a,
            }),
        })
        .await
        .expect("idempotent retry of still-queued A after reopen")
    else {
        panic!("expected json reply for post-reopen retry A");
    };
    assert_eq!(retry_after_reopen["turnId"], "turn-a");
    assert_eq!(drain_queued_activity_events(&mut event_rx2, &ws, &sid), 0);
    assert_rust_reads_mq_exact(&rt2, &ws, &sid, &expected_ab).await;
    assert_ts_reads_mq_exact(&ts_ns2, doc_id.as_str(), &expected_ab).await;
    assert_both_sides_latest_user_msg_id(&rt2, &ts_ns2, &ws, &sid, doc_id.as_str(), "turn-b").await;
    assert_eq!(
        read_ts_mq_cids(&ts_ns2, doc_id.as_str()).await,
        cids_before_retry
    );

    rt2.stop().await.expect("stop rt2");
}

#[tokio::test]
async fn lody_client_ts_enqueued_mq_item_cross_end_idempotency_and_conflicts() {
    use lody_client::{
        ClientCommand, ClientHostBridge, ClientReply, ClientStartConfig, LodyClientPort,
        LodyClientRuntime, PlaintextStubE2eeEngine,
    };
    use lody_core::LodyControlBackend;
    use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;
    use loro_repo_client::loro_repo_types::{EncryptionPolicy, WirePatch, WireValue};
    use loro_repo_client::{ClientOptions, NamespaceConfig};

    let tmp = TempDir::new().expect("tempdir");
    let machine_id = MachineId("m-ts-mq-retry".to_string());
    let ws = WorkspaceId("ws-ts-mq-retry".to_string());
    let sid = SessionId("sess-ts-mq-retry".to_string());
    let doc_id = format!("session-{}", sid.0);
    let clock = Arc::new(SimClock::default());
    let kek = Arc::new(common::InMemoryKekCustody::default());
    let expected = [
        ("ts-plain", "TS queued task A"),
        ("ts-with-author", "TS queued task B"),
        ("ts-with-image", "TS queued task C"),
    ];

    let hub = LoroEngineHub::open_dir(tmp.path(), machine_id).expect("open hub");
    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let backend: Arc<dyn LodyControlBackend> = common::make_backend("user-mq-dual");
    let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(common::SimHostBridge {
        token: Some("tok-ts-mq-retry".to_string()),
        kek,
        passkey: common::MockPasskeyPort,
    });
    let rt = Arc::new(LodyClientRuntime::new(
        repo_client,
        backend,
        host_bridge,
        Arc::new(PlaintextStubE2eeEngine::default()),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    let cfg = ClientStartConfig {
        server_profile: common::test_profile(),
        base_data_dir: tmp.path().to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    };
    rt.start(cfg).await.expect("start runtime");
    let mut event_rx = rt.subscribe_events().await.expect("subscribe events");
    let attach_reply = rt
        .execute(ClientCommand::Workspace {
            action: "attach".into(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": { "mode": "plaintext" } }),
        })
        .await
        .expect("attach workspace");
    assert!(matches!(attach_reply, ClientReply::Json { .. }));

    let ts_client = hub.engine().connect_in_process(ClientOptions::default());
    let ts_ns = ts_client.namespace(
        &ws.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );
    let (ts_schema, ts_roots) = ts_session_doc_schema();
    let ts_blocks_b = json!([{ "type": "text", "text": "TS queued task B" }]);
    let ts_blocks_c = json!([
        { "type": "text", "text": "TS queued task C" },
        { "type": "image", "imageId": "img-ts-c" },
    ]);
    let ts_item_with_author = json!({
        "userTurnId": "ts-with-author",
        "task": "TS queued task B",
        "userId": "user-mq-dual",
        "author": {
            "v": 1,
            "kind": "external",
            "source": "github",
            "label": "PR",
        },
        "timestamp": "2026-01-01T00:00:01.000Z",
        "operationId": "queue:ts-with-author",
        "acpSessionConfig": {
            "prompt": "TS queued task B",
            "inputBlocks": ts_blocks_b.clone(),
            "cliType": "builtin",
            "agentType": "codex",
        },
    });
    let ts_item_with_image = json!({
        "userTurnId": "ts-with-image",
        "task": "TS queued task C",
        "userId": "user-mq-dual",
        "timestamp": "2026-01-01T00:00:02.000Z",
        "operationId": "queue:ts-with-image",
        "acpSessionConfig": {
            "prompt": "TS queued task C",
            "inputBlocks": ts_blocks_c.clone(),
            "cliType": "builtin",
            "agentType": "codex",
        },
    });
    let ts_seed_patch: WirePatch = serde_json::from_value(json!([
        { "op": "set", "path": ["session"], "value": { "id": sid.0.as_str() } },
        {
            "op": "set",
            "path": ["mq"],
            "value": [
                ts_mq_item("ts-plain", "TS queued task A", "2026-01-01T00:00:00.000Z"),
                ts_item_with_author,
                ts_item_with_image,
            ]
        }
    ]))
    .expect("ts seed patch");
    ts_ns
        .doc(doc_id.as_str(), Some(ts_schema))
        .with_root_containers(ts_roots)
        .apply_patch(ts_seed_patch.0, None)
        .await
        .expect("ts seed mq");
    let title_val: WireValue =
        serde_json::from_value(json!("TS Cross-End MQ Session")).expect("title wire");
    let latest_val: WireValue =
        serde_json::from_value(json!("ts-with-image")).expect("latest wire");
    let mq_updated_val: WireValue = serde_json::from_value(json!(1_000)).expect("updatedAt wire");
    ts_ns
        .meta()
        .batch(
            upsert_doc(
                doc_id.as_str(),
                [
                    ("title", title_val),
                    ("latestUserMsgId", latest_val),
                    ("messageQueueUpdatedAt", mq_updated_val),
                ],
                std::iter::empty::<String>(),
            ),
            None,
        )
        .await
        .expect("ts seed meta");
    let cids_initial = read_ts_mq_cids(&ts_ns, doc_id.as_str()).await;

    // Identical cross-end retries of TS items (task -> prompt, userId with/without author object,
    // canonical acpSessionConfig.inputBlocks text mirror or explicit matching inputBlocks) succeed.
    let ok_retries = [
        (
            "ts-plain",
            json!({ "prompt": "TS queued task A", "userId": "user-mq-dual" }),
        ),
        (
            "ts-with-author",
            json!({ "prompt": "TS queued task B", "userId": "user-mq-dual" }),
        ),
        (
            "ts-with-author",
            json!({
                "prompt": "TS queued task B",
                "userId": "user-mq-dual",
                "inputBlocks": ts_blocks_b.clone(),
            }),
        ),
        (
            "ts-with-image",
            json!({
                "prompt": "TS queued task C",
                "userId": "user-mq-dual",
                "inputBlocks": ts_blocks_c.clone(),
            }),
        ),
    ];
    for (tid, payload) in ok_retries {
        clock.advance_sync_ms(100);
        let ClientReply::Json { data: reply, .. } = rt
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId(tid.into())),
                payload,
            })
            .await
            .unwrap_or_else(|err| panic!("expected idempotent retry for '{tid}', got {err:?}"))
        else {
            panic!("expected json reply for idempotent retry of {tid}");
        };
        assert_eq!(reply["turnId"], tid);
        assert_eq!(
            drain_queued_activity_events(&mut event_rx, &ws, &sid),
            0,
            "idempotent retry of TS item '{tid}' must not emit queued event"
        );
    }

    // Mismatched task/prompt, author/userId, or inputBlocks must reject as Conflict.
    let conflict_cases = [
        (
            "ts-plain changed task/prompt",
            "ts-plain",
            json!({ "prompt": "TS queued task A edited", "userId": "user-mq-dual" }),
        ),
        (
            "ts-plain changed userId",
            "ts-plain",
            json!({ "prompt": "TS queued task A", "userId": "user-other" }),
        ),
        (
            "ts-plain missing userId",
            "ts-plain",
            json!({ "prompt": "TS queued task A" }),
        ),
        (
            "ts-with-author changed userId",
            "ts-with-author",
            json!({ "prompt": "TS queued task B", "userId": "user-other" }),
        ),
        (
            "ts-with-author mutated inputBlocks",
            "ts-with-author",
            json!({
                "prompt": "TS queued task B",
                "userId": "user-mq-dual",
                "inputBlocks": [{ "type": "text", "text": "TS queued task B mutated" }],
            }),
        ),
        (
            "ts-with-image dropped non-text inputBlocks",
            "ts-with-image",
            json!({ "prompt": "TS queued task C", "userId": "user-mq-dual" }),
        ),
    ];
    for (label, tid, payload) in conflict_cases {
        let Err(err) = rt
            .execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws.clone(),
                session_id: Some(sid.clone()),
                turn_id: Some(TurnId(tid.into())),
                payload,
            })
            .await
        else {
            panic!("expected Conflict for {label}");
        };
        assert_eq!(
            err.kind,
            PortErrorKind::Conflict,
            "expected Conflict error kind for {label}, got {err:?}"
        );
        assert_eq!(
            drain_queued_activity_events(&mut event_rx, &ws, &sid),
            0,
            "rejected TS conflict ({label}) must not emit queued notification"
        );
    }

    assert_rust_reads_mq_exact(&rt, &ws, &sid, &expected).await;
    assert_ts_reads_mq_exact(&ts_ns, doc_id.as_str(), &expected).await;
    assert_both_sides_latest_user_msg_id(&rt, &ts_ns, &ws, &sid, doc_id.as_str(), "ts-with-image")
        .await;
    assert_eq!(read_ts_mq_cids(&ts_ns, doc_id.as_str()).await, cids_initial);

    rt.stop().await.expect("stop runtime");
}
