use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_APPROVAL, E2EE_REASON_AWAITING_KEYS,
    E2EE_REASON_PAIRING, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_SEALING_HELD,
    E2EE_REASON_UPGRADE_REQUIRED,
};
use crate::e2ee_adapter::{ClockPortE2eeClock, ControlBackendE2eeAdapter, HostBridgeKekAdapter};
use crate::host_bridge::ClientHostBridge;
use crate::port::{ClientReply, E2eeState};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use lody_core::LodyControlBackend;
use lody_ports::{
    ClockPort, ErrorCode, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded, encode_bounded};
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    KeyBundle, LedgerTip, MembershipId, RequestId, Role, UserId,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::MemberOfferMode;
use loro_e2ee::loro_e2ee_core::protocol::vault::{verify_passkey_prf, verify_passkey_registration};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    BackendError, CoreLedgerVerifier, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, E2eeStore,
    EPOCH_WRITE_GRACE_MS, KekError, KeyringError, LedgerCheckpointPayload, LedgerVerifier,
    PendingPairingSession, RepoClientKeyringSync, RepoClientNamespaceWiper, RotationKind,
    RuntimeError, SafetyFlags, StoreError, WipeReason,
};
use loro_repo_client::RepoClient;
use parking_lot::RwLock;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

const REPLY_SCHEMA_VERSION: u32 = 1;
const DEFAULT_KEK_ID: &str = "e2ee-dek-v1";
const DEFAULT_WRITER_ID: &str = "default";
const DEFAULT_PAIRING_TTL_MS: u64 = 300_000;
const DEFAULT_OFFER_TTL_MS: u64 = 86_400_000;

struct PendingPairingEntry {
    session: PendingPairingSession,
    member_id: MembershipId,
    genesis: GroupId,
}

#[derive(Clone, Debug, Default)]
struct CachedWorkspaceFlags {
    initialized: bool,
    locked: bool,
    upgrade_required: bool,
    upgrade_detail: Option<String>,
    pending_wipe: Option<WipeReason>,
    revoked_reason: Option<WipeReason>,
    sealing_held: bool,
    receiving_held: bool,
    awaiting_approval_channel: Option<String>,
    awaiting_keys: bool,
    in_write_grace: bool,
    grace_remaining_ms: Option<u64>,
    write_grace_deadline_ms: Option<u64>,
    ledger_epoch: Option<u32>,
    seal_epoch: Option<u32>,
    last_monotonic_ms: Option<u64>,
}

struct WorkspaceEntry {
    runtime: Arc<E2eeRuntime>,
    pending_pairing: Option<PendingPairingEntry>,
    revoked_reason: Option<WipeReason>,
    key_id: String,
}

type E2eeEventSink = Arc<dyn Fn(E2eeState) + Send + Sync>;

/// Real E2EE 0.21 client engine implementing [`ClientE2eeEngine`] over [`loro_e2ee::E2eeRuntime`],
/// [`ControlBackendE2eeAdapter`], [`HostBridgeKekAdapter`], [`RepoClientKeyringSync`],
/// and [`RepoClientNamespaceWiper`].
pub struct LoroE2eeRuntimeEngine {
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
    store: Arc<dyn E2eeStore>,
    blind_backend: Option<Arc<dyn E2eeBackend>>,
    keyring_sync: Arc<RepoClientKeyringSync>,
    wiper: Arc<RepoClientNamespaceWiper>,
    verifier: Arc<dyn LedgerVerifier>,
    event_sink: RwLock<Option<E2eeEventSink>>,
    pins: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    cached_flags: RwLock<BTreeMap<WorkspaceId, CachedWorkspaceFlags>>,
    workspaces: AsyncMutex<BTreeMap<WorkspaceId, WorkspaceEntry>>,
}

impl std::fmt::Debug for LoroE2eeRuntimeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoroE2eeRuntimeEngine")
            .field(
                "server_id",
                &self.control_backend.profile().server_id.as_str(),
            )
            .field("pinned_workspaces", &self.pins.read().len())
            .finish()
    }
}

impl LoroE2eeRuntimeEngine {
    /// Creates a [`LoroE2eeRuntimeEngine`] backed by `RepoClient`, `LodyControlBackend`,
    /// `ClientHostBridge`, injected `E2eeStore`, and `ClockPort`.
    pub fn new(
        repo_client: Arc<RepoClient>,
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        store: Arc<dyn E2eeStore>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let keyring_sync = Arc::new(RepoClientKeyringSync::new(Arc::clone(&repo_client)));
        let wiper = Arc::new(RepoClientNamespaceWiper::new(Arc::clone(&repo_client)));
        Self {
            repo_client,
            control_backend,
            host_bridge,
            clock,
            store,
            blind_backend: None,
            keyring_sync,
            wiper,
            verifier: Arc::new(CoreLedgerVerifier::default()),
            event_sink: RwLock::new(None),
            pins: RwLock::new(BTreeMap::new()),
            cached_flags: RwLock::new(BTreeMap::new()),
            workspaces: AsyncMutex::new(BTreeMap::new()),
        }
    }

    /// Attaches a blind [`E2eeBackend`] (for example `loro_e2ee::SimControlCloud` in simulations
    /// or an L3 HTTP/Convex blind backend) wrapped inside [`ControlBackendE2eeAdapter`].
    #[must_use]
    pub fn with_blind_backend(mut self, blind_backend: Arc<dyn E2eeBackend>) -> Self {
        self.blind_backend = Some(blind_backend);
        self
    }

    /// Overrides the [`LedgerVerifier`] (useful for testing `upgrade_required` capability halts).
    #[must_use]
    pub fn with_verifier(mut self, verifier: Arc<dyn LedgerVerifier>) -> Self {
        self.verifier = verifier;
        self
    }

    /// Pre-pins an expected [`WorkspaceSecurityMode`] (e.g. from retained local catalog metadata).
    pub fn seed_pin(
        &self,
        workspace_id: WorkspaceId,
        mode: WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.verify_and_pin_mode(&workspace_id, &mode)
    }

    /// Returns the shared [`RepoClient`] bound to this engine.
    pub fn repo_client(&self) -> &Arc<RepoClient> {
        &self.repo_client
    }

    /// Returns the shared [`RepoClientKeyringSync`] driving `RepoClient`.
    pub fn keyring_sync(&self) -> &Arc<RepoClientKeyringSync> {
        &self.keyring_sync
    }

    fn emit_state(&self, state: E2eeState) {
        if let Some(sink) = self.event_sink.read().clone() {
            sink(state);
        }
    }

    fn build_runtime_config(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        writer: &str,
    ) -> E2eeRuntimeConfig {
        let server_id = self
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string();
        let mut backend_adapter =
            ControlBackendE2eeAdapter::from_control_backend(Arc::clone(&self.control_backend));
        if let Some(ref blind) = self.blind_backend {
            backend_adapter = backend_adapter.with_blind_backend(Arc::clone(blind));
        }
        let kek_adapter = Arc::new(HostBridgeKekAdapter::new(
            Arc::clone(&self.host_bridge),
            workspace_id.0.clone(),
            "lody-host-kek",
        ));
        let mut cfg = E2eeRuntimeConfig::new(
            server_id,
            workspace_id.0.clone(),
            Arc::new(backend_adapter),
            Arc::clone(&self.store),
            kek_adapter,
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
        );
        cfg.writer = writer.to_string();
        cfg.key_id = key_id.to_string();
        cfg.wiper = Arc::clone(&self.wiper) as Arc<dyn loro_e2ee::NamespaceWiper>;
        cfg.clock = Arc::new(ClockPortE2eeClock::new(Arc::clone(&self.clock)));
        cfg.verifier = Arc::clone(&self.verifier);
        cfg
    }

