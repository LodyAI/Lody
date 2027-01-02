//! Workspace E2EE slot lifecycle state machine, `E2eeRuntime` binding, content gates,
//! ledger/epoch operations, and legacy TS cutover detection.

use super::custody::has_valid_account_hash;
use super::intent::LogoutFenceGuard;
use super::pins::VerifiedPinProof;
use super::{DEFAULT_KEK_ID, DEFAULT_WRITER_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED,
    E2EE_REASON_SEALING_HELD, E2EE_REASON_UPGRADE_REQUIRED, E2eeStateV2,
};
use crate::e2ee_adapter::ClockPortE2eeClock;
use crate::port::E2eeState;
use crate::util::{
    decode_hex_16, decode_hex_32, is_hex_64, optional_str, random_bytes, require_str,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_ports::{
    ErrorCode, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded};
use loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerView;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    KeyBundle, LedgerTip, MembershipId, UserId,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    BackendError, E2eeRuntime, E2eeRuntimeConfig, KekError, KeyringError, LedgerCheckpointPayload,
    PendingPairingSession, RotationKind, RuntimeError, RuntimeStatusSnapshot, StoreError,
    WipeReason,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::symlink_metadata;
use std::sync::Arc;

pub(super) const LEGACY_PHASE: &str = "local-data-incompatible";
pub(super) const LEGACY_REASON: &str = "local_data_incompatible";

pub(super) struct PendingPairingEntry {
    pub(super) session: PendingPairingSession,
    pub(super) member_id: MembershipId,
    pub(super) genesis: GroupId,
}

/// Active encrypted workspace slot holding runtime handle, unlock status, pairing session,
/// revocation reason, host KEK key ID, and content remote readiness.
pub(crate) struct EncryptedWorkspaceSlot {
    pub(super) runtime: Arc<E2eeRuntime>,
    pub(super) unlocked: bool,
    pub(super) pending_pairing: Option<PendingPairingEntry>,
    pub(super) revoked_reason: Option<WipeReason>,
    pub(super) key_id: String,
    pub(super) content_remote_ready: bool,
}

/// Explicit per-workspace E2EE slot replacing loose parallel sets and shadow maps.
pub(crate) enum WorkspaceE2eeSlot {
    Isolated,
    Plaintext { content_remote_ready: bool },
    Encrypted(Box<EncryptedWorkspaceSlot>),
}

fn build_runtime_config(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    key_id: &str,
    writer: &str,
) -> E2eeRuntimeConfig {
    let server_id = engine
        .control_backend()
        .profile()
        .server_id
        .as_str()
        .to_string();
    let backend_adapter = engine.control_adapter(workspace_id);
    let kek_adapter = Arc::new(engine.kek_adapter(workspace_id, "lody-host-kek"));
    let mut cfg = E2eeRuntimeConfig::new(
        server_id,
        workspace_id.0.clone(),
        Arc::new(backend_adapter),
        Arc::clone(&engine.store),
        kek_adapter,
        Arc::clone(&engine.keyring_sync),
    );
    cfg.writer = writer.to_string();
    cfg.key_id = key_id.to_string();
    cfg.wiper = Arc::clone(&engine.wiper);
    cfg.clock = Arc::new(ClockPortE2eeClock::new(Arc::clone(&engine.clock)));
    cfg.verifier = Arc::clone(&engine.verifier);
    cfg
}

fn ensure_encrypted_slot<'a>(
    engine: &LoroE2eeRuntimeEngine,
    map: &'a mut BTreeMap<WorkspaceId, WorkspaceE2eeSlot>,
    workspace_id: &WorkspaceId,
    group_id: Option<GroupId>,
) -> PortResult<&'a mut EncryptedWorkspaceSlot> {
    let needs_init = !matches!(map.get(workspace_id), Some(WorkspaceE2eeSlot::Encrypted(_)));
    if needs_init {
        let cfg = build_runtime_config(engine, workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
        let runtime = match group_id {
            Some(gid) => Arc::new(E2eeRuntime::for_group(cfg, gid)),
            None => Arc::new(E2eeRuntime::new(cfg)),
        };
        let remote_ready = matches!(
            map.get(workspace_id),
            Some(WorkspaceE2eeSlot::Plaintext {
                content_remote_ready: true
            })
        );
        map.insert(
            workspace_id.clone(),
            WorkspaceE2eeSlot::Encrypted(Box::new(EncryptedWorkspaceSlot {
                runtime,
                unlocked: false,
                pending_pairing: None,
                revoked_reason: None,
                key_id: DEFAULT_KEK_ID.to_string(),
                content_remote_ready: remote_ready,
            })),
        );
    }
    match map.get_mut(workspace_id) {
        Some(WorkspaceE2eeSlot::Encrypted(slot)) => Ok(slot),
        _ => Err(PortError::new(
            PortErrorKind::Internal,
            "failed to insert encrypted E2EE workspace slot",
        )),
    }
}

pub(super) async fn resolve_runtime_for_command(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    group_id: Option<GroupId>,
) -> PortResult<Arc<E2eeRuntime>> {
    let effective_gid = match group_id {
        Some(gid) => Some(gid),
        None => match engine.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                Some(decode_hex_32(&genesis_hash, "genesis_hash")?)
            }
            _ => None,
        },
    };
    let existing = {
        let mut guard = engine.workspaces.write();
        let slot = ensure_encrypted_slot(engine, &mut guard, workspace_id, effective_gid)?;
        Arc::clone(&slot.runtime)
    };
    if let Some(gid) = effective_gid
        && existing.scope().await.is_none()
    {
        let cfg = build_runtime_config(engine, workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
        let rebound = Arc::new(E2eeRuntime::for_group(cfg, gid));
        let mut guard = engine.workspaces.write();
        if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
            slot.runtime = Arc::clone(&rebound);
        }
        return Ok(rebound);
    }
    Ok(existing)
}

