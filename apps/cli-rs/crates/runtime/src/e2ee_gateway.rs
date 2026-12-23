#[path = "e2ee_realtime_journal.rs"]
pub mod e2ee_realtime_journal;
#[path = "e2ee_trust.rs"]
pub mod e2ee_trust;

pub use e2ee_realtime_journal::{
    InMemoryRealtimeJournalStore, REALTIME_CLOCK_SKEW_LIMIT_MS, RealtimeClaimPermit,
    RealtimeClaimResult, RealtimeJournal, RealtimeJournalRecord, RealtimeJournalRequest,
    RealtimeJournalState, RealtimeJournalStorePort, RealtimeRequestKey,
};
pub use e2ee_trust::{
    ContinuationClaimInput, ContinuationProvenancePort, ContinuationSourceTurn, HumanExecutionRoot,
    InMemoryMemberDerivationQuotaStore, LedgerE2eeWorkspaceTrust, MachineExecutionIntentAuthority,
    MachineExecutionIntentPort, MachineKeyProvider, MachineSharingReadPort, MemberDerivationQuota,
    MemberDerivationQuotaStorePort, MemberDerivationReservation, MemberDerivationRootKey,
    VerifiedLedgerSnapshot, VerifiedLedgerSnapshotSource, VerifiedWorkspaceLifecycle,
    account_id_from_ledger_user_id, ledger_user_id_from_account_id,
};

use crate::sorbet_bridge::{
    DaemonStoreMirrorSink, execute_sorbet_control_command, unseal_sorbet_rpc_secrets,
    validate_sorbet_config_in_flock,
};
use async_trait::async_trait;
use lody_agent::SorbetControlPort;
use lody_app::{ErrorCode, RemoteE2eeRpcEnvelope};
use lody_core::e2ee::extract_head_without_inline;
use lody_core::{
    E2eeFeatureTarget, E2eeRpcLane, E2eeRpcPolicy, E2eeRpcScope, ExecutionIntentSubject,
    ExecutionIntentV2, IntentKind, MachineExecutionAllowReason, MachineExecutionDecision,
    MachineExecutionDenialReason, MachineSharingAudience, MachineSharingCacheStats,
    MachineSharingHead, MachineSharingHostState, MachineSharingPin, MachineSharingPolicyBody,
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4, OriginalFetchPlan,
    authorize_remote_e2ee_rpc, canonical_intent_digest, e2ee_feature_target, e2ee_rpc_policy,
    is_code_collab_v3_e2ee_method, is_e2ee_local_only_method, open_machine_sharing_frame_v1,
};
use lody_ports::{
    ClockPort, DataPlaneSyncPort, EnginePort, LocalProjectId, MachineId, PortError, PortErrorKind,
    PortResult, ProfileId, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::P384_PUBLIC_KEY_BYTES;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use zeroize::Zeroizing;

#[path = "e2ee_gateway_dispatch.rs"]
pub mod e2ee_gateway_dispatch;

pub use e2ee_gateway_dispatch::{DaemonE2eeBusinessRpcExecutor, E2eeLocalProjectControlPort};

impl crate::DaemonRuntime {
    pub async fn execute_remote_e2ee_rpc_async(
        &self,
        request: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let _hold = self
            .tonbo_hold
            .enter_work(format!("e2ee-rpc:{}", request.method));
        self.e2ee_gateway.authorize_and_execute_async(request).await
    }
}

/// Verified workspace-level E2EE cryptographic trust anchor sourced from the ledger.
#[derive(Debug, Clone)]
pub struct E2eeWorkspaceTrustState {
    pub workspace_id: WorkspaceId,
    pub genesis: [u8; 32],
    pub owner_membership_id: String,
    pub generation: String,
    pub protocol_profile: ProtocolProfile,
}

/// Verified device entry from the workspace E2EE ledger.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E2eeLedgerDeviceRecord {
    pub device_id: [u8; 32],
    pub membership_id: String,
    pub user_id: UserId,
    pub is_owner: bool,
    pub is_recovery: bool,
    pub revoked: bool,
    pub signing_public_key: Vec<u8>,
}

/// Port supplying verified E2EE ledger trust state, `rpc-secret` v2 seeds, and
/// `MachineSharingV4` policy head/version reads to the daemon gateway.
#[async_trait]
pub trait E2eeWorkspaceTrustPort: Send + Sync {
    /// Returns the verified E2EE trust state for `workspace_id`, or `None` if unconfigured.
    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>>;

    /// Resolves a device record from the workspace's verified ledger.
    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>>;

    /// Returns the 32-byte lowercase hex transport public key (`requesterDevice` in TS)
    /// for an active ledger device when available.
    fn resolve_device_transport_key_hex(
        &self,
        _workspace_id: &WorkspaceId,
        _device_id: &[u8; 32],
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    /// Verifies that `(ledger_position, ledger_head)` matches a verified entry in the
    /// workspace ledger and is not stale/forged/out-of-range.
    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool>;

    /// Returns the local machine's active device identifier from the verified ledger.
    fn local_machine_device_id(&self, _workspace_id: &WorkspaceId) -> PortResult<Option<[u8; 32]>> {
        Ok(None)
    }

    /// Looks up the daemon's 32-byte X-Wing seed for `key_id`, wrapped in `Zeroizing`.
    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>>;

    /// Looks up the 32-byte workspace epoch key for `(workspace_id, epoch)`, wrapped in `Zeroizing`.
    fn workspace_epoch_key(
        &self,
        _workspace_id: &WorkspaceId,
        _epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(None)
    }

    /// Fetches the current `MachineSharingReadHeadReply` for `scope`.
    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply>;

    /// Fetches a specific `MachineSharingV4` policy version for `scope` and `revision`.
    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4>;

    /// Returns the controller's latest authenticated server wall-clock epoch ms, if observed.
    fn authenticated_wall_clock_ms(&self) -> Option<u64> {
        None
    }

    /// Signs a machine-authored `ExecutionIntentV2` (`IntentKind::MachineDerived`) at the live
    /// verified ledger tip using this machine's P-384 signing key. Fails closed by default.
    fn sign_machine_input(
        &self,
        _workspace_id: &WorkspaceId,
        _target_machine_id: &MachineId,
        _session_id: &str,
        _user_turn_id: &str,
        _content_digest: [u8; 32],
    ) -> PortResult<String> {
        Err(PortError::machine_signing_unavailable(
            "e2ee_signature_unavailable",
        ))
    }
}

struct EffectiveGatewayClock<'a> {
    inner: &'a dyn ClockPort,
    server_ms: Option<u64>,
}

impl ClockPort for EffectiveGatewayClock<'_> {
    fn now_epoch_ms(&self) -> lody_ports::EpochMs {
        let local = self.inner.now_epoch_ms().as_u64();
        lody_ports::EpochMs(local.max(self.server_ms.unwrap_or(0)))
    }

    fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
        self.inner.now_monotonic_ms()
    }

    fn now_iso_utc(&self) -> String {
        self.inner.now_iso_utc()
    }
}

/// Fail-closed default [`E2eeWorkspaceTrustPort`] when no E2EE trust store is wired.
#[derive(Debug, Default)]
pub struct UnavailableE2eeWorkspaceTrust;

#[async_trait]
impl E2eeWorkspaceTrustPort for UnavailableE2eeWorkspaceTrust {
    fn workspace_trust(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
        Ok(None)
    }

    fn resolve_device(
        &self,
        _workspace_id: &WorkspaceId,
        _device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
        Ok(None)
    }

    fn verify_ledger_position(
        &self,
        _workspace_id: &WorkspaceId,
        _ledger_position: u64,
        _ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        Ok(false)
    }

    fn rpc_secret_seed_for_key(
        &self,
        _workspace_id: &WorkspaceId,
        _key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(None)
    }

    async fn read_machine_sharing_head(
        &self,
        _scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        Err(PortError::capability_unavailable("e2eeMachineSharing"))
    }

    async fn read_machine_sharing_version(
        &self,
        _scope: &MachineSharingScope,
        _revision: u64,
    ) -> PortResult<MachineSharingV4> {
        Err(PortError::capability_unavailable("e2eeMachineSharing"))
    }
}

type RpcSecretSeedMap = BTreeMap<(WorkspaceId, String), Zeroizing<[u8; 32]>>;
type EpochKeyMap = BTreeMap<(WorkspaceId, u32), Zeroizing<[u8; 32]>>;
type LocalSigningKeyMap = BTreeMap<WorkspaceId, (Zeroizing<[u8; 48]>, u64, [u8; 32])>;

/// In-memory [`E2eeWorkspaceTrustPort`] backed by verified E2EE ledger entries,
/// X-Wing `rpc-secret` v2 seeds, workspace epoch keys, and `MachineSharingV4` policy records.
#[derive(Default)]
pub struct InMemoryE2eeWorkspaceTrust {
    workspaces: RwLock<BTreeMap<WorkspaceId, E2eeWorkspaceTrustState>>,
    devices: RwLock<BTreeMap<(WorkspaceId, [u8; 32]), E2eeLedgerDeviceRecord>>,
    local_device_ids: RwLock<BTreeMap<WorkspaceId, [u8; 32]>>,
    local_signing_keys: RwLock<LocalSigningKeyMap>,
    ledger_heads: RwLock<BTreeMap<(WorkspaceId, u64), [u8; 32]>>,
    rpc_secret_seeds: RwLock<RpcSecretSeedMap>,
    epoch_keys: RwLock<EpochKeyMap>,
    sharing_heads: RwLock<BTreeMap<String, MachineSharingReadHeadReply>>,
    sharing_versions: RwLock<BTreeMap<(String, u64), MachineSharingV4>>,
}

impl InMemoryE2eeWorkspaceTrust {
    /// Creates an empty in-memory trust store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers or updates the verified trust anchor for a workspace.
    pub fn set_workspace_trust(&self, state: E2eeWorkspaceTrustState) {
        self.workspaces
            .write()
            .insert(state.workspace_id.clone(), state);
    }

    /// Registers or updates a ledger device entry for `workspace_id`.
    pub fn upsert_device(&self, workspace_id: WorkspaceId, record: E2eeLedgerDeviceRecord) {
        self.devices
            .write()
            .insert((workspace_id, record.device_id), record);
    }

    /// Registers or updates the local machine's active device identifier for `workspace_id`.
    pub fn set_local_machine_device_id(&self, workspace_id: WorkspaceId, device_id: [u8; 32]) {
        self.local_device_ids
            .write()
            .insert(workspace_id, device_id);
    }

    /// Registers the local machine's P-384 private scalar and current ledger tip for
    /// `ExecutionIntentV2` machine-input signing in tests.
    pub fn set_local_machine_signing_key(
        &self,
        workspace_id: WorkspaceId,
        p384_scalar: [u8; 48],
        ledger_position: u64,
        ledger_head: [u8; 32],
    ) {
        self.local_signing_keys.write().insert(
            workspace_id,
            (Zeroizing::new(p384_scalar), ledger_position, ledger_head),
        );
    }

    /// Records a verified ledger position and record hash for `workspace_id`.
    pub fn insert_ledger_head(&self, workspace_id: WorkspaceId, position: u64, head: [u8; 32]) {
        self.ledger_heads
            .write()
            .insert((workspace_id, position), head);
    }