    fn ensure_entry<'a>(
        &self,
        map: &'a mut BTreeMap<WorkspaceId, WorkspaceEntry>,
        workspace_id: &WorkspaceId,
        group_id: Option<GroupId>,
    ) -> PortResult<&'a mut WorkspaceEntry> {
        if !map.contains_key(workspace_id) {
            let cfg = self.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
            let runtime = match group_id {
                Some(gid) => Arc::new(E2eeRuntime::for_group(cfg, gid)),
                None => Arc::new(E2eeRuntime::new(cfg)),
            };
            map.insert(
                workspace_id.clone(),
                WorkspaceEntry {
                    runtime,
                    pending_pairing: None,
                    revoked_reason: None,
                    key_id: DEFAULT_KEK_ID.to_string(),
                },
            );
        }
        map.get_mut(workspace_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "failed to insert E2EE workspace entry",
            )
        })
    }

    fn group_id_from_pin_or_payload(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Option<GroupId>> {
        if let Some(hex_str) = optional_str(payload, "genesisHash") {
            return Ok(Some(decode_hex_32(hex_str, "genesisHash")?));
        }
        if let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
        {
            return Ok(Some(decode_hex_32(&genesis_hash, "genesis_hash")?));
        }
        Ok(None)
    }

    async fn resolve_runtime_for_command(
        &self,
        workspace_id: &WorkspaceId,
        group_id: Option<GroupId>,
    ) -> PortResult<Arc<E2eeRuntime>> {
        let existing = {
            let mut guard = self.workspaces.lock().await;
            let entry = self.ensure_entry(&mut guard, workspace_id, group_id)?;
            Arc::clone(&entry.runtime)
        };
        if let Some(gid) = group_id
            && existing.scope().await.is_none()
        {
            let cfg = self.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
            let rebound = Arc::new(E2eeRuntime::for_group(cfg, gid));
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.runtime = Arc::clone(&rebound);
            }
            return Ok(rebound);
        }
        Ok(existing)
    }

    async fn refresh_and_emit_status(&self, workspace_id: &WorkspaceId) -> PortResult<Value> {
        let (runtime, has_pending_pairing, pending_channel, revoked_reason, key_id) = {
            let guard = self.workspaces.lock().await;
            match guard.get(workspace_id) {
                Some(entry) => (
                    Some(Arc::clone(&entry.runtime)),
                    entry.pending_pairing.is_some(),
                    entry
                        .pending_pairing
                        .as_ref()
                        .map(|p| p.session.channel_id.clone()),
                    entry.revoked_reason,
                    entry.key_id.clone(),
                ),
                None => (None, false, None, None, DEFAULT_KEK_ID.to_string()),
            }
        };

        let mode = self.workspace_security_mode(workspace_id);
        let mut flags = CachedWorkspaceFlags::default();

        let (genesis_hash, device_id, member_id, installed_epochs, ledger_snap, checkpoint, safety) =
            if let Some(rt) = runtime {
                let ledger_res = rt.inspect_verified_ledger().await;
                let scope = rt.scope().await;
                let dev_id = rt.device_id().await;
                let mem_id = rt.member_id().await;
                let is_locked = rt.is_locked().await;
                let installed = rt.installed_epochs().await;
                let mut safety = rt.safety_flags().await;
                let rt_grace_deadline_ms = rt.write_grace_deadline_ms();

                // Also inspect durable store if available (e.g. after pending_wipe or restart).
                let mut persisted_ckpt: Option<LedgerCheckpointPayload> = None;
                let mut has_stored_row = false;
                if let Some(ref sc) = scope
                    && let Ok(Some(stored)) = self.store.load(sc).await
                {
                    has_stored_row = true;
                    safety.merge_from_persisted(stored.safety_flags);
                    if !stored.ledger_checkpoint_cbor.is_empty() {
                        persisted_ckpt =
                            LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor).ok();
                    }
                }

                let ledger_snap = match ledger_res {
                    Ok(snap) => Some(snap),
                    Err(RuntimeError::PendingWipe { reason }) => {
                        if let Some(wiped) = safety.wiped_reason {
                            flags.revoked_reason = Some(wiped);
                        } else if safety.pending_wipe.is_some() {
                            flags.pending_wipe = Some(reason);
                        } else {
                            flags.revoked_reason = Some(reason);
                        }
                        None
                    }
                    Err(RuntimeError::UpgradeRequired {
                        position,
                        head,
                        detail,
                    }) => {
                        flags.upgrade_required = true;
                        flags.upgrade_detail = Some(format!(
                            "pos={position}:head={}:{detail}",
                            hex::encode(head)
                        ));
                        None
                    }
                    Err(_) => None,
                };

                flags.initialized = (scope.is_some()
                    && (!is_locked || dev_id.is_some() || persisted_ckpt.is_some()))
                    || has_stored_row;
                flags.locked = is_locked;
                if let Some(reason) = safety.wiped_reason {
                    flags.revoked_reason = Some(reason);
                    flags.pending_wipe = None;
                } else if let Some(ref wipe) = safety.pending_wipe {
                    flags.pending_wipe = Some(wipe.reason);
                }
                if let Some(halt) = safety.upgrade_halts.first() {
                    flags.upgrade_required = true;
                    flags.upgrade_detail = Some(format!(
                        "pos={}:head={}:{}",
                        halt.position,
                        hex::encode(halt.head),
                        halt.detail
                    ));
                }
                flags.revoked_reason = flags.revoked_reason.or(revoked_reason);
                flags.awaiting_approval_channel = pending_channel.clone();

                if let Some(ref snap) = ledger_snap {
                    flags.ledger_epoch = Some(snap.epoch);
                    if installed.contains(&snap.epoch) {
                        flags.seal_epoch = Some(snap.epoch);
                        flags.sealing_held = false;
                        flags.awaiting_keys = false;
                        flags.in_write_grace = false;
                        flags.grace_remaining_ms = None;
                        flags.write_grace_deadline_ms = None;
                    } else {
                        flags.awaiting_keys = true;
                        let rt_grace_deadline_ms = if rt_grace_deadline_ms.is_none()
                            && !is_locked
                            && safety.effective_wipe_reason().is_none()
                            && safety.upgrade_halts.is_empty()
                        {
                            drop(rt.sync_keyring().await);
                            rt.write_grace_deadline_ms()
                        } else {
                            rt_grace_deadline_ms
                        };
                        let fallback = installed.iter().copied().filter(|&e| e < snap.epoch).max();
                        if let (Some(deadline_ms), Some(fb)) = (rt_grace_deadline_ms, fallback) {
                            let now_wall = self.clock.now_epoch_ms().as_u64();
                            let now_mono = self.clock.now_monotonic_ms().as_u64();
                            let prev_mono = self
                                .cached_flags
                                .read()
                                .get(workspace_id)
                                .and_then(|c| c.last_monotonic_ms);
                            flags.last_monotonic_ms = Some(now_mono);
                            let mono_rollback = prev_mono.is_some_and(|p| now_mono < p);
                            let earliest_first = safety
                                .epoch_write_observations
                                .iter()
                                .map(|o| o.first_observed_wall_ms)
                                .min()
                                .unwrap_or_else(|| {
                                    deadline_ms.saturating_sub(EPOCH_WRITE_GRACE_MS)
                                });
                            let latest_last = safety
                                .epoch_write_observations
                                .iter()
                                .map(|o| o.last_observed_wall_ms)
                                .max()
                                .unwrap_or(earliest_first);
                            let wall_rollback = now_wall < earliest_first || now_wall < latest_last;
                            if mono_rollback || wall_rollback {
                                flags.sealing_held = true;
                                flags.in_write_grace = false;
                                flags.write_grace_deadline_ms = None;
                            } else if now_wall >= deadline_ms {
                                flags.sealing_held = true;
                                flags.in_write_grace = false;
                                flags.grace_remaining_ms = Some(0);
                                flags.write_grace_deadline_ms = None;
                            } else {
                                flags.sealing_held = false;
                                flags.in_write_grace = true;
                                flags.grace_remaining_ms = Some(deadline_ms - now_wall);
                                flags.write_grace_deadline_ms = Some(deadline_ms);
                                flags.seal_epoch = Some(fb);
                            }
                        } else {
                            flags.sealing_held = true;
                            flags.in_write_grace = false;
                            flags.write_grace_deadline_ms = None;
                        }
                    }
                } else {
                    flags.sealing_held = true;
                    flags.write_grace_deadline_ms = None;
                }
                flags.receiving_held = flags.upgrade_required
                    || flags.pending_wipe.is_some()
                    || flags.revoked_reason.is_some()
                    || flags.locked;

                (
                    scope.map(|s| hex::encode(s.group_id)),
                    dev_id.map(hex::encode),
                    mem_id.map(hex::encode),
                    installed,
                    ledger_snap,
                    persisted_ckpt,
                    safety,
                )
            } else {
                (
                    match &mode {
                        WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                            Some(genesis_hash.clone())
                        }
                        _ => None,
                    },
                    None,
                    None,
                    Vec::new(),
                    None,
                    None,
                    SafetyFlags::default(),
                )
            };

        let phase = if matches!(mode, WorkspaceSecurityMode::Plaintext) {
            "plaintext"
        } else if flags.pending_wipe.is_some() {
            "pending_wipe"
        } else if flags.revoked_reason.is_some() {
            "revoked"
        } else if has_pending_pairing && flags.locked {
            "awaiting_approval"
        } else if flags.upgrade_required {
            "upgrade_required"
        } else if !flags.initialized && genesis_hash.is_none() {
            "uninitialized"
        } else if flags.locked {
            "locked"
        } else if flags.sealing_held {
            "sealing_held"
        } else if flags.awaiting_keys {
            "awaiting_keys"
        } else {
            "unlocked"
        };

        // Emit corresponding real-time ClientEventKind::E2ee state transition.
        match phase {
            "pending_wipe" => {
                let reason = flags
                    .pending_wipe
                    .map(WipeReason::as_str)
                    .unwrap_or("device_revoked");
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_PENDING_WIPE}{reason}"),
                });
            }
            "revoked" => {
                let reason = flags
                    .revoked_reason
                    .map(WipeReason::as_str)
                    .unwrap_or("device_revoked");
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_REVOKED}{reason}"),
                });
            }
            "upgrade_required" => {
                let detail = flags
                    .upgrade_detail
                    .clone()
                    .unwrap_or_else(|| "upgrade required".to_string());
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_UPGRADE_REQUIRED}{detail}"),
                });
            }
            "awaiting_approval" => {
                let channel = pending_channel.unwrap_or_default();
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_AWAITING_APPROVAL}{channel}"),
                });
            }
            "sealing_held" => {
                let ep = flags.ledger_epoch.unwrap_or(0);
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_SEALING_HELD}epoch={ep}"),
                });
            }
            "awaiting_keys" => {
                let ep = flags.ledger_epoch.unwrap_or(0);
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_AWAITING_KEYS}epoch={ep}"),
                });
            }
            "locked" => {
                self.emit_state(E2eeState::Locked {
                    workspace_id: workspace_id.clone(),
                });
            }
            "unlocked" => {
                if let Some(ref gh) = genesis_hash {
                    self.emit_state(E2eeState::Unlocked {
                        workspace_id: workspace_id.clone(),
                        genesis_hash: gh.clone(),
                    });
                }
            }
            _ => {}
        }

        self.cached_flags
            .write()
            .insert(workspace_id.clone(), flags.clone());

        let pending_rotations: Vec<u32> =
            safety.staged_candidates.iter().map(|c| c.epoch).collect();
        let active_members: Vec<Value> = ledger_snap
            .as_ref()
            .map(|s| {
                s.members
                    .iter()
                    .map(|(mid, m)| {
                        json!({
                            "membershipId": hex::encode(mid),
                            "userId": hex::encode(m.user_id),
                            "role": match m.role {
                                Role::Owner => "owner",
                                Role::Admin => "admin",
                                Role::Member => "member",
                                Role::Guest => "guest",
                            },
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let active_devices: Vec<Value> = ledger_snap
            .as_ref()
            .map(|s| {
                s.devices
                    .iter()
                    .map(|(did, d)| {
                        json!({
                            "deviceId": hex::encode(did),
                            "membershipId": hex::encode(d.membership_id),
                            "machineId": d.machine_id,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let security_code = checkpoint.as_ref().map(|ckpt| {
            let head_hex = hex::encode(ckpt.head);
            let digest_hex = hex::encode(ckpt.state_digest);
            let payload = format!("lody-ledger:1:{}:{head_hex}:{digest_hex}", ckpt.length);
            json!({
                "version": ckpt.length,
                "headHash": head_hex,
                "stateDigest": digest_hex,
                "payload": payload,
            })
        });

        Ok(json!({
            "workspaceId": workspace_id.0,
            "e2eeMode": "loro_e2ee",
            "securityMode": mode,
            "phase": phase,
            "initialized": flags.initialized,
            "locked": flags.locked,
            "upgradeRequired": flags.upgrade_required,
            "pendingWipe": flags.pending_wipe.is_some(),
            "wipeReason": flags.pending_wipe.or(flags.revoked_reason).map(WipeReason::as_str),
            "revoked": flags.pending_wipe.is_some() || flags.revoked_reason.is_some(),
            "sealingHeld": flags.sealing_held,
            "receivingHeld": flags.receiving_held,
            "awaitingApproval": has_pending_pairing,
            "awaitingKeys": flags.awaiting_keys,
            "inWriteGrace": flags.in_write_grace,
            "graceRemainingMs": flags.grace_remaining_ms,
            "writeGraceDeadlineMs": flags.write_grace_deadline_ms,
            "genesisHash": genesis_hash,
            "deviceId": device_id,
            "memberId": member_id,
            "keyId": key_id,
            "epoch": flags.ledger_epoch,
            "sealEpoch": flags.seal_epoch,
            "installedEpochs": installed_epochs,
            "ledgerLength": checkpoint.as_ref().map(|c| c.length),
            "ledgerHead": checkpoint.as_ref().map(|c| hex::encode(c.head)),
            "pendingRotations": pending_rotations,
            "activeMembers": active_members,
            "activeDevices": active_devices,
            "securityCode": security_code,
        }))
    }

    async fn handle_create_group(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let user_id = parse_user_id_or_default(payload)?;
        let membership_id = parse_optional_membership_id(payload, "membershipId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let group_id = rt
            .create_group(user_id, membership_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let genesis_hash = hex::encode(group_id);
        self.verify_and_pin_mode(
            workspace_id,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            },
        )?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        let device_id = rt.device_id().await.map(hex::encode);
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": genesis_hash,
            "deviceId": device_id,
            "memberId": hex::encode(membership_id),
            "epoch": 0,
            "state": state,
        }))
    }

    async fn handle_sync_ledger(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let maybe_gid = self.group_id_from_pin_or_payload(workspace_id, payload)?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, maybe_gid)
            .await?;
        match rt.sync_ledger().await {
            Ok(snap) => {
                let genesis_hash = hex::encode(snap.genesis);
                self.verify_and_pin_mode(
                    workspace_id,
                    &WorkspaceSecurityMode::Encrypted {
                        genesis_hash: genesis_hash.clone(),
                    },
                )?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "genesisHash": genesis_hash,
                    "epoch": snap.epoch,
                    "memberCount": snap.members.len(),
                    "deviceCount": snap.devices.len(),
                    "rotationRequired": snap.rotation_required,
                    "state": state,
                }))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err).await),
        }
    }

    async fn handle_sync_envelopes(&self, workspace_id: &WorkspaceId) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match rt.sync_envelopes().await {
            Ok(report) => {
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "installedEpochs": report.installed_epochs,
                    "recoveredEpochs": report.recovered_epochs,
                    "ackedIds": report.acked_ids,
                    "failedIds": report.failed_ids,
                    "state": state,
                }))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err).await),
        }
    }

    async fn handle_pair_initiate(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let gid = self
            .group_id_from_pin_or_payload(workspace_id, payload)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "genesisHash is required when initiating pairing on an unpinned workspace",
                )
            })?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let account = optional_str(payload, "account").unwrap_or("account@lody");
        let device_name = optional_str(payload, "deviceName").unwrap_or("lody-client");
        let member_id = if let Some(raw) = optional_str(payload, "memberId") {
            decode_hex_16(raw, "memberId")?
        } else if let Some(existing) = rt.member_id().await {
            existing
        } else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.memberId (32-hex) is required for pair_initiate",
            ));
        };
        let ttl_ms = payload
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_PAIRING_TTL_MS);

        let session = rt
            .initiate_pairing(account, device_name, member_id, ttl_ms)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;

        let response = json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(gid),
            "channelId": session.channel_id.clone(),
            "lookupId": session.channel_id.clone(),
            "pairingCode": session.pairing_code.clone(),
            "formattedCode": session.formatted_code.clone(),
            "deviceId": hex::encode(session.device_id),
            "keyBundle": {
                "controlPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.control_public_key()),
                "signingPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.signing_public_key()),
                "encryptionPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.encryption_public_key()),
                "transportPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.transport_public_key()),
            },
        });

        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.pending_pairing = Some(PendingPairingEntry {
                    session,
                    member_id,
                    genesis: gid,
                });
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!(
                "{E2EE_REASON_PAIRING}{}",
                response["channelId"].as_str().unwrap_or("")
            ),
        });
        let state = self.refresh_and_emit_status(workspace_id).await?;
        let mut out = response;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("state".to_string(), state);
        }
        Ok(out)
    }

    async fn handle_pair_approve(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pairing_code = require_str(payload, "pairingCode")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let approved_dev = rt
            .approve_pairing(pairing_code)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "approvedDeviceId": hex::encode(approved_dev),
            "state": state,
        }))
    }

    async fn handle_pair_complete(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pending = {
            let mut guard = self.workspaces.lock().await;
            let entry = guard.get_mut(workspace_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no active pair_initiate session for workspace",
                )
            })?;
            entry.pending_pairing.take().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no pending pairing session; call pair_initiate first",
                )
            })?
        };

        let user_id = parse_user_id_or_default(payload)?;
        let member_id = if let Some(raw) = optional_str(payload, "memberId") {
            decode_hex_16(raw, "memberId")?
        } else {
            pending.member_id
        };

        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(pending.genesis))
            .await?;
        match rt
            .complete_pairing(&pending.session, user_id, member_id)
            .await
        {
            Ok(snap) => {
                let genesis_hash = hex::encode(snap.genesis);
                self.verify_and_pin_mode(
                    workspace_id,
                    &WorkspaceSecurityMode::Encrypted {
                        genesis_hash: genesis_hash.clone(),
                    },
                )?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                let device_id = rt.device_id().await.map(hex::encode);
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "genesisHash": genesis_hash,
                    "deviceId": device_id,
                    "memberId": hex::encode(member_id),
                    "epoch": snap.epoch,
                    "state": state,
                }))
            }
            Err(err) => {
                if !matches!(err, RuntimeError::PendingWipe { .. }) {
                    // Restore pending session for retry if pairing approval was not posted yet.
                    let mut guard = self.workspaces.lock().await;
                    if let Some(entry) = guard.get_mut(workspace_id) {
                        entry.pending_pairing = Some(pending);
                    }
                }
                Err(self.finish_runtime_err(workspace_id, err).await)
            }
        }
    }

    async fn handle_invite_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let mode = match optional_str(payload, "mode") {
            Some("email") => MemberOfferMode::Email,
            Some("link") | None => MemberOfferMode::Link,
            Some(other) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported invite_member mode '{other}'"),
                ));
            }
        };
        let token = if let Some(hex_str) = optional_str(payload, "tokenHex") {
            decode_hex_32(hex_str, "tokenHex")?
        } else {
            let mut buf = [0u8; 32];
            getrandom::fill(&mut buf)
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}")))?;
            buf
        };
        let expires_at = payload
            .get("expiresAtMs")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| {
                let ttl = payload
                    .get("ttlMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(DEFAULT_OFFER_TTL_MS);
                self.clock.now_epoch_ms().as_u64().saturating_add(ttl)
            });

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let (body, sig) = rt
            .create_member_offer(mode, token, expires_at)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let body_bytes = body
            .encode()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(body.genesis_hash),
            "endorserDeviceId": hex::encode(body.endorser_device_id),
            "mode": match body.mode {
                MemberOfferMode::Email => "email",
                MemberOfferMode::Link => "link",
            },
            "tokenHex": hex::encode(body.token),
            "expiresAtMs": body.expires_at,
            "checkpointPosition": body.checkpoint_position,
            "checkpointHash": hex::encode(body.checkpoint_hash),
            "offerCborB64": BASE64_STANDARD.encode(body_bytes),
            "signatureB64": BASE64_STANDARD.encode(sig),
            "state": state,
        }))
    }

    async fn handle_admit_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let membership_id = parse_optional_membership_id(payload, "membershipId")?;
        let user_id = parse_user_id_or_default(payload)?;
        let request_id: RequestId = parse_optional_membership_id(payload, "requestId")?;
        let key_bundle = parse_key_bundle(payload)?;
        let evidence_b64 = require_str(payload, "evidenceCborB64")?;
        let evidence_cbor = BASE64_STANDARD.decode(evidence_b64).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("evidenceCborB64: {e}"))
        })?;
        let expires_at = payload.get("expiresAt").and_then(Value::as_u64);

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let rec_hash = rt
            .admit_member(
                membership_id,
                user_id,
                request_id,
                key_bundle,
                &evidence_cbor,
                expires_at,
            )
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "membershipId": hex::encode(membership_id),
            "userId": hex::encode(user_id),
            "recordHash": hex::encode(rec_hash),
            "state": state,
        }))
    }

    async fn handle_rotate_epoch(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let kind = match optional_str(payload, "kind").unwrap_or("publish_epoch") {
            "publish_epoch" => RotationKind::PublishEpoch,
            "abandon_epoch" => {
                let base_epoch = payload
                    .get("baseEpoch")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "payload.baseEpoch (u32) is required for abandon_epoch",
                        )
                    })?;
                RotationKind::AbandonEpoch { base_epoch }
            }
            "remove_member" => {
                let membership_id =
                    decode_hex_16(require_str(payload, "membershipId")?, "membershipId")?;
                RotationKind::RemoveMemberAndPublishEpoch { membership_id }
            }
            "revoke_device" => {
                let target_device_id =
                    decode_hex_32(require_str(payload, "targetDeviceId")?, "targetDeviceId")?;
                RotationKind::RevokeDeviceAndPublishEpoch { target_device_id }
            }
            "revoke_cloud_machine" => {
                let target_cloud_device_id = decode_hex_32(
                    require_str(payload, "targetCloudDeviceId")?,
                    "targetCloudDeviceId",
                )?;
                RotationKind::RevokeCloudMachineAndPublishEpoch {
                    target_cloud_device_id,
                }
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported rotate_epoch kind '{other}'"),
                ));
            }
        };

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let epoch = rt
            .rotate_epoch(kind)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "epoch": epoch,
            "state": state,
        }))
    }

    async fn handle_resume_pending_rotations(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let completed_epochs = rt
            .resume_pending_rotations()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "completedEpochs": completed_epochs,
            "state": state,
        }))
    }

    async fn handle_revoke_device(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let raw_dev = require_str(payload, "targetDeviceId")?;
        let target_device_id = decode_hex_32(raw_dev, "targetDeviceId")?;
        let cloud_machine = payload
            .get("cloudMachine")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let kind = if cloud_machine {
            RotationKind::RevokeCloudMachineAndPublishEpoch {
                target_cloud_device_id: target_device_id,
            }
        } else {
            RotationKind::RevokeDeviceAndPublishEpoch { target_device_id }
        };
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match rt.rotate_epoch(kind).await {
            Ok(epoch) => {
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "epoch": epoch,
                    "revokedDeviceId": hex::encode(target_device_id),
                    "cloudMachine": cloud_machine,
                    "state": state,
                }))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err).await),
        }
    }

    async fn handle_remove_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let raw_mid = require_str(payload, "membershipId")?;
        let membership_id = decode_hex_16(raw_mid, "membershipId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match rt
            .rotate_epoch(RotationKind::RemoveMemberAndPublishEpoch { membership_id })
            .await
        {
            Ok(epoch) => {
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "epoch": epoch,
                    "removedMembershipId": hex::encode(membership_id),
                    "state": state,
                }))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err).await),
        }
    }

    async fn handle_vault_create(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let profile = self.control_backend.profile();
        let locator = optional_str(payload, "locator")
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| profile.recovery_service_locator());
        profile.verify_recovery_vault_locator(&locator)?;
        let kind = optional_str(payload, "kind").unwrap_or("password");
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        match kind {
            "password" => {
                let password = Zeroizing::new(require_str(payload, "password")?.to_string());
                let kdf_params = parse_kdf_params(payload)?;
                let vault_id = rt
                    .create_recovery_vault_with_password(&locator, &password, kdf_params)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "vaultId": vault_id,
                    "kind": "password",
                    "locator": locator,
                    "state": state,
                }))
            }
            "file" => {
                let (vault_id, recovery_file) = rt
                    .create_recovery_vault_with_file(&locator)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let recovery_file_b64 = BASE64_STANDARD.encode(recovery_file.as_slice());
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "vaultId": vault_id,
                    "kind": "file",
                    "locator": locator,
                    "recoveryFileB64": recovery_file_b64,
                    "state": state,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported vault_create kind '{other}'"),
            )),
        }
    }

    async fn handle_vault_unlock(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let profile = self.control_backend.profile();
        let vault_id = require_str(payload, "vaultId")?;
        let locator = optional_str(payload, "locator")
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| profile.recovery_service_locator());
        profile.verify_recovery_vault_locator(&locator)?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        if let Some(password) = optional_str(payload, "password") {
            let pw = Zeroizing::new(password.to_string());
            rt.unlock_recovery_vault_with_password(vault_id, &locator, &pw)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        } else if let Some(file_b64) = optional_str(payload, "recoveryFileB64") {
            let file_bytes = Zeroizing::new(BASE64_STANDARD.decode(file_b64).map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("recoveryFileB64: {e}"))
            })?);
            rt.unlock_recovery_vault_with_file(vault_id, &locator, file_bytes.as_slice())
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        } else if let Some(passkey_obj) = payload.get("passkey") {
            let cred_id = require_str(passkey_obj, "credentialId")?;
            let user_verified = passkey_obj
                .get("userVerified")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let prf_b64 = require_str(passkey_obj, "prfFirstB64")?;
            let prf_raw = Zeroizing::new(BASE64_STANDARD.decode(prf_b64).map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("prfFirstB64: {e}"))
            })?);
            let verified = verify_passkey_prf(cred_id, user_verified, Some(prf_raw.as_slice()))
                .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
            rt.unlock_recovery_vault_with_passkey(vault_id, &locator, &verified)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        } else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "vault_unlock requires password, recoveryFileB64, or passkey",
            ));
        }

        let sealed_entry_id = if payload
            .get("sealGroup")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            let genesis_rec_b64 = require_str(payload, "genesisRecordB64")?;
            let genesis_rec = BASE64_STANDARD.decode(genesis_rec_b64).map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("genesisRecordB64: {e}"),
                )
            })?;
            Some(
                rt.seal_group_to_recovery_vault(&genesis_rec)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            )
        } else {
            None
        };

        let opened_package = if let Some(entry_id) = optional_str(payload, "openEntryId") {
            let pkg = rt
                .open_group_from_recovery_vault(entry_id)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            Some(json!({
                "genesisHash": pkg.genesis,
                "membershipId": pkg.membership_id,
                "deviceId": pkg.device_id,
                "generation": pkg.generation,
                "source": pkg.trust.source,
                "head": pkg.trust.head,
                "length": pkg.trust.length,
            }))
        } else {
            None
        };

        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "vaultId": vault_id,
            "unlocked": true,
            "sealedEntryId": sealed_entry_id,
            "openedPackage": opened_package,
            "state": state,
        }))
    }

    async fn handle_vault_add_slot(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let kind = optional_str(payload, "kind").unwrap_or("passkey");
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match kind {
            "passkey" => {
                let label = optional_str(payload, "label").unwrap_or("Passkey");
                let (cred_id, prf_enabled, user_verified, prf_raw) = if let Some(prf_b64) =
                    optional_str(payload, "prfFirstB64")
                {
                    let cred = require_str(payload, "credentialId")?.to_string();
                    let prf_enabled = payload
                        .get("prfEnabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let user_verified = payload
                        .get("userVerified")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let bytes = Zeroizing::new(BASE64_STANDARD.decode(prf_b64).map_err(|e| {
                        PortError::new(PortErrorKind::InvalidInput, format!("prfFirstB64: {e}"))
                    })?);
                    (cred, prf_enabled, user_verified, bytes)
                } else if let Some(passkey_port) = self.host_bridge.passkey() {
                    let rp_id = optional_str(payload, "rpId").unwrap_or("lody.ai");
                    let user_id = optional_str(payload, "userId").unwrap_or("lody-user");
                    let mut challenge = [0u8; 32];
                    getrandom::fill(&mut challenge).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}"))
                    })?;
                    let cred_bytes = passkey_port
                        .create_credential(&challenge, rp_id, user_id)
                        .await?;
                    let cred_id = URL_SAFE_NO_PAD.encode(&cred_bytes);
                    let assertion = passkey_port
                        .get_assertion(&challenge, rp_id, &[cred_bytes])
                        .await?;
                    let mut prf_bytes = Zeroizing::new(Vec::with_capacity(32));
                    if assertion.len() == 32 {
                        prf_bytes.extend_from_slice(&assertion);
                    } else {
                        let digest = Sha256::digest(&assertion);
                        prf_bytes.extend_from_slice(&digest);
                    }
                    (cred_id, true, true, prf_bytes)
                } else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "vault_add_slot requires credentialId + prfFirstB64 or host passkey bridge",
                    ));
                };

                let reg = verify_passkey_registration(&cred_id, prf_enabled)
                    .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
                let prf = verify_passkey_prf(&cred_id, user_verified, Some(prf_raw.as_slice()))
                    .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
                rt.add_recovery_passkey(&reg, &prf, label)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "passkey",
                    "credentialId": cred_id,
                    "state": state,
                }))
            }
            "workspace_entry" => {
                let genesis_rec_b64 = require_str(payload, "genesisRecordB64")?;
                let genesis_rec = BASE64_STANDARD.decode(genesis_rec_b64).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("genesisRecordB64: {e}"),
                    )
                })?;
                let entry_id = rt
                    .seal_group_to_recovery_vault(&genesis_rec)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "workspace_entry",
                    "entryId": entry_id,
                    "state": state,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported vault_add_slot kind '{other}'"),
            )),
        }
    }

    async fn handle_vault_remove_slot(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let slot_kind = require_str(payload, "slotKind")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match slot_kind {
            "password" => {
                rt.remove_recovery_password()
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            }
            "passkey" => {
                let cred_id = require_str(payload, "credentialId")?;
                rt.remove_recovery_passkey(cred_id)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported slotKind '{other}'"),
                ));
            }
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "removed": true,
            "slotKind": slot_kind,
            "state": state,
        }))
    }

    async fn handle_rewrap_kek(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let new_key_id = require_str(payload, "newKeyId")?;
        let provider_id = optional_str(payload, "providerId").unwrap_or("lody-host-kek");
        let new_kek = HostBridgeKekAdapter::new(
            Arc::clone(&self.host_bridge),
            workspace_id.0.clone(),
            provider_id,
        );
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.rewrap_kek(&new_kek, new_key_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.key_id = new_key_id.to_string();
            }
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "keyId": new_key_id,
            "state": state,
        }))
    }

    async fn handle_lock(&self, workspace_id: &WorkspaceId) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.lock()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "locked": true,
            "state": state,
        }))
    }

    async fn handle_unlock(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let maybe_gid = self.group_id_from_pin_or_payload(workspace_id, payload)?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, maybe_gid)
            .await?;
        match rt.unlock().await {
            Ok(()) => {
                if let Some(scope) = rt.scope().await {
                    let genesis_hash = hex::encode(scope.group_id);
                    self.verify_and_pin_mode(
                        workspace_id,
                        &WorkspaceSecurityMode::Encrypted { genesis_hash },
                    )?;
                }
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "locked": false,
                    "state": state,
                }))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err).await),
        }
    }

    async fn handle_complete_pending_wipe(&self, workspace_id: &WorkspaceId) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let mut pending_reason = rt.safety_flags().await.effective_wipe_reason();
        if pending_reason.is_none()
            && let Some(scope) = rt.scope().await
            && let Ok(Some(stored)) = self.store.load(&scope).await
        {
            pending_reason = stored.safety_flags.effective_wipe_reason();
        }
        rt.complete_pending_wipe()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        if let Some(reason) = pending_reason {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                if entry.revoked_reason.is_none() {
                    entry.revoked_reason = Some(reason);
                }
                entry.pending_pairing = None;
            }
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "wipeCompleted": true,
            "state": state,
        }))
    }

    async fn handle_security_code(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let scope = rt.scope().await.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "e2ee workspace has no bound group")
        })?;
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee ledger checkpoint is not persisted yet",
                )
            })?;
        if stored.ledger_checkpoint_cbor.is_empty() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee ledger checkpoint is empty",
            ));
        }
        let ckpt = LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let head_hex = hex::encode(ckpt.head);
        let digest_hex = hex::encode(ckpt.state_digest);
        let code_payload = format!("lody-ledger:1:{}:{head_hex}:{digest_hex}", ckpt.length);
        let groups: Vec<String> = digest_hex
            .as_bytes()
            .chunks(4)
            .filter_map(|c| std::str::from_utf8(c).ok().map(ToOwned::to_owned))
            .collect();

        let comparison = if let Some(scanned) = optional_str(payload, "scannedCode") {
            Some(compare_security_code(&ckpt, scanned, &self.verifier)?)
        } else {
            None
        };

        Ok(json!({
            "workspaceId": workspace_id.0,
            "version": ckpt.length,
            "headHash": head_hex,
            "stateDigest": digest_hex,
            "payload": code_payload,
            "groups": groups,
            "comparison": comparison,
        }))
    }

    async fn mark_pending_wipe(&self, workspace_id: &WorkspaceId, reason: WipeReason) {
        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.revoked_reason = Some(reason);
                entry.pending_pairing = None;
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
        });
    }

    async fn finish_runtime_err(&self, workspace_id: &WorkspaceId, err: RuntimeError) -> PortError {
        if let RuntimeError::PendingWipe { reason } = err {
            self.mark_pending_wipe(workspace_id, reason).await;
        }
        drop(self.refresh_and_emit_status(workspace_id).await);
        map_runtime_err(&err)
    }

    fn handle_runtime_err(&self, workspace_id: &WorkspaceId, err: RuntimeError) -> PortError {
        let mapped = map_runtime_err(&err);
        match &err {
            RuntimeError::Locked => {
                self.emit_state(E2eeState::Locked {
                    workspace_id: workspace_id.clone(),
                });
            }
            RuntimeError::UpgradeRequired { .. }
            | RuntimeError::PendingWipe { .. }
            | RuntimeError::ClockSkewOrUnavailable(_) => {
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: mapped.message.clone(),
                });
            }
            _ => {}
        }
        mapped
    }
}

