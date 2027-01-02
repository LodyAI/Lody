#![expect(clippy::disallowed_methods, reason = "test helper task")]
use async_trait::async_trait;
use lody_agent::UnavailableSorbetControl;
use lody_app::RemoteE2eeRpcEnvelope;
use lody_core::e2ee::ledger_authority::{LatestReadOutcome, LedgerAuthority};
use lody_core::{
    ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MACHINE_SHARING_V4_DOMAIN,
    MACHINE_SHARING_V4_VERSION, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4, canonical_intent_digest,
    seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    ClockPort, DataPlaneSyncPort, EnginePort, MachineId, MachineSignTurnRequest, PortError,
    PortErrorKind, PortResult, UserId, VirtualClock, WorkspaceId,
};
use lody_runtime::e2ee_gateway::{
    ContinuationClaimInput, ContinuationProvenancePort, ContinuationSourceTurn,
    E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort, HumanExecutionRoot,
    InMemoryMemberDerivationQuotaStore, InMemoryRealtimeJournalStore, JournaledRpc,
    LedgerE2eeWorkspaceTrust, MachineExecutionIntentAuthority, MachineKeyProvider,
    MachineSharingReadPort, MemberDerivationQuota, MemberDerivationQuotaStorePort,
    MemberDerivationRootKey, RealtimeJournal, RealtimeJournalRequest, RealtimeJournalState,
    RealtimeRequestKey, VerifiedLedgerSnapshot, VerifiedLedgerSnapshotSource,
    VerifiedWorkspaceLifecycle,
};
use lody_runtime::sorbet_bridge::DaemonStoreMirrorSink;
use lody_runtime::workspace::FleetWorkspaceTable;
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
use loro_e2ee_core::pq_sig::{RND_LEN, composite_sign, derive_device_p384_key};
use loro_e2ee_core::protocol::ledger::{
    DeviceKeySet, DeviceKind, LedgerTip, LedgerView, MemberAdmission, Operation,
    derive_device_key_set, sign_genesis_record_with_rnd, sign_ordinary_record_with_rnd,
};
use parking_lot::RwLock;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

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
    fn new(owner: &DeviceKeys, owner_user_id: [u8; 32], owner_membership: [u8; 16]) -> Self {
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

struct TrustFixture {
    workspace_id: WorkspaceId,
    machine_id: MachineId,
    owner_membership_id: [u8; 16],
    owner: DeviceKeys,
    machine: DeviceKeys,
    member: DeviceKeys,
    ledger: LedgerView,
}

fn trust_fixture() -> TrustFixture {
    let workspace_id = WorkspaceId("e2ee-workspace-test".into());
    let machine_id = MachineId("e2ee-machine-test".into());
    let owner_membership_id = [0x22; 16];
    let member_membership_id = [0x33; 16];
    let owner = device_keys(0x01);
    let machine = device_keys(0x02);
    let member = device_keys(0x03);
    let owner_user = lody_runtime::e2ee_gateway::ledger_user_id_from_account_id("teamacct1")
        .expect("owner account id");
    let member_user = lody_runtime::e2ee_gateway::ledger_user_id_from_account_id("memberacct")
        .expect("member account id");
    let mut builder = LedgerBuilder::new(&owner, owner_user, owner_membership_id);
    builder.append(
        &owner,
        Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: machine.key_set.bundle.clone(),
            possession_digest: [0xA2; 32],
            machine_id: Some(machine_id.0.clone()),
            replaces: None,
        },
    );
    builder.append(
        &owner,
        Operation::AdmitMember {
            membership_id: member_membership_id,
            request: MemberAdmission {
                request_id: [0x44; 16],
                user_id: member_user,
                key_bundle: member.key_set.bundle.clone(),
                expires_at: None,
                possession_digest: [0xA4; 32],
            },
        },
    );
    TrustFixture {
        workspace_id,
        machine_id,
        owner_membership_id,
        owner,
        machine,
        member,
        ledger: builder.view(),
    }
}

struct MutableSnapshotSource {
    snapshot: RwLock<BTreeMap<WorkspaceId, VerifiedLedgerSnapshot>>,
    authority: Arc<LedgerAuthority>,
}

impl Default for MutableSnapshotSource {
    fn default() -> Self {
        Self {
            snapshot: RwLock::default(),
            authority: Arc::new(LedgerAuthority::new(Arc::new(
                lody_runtime::SystemClock::new(),
            ))),
        }
    }
}

impl MutableSnapshotSource {
    fn set(&self, workspace_id: WorkspaceId, snapshot: VerifiedLedgerSnapshot) {
        self.snapshot.write().insert(workspace_id, snapshot);
    }

    fn set_lifecycle(&self, workspace_id: &WorkspaceId, lifecycle: VerifiedWorkspaceLifecycle) {
        let mut snapshots = self.snapshot.write();
        let ledger = snapshots
            .get(workspace_id)
            .expect("snapshot exists")
            .ledger
            .clone();
        snapshots.insert(
            workspace_id.clone(),
            VerifiedLedgerSnapshot { ledger, lifecycle },
        );
    }
}

#[async_trait]
impl VerifiedLedgerSnapshotSource for MutableSnapshotSource {
    fn read_verified_snapshot(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<VerifiedLedgerSnapshot>> {
        Ok(self.snapshot.read().get(workspace_id).cloned())
    }

    fn ledger_authority(&self) -> Arc<LedgerAuthority> {
        Arc::clone(&self.authority)
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        let genesis = self.snapshot.read()[workspace_id].ledger.genesis();
        let read = self.authority.begin_read(workspace_id, genesis);
        self.authority
            .finish_read(read, LatestReadOutcome::Confirmed);
    }
}

struct TestKeyProvider {
    machine_device_id: [u8; 32],
    machine_seed: [u8; 32],
}

impl MachineKeyProvider for TestKeyProvider {
    fn rpc_secret_seed(
        &self,
        _workspace_id: &WorkspaceId,
        _device_id: &[u8; 32],
        _key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(Some(Zeroizing::new([0x77; 32])))
    }

    fn workspace_epoch_key(
        &self,
        _workspace_id: &WorkspaceId,
        _device_id: &[u8; 32],
        _epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(Some(Zeroizing::new([0x42; 32])))
    }

    fn p384_private_scalar(
        &self,
        _workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<Zeroizing<[u8; 48]>>> {
        if device_id != &self.machine_device_id {
            return Ok(None);
        }
        let key = derive_device_p384_key(&self.machine_seed, &ProtocolProfile::lody_v1());
        Ok(Some(Zeroizing::new(*key.private_scalar())))
    }
}

#[derive(Default)]
struct MutableSharingReader {
    reply: Mutex<Option<MachineSharingReadHeadReply>>,
}

impl MutableSharingReader {
    fn set(&self, reply: MachineSharingReadHeadReply) {
        *self.reply.lock().expect("sharing reader lock") = Some(reply);
    }
}

#[async_trait]
impl MachineSharingReadPort for MutableSharingReader {
    async fn read_machine_sharing_head(
        &self,
        _scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        self.reply
            .lock()
            .expect("sharing reader lock")
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "policy missing"))
    }