    /// Registers a `rpc-secret` v2 X-Wing 32-byte seed under `(workspace_id, key_id)`.
    pub fn insert_rpc_secret_seed(
        &self,
        workspace_id: WorkspaceId,
        key_id: String,
        seed: Zeroizing<[u8; 32]>,
    ) {
        self.rpc_secret_seeds
            .write()
            .insert((workspace_id, key_id), seed);
    }

    /// Registers a 32-byte workspace epoch key under `(workspace_id, epoch)` for `content-v1`
    /// machine-sharing decryption.
    pub fn insert_epoch_key(
        &self,
        workspace_id: WorkspaceId,
        epoch: u32,
        epoch_key: Zeroizing<[u8; 32]>,
    ) {
        self.epoch_keys
            .write()
            .insert((workspace_id, epoch), epoch_key);
    }

    /// Publishes a `MachineSharingReadHeadReply` for `scope`.
    pub fn set_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
        reply: MachineSharingReadHeadReply,
    ) -> PortResult<()> {
        let key = scope.resource_key()?;
        self.sharing_heads.write().insert(key, reply);
        Ok(())
    }

    /// Publishes a `MachineSharingV4` policy version for `scope` and `version.revision`.
    pub fn insert_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        version: MachineSharingV4,
    ) -> PortResult<()> {
        let key = scope.resource_key()?;
        let rev = version.revision;
        self.sharing_versions.write().insert((key, rev), version);
        Ok(())
    }
}

#[async_trait]
impl E2eeWorkspaceTrustPort for InMemoryE2eeWorkspaceTrust {
    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
        Ok(self.workspaces.read().get(workspace_id).cloned())
    }

    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
        Ok(self
            .devices
            .read()
            .get(&(workspace_id.clone(), *device_id))
            .cloned())
    }

    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        Ok(self
            .ledger_heads
            .read()
            .get(&(workspace_id.clone(), ledger_position))
            .is_some_and(|expected| expected == ledger_head))
    }

    fn local_machine_device_id(&self, workspace_id: &WorkspaceId) -> PortResult<Option<[u8; 32]>> {
        Ok(self.local_device_ids.read().get(workspace_id).copied())
    }

    fn sign_machine_input(
        &self,
        workspace_id: &WorkspaceId,
        target_machine_id: &MachineId,
        session_id: &str,
        user_turn_id: &str,
        content_digest: [u8; 32],
    ) -> PortResult<String> {
        let state = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| PortError::machine_signing_unavailable("e2ee_signature_unavailable"))?;
        let device_id = self
            .local_device_ids
            .read()
            .get(workspace_id)
            .copied()
            .ok_or_else(|| PortError::machine_signing_unavailable("e2ee_signature_unavailable"))?;
        let device = self
            .devices
            .read()
            .get(&(workspace_id.clone(), device_id))
            .cloned()
            .filter(|d| !d.revoked && !d.is_recovery)
            .ok_or_else(|| PortError::machine_signing_unavailable("e2ee_signature_unavailable"))?;
        let (scalar, ledger_position, ledger_head) = self
            .local_signing_keys
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| PortError::machine_signing_unavailable("e2ee_signature_unavailable"))?;
        let subject = ExecutionIntentSubject {
            kind: IntentKind::MachineDerived,
            genesis: state.genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id: target_machine_id.0.clone(),
            scope: session_id.to_owned(),
            message_id: user_turn_id.to_owned(),
            content_digest,
            ledger_position,
            ledger_head,
        };
        let signature = subject.sign_with_p384_scalar(&scalar)?;
        let record = ExecutionIntentV2::new(
            IntentKind::MachineDerived,
            device_id,
            ledger_position,
            ledger_head,
            signature,
        );
        record.verify(&device.signing_public_key, &subject)?;
        record.encode_base64url()
    }

    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(self
            .rpc_secret_seeds
            .read()
            .get(&(workspace_id.clone(), key_id.to_string()))
            .cloned())
    }

    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        Ok(self
            .epoch_keys
            .read()
            .get(&(workspace_id.clone(), epoch))
            .cloned())
    }

    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        let key = scope.resource_key()?;
        Ok(self
            .sharing_heads
            .read()
            .get(&key)
            .cloned()
            .unwrap_or(MachineSharingReadHeadReply::Absent))
    }

    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        let key = scope.resource_key()?;
        self.sharing_versions
            .read()
            .get(&(key, revision))
            .cloned()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("machine sharing version {revision} not found"),
                )
            })
    }
}

/// The authenticated body format is determined by the transport, never by a JSON field.
/// Only a fully bound feature page may rely on the device signature in place of an intent.
pub enum JournaledRpc {
    Direct(RemoteE2eeRpcEnvelope),
    Feature(RemoteE2eeRpcEnvelope),
}

impl From<RemoteE2eeRpcEnvelope> for JournaledRpc {
    fn from(request: RemoteE2eeRpcEnvelope) -> Self {
        Self::Direct(request)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RpcAdmission {
    Direct,
    JournaledDirect,
    FeatureRead,
    JournaledFeature,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CodeCollabV3Admission {
    workspace_id: WorkspaceId,
    genesis: [u8; 32],
    generation: String,
    owner_membership_id: String,
    device: E2eeLedgerDeviceRecord,
}

#[derive(Clone)]
struct GatewayTrustRef(Arc<dyn E2eeWorkspaceTrustPort>);

impl std::fmt::Debug for GatewayTrustRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GatewayTrustRef(..)")
    }
}

/// Verified identity and policy context produced by [`E2eeRemoteRpcGateway`].
#[derive(Debug, Clone)]
pub struct AuthorizedRemoteE2eeRequest {
    code_collab_v3: Option<Box<CodeCollabV3Admission>>,
    pub request_id: String,
    pub requester_transport_key_hex: String,
    fork_trust: Option<GatewayTrustRef>,
    pub principal: VerifiedPrincipal,
    pub policy: E2eeRpcPolicy,
    pub target: E2eeFeatureTarget,
    pub caller_is_owner: bool,
    pub sharing_reason: MachineExecutionAllowReason,
    pub sorbet_config_id: Option<String>,
    pub plugin_scope_grant: Option<Value>,
}

impl AuthorizedRemoteE2eeRequest {
    pub(crate) fn trust_port(&self) -> Option<&Arc<dyn E2eeWorkspaceTrustPort>> {
        self.fork_trust.as_ref().map(|r| &r.0)
    }
}

/// Executes a business RPC after the gateway has authenticated the device and applied policy.
/// Implementations must use the supplied verified principal and workspace as the authority
/// context; request parameters are data only.
#[async_trait]
pub trait E2eeBusinessRpcExecutor: Send + Sync {
    /// Executes an admitted method with its original parameters, excluding the separately
    /// authenticated execution-intent envelope fields.
    async fn execute(
        &self,
        principal: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value>;

    /// Executes an admitted method with full gateway authorization context (including owner vs
    /// session-read distinction). Defaults to [`Self::execute`].
    async fn execute_authorized(
        &self,
        authorized: &AuthorizedRemoteE2eeRequest,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Value> {
        self.execute(&authorized.principal, workspace_id, method, params)
            .await
    }
}

fn decode_hex_32(raw: &str, field: &str) -> PortResult<[u8; 32]> {
    let trimmed = raw.trim();
    if trimmed.len() != 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 64 lowercase hex characters"),
        ));
    }
    let decoded = hex::decode(trimmed).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {field} hex: {err}"),
        )
    })?;
    decoded.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} length mismatch"),
        )
    })
}

fn session_read_grant_allows(
    policy: &MachineSharingPolicyBody,
    session_id: &SessionId,
    user_id: &UserId,
) -> bool {
    policy.sessions.iter().any(|grant| {
        &grant.session_id == session_id
            && match &grant.audience {
                MachineSharingAudience::Team => true,
                MachineSharingAudience::Member { user_id: granted } => granted == user_id,
            }
    })
}

const REPLAY_CACHE_CAPACITY: usize = 4096;

#[derive(Default)]
struct SignedRequestReplayCache {
    order: VecDeque<(WorkspaceId, [u8; 32], String)>,
    seen: HashSet<(WorkspaceId, [u8; 32], String)>,
}

impl SignedRequestReplayCache {
    fn record_or_reject(
        &mut self,
        workspace_id: &WorkspaceId,
        signer_device_id: [u8; 32],
        request_id: &str,
    ) -> PortResult<()> {
        let key = (
            workspace_id.clone(),
            signer_device_id,
            request_id.to_string(),
        );
        if self.seen.contains(&key) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("duplicate signed request_id '{request_id}' rejected"),
            ));
        }
        while self.order.len() >= REPLAY_CACHE_CAPACITY {
            if let Some(evicted) = self.order.pop_front() {
                self.seen.remove(&evicted);
            }
        }
        self.seen.insert(key.clone());
        self.order.push_back(key);
        Ok(())
    }
}

/// Unified daemon-side E2EE remote RPC authorization & `rpc-secret v2` gateway.
struct ResolvedEncryptedPreviewDevice {
    trust: Arc<dyn E2eeWorkspaceTrustPort>,
    trust_state: E2eeWorkspaceTrustState,
    device: E2eeLedgerDeviceRecord,
}

pub struct E2eeRemoteRpcGateway {
    machine_id: MachineId,
    clock: Arc<dyn ClockPort>,
    engine: Arc<dyn EnginePort>,
    data_plane: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    trust: Arc<RwLock<Arc<dyn E2eeWorkspaceTrustPort>>>,
    sorbet_control: Arc<RwLock<Arc<dyn SorbetControlPort>>>,
    store_mirror_sink: Arc<DaemonStoreMirrorSink>,
    machine_sharing: Mutex<MachineSharingHostState>,
    signed_replay_cache: Mutex<SignedRequestReplayCache>,
    e2ee_remote_control_enabled: AtomicBool,
    realtime_journal: RwLock<Option<Arc<RealtimeJournal>>>,
    member_derivation_quota: RwLock<Option<Arc<MemberDerivationQuota>>>,
    business_rpc_executor: RwLock<Option<Weak<dyn E2eeBusinessRpcExecutor>>>,
}

impl E2eeRemoteRpcGateway {
    /// Creates a new `E2eeRemoteRpcGateway` bound to the daemon's ports.
    pub fn new(
        machine_id: MachineId,
        clock: Arc<dyn ClockPort>,
        engine: Arc<dyn EnginePort>,
        data_plane: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
        trust: Arc<dyn E2eeWorkspaceTrustPort>,
        sorbet_control: Arc<dyn SorbetControlPort>,
        store_mirror_sink: Arc<DaemonStoreMirrorSink>,
    ) -> Self {
        Self {
            machine_id,
            clock,
            engine,
            data_plane,
            trust: Arc::new(RwLock::new(trust)),
            sorbet_control: Arc::new(RwLock::new(sorbet_control)),
            store_mirror_sink,
            machine_sharing: Mutex::new(MachineSharingHostState::new()),
            signed_replay_cache: Mutex::new(SignedRequestReplayCache::default()),
            e2ee_remote_control_enabled: AtomicBool::new(true),
            realtime_journal: RwLock::new(None),
            member_derivation_quota: RwLock::new(None),
            business_rpc_executor: RwLock::new(None),
        }
    }

    /// Binds the optional business RPC executor used after E2EE authorization.
    pub fn set_business_rpc_executor(&self, executor: Arc<dyn E2eeBusinessRpcExecutor>) {
        *self.business_rpc_executor.write() = Some(Arc::downgrade(&executor));
    }

    /// Returns whether a live business RPC executor is currently attached to this gateway.
    pub fn has_business_rpc_executor(&self) -> bool {
        self.business_rpc_executor
            .read()
            .as_ref()
            .and_then(Weak::upgrade)
            .is_some()
    }