#[async_trait]
impl ClientE2eeEngine for LoroE2eeRuntimeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.pins.read().get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        let mut guard = self.pins.write();
        if let Some(current) = guard.get(workspace_id) {
            current
                .validate_transition(next_mode)
                .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
            if matches!(current, WorkspaceSecurityMode::Unknown) {
                guard.insert(workspace_id.clone(), next_mode.clone());
            }
            return Ok(());
        }
        guard.insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        drop(self.open_inbound_bytes(workspace_id, &[]).await?);
        if matches!(
            self.workspace_security_mode(workspace_id),
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            drop(self.refresh_and_emit_status(workspace_id).await?);
            let flags = self.cached_flags.read().get(workspace_id).cloned();
            if let Some(f) = flags
                && f.sealing_held
            {
                let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
                drop(rt.sync_keyring().await);
                let reason = format!(
                    "{E2EE_REASON_SEALING_HELD}epoch={}",
                    f.ledger_epoch.unwrap_or(0)
                );
                self.emit_state(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: reason.clone(),
                });
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
        }
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        match self.workspace_security_mode(workspace_id) {
            WorkspaceSecurityMode::Plaintext => Ok(payload.to_vec()),
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; plaintext egress blocked",
                    workspace_id.0
                ),
            )),
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                let gid = decode_hex_32(&genesis_hash, "genesis_hash")?;
                let rt = self
                    .resolve_runtime_for_command(workspace_id, Some(gid))
                    .await?;
                let mut safety = rt.safety_flags().await;
                if let Some(scope) = rt.scope().await
                    && let Ok(Some(stored)) = self.store.load(&scope).await
                {
                    safety.merge_from_persisted(stored.safety_flags);
                }
                if let Some(reason) = safety.wiped_reason {
                    drop(rt.complete_pending_wipe().await);
                    let mut guard = self.workspaces.lock().await;
                    if let Some(entry) = guard.get_mut(workspace_id) {
                        entry.revoked_reason.get_or_insert(reason);
                    }
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
                    ));
                }
                if let Some(wipe) = &safety.pending_wipe {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("{E2EE_REASON_PENDING_WIPE}{}", wipe.reason.as_str()),
                    ));
                }
                if let Some(halt) = safety.upgrade_halts.first() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("{E2EE_REASON_UPGRADE_REQUIRED}{}", halt.detail),
                    ));
                }
                if let Some(entry) = self.workspaces.lock().await.get(workspace_id)
                    && let Some(reason) = entry.revoked_reason
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
                    ));
                }
                if rt.is_locked().await {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "e2ee workspace is locked",
                    ));
                }
                match rt.inspect_verified_ledger().await {
                    Ok(_) => Ok(payload.to_vec()),
                    Err(RuntimeError::NotInitialized) => Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "e2ee workspace is locked or uninitialized",
                    )),
                    Err(RuntimeError::PendingWipe { reason }) => {
                        if let Some(wiped) = rt.safety_flags().await.wiped_reason {
                            let mut guard = self.workspaces.lock().await;
                            if let Some(entry) = guard.get_mut(workspace_id) {
                                entry.revoked_reason.get_or_insert(wiped);
                            }
                            let msg = format!("{E2EE_REASON_REVOKED}{}", wiped.as_str());
                            self.emit_state(E2eeState::PinRejected {
                                workspace_id: workspace_id.clone(),
                                reason: msg.clone(),
                            });
                            Err(PortError::new(PortErrorKind::Forbidden, msg))
                        } else {
                            self.mark_pending_wipe(workspace_id, reason).await;
                            Err(map_runtime_err(&RuntimeError::PendingWipe { reason }))
                        }
                    }
                    Err(err) => Err(self.handle_runtime_err(workspace_id, err)),
                }
            }
        }
    }

    fn engine_mode_name(&self) -> &'static str {
        "loro_e2ee"
    }

    fn attach_event_sink(&self, sink: Arc<dyn Fn(E2eeState) + Send + Sync>) {
        *self.event_sink.write() = Some(sink);
    }

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let data = match action {
            "status" | "get_state" => self.refresh_and_emit_status(workspace_id).await?,
            "create_group" => self.handle_create_group(workspace_id, &payload).await?,
            "sync_ledger" => self.handle_sync_ledger(workspace_id, &payload).await?,
            "sync_envelopes" => self.handle_sync_envelopes(workspace_id).await?,
            "pair_initiate" => self.handle_pair_initiate(workspace_id, &payload).await?,
            "pair_approve" => self.handle_pair_approve(workspace_id, &payload).await?,
            "pair_complete" => self.handle_pair_complete(workspace_id, &payload).await?,
            "invite_member" => self.handle_invite_member(workspace_id, &payload).await?,
            "admit_member" => self.handle_admit_member(workspace_id, &payload).await?,
            "rotate_epoch" => self.handle_rotate_epoch(workspace_id, &payload).await?,
            "resume_pending_rotations" => {
                self.handle_resume_pending_rotations(workspace_id).await?
            }
            "revoke_device" => self.handle_revoke_device(workspace_id, &payload).await?,
            "remove_member" => self.handle_remove_member(workspace_id, &payload).await?,
            "vault_create" => self.handle_vault_create(workspace_id, &payload).await?,
            "vault_unlock" => self.handle_vault_unlock(workspace_id, &payload).await?,
            "vault_add_slot" => self.handle_vault_add_slot(workspace_id, &payload).await?,
            "vault_remove_slot" => {
                self.handle_vault_remove_slot(workspace_id, &payload)
                    .await?
            }
            "rewrap_kek" => self.handle_rewrap_kek(workspace_id, &payload).await?,
            "lock" => self.handle_lock(workspace_id).await?,
            "unlock" => self.handle_unlock(workspace_id, &payload).await?,
            "complete_pending_wipe" => self.handle_complete_pending_wipe(workspace_id).await?,
            "security_code" => self.handle_security_code(workspace_id, &payload).await?,
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported e2ee action '{other}'"),
                ));
            }
        };
        Ok(ClientReply::Json {
            schema_version: REPLY_SCHEMA_VERSION,
            data,
        })
    }
}