pub(super) async fn seal_outbound_bytes(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    plaintext: &[u8],
) -> PortResult<Vec<u8>> {
    drop(open_inbound_bytes(engine, workspace_id, &[]).await?);
    if let WorkspaceSecurityMode::Encrypted { genesis_hash } =
        engine.workspace_security_mode(workspace_id)
    {
        let gid = decode_hex_32(&genesis_hash, "genesis_hash")?;
        let rt = resolve_runtime_for_command(engine, workspace_id, Some(gid)).await?;
        let mut snap = rt
            .status_snapshot()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        if !snap.can_seal_writes
            && !snap.locked
            && snap.pending_wipe.is_none()
            && snap.wiped_reason.is_none()
            && snap.upgrade_required.is_none()
        {
            drop(rt.sync_keyring().await);
            snap = rt
                .status_snapshot()
                .await
                .map_err(|e| map_runtime_err(&e))?;
        }
        if !snap.can_seal_writes {
            drop(engine.refresh_and_emit_status(workspace_id).await);
            let reason = format!(
                "{E2EE_REASON_SEALING_HELD}epoch={}",
                snap.active_epoch.unwrap_or(0)
            );
            engine.emit_state(E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: reason.clone(),
            });
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }
    }
    Ok(plaintext.to_vec())
}

pub(super) async fn open_inbound_bytes(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    payload: &[u8],
) -> PortResult<Vec<u8>> {
    match engine.workspace_security_mode(workspace_id) {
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
            let rt = resolve_runtime_for_command(engine, workspace_id, Some(gid)).await?;
            let snap = rt
                .status_snapshot()
                .await
                .map_err(|e| map_runtime_err(&e))?;
            enforce_snapshot_read_gate(engine, workspace_id, &rt, &snap).await?;

            match rt.inspect_verified_ledger().await {
                Ok(_) => Ok(payload.to_vec()),
                Err(RuntimeError::NotInitialized) => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "e2ee workspace is locked or uninitialized",
                )),
                Err(RuntimeError::PendingWipe { reason }) => {
                    let post = match rt.status_snapshot().await {
                        Ok(s) => Some(s),
                        Err(err) => {
                            drop(err);
                            None
                        }
                    };
                    if let Some(wiped) = post.and_then(|s| s.wiped_reason) {
                        engine.record_revoked_reason(workspace_id, wiped);
                        let msg = format!("{E2EE_REASON_REVOKED}{}", wiped.as_str());
                        engine.emit_state(E2eeState::PinRejected {
                            workspace_id: workspace_id.clone(),
                            reason: msg.clone(),
                        });
                        Err(PortError::new(PortErrorKind::Forbidden, msg))
                    } else {
                        engine.mark_pending_wipe(workspace_id, reason);
                        Err(map_runtime_err(&RuntimeError::PendingWipe { reason }))
                    }
                }
                Err(err) => Err(engine.handle_runtime_err(workspace_id, err)),
            }
        }
    }
}

async fn enforce_snapshot_read_gate(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    rt: &Arc<E2eeRuntime>,
    snap: &RuntimeStatusSnapshot,
) -> PortResult<()> {
    if let Some(reason) = snap.wiped_reason {
        drop(rt.complete_pending_wipe().await);
        engine.record_revoked_reason(workspace_id, reason);
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
        ));
    }
    if let Some(reason) = snap.pending_wipe {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
        ));
    }
    if let Some(ref halt) = snap.upgrade_required {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_UPGRADE_REQUIRED}{}", halt.detail),
        ));
    }
    if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = engine.workspaces.read().get(workspace_id)
        && let Some(reason) = slot.revoked_reason
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
        ));
    }
    if engine.local_data_incompatible(workspace_id, snap) {
        engine.emit_state_v2(crate::e2ee::E2eeStateV2::LocalDataIncompatible {
            workspace_id: workspace_id.clone(),
            reason: LEGACY_REASON.to_string(),
        });
        engine.emit_runtime_state_event(lody_mobile_projection::E2eeStateEvent {
            workspace_id: workspace_id.0.clone(),
            state: lody_mobile_projection::E2eeWorkspaceStateKind::Error,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some(LEGACY_REASON.to_string()),
            requires_recovery: Some(true),
        });
        return Err(PortError::new(PortErrorKind::Unavailable, LEGACY_REASON));
    }
    if snap.locked {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "e2ee workspace is locked",
        ));
    }
    Ok(())
}