    async fn read_machine_sharing_version(
        &self,
        _scope: &MachineSharingScope,
        _revision: u64,
    ) -> PortResult<MachineSharingV4> {
        let reply = self
            .reply
            .lock()
            .expect("sharing reader lock")
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "policy missing"))?;
        match reply {
            MachineSharingReadHeadReply::Active {
                inline_version: Some(version),
                ..
            } => Ok(*version),
            _ => Err(PortError::new(
                PortErrorKind::NotFound,
                "policy version missing",
            )),
        }
    }
}

fn make_trust(
    fixture: &TrustFixture,
) -> (Arc<LedgerE2eeWorkspaceTrust>, Arc<MutableSnapshotSource>) {
    let snapshots = Arc::new(MutableSnapshotSource::default());
    snapshots.set(
        fixture.workspace_id.clone(),
        VerifiedLedgerSnapshot {
            ledger: fixture.ledger.clone(),
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        },
    );
    let keys = Arc::new(TestKeyProvider {
        machine_device_id: fixture.machine.key_set.device_id,
        machine_seed: fixture.machine.seed,
    });
    (
        Arc::new(LedgerE2eeWorkspaceTrust::new(
            fixture.machine_id.clone(),
            Arc::clone(&snapshots) as Arc<dyn VerifiedLedgerSnapshotSource>,
            keys,
            None,
        )),
        snapshots,
    )
}

/// Same workspace, but the member admitted the local machine, so it is the member's machine.
fn member_machine_fixture() -> TrustFixture {
    let mut fixture = trust_fixture();
    let owner_user = lody_runtime::e2ee_gateway::ledger_user_id_from_account_id("teamacct1")
        .expect("owner account id");
    let member_user = lody_runtime::e2ee_gateway::ledger_user_id_from_account_id("memberacct")
        .expect("member account id");
    let mut builder = LedgerBuilder::new(&fixture.owner, owner_user, fixture.owner_membership_id);
    builder.append(
        &fixture.owner,
        Operation::AdmitMember {
            membership_id: [0x33; 16],
            request: MemberAdmission {
                request_id: [0x44; 16],
                user_id: member_user,
                key_bundle: fixture.member.key_set.bundle.clone(),
                expires_at: None,
                possession_digest: [0xA4; 32],
            },
        },
    );
    builder.append(
        &fixture.member,
        Operation::AdmitDevice {
            kind: DeviceKind::Machine,
            key_bundle: fixture.machine.key_set.bundle.clone(),
            possession_digest: [0xA2; 32],
            machine_id: Some(fixture.machine_id.0.clone()),
            replaces: None,
        },
    );
    fixture.ledger = builder.view();
    fixture
}

#[tokio::test]
async fn the_machine_belongs_to_the_member_who_admitted_it() {
    let fixture = member_machine_fixture();
    let (trust, _snapshots) = make_trust(&fixture);
    let state = trust
        .workspace_trust(&fixture.workspace_id)
        .expect("read trust")
        .expect("admitted workspace");
    assert_eq!(state.owner_membership_id, hex::encode([0x33; 16]));

    let resolve = |keys: &DeviceKeys| {
        trust
            .resolve_device(&fixture.workspace_id, &keys.key_set.device_id)
            .expect("resolve device")
            .expect("device exists")
    };
    assert!(resolve(&fixture.member).is_owner);
    assert!(!resolve(&fixture.owner).is_owner);

    let gateway = build_gateway(&fixture, trust.clone());
    let own = gateway
        .authorize_request_async(&member_session_read(&fixture, "machine-owner"))
        .await
        .expect("the member controls their own machine without a sharing policy");
    assert!(own.caller_is_owner);
    gateway
        .authorize_request_async(&session_read(&fixture, &fixture.owner, "workspace-owner"))
        .await
        .expect_err("the workspace Owner needs a sharing policy like any other member");
}

#[tokio::test]
async fn live_ledger_trust_checks_devices_tips_lifecycle_and_machine_sharing_revocation() {
    let fixture = trust_fixture();
    let sharing_reader = Arc::new(MutableSharingReader::default());
    let snapshots = Arc::new(MutableSnapshotSource::default());
    snapshots.set(
        fixture.workspace_id.clone(),
        VerifiedLedgerSnapshot {
            ledger: fixture.ledger.clone(),
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        },
    );
    let keys = Arc::new(TestKeyProvider {
        machine_device_id: fixture.machine.key_set.device_id,
        machine_seed: fixture.machine.seed,
    });
    let trust = Arc::new(LedgerE2eeWorkspaceTrust::new(
        fixture.machine_id.clone(),
        Arc::clone(&snapshots) as Arc<dyn VerifiedLedgerSnapshotSource>,
        keys,
        Some(Arc::clone(&sharing_reader) as Arc<dyn MachineSharingReadPort>),
    ));

    let trust_state = trust
        .workspace_trust(&fixture.workspace_id)
        .expect("read trust")
        .expect("admitted workspace");
    assert_eq!(trust_state.genesis, fixture.ledger.genesis());
    assert!(
        trust
            .verify_ledger_position(
                &fixture.workspace_id,
                fixture.ledger.position(),
                &fixture.ledger.head(),
            )
            .expect("verify current tip")
    );
    let member = trust
        .resolve_device(&fixture.workspace_id, &fixture.member.key_set.device_id)
        .expect("resolve member")
        .expect("member exists");
    assert!(!member.revoked);
    assert_eq!(member.user_id, UserId("memberacct".into()));

    let scope = MachineSharingScope {
        workspace_id: fixture.workspace_id.clone(),
        genesis_hash: hex::encode(fixture.ledger.genesis()),
        machine_id: fixture.machine_id.clone(),
        owner_membership_id: hex::encode(fixture.owner_membership_id),
        generation: trust_state.generation.clone(),
    };
    sharing_reader.set(sharing_reply(&fixture, &scope, 1, None, true));
    let first = trust
        .read_machine_sharing_head(&scope)
        .await
        .expect("read current shared policy");
    assert!(matches!(
        first,
        MachineSharingReadHeadReply::Active { revision: 1, .. }
    ));

    let gateway = build_gateway(&fixture, trust.clone());
    let request = member_session_read(&fixture, "policy-allowed");
    let allowed = gateway
        .authorize_request_async(&request)
        .await
        .expect("team sharing allows the member");
    assert!(!allowed.caller_is_owner);

    let first_digest = match first {
        MachineSharingReadHeadReply::Active { digest, .. } => digest,
        _ => unreachable!(),
    };
    sharing_reader.set(sharing_reply(
        &fixture,
        &scope,
        2,
        Some(first_digest),
        false,
    ));
    gateway.invalidate_machine_sharing_cache();
    let denied = gateway
        .authorize_request_async(&member_session_read(&fixture, "policy-revoked"))
        .await
        .expect_err("withdrawn Team policy denies a new request");
    assert_eq!(denied.kind, PortErrorKind::Forbidden);

    snapshots.set_lifecycle(
        &fixture.workspace_id,
        VerifiedWorkspaceLifecycle::UpgradeRequired,
    );
    let upgrade = trust
        .workspace_trust(&fixture.workspace_id)
        .expect_err("upgrade fails closed");
    assert!(upgrade.message.contains("e2ee_upgrade_required"));
    snapshots.set_lifecycle(&fixture.workspace_id, VerifiedWorkspaceLifecycle::Revoked);
    let revoked = trust
        .workspace_trust(&fixture.workspace_id)
        .expect_err("revocation fails closed");
    assert!(revoked.message.contains("e2ee_device_revoked"));
    snapshots.set_lifecycle(
        &fixture.workspace_id,
        VerifiedWorkspaceLifecycle::PendingWipe,
    );
    let pending_wipe = trust
        .workspace_trust(&fixture.workspace_id)
        .expect_err("pending wipe fails closed");
    assert!(pending_wipe.message.contains("e2ee_device_revoked"));
    snapshots.set_lifecycle(&fixture.workspace_id, VerifiedWorkspaceLifecycle::Locked);
    let locked = trust
        .workspace_trust(&fixture.workspace_id)
        .expect_err("locked custody fails closed");
    assert!(locked.message.contains("e2ee_workspace_locked"));
}