fn require_str<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("payload.{key} must be a non-empty string"),
            )
        })
}

fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn decode_hex_32(raw: &str, field: &str) -> PortResult<[u8; 32]> {
    let bytes = hex::decode(raw.trim()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {field} hex: {err}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 32 bytes (64 hex chars)"),
        )
    })
}

fn decode_hex_16(raw: &str, field: &str) -> PortResult<[u8; 16]> {
    let bytes = hex::decode(raw.trim()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {field} hex: {err}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 16 bytes (32 hex chars)"),
        )
    })
}

fn parse_user_id_or_default(payload: &Value) -> PortResult<UserId> {
    match optional_str(payload, "userId") {
        Some(raw) if raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit()) => {
            decode_hex_32(raw, "userId")
        }
        Some(raw) => {
            let mut hasher = Sha256::new();
            hasher.update(b"lody-e2ee/user-id/v1\0");
            hasher.update(raw.as_bytes());
            Ok(hasher.finalize().into())
        }
        None => {
            let mut buf = [0u8; 32];
            getrandom::fill(&mut buf)
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}")))?;
            Ok(buf)
        }
    }
}

fn parse_optional_membership_id(payload: &Value, key: &str) -> PortResult<MembershipId> {
    if let Some(raw) = optional_str(payload, key) {
        if raw.len() == 32 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
            return decode_hex_16(raw, key);
        }
        let mut hasher = Sha256::new();
        hasher.update(b"lody-e2ee/member-id/v1\0");
        hasher.update(raw.as_bytes());
        let digest = hasher.finalize();
        let mut out = [0u8; 16];
        out.copy_from_slice(&digest[..16]);
        return Ok(out);
    }
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}")))?;
    Ok(buf)
}