impl LoroE2eeRuntimeEngine {
    pub(super) fn is_workspace_unlocked(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.workspaces.read().get(workspace_id),
            Some(WorkspaceE2eeSlot::Encrypted(slot)) if slot.unlocked
        )
    }

    pub(super) fn unlocked_encrypted_workspaces(&self) -> Vec<WorkspaceId> {
        self.workspaces
            .read()
            .iter()
            .filter_map(|(ws, slot)| match slot {
                WorkspaceE2eeSlot::Encrypted(enc) if enc.unlocked => Some(ws.clone()),
                _ => None,
            })
            .collect()
    }

    pub(super) fn mark_workspace_unlocked(&self, workspace_id: &WorkspaceId, unlocked: bool) {
        {
            let mut guard = self.workspaces.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
                slot.unlocked = unlocked;
            }
        }
        if !unlocked {
            self.unsealed_deks.write().evict_workspace(workspace_id);
            if let Some(ring) = self.at_rest_keys.as_ref() {
                ring.forget(&workspace_id.0);
            }
        }
    }

    pub(super) fn set_slot_content_remote_ready(&self, workspace_id: &WorkspaceId, ready: bool) {
        let mut guard = self.workspaces.write();
        match guard.get_mut(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(slot)) => {
                slot.content_remote_ready = ready;
            }
            Some(WorkspaceE2eeSlot::Plaintext {
                content_remote_ready,
            }) => {
                *content_remote_ready = ready;
            }
            Some(WorkspaceE2eeSlot::Isolated) | None => {
                if !ready {
                    return;
                }
                match self.pinned_mode(workspace_id) {
                    Some(WorkspaceSecurityMode::Plaintext) => {
                        guard.insert(
                            workspace_id.clone(),
                            WorkspaceE2eeSlot::Plaintext {
                                content_remote_ready: true,
                            },
                        );
                    }
                    Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                        if let Ok(gid) = decode_hex_32(&genesis_hash, "genesis_hash")
                            && let Ok(slot) =
                                ensure_encrypted_slot(self, &mut guard, workspace_id, Some(gid))
                        {
                            slot.content_remote_ready = true;
                        }
                    }
                    None | Some(WorkspaceSecurityMode::Unknown) => {}
                }
            }
        }
    }

    pub(super) fn clear_slot_content_remotes(&self) {
        let mut guard = self.workspaces.write();
        for slot in guard.values_mut() {
            match slot {
                WorkspaceE2eeSlot::Encrypted(enc) => enc.content_remote_ready = false,
                WorkspaceE2eeSlot::Plaintext {
                    content_remote_ready,
                } => *content_remote_ready = false,
                WorkspaceE2eeSlot::Isolated => {}
            }
        }
    }

    pub(super) fn has_slot_content_remote(&self, workspace_id: &WorkspaceId) -> bool {
        match self.workspaces.read().get(workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(enc)) => enc.content_remote_ready,
            Some(WorkspaceE2eeSlot::Plaintext {
                content_remote_ready,
            }) => *content_remote_ready,
            Some(WorkspaceE2eeSlot::Isolated) | None => false,
        }
    }

    pub(super) fn record_revoked_reason(&self, workspace_id: &WorkspaceId, reason: WipeReason) {
        let mut guard = self.workspaces.write();
        if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
            slot.unlocked = false;
            slot.revoked_reason.get_or_insert(reason);
        }
        drop(guard);
        self.unsealed_deks.write().evict_workspace(workspace_id);
        if let Some(ring) = self.at_rest_keys.as_ref() {
            ring.forget(&workspace_id.0);
        }
    }

    pub(super) fn group_id_from_pin_or_payload(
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

    pub(super) fn has_legacy_ts_marker(&self, workspace_id: &WorkspaceId) -> bool {
        if self.legacy_ts_workspaces.read().contains(workspace_id) {
            return true;
        }
        let id = &workspace_id.0;
        if !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return false;
        }
        let Some(root) = self.legacy_ts_data_dir.read().clone() else {
            return false;
        };

        let Ok(accounts) = root.join("e2ee").read_dir() else {
            return false;
        };
        accounts.flatten().any(|account| {
            let name = account.file_name();
            let workspace_dir = account.path().join(id);
            has_valid_account_hash(name.as_encoded_bytes())
                && account.file_type().is_ok_and(|kind| kind.is_dir())
                && symlink_metadata(&workspace_dir).is_ok_and(|info| info.is_dir())
                && symlink_metadata(workspace_dir.join("binding.json"))
                    .is_ok_and(|info| info.is_file())
        })
    }

    pub(super) fn local_data_incompatible(
        &self,
        workspace_id: &WorkspaceId,
        snap: &RuntimeStatusSnapshot,
    ) -> bool {
        snap.persisted_revision.is_none()
            && snap.pending_wipe.is_none()
            && snap.wiped_reason.is_none()
            && snap.upgrade_required.is_none()
            && self.has_legacy_ts_marker(workspace_id)
    }

    async fn legacy_cutover_reply(
        &self,
        workspace_id: &WorkspaceId,
        rt: &E2eeRuntime,
    ) -> PortResult<Option<Value>> {
        if self.has_legacy_ts_marker(workspace_id)
            && rt
                .status_snapshot()
                .await
                .map_err(|e| map_runtime_err(&e))?
                .persisted_revision
                .is_none()
        {
            let state = self.refresh_and_emit_status(workspace_id).await?;
            if state.get("phase").unwrap_or(&serde_json::Value::Null) == LEGACY_PHASE
                || state.get("phase").unwrap_or(&serde_json::Value::Null) == "awaiting_approval"
            {
                return Ok(Some(json!({
                    "workspaceId": workspace_id.0,
                    "locked": true,
                    "state": state,
                })));
            }
        }
        Ok(None)
    }

    pub(super) async fn handle_create_group(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let user_id = parse_user_id_or_default(payload)?;
        let membership_id = parse_optional_membership_id(payload, "membershipId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let group_id = Box::pin(rt.create_group(user_id, membership_id))
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let genesis = GenesisHash::from_bytes(group_id);
        let genesis_hash = genesis.to_hex();
        self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
            workspace_id.clone(),
            genesis,
        ))?;
        self.finish_workspace_unlock(workspace_id).await?;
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

    pub(super) async fn handle_sync_ledger(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
        receive_missing_key: bool,
    ) -> PortResult<Value> {
        let maybe_gid = self.group_id_from_pin_or_payload(workspace_id, payload)?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, maybe_gid)
            .await?;
        if let Some(state) = self.legacy_cutover_reply(workspace_id, &rt).await? {
            return Ok(state);
        }
        let at_rest_guard = if !self.is_workspace_unlocked(workspace_id)
            && rt.device_id().await.is_some()
            && !rt.is_locked().await
        {
            self.prepare_at_rest_key_for_unlock(workspace_id, &rt, true)
                .await
        } else {
            super::at_rest::PendingAtRestKeyGuard::noop()
        };
        match rt.sync_ledger().await {
            Ok(snap) => {
                let genesis = GenesisHash::from_bytes(snap.genesis);
                let genesis_hash = genesis.to_hex();
                self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                    workspace_id.clone(),
                    genesis,
                ))?;
                // An upgrade halt stops `unlock` after the runtime already opened its keys. The
                // replay that clears the halt has to finish that unlock.
                // A deliberate lock keeps the device id, and a device without custody is not locked,
                // so both are checked.
                if !self.is_workspace_unlocked(workspace_id)
                    && rt.device_id().await.is_some()
                    && !rt
                        .status_snapshot()
                        .await
                        .map_err(|e| self.handle_runtime_err(workspace_id, e))?
                        .locked
                {
                    self.finish_workspace_unlock_with_guard(workspace_id, at_rest_guard)
                        .await?;
                } else {
                    drop(at_rest_guard);
                }
                // Mobile activation syncs only the ledger before opening content.
                // Explicit refresh runs the full envelope round separately.
                if receive_missing_key {
                    drop(self.receive_missing_epoch(workspace_id, &rt, &snap).await?);
                }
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
            Err(err) => Err(self.finish_runtime_err(workspace_id, err)),
        }
    }

    pub(super) async fn handle_sync_envelopes(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        if let Some(state) = self.legacy_cutover_reply(workspace_id, &rt).await? {
            return Ok(state);
        }
        let received = match rt.inspect_verified_ledger().await {
            Ok(snap) => self.receive_missing_epoch(workspace_id, &rt, &snap).await?,
            Err(_) => None,
        };
        let result = match received {
            Some(report) => Ok(report),
            None => rt.sync_envelopes().await,
        };
        match result {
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
            Err(err) => Err(self.finish_runtime_err(workspace_id, err)),
        }
    }

    fn workspace_id_for_runtime(
        &self,
        rt: &E2eeRuntime,
        scope: &loro_e2ee::CustodyScope,
    ) -> Option<WorkspaceId> {
        let rt_ptr: *const E2eeRuntime = rt;
        if let Some(ws) = self
            .workspaces
            .read()
            .iter()
            .find_map(|(ws, slot)| match slot {
                WorkspaceE2eeSlot::Encrypted(s)
                    if std::ptr::eq(Arc::as_ptr(&s.runtime), rt_ptr) =>
                {
                    Some(ws.clone())
                }
                _ => None,
            })
        {
            return Some(ws);
        }
        let target_hex = hex::encode(scope.group_id);
        self.pins
            .snapshot()
            .into_iter()
            .find_map(|(ws, mode)| match mode {
                WorkspaceSecurityMode::Encrypted { genesis_hash } if genesis_hash == target_hex => {
                    Some(ws)
                }
                _ => None,
            })
    }

    async fn discard_rejected_unstaged_candidates(&self, rt: &E2eeRuntime) {
        let Some(scope) = rt.scope().await else {
            return;
        };
        let mut removed = false;
        for attempt in 0..MAX_STAGED_CLEANUP_OCC_RETRIES {
            let loaded = match self.store.load(&scope).await {
                Ok(Some(state)) => state,
                Ok(None) => return,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "failed to load e2ee store while discarding rejected unstaged rotation candidate"
                    );
                    return;
                }
            };
            if loaded.safety_flags.effective_wipe_reason().is_some()
                || loaded.custody_blob.is_empty()
            {
                return;
            }
            if !loaded
                .safety_flags
                .staged_candidates
                .iter()
                .any(|c| c.stage_token.is_none())
            {
                return;
            }
            let expected_rev = loaded.rev;
            let mut next = loaded;
            next.safety_flags
                .staged_candidates
                .retain(|c| c.stage_token.is_some());
            match self
                .store
                .save_atomic(&scope, Some(expected_rev), &next)
                .await
            {
                Ok(_) => {
                    removed = true;
                    break;
                }
                Err(StoreError::Conflict { .. })
                    if attempt + 1 < MAX_STAGED_CLEANUP_OCC_RETRIES =>
                {
                    continue;
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "failed to discard rejected unstaged rotation candidate from e2ee store"
                    );
                    return;
                }
            }
        }
        if removed {
            let unlock_res = if let Some(ws) = self.workspace_id_for_runtime(rt, &scope) {
                match Box::pin(self.unlock_runtime_with_at_rest_key(&ws, rt)).await {
                    Ok(guard) => {
                        if let Err(err) = self.finish_workspace_unlock_with_guard(&ws, guard).await
                        {
                            lody_telemetry::tracing::warn!(
                                workspace_id = %ws.0,
                                error = %err,
                                "failed to finish workspace unlock after discarding rejected unstaged rotation candidate"
                            );
                        }
                        Ok(())
                    }
                    Err(err) => Err(err),
                }
            } else {
                Box::pin(rt.unlock()).await
            };
            if let Err(err) = unlock_res {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "failed to reload e2ee runtime after discarding rejected unstaged rotation candidate"
                );
            }
        }
    }

    pub(super) async fn run_rotate_epoch(
        &self,
        rt: &E2eeRuntime,
        kind: RotationKind,
    ) -> Result<u32, RuntimeError> {
        match Box::pin(rt.rotate_epoch(kind)).await {
            Ok(epoch) => Ok(epoch),
            Err(err) => {
                if is_definitive_stage_rejection(&err) {
                    self.discard_rejected_unstaged_candidates(rt).await;
                }
                Err(err)
            }
        }
    }

    pub(super) async fn run_resume_pending_rotations(
        &self,
        rt: &E2eeRuntime,
    ) -> Result<Vec<u32>, RuntimeError> {
        match Box::pin(rt.resume_pending_rotations()).await {
            Ok(epochs) => Ok(epochs),
            Err(err) => {
                if is_definitive_stage_rejection(&err) {
                    self.discard_rejected_unstaged_candidates(rt).await;
                }
                Err(err)
            }
        }
    }

    pub(super) async fn rotate_epoch_typed(
        &self,
        workspace_id: &WorkspaceId,
        kind: RotationKind,
    ) -> PortResult<(u32, Value)> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match Box::pin(self.run_rotate_epoch(&rt, kind)).await {
            Ok(epoch) => {
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok((epoch, state))
            }
            Err(err) => Err(self.finish_runtime_err(workspace_id, err)),
        }
    }

    pub(super) async fn handle_rotate_epoch(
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

        let (epoch, state) = self.rotate_epoch_typed(workspace_id, kind).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "epoch": epoch,
            "state": state,
        }))
    }

    pub(super) async fn handle_resume_pending_rotations(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let completed_epochs = Box::pin(self.run_resume_pending_rotations(&rt))
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "completedEpochs": completed_epochs,
            "state": state,
        }))
    }

    pub(super) async fn revoke_device_typed(
        &self,
        workspace_id: &WorkspaceId,
        target_device_id: [u8; 32],
        cloud_machine: bool,
    ) -> PortResult<(u32, Value)> {
        let kind = if cloud_machine {
            RotationKind::RevokeCloudMachineAndPublishEpoch {
                target_cloud_device_id: target_device_id,
            }
        } else {
            RotationKind::RevokeDeviceAndPublishEpoch { target_device_id }
        };
        self.rotate_epoch_typed(workspace_id, kind).await
    }

    pub(super) async fn handle_revoke_device(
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
        let (epoch, state) = self
            .revoke_device_typed(workspace_id, target_device_id, cloud_machine)
            .await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "epoch": epoch,
            "revokedDeviceId": hex::encode(target_device_id),
            "cloudMachine": cloud_machine,
            "state": state,
        }))
    }

    pub(super) async fn remove_member_typed(
        &self,
        workspace_id: &WorkspaceId,
        membership_id: [u8; 16],
    ) -> PortResult<(u32, Value)> {
        self.rotate_epoch_typed(
            workspace_id,
            RotationKind::RemoveMemberAndPublishEpoch { membership_id },
        )
        .await
    }

    pub(super) async fn handle_remove_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let raw_mid = require_str(payload, "membershipId")?;
        let membership_id = decode_hex_16(raw_mid, "membershipId")?;
        let (epoch, state) = self
            .remove_member_typed(workspace_id, membership_id)
            .await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "epoch": epoch,
            "removedMembershipId": hex::encode(membership_id),
            "state": state,
        }))
    }

    async fn emit_logout_locked_fallback(&self, ws: &WorkspaceId) {
        self.emit_state_v2(crate::e2ee::E2eeStateV2::Locked {
            workspace_id: ws.clone(),
            genesis_hash: None,
        });
        self.emit_runtime_state_event(lody_mobile_projection::E2eeStateEvent {
            workspace_id: ws.0.clone(),
            state: lody_mobile_projection::E2eeWorkspaceStateKind::Locked,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some("logout".to_string()),
            requires_recovery: None,
        });
    }

    async fn emit_logout_locked_workspace(&self, ws: &WorkspaceId) -> PortResult<Value> {
        self.emit_state(E2eeState::Locked {
            workspace_id: ws.clone(),
        });
        let state_res = self.refresh_and_emit_status(ws).await;
        if state_res.is_err() {
            self.emit_logout_locked_fallback(ws).await;
        }
        state_res
    }

    pub(super) async fn handle_lock(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let is_logout = matches!(
            payload.get("reason").and_then(Value::as_str).map(str::trim),
            Some("logout" | "sign_out")
        );
        if is_logout {
            // Step 1: Immediately arm the RAII `LogoutFenceGuard` (incrementing
            // `logout_in_progress` and bumping `logout_gen`) and execute lock/purge BEFORE waiting
            // on `seed_lock`: clear recovery vault, lock all mounted encrypted runtimes, mark every
            // workspace unlocked=false, and fire the synchronous pre-logout hook (halting
            // session observers + purging decrypted caches & `local_owner_hex`).
            let logout_fence = LogoutFenceGuard::enter(self);
            self.open_key_rounds.cancel_all();
            let closed_workspaces: Vec<WorkspaceId> = {
                let mut readers = self.desktop_readers.write();
                let wss = readers
                    .iter()
                    .filter(|(_, m)| !m.is_empty())
                    .map(|(ws, _)| ws.clone())
                    .collect();
                readers.clear();
                wss
            };
            for ws in &closed_workspaces {
                self.notify_desktop_readers_closed(ws);
            }
            self.desktop_rpc_originals.write().clear();
            self.desktop_local_pairings.write().clear();
            self.desktop_account_pairing.write().clear();
            self.pairing_sessions.clear();
            *self.cached_recovery_vault.lock().await = None;
            let mounted: Vec<(WorkspaceId, Arc<E2eeRuntime>)> = self
                .workspaces
                .read()
                .iter()
                .filter_map(|(ws, slot)| match slot {
                    WorkspaceE2eeSlot::Encrypted(s) => Some((ws.clone(), Arc::clone(&s.runtime))),
                    WorkspaceE2eeSlot::Isolated | WorkspaceE2eeSlot::Plaintext { .. } => None,
                })
                .collect();
            let target_is_encrypted = !workspace_id.0.trim().is_empty()
                && matches!(
                    self.workspace_security_mode(workspace_id),
                    WorkspaceSecurityMode::Encrypted { .. }
                );
            let mut first_lock_err: Option<PortError> = None;
            for (ws, rt) in &mounted {
                if !target_is_encrypted || ws != workspace_id {
                    if let Err(err) = rt.lock().await {
                        let mapped = self.handle_runtime_err(ws, err);
                        if first_lock_err.is_none() {
                            first_lock_err = Some(mapped);
                        }
                    }
                    self.mark_workspace_unlocked(ws, false);
                }
            }
            let target_lock_res: Option<PortResult<()>> = if target_is_encrypted {
                match self.resolve_runtime_for_command(workspace_id, None).await {
                    Ok(rt) => {
                        let res = rt
                            .lock()
                            .await
                            .map_err(|e| self.handle_runtime_err(workspace_id, e));
                        self.mark_workspace_unlocked(workspace_id, false);
                        Some(res)
                    }
                    Err(err) => {
                        self.mark_workspace_unlocked(workspace_id, false);
                        Some(Err(err))
                    }
                }
            } else {
                None
            };
            let pre_logout_hook = self.pre_logout_hook.read().clone();
            if let Some(hook) = pre_logout_hook {
                hook();
            }

            // Step 2: Acquire the short-held async `seed_lock` fence (never held across network
            // I/O because `roost_writer_owner_b64` resolves account outside the lock and checks
            // `logout_gen` on entry).
            let _seed_guard = self.seed_lock.lock().await;

            // Step 3: Collect candidate accounts strictly from non-blocking local/cached identity
            // (`cached_user_id()`, `last_bound_account_id`, `pending_seed_delete_accounts`, and
            // `payload["accountId"]`) and remove all scoped seed files, legacy
            // `roost_writer_seed.bin`, and `roost_writer_seed*.tmp` strictly BEFORE broadcasting
            // any Locked state event. Never deletes E2EE custody.
            let payload_account = payload.get("accountId").and_then(Value::as_str);
            let seed_res = self.delete_roost_writer_seeds_under_lock(payload_account);

            // Step 4: Only after Step 3 completes, broadcast `E2eeState::Locked`,
            // `E2eeStateV2::Locked`, and `E2eeStateEvent` for all mounted encrypted workspaces.
            for (ws, _) in &mounted {
                if !target_is_encrypted || ws != workspace_id {
                    drop(self.emit_logout_locked_workspace(ws).await);
                }
            }
            if !target_is_encrypted {
                logout_fence.finish_under_seed_lock();
                drop(_seed_guard);
                if let Some(err) = first_lock_err.or(seed_res.err()) {
                    return Err(err);
                }
                return Ok(json!({
                    "workspaceId": workspace_id.0,
                    "locked": true,
                }));
            }
            let target_lock_err = target_lock_res.and_then(Result::err);
            let state_res = if target_lock_err.is_none() {
                self.emit_logout_locked_workspace(workspace_id).await
            } else {
                self.emit_state(E2eeState::Locked {
                    workspace_id: workspace_id.clone(),
                });
                self.emit_logout_locked_fallback(workspace_id).await;
                Ok(Value::Null)
            };
            logout_fence.finish_under_seed_lock();
            drop(_seed_guard);
            if let Some(err) = first_lock_err.or(target_lock_err).or(seed_res.err()) {
                return Err(err);
            }
            let state = state_res?;
            return Ok(json!({
                "workspaceId": workspace_id.0,
                "locked": true,
                "state": state,
            }));
        }
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let lock_res = rt
            .lock()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e));
        self.mark_workspace_unlocked(workspace_id, false);
        *self.cached_recovery_vault.lock().await = None;
        lock_res?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "locked": true,
            "state": state,
        }))
    }

    pub(super) async fn handle_unlock(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let maybe_gid = self.group_id_from_pin_or_payload(workspace_id, payload)?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, maybe_gid)
            .await?;
        if let Some(state) = self.legacy_cutover_reply(workspace_id, &rt).await? {
            return Ok(state);
        }
        let mut at_rest_guard = self
            .prepare_at_rest_key_for_unlock(workspace_id, &rt, false)
            .await;
        let unlocked = match Box::pin(rt.unlock()).await {
            // The halt may come from an older version of this app. Only replaying the ledger with
            // this version can tell, and clears the halt if every record is supported now.
            Err(RuntimeError::UpgradeRequired { .. }) => {
                drop(at_rest_guard);
                at_rest_guard = self
                    .prepare_at_rest_key_for_unlock(workspace_id, &rt, true)
                    .await;
                match rt.sync_ledger().await {
                    Ok(_) => Box::pin(rt.unlock()).await,
                    Err(err) => Err(err),
                }
            }
            result => result,
        };
        match unlocked {
            Ok(()) => {
                if let Some(scope) = rt.scope().await {
                    let genesis = GenesisHash::from_bytes(scope.group_id);
                    self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                        workspace_id.clone(),
                        genesis,
                    ))?;
                }
                self.finish_workspace_unlock_with_guard(workspace_id, at_rest_guard)
                    .await?;
                self.refresh_bound_account_id();
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "locked": false,
                    "state": state,
                }))
            }
            Err(err) => {
                drop(at_rest_guard);
                if matches!(err, RuntimeError::CorruptCustody(_))
                    && has_empty_custody_blob(&rt, &self.store).await
                {
                    drop(self.refresh_and_emit_status(workspace_id).await);
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "e2ee workspace custody is not initialized",
                    ));
                }
                Err(self.finish_runtime_err(workspace_id, err))
            }
        }
    }

    /// Completes a pending wipe only when the runtime has a concrete bound scope and persisted
    /// custody/wipe state; wiping an uninitialized empty scope never fabricates `wipeCompleted: true`.
    pub(super) async fn handle_complete_pending_wipe(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let before = rt
            .status_snapshot()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        if before.scope.is_none()
            || (before.persisted_revision.is_none()
                && before.pending_wipe.is_none()
                && before.wiped_reason.is_none())
        {
            let state = self.refresh_and_emit_status(workspace_id).await?;
            return Ok(json!({
                "workspaceId": workspace_id.0,
                "wipeCompleted": false,
                "state": state,
            }));
        }

        rt.complete_pending_wipe()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let after = rt
            .status_snapshot()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let wiped = after
            .wiped_reason
            .or(before.pending_wipe)
            .or(before.wiped_reason);
        if let Some(reason) = wiped {
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) =
                self.workspaces.write().get_mut(workspace_id)
            {
                slot.unlocked = false;
                slot.revoked_reason.get_or_insert(reason);
                slot.pending_pairing = None;
            }
            if let Some(ring) = self.at_rest_keys.as_ref() {
                ring.forget(&workspace_id.0);
            }
        }
        *self.cached_recovery_vault.lock().await = None;
        let wipe_completed = after.wiped_reason.is_some();
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "wipeCompleted": wipe_completed,
            "state": state,
        }))
    }

    /// Begin a fresh pairing only after a completed wipe. The durable revision
    /// fences a delayed confirmation from changing a replacement identity.
    pub(super) async fn handle_reset_revoked_identity(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        self.pins.check_isolation(workspace_id, true)?;
        let refused = || PortError::new(PortErrorKind::Conflict, "revoked identity changed");
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
        else {
            return Err(refused());
        };
        if payload.get("confirm").unwrap_or(&serde_json::Value::Null) != true
            || payload
                .get("genesisHash")
                .unwrap_or(&serde_json::Value::Null)
                != &genesis_hash
        {
            return Err(refused());
        }
        let rev = payload
            .get("expectedRevision")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(refused)?;
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let store_error = |err| map_runtime_err(&RuntimeError::Store(err));
        let mut row = self
            .store
            .load(&scope)
            .await
            .map_err(store_error)?
            .ok_or_else(refused)?;
        // The SDK scrubs all custody, membership and transient flags before
        // recording wiped_reason. Never clear a pending wipe or live custody.
        if row.safety_flags.wiped_reason.take().is_none()
            || row
                != (loro_e2ee::GroupLocalState {
                    rev,
                    ..Default::default()
                })
        {
            return Err(refused());
        }
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        if rt.scope().await.as_ref() != Some(&scope) {
            return Err(refused());
        }
        let locked = rt.lock().await;
        self.mark_workspace_unlocked(workspace_id, false);
        locked.map_err(|err| self.handle_runtime_err(workspace_id, err))?;
        let next = self
            .store
            .save_atomic(&scope, Some(rev), &row)
            .await
            .map_err(store_error)?;
        // A wiped runtime can still hold the former member id and safety
        // flags. Rebuild only this slot, just as on a cold start.
        {
            let mut slots = self.workspaces.write();
            if !matches!(slots.get(workspace_id), Some(WorkspaceE2eeSlot::Encrypted(slot)) if Arc::ptr_eq(&rt, &slot.runtime))
            {
                return Err(refused());
            }
            slots.remove(workspace_id);
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        if state.get("phase").unwrap_or(&serde_json::Value::Null) != "locked"
            || state
                .get("persistedRevision")
                .unwrap_or(&serde_json::Value::Null)
                != next
            || state.get("genesisHash").unwrap_or(&serde_json::Value::Null) != &genesis_hash
        {
            return Err(refused());
        }
        Ok(json!({ "workspaceId": workspace_id.0, "identityReset": true, "state": state }))
    }

    pub(super) async fn handle_security_code(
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
            Some(self.compare_security_code(&ckpt, scanned)?)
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

    pub(super) fn mark_pending_wipe(&self, workspace_id: &WorkspaceId, reason: WipeReason) {
        if let Some(WorkspaceE2eeSlot::Encrypted(slot)) =
            self.workspaces.write().get_mut(workspace_id)
        {
            slot.unlocked = false;
            slot.revoked_reason = Some(reason);
            slot.pending_pairing = None;
        }
        self.unsealed_deks.write().evict_workspace(workspace_id);
        if let Some(ring) = self.at_rest_keys.as_ref() {
            ring.forget(&workspace_id.0);
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
        });
        self.emit_state_v2(E2eeStateV2::PendingWipe {
            workspace_id: workspace_id.clone(),
            wiped_reason: reason.as_str().to_string(),
        });
    }

    pub(super) fn finish_runtime_err(
        &self,
        workspace_id: &WorkspaceId,
        err: RuntimeError,
    ) -> PortError {
        self.handle_runtime_err(workspace_id, err)
    }

    pub(super) fn handle_runtime_err(
        &self,
        workspace_id: &WorkspaceId,
        err: RuntimeError,
    ) -> PortError {
        if let RuntimeError::PendingWipe { reason } = err {
            self.mark_pending_wipe(workspace_id, reason);
        } else if matches!(err, RuntimeError::Locked | RuntimeError::NotInitialized) {
            self.mark_workspace_unlocked(workspace_id, false);
        }
        map_runtime_err(&err)
    }
}