    /// Replaces the active [`E2eeWorkspaceTrustPort`] implementation.
    pub fn set_trust_port(&self, trust: Arc<dyn E2eeWorkspaceTrustPort>) {
        *self.trust.write() = trust;
        self.invalidate_machine_sharing_cache();
    }

    /// Replaces the active [`SorbetControlPort`] implementation.
    pub fn set_sorbet_control(&self, sorbet: Arc<dyn SorbetControlPort>) {
        *self.sorbet_control.write() = sorbet;
    }

    /// Returns the active [`SorbetControlPort`] handle.
    pub fn sorbet_control(&self) -> Arc<dyn SorbetControlPort> {
        Arc::clone(&self.sorbet_control.read())
    }

    /// Binds the exact-once [`RealtimeJournal`] shared across remote E2EE transports.
    pub fn set_realtime_journal(&self, journal: Arc<RealtimeJournal>) {
        *self.realtime_journal.write() = Some(journal);
    }

    /// Returns the bound [`RealtimeJournal`], if configured.
    pub fn realtime_journal(&self) -> Option<Arc<RealtimeJournal>> {
        self.realtime_journal.read().as_ref().map(Arc::clone)
    }

    /// Binds the durable [`MemberDerivationQuota`] controller for shared-member runs.
    pub fn set_member_derivation_quota(&self, quota: Arc<MemberDerivationQuota>) {
        *self.member_derivation_quota.write() = Some(quota);
    }

    /// Returns the bound [`MemberDerivationQuota`] controller, if configured.
    pub fn member_derivation_quota(&self) -> Option<Arc<MemberDerivationQuota>> {
        self.member_derivation_quota.read().as_ref().map(Arc::clone)
    }

    /// Returns the active verified E2EE trust port.
    pub(crate) fn trust_port(&self) -> Arc<dyn E2eeWorkspaceTrustPort> {
        Arc::clone(&self.trust.read())
    }