fn parse_key_bundle(payload: &Value) -> PortResult<KeyBundle> {
    if let Some(cbor_b64) = optional_str(payload, "keyBundleCborB64") {
        let bytes = BASE64_STANDARD.decode(cbor_b64).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("keyBundleCborB64: {e}"),
            )
        })?;
        let val = decode_bounded(&bytes, &CborLimits::RECORD)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let CborValue::Array(items) = val else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "keyBundleCborB64 must decode to 4-element CBOR array",
            ));
        };
        if items.len() != 4 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "keyBundleCborB64 must have 4 elements",
            ));
        }
        let get_b = |idx: usize| -> PortResult<&[u8]> {
            match &items[idx] {
                CborValue::Bytes(b) => Ok(b.as_slice()),
                _ => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "keyBundle CBOR element must be bytes",
                )),
            }
        };
        return KeyBundle::from_parts(get_b(0)?, get_b(1)?, get_b(2)?, get_b(3)?)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()));
    }
    let kb = payload.get("keyBundle").ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "payload.keyBundle or payload.keyBundleCborB64 is required",
        )
    })?;
    let decode_part = |field: &str| -> PortResult<Vec<u8>> {
        let s = require_str(kb, field)?;
        BASE64_STANDARD
            .decode(s)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, format!("{field}: {e}")))
    };
    let control = decode_part("controlPublicKeyB64")?;
    let signing = decode_part("signingPublicKeyB64")?;
    let encryption = decode_part("encryptionPublicKeyB64")?;
    let transport = decode_part("transportPublicKeyB64")?;
    KeyBundle::from_parts(&control, &signing, &encryption, &transport)
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))
}