const MAX_STAGED_CLEANUP_OCC_RETRIES: usize = 8;

fn is_definitive_stage_rejection(err: &RuntimeError) -> bool {
    match err {
        RuntimeError::Backend(BackendError::Unauthorized(code)) => {
            lody_core::e2ee::is_e2ee_domain_authorization_refusal(code)
        }
        RuntimeError::Backend(BackendError::Protocol(code)) => {
            lody_core::e2ee::is_e2ee_staging_protocol_refusal(code)
        }
        _ => false,
    }
}

pub(super) fn parse_user_id_or_default(payload: &Value) -> PortResult<UserId> {
    if let Some(hex_str) = optional_str(payload, "userIdHex") {
        return decode_hex_32(hex_str, "userIdHex");
    }
    if let Some(raw) = optional_str(payload, "userId") {
        if is_hex_64(raw)
            && let Ok(arr) = decode_hex_32(raw, "userId")
        {
            return Ok(arr);
        }
        return Ok(Sha256::digest(raw.as_bytes()).into());
    }
    Ok(Sha256::digest(b"lody-local-user").into())
}

pub(super) fn parse_optional_membership_id(payload: &Value, key: &str) -> PortResult<MembershipId> {
    if let Some(raw) = optional_str(payload, key) {
        return decode_hex_16(raw, key);
    }
    random_bytes::<16>()
}