#[test]
fn machine_execution_intents_sign_p384_records_at_the_live_ledger_tip() {
    let fixture = trust_fixture();
    let (trust, snapshots) = make_trust(&fixture);
    let authority = MachineExecutionIntentAuthority::new(Arc::clone(&trust));
    let input_config = json!({
        "prompt": "resume deployment",
        "agentConfigId": "codex",
        "mcpServerIds": ["docs-mcp"],
    });
    let request = MachineSignTurnRequest {
        workspace_id: fixture.workspace_id.clone(),
        session_id: lody_ports::SessionId("session-intent".into()),
        target_machine_id: fixture.machine_id.clone(),
        turn_id: lody_ports::TurnId("turn-intent".into()),
        prompt_text: "resume deployment".into(),
        adapter_id: "codex".into(),
        input_config: Some(input_config.clone()),
        derived_from: None,
        schedule_run: None,
    };
    let signed = authority
        .sign_machine_turn_intent(&request)
        .expect("machine input signed");
    let record =
        ExecutionIntentV2::decode_base64url(&signed.signature_hex).expect("decode v2 record");
    assert_eq!(record.kind, IntentKind::MachineDerived);
    let canon = lody_core::turn_execution_content(&input_config, None, None).expect("canon");
    let expected_digest: [u8; 32] = {
        use sha2::{Digest, Sha256};
        Sha256::digest(canon.as_bytes()).into()
    };
    let subject = ExecutionIntentSubject {
        kind: IntentKind::MachineDerived,
        genesis: fixture.ledger.genesis(),
        workspace_id: fixture.workspace_id.0.clone(),
        target_machine_id: fixture.machine_id.0.clone(),
        scope: request.session_id.0.clone(),
        message_id: request.turn_id.0.clone(),
        content_digest: expected_digest,
        ledger_position: fixture.ledger.position(),
        ledger_head: fixture.ledger.head(),
    };
    record
        .verify(
            fixture.machine.key_set.bundle.signing_public_key(),
            &subject,
        )
        .expect("real P-384 signature verifies against ledger device key");
    assert_eq!(
        signed.signer_device_id,
        hex::encode(fixture.machine.key_set.device_id)
    );

    let fingerprint = hex::encode([0x55; 32]);
    let schedule_intent = authority
        .sign_schedule_authorization(
            &fixture.workspace_id,
            "schedule-1",
            &fingerprint,
            &fixture.machine_id.0,
            "definition",
        )
        .expect("schedule declaration signed");
    let stored = json!({
        "scheduleId": "schedule-1",
        "definitionFingerprint": fingerprint,
        "targetMachineId": fixture.machine_id.0,
        "messageId": "definition",
        "e2eeIntent": schedule_intent,
    });
    assert!(
        authority
            .verify_schedule_authorization(
                &fixture.workspace_id,
                "schedule-1",
                &fingerprint,
                &stored,
            )
            .expect("verify schedule declaration")
    );

    snapshots.set_lifecycle(
        &fixture.workspace_id,
        VerifiedWorkspaceLifecycle::UpgradeRequired,
    );
    let error = authority
        .sign_machine_turn_intent(&request)
        .expect_err("upgrade-required workspaces cannot sign");
    assert!(error.message.contains("e2ee_upgrade_required"));
}

#[derive(Default)]
struct TestContinuationProvenance {
    roots: Mutex<BTreeMap<ContinuationSourceTurn, HumanExecutionRoot>>,
    project_allowed: Mutex<bool>,
}