fn parse_kdf_params(payload: &Value) -> PortResult<Argon2idParams> {
    let Some(obj) = payload.get("kdfParams") else {
        return Ok(Argon2idParams::recovery_vault_v1());
    };
    let m_cost = obj
        .get("memCostKib")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().m_cost_kib);
    let t_cost = obj
        .get("timeCost")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().t_cost);
    let p_cost = obj
        .get("parallelism")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().p_cost);
    Argon2idParams::new(m_cost, t_cost, p_cost)
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))
}

fn compare_security_code(
    ckpt: &LedgerCheckpointPayload,
    scanned: &str,
    verifier: &Arc<dyn LedgerVerifier>,
) -> PortResult<Value> {
    let trimmed = scanned.trim().to_ascii_lowercase();
    let mine_head = hex::encode(ckpt.head);
    let mine_digest = hex::encode(ckpt.state_digest);

    let (their_version, their_head, their_digest) =
        if let Some(rest) = trimmed.strip_prefix("lody-ledger:1:") {
            let parts: Vec<&str> = rest.split(':').collect();
            if parts.len() != 3 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid lody-ledger QR payload format",
                ));
            }
            let ver = parts[0].parse::<u64>().map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "invalid version in QR payload")
            })?;
            (Some(ver), Some(parts[1].to_string()), parts[2].to_string())
        } else {
            let hex_only: String = trimmed.chars().filter(|c| c.is_ascii_hexdigit()).collect();
            if hex_only.len() != 64 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "scannedCode must be a lody-ledger QR payload or 64-hex digest",
                ));
            }
            (None, None, hex_only)
        };

    let result = match their_version {
        None => {
            if their_digest == mine_digest {
                json!({ "kind": "match", "version": ckpt.length })
            } else {
                json!({ "kind": "unknown" })
            }
        }
        Some(v) if v > ckpt.length => json!({ "kind": "theirs-newer", "version": v }),
        Some(v) if v == ckpt.length => {
            if their_digest == mine_digest && their_head.as_deref().is_none_or(|h| h == mine_head) {
                json!({ "kind": "match", "version": v })
            } else {
                json!({ "kind": "mismatch" })
            }
        }
        Some(v) => {
            let Some(head_str) = their_head else {
                return Ok(
                    json!({ "kind": "theirs-older", "version": v, "prefixConfirmed": false }),
                );
            };
            let head_bytes = decode_hex_32(&head_str, "scannedCode.headHash")?;
            let expected = RetainedStateExpectation {
                genesis: ckpt.genesis,
                position: ckpt.length.saturating_sub(1),
                head: ckpt.head,
                state_digest: Some(ckpt.state_digest),
                supported_capabilities: None,
            };
            let view = verifier
                .restore_retained_state(
                    &ckpt.retained_state_v7,
                    &expected,
                    &ProtocolProfile::LODY_V1,
                )
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if view.has_verified_tip(LedgerTip {
                head: head_bytes,
                length: v,
            }) {
                json!({ "kind": "theirs-older", "version": v, "prefixConfirmed": true })
            } else {
                json!({ "kind": "mismatch" })
            }
        }
    };
    Ok(result)
}