pub(super) fn parse_key_bundle(payload: &Value) -> PortResult<KeyBundle> {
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
        let [c0, c1, c2, c3] = items.as_slice() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "keyBundleCborB64 must have 4 elements",
            ));
        };
        fn get_b(item: &CborValue) -> PortResult<&[u8]> {
            match item {
                CborValue::Bytes(b) => Ok(b.as_slice()),
                _ => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "keyBundle CBOR element must be bytes",
                )),
            }
        }
        return KeyBundle::from_parts(get_b(c0)?, get_b(c1)?, get_b(c2)?, get_b(c3)?)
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

impl LoroE2eeRuntimeEngine {
    pub(super) fn restore_retained_runtime(
        &self,
        ckpt: &LedgerCheckpointPayload,
    ) -> PortResult<LedgerView> {
        let expected = RetainedStateExpectation {
            genesis: ckpt.genesis,
            position: ckpt.length.saturating_sub(1),
            head: ckpt.head,
            state_digest: Some(ckpt.state_digest),
            supported_capabilities: None,
        };
        self.verifier
            .restore_retained_state(
                &ckpt.retained_state_v7,
                &expected,
                &ProtocolProfile::LODY_V1,
            )
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    }

    fn compare_security_code(
        &self,
        ckpt: &LedgerCheckpointPayload,
        scanned: &str,
    ) -> PortResult<Value> {
        let trimmed = scanned.trim().to_ascii_lowercase();
        let mine_head = hex::encode(ckpt.head);
        let mine_digest = hex::encode(ckpt.state_digest);

        let (their_version, their_head, their_digest) =
            if let Some(rest) = trimmed.strip_prefix("lody-ledger:1:") {
                let parts: Vec<&str> = rest.split(':').collect();
                let [ver_s, head_s, digest_s] = parts.as_slice() else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid lody-ledger QR payload format",
                    ));
                };
                let ver = ver_s.parse::<u64>().map_err(|_| {
                    PortError::new(PortErrorKind::InvalidInput, "invalid version in QR payload")
                })?;
                (
                    Some(ver),
                    Some((*head_s).to_string()),
                    (*digest_s).to_string(),
                )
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
                if their_digest == mine_digest
                    && their_head.as_deref().is_none_or(|h| h == mine_head)
                {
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
                let view = self.restore_retained_runtime(ckpt)?;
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
}

