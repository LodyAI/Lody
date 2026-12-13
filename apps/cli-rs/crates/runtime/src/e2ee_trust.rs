use crate::e2ee_gateway::{
    E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
};
use async_trait::async_trait;
use lody_core::e2ee::EXECUTION_INTENT_MAX_LEDGER_POSITION;
use lody_core::{MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, UserId, WorkspaceId};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::protocol::ledger::{
    DeviceKind, DeviceStatus, LedgerStateSnapshot, LedgerTip, LedgerView, RetainedStateExpectation,
    Role, UserId as LedgerUserId,
};
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

const ACCOUNT_ID_ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
const ACCOUNT_ID_MAX_CHARS: usize = 49;

/// Narrow read port for fetching signed `MachineSharingV4` heads and versions
/// from the backend control plane when non-owner members invoke remote RPCs.
#[async_trait]
pub trait MachineSharingReadPort: Send + Sync {
    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply>;

    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4>;
}

/// Decodes a canonical 32-byte ledger `userId` encoded as an account ID back to its
/// lowercase Crockford Base32 `accountUserId` string, or returns `None` when the
/// bytes are not a packed account ID.
pub fn account_id_from_ledger_user_id(user_id: &LedgerUserId) -> Option<String> {
    let char_len = usize::from(user_id[0]);
    if char_len == 0 || char_len > ACCOUNT_ID_MAX_CHARS {
        return None;
    }

    let total_bits = char_len * 5;
    let payload = &user_id[1..];
    for bit_idx in total_bits..(payload.len() * 8) {
        let byte_idx = bit_idx / 8;
        let bit_in_byte = 7 - (bit_idx % 8);
        if ((payload[byte_idx] >> bit_in_byte) & 1) != 0 {
            return None;
        }
    }

    let mut out = String::with_capacity(char_len);
    for idx in 0..char_len {
        let start_bit = idx * 5;
        let mut digit = 0u8;
        for offset in 0..5 {
            let bit_idx = start_bit + offset;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - (bit_idx % 8);
            let bit = (payload[byte_idx] >> bit_in_byte) & 1;
            digit = (digit << 1) | bit;
        }
        out.push(char::from(ACCOUNT_ID_ALPHABET[usize::from(digit)]));
    }

    let reencoded = encode_account_id_bytes(&out)?;
    if &reencoded == user_id {
        Some(out)
    } else {
        None
    }
}

/// Encodes an `accountUserId` lowercase Crockford Base32 string into the canonical
/// 32-byte ledger `userId` layout.
pub fn ledger_user_id_from_account_id(account_id: &str) -> PortResult<LedgerUserId> {
    encode_account_id_bytes(account_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "accountUserId must be 1..=49 lowercase Crockford base32 characters",
        )
    })
}

fn encode_account_id_bytes(account_id: &str) -> Option<LedgerUserId> {
    let raw = account_id.as_bytes();
    if raw.is_empty() || raw.len() > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let mut out = [0u8; 32];
    out[0] = u8::try_from(raw.len()).ok()?;
    for (idx, &ch) in raw.iter().enumerate() {
        let pos = ACCOUNT_ID_ALPHABET.iter().position(|&c| c == ch)?;
        let digit = u8::try_from(pos).ok()?;
        let start_bit = idx * 5;
        for offset in 0..5 {
            let bit_idx = start_bit + offset;
            let byte_idx = 1 + (bit_idx / 8);
            let bit_in_byte = 7 - (bit_idx % 8);
            let bit = (digit >> (4 - offset)) & 1;
            if bit != 0 {
                out[byte_idx] |= 1u8 << bit_in_byte;
            }
        }
    }
    Some(out)
}

#[derive(Clone)]
struct VerifiedWorkspaceLedger {
    ledger: LedgerView,
    snapshot: LedgerStateSnapshot,
    local_device_id: [u8; 32],
    generation: String,
    revoked_reason: Option<String>,
    rpc_secret_seeds: BTreeMap<String, Zeroizing<[u8; 32]>>,
    epoch_keys: BTreeMap<u32, Zeroizing<[u8; 32]>>,
}

#[derive(Default)]
struct LedgerTrustInner {
    workspaces: BTreeMap<WorkspaceId, VerifiedWorkspaceLedger>,
    user_id_overrides: BTreeMap<LedgerUserId, UserId>,
    machine_sharing_reader: Option<Arc<dyn MachineSharingReadPort>>,
}