fn map_runtime_err(err: &RuntimeError) -> PortError {
    match err {
        RuntimeError::UpgradeRequired {
            position,
            head,
            detail,
        } => PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "{E2EE_REASON_UPGRADE_REQUIRED}pos={position}:head={}:{detail}",
                hex::encode(head)
            ),
        ),
        RuntimeError::PendingWipe { reason } => PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
        ),
        RuntimeError::Locked => {
            PortError::new(PortErrorKind::Unavailable, "e2ee workspace is locked")
        }
        RuntimeError::NotInitialized => {
            PortError::new(PortErrorKind::NotFound, "e2ee workspace is not initialized")
        }
        RuntimeError::CorruptCustody(msg) if msg.contains("empty custody blob") => {
            PortError::new(PortErrorKind::NotFound, msg)
        }
        RuntimeError::ClockSkewOrUnavailable(msg) => PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_SEALING_HELD}{msg}"),
        ),
        RuntimeError::MissingKey(msg) => PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_AWAITING_KEYS}{msg}"),
        ),
        RuntimeError::Unauthorized(msg) => PortError::new(PortErrorKind::Forbidden, msg),
        RuntimeError::Conflict(msg) => PortError::new(PortErrorKind::Conflict, msg),
        RuntimeError::InvalidInput(msg) => PortError::new(PortErrorKind::InvalidInput, msg),
        RuntimeError::Unsupported(msg)
        | RuntimeError::Backend(BackendError::Unsupported(msg))
        | RuntimeError::Kek(KekError::Unsupported(msg))
        | RuntimeError::Keyring(KeyringError::Unsupported(msg)) => {
            PortError::capability_unavailable(msg)
        }
        RuntimeError::Backend(BackendError::NotFound) | RuntimeError::Kek(KekError::NotFound) => {
            PortError::new(PortErrorKind::NotFound, err.to_string())
        }
        RuntimeError::Backend(BackendError::Unauthorized(msg)) => {
            PortError::new(PortErrorKind::Unauthorized, msg)
        }
        RuntimeError::Backend(BackendError::Conflict)
        | RuntimeError::Store(StoreError::Conflict { .. }) => {
            PortError::new(PortErrorKind::Conflict, err.to_string())
        }
        RuntimeError::Backend(BackendError::RateLimited) => {
            PortError::with_code(ErrorCode::RateLimited, err.to_string())
        }
        RuntimeError::Backend(BackendError::Network(msg)) => PortError::retryable(msg, None),
        RuntimeError::Kek(KekError::UnwrapFailed(msg)) => {
            PortError::new(PortErrorKind::Forbidden, msg)
        }
        _ => PortError::new(PortErrorKind::Internal, err.to_string()),
    }
}

/// Encodes a [`KeyBundle`] into its canonical 4-element CBOR array for `admit_member`.
pub fn encode_key_bundle_cbor(kb: &KeyBundle) -> PortResult<Vec<u8>> {
    encode_bounded(
        &CborValue::Array(vec![
            CborValue::Bytes(kb.control_public_key().to_vec()),
            CborValue::Bytes(kb.signing_public_key().to_vec()),
            CborValue::Bytes(kb.encryption_public_key().to_vec()),
            CborValue::Bytes(kb.transport_public_key().to_vec()),
        ]),
        &CborLimits::RECORD,
    )
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}