    /// Authorizes whether `device` (resolved from verified ledger) may sign schedule declarations
    /// targeting this machine (and optional `local_project_id`).
    pub(crate) async fn authorize_schedule_signer(
        &self,
        workspace_id: &WorkspaceId,
        trust_state: &E2eeWorkspaceTrustState,
        device: &E2eeLedgerDeviceRecord,
        local_project_id: Option<&LocalProjectId>,
    ) -> PortResult<MachineExecutionAllowReason> {
        if device.revoked || device.is_recovery {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "revoked or recovery device cannot authorize schedules",
            ));
        }
        if device.is_owner {
            if device.membership_id != trust_state.owner_membership_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "owner device membership mismatch",
                ));
            }
            return Ok(MachineExecutionAllowReason::Owner);
        }
        let trust = self.trust_port();
        let target = match local_project_id {
            Some(project_id) => E2eeFeatureTarget::Project {
                local_project_id: project_id.0.clone(),
            },
            None => E2eeFeatureTarget::Machine,
        };
        let policy = if local_project_id.is_some() {
            e2ee_rpc_policy("local-project/control")
        } else {
            e2ee_rpc_policy("machine/agent-config")
        }
        .ok_or_else(|| {
            PortError::new(PortErrorKind::Internal, "missing schedule sharing policy")
        })?;
        let ms_scope = MachineSharingScope {
            workspace_id: workspace_id.clone(),
            genesis_hash: hex::encode(trust_state.genesis),
            machine_id: self.machine_id.clone(),
            owner_membership_id: trust_state.owner_membership_id.clone(),
            generation: trust_state.generation.clone(),
        };
        let effective_clock = EffectiveGatewayClock {
            inner: self.clock.as_ref(),
            server_ms: trust.authenticated_wall_clock_ms(),
        };
        self.evaluate_machine_sharing_for_project(
            &trust,
            trust_state,
            device,
            policy,
            &target,
            workspace_id,
            local_project_id.cloned(),
            &ms_scope,
            &effective_clock,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn evaluate_machine_sharing_for_project(
        &self,
        trust: &Arc<dyn E2eeWorkspaceTrustPort>,
        trust_state: &E2eeWorkspaceTrustState,
        device: &E2eeLedgerDeviceRecord,
        policy: E2eeRpcPolicy,
        target: &E2eeFeatureTarget,
        workspace_id: &WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        ms_scope: &MachineSharingScope,
        effective_clock: &EffectiveGatewayClock<'_>,
    ) -> PortResult<MachineExecutionAllowReason> {
        let cached_decision = {
            let host = self.machine_sharing.lock();
            host.authorize_from_cache(
                effective_clock,
                ms_scope,
                &device.membership_id,
                local_project_id.as_ref(),
                None,
            )?
        };

        let mut latest_verified_policy: Option<MachineSharingPolicyBody> = None;
        let final_decision = match cached_decision {
            MachineExecutionDecision::Allowed { reason } => {
                MachineExecutionDecision::Allowed { reason }
            }
            MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable,
            } => {
                let fence = {
                    let host = self.machine_sharing.lock();
                    host.begin_read(effective_clock)?
                };
                let reply = trust.read_machine_sharing_head(ms_scope).await?;
                let plan = {
                    let mut host = self.machine_sharing.lock();
                    host.plan_read_from_head(ms_scope, &reply)?
                };
                if let Some(plan) = plan {
                    let original = match plan {
                        OriginalFetchPlan::UsePinnedOriginal(orig)
                        | OriginalFetchPlan::UseInlineOriginal(orig) => orig,
                        OriginalFetchPlan::FetchVersion { revision } => {
                            trust
                                .read_machine_sharing_version(ms_scope, revision)
                                .await?
                        }
                    };
                    let _digest = original.validate()?;
                    let frame_bytes = hex::decode(&original.frame_hex).map_err(|err| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("invalid machine sharing frame_hex: {err}"),
                        )
                    })?;
                    let (_env, verified_policy, _signer_id) = open_machine_sharing_frame_v1(
                        ms_scope,
                        &frame_bytes,
                        |_epoch, signer_id| {
                            let Some(signer_rec) = trust.resolve_device(workspace_id, signer_id)?
                            else {
                                return Err(PortError::new(
                                    PortErrorKind::Forbidden,
                                    "machine sharing policy signer device not found in ledger",
                                ));
                            };
                            if signer_rec.is_recovery
                                || signer_rec.revoked
                                || !signer_rec.is_owner
                                || signer_rec.membership_id != trust_state.owner_membership_id
                            {
                                return Err(PortError::new(
                                    PortErrorKind::Forbidden,
                                    "machine sharing policy signer is ineligible",
                                ));
                            }
                            signer_rec.signing_public_key.try_into().map_err(|_| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    format!(
                                        "machine sharing signer P-384 key must be {P384_PUBLIC_KEY_BYTES} bytes"
                                    ),
                                )
                            })
                        },
                        |epoch| trust.workspace_epoch_key(workspace_id, epoch),
                        &trust_state.protocol_profile,
                    )?;
                    let head: MachineSharingHead = extract_head_without_inline(&reply)?
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                "missing machine sharing head after plan",
                            )
                        })?;
                    latest_verified_policy = Some(verified_policy.clone());
                    {
                        let mut host = self.machine_sharing.lock();
                        host.commit_verified_read(
                            effective_clock,
                            fence,
                            &head,
                            original,
                            verified_policy,
                        )?;
                    }
                }
                let host = self.machine_sharing.lock();
                host.authorize_from_cache(
                    effective_clock,
                    ms_scope,
                    &device.membership_id,
                    local_project_id.as_ref(),
                    None,
                )?
            }
            denied => denied,
        };

        match final_decision {
            MachineExecutionDecision::Allowed { reason } => Ok(reason),
            MachineExecutionDecision::Denied { reason } => {
                if policy.scope == E2eeRpcScope::SessionRead
                    && let E2eeFeatureTarget::SessionRead { session_id } = target
                    && matches!(
                        reason,
                        MachineExecutionDenialReason::MachineNotShared
                            | MachineExecutionDenialReason::ProjectNotShared
                    )
                {
                    let verified_policy = match latest_verified_policy {
                        Some(policy_body) => Some(policy_body),
                        None => self
                            .machine_sharing
                            .lock()
                            .cached_policy(effective_clock, ms_scope)?,
                    };
                    if let Some(ref verified) = verified_policy
                        && session_read_grant_allows(
                            verified,
                            &SessionId(session_id.clone()),
                            &device.user_id,
                        )
                    {
                        return Ok(MachineExecutionAllowReason::Team);
                    }
                }
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("machine sharing denied remote E2EE RPC: {reason:?}"),
                ))
            }
        }
    }

    pub(crate) fn has_verified_workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
        genesis_hash_hex: &str,
    ) -> bool {
        let trust = Arc::clone(&self.trust.read());
        matches!(
            trust.workspace_trust(workspace_id),
            Ok(Some(state)) if hex::encode(state.genesis) == genesis_hash_hex
        )
    }

    pub(crate) fn resolve_verified_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> Option<E2eeLedgerDeviceRecord> {
        let trust = Arc::clone(&self.trust.read());
        match trust.resolve_device(workspace_id, device_id) {
            Ok(Some(dev)) if !dev.revoked && !dev.is_recovery => Some(dev),
            _ => None,
        }
    }

    /// Configures whether the daemon advertises `e2eeRemoteControl` capability.
    pub fn set_remote_control_enabled(&self, enabled: bool) {
        self.e2ee_remote_control_enabled
            .store(enabled, Ordering::SeqCst);
    }

    /// Returns whether the daemon currently allows remote-control E2EE RPC methods.
    pub fn is_remote_control_enabled(&self) -> bool {
        self.e2ee_remote_control_enabled.load(Ordering::SeqCst)
    }

    /// Loads a persisted high-water [`MachineSharingPin`] into the host state machine.
    pub fn load_machine_sharing_pin(&self, pin: MachineSharingPin) -> PortResult<()> {
        self.machine_sharing.lock().load_persisted_pin(pin)
    }

    /// Returns the retained high-water [`MachineSharingPin`] for `scope`.
    pub fn machine_sharing_pin(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<Option<MachineSharingPin>> {
        Ok(self.machine_sharing.lock().pin(scope)?.cloned())
    }

    /// Returns distinct pinned `MachineSharingV4` generations for this machine.
    pub fn pinned_machine_sharing_generations(&self) -> BTreeSet<String> {
        self.machine_sharing
            .lock()
            .pinned_generations(&self.machine_id)
    }

    /// Observes passive RAM cache statistics without reading a clock.
    pub fn inspect_machine_sharing_cache(&self) -> MachineSharingCacheStats {
        self.machine_sharing.lock().inspect_cache(&self.machine_id)
    }

    /// Invalidates all RAM-only `MachineSharingV4` caches and advances the read fence.
    pub fn invalidate_machine_sharing_cache(&self) {
        self.machine_sharing.lock().invalidate();
    }

    /// Stops the `MachineSharingV4` host state, clearing RAM caches and blocking further reads.
    pub fn stop_machine_sharing(&self) {
        self.machine_sharing.lock().stop();
    }

    pub(crate) fn workspace_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        self.engine.read_workspace_security_mode(workspace_id)
    }

    fn resolve_encrypted_preview_device(
        &self,
        workspace_id: &WorkspaceId,
        device_pubkey_hex: &str,
        requester_account_id: &UserId,
    ) -> PortResult<Option<ResolvedEncryptedPreviewDevice>> {
        let Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.engine.read_workspace_security_mode(workspace_id)
        else {
            return Ok(None);
        };
        let trust = Arc::clone(&self.trust.read());
        let Some(trust_state) = trust.workspace_trust(workspace_id)? else {
            return Ok(None);
        };
        if hex::encode(trust_state.genesis) != genesis_hash {
            return Ok(None);
        }
        let Ok(device_id) = decode_hex_32(device_pubkey_hex, "devicePubkeyHex") else {
            return Ok(None);
        };
        let Some(device) = trust.resolve_device(workspace_id, &device_id)? else {
            return Ok(None);
        };
        if device.is_recovery || device.revoked || &device.user_id != requester_account_id {
            return Ok(None);
        }
        Ok(Some(ResolvedEncryptedPreviewDevice {
            trust,
            trust_state,
            device,
        }))
    }

    /// Evaluates verified ledger and cached `MachineSharingV4` authority for encrypted preview access.
    pub(crate) fn verify_encrypted_session_preview_access_cached(
        &self,
        workspace_id: &WorkspaceId,
        device_pubkey_hex: &str,
        requester_account_id: &UserId,
        session_id: &SessionId,
        local_project_id_override: Option<&LocalProjectId>,
    ) -> PortResult<Option<bool>> {
        let Some(ResolvedEncryptedPreviewDevice {
            trust,
            trust_state,
            device,
        }) = self.resolve_encrypted_preview_device(
            workspace_id,
            device_pubkey_hex,
            requester_account_id,
        )?
        else {
            return Ok(Some(false));
        };
        let ms_scope = MachineSharingScope {
            workspace_id: workspace_id.clone(),
            genesis_hash: hex::encode(trust_state.genesis),
            machine_id: self.machine_id.clone(),
            owner_membership_id: trust_state.owner_membership_id.clone(),
            generation: trust_state.generation.clone(),
        };
        let local_project_id = local_project_id_override.cloned().or_else(|| {
            self.engine
                .read_session_meta(workspace_id, session_id)
                .ok()
                .flatten()
                .and_then(|meta| meta.local_project_id)
        });
        let effective_clock = EffectiveGatewayClock {
            inner: self.clock.as_ref(),
            server_ms: trust.authenticated_wall_clock_ms(),
        };
        // A project group is open to those who may use every project in it.
        let group = self.engine.read_project_group_local_projects(
            workspace_id,
            session_id,
            &self.machine_id,
        )?;
        let mut verdict = Some(true);
        for project in std::iter::once(local_project_id.as_ref()).chain(group.iter().map(Some)) {
            let decision = self.machine_sharing.lock().authorize_from_cache(
                &effective_clock,
                &ms_scope,
                &device.membership_id,
                project,
                None,
            )?;
            match decision {
                MachineExecutionDecision::Allowed { .. } => {}
                MachineExecutionDecision::Denied {
                    reason: MachineExecutionDenialReason::PolicyUnavailable,
                } => verdict = None,
                MachineExecutionDecision::Denied { .. } => return Ok(Some(false)),
            }
        }
        Ok(verdict)
    }

    /// Evaluates full ledger and `MachineSharingV4` authority for encrypted preview access.
    pub(crate) async fn verify_encrypted_session_preview_access_async(
        &self,
        workspace_id: &WorkspaceId,
        device_pubkey_hex: &str,
        requester_account_id: &UserId,
        session_id: &SessionId,
        local_project_id_override: Option<&LocalProjectId>,
    ) -> PortResult<bool> {
        let Some(ResolvedEncryptedPreviewDevice {
            trust,
            trust_state,
            device,
        }) = self.resolve_encrypted_preview_device(
            workspace_id,
            device_pubkey_hex,
            requester_account_id,
        )?
        else {
            return Ok(false);
        };
        let Some(policy) = e2ee_rpc_policy("session/preview-create") else {
            return Ok(false);
        };
        let target = E2eeFeatureTarget::Session {
            session_id: session_id.0.clone(),
        };
        match self
            .evaluate_machine_sharing(
                &trust,
                &trust_state,
                &device,
                policy,
                &target,
                workspace_id,
                local_project_id_override,
            )
            .await
        {
            Ok(_) => Ok(true),
            Err(err) if err.kind == PortErrorKind::Forbidden => Ok(false),
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn evaluate_machine_sharing(
        &self,
        trust: &Arc<dyn E2eeWorkspaceTrustPort>,
        trust_state: &E2eeWorkspaceTrustState,
        device: &E2eeLedgerDeviceRecord,
        policy: E2eeRpcPolicy,
        target: &E2eeFeatureTarget,
        workspace_id: &WorkspaceId,
        local_project_id_override: Option<&LocalProjectId>,
    ) -> PortResult<MachineExecutionAllowReason> {
        let ms_scope = MachineSharingScope {
            workspace_id: workspace_id.clone(),
            genesis_hash: hex::encode(trust_state.genesis),
            machine_id: self.machine_id.clone(),
            owner_membership_id: trust_state.owner_membership_id.clone(),
            generation: trust_state.generation.clone(),
        };

        let local_project_id = match target {
            E2eeFeatureTarget::Project { local_project_id } => {
                Some(LocalProjectId(local_project_id.clone()))
            }
            E2eeFeatureTarget::Session { session_id }
                if device.membership_id != trust_state.owner_membership_id
                    && local_project_id_override.is_none() =>
            {
                // A failed scope lookup cannot turn project work into a team-wide grant.
                let meta = self
                    .engine
                    .read_session_meta(workspace_id, &SessionId(session_id.clone()))?
                    .filter(|meta| !meta.deleted && meta.owner_machine_id == self.machine_id)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::Forbidden, "unknown shared session target")
                    })?;
                meta.local_project_id
            }
            E2eeFeatureTarget::Session { session_id }
            | E2eeFeatureTarget::SessionRead { session_id } => {
                local_project_id_override.cloned().or_else(|| {
                    self.engine
                        .read_session_meta(workspace_id, &SessionId(session_id.clone()))
                        .ok()
                        .flatten()
                        .and_then(|meta| meta.local_project_id)
                })
            }
            E2eeFeatureTarget::Machine => None,
        };

        let effective_clock = EffectiveGatewayClock {
            inner: self.clock.as_ref(),
            server_ms: trust.authenticated_wall_clock_ms(),
        };

        // A project group is open to those who may use every project in it.
        if let E2eeFeatureTarget::Session { session_id }
        | E2eeFeatureTarget::SessionRead { session_id } = target
            && device.membership_id != trust_state.owner_membership_id
        {
            let group = self.engine.read_project_group_local_projects(
                workspace_id,
                &SessionId(session_id.clone()),
                &self.machine_id,
            )?;
            for project in group {
                self.evaluate_machine_sharing_for_project(
                    trust,
                    trust_state,
                    device,
                    policy,
                    target,
                    workspace_id,
                    Some(project),
                    &ms_scope,
                    &effective_clock,
                )
                .await?;
            }
        }

        self.evaluate_machine_sharing_for_project(
            trust,
            trust_state,
            device,
            policy,
            target,
            workspace_id,
            local_project_id,
            &ms_scope,
            &effective_clock,
        )
        .await
    }

    /// Runs the full fail-closed E2EE authorization gate (and `config_id` Flock check for
    /// `sorbet/*` methods) without dispatching the underlying command.
    pub async fn authorize_request_async(
        &self,
        request: &RemoteE2eeRpcEnvelope,
    ) -> PortResult<AuthorizedRemoteE2eeRequest> {
        self.authorize_request_with_replay_async(request, RpcAdmission::Direct)
            .await
    }

    /// Runs the fail-closed E2EE Feature RPC authorization gate for read-only feature calls
    /// (such as Code Collab v3 reads) that do not claim a `RealtimeJournal` entry.
    pub async fn authorize_feature_request_async(
        &self,
        request: &RemoteE2eeRpcEnvelope,
    ) -> PortResult<AuthorizedRemoteE2eeRequest> {
        self.authorize_request_with_replay_async(request, RpcAdmission::FeatureRead)
            .await
    }

    async fn authorize_request_with_replay_async(
        &self,
        request: &RemoteE2eeRpcEnvelope,
        admission: RpcAdmission,
    ) -> PortResult<AuthorizedRemoteE2eeRequest> {
        if request.machine_id != self.machine_id {
            return Err(PortError::with_code(
                ErrorCode::MachineIdMismatch,
                "machine_id_mismatch",
            ));
        }
        if request.request_id.trim().is_empty() || request.request_id.len() > 128 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "remote E2EE RPC request_id must be 1..=128 bytes",
            ));
        }
        if request.method.trim().is_empty() || request.method.len() > 128 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "remote E2EE RPC method must be 1..=128 bytes",
            ));
        }

        let is_journaled_dispatch =
            request.method == "session/dispatch-turn" && admission == RpcAdmission::JournaledDirect;

        // Fail-closed: reject all 10 E2eeLocalOnlyMethods and any unlisted method before touching
        // stores, except `session/dispatch-turn` on the journaled direct channel (`expiresAt = 0`).
        if !is_journaled_dispatch && is_e2ee_local_only_method(&request.method) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "method '{}' is local-only and forbidden on encrypted remote RPC",
                    request.method
                ),
            ));
        }
        if !is_journaled_dispatch && e2ee_rpc_policy(&request.method).is_none() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "method '{}' is not admitted on encrypted remote RPC",
                    request.method
                ),
            ));
        }

        let sec_mode = self
            .engine
            .read_workspace_security_mode(&request.workspace_id)?;
        let WorkspaceSecurityMode::Encrypted { genesis_hash } = sec_mode else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote E2EE RPC requires an encrypted workspace security mode",
            ));
        };

        let trust = Arc::clone(&self.trust.read());
        let Some(trust_state) = trust.workspace_trust(&request.workspace_id)? else {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "workspace E2EE trust anchor is not verified",
            ));
        };
        if hex::encode(trust_state.genesis) != genesis_hash {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "workspace E2EE genesis hash mismatch",
            ));
        }

        let requester_device_id =
            decode_hex_32(&request.requester_device_id_hex, "requesterDeviceIdHex")?;
        let Some(device) = trust.resolve_device(&request.workspace_id, &requester_device_id)?
        else {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "requester device is not registered in verified workspace ledger",
            ));
        };
        if device.is_recovery || device.revoked {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "recovery or revoked device cannot invoke remote E2EE RPC",
            ));
        }

        let caller_is_owner =
            device.is_owner && device.membership_id == trust_state.owner_membership_id;
        let remote_control = self.e2ee_remote_control_enabled.load(Ordering::SeqCst);
        let policy = if is_journaled_dispatch {
            E2eeRpcPolicy {
                lane: E2eeRpcLane::Write,
                scope: E2eeRpcScope::Session,
                remote_control: false,
                owner_only: false,
            }
        } else {
            authorize_remote_e2ee_rpc(&request.method, caller_is_owner, remote_control)?
        };

        if policy.lane == E2eeRpcLane::Write
            && (admission == RpcAdmission::FeatureRead
                || (is_code_collab_v3_e2ee_method(&request.method)
                    && admission != RpcAdmission::JournaledFeature))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "encrypted feature write requires a journal claim",
            ));
        }

        // Decision 1A Step 1 for `sorbet/*`: validate config_id & machine ownership in Machine Flock.
        let sorbet_config_id = if request.method.starts_with("sorbet/") {
            let dp = self
                .data_plane
                .read()
                .as_ref()
                .map(Arc::clone)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "local data plane is not attached for sorbet config validation",
                    )
                })?;
            validate_sorbet_config_in_flock(
                dp.as_ref(),
                &request.workspace_id,
                &self.machine_id,
                &request.method,
                &request.params,
            )?
        } else {
            None
        };

        let dispatch_turn_id = if is_journaled_dispatch {
            let sid = request.params["sessionId"]
                .as_str()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_rpc_invalid"))?;
            let turn_id = request.params["userTurnId"]
                .as_str()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_rpc_invalid"))?;
            if !crate::turn_execution_content::is_member_signable_input(
                &request.params["inputConfig"],
            ) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_rpc_invalid",
                ));
            }
            Some((sid.to_string(), turn_id.to_string()))
        } else {
            None
        };

        let (target, plugin_scope_grant) = if let Some((ref session_id, _)) = dispatch_turn_id {
            (
                E2eeFeatureTarget::Session {
                    session_id: session_id.clone(),
                },
                None,
            )
        } else if let Some((plugin_target, grant)) = self.resolve_plugin_target_and_scope_grant(
            &request.workspace_id,
            &request.method,
            &request.params,
        )? {
            (plugin_target, grant)
        } else {
            (e2ee_feature_target(&request.method, &request.params), None)
        };

        // Feature writes still claim the realtime journal. Sorbet administration and
        // direct writes retain the additional signed execution-intent requirement.
        let feature = matches!(
            admission,
            RpcAdmission::FeatureRead | RpcAdmission::JournaledFeature
        );
        if feature && policy.scope == E2eeRpcScope::Session {
            // Bind authorization and dispatch to the same session even if a
            // deserializer would otherwise ignore a second target field.
            let (required, unexpected) = if request.method == "session/fork" {
                ("sourceSessionId", "sessionId")
            } else {
                ("sessionId", "sourceSessionId")
            };
            if request.params.get(unexpected).is_some()
                || request.params[required]
                    .as_str()
                    .is_none_or(|id| id.trim().is_empty())
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing or ambiguous feature session target",
                ));
            }
        }
        if policy.lane == E2eeRpcLane::Write
            && (!feature || request.method.starts_with("sorbet/"))
            && request.e2ee_intent.is_none()
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!(
                    "remote E2EE RPC '{}' requires ExecutionIntentV2",
                    request.method
                ),
            ));
        }
        if let Some(intent_b64) = &request.e2ee_intent {
            let intent = ExecutionIntentV2::decode_base64url(intent_b64)?;
            if intent.signer_device_id != requester_device_id {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "ExecutionIntentV2 signerDeviceId does not match requester device",
                ));
            }
            if intent.kind != IntentKind::MemberMessage
                && (feature
                    || is_journaled_dispatch
                    || intent.kind != IntentKind::PermissionResponse)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "ExecutionIntentV2 kind is not valid for member remote RPC",
                ));
            }
            if !trust.verify_ledger_position(
                &request.workspace_id,
                intent.ledger_position,
                &intent.ledger_head,
            )? {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "ExecutionIntentV2 ledger position or head could not be verified",
                ));
            }

            let scope = match &target {
                E2eeFeatureTarget::Session { session_id }
                | E2eeFeatureTarget::SessionRead { session_id } => session_id.clone(),
                E2eeFeatureTarget::Project { local_project_id } => local_project_id.clone(),
                E2eeFeatureTarget::Machine => self.machine_id.0.clone(),
            };
            let (message_id, content_digest) = if let Some((_, ref turn_id)) = dispatch_turn_id {
                let canon_str = crate::turn_execution_content::turn_execution_content(
                    &request.params["inputConfig"],
                )?;
                let canon_val: Value = serde_json::from_str(&canon_str).map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid canonical dispatch input: {err}"),
                    )
                })?;
                (turn_id.clone(), canonical_intent_digest(&canon_val)?)
            } else {
                let mut intent_params = request.params.clone();
                if let Some(params) = intent_params.as_object_mut() {
                    params.remove("e2eeIntent");
                    params.remove("e2ee_intent");
                }
                let digest = canonical_intent_digest(&json!({
                    "v": 1,
                    "method": &request.method,
                    "params": intent_params,
                }))?;
                (request.request_id.clone(), digest)
            };
            let subject = ExecutionIntentSubject {
                kind: intent.kind,
                genesis: trust_state.genesis,
                workspace_id: request.workspace_id.0.clone(),
                target_machine_id: self.machine_id.0.clone(),
                scope,
                message_id,
                content_digest,
                ledger_position: intent.ledger_position,
                ledger_head: intent.ledger_head,
            };
            intent.verify(&device.signing_public_key, &subject)?;
        }

        // Cross-member authorization via MachineSharingV4 (generation isolation, high-water pin, <15m ClockPort TTL).
        let sharing_reason = self
            .evaluate_machine_sharing(
                &trust,
                &trust_state,
                &device,
                policy,
                &target,
                &request.workspace_id,
                None,
            )
            .await?;

        // TS routes machine writes through authorizeOwnedExecution. A team grant
        // for session/project work cannot authorize a machine-wide write, whether
        // admitted via direct or feature framing. Scoped plugin methods (project/session)
        // and `plugin/catalog` follow TS `feature-rpc.ts:243-275` sharing authorization.
        let plugin_allows_shared_member = matches!(
            request.method.as_str(),
            "plugin/catalog"
                | "plugin/query"
                | "plugin/mutate"
                | "plugin/attachment-search"
                | "plugin/attachment-resolve"
        ) && request.params.get("scope").and_then(Value::as_str)
            != Some("machine");
        if policy.lane == E2eeRpcLane::Write
            && policy.scope == E2eeRpcScope::Machine
            && !plugin_allows_shared_member
            && (!caller_is_owner || sharing_reason != MachineExecutionAllowReason::Owner)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_not_owned",
            ));
        }

        // Spec §3: E2EE Code Collab v3 `machineRead` / `machineWrite` methods (`v3-query`,
        // `v3-read`, `v3-save`) strictly require machine owner authority, never team sharing.
        if is_code_collab_v3_e2ee_method(&request.method)
            && policy.scope == E2eeRpcScope::Machine
            && (!caller_is_owner || sharing_reason != MachineExecutionAllowReason::Owner)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_not_owned",
            ));
        }

        // Machine owner-only administrative surfaces (10 sorbet/* commands and machine/agent-config)
        // must never be admitted via SharingV4::Team even when shared_with_team is enabled.
        if (request.method.starts_with("sorbet/") || request.method == "machine/agent-config")
            && (!caller_is_owner || sharing_reason != MachineExecutionAllowReason::Owner)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "method '{}' requires OwnerAuth and is never allowed via SharingV4::Team",
                    request.method
                ),
            ));
        }

        // X-04: fail-closed replay protection for verified signed write requests.
        if admission == RpcAdmission::Direct
            && (policy.lane == E2eeRpcLane::Write || request.e2ee_intent.is_some())
        {
            self.signed_replay_cache.lock().record_or_reject(
                &request.workspace_id,
                requester_device_id,
                &request.request_id,
            )?;
        }

        let code_collab_v3 = is_code_collab_v3_e2ee_method(&request.method).then(|| {
            Box::new(CodeCollabV3Admission {
                workspace_id: request.workspace_id.clone(),
                genesis: trust_state.genesis,
                generation: trust_state.generation,
                owner_membership_id: trust_state.owner_membership_id,
                device: device.clone(),
            })
        });
        let requester_transport_key_hex = trust
            .resolve_device_transport_key_hex(&request.workspace_id, &requester_device_id)?
            .unwrap_or_else(|| request.requester_device_id_hex.clone());
        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: device.user_id.clone(),
            execution_user_id: device.user_id,
            device_pubkey_hex: request.requester_device_id_hex.clone(),
        };

        Ok(AuthorizedRemoteE2eeRequest {
            code_collab_v3,
            request_id: request.request_id.clone(),
            requester_transport_key_hex,
            fork_trust: Some(GatewayTrustRef(Arc::clone(&trust))),
            principal,
            policy,
            target,
            caller_is_owner,
            sharing_reason,
            sorbet_config_id,
            plugin_scope_grant,
        })
    }

    fn resolve_plugin_target_and_scope_grant(
        &self,
        workspace_id: &WorkspaceId,
        method: &str,
        params: &Value,
    ) -> PortResult<Option<(E2eeFeatureTarget, Option<Value>)>> {
        match method {
            "plugin/catalog" | "plugin/control" | "plugin/session-create" => {
                Ok(Some((E2eeFeatureTarget::Machine, None)))
            }
            "plugin/query"
            | "plugin/mutate"
            | "plugin/attachment-search"
            | "plugin/attachment-resolve" => match params.get("scope").and_then(Value::as_str) {
                Some("machine") => Ok(Some((E2eeFeatureTarget::Machine, None))),
                Some("project") => {
                    let pid = params
                        .get("target")
                        .and_then(|t| t.get("projectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::Forbidden, "Unknown plugin target")
                        })?;
                    if params
                        .get("target")
                        .and_then(|t| t.get("sessionId"))
                        .is_some_and(|v| !v.is_null())
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Unknown plugin target",
                        ));
                    }
                    Ok(Some((
                        E2eeFeatureTarget::Project {
                            local_project_id: pid.to_string(),
                        },
                        Some(json!({ "projectId": pid })),
                    )))
                }
                Some("session") => {
                    let sid = params
                        .get("target")
                        .and_then(|t| t.get("sessionId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::Forbidden, "Unknown plugin target")
                        })?;
                    let requested_pid = params
                        .get("target")
                        .and_then(|t| t.get("projectId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let actual_pid = self
                        .engine
                        .read_session_meta(workspace_id, &SessionId(sid.to_string()))
                        .ok()
                        .flatten()
                        .and_then(|meta| meta.local_project_id);
                    if let Some(req_pid) = requested_pid
                        && actual_pid.as_ref().map(|p| p.0.as_str()) != Some(req_pid)
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Plugin session project mismatch",
                        ));
                    }
                    let mut obj = serde_json::Map::new();
                    obj.insert("sessionId".to_string(), Value::String(sid.to_string()));
                    if let Some(pid) = requested_pid {
                        obj.insert("projectId".to_string(), Value::String(pid.to_string()));
                    }
                    Ok(Some((
                        E2eeFeatureTarget::Session {
                            session_id: sid.to_string(),
                        },
                        Some(Value::Object(obj)),
                    )))
                }
                _ => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Unknown plugin scope",
                )),
            },
            _ => Ok(None),
        }
    }

    /// Authorizes a request, then executes its opaque encrypted frame through the
    /// shared exact-once journal before either Streams or Iroh can publish a result.
    ///
    /// `journal_request` must contain the original sealed request bytes and expiry
    /// parsed by the authenticated transport. `execute` performs the business side
    /// effect and returns the exact already-encrypted response frame to retain.
    pub async fn authorize_and_execute_idempotent_async<F, Fut>(
        &self,
        request: impl Into<JournaledRpc>,
        journal: &RealtimeJournal,
        journal_request: RealtimeJournalRequest,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
        execute: F,
    ) -> PortResult<Vec<u8>>
    where
        F: FnOnce(AuthorizedRemoteE2eeRequest, RemoteE2eeRpcEnvelope) -> Fut,
        Fut: Future<Output = PortResult<Vec<u8>>>,
    {
        let (request, admission) = match request.into() {
            JournaledRpc::Direct(request) => (request, RpcAdmission::JournaledDirect),
            JournaledRpc::Feature(request) => (request, RpcAdmission::JournaledFeature),
        };
        let authorized = self
            .authorize_request_with_replay_async(&request, admission)
            .await?;
        if request.method == "session/dispatch-turn" && journal_request.expires_at_ms != 0 {
            // `E2EE_DISPATCH_NO_DEADLINE`: a dispatch original has no deadline (owner decision
            // 2026-11-10) so offline machines start it once; non-zero deadlines are rejected.
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_rpc_expiry"));
        }
        if admission == RpcAdmission::JournaledFeature {
            // Match openFeature's signed TTL plus sender and receiver skew budgets.
            // Zero is reserved for durable inputs and bypasses the journal clock.
            let ttl_ms = match authorized.policy.lane {
                E2eeRpcLane::Read => 60_000,
                E2eeRpcLane::Write => 900_000,
            };
            let latest = local_now_ms.saturating_add(ttl_ms + 2 * REALTIME_CLOCK_SKEW_LIMIT_MS);
            if journal_request.expires_at_ms <= local_now_ms
                || journal_request.expires_at_ms > latest
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_feature_expiry",
                ));
            }
        }
        let trust = Arc::clone(&self.trust.read());
        let current = trust
            .workspace_trust(&request.workspace_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_workspace_unavailable: no verified ledger is admitted",
                )
            })?;
        let requester_device_id = hex::decode(&request.requester_device_id_hex).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("requester_device_id_hex is invalid: {err}"),
            )
        })?;
        if journal_request.key.workspace_id != request.workspace_id
            || journal_request.key.genesis != current.genesis
            || journal_request.key.target_machine_id != self.machine_id.0
            || journal_request.key.request_id != request.request_id
            || requester_device_id.as_slice() != journal_request.requester_device_id
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_realtime_request_mismatch: journal original does not match the authorized RPC envelope",
            ));
        }
        // A cached reply skips business dispatch. Recheck the signer before publishing it too.
        let recheck = authorized
            .code_collab_v3
            .as_deref()
            .filter(|_| authorized.policy.lane == E2eeRpcLane::Write)
            .map(|original| (request.clone(), original.clone()));
        let reply = journal
            .execute_async(
                journal_request,
                local_now_ms,
                authenticated_now_ms,
                move || execute(authorized, request),
            )
            .await?;
        if let Some((request, original)) = recheck {
            self.recheck_code_collab_admission(&request, &original)
                .await?;
        }
        Ok(reply)
    }

    async fn recheck_code_collab_admission(
        &self,
        request: &RemoteE2eeRpcEnvelope,
        original: &CodeCollabV3Admission,
    ) -> PortResult<()> {
        let current = self
            .authorize_request_with_replay_async(request, RpcAdmission::JournaledFeature)
            .await?;
        if current.code_collab_v3.as_deref() != Some(original) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "encrypted workspace or requester identity changed before delivery",
            ));
        }
        Ok(())
    }

    /// Authorizes `request` and executes `sorbet/*` or supported remote E2EE RPCs.
    pub async fn authorize_and_execute_async(
        &self,
        request: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let authorized = self.authorize_request_async(&request).await?;
        self.execute_authorized_async(&authorized, request).await
    }

    /// Executes an already-authorized remote E2EE RPC, enforcing shared-member
    /// derivation quota before business side effects.
    pub async fn execute_authorized_async(
        &self,
        authorized: &AuthorizedRemoteE2eeRequest,
        request: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let trust = Arc::clone(&self.trust.read());
        let trust_state = trust
            .workspace_trust(&request.workspace_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_workspace_unavailable: no verified ledger is admitted",
                )
            })?;

        let reservation = if !authorized.caller_is_owner
            && authorized.policy.lane == E2eeRpcLane::Write
            && let Some(quota) = self.member_derivation_quota()
            && let Some(requester) = authorized.principal.effective_user_id()
        {
            let (target_session_id, local_project_id) = match &authorized.target {
                E2eeFeatureTarget::Session { session_id }
                | E2eeFeatureTarget::SessionRead { session_id } => (session_id.clone(), None),
                E2eeFeatureTarget::Project { local_project_id } => {
                    (local_project_id.clone(), Some(local_project_id.as_str()))
                }
                E2eeFeatureTarget::Machine => ("machine".to_string(), None),
            };
            let derived_claim = extract_derived_root_claim(&request.params, &target_session_id)?;
            if let Some((source_session_id, source_turn_id)) = derived_claim {
                let root = quota.resolve_verified_root(
                    &request.workspace_id,
                    trust_state.genesis,
                    requester,
                    &source_session_id,
                    &source_turn_id,
                    local_project_id,
                )?;
                quota.reserve(&root, &request.request_id, &self.machine_id)?
            } else {
                // Direct human-signed operations (e.g. `session/cancel` or direct member turns
                // without `rootTurnId`/`derivedFrom`) are authorized directly by ExecutionIntentV2
                // and do not consume the 20-derivation continuation quota.
                None
            }
        } else {
            None
        };

        let result: PortResult<Value> = if request.method.starts_with("sorbet/") {
            // Decision 1A Step 3: unseal rpc-secret v2 payloads into Zeroizing memory plaintext.
            let unsealed = unseal_sorbet_rpc_secrets(
                &request.workspace_id,
                &self.machine_id,
                &request.method,
                &request.request_id,
                &request.params,
                |key_id| trust.rpc_secret_seed_for_key(&request.workspace_id, key_id),
            )?;

            // Decision 1A Step 4: construct config_id-free SorbetControlCommand and call SorbetControlPort.
            let sorbet = self.sorbet_control();
            execute_sorbet_control_command(
                sorbet,
                &self.store_mirror_sink,
                &request.workspace_id,
                &request.method,
                &request.params,
                unsealed,
            )
            .await
        } else {
            match request.method.as_str() {
                "machine/ping" => Ok(json!({
                    "type": "machine/ping_response",
                    "machineId": self.machine_id.0,
                    "requestId": request.request_id,
                    "success": true,
                    "message": "pong",
                })),
                other => {
                    let executor = self
                        .business_rpc_executor
                        .read()
                        .as_ref()
                        .and_then(Weak::upgrade);
                    match executor {
                        Some(executor) => {
                            let mut params = request.params.clone();
                            if let Some(params) = params.as_object_mut() {
                                params.remove("e2eeIntent");
                                params.remove("e2ee_intent");
                                params.remove("rootTurnId");
                                params.remove("derivedFrom");
                            }
                            executor
                                .execute_authorized(
                                    authorized,
                                    &request.workspace_id,
                                    other,
                                    &params,
                                )
                                .await
                        }
                        None => Err(PortError::capability_unavailable("e2eeBusinessRpc")),
                    }
                }
            }
        };

        if result.is_err()
            && let Some(ref res) = reservation
            && let Some(quota) = self.member_derivation_quota()
            && let Err(release_err) = quota.release(res)
        {
            lody_telemetry::tracing::warn!(error = %release_err, "failed to release e2ee derivation quota reservation");
        }

        if result.is_ok()
            && authorized.policy.lane == E2eeRpcLane::Read
            && let Some(original) = authorized.code_collab_v3.as_deref()
        {
            self.recheck_code_collab_admission(&request, original)
                .await?;
        }
        result
    }
}