/// Fail-closed production [`E2eeWorkspaceTrustPort`] backed by verified
/// [`LedgerView`] instances bound to the daemon's local `MachineId`.
///
/// Unconfigured workspaces return `Ok(None)` (or `Ok(false)` for tip checks),
/// revoked workspaces latch rejection and scrub retained key material, and
/// missing control-plane `MachineSharingV4` readers fail closed with
/// `CapabilityUnavailable`.
pub struct LedgerE2eeWorkspaceTrust {
    local_machine_id: MachineId,
    inner: RwLock<LedgerTrustInner>,
    invalidate_cache: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl LedgerE2eeWorkspaceTrust {
    pub fn new(local_machine_id: MachineId) -> Self {
        Self {
            local_machine_id,
            inner: RwLock::new(LedgerTrustInner::default()),
            invalidate_cache: None,
        }
    }

    pub fn with_machine_sharing_reader(mut self, reader: Arc<dyn MachineSharingReadPort>) -> Self {
        self.inner.get_mut().machine_sharing_reader = Some(reader);
        self
    }

    pub fn with_cache_invalidation(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.invalidate_cache = Some(hook);
        self
    }

    pub fn local_machine_id(&self) -> &MachineId {
        &self.local_machine_id
    }

    pub fn set_machine_sharing_reader(&self, reader: Option<Arc<dyn MachineSharingReadPort>>) {
        self.inner.write().machine_sharing_reader = reader;
        self.notify_cache_invalidation();
    }

    pub fn register_user_id_override(&self, ledger_user_id: LedgerUserId, user_id: UserId) {
        self.inner
            .write()
            .user_id_overrides
            .insert(ledger_user_id, user_id);
    }

    /// Restores retained v7 ledger bytes after checking expectation and admits
    /// the resulting [`LedgerView`] for `workspace_id`.
    pub fn apply_retained_state(
        &self,
        workspace_id: &WorkspaceId,
        bytes: &[u8],
        expected: &RetainedStateExpectation,
        budget: Option<usize>,
        profile: &ProtocolProfile,
    ) -> PortResult<E2eeWorkspaceTrustState> {
        let ledger = LedgerView::restore_retained_state(bytes, expected, budget, profile).map_err(
            |err| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("invalid retained E2EE workspace ledger state: {err}"),
                )
            },
        )?;
        self.apply_verified_ledger(workspace_id, ledger)
    }

    /// Admits or advances verified [`LedgerView`] trust state for `workspace_id`.
    ///
    /// Rejects non-continuations, genesis mismatches, missing owner records, and
    /// workspaces where `local_machine_id` is not an active admitted machine
    /// device. If an already-trusted workspace observes an advancing ledger
    /// that revokes or removes `local_machine_id`, revocation is latched and
    /// retained keys are cleared before returning `AuthRevoked`. Re-admission
    /// under a strictly newer `generation` clears revocation with fresh key
    /// slots, whereas keeping the same revoked `generation` remains denied.
    pub fn apply_verified_ledger(
        &self,
        workspace_id: &WorkspaceId,
        ledger: LedgerView,
    ) -> PortResult<E2eeWorkspaceTrustState> {
        let snapshot = ledger.inspect_state();
        let owner_valid = snapshot
            .members
            .get(&snapshot.owner)
            .is_some_and(|member| member.role == Role::Owner);
        if !owner_valid {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "verified workspace E2EE ledger has inconsistent owner membership state",
            ));
        }

        let active_local_machine = snapshot.devices.values().find(|dev| {
            dev.kind == DeviceKind::Machine
                && dev.machine_id.as_deref() == Some(self.local_machine_id.0.as_str())
                && snapshot.members.contains_key(&dev.membership_id)
        });

        let mut should_invalidate = false;
        let result = {
            let mut guard = self.inner.write();
            if let Some(prev) = guard.workspaces.get(workspace_id) {
                if prev.ledger.genesis() != ledger.genesis() {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "workspace E2EE ledger genesis does not match pinned trust anchor",
                    ));
                }
                if let Err(err) = prev.ledger.require_continuation(&ledger) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!("workspace E2EE ledger update is not a valid continuation: {err}"),
                    ));
                }
            }

            if let Some(local_dev) = active_local_machine {
                let local_device_id = local_dev.device_id;
                let generation_bytes = ledger
                    .historical_device(&local_device_id)
                    .and_then(|rec| rec.generation_id)
                    .unwrap_or(local_device_id);
                let generation = hex::encode(generation_bytes);

                let same_revoked_generation = guard.workspaces.get(workspace_id).and_then(|prev| {
                    prev.revoked_reason
                        .as_ref()
                        .filter(|_| prev.generation == generation)
                        .cloned()
                });

                if let Some(reason) = same_revoked_generation {
                    if let Some(existing) = guard.workspaces.get_mut(workspace_id) {
                        existing.ledger = ledger;
                        existing.snapshot = snapshot;
                        existing.rpc_secret_seeds.clear();
                        existing.epoch_keys.clear();
                    }
                    should_invalidate = true;
                    Err(PortError::auth_revoked(format!(
                        "workspace E2EE trust remains revoked under generation '{generation}': {reason}"
                    )))
                } else {
                    let (rpc_secret_seeds, epoch_keys) = match guard.workspaces.get(workspace_id) {
                        Some(prev)
                            if prev.revoked_reason.is_none() && prev.generation == generation =>
                        {
                            (prev.rpc_secret_seeds.clone(), prev.epoch_keys.clone())
                        }
                        Some(_) | None => (BTreeMap::new(), BTreeMap::new()),
                    };

                    let state = E2eeWorkspaceTrustState {
                        workspace_id: workspace_id.clone(),
                        genesis: ledger.genesis(),
                        owner_membership_id: hex::encode(snapshot.owner),
                        generation: generation.clone(),
                        protocol_profile: ledger.profile().clone(),
                    };

                    let entry = VerifiedWorkspaceLedger {
                        ledger,
                        snapshot,
                        local_device_id,
                        generation,
                        revoked_reason: None,
                        rpc_secret_seeds,
                        epoch_keys,
                    };
                    guard.workspaces.insert(workspace_id.clone(), entry);
                    should_invalidate = true;
                    Ok(state)
                }
            } else if let Some(existing) = guard.workspaces.get_mut(workspace_id) {
                existing.ledger = ledger;
                existing.snapshot = snapshot;
                existing.revoked_reason = Some(format!(
                    "local machine '{}' is no longer active in workspace ledger",
                    self.local_machine_id.0
                ));
                existing.rpc_secret_seeds.clear();
                existing.epoch_keys.clear();
                should_invalidate = true;
                Err(PortError::auth_revoked(format!(
                    "local machine '{}' was revoked or removed from workspace E2EE ledger",
                    self.local_machine_id.0
                )))
            } else {
                Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    format!(
                        "local machine '{}' is not an active machine device in workspace E2EE ledger",
                        self.local_machine_id.0
                    ),
                ))
            }
        };

        if should_invalidate {
            self.notify_cache_invalidation();
        }
        result
    }

    /// Latches revocation for `workspace_id`, clears retained key material, and
    /// invalidates host `MachineSharingV4` caches.
    pub fn mark_workspace_revoked(&self, workspace_id: &WorkspaceId, reason: impl Into<String>) {
        let reason_str = reason.into();
        let changed = {
            let mut guard = self.inner.write();
            if let Some(entry) = guard.workspaces.get_mut(workspace_id) {
                entry.revoked_reason = Some(reason_str);
                entry.rpc_secret_seeds.clear();
                entry.epoch_keys.clear();
                true
            } else {
                false
            }
        };
        if changed {
            self.notify_cache_invalidation();
        }
    }

    /// Removes all trust and secret material for `workspace_id` (for explicit
    /// workspace unbind/reset flows).
    pub fn remove_workspace(&self, workspace_id: &WorkspaceId) {
        let removed = self.inner.write().workspaces.remove(workspace_id).is_some();
        if removed {
            self.notify_cache_invalidation();
        }
    }

    /// Registers an RPC secret v2 seed for an already verified, unrevoked workspace.
    pub fn set_rpc_secret_seed(
        &self,
        workspace_id: &WorkspaceId,
        key_id: impl Into<String>,
        seed: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        let key_id = key_id.into();
        if key_id.trim().is_empty() || key_id.len() > 128 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "rpc_secret key_id must be 1..=128 bytes",
            ));
        }
        let mut guard = self.inner.write();
        let entry = require_active_entry_mut(&mut guard.workspaces, workspace_id)?;
        entry.rpc_secret_seeds.insert(key_id, seed);
        Ok(())
    }

    /// Registers a content epoch key for an already verified, unrevoked workspace.
    pub fn set_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
        key: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        let mut guard = self.inner.write();
        let entry = require_active_entry_mut(&mut guard.workspaces, workspace_id)?;
        entry.epoch_keys.insert(epoch, key);
        Ok(())
    }

    /// Returns the admitted local machine `deviceId` (32 bytes) when verified
    /// and unrevoked.
    pub fn local_device_id(&self, workspace_id: &WorkspaceId) -> PortResult<Option<[u8; 32]>> {
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(None);
        };
        ensure_entry_unrevoked(entry)?;
        Ok(Some(entry.local_device_id))
    }

    fn notify_cache_invalidation(&self) {
        if let Some(hook) = &self.invalidate_cache {
            hook();
        }
    }

    fn resolve_user_id(
        &self,
        overrides: &BTreeMap<LedgerUserId, UserId>,
        raw: &LedgerUserId,
    ) -> UserId {
        if let Some(explicit) = overrides.get(raw) {
            return explicit.clone();
        }
        if let Some(account_id) = account_id_from_ledger_user_id(raw) {
            return UserId(account_id);
        }
        UserId(hex::encode(raw))
    }

    fn validate_machine_sharing_scope_and_reader(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<Arc<dyn MachineSharingReadPort>> {
        scope.validate()?;
        if scope.machine_id != self.local_machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "machine sharing scope machine_id does not match local daemon",
            ));
        }

        let reader = {
            let guard = self.inner.read();
            let entry = guard.workspaces.get(&scope.workspace_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "workspace E2EE trust anchor is not verified",
                )
            })?;
            ensure_entry_unrevoked(entry)?;
            if hex::encode(entry.ledger.genesis()) != scope.genesis_hash {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "machine sharing scope genesis_hash mismatch",
                ));
            }
            if hex::encode(entry.snapshot.owner) != scope.owner_membership_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "machine sharing scope owner_membership_id mismatch",
                ));
            }
            if entry.generation != scope.generation {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "machine sharing scope generation does not match active machine ledger record",
                ));
            }
            guard.machine_sharing_reader.clone()
        };

        reader.ok_or_else(|| {
            PortError::capability_unavailable(
                "e2eeMachineSharing: control-plane policy reader is not connected",
            )
        })
    }
}