#[async_trait]
impl ContinuationProvenancePort for TestContinuationProvenance {
    fn resolve_human_root(
        &self,
        workspace_id: &WorkspaceId,
        source: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>> {
        let root = self.roots.lock().expect("roots lock").get(source).cloned();
        Ok(root.filter(|root| &root.workspace_id == workspace_id))
    }

    fn authorize_local_project(
        &self,
        _root: &HumanExecutionRoot,
        _local_project_id: Option<&str>,
    ) -> PortResult<bool> {
        Ok(*self.project_allowed.lock().expect("scope lock"))
    }
}

#[test]
fn member_derivation_quota_is_atomic_persistent_and_checks_continuation_roots() {
    let fixture = trust_fixture();
    let store = Arc::new(InMemoryMemberDerivationQuotaStore::new());
    let provenance = Arc::new(TestContinuationProvenance::default());
    *provenance.project_allowed.lock().expect("scope lock") = true;
    let quota = MemberDerivationQuota::new(
        fixture.machine_id.clone(),
        Arc::clone(&store) as Arc<dyn MemberDerivationQuotaStorePort>,
        Arc::clone(&provenance) as Arc<dyn ContinuationProvenancePort>,
    );
    let owner = HumanExecutionRoot {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        session_id: "owner-session".into(),
        turn_id: "owner-root".into(),
        requester: UserId("owneracct".into()),
        target_machine_id: fixture.machine_id.clone(),
        owner: true,
    };
    for index in 0..25 {
        assert!(
            quota
                .reserve(&owner, format!("owner-{index}"), &fixture.machine_id)
                .expect("owner unlimited reservation")
                .is_none()
        );
    }

    let member = HumanExecutionRoot {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        session_id: "member-session".into(),
        turn_id: "human-root-turn".into(),
        requester: UserId("memberacct".into()),
        target_machine_id: fixture.machine_id.clone(),
        owner: false,
    };
    let mut reservations = Vec::new();
    for index in 0..20 {
        reservations.push(
            quota
                .reserve(&member, format!("member-{index}"), &fixture.machine_id)
                .expect("member slot reserved")
                .expect("member slot is quota controlled"),
        );
    }
    let member_root_key = MemberDerivationRootKey {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        session_id: member.session_id.clone(),
        turn_id: member.turn_id.clone(),
    };
    let over_limit = quota
        .reserve(&member, "member-20", &fixture.machine_id)
        .expect_err("21st active reservation is denied");
    assert!(
        over_limit
            .message
            .contains("e2ee_derivation_quota_exceeded")
    );

    let resumed_quota = MemberDerivationQuota::new(
        fixture.machine_id.clone(),
        Arc::clone(&store) as Arc<dyn MemberDerivationQuotaStorePort>,
        Arc::clone(&provenance) as Arc<dyn ContinuationProvenancePort>,
    );
    assert!(
        resumed_quota
            .reserve(&member, "member-0", &fixture.machine_id)
            .expect("retry survives controller restart")
            .is_some()
    );
    assert!(
        resumed_quota
            .reserve(&member, "member-20", &fixture.machine_id)
            .expect_err("quota persists with the durable store")
            .message
            .contains("e2ee_derivation_quota_exceeded")
    );
    assert!(
        resumed_quota
            .release(&reservations[0])
            .expect("release slot")
    );
    assert!(
        resumed_quota
            .reserve(&member, "member-20", &fixture.machine_id)
            .expect("released slot can be reborrowed")
            .is_some()
    );

    let continuation_member = HumanExecutionRoot {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        session_id: "continuation-member-session".into(),
        turn_id: "continuation-human-root".into(),
        requester: UserId("memberacct".into()),
        target_machine_id: fixture.machine_id.clone(),
        owner: false,
    };
    let source = ContinuationSourceTurn {
        session_id: "result-session".into(),
        turn_id: "delegated-turn".into(),
    };
    provenance
        .roots
        .lock()
        .expect("roots lock")
        .insert(source.clone(), continuation_member.clone());
    let continuation = ContinuationClaimInput {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        continuation_id: "inbox-continuation-1".into(),
        requester: member.requester.clone(),
        target_machine_id: fixture.machine_id.clone(),
        local_project_id: Some("project-1".into()),
        source_turns: vec![source.clone(), source],
    };
    assert_eq!(
        resumed_quota
            .claim_continuation(&continuation)
            .expect("continuation resolves to the human root"),
        vec![continuation_member.clone()]
    );
    *provenance.project_allowed.lock().expect("scope lock") = false;
    let denied = resumed_quota
        .claim_continuation(&continuation)
        .expect_err("continuation rechecks local project scope");
    assert!(denied.message.contains("e2ee_continuation_project_denied"));
    let mut wrong_requester = continuation;
    wrong_requester.requester = UserId("different-user".into());
    let denied = resumed_quota
        .claim_continuation(&wrong_requester)
        .expect_err("continuation cannot borrow another requester's root");
    assert!(
        denied
            .message
            .contains("e2ee_continuation_requester_mismatch")
    );
    assert_eq!(member_root_key.turn_id, "human-root-turn");
}

fn sharing_reply(
    fixture: &TrustFixture,
    scope: &MachineSharingScope,
    revision: u64,
    previous_digest: Option<String>,
    shared_with_team: bool,
) -> MachineSharingReadHeadReply {
    let profile = ProtocolProfile::lody_v1();
    let owner = &fixture.owner;
    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision,
        previous_digest,
        shared_with_team,
        projects: Vec::new(),
        signer: hex::encode(owner.key_set.device_id),
        issued_at: 1_760_000_000_001 + revision,
        request_id: hex::encode([revision as u8; 16]),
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
        scope,
        revision as u32,
        &[0x42; 32],
        &owner.key_set.device_id,
        p384.private_scalar().as_slice(),
        &outer,
        &[revision as u8; CONTENT_NONCE_BYTES],
    )
    .expect("seal policy");
    let digest = hex::encode(Sha256::digest(&frame));
    let version = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision,
        digest: digest.clone(),
        previous_digest: policy.previous_digest.clone(),
        request_id: hex::encode([revision as u8; 16]),
        frame_hex: hex::encode(frame),
    };
    MachineSharingReadHeadReply::Active {
        scope: scope.clone(),
        revision,
        digest,
        inline_version: Some(Box::new(version)),
    }
}

fn member_session_read(fixture: &TrustFixture, request_id: &str) -> RemoteE2eeRpcEnvelope {
    session_read(fixture, &fixture.member, request_id)
}

fn session_read(
    fixture: &TrustFixture,
    requester: &DeviceKeys,
    request_id: &str,
) -> RemoteE2eeRpcEnvelope {
    RemoteE2eeRpcEnvelope {
        workspace_id: fixture.workspace_id.clone(),
        machine_id: fixture.machine_id.clone(),
        request_id: request_id.into(),
        method: "session/live-status".into(),
        params: json!({ "sessionId": "session-shared" }),
        requester_device_id_hex: hex::encode(requester.key_set.device_id),
        e2ee_intent: None,
    }
}