fn extract_derived_root_claim(
    params: &Value,
    target_session_id: &str,
) -> PortResult<Option<(String, String)>> {
    if let Some(root_val) = params.get("rootTurnId").filter(|v| !v.is_null()) {
        let Some(turn_id) = root_val.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_unverified: rootTurnId must be a non-empty string",
            ));
        };
        let session_id = params
            .get("derivedFrom")
            .and_then(|v| v.get("sessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(target_session_id);
        return Ok(Some((session_id.to_string(), turn_id.to_string())));
    }
    if let Some(derived_val) = params.get("derivedFrom").filter(|v| !v.is_null()) {
        let Some(obj) = derived_val.as_object() else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_unverified: derivedFrom must be an object",
            ));
        };
        let Some(turn_id) = obj
            .get("userTurnId")
            .or_else(|| obj.get("turnId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_unverified: derivedFrom requires userTurnId or turnId",
            ));
        };
        let session_id = obj
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(target_session_id);
        return Ok(Some((session_id.to_string(), turn_id.to_string())));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::FleetWorkspaceTable;
    use lody_agent::UnavailableSorbetControl;
    use lody_core::{
        MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineSharingOuterEnvelope,
        seal_machine_sharing_frame_v1_with_nonce,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, VirtualClock};
    use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
    use loro_e2ee_core::pq_sig::{
        RND_LEN, composite_sign, derive_control_public_key, derive_device_id,
        derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
    use sha2::{Digest, Sha256};

    struct TestKeys {
        seed: [u8; 32],
        device_id: [u8; 32],
        signing_pk: Vec<u8>,
        ctrl_pk: Vec<u8>,
        enc_pk: Vec<u8>,
        tr_pk: Vec<u8>,
    }

    fn make_test_keys(byte: u8) -> TestKeys {
        let profile = ProtocolProfile::lody_v1();
        let seed = [byte; 32];
        let enc_seed = [byte.wrapping_add(0x40); 32];
        let tr_seed = [byte.wrapping_add(0x80); 32];
        let ctrl_pk = derive_control_public_key(&seed, &profile);
        let p384 = derive_device_p384_key(&seed, &profile);
        let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
        let tr_pk = ed25519_public_key(&tr_seed);
        let device_id = derive_device_id(&profile, &ctrl_pk, p384.public_key(), &enc_pk, &tr_pk);
        TestKeys {
            seed,
            device_id,
            signing_pk: p384.public_key().to_vec(),
            ctrl_pk: ctrl_pk.to_vec(),
            enc_pk: enc_pk.to_vec(),
            tr_pk: tr_pk.to_vec(),
        }
    }

    fn build_policy_envelope(
        owner: &TestKeys,
        scope: &MachineSharingScope,
        shared_with_team: bool,
    ) -> MachineSharingOuterEnvelope {
        let profile = ProtocolProfile::lody_v1();
        let req_id = hex::encode([0x1Au8; 16]);
        let body = MachineSharingPolicyBody {
            scope: scope.clone(),
            revision: 1,
            previous_digest: None,
            shared_with_team,
            projects: Vec::new(),
            signer: hex::encode(owner.device_id),
            issued_at: 1_760_000_000_001,
            request_id: req_id,
            sessions: Vec::new(),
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
        MachineSharingOuterEnvelope {
            policy_bytes,
            control_public_key: owner.ctrl_pk.clone(),
            device_signing_public_key: owner.signing_pk.clone(),
            encryption_public_key: owner.enc_pk.clone(),
            transport_public_key: owner.tr_pk.clone(),
            composite_signature: sig.to_vec(),
        }
    }

    struct TestContext {
        gateway: E2eeRemoteRpcGateway,
        trust: Arc<InMemoryE2eeWorkspaceTrust>,
        ws: WorkspaceId,
        machine: MachineId,
        genesis: [u8; 32],
        owner_mem: String,
        generation: String,
        owner: TestKeys,
        member: TestKeys,
        ledger_head: [u8; 32],
    }

    fn setup_gateway() -> TestContext {
        let ws = WorkspaceId("ws-gw-test".to_string());
        let machine = MachineId("m-gw-test".to_string());
        let genesis = [0x11u8; 32];
        let owner_mem = hex::encode([0x22u8; 16]);
        let member_mem = hex::encode([0x33u8; 16]);
        let generation = hex::encode([0xAAu8; 32]);
        let owner = make_test_keys(0x01);
        let member = make_test_keys(0x02);
        let ledger_head = [0x77u8; 32];

        let hub = LoroEngineHub::in_memory(machine.clone());
        hub.configure_workspace_e2ee(&ws, genesis, [0x09u8; 32], &[])
            .expect("configure workspace e2ee");
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: owner_mem.clone(),
            generation: generation.clone(),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: owner.device_id,
                membership_id: owner_mem.clone(),
                user_id: UserId("u-owner".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: owner.signing_pk.clone(),
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member.device_id,
                membership_id: member_mem,
                user_id: UserId("u-member".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: member.signing_pk.clone(),
            },
        );
        trust.insert_ledger_head(ws.clone(), 1, ledger_head);
        trust.insert_epoch_key(ws.clone(), 1, Zeroizing::new([0x42u8; 32]));

        let mut seed_flock =
            flock::Flock::create(flock::FormatConfig::v1(), "seed").expect("flock");
        seed_flock
            .put(
                vec![json!("agentConfig"), json!("cfg-sorbet-gw")],
                json!({
                    "id": "cfg-sorbet-gw",
                    "machineId": machine.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                }),
                None,
            )
            .expect("put sorbet config");
        let seed_bundle = seed_flock.export_json(None, None, None);
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", ws.0, machine.0),
            },
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(&seed_bundle).expect("flock json"),
            },
        )
        .expect("import sorbet flock");

        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let data_plane = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
        let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
        let push_sink = Arc::new(RwLock::new(None));
        let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
            machine.clone(),
            Arc::clone(&clock),
            workspaces,
            Arc::clone(&data_plane),
            push_sink,
        ));
        let gateway = E2eeRemoteRpcGateway::new(
            machine.clone(),
            clock,
            engine,
            data_plane,
            Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
            Arc::new(UnavailableSorbetControl),
            mirror_sink,
        );
        TestContext {
            gateway,
            trust,
            ws,
            machine,
            genesis,
            owner_mem,
            generation,
            owner,
            member,
            ledger_head,
        }
    }

    fn publish_active_v4(
        ctx: &TestContext,
        scope: &MachineSharingScope,
        shared_with_team: bool,
        use_content_v1: bool,
    ) {
        let profile = ProtocolProfile::lody_v1();
        let outer = build_policy_envelope(&ctx.owner, scope, shared_with_team);
        let frame = if use_content_v1 {
            let p384 = derive_device_p384_key(&ctx.owner.seed, &profile);
            seal_machine_sharing_frame_v1_with_nonce(
                scope,
                1,
                &[0x42u8; 32],
                &ctx.owner.device_id,
                p384.private_scalar().as_slice(),
                &outer,
                &[0x51u8; CONTENT_NONCE_BYTES],
            )
            .expect("seal content-v1")
        } else {
            outer.encode_cbor().expect("raw cbor")
        };
        let digest = hex::encode(Sha256::digest(&frame));
        let orig = MachineSharingV4 {
            version: MACHINE_SHARING_V4_VERSION,
            scope: scope.clone(),
            revision: 1,
            digest: digest.clone(),
            previous_digest: None,
            request_id: hex::encode([0x1Au8; 16]),
            frame_hex: hex::encode(&frame),
        };
        ctx.trust
            .set_machine_sharing_head(
                scope,
                MachineSharingReadHeadReply::Active {
                    scope: scope.clone(),
                    revision: 1,
                    digest,
                    inline_version: Some(Box::new(orig)),
                },
            )
            .expect("publish active head");
        ctx.gateway.invalidate_machine_sharing_cache();
    }

    #[tokio::test]
    async fn machine_sharing_v4_rejects_raw_cbor_and_accepts_content_v1_envelope() {
        let ctx = setup_gateway();
        let scope = MachineSharingScope {
            workspace_id: ctx.ws.clone(),
            genesis_hash: hex::encode(ctx.genesis),
            machine_id: ctx.machine.clone(),
            owner_membership_id: ctx.owner_mem.clone(),
            generation: ctx.generation.clone(),
        };
        publish_active_v4(&ctx, &scope, true, false);

        // Plaintext CBOR without outer content-v1 encryption must fail closed.
        let err = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: "req-raw-cbor".to_string(),
                method: "machine/ping".to_string(),
                params: json!({}),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: None,
            })
            .await
            .expect_err("raw CBOR frame_hex must be rejected");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);

        // content-v1 sealed frame succeeds and authorizes Team sharing on machine/ping.
        publish_active_v4(&ctx, &scope, true, true);
        let auth = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: "req-content-v1".to_string(),
                method: "machine/ping".to_string(),
                params: json!({}),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: None,
            })
            .await
            .expect("content-v1 MachineSharingV4 succeeds");
        assert_eq!(auth.sharing_reason, MachineExecutionAllowReason::Team);

        let member_write = RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: "req-team-write".to_string(),
            method: "code-collab/save-text".to_string(),
            params: json!({"sessionId": "shared"}),
            requester_device_id_hex: hex::encode(ctx.member.device_id),
            e2ee_intent: None,
        };
        let denied = ctx
            .gateway
            .authorize_request_with_replay_async(&member_write, RpcAdmission::JournaledFeature)
            .await
            .expect_err("team sharing cannot authorize a machine-wide write");
        assert_eq!(denied.kind, PortErrorKind::Forbidden);
        let unknown_session = RemoteE2eeRpcEnvelope {
            method: "session/preview-status".to_string(),
            ..member_write
        };
        let denied = ctx
            .gateway
            .authorize_request_with_replay_async(&unknown_session, RpcAdmission::JournaledFeature)
            .await
            .expect_err("a missing session cannot inherit a team-wide grant");
        assert_eq!(denied.kind, PortErrorKind::Forbidden);
    }

    #[tokio::test]
    async fn sorbet_and_agent_config_require_owner_auth_and_reject_team_sharing() {
        let ctx = setup_gateway();
        let profile = ProtocolProfile::lody_v1();
        let scope = MachineSharingScope {
            workspace_id: ctx.ws.clone(),
            genesis_hash: hex::encode(ctx.genesis),
            machine_id: ctx.machine.clone(),
            owner_membership_id: ctx.owner_mem.clone(),
            generation: ctx.generation.clone(),
        };
        publish_active_v4(&ctx, &scope, true, true);

        let sign_for = |keys: &TestKeys, req_id: &str, method: &str, params: &Value| {
            let content_digest = canonical_intent_digest(&json!({
                "v": 1,
                "method": method,
                "params": params,
            }))
            .expect("digest");
            ExecutionIntentSubject {
                kind: IntentKind::MemberMessage,
                genesis: ctx.genesis,
                workspace_id: ctx.ws.0.clone(),
                target_machine_id: ctx.machine.0.clone(),
                scope: ctx.machine.0.clone(),
                message_id: req_id.to_string(),
                content_digest,
                ledger_position: 1,
                ledger_head: ctx.ledger_head,
            }
            .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
            .expect("sign intent")
            .encode_base64url()
            .expect("encode")
        };

        let sorbet_methods = [
            (
                "sorbet/credentials-list",
                json!({ "configId": "cfg-sorbet-gw" }),
            ),
            (
                "sorbet/credentials-logout",
                json!({ "configId": "cfg-sorbet-gw", "providerId": "anthropic" }),
            ),
            (
                "sorbet/providers-list",
                json!({ "configId": "cfg-sorbet-gw" }),
            ),
            (
                "sorbet/providers-create",
                json!({ "configId": "cfg-sorbet-gw", "provider": { "name": "P", "protocol": "openai-responses", "baseUrl": "http://127.0.0.1", "models": [] } }),
            ),
            (
                "sorbet/providers-update",
                json!({ "configId": "cfg-sorbet-gw", "providerId": "p1", "provider": { "name": "P2", "protocol": "openai-responses", "baseUrl": "http://127.0.0.1" } }),
            ),
            (
                "sorbet/providers-delete",
                json!({ "configId": "cfg-sorbet-gw", "providerId": "p1" }),
            ),
            (
                "sorbet/providers-refresh",
                json!({ "configId": "cfg-sorbet-gw" }),
            ),
            ("sorbet/models-list", json!({ "configId": "cfg-sorbet-gw" })),
            ("sorbet/host-settings-get", json!({})),
            ("sorbet/host-settings-update", json!({ "patch": {} })),
            ("sorbet/plugins-scan", json!({})),
            ("sorbet/plugins-config-get", json!({})),
            ("sorbet/plugins-config-update", json!({ "patch": {} })),
            ("sorbet/plugins-entry-configure", json!({ "entryId": "p" })),
            (
                "machine/agent-config",
                json!({ "action": "prepare", "exchangeId": "ex-1" }),
            ),
        ];

        for (idx, (method, params)) in sorbet_methods.iter().enumerate() {
            let rid = format!("req-team-deny-{idx}");
            let intent = sign_for(&ctx.member, &rid, method, params);
            let err = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: rid,
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.member.device_id),
                    e2ee_intent: Some(intent),
                })
                .await
                .expect_err("non-owner team member must be rejected for sorbet/agent-config");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "method={method}");

            let owner_rid = format!("req-owner-allow-{idx}");
            if method.starts_with("sorbet/") {
                let missing = ctx
                    .gateway
                    .authorize_request_with_replay_async(
                        &RemoteE2eeRpcEnvelope {
                            workspace_id: ctx.ws.clone(),
                            machine_id: ctx.machine.clone(),
                            request_id: owner_rid.clone(),
                            method: (*method).to_string(),
                            params: params.clone(),
                            requester_device_id_hex: hex::encode(ctx.owner.device_id),
                            e2ee_intent: None,
                        },
                        RpcAdmission::JournaledFeature,
                    )
                    .await
                    .expect_err("feature framing cannot bypass Sorbet intent verification");
                assert_eq!(missing.kind, PortErrorKind::Unauthorized, "method={method}");
            }
            let owner_intent = sign_for(&ctx.owner, &owner_rid, method, params);
            let ok = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: owner_rid,
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.owner.device_id),
                    e2ee_intent: Some(owner_intent),
                })
                .await
                .expect("owner succeeds");
            assert_eq!(ok.sharing_reason, MachineExecutionAllowReason::Owner);
            assert!(ok.caller_is_owner);
        }
    }

    #[tokio::test]
    async fn a2_machine_write_methods_require_owner_auth_and_reject_team_sharing() {
        let ctx = setup_gateway();
        let profile = ProtocolProfile::lody_v1();
        let scope = MachineSharingScope {
            workspace_id: ctx.ws.clone(),
            genesis_hash: hex::encode(ctx.genesis),
            machine_id: ctx.machine.clone(),
            owner_membership_id: ctx.owner_mem.clone(),
            generation: ctx.generation.clone(),
        };
        publish_active_v4(&ctx, &scope, true, true);

        let sign_for = |keys: &TestKeys, req_id: &str, method: &str, params: &Value| {
            let content_digest = canonical_intent_digest(&json!({
                "v": 1,
                "method": method,
                "params": params,
            }))
            .expect("digest");
            ExecutionIntentSubject {
                kind: IntentKind::MemberMessage,
                genesis: ctx.genesis,
                workspace_id: ctx.ws.0.clone(),
                target_machine_id: ctx.machine.0.clone(),
                scope: ctx.machine.0.clone(),
                message_id: req_id.to_string(),
                content_digest,
                ledger_position: 1,
                ledger_head: ctx.ledger_head,
            }
            .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
            .expect("sign intent")
            .encode_base64url()
            .expect("encode")
        };

        let owner_only = [
            (
                "local-project/control",
                json!({ "request": { "type": "local-project/list-roots" } }),
            ),
            (
                "machine/acp-binary-install",
                json!({ "agentType": "claude" }),
            ),
            (
                "machine/agent-config",
                json!({ "action": "prepare", "exchangeId": "ex-a2-1" }),
            ),
        ];

        for (idx, (method, params)) in owner_only.iter().enumerate() {
            let rid = format!("req-a2-team-deny-{idx}");
            let intent = sign_for(&ctx.member, &rid, method, params);
            let err = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: rid.clone(),
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.member.device_id),
                    e2ee_intent: Some(intent),
                })
                .await
                .expect_err("non-owner team member must be rejected for machine-write methods");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "method={method}");

            let owner_rid = format!("req-a2-owner-allow-{idx}");
            let owner_intent = sign_for(&ctx.owner, &owner_rid, method, params);
            let ok = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: owner_rid,
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.owner.device_id),
                    e2ee_intent: Some(owner_intent),
                })
                .await
                .expect("owner succeeds on machine-write method");
            assert_eq!(ok.sharing_reason, MachineExecutionAllowReason::Owner);
            assert!(ok.caller_is_owner);
        }

        // Team-shared member CAN call machine-read (`machine/acp-binary-status`),
        // is rejected on unshared project/session targets (`ProjectNotShared` / unknown session),
        // and the owner is allowed on those project reads.
        let status_auth = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: "req-a2-team-read-status".to_string(),
                method: "machine/acp-binary-status".to_string(),
                params: json!({ "agentType": "claude" }),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: None,
            })
            .await
            .expect("shared team member allowed on machine/acp-binary-status");
        assert_eq!(
            status_auth.sharing_reason,
            MachineExecutionAllowReason::Team
        );
        assert!(!status_auth.caller_is_owner);

        for (idx, (method, params)) in [
            (
                "local-project/git-state",
                json!({ "localProjectId": "proj-unshared", "requestedByUserId": "u-member" }),
            ),
            (
                "local-project/list-branches",
                json!({ "localProjectId": "proj-unshared", "requestedByUserId": "u-member" }),
            ),
        ]
        .iter()
        .enumerate()
        {
            let denied = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: format!("req-a2-team-unshared-proj-{idx}"),
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.member.device_id),
                    e2ee_intent: None,
                })
                .await
                .expect_err("team member cannot read unshared project");
            assert_eq!(denied.kind, PortErrorKind::Forbidden, "method={method}");

            let owner_ok = ctx
                .gateway
                .authorize_request_async(&RemoteE2eeRpcEnvelope {
                    workspace_id: ctx.ws.clone(),
                    machine_id: ctx.machine.clone(),
                    request_id: format!("req-a2-owner-proj-{idx}"),
                    method: (*method).to_string(),
                    params: params.clone(),
                    requester_device_id_hex: hex::encode(ctx.owner.device_id),
                    e2ee_intent: None,
                })
                .await
                .expect("owner allowed on project read");
            assert_eq!(owner_ok.sharing_reason, MachineExecutionAllowReason::Owner);
            assert!(owner_ok.caller_is_owner);
        }

        let goal_params = json!({
            "sessionId": "unknown-session",
            "action": "clear",
            "userId": "u-member"
        });
        let goal_rid = "req-a2-team-goal-unshared";
        let goal_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": "session/goal",
            "params": &goal_params,
        }))
        .expect("digest");
        let goal_intent = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: ctx.genesis,
            workspace_id: ctx.ws.0.clone(),
            target_machine_id: ctx.machine.0.clone(),
            scope: "unknown-session".to_string(),
            message_id: goal_rid.to_string(),
            content_digest: goal_digest,
            ledger_position: 1,
            ledger_head: ctx.ledger_head,
        }
        .sign_record_with_device_seed(&ctx.member.seed, ctx.member.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode");
        let denied_goal = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: goal_rid.to_string(),
                method: "session/goal".to_string(),
                params: goal_params,
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: Some(goal_intent),
            })
            .await
            .expect_err("team member cannot control unshared session goal");
        assert_eq!(denied_goal.kind, PortErrorKind::Forbidden);
    }

    #[tokio::test]
    async fn x04_signed_write_request_replay_is_rejected_and_cache_is_bounded() {
        let ctx = setup_gateway();
        let profile = ProtocolProfile::lody_v1();
        let scope = MachineSharingScope {
            workspace_id: ctx.ws.clone(),
            genesis_hash: hex::encode(ctx.genesis),
            machine_id: ctx.machine.clone(),
            owner_membership_id: ctx.owner_mem.clone(),
            generation: ctx.generation.clone(),
        };
        publish_active_v4(&ctx, &scope, false, true);

        let method = "sorbet/host-settings-update";
        let params = json!({ "patch": { "foo": "bar" } });
        let content_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": method,
            "params": params,
        }))
        .expect("digest");
        let intent = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: ctx.genesis,
            workspace_id: ctx.ws.0.clone(),
            target_machine_id: ctx.machine.0.clone(),
            scope: ctx.machine.0.clone(),
            message_id: "req-replay-1".to_string(),
            content_digest,
            ledger_position: 1,
            ledger_head: ctx.ledger_head,
        }
        .sign_record_with_device_seed(&ctx.owner.seed, ctx.owner.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode");

        let env = RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: "req-replay-1".to_string(),
            method: method.to_string(),
            params,
            requester_device_id_hex: hex::encode(ctx.owner.device_id),
            e2ee_intent: Some(intent),
        };

        assert!(ctx.gateway.authorize_request_async(&env).await.is_ok());
        let replay_err = ctx
            .gateway
            .authorize_request_async(&env)
            .await
            .expect_err("replayed signed write request must fail closed");
        assert_eq!(replay_err.kind, PortErrorKind::Conflict);

        // Verify replay cache stays bounded at REPLAY_CACHE_CAPACITY (4096) and evicts FIFO.
        let mut cache = SignedRequestReplayCache::default();
        for i in 0..(REPLAY_CACHE_CAPACITY + 5) {
            cache
                .record_or_reject(&ctx.ws, ctx.owner.device_id, &format!("req-{i}"))
                .expect("unique request accepted");
        }
        assert_eq!(cache.seen.len(), REPLAY_CACHE_CAPACITY);
        assert_eq!(cache.order.len(), REPLAY_CACHE_CAPACITY);
        // Most recent entries remain deduplicated.
        let dup = cache
            .record_or_reject(
                &ctx.ws,
                ctx.owner.device_id,
                &format!("req-{}", REPLAY_CACHE_CAPACITY + 4),
            )
            .expect_err("recent entry must still reject replay");
        assert_eq!(dup.kind, PortErrorKind::Conflict);
    }

    #[tokio::test]
    async fn session_dispatch_turn_requires_zero_deadline_on_journaled_direct_and_rejects_feature_and_direct()
     {
        let ctx = setup_gateway();
        let profile = ProtocolProfile::lody_v1();
        let scope = MachineSharingScope {
            workspace_id: ctx.ws.clone(),
            genesis_hash: hex::encode(ctx.genesis),
            machine_id: ctx.machine.clone(),
            owner_membership_id: ctx.owner_mem.clone(),
            generation: ctx.generation.clone(),
        };
        publish_active_v4(&ctx, &scope, false, true);
        let journal = RealtimeJournal::new(Arc::new(InMemoryRealtimeJournalStore::new()));
        let input_config = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "Run task",
            "inputBlocks": [{ "type": "text", "text": "Run task" }],
        });
        let turn_id = "turn-dispatch-g3-1";
        let sid = "sess-dispatch-g3-1";
        let canon_str =
            crate::turn_execution_content::turn_execution_content(&input_config).unwrap();
        let canon_val: Value = serde_json::from_str(&canon_str).unwrap();
        let content_digest = canonical_intent_digest(&canon_val).unwrap();
        let intent = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: ctx.genesis,
            workspace_id: ctx.ws.0.clone(),
            target_machine_id: ctx.machine.0.clone(),
            scope: sid.to_string(),
            message_id: turn_id.to_string(),
            content_digest,
            ledger_position: 1,
            ledger_head: ctx.ledger_head,
        }
        .sign_record_with_device_seed(&ctx.owner.seed, ctx.owner.device_id, &profile)
        .unwrap()
        .encode_base64url()
        .unwrap();

        let make_env = |req_id: &str, e2ee_intent: Option<String>| RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: req_id.to_string(),
            method: "session/dispatch-turn".to_string(),
            params: json!({
                "sessionId": sid,
                "userTurnId": turn_id,
                "userId": "user-1",
                "timestamp": "2026-12-17T00:00:00.000Z",
                "inputConfig": input_config,
            }),
            requester_device_id_hex: hex::encode(ctx.owner.device_id),
            e2ee_intent,
        };
        let make_jreq = |req_id: &str, expires_at_ms: u64| RealtimeJournalRequest {
            key: RealtimeRequestKey {
                genesis: ctx.genesis,
                workspace_id: ctx.ws.clone(),
                target_machine_id: ctx.machine.0.clone(),
                request_id: req_id.to_string(),
            },
            requester_device_id: ctx.owner.device_id,
            expires_at_ms,
            encrypted_frame: vec![1, 2, 3],
        };

        // Direct (non-journaled) stays Forbidden.
        let direct_err = ctx
            .gateway
            .authorize_request_async(&make_env("req-dt-direct", Some(intent.clone())))
            .await
            .expect_err("direct non-journaled must forbid session/dispatch-turn");
        assert_eq!(direct_err.kind, PortErrorKind::Forbidden);

        // JournaledFeature stays Forbidden.
        let feat_err = ctx
            .gateway
            .authorize_and_execute_idempotent_async(
                JournaledRpc::Feature(make_env("req-dt-feat", Some(intent.clone()))),
                &journal,
                make_jreq("req-dt-feat", 1_760_060_000_000),
                1_760_000_000_000,
                None,
                |_, _| async { Ok(vec![9]) },
            )
            .await
            .expect_err("feature lane must forbid session/dispatch-turn");
        assert_eq!(feat_err.kind, PortErrorKind::Forbidden);

        // JournaledDirect with non-zero expiresAt is rejected with Conflict (e2ee_rpc_expiry).
        let exp_err = ctx
            .gateway
            .authorize_and_execute_idempotent_async(
                JournaledRpc::Direct(make_env("req-dt-exp", Some(intent.clone()))),
                &journal,
                make_jreq("req-dt-exp", 1_760_060_000_000),
                1_760_000_000_000,
                None,
                |_, _| async { Ok(vec![9]) },
            )
            .await
            .expect_err("non-zero deadline must be rejected");
        assert_eq!(exp_err.kind, PortErrorKind::Conflict);
        assert_eq!(exp_err.message, "e2ee_rpc_expiry");

        // JournaledDirect with expiresAt == 0 succeeds.
        let ok = ctx
            .gateway
            .authorize_and_execute_idempotent_async(
                JournaledRpc::Direct(make_env("req-dt-ok", Some(intent))),
                &journal,
                make_jreq("req-dt-ok", 0),
                1_760_000_000_000,
                None,
                |_, _| async { Ok(vec![0xAA, 0xBB]) },
            )
            .await
            .expect("zero deadline dispatch must succeed");
        assert_eq!(ok, vec![0xAA, 0xBB]);
    }
}
