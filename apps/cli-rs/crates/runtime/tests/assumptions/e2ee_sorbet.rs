use async_trait::async_trait;
use lody_agent::{
    SorbetAvailableModel, SorbetControlCommand, SorbetControlPort, SorbetControlResult,
    SorbetCredentialSummary, SorbetCustomProvider, SorbetCustomProviderProtocol,
    SorbetHostSettings, SorbetPermissionModeCeiling, SorbetSandboxMode, SorbetStoreMirror,
    StoreMirrorSink, StoreMirrorSubscription,
};
use lody_app::RemoteE2eeRpcEnvelope;
use lody_core::{
    E2EE_LOCAL_ONLY_METHODS, ExecutionIntentSubject, IntentKind, MACHINE_SHARING_FRESHNESS_TTL_MS,
    MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineSharingHead,
    MachineSharingHeadStatus, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4, RpcSecretRecipientV2,
    canonical_intent_digest, encrypt_rpc_secret_v2, seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, ArtifactRegistryPort,
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort,
    HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
    MachineId, ManagedArtifactSource, PermissionDecision, PortErrorKind, PortResult,
    ProjectStorePort, SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict,
    StorageLeaseMode, SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, VirtualClock,
    WorkspaceId, WorktreeLease, WorktreePort,
};
use lody_runtime::{
    DaemonDependencies, DaemonRuntime, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState,
    InMemoryE2eeWorkspaceTrust, SORBET_MIRROR_STAMP_RENEWAL_MS, sorbet_rpc_secret_context,
};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
use loro_e2ee_core::pq_sig::{
    RND_LEN, composite_sign, derive_control_public_key, derive_device_id, derive_device_p384_key,
    ed25519_public_key,
};
use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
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
        Err(lody_ports::PortError::capability_unavailable("projects"))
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
        Err(lody_ports::PortError::capability_unavailable("artifacts"))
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
    fn push_mirror(&self, mirror: SorbetStoreMirror) {
        *self.mirror.lock().expect("mirror lock") = Some(mirror.clone());
        let sinks = self.sinks.lock().expect("sinks lock").clone();
        for sink in sinks {
            sink.on_store_mirror_changed(mirror.clone());
        }
    }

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
            "SorbetControlCommand leaked config_id: {serialized}"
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
                    id: "custom-proxy-1".to_string(),
                    name: provider.name,
                    protocol: provider.protocol,
                    base_url: provider.base_url,
                    models: provider.models,
                };
                let snapshot = SorbetStoreMirror {
                    credentials: vec![SorbetCredentialSummary {
                        provider_id: "custom-proxy-1".to_string(),
                        credential_type: "api_key".to_string(),
                    }],
                    providers: vec![created.clone()],
                    models: vec![SorbetAvailableModel {
                        selector: "custom-proxy-1/gpt-5".to_string(),
                        provider_id: "custom-proxy-1".to_string(),
                        model_id: "gpt-5".to_string(),
                        display_name: "GPT-5".to_string(),
                    }],
                };
                *self.mirror.lock().expect("mirror lock") = Some(snapshot);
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
                    selector: "custom-proxy-1/gpt-5".to_string(),
                    provider_id: "custom-proxy-1".to_string(),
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

pub(super) struct DeviceKeys {
    pub(super) seed: [u8; 32],
    pub(super) device_id: [u8; 32],
    pub(super) signing_pk: Vec<u8>,
    ctrl_pk: Vec<u8>,
    enc_pk: Vec<u8>,
    tr_pk: Vec<u8>,
}