fn build_gateway(
    fixture: &TrustFixture,
    trust: Arc<LedgerE2eeWorkspaceTrust>,
) -> Arc<E2eeRemoteRpcGateway> {
    let hub = LoroEngineHub::in_memory(fixture.machine_id.clone());
    hub.configure_workspace_e2ee(
        &fixture.workspace_id,
        fixture.ledger.genesis(),
        [0x09; 32],
        &[],
    )
    .expect("configure encrypted workspace");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&lody_ports::SessionMetaSnapshot {
            workspace_id: fixture.workspace_id.clone(),
            session_id: lody_ports::SessionId("session-quota".into()),
            root_session_id: lody_ports::SessionId("session-quota".into()),
            owner_user_id: UserId("owneracct".into()),
            owner_machine_id: fixture.machine_id.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some("Quota Session".into()),
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("seed session-quota");
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let data_plane = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
    let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
    let push_sink = Arc::new(RwLock::new(None));
    let mirror = Arc::new(DaemonStoreMirrorSink::new(
        fixture.machine_id.clone(),
        Arc::clone(&clock),
        workspaces,
        Arc::clone(&data_plane),
        push_sink,
    ));
    Arc::new(E2eeRemoteRpcGateway::new(
        fixture.machine_id.clone(),
        clock,
        engine,
        data_plane,
        trust as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror,
    ))
}

fn journal_request(
    fixture: &TrustFixture,
    request_id: &str,
    expires_at_ms: u64,
) -> RealtimeJournalRequest {
    RealtimeJournalRequest {
        key: RealtimeRequestKey {
            genesis: fixture.ledger.genesis(),
            workspace_id: fixture.workspace_id.clone(),
            target_machine_id: fixture.machine_id.0.clone(),
            request_id: request_id.into(),
        },
        requester_device_id: fixture.owner.key_set.device_id,
        expires_at_ms,
        encrypted_frame: vec![0xA0, 0x01, request_id.len() as u8],
    }
}

fn owner_status_request(fixture: &TrustFixture, request_id: &str) -> RemoteE2eeRpcEnvelope {
    RemoteE2eeRpcEnvelope {
        workspace_id: fixture.workspace_id.clone(),
        machine_id: fixture.machine_id.clone(),
        request_id: request_id.into(),
        method: "machine/status".into(),
        params: json!({}),
        requester_device_id_hex: hex::encode(fixture.owner.key_set.device_id),
        e2ee_intent: None,
    }
}

#[tokio::test]
async fn e2ee_gateway_feature_write_requires_a_live_bound_original_and_replays_only_its_reply() {
    let fixture = trust_fixture();
    let (trust, _) = make_trust(&fixture);
    let gateway = build_gateway(&fixture, trust);
    let journal = RealtimeJournal::new(Arc::new(InMemoryRealtimeJournalStore::new()));
    let request = RemoteE2eeRpcEnvelope {
        method: "session/preview-status".into(),
        params: json!({"sessionId": "preview"}),
        ..owner_status_request(&fixture, "preview-request")
    };
    let original = journal_request(&fixture, &request.request_id, 910_000);
    let reject = |_, _| async { panic!("unexpected execution") };
    for (rpc, expiry, kind) in [
        (
            JournaledRpc::Direct(request.clone()),
            910_000,
            PortErrorKind::Unauthorized,
        ),
        (
            JournaledRpc::Feature(request.clone()),
            0,
            PortErrorKind::Conflict,
        ),
        (
            JournaledRpc::Feature(request.clone()),
            900_000,
            PortErrorKind::Conflict,
        ),
        (
            JournaledRpc::Feature(request.clone()),
            3_000_001,
            PortErrorKind::Conflict,
        ),
    ] {
        let mut frame = original.clone();
        frame.expires_at_ms = expiry;
        let error = gateway
            .authorize_and_execute_idempotent_async(
                rpc,
                &journal,
                frame,
                900_000,
                Some(900_000),
                reject,
            )
            .await
            .expect_err("direct or out-of-window request");
        assert_eq!(error.kind, kind);
        assert!(journal.read(&original.key).unwrap().is_none());
    }
    let result = gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Feature(request.clone()),
            &journal,
            original.clone(),
            900_000,
            Some(900_000),
            |_, _| async { Ok(vec![0xA1]) },
        )
        .await
        .unwrap();
    assert_eq!(result, vec![0xA1]);
    let replay = gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Feature(request.clone()),
            &journal,
            original.clone(),
            900_001,
            Some(900_001),
            reject,
        )
        .await
        .unwrap();
    assert_eq!(replay, result);
    let mut changed = original;
    changed.encrypted_frame.push(1);
    let conflict = gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Feature(request),
            &journal,
            changed,
            900_001,
            Some(900_001),
            reject,
        )
        .await
        .expect_err("a changed original must not get the cached response");
    assert_eq!(conflict.kind, PortErrorKind::Conflict);
}

