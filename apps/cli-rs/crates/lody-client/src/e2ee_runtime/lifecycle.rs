use super::LEGACY_TS_PHASE;
use super::LEGACY_TS_REASON;
use super::pins::VerifiedPinProof;
use super::projection::{format_safety_number_from_bytes, sample_state_event};
use super::{DEFAULT_KEK_ID, DEFAULT_WRITER_ID, LoroE2eeRuntimeEngine, WorkspaceE2eeSlot};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED,
    E2EE_REASON_SEALING_HELD, E2EE_REASON_UPGRADE_REQUIRED,
};
use crate::e2ee_adapter::ClockPortE2eeClock;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::port::E2eeState;
use crate::util::decode_hex_fixed;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_mobile_projection::{
    E2eeCreateWorkspaceParams, E2eeCreateWorkspaceResult, E2eeStatusParams,
};
use lody_ports::{
    ErrorCode, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded, encode_bounded};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind;
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    KeyBundle, LedgerTip, MembershipId, UserId,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    BackendError, CustodyContainer, CustodyScope, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig,
    KekCustody, KekError, KeyringError, LedgerCheckpointPayload, LedgerVerifier, RotationKind,
    RuntimeError, RuntimeStatusSnapshot, SimControlCloud, StoreError, WipeReason, custody_kek_aad,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::symlink_metadata;
use std::sync::Arc;

