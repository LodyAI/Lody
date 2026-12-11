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
    MachineSharingHead, MachineSharingHostState, MachineSharingOuterEnvelope, MachineSharingPin,
    MachineSharingPolicyBody, MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4,
    OriginalFetchPlan, authorize_remote_e2ee_rpc, canonical_intent_digest, e2ee_feature_target,
    e2ee_rpc_policy, is_e2ee_local_only_method,
};
use lody_ports::{
    ClockPort, DataPlaneSyncPort, EnginePort, LocalProjectId, MachineId, PortError, PortErrorKind,
    PortResult, ProfileId, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_e2ee_core::ProtocolProfile;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use zeroize::Zeroizing;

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
#[derive(Debug, Clone)]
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

    /// Verifies that `(ledger_position, ledger_head)` matches a verified entry in the
    /// workspace ledger and is not stale/forged/out-of-range.
    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool>;

    /// Looks up the daemon's 32-byte X-Wing seed for `key_id`, wrapped in `Zeroizing`.
    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>>;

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

/// In-memory [`E2eeWorkspaceTrustPort`] backed by verified E2EE ledger entries,
/// X-Wing `rpc-secret` v2 seeds, and `MachineSharingV4` policy records.
#[derive(Default)]
pub struct InMemoryE2eeWorkspaceTrust {
    workspaces: RwLock<BTreeMap<WorkspaceId, E2eeWorkspaceTrustState>>,
    devices: RwLock<BTreeMap<(WorkspaceId, [u8; 32]), E2eeLedgerDeviceRecord>>,
    ledger_heads: RwLock<BTreeMap<(WorkspaceId, u64), [u8; 32]>>,
    rpc_secret_seeds: RwLock<RpcSecretSeedMap>,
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

/// Verified identity and policy context produced by [`E2eeRemoteRpcGateway`].
#[derive(Debug, Clone)]
pub struct AuthorizedRemoteE2eeRequest {
    pub principal: VerifiedPrincipal,
    pub policy: E2eeRpcPolicy,
    pub target: E2eeFeatureTarget,
    pub caller_is_owner: bool,
    pub sharing_reason: MachineExecutionAllowReason,
    pub sorbet_config_id: Option<String>,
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

/// Unified daemon-side E2EE remote RPC authorization & `rpc-secret v2` gateway.
pub struct E2eeRemoteRpcGateway {
    machine_id: MachineId,
    clock: Arc<dyn ClockPort>,
    engine: Arc<dyn EnginePort>,
    data_plane: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    trust: Arc<RwLock<Arc<dyn E2eeWorkspaceTrustPort>>>,
    sorbet_control: Arc<RwLock<Arc<dyn SorbetControlPort>>>,
    store_mirror_sink: Arc<DaemonStoreMirrorSink>,
    machine_sharing: Mutex<MachineSharingHostState>,
    e2ee_remote_control_enabled: AtomicBool,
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
            e2ee_remote_control_enabled: AtomicBool::new(true),
        }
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

    /// Configures whether the daemon advertises `e2eeRemoteControl` capability.
    pub fn set_remote_control_enabled(&self, enabled: bool) {
        self.e2ee_remote_control_enabled
            .store(enabled, Ordering::SeqCst);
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

    async fn evaluate_machine_sharing(
        &self,
        trust: &Arc<dyn E2eeWorkspaceTrustPort>,
        trust_state: &E2eeWorkspaceTrustState,
        device: &E2eeLedgerDeviceRecord,
        policy: E2eeRpcPolicy,
        target: &E2eeFeatureTarget,
        workspace_id: &WorkspaceId,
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
            | E2eeFeatureTarget::SessionRead { session_id } => self
                .engine
                .read_session_meta(workspace_id, &SessionId(session_id.clone()))
                .ok()
                .flatten()
                .and_then(|meta| meta.local_project_id),
            E2eeFeatureTarget::Machine => None,
        };

        let cached_decision = {
            let host = self.machine_sharing.lock();
            host.authorize_from_cache(
                self.clock.as_ref(),
                &ms_scope,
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
                    host.begin_read(self.clock.as_ref())?
                };
                let reply = trust.read_machine_sharing_head(&ms_scope).await?;
                let plan = {
                    let mut host = self.machine_sharing.lock();
                    host.plan_read_from_head(&ms_scope, &reply)?
                };
                if let Some(plan) = plan {
                    let original = match plan {
                        OriginalFetchPlan::UsePinnedOriginal(orig)
                        | OriginalFetchPlan::UseInlineOriginal(orig) => orig,
                        OriginalFetchPlan::FetchVersion { revision } => {
                            trust
                                .read_machine_sharing_version(&ms_scope, revision)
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
                    let (_env, verified_policy) = MachineSharingOuterEnvelope::decode_and_verify(
                        &frame_bytes,
                        &trust_state.protocol_profile,
                    )?;
                    let signer_id = decode_hex_32(&verified_policy.signer, "policy.signer")?;
                    let Some(signer_rec) = trust.resolve_device(workspace_id, &signer_id)? else {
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
                            self.clock.as_ref(),
                            fence,
                            &head,
                            original,
                            verified_policy,
                        )?;
                    }
                }
                let host = self.machine_sharing.lock();
                host.authorize_from_cache(
                    self.clock.as_ref(),
                    &ms_scope,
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
                    && let Some(ref verified) = latest_verified_policy
                    && session_read_grant_allows(
                        verified,
                        &SessionId(session_id.clone()),
                        &device.user_id,
                    )
                {
                    return Ok(MachineExecutionAllowReason::Team);
                }
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("machine sharing denied remote E2EE RPC: {reason:?}"),
                ))
            }
        }
    }

    /// Runs the full fail-closed E2EE authorization gate (and `config_id` Flock check for
    /// `sorbet/*` methods) without dispatching the underlying command.
    pub async fn authorize_request_async(
        &self,
        request: &RemoteE2eeRpcEnvelope,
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

        // Fail-closed: reject all 10 E2eeLocalOnlyMethods and any unlisted method before touching stores.
        if is_e2ee_local_only_method(&request.method) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "method '{}' is local-only and forbidden on encrypted remote RPC",
                    request.method
                ),
            ));
        }
        if e2ee_rpc_policy(&request.method).is_none() {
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
        let policy = authorize_remote_e2ee_rpc(&request.method, caller_is_owner, remote_control)?;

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

        let target = e2ee_feature_target(&request.method, &request.params);

        // Decision 1A Step 2: verify ExecutionIntentV2 (mandatory for Write lane) + ledger position.
        if policy.lane == E2eeRpcLane::Write && request.e2ee_intent.is_none() {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!(
                    "write-lane remote E2EE RPC '{}' requires ExecutionIntentV2",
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
            if !matches!(
                intent.kind,
                IntentKind::MemberMessage | IntentKind::PermissionResponse
            ) {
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
            let content_digest = canonical_intent_digest(&json!({
                "v": 1,
                "method": &request.method,
                "params": &request.params,
            }))?;
            let subject = ExecutionIntentSubject {
                kind: intent.kind,
                genesis: trust_state.genesis,
                workspace_id: request.workspace_id.0.clone(),
                target_machine_id: self.machine_id.0.clone(),
                scope,
                message_id: request.request_id.clone(),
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
            )
            .await?;

        let principal = VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId::local_default(),
            account_id: device.user_id.clone(),
            execution_user_id: device.user_id,
            device_pubkey_hex: request.requester_device_id_hex.clone(),
        };

        Ok(AuthorizedRemoteE2eeRequest {
            principal,
            policy,
            target,
            caller_is_owner,
            sharing_reason,
            sorbet_config_id,
        })
    }

    /// Authorizes `request` and executes `sorbet/*` or supported remote E2EE RPCs.
    pub async fn authorize_and_execute_async(
        &self,
        request: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let _auth = self.authorize_request_async(&request).await?;
        let trust = Arc::clone(&self.trust.read());

        if request.method.starts_with("sorbet/") {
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
            return execute_sorbet_control_command(
                sorbet,
                &self.store_mirror_sink,
                &request.workspace_id,
                &request.method,
                &request.params,
                unsealed,
            )
            .await;
        }

        match request.method.as_str() {
            "machine/ping" => Ok(json!({
                "type": "machine/ping_response",
                "machineId": self.machine_id.0,
                "requestId": request.request_id,
                "ok": true,
            })),
            "machine/status" => Ok(json!({
                "type": "machine/status_response",
                "machineId": self.machine_id.0,
                "ok": true,
            })),
            other => Err(PortError::capability_unavailable(&format!(
                "e2eeRpc:{other}"
            ))),
        }
    }
}