#[tokio::test]
async fn realtime_journal_and_gateway_join_concurrent_replay_and_refuse_uncertain_takeover() {
    let fixture = trust_fixture();
    let (trust, _) = make_trust(&fixture);
    let gateway = build_gateway(&fixture, trust);
    let store = Arc::new(InMemoryRealtimeJournalStore::new());
    let journal = Arc::new(RealtimeJournal::new(store));
    let request = owner_status_request(&fixture, "request-exact-once");
    let original = journal_request(&fixture, "request-exact-once", 0);
    let calls = Arc::new(AtomicUsize::new(0));
    let (started_tx, started_rx) = oneshot::channel();
    let (finish_tx, finish_rx) = oneshot::channel();
    let first_gateway = Arc::clone(&gateway);
    let first_journal = Arc::clone(&journal);
    let first_request = request.clone();
    let first_original = original.clone();
    let first_calls = Arc::clone(&calls);
    let first = tokio::spawn(async move {
        first_gateway
            .authorize_and_execute_idempotent_async(
                first_request,
                &first_journal,
                first_original,
                900_000,
                Some(900_000),
                move |_, _| async move {
                    first_calls.fetch_add(1, Ordering::SeqCst);
                    started_tx.send(()).expect("signal execution start");
                    finish_rx.await.expect("release execution");
                    Ok(vec![0xC0, 0x01, 0x44])
                },
            )
            .await
    });
    started_rx.await.expect("handler started once");

    let second_gateway = Arc::clone(&gateway);
    let second_journal = Arc::clone(&journal);
    let second_calls = Arc::clone(&calls);
    let second = tokio::spawn(async move {
        second_gateway
            .authorize_and_execute_idempotent_async(
                request,
                &second_journal,
                original,
                900_000,
                Some(900_000),
                move |_, _| async move {
                    second_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![0xFF])
                },
            )
            .await
    });
    finish_tx.send(()).expect("finish first execution");
    let first_result = first.await.expect("first task").expect("first result");
    let second_result = second.await.expect("second task").expect("joined result");
    assert_eq!(first_result, vec![0xC0, 0x01, 0x44]);
    assert_eq!(second_result, first_result);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let replay = gateway
        .authorize_and_execute_idempotent_async(
            owner_status_request(&fixture, "request-exact-once"),
            &journal,
            journal_request(&fixture, "request-exact-once", 0),
            1_500_000,
            Some(1_500_000),
            {
                let calls = Arc::clone(&calls);
                move |_, _| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![0xFF])
                }
            },
        )
        .await
        .expect("completed replay returns original bytes");
    assert_eq!(replay, first_result);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let uncertain_request = owner_status_request(&fixture, "request-uncertain");
    let uncertain_original = journal_request(&fixture, "request-uncertain", 0);
    let failure = gateway
        .authorize_and_execute_idempotent_async(
            uncertain_request.clone(),
            &journal,
            uncertain_original.clone(),
            700_001,
            Some(0),
            |_, _| async { Err(PortError::new(PortErrorKind::Unavailable, "result unknown")) },
        )
        .await
        .expect_err("first unknown result stays unresolved");
    assert_eq!(failure.kind, PortErrorKind::Unavailable);
    let record = journal
        .read(&uncertain_original.key)
        .expect("read uncertain row")
        .expect("uncertain row retained");
    assert_eq!(record.state, RealtimeJournalState::Uncertain);
    let replay_calls = Arc::new(AtomicUsize::new(0));
    let denied = gateway
        .authorize_and_execute_idempotent_async(
            uncertain_request,
            &journal,
            uncertain_original,
            700_001,
            Some(0),
            {
                let calls = Arc::clone(&replay_calls);
                move |_, _| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![0x99])
                }
            },
        )
        .await
        .expect_err("uncertain request cannot be taken over");
    assert!(denied.message.contains("e2ee_realtime_uncertain"));
    assert_eq!(replay_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn realtime_journal_enforces_feature_clock_skew_but_execution_records_skip_it() {
    let fixture = trust_fixture();
    let journal = RealtimeJournal::new(Arc::new(InMemoryRealtimeJournalStore::new()));
    let feature = journal_request(&fixture, "feature-clock-skew", 900_000);
    let error = journal
        .execute_async(feature, 601_000, Some(0), || async { Ok(vec![0x01]) })
        .await
        .expect_err("feature write rejects a 10 minute and 1 second forward jump");
    assert!(error.message.contains("e2ee_realtime_clock_skew"));

    let execution = journal_request(&fixture, "execution-no-expiry", 0);
    let outcome = journal
        .execute_async(execution, 601_000, Some(0), || async {
            Ok(vec![0xE0, 0x00])
        })
        .await
        .expect("expires_at=0 skips skew checks");
    assert_eq!(outcome, vec![0xE0, 0x00]);
}

#[tokio::test]
async fn realtime_journal_wakes_waiters_and_clears_active_slot_on_owner_cancellation() {
    let fixture = trust_fixture();
    let journal = Arc::new(RealtimeJournal::new(Arc::new(
        InMemoryRealtimeJournalStore::new(),
    )));
    let req = journal_request(&fixture, "req-cancel-owner", 0);
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let owner_journal = Arc::clone(&journal);
    let owner_req = req.clone();
    let owner = tokio::spawn(async move {
        owner_journal
            .execute_async(owner_req, 100_000, Some(100_000), move || async move {
                started_tx.send(()).expect("signal owner start");
                std::future::pending::<PortResult<Vec<u8>>>().await
            })
            .await
    });
    started_rx.await.expect("owner entered execute closure");

    let waiter_journal = Arc::clone(&journal);
    let waiter_req = req.clone();
    let waiter = tokio::spawn(async move {
        waiter_journal
            .execute_async(waiter_req, 100_000, Some(100_000), || async {
                Ok(vec![0xFF])
            })
            .await
    });
    // Yield so waiter subscribes to the active flight before owner is aborted.
    tokio::task::yield_now().await;
    owner.abort();
    assert!(owner.await.is_err());

    let waiter_err = waiter
        .await
        .expect("waiter task joined")
        .expect_err("waiter must wake with uncertain error when owner is cancelled");
    assert_eq!(waiter_err.kind, PortErrorKind::Conflict);
    assert!(waiter_err.message.contains("e2ee_realtime_uncertain"));

    // Subsequent execution with the same key must not hang on a leaked active slot.
    let retry_err = journal
        .execute_async(req, 100_000, Some(100_000), || async { Ok(vec![0xAA]) })
        .await
        .expect_err("cancelled flight must leave durable Uncertain state, not hang");
    assert_eq!(retry_err.kind, PortErrorKind::Conflict);
    assert!(retry_err.message.contains("e2ee_realtime_uncertain"));
}

#[tokio::test]
async fn shared_member_cannot_bypass_derivation_quota_by_rotating_root_turn_id() {
    let fixture = trust_fixture();
    let (trust, _snapshots) = make_trust(&fixture);
    let gateway = build_gateway(&fixture, Arc::clone(&trust));
    let provenance = Arc::new(TestContinuationProvenance::default());
    let quota_store = Arc::new(InMemoryMemberDerivationQuotaStore::default());
    let quota = Arc::new(MemberDerivationQuota::new(
        fixture.machine_id.clone(),
        quota_store as Arc<dyn MemberDerivationQuotaStorePort>,
        provenance as Arc<dyn ContinuationProvenancePort>,
    ));
    gateway.set_member_derivation_quota(quota);

    // Enable team sharing policy so the shared member is authorized to call session/steer.
    let trust_state = trust
        .workspace_trust(&fixture.workspace_id)
        .unwrap()
        .unwrap();
    let scope = MachineSharingScope {
        workspace_id: fixture.workspace_id.clone(),
        genesis_hash: hex::encode(fixture.ledger.genesis()),
        machine_id: fixture.machine_id.clone(),
        owner_membership_id: hex::encode(fixture.owner_membership_id),
        generation: trust_state.generation,
    };
    let sharing_reader = Arc::new(MutableSharingReader::default());
    sharing_reader.set(sharing_reply(&fixture, &scope, 1, None, true));

    let snapshots = Arc::new(MutableSnapshotSource::default());
    snapshots.set(
        fixture.workspace_id.clone(),
        VerifiedLedgerSnapshot {
            ledger: fixture.ledger.clone(),
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        },
    );
    let keys = Arc::new(TestKeyProvider {
        machine_device_id: fixture.machine.key_set.device_id,
        machine_seed: fixture.machine.seed,
    });
    let shared_trust = Arc::new(LedgerE2eeWorkspaceTrust::new(
        fixture.machine_id.clone(),
        snapshots,
        keys,
        Some(sharing_reader as Arc<dyn MachineSharingReadPort>),
    ));
    let shared_gateway = build_gateway(&fixture, shared_trust);
    let shared_provenance = Arc::new(TestContinuationProvenance::default());
    *shared_provenance
        .project_allowed
        .lock()
        .expect("scope lock") = true;
    let verified_root = HumanExecutionRoot {
        workspace_id: fixture.workspace_id.clone(),
        genesis: fixture.ledger.genesis(),
        session_id: "session-quota".into(),
        turn_id: "verified-human-root-1".into(),
        requester: UserId("memberacct".into()),
        target_machine_id: fixture.machine_id.clone(),
        owner: false,
    };
    shared_provenance.roots.lock().expect("roots lock").insert(
        ContinuationSourceTurn {
            session_id: "session-quota".into(),
            turn_id: "verified-human-root-1".into(),
        },
        verified_root,
    );
    let shared_quota = Arc::new(MemberDerivationQuota::new(
        fixture.machine_id.clone(),
        Arc::new(InMemoryMemberDerivationQuotaStore::default()),
        shared_provenance,
    ));
    shared_gateway.set_member_derivation_quota(shared_quota);

    let make_member_rpc = |method: &str, req_id: &str, params: serde_json::Value| {
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: fixture.ledger.genesis(),
            workspace_id: fixture.workspace_id.0.clone(),
            target_machine_id: fixture.machine_id.0.clone(),
            scope: "session-quota".into(),
            message_id: req_id.to_string(),
            content_digest: canonical_intent_digest(&serde_json::json!({
                "v": 1,
                "method": method,
                "params": params,
            }))
            .unwrap(),
            ledger_position: fixture.ledger.position(),
            ledger_head: fixture.ledger.head(),
        };
        let intent = subject
            .sign_record_with_device_seed(
                &fixture.member.seed,
                fixture.member.key_set.device_id,
                &ProtocolProfile::lody_v1(),
            )
            .unwrap()
            .encode_base64url()
            .unwrap();
        RemoteE2eeRpcEnvelope {
            workspace_id: fixture.workspace_id.clone(),
            machine_id: fixture.machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.into(),
            params,
            requester_device_id_hex: hex::encode(fixture.member.key_set.device_id),
            e2ee_intent: Some(intent),
        }
    };

    // (a) Rotating unverified/forged `params.rootTurnId` MUST be rejected immediately.
    let unverified_err = shared_gateway
        .authorize_and_execute_async(make_member_rpc(
            "session/steer",
            "req-unverified-root",
            serde_json::json!({
                "sessionId": "session-quota",
                "localProjectId": "proj-quota",
                "rootTurnId": "forged-root-turn-1",
            }),
        ))
        .await
        .expect_err("unverified rootTurnId must be rejected");
    assert_eq!(unverified_err.kind, PortErrorKind::Forbidden);
    assert!(
        unverified_err
            .message
            .contains("e2ee_derivation_root_unverified"),
        "unexpected error: {}",
        unverified_err.message
    );

    struct OkBusinessExecutor;
    #[async_trait::async_trait]
    impl lody_runtime::e2ee_gateway::E2eeBusinessRpcExecutor for OkBusinessExecutor {
        async fn execute(
            &self,
            _principal: &lody_ports::VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _method: &str,
            _params: &serde_json::Value,
        ) -> PortResult<serde_json::Value> {
            Ok(serde_json::json!({ "ok": true }))
        }
    }
    let ok_exec: Arc<dyn lody_runtime::e2ee_gateway::E2eeBusinessRpcExecutor> =
        Arc::new(OkBusinessExecutor);
    shared_gateway.set_business_rpc_executor(Arc::clone(&ok_exec));

    // Verified derived continuations share the 20-derivation cap per human-signed root turn.
    for i in 0..20usize {
        let req = make_member_rpc(
            "session/steer",
            &format!("req-derived-{i}"),
            serde_json::json!({
                "sessionId": "session-quota",
                "rootTurnId": "verified-human-root-1",
                "turnId": format!("rotated-turn-{i}"),
            }),
        );
        let res = shared_gateway
            .authorize_and_execute_async(req)
            .await
            .expect("first 20 derived writes under verified root succeed");
        assert_eq!(res["ok"], serde_json::json!(true));
    }
    let quota_err = shared_gateway
        .authorize_and_execute_async(make_member_rpc(
            "session/steer",
            "req-derived-20",
            serde_json::json!({
                "sessionId": "session-quota",
                "rootTurnId": "verified-human-root-1",
                "turnId": "rotated-turn-20",
            }),
        ))
        .await
        .expect_err("21st derived write under the same root must be blocked");
    assert_eq!(quota_err.kind, PortErrorKind::Forbidden);
    assert!(quota_err.message.contains("e2ee_derivation_quota_exceeded"));

    // (b) Direct human-signed operations (e.g. `session/cancel` or direct human turns without
    // `rootTurnId`/`derivedFrom`) must NOT be permanently locked out after 20 derived writes.
    let cancel_res = shared_gateway
        .authorize_and_execute_async(make_member_rpc(
            "session/cancel",
            "req-human-cancel-after-20",
            serde_json::json!({
                "sessionId": "session-quota",
            }),
        ))
        .await
        .expect("direct human-signed session/cancel must succeed even after 20 derived writes");
    assert_eq!(cancel_res["ok"], serde_json::json!(true));

    for i in 0..25usize {
        let direct_res = shared_gateway
            .authorize_and_execute_async(make_member_rpc(
                "session/steer",
                &format!("req-direct-human-{i}"),
                serde_json::json!({
                    "sessionId": "session-quota",
                    "userTurnId": format!("direct-turn-{i}"),
                }),
            ))
            .await
            .expect("direct human-signed writes must not be capped at 20 per session lifetime");
        assert_eq!(direct_res["ok"], serde_json::json!(true));
    }
}