pub(super) fn build_runtime_config(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    key_id: &str,
    writer: &str,
) -> E2eeRuntimeConfig {
    let server_id = engine
        .control_backend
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
        Arc::clone(&engine.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    cfg.writer = writer.to_string();
    cfg.key_id = key_id.to_string();
    cfg.wiper = Arc::clone(&engine.wiper) as Arc<dyn loro_e2ee::NamespaceWiper>;
    cfg.clock = Arc::new(ClockPortE2eeClock::new(Arc::clone(&engine.clock)));
    cfg.verifier = Arc::clone(&engine.verifier);
    cfg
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
    let existing = if let Some(rt) = engine.slot_runtime(workspace_id) {
        rt
    } else {
        let cfg = engine.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
        let created = match effective_gid {
            Some(gid) => Arc::new(E2eeRuntime::for_group(cfg, gid)),
            None => Arc::new(E2eeRuntime::new(cfg)),
        };
        // A fresh runtime starts locked; `EncryptedWorkspaceSlot::unlocked` is the only unlock record.
        engine.with_encrypted_slot_mut(workspace_id, |slot| {
            slot.unlocked = false;
            if let Some(existing_rt) = &slot.runtime {
                Arc::clone(existing_rt)
            } else {
                slot.runtime = Some(Arc::clone(&created));
                created
            }
        })?
    };
    if let Some(gid) = effective_gid
        && existing.scope().await.is_none()
    {
        let cfg = engine.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
        let rebound = Arc::new(E2eeRuntime::for_group(cfg, gid));
        engine.with_encrypted_slot_mut(workspace_id, |slot| {
            slot.runtime = Some(Arc::clone(&rebound));
        })?;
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
                        engine.record_revoked_reason(workspace_id, wiped).await;
                        let msg = format!("{E2EE_REASON_REVOKED}{}", wiped.as_str());
                        engine.emit_state(E2eeState::PinRejected {
                            workspace_id: workspace_id.clone(),
                            reason: msg.clone(),
                        });
                        Err(PortError::new(PortErrorKind::Forbidden, msg))
                    } else {
                        engine.mark_pending_wipe(workspace_id, reason).await;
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
        engine.record_revoked_reason(workspace_id, reason).await;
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
    if let (Ok((revoked_reason, _)), ..) = (engine.slot_custody_status(workspace_id), ())
        && let Some(reason) = revoked_reason
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
        ));
    }
    if engine.local_data_incompatible(workspace_id, snap) {
        let v2 = crate::e2ee::E2eeStateV2::LocalDataIncompatible {
            workspace_id: workspace_id.clone(),
            reason: LEGACY_TS_REASON.to_string(),
        };
        let rt_ev = lody_mobile_projection::E2eeStateEvent {
            workspace_id: workspace_id.0.clone(),
            state: lody_mobile_projection::E2eeWorkspaceStateKind::Error,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some(LEGACY_TS_REASON.to_string()),
            requires_recovery: Some(true),
        };
        engine.emit_projection(None, Some(v2), &rt_ev);
        return Err(PortError::new(PortErrorKind::Unavailable, LEGACY_TS_REASON));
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
    pub(super) async fn mark_workspace_unlocked(&self, workspace_id: &WorkspaceId, unlocked: bool) {
        self.set_slot_unlocked(workspace_id, unlocked);
    }

    pub(super) async fn record_revoked_reason(
        &self,
        workspace_id: &WorkspaceId,
        reason: WipeReason,
    ) {
        let mut slots = self.slots.write();
        if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id) {
            s.unlocked = false;
            s.revoked_reason.get_or_insert(reason);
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
            if state["phase"] == LEGACY_TS_PHASE || state["phase"] == "awaiting_approval" {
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
        self.mark_workspace_unlocked(workspace_id, true).await;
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
    ) -> PortResult<Value> {
        let maybe_gid = self.group_id_from_pin_or_payload(workspace_id, payload)?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, maybe_gid)
            .await?;
        if let Some(state) = self.legacy_cutover_reply(workspace_id, &rt).await? {
            return Ok(state);
        }
        match rt.sync_ledger().await {
            Ok(snap) => {
                let genesis = GenesisHash::from_bytes(snap.genesis);
                let genesis_hash = genesis.to_hex();
                self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                    workspace_id.clone(),
                    genesis,
                ))?;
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

    pub(super) async fn handle_sync_envelopes(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        if let Some(state) = self.legacy_cutover_reply(workspace_id, &rt).await? {
            return Ok(state);
        }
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

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let epoch = Box::pin(rt.rotate_epoch(kind))
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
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
        let kind = if cloud_machine {
            RotationKind::RevokeCloudMachineAndPublishEpoch {
                target_cloud_device_id: target_device_id,
            }
        } else {
            RotationKind::RevokeDeviceAndPublishEpoch { target_device_id }
        };
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match Box::pin(rt.rotate_epoch(kind)).await {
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

    pub(super) async fn handle_remove_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let raw_mid = require_str(payload, "membershipId")?;
        let membership_id = decode_hex_16(raw_mid, "membershipId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match Box::pin(rt.rotate_epoch(RotationKind::RemoveMemberAndPublishEpoch { membership_id }))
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

    pub(super) async fn handle_lock(&self, workspace_id: &WorkspaceId) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.lock()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        self.mark_workspace_unlocked(workspace_id, false).await;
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
        match rt.unlock().await {
            Ok(()) => {
                if let Some(scope) = rt.scope().await {
                    let genesis = GenesisHash::from_bytes(scope.group_id);
                    self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                        workspace_id.clone(),
                        genesis,
                    ))?;
                }
                self.mark_workspace_unlocked(workspace_id, true).await;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "locked": false,
                    "state": state,
                }))
            }
            Err(err) => {
                if matches!(err, RuntimeError::CorruptCustody(_))
                    && has_empty_custody_blob(&rt, &self.store).await
                {
                    drop(self.refresh_and_emit_status(workspace_id).await);
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "e2ee workspace custody is not initialized",
                    ));
                }
                Err(self.finish_runtime_err(workspace_id, err).await)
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
            let mut slots = self.slots.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id) {
                s.unlocked = false;
                s.revoked_reason.get_or_insert(reason);
                s.pending_pairing = None;
            }
        }
        let wipe_completed = after.wiped_reason.is_some();
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "wipeCompleted": wipe_completed,
            "state": state,
        }))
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

    pub(super) async fn mark_pending_wipe(&self, workspace_id: &WorkspaceId, reason: WipeReason) {
        {
            let mut slots = self.slots.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id) {
                s.unlocked = false;
                s.revoked_reason = Some(reason);
                s.pending_pairing = None;
            }
        }
        let sink = self.sinks.read().v1.clone();
        if let Some(sink) = sink {
            sink(E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
            });
        }
    }

    pub(super) async fn finish_runtime_err(
        &self,
        workspace_id: &WorkspaceId,
        err: RuntimeError,
    ) -> PortError {
        if let RuntimeError::PendingWipe { reason } = err {
            self.mark_pending_wipe(workspace_id, reason).await;
        } else if matches!(err, RuntimeError::Locked | RuntimeError::NotInitialized) {
            self.set_slot_unlocked(workspace_id, false);
        }
        drop(self.refresh_and_emit_status(workspace_id).await);
        map_runtime_err(&err)
    }

    pub(super) fn handle_runtime_err(
        &self,
        workspace_id: &WorkspaceId,
        err: RuntimeError,
    ) -> PortError {
        if let RuntimeError::PendingWipe { reason } = err {
            self.set_slot_unlocked(workspace_id, false);
            let sink = self.sinks.read().v1.clone();
            if let Some(sink) = sink {
                sink(E2eeState::PinRejected {
                    workspace_id: workspace_id.clone(),
                    reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
                });
            }
        } else if matches!(err, RuntimeError::Locked | RuntimeError::NotInitialized) {
            self.set_slot_unlocked(workspace_id, false);
        }
        map_runtime_err(&err)
    }

    pub(super) fn has_legacy_ts_marker(&self, workspace_id: &WorkspaceId) -> bool {
        if self.is_legacy_ts_marked(workspace_id) {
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
            let hash = name.as_encoded_bytes();
            let workspace_dir = account.path().join(id);
            hash.len() == 64
                && hash
                    .iter()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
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
        snap.scope.is_some()
            && snap.persisted_revision.is_none()
            && snap.pending_wipe.is_none()
            && snap.wiped_reason.is_none()
            && snap.upgrade_required.is_none()
            && self.has_legacy_ts_marker(workspace_id)
    }
}