pub(super) fn derive_keys(base: u8) -> DeviceKeys {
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

pub(super) fn build_signed_machine_sharing_version(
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

struct E2eeTestHarness {
    runtime: DaemonRuntime,
    hub: Arc<LoroEngineHub>,
    trust: Arc<InMemoryE2eeWorkspaceTrust>,
    sorbet: Arc<RecordingSorbetControl>,
    clock: Arc<VirtualClock>,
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
    /// Last, so the engine is dropped before its directory.
    _data_dir: tempfile::TempDir,
}

fn build_harness() -> E2eeTestHarness {
    let machine_id = MachineId("machine-t10-1".to_string());
    let workspace_id = WorkspaceId("ws-t10-e2ee".to_string());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::default());
    let data_dir = tempfile::tempdir().expect("data dir");
    let hub = LoroEngineHub::open_dir(data_dir.path(), machine_id.clone()).expect("open engine");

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
        RpcSecretRecipientV2::from_seed_and_key_id(recipient_seed, "rpc-key-v2-1".to_string())
            .expect("create recipient");
    trust.insert_rpc_secret_seed(
        workspace_id.clone(),
        recipient.public_key().key_id.clone(),
        Zeroizing::new(recipient_seed),
    );

    // Seed a valid builtin sorbet config. The store mirror also shares the Machine Flock
    // (`{ws}:mf:{mid}`), where the same row must survive.
    save_own_agent_config(
        &hub,
        &workspace_id,
        &machine_id,
        1,
        "cfg-sorbet-1",
        "sorbet",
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
        clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
        ids,
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
    .with_e2ee_trust(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>)
    .with_sorbet_control(Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>);

    runtime
        .store_mirror_sink()
        .register_workspace(workspace_id.clone());

    E2eeTestHarness {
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
        _data_dir: data_dir,
    }
}

/// An encrypted workspace reads this machine's own agent configs from its private store, not from
/// the synced Machine Flock.
fn save_own_agent_config(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    operation: u32,
    config_id: &str,
    agent_type: &str,
) {
    let saved = DataPlaneSyncPort::control_machine_agents_with_capabilities(
        hub,
        workspace_id,
        json!({
            "action": "save",
            "operationId": format!("00000000-0000-4000-8000-{operation:012}"),
            "expectedRevision": null,
            "config": {
                "id": config_id,
                "machineId": machine_id.0,
                "cliType": "builtin",
                "agentType": agent_type,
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

#[tokio::test]
async fn e2ee_sorbet_providers_create_full_loop_and_all_10_commands_execute_without_config_id() {
    let h = build_harness();
    h.runtime
        .start_sorbet_store_mirror()
        .await
        .expect("start mirror");

    let req_id = "req-sorbet-create-1";
    let method = "sorbet/providers-create";
    let secret_ctx = sorbet_rpc_secret_context(&h.workspace_id.0, &h.machine_id.0, method, req_id)
        .expect("secret ctx");
    let api_key_envelope = encrypt_rpc_secret_v2(
        h.recipient.public_key(),
        "sk-ant-synthetic-secret-99",
        &secret_ctx,
    )
    .expect("seal api key");

    let params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "Local Gateway",
            "protocol": "openai-responses",
            "baseUrl": "http://127.0.0.1:4000/v1",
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
    assert_eq!(resp["provider"]["id"], "custom-proxy-1");
    assert_eq!(resp["provider"]["name"], "Local Gateway");

    // Verify all 9 remaining SorbetControlCommand variants also bridge cleanly without config_id.
    let extra_cases: Vec<(&str, Value)> = vec![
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
                "providerId": "custom-proxy-1",
                "provider": {
                    "name": "Updated Gateway",
                    "protocol": "anthropic-messages",
                    "baseUrl": "http://127.0.0.1:4001"
                }
            }),
        ),
        (
            "sorbet/providers-delete",
            json!({ "configId": "cfg-sorbet-1", "providerId": "custom-proxy-1" }),
        ),
        (
            "sorbet/providers-refresh",
            json!({ "configId": "cfg-sorbet-1", "providerId": "custom-proxy-1" }),
        ),
        (
            "sorbet/models-list",
            json!({ "configId": "cfg-sorbet-1", "providerId": "custom-proxy-1" }),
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

    for (idx, (m, p)) in extra_cases.into_iter().enumerate() {
        let rid = format!("req-sorbet-extra-{idx}");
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

    let recorded = h.sorbet.recorded_commands();
    assert_eq!(recorded.len(), 14);
    // Clearing an override needs the explicit null, and plugin settings pass through unread.
    assert_eq!(
        serde_json::to_value(&recorded[13]).expect("plugin command"),
        json!({
            "method": "sorbet/plugins-entry-configure",
            "entryId": "directory:lint", "enabled": null, "config": { "apiKey": "x" }
        })
    );

    // Verify StoreMirrorSink wrote sanitized sorbetStore rows to Machine Flock with zero secrets.
    let (mut flock, bundle_json) = read_sorbet_mirror_flock(&h.hub, &h.workspace_id, &h.machine_id);
    let providers_row = flock
        .get(vec![json!("sorbetStore"), json!("providers")])
        .expect("sorbetStore providers row");
    assert_eq!(providers_row["providers"][0]["id"], "custom-proxy-1");
    let bundle_str = serde_json::to_string(&bundle_json).expect("bundle str");
    assert!(!bundle_str.contains("sk-ant-synthetic-secret-99"));
    assert!(!bundle_str.contains("apiKey"));

    h.runtime.shutdown().await;
}

#[tokio::test]
async fn negative_security_rejects_bad_config_tampered_intent_v1_secret_and_all_local_only_methods()
{
    let h = build_harness();

    // 1. All 11 E2eeLocalOnlyMethod invocations fail closed with Forbidden.
    assert_eq!(E2EE_LOCAL_ONLY_METHODS.len(), 11);
    for local_method in E2EE_LOCAL_ONLY_METHODS {
        let m = local_method.as_str();
        let params = json!({ "sessionId": "s-1" });
        let rid = format!("req-local-{m}");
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
            .expect_err("local-only method must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "method {m}");
    }

    // 2. Invalid / non-existent / foreign-machine / non-sorbet config_id rejected.
    seed_agent_config_in_flock(
        &h.hub,
        &h.workspace_id,
        &h.machine_id,
        "cfg-foreign",
        "other-machine",
        "builtin",
        "sorbet",
    );
    save_own_agent_config(
        &h.hub,
        &h.workspace_id,
        &h.machine_id,
        2,
        "cfg-claude",
        "claude",
    );
    for (bad_cfg, expected_kind) in [
        ("cfg-missing", PortErrorKind::NotFound),
        // Only in the shared Machine Flock, which is never read for an encrypted workspace.
        ("cfg-foreign", PortErrorKind::NotFound),
        ("cfg-claude", PortErrorKind::InvalidInput),
    ] {
        let params = json!({ "configId": bad_cfg });
        let rid = format!("req-cfg-{bad_cfg}");
        let intent = sign_intent_for_rpc(
            &h.owner_keys,
            h.genesis,
            &h.workspace_id,
            &h.machine_id,
            &h.machine_id.0,
            &rid,
            "sorbet/providers-list",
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
                method: "sorbet/providers-list".to_string(),
                params,
                requester_device_id_hex: hex::encode(h.owner_keys.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .expect_err("invalid config_id must fail");
        assert_eq!(err.kind, expected_kind, "bad_cfg={bad_cfg}");
    }

    // 3. Tampered ExecutionIntentV2 (params modified after signing) and unverified ledger_position rejected.
    let signed_params = json!({ "configId": "cfg-sorbet-1" });
    let valid_intent = sign_intent_for_rpc(
        &h.owner_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-tamper",
        "sorbet/providers-list",
        &signed_params,
        h.ledger_position,
        h.ledger_head,
    );
    let tampered_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-tamper".to_string(),
            method: "sorbet/providers-list".to_string(),
            params: json!({ "configId": "cfg-sorbet-1", "extra": "tampered" }),
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(valid_intent),
        })
        .await
        .expect_err("tampered params must fail signature check");
    assert_eq!(tampered_err.kind, PortErrorKind::Unauthorized);

    let bad_ledger_intent = sign_intent_for_rpc(
        &h.owner_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-bad-ledger",
        "sorbet/providers-list",
        &signed_params,
        999,
        h.ledger_head,
    );
    let ledger_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-bad-ledger".to_string(),
            method: "sorbet/providers-list".to_string(),
            params: signed_params.clone(),
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(bad_ledger_intent),
        })
        .await
        .expect_err("unverified ledger position must fail");
    assert_eq!(ledger_err.kind, PortErrorKind::Unauthorized);

    // 4. Recovery device cannot invoke remote E2EE RPC.
    let recovery_intent = sign_intent_for_rpc(
        &h.recovery_keys,
        h.genesis,
        &h.workspace_id,
        &h.machine_id,
        &h.machine_id.0,
        "req-recovery",
        "sorbet/providers-list",
        &signed_params,
        h.ledger_position,
        h.ledger_head,
    );
    let rec_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-recovery".to_string(),
            method: "sorbet/providers-list".to_string(),
            params: signed_params,
            requester_device_id_hex: hex::encode(h.recovery_keys.device_id),
            e2ee_intent: Some(recovery_intent),
        })
        .await
        .expect_err("recovery device must be forbidden");
    assert_eq!(rec_err.kind, PortErrorKind::Forbidden);

    // 5. Legacy v1 P-256 envelope strictly rejected (no fallback).
    let v1_params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "Legacy",
            "protocol": "openai-completions",
            "baseUrl": "http://127.0.0.1:4000/v1",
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
        "req-v1",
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
            request_id: "req-v1".to_string(),
            method: "sorbet/providers-create".to_string(),
            params: v1_params,
            requester_device_id_hex: hex::encode(h.owner_keys.device_id),
            e2ee_intent: Some(v1_intent),
        })
        .await
        .expect_err("rpc-secret v1 must be rejected");
    assert_eq!(v1_err.kind, PortErrorKind::InvalidInput);
    assert!(
        h.sorbet.recorded_commands().is_empty(),
        "SorbetControlPort must never be called on rejected requests"
    );

    h.runtime.shutdown().await;
}

#[tokio::test]
async fn machine_sharing_v4_enforces_owner_only_project_scope_clock_expiry_revocation_and_rollback()
{
    let h = build_harness();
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
        vec!["proj-shared"],
    );
    h.trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: head_r1.revision,
                digest: head_r1.digest.clone().expect("digest"),
                inline_version: Some(Box::new(orig_r1.clone())),
            },
        )
        .expect("set head r1");

    // Non-owner cannot call ownerOnly method (`machine/list-fork-conflicts`).
    let owner_only_err = h
        .runtime
        .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-owner-only".to_string(),
            method: "machine/list-fork-conflicts".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("ownerOnly rejected for member");
    assert_eq!(owner_only_err.kind, PortErrorKind::Forbidden);

    // Cross-member read on shared project succeeds while unshared project is denied.
    let shared_proj_auth = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-proj-ok".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-shared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect("shared project authorized");
    assert!(!shared_proj_auth.caller_is_owner);

    let unshared_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-proj-denied".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-other" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("unshared project denied");
    assert_eq!(unshared_err.kind, PortErrorKind::Forbidden);

    // Advance VirtualClock past 15m TTL: triggers refresh, and rev2 revokes sharing (`shared_with_team: false`).
    let (head_r2, orig_r2) = build_signed_machine_sharing_version(
        &h.owner_keys,
        &scope,
        2,
        head_r1.digest.clone(),
        false,
        Vec::new(),
    );
    h.trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: head_r2.revision,
                digest: head_r2.digest.clone().expect("digest"),
                inline_version: Some(Box::new(orig_r2)),
            },
        )
        .expect("set head r2");
    h.clock.advance_ms(MACHINE_SHARING_FRESHNESS_TTL_MS);

    let revoked_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-after-revoke".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-shared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("revoked machine sharing must fail");
    assert_eq!(revoked_err.kind, PortErrorKind::Forbidden);

    // Attempt rollback to rev 1 after rev 2 was pinned -> rejected with Conflict.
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
        .expect("publish rollback head");
    h.runtime.e2ee_gateway().invalidate_machine_sharing_cache();

    let rollback_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-rollback".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-shared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("rollback behind high-water pin must fail");
    assert_eq!(rollback_err.kind, PortErrorKind::Conflict);

    // Terminal Removal blocks future active heads in the same generation.
    h.trust
        .set_machine_sharing_head(
            &scope,
            MachineSharingReadHeadReply::Removed {
                scope: scope.clone(),
                revision: 3,
                digest: Some(hex::encode([0x99u8; 32])),
            },
        )
        .expect("set removed head");
    h.runtime.e2ee_gateway().invalidate_machine_sharing_cache();
    let removed_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-removed".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-shared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("removed head must deny");
    assert_eq!(removed_err.kind, PortErrorKind::Forbidden);

    // Generation isolation: switching generation isolates pins cleanly.
    let new_gen = hex::encode([0xBBu8; 32]);
    let mut gens = BTreeSet::new();
    gens.insert(h.generation.clone());
    assert_eq!(
        h.runtime
            .e2ee_gateway()
            .pinned_machine_sharing_generations(),
        gens
    );
    h.trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: h.workspace_id.clone(),
        genesis: h.genesis,
        owner_membership_id: h.owner_membership_id.clone(),
        generation: new_gen.clone(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    let new_gen_err = h
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: h.workspace_id.clone(),
            machine_id: h.machine_id.clone(),
            request_id: "req-new-gen".to_string(),
            method: "local-project/list-branches".to_string(),
            params: json!({ "localProjectId": "proj-shared" }),
            requester_device_id_hex: hex::encode(h.member_keys.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("new generation without policy must deny");
    assert_eq!(new_gen_err.kind, PortErrorKind::Forbidden);

    h.runtime.shutdown().await;
}

#[tokio::test]
async fn store_mirror_sink_debounces_renews_on_clock_and_rejects_secret_leaks() {
    let h = build_harness();
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", h.workspace_id.0, h.machine_id.0),
    };
    let unrelated_val = json!({ "id": "proj-unrelated", "rootPath": "/tmp/unrelated" });
    let unrelated_key: [&str; 2] = ["localProject", "proj-unrelated"];
    h.hub
        .flock_put_batch(
            &h.workspace_id,
            &mf_room,
            &[(&unrelated_key, &unrelated_val)],
        )
        .expect("seed unrelated machine flock key");
    h.runtime
        .start_sorbet_store_mirror()
        .await
        .expect("start mirror");

    let clean_mirror = SorbetStoreMirror {
        credentials: vec![SorbetCredentialSummary {
            provider_id: "anthropic".to_string(),
            credential_type: "oauth".to_string(),
        }],
        providers: vec![SorbetCustomProvider {
            id: "proxy-1".to_string(),
            name: "Proxy 1".to_string(),
            protocol: SorbetCustomProviderProtocol::AnthropicMessages,
            base_url: "http://127.0.0.1:4000".to_string(),
            models: Vec::new(),
        }],
        models: vec![SorbetAvailableModel {
            selector: "proxy-1/claude-sonnet".to_string(),
            provider_id: "proxy-1".to_string(),
            model_id: "claude-sonnet".to_string(),
            display_name: "Claude Sonnet".to_string(),
        }],
    };

    h.sorbet.push_mirror(clean_mirror.clone());

    // Identical mirror within <1h is debounced (returns false).
    assert!(
        !h.runtime
            .store_mirror_sink()
            .sync_workspace_mirror(&h.workspace_id, &clean_mirror)
            .expect("debounce")
    );

    // Advancing VirtualClock by 1h renews mirroredAt stamp (returns true).
    h.clock.advance_ms(SORBET_MIRROR_STAMP_RENEWAL_MS);
    assert!(
        h.runtime
            .store_mirror_sink()
            .sync_workspace_mirror(&h.workspace_id, &clean_mirror)
            .expect("renew")
    );

    // Tainted mirror with plaintext secret prefix or URL userinfo must be refused before Flock write.
    let tainted_secret = SorbetStoreMirror {
        credentials: vec![SorbetCredentialSummary {
            provider_id: "sk-ant-leaked-plaintext".to_string(),
            credential_type: "api_key".to_string(),
        }],
        ..Default::default()
    };
    let err = h
        .runtime
        .store_mirror_sink()
        .sync_workspace_mirror(&h.workspace_id, &tainted_secret)
        .expect_err("secret-tainted mirror must fail");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    let tainted_url = SorbetStoreMirror {
        providers: vec![SorbetCustomProvider {
            id: "proxy-bad".to_string(),
            name: "Bad".to_string(),
            protocol: SorbetCustomProviderProtocol::OpenaiResponses,
            base_url: "https://user:supersecret@proxy.example.com/v1".to_string(),
            models: Vec::new(),
        }],
        ..Default::default()
    };
    let url_err = h
        .runtime
        .store_mirror_sink()
        .sync_workspace_mirror(&h.workspace_id, &tainted_url)
        .expect_err("userinfo credential in baseUrl must fail");
    assert_eq!(url_err.kind, PortErrorKind::Forbidden);

    // Verify Flock still holds only the clean mirror.
    let (mut flock, bundle_json) = read_sorbet_mirror_flock(&h.hub, &h.workspace_id, &h.machine_id);
    let creds = flock
        .get(vec![json!("sorbetStore"), json!("credentials")])
        .expect("credentials row");
    assert_eq!(creds["credentials"][0]["providerId"], "anthropic");
    assert_eq!(
        flock.get(vec![json!("localProject"), json!("proj-unrelated")]),
        Some(unrelated_val)
    );
    assert_eq!(
        flock
            .get(vec![json!("agentConfig"), json!("cfg-sorbet-1")])
            .and_then(|v| v.get("agentType").cloned()),
        Some(json!("sorbet"))
    );
    let raw = serde_json::to_string(&bundle_json).expect("bundle str");
    assert!(!raw.contains("sk-ant-leaked-plaintext"));
    assert!(!raw.contains("supersecret"));

    h.runtime.shutdown().await;
}