#[tokio::test]
async fn shared_member_plugin_scope_authorization_matches_ts_policy() {
    let fixture = trust_fixture();
    let (base_trust, _) = make_trust(&fixture);
    let trust_state = base_trust
        .workspace_trust(&fixture.workspace_id)
        .unwrap()
        .unwrap();
    let scope = MachineSharingScope {
        workspace_id: fixture.workspace_id.clone(),
        genesis_hash: hex::encode(fixture.ledger.genesis()),
        machine_id: fixture.machine_id.clone(),
        owner_membership_id: hex::encode(fixture.owner_membership_id),
        generation: trust_state.generation,
    };

    let make_policy_reply = |revision: u64, shared_with_team: bool, projects: Vec<String>| {
        let profile = ProtocolProfile::lody_v1();
        let owner = &fixture.owner;
        let policy = MachineSharingPolicyBody {
            scope: scope.clone(),
            revision,
            previous_digest: None,
            shared_with_team,
            projects,
            signer: hex::encode(owner.key_set.device_id),
            issued_at: 1_760_000_000_001 + revision,
            request_id: hex::encode([revision as u8; 16]),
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
            revision as u32,
            &[0x42; 32],
            &owner.key_set.device_id,
            p384.private_scalar().as_slice(),
            &outer,
            &[revision as u8; CONTENT_NONCE_BYTES],
        )
        .expect("seal sharing frame");
        let digest = hex::encode(Sha256::digest(&frame));
        let version = MachineSharingV4 {
            version: MACHINE_SHARING_V4_VERSION,
            scope: scope.clone(),
            revision,
            digest: digest.clone(),
            previous_digest: policy.previous_digest.clone(),
            request_id: hex::encode([revision as u8; 16]),
            frame_hex: hex::encode(frame),
        };
        MachineSharingReadHeadReply::Active {
            scope: scope.clone(),
            revision,
            digest,
            inline_version: Some(Box::new(version)),
        }
    };

    let build_member_gateway = |reply: MachineSharingReadHeadReply| {
        let sharing_reader = Arc::new(MutableSharingReader::default());
        sharing_reader.set(reply);
        let snapshots = Arc::new(MutableSnapshotSource::default());
        snapshots.set(
            fixture.workspace_id.clone(),
            VerifiedLedgerSnapshot {
                ledger: fixture.ledger.clone(),
                lifecycle: VerifiedWorkspaceLifecycle::Ready,
            },
        );
        let keys = Arc::new(TestKeyProvider {
            machine_device_id: fixture.machine.key_set.device_id,
            machine_seed: fixture.machine.seed,
        });
        let trust = Arc::new(LedgerE2eeWorkspaceTrust::new(
            fixture.machine_id.clone(),
            snapshots,
            keys,
            Some(sharing_reader as Arc<dyn MachineSharingReadPort>),
        ));
        build_gateway(&fixture, trust)
    };

    let make_member_envelope =
        |method: &str, req_id: &str, params: serde_json::Value| RemoteE2eeRpcEnvelope {
            workspace_id: fixture.workspace_id.clone(),
            machine_id: fixture.machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.into(),
            params,
            requester_device_id_hex: hex::encode(fixture.member.key_set.device_id),
            e2ee_intent: None,
        };

    let journal = Arc::new(RealtimeJournal::new(Arc::new(
        InMemoryRealtimeJournalStore::default(),
    )));
    let run_feature = |gw: &Arc<E2eeRemoteRpcGateway>, env: RemoteE2eeRpcEnvelope| {
        let gw = Arc::clone(gw);
        let journal = Arc::clone(&journal);
        let mut req = journal_request(&fixture, &env.request_id, 999_000);
        req.requester_device_id = fixture.member.key_set.device_id;
        async move {
            gw.authorize_and_execute_idempotent_async(
                JournaledRpc::Feature(env),
                &journal,
                req,
                900_000,
                Some(900_000),
                |auth, _env| async move {
                    Ok(serde_json::to_vec(&serde_json::json!({
                        "owner": auth.caller_is_owner,
                        "scopeGrant": auth.plugin_scope_grant,
                    }))
                    .unwrap())
                },
            )
            .await
        }
    };

    // 1. Member with project A shared (`shared_with_team: true`, `projects: ["proj-a"]`):
    let gw_proj_a = build_member_gateway(make_policy_reply(1, true, vec!["proj-a".into()]));

    let auth_a = run_feature(
        &gw_proj_a,
        make_member_envelope(
            "plugin/query",
            "req-proj-a",
            serde_json::json!({
                "pluginId": "instabox",
                "scope": "project",
                "target": {
                    "workspaceId": fixture.workspace_id.0,
                    "machineId": fixture.machine_id.0,
                    "projectId": "proj-a"
                },
                "query": "status"
            }),
        ),
    )
    .await
    .expect("member with project A shared must be authorized for plugin/query on A");
    let auth_a_json: serde_json::Value = serde_json::from_slice(&auth_a).unwrap();
    assert_eq!(auth_a_json["owner"], false);
    assert_eq!(
        auth_a_json["scopeGrant"],
        serde_json::json!({ "projectId": "proj-a" })
    );

    // Same member refused on project B:
    let err_b = run_feature(
        &gw_proj_a,
        make_member_envelope(
            "plugin/query",
            "req-proj-b",
            serde_json::json!({
                "pluginId": "instabox",
                "scope": "project",
                "target": {
                    "workspaceId": fixture.workspace_id.0,
                    "machineId": fixture.machine_id.0,
                    "projectId": "proj-b"
                },
                "query": "status"
            }),
        ),
    )
    .await
    .expect_err("member must be refused on unshared project B");
    assert_eq!(err_b.kind, PortErrorKind::Forbidden);

    // Same member refused on machine scope:
    let err_machine = run_feature(
        &gw_proj_a,
        make_member_envelope(
            "plugin/query",
            "req-machine",
            serde_json::json!({
                "pluginId": "instabox",
                "scope": "machine",
                "target": {
                    "workspaceId": fixture.workspace_id.0,
                    "machineId": fixture.machine_id.0
                },
                "query": "status"
            }),
        ),
    )
    .await
    .expect_err("member must be refused on machine scope");
    assert_eq!(err_machine.kind, PortErrorKind::Forbidden);

    // Same member refused on plugin/control:
    let err_ctrl = run_feature(
        &gw_proj_a,
        make_member_envelope(
            "plugin/control",
            "req-ctrl",
            serde_json::json!({
                "action": "enable",
                "pluginId": "instabox"
            }),
        ),
    )
    .await
    .expect_err("member must be refused on plugin/control");
    assert_eq!(err_ctrl.kind, PortErrorKind::Forbidden);

    // Another machine-write method is still refused for the member:
    let err_other_write = run_feature(
        &gw_proj_a,
        make_member_envelope(
            "code-collab/save-text",
            "req-save-text",
            serde_json::json!({ "path": "a.txt", "content": "x" }),
        ),
    )
    .await
    .expect_err("other MACHINE_WRITE methods must still be refused for member");
    assert_eq!(err_other_write.kind, PortErrorKind::Forbidden);

    // 2. Member with nothing shared is refused everywhere (including project A and plugin/catalog):
    let gw_none = build_member_gateway(make_policy_reply(1, false, vec![]));
    for (method, req_id, params) in [
        (
            "plugin/query",
            "req-none-a",
            serde_json::json!({
                "pluginId": "instabox",
                "scope": "project",
                "target": {
                    "workspaceId": fixture.workspace_id.0,
                    "machineId": fixture.machine_id.0,
                    "projectId": "proj-a"
                },
                "query": "status"
            }),
        ),
        ("plugin/catalog", "req-none-cat", serde_json::json!({})),
        (
            "plugin/control",
            "req-none-ctrl",
            serde_json::json!({ "action": "enable", "pluginId": "instabox" }),
        ),
    ] {
        let err = run_feature(&gw_none, make_member_envelope(method, req_id, params))
            .await
            .expect_err("member with nothing shared must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }
}

#[test]
fn ledger_trust_allows_unknown_ahead_or_before_anchor_positions_and_refuses_conflicts() {
    let fixture = trust_fixture();
    let (trust, snapshots) = make_trust(&fixture);

    // 1. Exact known position matches.
    assert!(
        trust
            .verify_ledger_position(
                &fixture.workspace_id,
                fixture.ledger.position(),
                &fixture.ledger.head(),
            )
            .expect("match")
    );

    // 2. Position ahead of our local tip (Unknown/Behind) must proceed, not be refused.
    let ahead_pos = fixture.ledger.position() + 1;
    assert!(
        trust
            .verify_ledger_position(&fixture.workspace_id, ahead_pos, &[0xAB; 32])
            .expect("ahead position must not be refused as conflict")
    );

    // 3. Conflicting head at a known position must be refused.
    let mut bad_head = fixture.ledger.head();
    bad_head[0] ^= 0xFF;
    assert!(
        !trust
            .verify_ledger_position(&fixture.workspace_id, fixture.ledger.position(), &bad_head)
            .expect("conflict must return false")
    );

    // 4. Position before a checkpoint anchor (Unknown/BeforeAnchor) must proceed.
    let retained = fixture
        .ledger
        .export_retained_state(None)
        .expect("export retained");
    let decoded = loro_e2ee_core::protocol::ledger::state_v7::decode_retained_state_v7(
        &retained.bytes,
        &loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation {
            genesis: fixture.ledger.genesis(),
            position: fixture.ledger.position(),
            head: fixture.ledger.head(),
            state_digest: Some(retained.state_digest),
            supported_capabilities: None,
        },
        None,
        &ProtocolProfile::lody_v1(),
    )
    .expect("decode retained");
    let anchored = LedgerView::from_snapshot_tables(
        decoded.tables,
        loro_e2ee_core::protocol::ledger::state_v7::RetainedVerificationSource::CheckpointJoin {
            anchor_position: fixture.ledger.position(),
            anchor_head: fixture.ledger.head(),
            anchor_state_digest: retained.state_digest,
        },
        fixture.ledger.position(),
        vec![fixture.ledger.head()],
        decoded.epoch_publications,
        &ProtocolProfile::lody_v1(),
    )
    .expect("anchored view");
    assert!(
        anchored.position() >= 2,
        "fixture ledger must have at least 2 records after genesis"
    );
    snapshots.set(
        fixture.workspace_id.clone(),
        VerifiedLedgerSnapshot {
            ledger: anchored,
            lifecycle: VerifiedWorkspaceLifecycle::Ready,
        },
    );
    assert!(
        trust
            .verify_ledger_position(&fixture.workspace_id, 1, &[0xCD; 32])
            .expect("position before checkpoint anchor must not be refused")
    );
}