pub(super) fn require_str<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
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

pub(super) fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn decode_hex_32(raw: &str, field: &str) -> PortResult<[u8; 32]> {
    decode_hex_fixed::<32>(raw, field)
}

pub(super) fn decode_hex_16(raw: &str, field: &str) -> PortResult<[u8; 16]> {
    decode_hex_fixed::<16>(raw, field)
}

pub(super) fn parse_user_id_or_default(payload: &Value) -> PortResult<UserId> {
    if let Some(hex_str) = optional_str(payload, "userIdHex") {
        return decode_hex_32(hex_str, "userIdHex");
    }
    if let Some(raw) = optional_str(payload, "userId") {
        if raw.len() == 64
            && raw.bytes().all(|b| b.is_ascii_hexdigit())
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
    let mut out = [0u8; 16];
    getrandom::fill(&mut out)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG failed: {e}")))?;
    Ok(out)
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
        RuntimeError::Locked => {
            PortError::new(PortErrorKind::Unavailable, "e2ee workspace is locked")
        }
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

impl LoroE2eeRuntimeEngine {
    pub(super) async fn s5_e2ee_status(&self, params: Value) -> PortResult<Value> {
        let p: E2eeStatusParams = crate::util::decode_params("e2eeStatus", params)?;
        let ws = WorkspaceId(p.workspace_id);
        let ev = sample_state_event(self, &ws).await?;
        crate::util::encode_result("e2eeStatus", ev)
    }

    pub(super) async fn s5_e2ee_refresh(&self, params: Value) -> PortResult<Value> {
        let p: E2eeStatusParams = crate::util::decode_params("e2eeRefresh", params)?;
        let ws = WorkspaceId(p.workspace_id);
        if !self.is_workspace_unlocked(&ws)
            && matches!(
                self.workspace_security_mode(&ws),
                WorkspaceSecurityMode::Encrypted { .. }
            )
            && super::members::try_claim_and_unlock_pending_join(self, &ws)
                .await?
                .is_some()
        {
            let ev = sample_state_event(self, &ws).await?;
            return crate::util::encode_result("e2eeRefresh", ev);
        }
        if matches!(
            self.workspace_security_mode(&ws),
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            let sync_res = self.handle_sync_ledger(&ws, &json!({})).await;
            match sync_res {
                Ok(_) => {
                    drop(self.handle_sync_envelopes(&ws).await);
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    drop(self.refresh_and_emit_status(&ws).await);
                    return Err(err);
                }
                Err(_) => {
                    drop(self.refresh_and_emit_status(&ws).await);
                }
            }
        } else {
            drop(self.refresh_and_emit_status(&ws).await);
        }
        let ev = sample_state_event(self, &ws).await?;
        crate::util::encode_result("e2eeRefresh", ev)
    }

    pub(super) async fn s5_e2ee_create_workspace(&self, params: Value) -> PortResult<Value> {
        let p: E2eeCreateWorkspaceParams =
            crate::util::decode_params("e2eeCreateWorkspace", params)?;
        let trimmed = p.name.trim().to_string();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: e2eeCreateWorkspace: name must not be empty",
            ));
        }
        let account_id = self.current_account_id().await?;
        let cloud = self.require_cloud_rpc()?;

        // First allocate server-side workspace record via e2eeWorkspaces:create OR use group creation:
        // Generate local genesis material through LoroE2eeRuntimeEngine first in temporary scope, or allocate server id.
        let nonce_hex = hex::encode(crate::util::random_bytes::<6>()?);
        let slug_base = p
            .slug
            .as_deref()
            .unwrap_or(&trimmed)
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_string();
        let slug = if p.slug.is_some() && slug_base.len() >= 2 {
            slug_base
        } else {
            let prefix = if slug_base.is_empty() {
                "ws".to_string()
            } else {
                slug_base.chars().take(32).collect()
            };
            format!("{prefix}-{nonce_hex}")
        };
        let request_id = hex::encode(crate::util::random_bytes::<16>()?);
        let temp_ws = WorkspaceId(format!("create-{request_id}"));
        let setup_cloud = Arc::new(SimControlCloud::default());
        let setup_cfg = E2eeRuntimeConfig::new(
            self.control_backend.profile().server_id.as_str(),
            temp_ws.0.clone(),
            Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
            Arc::clone(&self.store),
            Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
        );
        let rt_temp = Arc::new(E2eeRuntime::new(setup_cfg));
        let user_bytes = Self::account_user_id_bytes(&account_id);
        let membership_id = crate::util::random_bytes::<16>()?;
        let gid: GroupId = Box::pin(rt_temp.create_group(user_bytes, membership_id))
            .await
            .map_err(|e| map_runtime_err(&e))?;
        let genesis_hash = hex::encode(gid);
        let ledger_page = setup_cloud
            .fetch_ledger_events(&gid, 0, 4)
            .await
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("read genesis cbor: {e}"))
            })?;
        let genesis_record_hex = ledger_page
            .events
            .first()
            .map(|ev| hex::encode(&ev.signed_event_cbor))
            .unwrap_or_else(|| genesis_hash.clone());

        // Fetch local genesis record & credential hash from temp custody + backend ledger or submit directly.
        let temp_scope = CustodyScope {
            server_id: self
                .control_backend
                .profile()
                .server_id
                .as_str()
                .to_string(),
            group_id: gid,
        };
        let temp_loaded = self
            .store
            .load(&temp_scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing created custody"))?;

        let device_id_bytes = rt_temp.device_id().await.unwrap_or([0u8; 32]);
        let device_id_hex = hex::encode(device_id_bytes);
        let safety_number = format_safety_number_from_bytes(&device_id_bytes);
        let container = CustodyContainer::decode(&temp_loaded.custody_blob)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let kek = self.kek_adapter(&temp_ws, "lody-host-kek");
        let aad =
            custody_kek_aad(&temp_scope, &container.device_id).map_err(|e| map_runtime_err(&e))?;
        let dek = kek
            .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
            .await
            .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
        let recovery_secrets = if p.recovery_password.is_some() {
            let (secrets, _ident) = loro_e2ee::custody::open_device_secrets(
                &dek,
                &gid,
                NodeDeviceKind::Personal,
                &ProtocolProfile::LODY_V1,
                &container.encrypted_device_blob,
            )
            .map_err(|e| map_runtime_err(&e))?;
            Some(secrets)
        } else {
            None
        };
        let cred_hash_hex = match container.encrypted_credential_blob.as_deref() {
            Some(blob) => {
                let cred = loro_e2ee::custody::open_device_credential(
                    &dek,
                    &gid,
                    &container.device_id,
                    blob,
                )
                .map_err(|e| map_runtime_err(&e))?;
                hex::encode(Sha256::digest(cred.as_slice()))
            }
            None => hex::encode(crate::util::random_bytes::<32>()?),
        };

        let created = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesCreate {
                account_id,
                name: trimmed,
                slug,
                request_id,
                genesis_record_hex,
                device_credential_hash: cred_hash_hex,
                developer_mode: true,
            })
            .await?;

        let workspace_id = created
            .get("workspaceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "e2eeWorkspaces:create response missing workspaceId",
                )
            })?
            .to_string();

        // Append any follow-up bootstrap ledger records produced by `create_group` (e.g. initial capabilities record)
        // so the cloud ledger matches the local checkpoint length and head before rewrapping KEK custody.
        for ev in ledger_page.events.iter().skip(1) {
            let rec_hash = hash_record_bytes(&ev.signed_event_cbor, &ProtocolProfile::LODY_V1)
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("hash bootstrap record: {e}"),
                    )
                })?;
            drop(
                cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                        workspace_id: workspace_id.clone(),
                        request_id: hex::encode(rec_hash),
                        record_hex: hex::encode(&ev.signed_event_cbor),
                        credential_hash: None,
                        machine_pairing_session_id: None,
                        evidence_hex: None,
                    })
                    .await?,
            );
        }

        // Rewrap KEK custody under the real workspaceId namespace before binding the production runtime.
        let real_ws = WorkspaceId(workspace_id.clone());
        let real_kek = self.kek_adapter(&real_ws, "lody-host-kek");
        rt_temp
            .rewrap_kek(&real_kek, DEFAULT_KEK_ID)
            .await
            .map_err(|e| map_runtime_err(&e))?;
        self.commit_verified_pin(VerifiedPinProof::from_verified_workspace_create(
            real_ws.clone(),
            GenesisHash::from_bytes(gid),
        ))?;
        let real_rt = self
            .resolve_runtime_for_command(&real_ws, Some(gid))
            .await?;
        Box::pin(real_rt.unlock())
            .await
            .map_err(|e| self.handle_runtime_err(&real_ws, e))?;
        self.mark_workspace_unlocked(&real_ws, true).await;
        drop(self.refresh_and_emit_status(&real_ws).await?);

        let (recovery_bundle_json, recovery_file_name) = if let (Some(pw), Some(secrets)) =
            (p.recovery_password.as_ref(), recovery_secrets.as_ref())
        {
            let payload = json!({
                "formatVersion": 2,
                "workspaceId": workspace_id,
                "genesisHash": genesis_hash,
                "deviceId": device_id_hex,
                "deviceSeeds": {
                    "signatureSeedBase64": BASE64_STANDARD.encode(secrets.signature_seed),
                    "encryptionSeedBase64": BASE64_STANDARD.encode(secrets.encryption_seed),
                    "transportSeedBase64": BASE64_STANDARD.encode(secrets.transport_seed),
                    "deviceId": device_id_hex,
                },
            });
            let (bundle, fname) = super::recovery::seal_recovery_bundle_json(
                &workspace_id,
                &genesis_hash,
                &device_id_hex,
                &payload,
                Some(pw),
            )?;
            (Some(bundle), Some(fname))
        } else {
            (None, None)
        };

        crate::util::encode_result(
            "e2eeCreateWorkspace",
            E2eeCreateWorkspaceResult {
                workspace_id,
                genesis_hash,
                device_id: device_id_hex,
                safety_number,
                recovery_bundle_json,
                recovery_file_name,
            },
        )
    }
}