fn ensure_entry_unrevoked(entry: &VerifiedWorkspaceLedger) -> PortResult<()> {
    if let Some(reason) = &entry.revoked_reason {
        return Err(PortError::auth_revoked(format!(
            "workspace E2EE trust revoked: {reason}"
        )));
    }
    Ok(())
}

fn require_active_entry_mut<'a>(
    workspaces: &'a mut BTreeMap<WorkspaceId, VerifiedWorkspaceLedger>,
    workspace_id: &WorkspaceId,
) -> PortResult<&'a mut VerifiedWorkspaceLedger> {
    let entry = workspaces.get_mut(workspace_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unauthorized,
            "workspace E2EE trust anchor is not verified",
        )
    })?;
    ensure_entry_unrevoked(entry)?;
    Ok(entry)
}

#[async_trait]
impl E2eeWorkspaceTrustPort for LedgerE2eeWorkspaceTrust {
    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(None);
        };
        ensure_entry_unrevoked(entry)?;
        Ok(Some(E2eeWorkspaceTrustState {
            workspace_id: workspace_id.clone(),
            genesis: entry.ledger.genesis(),
            owner_membership_id: hex::encode(entry.snapshot.owner),
            generation: entry.generation.clone(),
            protocol_profile: entry.ledger.profile().clone(),
        }))
    }

    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(None);
        };
        ensure_entry_unrevoked(entry)?;

        match entry.ledger.classify_device(device_id) {
            DeviceStatus::Unknown => Ok(None),
            DeviceStatus::Active => {
                let dev = entry.ledger.active_device(device_id).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "ledger reported active device missing from active table",
                    )
                })?;
                let member = entry
                    .snapshot
                    .members
                    .get(&dev.membership_id)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "ledger active device membership missing from member table",
                        )
                    })?;
                let user_id = self.resolve_user_id(&guard.user_id_overrides, &member.user_id);
                let is_recovery = dev.kind == DeviceKind::Recovery;
                let is_owner = dev.kind == DeviceKind::Personal
                    && dev.membership_id == entry.snapshot.owner
                    && member.role == Role::Owner;
                Ok(Some(E2eeLedgerDeviceRecord {
                    device_id: *device_id,
                    membership_id: hex::encode(dev.membership_id),
                    user_id,
                    is_owner,
                    is_recovery,
                    revoked: false,
                    signing_public_key: dev.key_bundle.signing_public_key().to_vec(),
                }))
            }
            DeviceStatus::Revoked | DeviceStatus::MemberRemoved => {
                let hist = entry.ledger.historical_device(device_id).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "ledger reported retired device missing from history table",
                    )
                })?;
                let raw_user_id = entry
                    .snapshot
                    .members
                    .get(&hist.membership_id)
                    .map(|member| member.user_id)
                    .or_else(|| {
                        entry.ledger.tables().ok().and_then(|tables| {
                            tables
                                .memberships
                                .into_iter()
                                .find(|m| m.membership_id == hist.membership_id)
                                .map(|m| m.user_id)
                        })
                    });
                let user_id = match raw_user_id {
                    Some(uid) => self.resolve_user_id(&guard.user_id_overrides, &uid),
                    None => UserId(hex::encode(hist.membership_id)),
                };
                Ok(Some(E2eeLedgerDeviceRecord {
                    device_id: *device_id,
                    membership_id: hex::encode(hist.membership_id),
                    user_id,
                    is_owner: false,
                    is_recovery: hist.kind == DeviceKind::Recovery,
                    revoked: true,
                    signing_public_key: hist.signing_public_key.clone(),
                }))
            }
        }
    }

    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        if ledger_position > EXECUTION_INTENT_MAX_LEDGER_POSITION {
            return Ok(false);
        }
        let Some(length) = ledger_position.checked_add(1) else {
            return Ok(false);
        };
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(false);
        };
        ensure_entry_unrevoked(entry)?;
        Ok(entry.ledger.has_verified_tip(LedgerTip {
            head: *ledger_head,
            length,
        }))
    }

    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(None);
        };
        ensure_entry_unrevoked(entry)?;
        Ok(entry.rpc_secret_seeds.get(key_id).cloned())
    }

    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let guard = self.inner.read();
        let Some(entry) = guard.workspaces.get(workspace_id) else {
            return Ok(None);
        };
        ensure_entry_unrevoked(entry)?;
        Ok(entry.epoch_keys.get(&epoch).cloned())
    }

    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        let reader = self.validate_machine_sharing_scope_and_reader(scope)?;
        reader.read_machine_sharing_head(scope).await
    }

    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        let reader = self.validate_machine_sharing_scope_and_reader(scope)?;
        reader.read_machine_sharing_version(scope, revision).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee_gateway::E2eeRemoteRpcGateway;
    use crate::machine_agent_config::FleetWorkspaceTable;
    use crate::sorbet_bridge::DaemonStoreMirrorSink;
    use lody_agent::UnavailableSorbetControl;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_core::{
        MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineExecutionAllowReason,
        MachineSharingOuterEnvelope, MachineSharingPolicyBody,
        seal_machine_sharing_frame_v1_with_nonce,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{ClockPort, DataPlaneSyncPort, EnginePort, VirtualClock};
    use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
    use loro_e2ee_core::pq_sig::{RND_LEN, composite_sign, derive_device_p384_key};
    use loro_e2ee_core::protocol::ledger::{
        DeviceKeySet, KeyBundle, MemberAdmission, Operation, derive_device_key_set,
        sign_genesis_record_with_rnd, sign_ordinary_record_with_rnd,
    };
    use serde_json::json;
    use sha2::{Digest, Sha256};

    struct DeviceKeys {
        sig_seed: [u8; 32],
        key_set: DeviceKeySet,
    }

    fn derive_test_device(seed_byte: u8, profile: &ProtocolProfile) -> DeviceKeys {
        let sig_seed = [seed_byte; 32];
        let enc_seed = [seed_byte.wrapping_add(0x40); 32];
        let tr_seed = [seed_byte.wrapping_add(0x80); 32];
        let key_set = derive_device_key_set(&sig_seed, &enc_seed, &tr_seed, profile)
            .expect("derive device keys");
        DeviceKeys { sig_seed, key_set }
    }

    struct LedgerChainBuilder {
        profile: ProtocolProfile,
        genesis: [u8; 32],
        records: Vec<Vec<u8>>,
        last_hash: [u8; 32],
    }

    impl LedgerChainBuilder {
        fn new(owner: &DeviceKeys, owner_user_id: [u8; 32], owner_membership_id: [u8; 16]) -> Self {
            let profile = ProtocolProfile::lody_v1();
            let (genesis_bytes, genesis_hash) = sign_genesis_record_with_rnd(
                &owner.sig_seed,
                &owner.key_set.bundle,
                &owner_user_id,
                &owner_membership_id,
                &[0x01u8; 32],
                &[0u8; RND_LEN],
                &profile,
            )
            .expect("sign genesis");

            let (caps_bytes, caps_hash) = sign_ordinary_record_with_rnd(
                &owner.sig_seed,
                &owner.key_set.device_id,
                &genesis_hash,
                &Operation::DeclareCapabilities {
                    capabilities: vec![1, 2],
                },
                &[0u8; RND_LEN],
                &profile,
            )
            .expect("sign DeclareCapabilities");

            Self {
                profile,
                genesis: genesis_hash,
                records: vec![genesis_bytes, caps_bytes],
                last_hash: caps_hash,
            }
        }

        fn append(&mut self, signer: &DeviceKeys, op: Operation) -> [u8; 32] {
            let (bytes, hash) = sign_ordinary_record_with_rnd(
                &signer.sig_seed,
                &signer.key_set.device_id,
                &self.last_hash,
                &op,
                &[0u8; RND_LEN],
                &self.profile,
            )
            .expect("sign ordinary record");
            self.records.push(bytes);
            self.last_hash = hash;
            hash
        }

        fn verify_view(&self) -> LedgerView {
            let refs: Vec<&[u8]> = self.records.iter().map(Vec::as_slice).collect();
            let tip = LedgerTip {
                head: self.last_hash,
                length: self.records.len() as u64,
            };
            LedgerView::verify_ledger(self.genesis, &refs, tip, &self.profile)
                .expect("verify ledger")
        }

        fn last_position(&self) -> u64 {
            (self.records.len() - 1) as u64
        }
    }

    struct StubMachineSharingReader {
        head: MachineSharingReadHeadReply,
        version: Option<MachineSharingV4>,
    }

    #[async_trait]
    impl MachineSharingReadPort for StubMachineSharingReader {
        async fn read_machine_sharing_head(
            &self,
            _scope: &MachineSharingScope,
        ) -> PortResult<MachineSharingReadHeadReply> {
            Ok(self.head.clone())
        }

        async fn read_machine_sharing_version(
            &self,
            _scope: &MachineSharingScope,
            _revision: u64,
        ) -> PortResult<MachineSharingV4> {
            self.version.clone().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "requested machine sharing version not found",
                )
            })
        }
    }

    fn build_content_v1_sharing_reply(
        owner: &DeviceKeys,
        scope: &MachineSharingScope,
        shared_with_team: bool,
        epoch_key: &[u8; 32],
    ) -> MachineSharingReadHeadReply {
        let profile = ProtocolProfile::lody_v1();
        let req_id = hex::encode([0x5Au8; 16]);
        let body = MachineSharingPolicyBody {
            scope: scope.clone(),
            revision: 1,
            previous_digest: None,
            shared_with_team,
            projects: Vec::new(),
            signer: hex::encode(owner.key_set.device_id),
            issued_at: 1_760_000_000_005,
            request_id: req_id.clone(),
            sessions: Vec::new(),
        };
        let policy_bytes = body.encode_cbor().expect("encode policy");
        let sig = composite_sign(
            &owner.sig_seed,
            &profile,
            &[0u8; RND_LEN],
            MACHINE_SHARING_V4_DOMAIN,
            &policy_bytes,
        )
        .expect("sign MachineSharingV4");
        let outer = MachineSharingOuterEnvelope {
            policy_bytes,
            control_public_key: owner.key_set.bundle.control_public_key().to_vec(),
            device_signing_public_key: owner.key_set.bundle.signing_public_key().to_vec(),
            encryption_public_key: owner.key_set.bundle.encryption_public_key().to_vec(),
            transport_public_key: owner.key_set.bundle.transport_public_key().to_vec(),
            composite_signature: sig.to_vec(),
        };
        let p384 = derive_device_p384_key(&owner.sig_seed, &profile);
        let frame = seal_machine_sharing_frame_v1_with_nonce(
            scope,
            1,
            epoch_key,
            &owner.key_set.device_id,
            p384.private_scalar().as_slice(),
            &outer,
            &[0x61u8; CONTENT_NONCE_BYTES],
        )
        .expect("seal MachineSharingV4 content frame");
        let digest = hex::encode(Sha256::digest(&frame));
        let original = MachineSharingV4 {
            version: MACHINE_SHARING_V4_VERSION,
            scope: scope.clone(),
            revision: 1,
            digest: digest.clone(),
            previous_digest: None,
            request_id: req_id,
            frame_hex: hex::encode(frame),
        };
        MachineSharingReadHeadReply::Active {
            scope: scope.clone(),
            revision: 1,
            digest,
            inline_version: Some(Box::new(original)),
        }
    }

    fn build_gateway(
        machine_id: MachineId,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        trust: Arc<LedgerE2eeWorkspaceTrust>,
    ) -> E2eeRemoteRpcGateway {
        let hub = LoroEngineHub::in_memory(machine_id.clone());
        hub.configure_workspace_e2ee(workspace_id, genesis, [0x09u8; 32], &[])
            .expect("configure encrypted workspace");
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let data_plane = Arc::new(parking_lot::RwLock::new(Some(
            hub as Arc<dyn DataPlaneSyncPort>,
        )));
        let workspaces = Arc::new(parking_lot::RwLock::new(FleetWorkspaceTable::default()));
        let push_sink = Arc::new(parking_lot::RwLock::new(None));
        let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
            machine_id.clone(),
            Arc::clone(&clock),
            workspaces,
            Arc::clone(&data_plane),
            push_sink,
        ));
        E2eeRemoteRpcGateway::new(
            machine_id,
            clock,
            engine,
            data_plane,
            trust,
            Arc::new(UnavailableSorbetControl),
            mirror_sink,
        )
    }

    #[test]
    fn account_user_id_round_trip_and_invalid_padding_rejected() {
        let account = "user0123456789abcdefghjkmnpqrstvwxyz";
        let bytes = ledger_user_id_from_account_id(account).expect("encode accountUserId");
        assert_eq!(
            account_id_from_ledger_user_id(&bytes).as_deref(),
            Some(account)
        );

        let mut dirty_padding = bytes;
        dirty_padding[31] |= 0x01;
        assert_eq!(account_id_from_ledger_user_id(&dirty_padding), None);

        let mut zero_len = bytes;
        zero_len[0] = 0;
        assert_eq!(account_id_from_ledger_user_id(&zero_len), None);

        assert!(ledger_user_id_from_account_id("UPPERCASE").is_err());
        assert!(ledger_user_id_from_account_id("has_illegal_i").is_err());
    }

    #[test]
    fn ledger_trust_enforces_local_machine_admission_roles_positions_and_continuation() {
        let profile = ProtocolProfile::lody_v1();
        let local_machine = MachineId("machine-local-1".to_string());
        let workspace_id = WorkspaceId("ws-ledger-trust-1".to_string());

        let owner_uid = ledger_user_id_from_account_id("owneracct01").expect("owner uid");
        let member_uid = ledger_user_id_from_account_id("memberacct02").expect("member uid");
        let owner_mem = [0x10u8; 16];
        let member_mem = [0x20u8; 16];

        let owner = derive_test_device(0x01, &profile);
        let machine_dev = derive_test_device(0x02, &profile);
        let recovery_dev = derive_test_device(0x03, &profile);
        let member_dev = derive_test_device(0x04, &profile);
        let other_machine = derive_test_device(0x05, &profile);

        let mut chain = LedgerChainBuilder::new(&owner, owner_uid, owner_mem);
        let trust = LedgerE2eeWorkspaceTrust::new(local_machine.clone());

        // Before local machine is admitted, trust rejects fail-closed and retains nothing.
        let un_admitted_view = chain.verify_view();
        let err = trust
            .apply_verified_ledger(&workspace_id, un_admitted_view)
            .expect_err("unadmitted local machine must be rejected");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
        assert!(
            trust
                .workspace_trust(&workspace_id)
                .expect("read")
                .is_none()
        );

        // Admit another machine only — still must fail for `local_machine`.
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: KeyBundle::from_parts(
                    other_machine.key_set.bundle.control_public_key(),
                    other_machine.key_set.bundle.signing_public_key(),
                    other_machine.key_set.bundle.encryption_public_key(),
                    other_machine.key_set.bundle.transport_public_key(),
                )
                .expect("bundle"),
                possession_digest: [0xA1u8; 32],
                machine_id: Some("machine-other-9".to_string()),
                replaces: None,
            },
        );
        assert_eq!(
            trust
                .apply_verified_ledger(&workspace_id, chain.verify_view())
                .expect_err("other machine must not satisfy local machine")
                .kind,
            PortErrorKind::Unauthorized
        );

        // Admit local machine + recovery device + member personal device.
        let snapshot_before_local = chain.verify_view();
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_dev.key_set.bundle.clone(),
                possession_digest: [0xA2u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
        );
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Recovery,
                key_bundle: recovery_dev.key_set.bundle.clone(),
                possession_digest: [0xA3u8; 32],
                machine_id: None,
                replaces: None,
            },
        );
        chain.append(
            &owner,
            Operation::AdmitMember {
                membership_id: member_mem,
                request: MemberAdmission {
                    request_id: [0x44u8; 16],
                    user_id: member_uid,
                    key_bundle: member_dev.key_set.bundle.clone(),
                    expires_at: None,
                    possession_digest: [0xA4u8; 32],
                },
            },
        );
        let admitted_view = chain.verify_view();
        let valid_pos = chain.last_position();
        let valid_head = chain.last_hash;

        let state = trust
            .apply_verified_ledger(&workspace_id, admitted_view)
            .expect("admitted local machine succeeds");
        assert_eq!(state.genesis, chain.genesis);
        assert_eq!(state.owner_membership_id, hex::encode(owner_mem));
        assert_eq!(state.generation, hex::encode(machine_dev.key_set.device_id));

        // Owner personal device resolves as active owner.
        let owner_rec = trust
            .resolve_device(&workspace_id, &owner.key_set.device_id)
            .expect("resolve owner")
            .expect("owner present");
        assert!(owner_rec.is_owner);
        assert!(!owner_rec.is_recovery);
        assert!(!owner_rec.revoked);
        assert_eq!(owner_rec.user_id, UserId("owneracct01".to_string()));

        // Local machine device never escalates to personal owner privileges.
        let local_rec = trust
            .resolve_device(&workspace_id, &machine_dev.key_set.device_id)
            .expect("resolve local machine")
            .expect("machine present");
        assert!(!local_rec.is_owner);
        assert!(!local_rec.is_recovery);
        assert!(!local_rec.revoked);

        // Recovery device is flagged recovery and not owner.
        let rec_dev = trust
            .resolve_device(&workspace_id, &recovery_dev.key_set.device_id)
            .expect("resolve recovery")
            .expect("recovery present");
        assert!(rec_dev.is_recovery);
        assert!(!rec_dev.is_owner);

        // Non-owner member resolves to decoded accountUserId and is_owner = false.
        let mem_rec = trust
            .resolve_device(&workspace_id, &member_dev.key_set.device_id)
            .expect("resolve member")
            .expect("member present");
        assert_eq!(mem_rec.user_id, UserId("memberacct02".to_string()));
        assert!(!mem_rec.is_owner);
        assert!(!mem_rec.revoked);

        // Position verification checks verified tips and rejects > MAX_SAFE_INT or forged head.
        assert!(
            trust
                .verify_ledger_position(&workspace_id, valid_pos, &valid_head)
                .expect("verify pos")
        );
        assert!(
            !trust
                .verify_ledger_position(&workspace_id, valid_pos, &[0xFFu8; 32])
                .expect("forged head fails")
        );
        assert!(
            !trust
                .verify_ledger_position(
                    &workspace_id,
                    EXECUTION_INTENT_MAX_LEDGER_POSITION + 1,
                    &valid_head
                )
                .expect("unsafe int position fails")
        );

        // Rollback to an earlier view must be rejected as Conflict.
        let rollback_err = trust
            .apply_verified_ledger(&workspace_id, snapshot_before_local)
            .expect_err("rollback must be rejected");
        assert_eq!(rollback_err.kind, PortErrorKind::Conflict);
    }

    #[tokio::test]
    async fn gateway_enforces_revocation_cache_invalidation_and_missing_policy_reader() {
        let profile = ProtocolProfile::lody_v1();
        let local_machine = MachineId("machine-local-gw".to_string());
        let workspace_id = WorkspaceId("ws-ledger-gw-1".to_string());

        let owner_uid = ledger_user_id_from_account_id("owneracct01").expect("owner uid");
        let member_uid = ledger_user_id_from_account_id("memberacct02").expect("member uid");
        let owner_mem = [0x11u8; 16];
        let member_mem = [0x22u8; 16];

        let owner = derive_test_device(0x11, &profile);
        let machine_dev = derive_test_device(0x12, &profile);
        let member_dev = derive_test_device(0x13, &profile);

        let mut chain = LedgerChainBuilder::new(&owner, owner_uid, owner_mem);
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_dev.key_set.bundle.clone(),
                possession_digest: [0xB1u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
        );
        chain.append(
            &owner,
            Operation::AdmitMember {
                membership_id: member_mem,
                request: MemberAdmission {
                    request_id: [0x55u8; 16],
                    user_id: member_uid,
                    key_bundle: member_dev.key_set.bundle.clone(),
                    expires_at: None,
                    possession_digest: [0xB2u8; 32],
                },
            },
        );

        let invalidations = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let invalidations_hook = Arc::clone(&invalidations);
        let trust = Arc::new(
            LedgerE2eeWorkspaceTrust::new(local_machine.clone()).with_cache_invalidation(Arc::new(
                move || {
                    invalidations_hook.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                },
            )),
        );
        let state = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect("admit workspace");
        let epoch_key = [0x42u8; 32];
        trust
            .set_epoch_key(&workspace_id, 1, Zeroizing::new(epoch_key))
            .expect("set epoch key");
        assert_eq!(invalidations.load(std::sync::atomic::Ordering::SeqCst), 1);

        let gateway = build_gateway(
            local_machine.clone(),
            &workspace_id,
            chain.genesis,
            Arc::clone(&trust),
        );
        gateway.set_remote_control_enabled(false);

        // Even with remote control disabled, verified owner can invoke machine/ping.
        let owner_ping = RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: local_machine.clone(),
            request_id: "req-owner-ping".to_string(),
            method: "machine/ping".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(owner.key_set.device_id),
            e2ee_intent: None,
        };
        let pong = gateway
            .authorize_and_execute_async(owner_ping.clone())
            .await
            .expect("verified owner ping succeeds");
        assert_eq!(pong["ok"], json!(true));

        // Remote-control business method remains fail-closed while disabled.
        let remote_ctl_err = gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: workspace_id.clone(),
                machine_id: local_machine.clone(),
                request_id: "req-remote-steer".to_string(),
                method: "session/steer".to_string(),
                params: json!({"sessionId": "s1", "text": "hi"}),
                requester_device_id_hex: hex::encode(owner.key_set.device_id),
                e2ee_intent: None,
            })
            .await
            .expect_err("remote control disabled must reject session/steer");
        assert_eq!(remote_ctl_err.kind, PortErrorKind::CapabilityUnavailable);

        // Non-owner fails closed cleanly when control-plane MachineSharingReadPort is absent.
        let member_ping = RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: local_machine.clone(),
            request_id: "req-member-ping-no-reader".to_string(),
            method: "machine/ping".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(member_dev.key_set.device_id),
            e2ee_intent: None,
        };
        let no_reader_err = gateway
            .authorize_request_async(&member_ping)
            .await
            .expect_err("member ping without policy reader must fail closed");
        assert_eq!(no_reader_err.kind, PortErrorKind::CapabilityUnavailable);

        // Attaching a verified MachineSharingReadPort allows Team ping once policy is opened.
        let ms_scope = MachineSharingScope {
            workspace_id: workspace_id.clone(),
            genesis_hash: hex::encode(chain.genesis),
            machine_id: local_machine.clone(),
            owner_membership_id: hex::encode(owner_mem),
            generation: state.generation.clone(),
        };
        trust.set_machine_sharing_reader(Some(Arc::new(StubMachineSharingReader {
            head: build_content_v1_sharing_reply(&owner, &ms_scope, true, &epoch_key),
            version: None,
        })));
        let member_auth = gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                request_id: "req-member-ping-with-reader".to_string(),
                ..member_ping.clone()
            })
            .await
            .expect("member ping succeeds with verified Team sharing policy");
        assert_eq!(
            member_auth.sharing_reason,
            MachineExecutionAllowReason::Team
        );

        // Advancing the ledger to revoke the local machine latches revocation and scrubs keys.
        chain.append(
            &owner,
            Operation::RevokeDevice {
                target: machine_dev.key_set.device_id,
            },
        );
        let revoke_err = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect_err("revoking local machine returns AuthRevoked");
        assert_eq!(revoke_err.kind, PortErrorKind::Unauthorized);
        assert!(revoke_err.disposition().is_auth_revoked());
        assert_eq!(invalidations.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert!(
            trust
                .workspace_epoch_key(&workspace_id, 1)
                .expect_err("revoked trust blocks epoch key access")
                .disposition()
                .is_auth_revoked()
        );
        let post_revoke_err = gateway
            .authorize_request_async(&owner_ping)
            .await
            .expect_err("revoked machine trust blocks subsequent remote RPC");
        assert!(post_revoke_err.disposition().is_auth_revoked());
    }

    #[test]
    fn admit_revoke_and_readmit_with_new_generation_clears_revocation_while_old_stays_rejected() {
        let profile = ProtocolProfile::lody_v1();
        let local_machine = MachineId("machine-local-rejoin".to_string());
        let workspace_id = WorkspaceId("ws-ledger-rejoin".to_string());
        let owner_uid = ledger_user_id_from_account_id("owneracct01").expect("owner uid");
        let owner_mem = [0x31u8; 16];

        let owner = derive_test_device(0x21, &profile);
        let machine_v1 = derive_test_device(0x22, &profile);
        let machine_v2 = derive_test_device(0x23, &profile);
        let recovery_dev = derive_test_device(0x24, &profile);
        let recovery_dev_b = derive_test_device(0x25, &profile);

        let mut chain = LedgerChainBuilder::new(&owner, owner_uid, owner_mem);
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_v1.key_set.bundle.clone(),
                possession_digest: [0xC1u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
        );

        let trust = LedgerE2eeWorkspaceTrust::new(local_machine.clone());
        let state_v1 = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect("initial machine_v1 admission succeeds");
        assert_eq!(
            state_v1.generation,
            hex::encode(machine_v1.key_set.device_id)
        );
        trust
            .set_epoch_key(&workspace_id, 1, Zeroizing::new([0x77u8; 32]))
            .expect("attach gen1 epoch key");
        trust
            .set_rpc_secret_seed(&workspace_id, "key-gen1", Zeroizing::new([0x88u8; 32]))
            .expect("attach gen1 rpc secret seed");

        // Mark revoked while still on gen1 (same generation) -> subsequent continuation on same gen1 stays rejected.
        trust.mark_workspace_revoked(&workspace_id, "client reported pending_wipe");
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Recovery,
                key_bundle: recovery_dev.key_set.bundle.clone(),
                possession_digest: [0xC2u8; 32],
                machine_id: None,
                replaces: None,
            },
        );
        let same_gen_err = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect_err("advancing continuation under same revoked generation must stay rejected");
        assert!(same_gen_err.disposition().is_auth_revoked());
        assert!(
            trust
                .workspace_trust(&workspace_id)
                .expect_err("workspace_trust stays revoked under old generation")
                .disposition()
                .is_auth_revoked()
        );

        // Revoke machine_v1 in the ledger, advance unrelated record while absent -> stays revoked.
        chain.append(
            &owner,
            Operation::RevokeDevice {
                target: machine_v1.key_set.device_id,
            },
        );
        let ledger_revoke_err = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect_err("ledger revocation returns AuthRevoked");
        assert!(ledger_revoke_err.disposition().is_auth_revoked());

        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Recovery,
                key_bundle: recovery_dev_b.key_set.bundle.clone(),
                possession_digest: [0xC3u8; 32],
                machine_id: None,
                replaces: None,
            },
        );
        assert!(
            trust
                .apply_verified_ledger(&workspace_id, chain.verify_view())
                .expect_err("absent machine stays revoked")
                .disposition()
                .is_auth_revoked()
        );

        // Re-admit local machine with fresh keys -> new generation clears revocation without leaking old keys.
        chain.append(
            &owner,
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_v2.key_set.bundle.clone(),
                possession_digest: [0xC4u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
        );
        let state_v2 = trust
            .apply_verified_ledger(&workspace_id, chain.verify_view())
            .expect("re-admission under new generation clears revocation");
        assert_eq!(
            state_v2.generation,
            hex::encode(machine_v2.key_set.device_id)
        );
        assert_ne!(state_v2.generation, state_v1.generation);

        let recovered = trust
            .workspace_trust(&workspace_id)
            .expect("workspace_trust succeeds after new-gen admission")
            .expect("workspace_trust returns Some");
        assert_eq!(recovered.generation, state_v2.generation);
        assert!(
            trust
                .workspace_epoch_key(&workspace_id, 1)
                .expect("read epoch key")
                .is_none(),
            "old generation epoch keys must not survive across re-admission"
        );
        assert!(
            trust
                .rpc_secret_seed_for_key(&workspace_id, "key-gen1")
                .expect("read rpc secret seed")
                .is_none(),
            "old generation rpc_secret seeds must not survive across re-admission"
        );
    }
}