async fn has_empty_custody_blob(rt: &E2eeRuntime, store: &Arc<dyn loro_e2ee::E2eeStore>) -> bool {
    let Some(scope) = rt.scope().await else {
        return false;
    };
    matches!(store.load(&scope).await, Ok(Some(state)) if state.custody_blob.is_empty())
}

pub(super) fn map_runtime_err(err: &RuntimeError) -> PortError {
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
        RuntimeError::Locked => PortError::with_code(
            lody_ports::ErrorCode::E2eeWorkspaceLocked,
            "e2ee workspace is locked",
        ),
        RuntimeError::NotInitialized => {
            PortError::new(PortErrorKind::NotFound, "e2ee workspace is not initialized")
        }
        RuntimeError::CorruptCustody(msg) => PortError::new(PortErrorKind::Internal, msg),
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
            if lody_core::e2ee::is_e2ee_domain_authorization_refusal(msg) {
                PortError::with_code(ErrorCode::Forbidden, msg)
            } else {
                PortError::new(PortErrorKind::Unauthorized, msg)
            }
        }
        RuntimeError::Backend(BackendError::Conflict)
        | RuntimeError::Store(StoreError::Conflict { .. }) => {
            PortError::new(PortErrorKind::Conflict, err.to_string())
        }
        RuntimeError::Backend(BackendError::RateLimited) => {
            PortError::with_code(ErrorCode::RateLimited, err.to_string())
        }
        RuntimeError::Backend(BackendError::Network(msg))
        | RuntimeError::Kek(KekError::Platform(msg)) => PortError::retryable(msg, None),
        RuntimeError::Kek(KekError::UnwrapFailed(msg)) => {
            PortError::new(PortErrorKind::Forbidden, msg)
        }
        _ => PortError::new(PortErrorKind::Internal, err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn definitive_stage_rejection_matches_only_server_staging_verdicts() {
        let cases = [
            (
                RuntimeError::Backend(BackendError::Unauthorized(
                    "e2ee_staging_unauthorized".to_string(),
                )),
                true,
            ),
            (
                RuntimeError::Backend(BackendError::Unauthorized(
                    "e2ee_unauthorized_transition".to_string(),
                )),
                true,
            ),
            (
                RuntimeError::Backend(BackendError::Protocol("e2ee_staging_invalid".to_string())),
                true,
            ),
            (
                RuntimeError::Backend(BackendError::Protocol("e2ee_staging_corrupt".to_string())),
                true,
            ),
            (
                RuntimeError::Backend(BackendError::Unauthorized(
                    "e2eeWorkspaces:history HTTP 401 Unauthorized".to_string(),
                )),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Unauthorized(
                    "e2ee_not_authenticated".to_string(),
                )),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Unauthorized("e2ee_unauthorized".to_string())),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Unauthorized(
                    "missing backend auth token".to_string(),
                )),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Unsupported("blind_backend")),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Protocol(
                    "convex json decode e2eeEpochStaging:stageGroup: EOF".to_string(),
                )),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Protocol(
                    "staged group readback missing".to_string(),
                )),
                false,
            ),
            (
                RuntimeError::Backend(BackendError::Network("timeout".to_string())),
                false,
            ),
            (RuntimeError::Backend(BackendError::RateLimited), false),
            (RuntimeError::Backend(BackendError::Conflict), false),
            (RuntimeError::Backend(BackendError::NotFound), false),
        ];

        for (err, expected) in cases {
            assert_eq!(is_definitive_stage_rejection(&err), expected, "{err:?}");
        }
    }

    #[test]
    fn map_runtime_err_maps_domain_refusals_to_forbidden_and_keeps_auth_revoked() {
        for code in ["e2ee_staging_unauthorized", "e2ee_unauthorized_transition"] {
            let mapped = map_runtime_err(&RuntimeError::Backend(BackendError::Unauthorized(
                code.to_string(),
            )));
            assert_eq!(mapped.code, ErrorCode::Forbidden, "{code}");
            assert_eq!(mapped.kind, PortErrorKind::Forbidden, "{code}");
            assert!(!mapped.disposition.is_auth_revoked(), "{code}");
            assert!(!mapped.disposition.is_retryable(), "{code}");
        }

        for msg in [
            "e2eeWorkspaces:history HTTP 401 Unauthorized",
            "e2ee_not_authenticated",
        ] {
            let mapped = map_runtime_err(&RuntimeError::Backend(BackendError::Unauthorized(
                msg.to_string(),
            )));
            assert_eq!(mapped.code, ErrorCode::Unauthorized, "{msg}");
            assert_eq!(mapped.kind, PortErrorKind::Unauthorized, "{msg}");
            assert!(mapped.disposition.is_auth_revoked(), "{msg}");
        }
    }
}
