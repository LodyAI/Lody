use super::{DEFAULT_KEK_ID, DEFAULT_WRITER_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_AWAITING_KEYS, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED,
    E2EE_REASON_SEALING_HELD, E2EE_REASON_UPGRADE_REQUIRED, EncryptedContentAuthorization,
};
use crate::e2ee_adapter::ClockPortE2eeClock;
use crate::port::E2eeState;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{
    ErrorCode, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded, encode_bounded};
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    KeyBundle, LedgerTip, MembershipId, UserId,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    BackendError, CustodyContainer, CustodyScope, E2eeRuntime, E2eeRuntimeConfig, KekCustody,
    KekError, KeyringError, LedgerCheckpointPayload, LedgerVerifier, PendingPairingSession,
    RotationKind, RuntimeError, RuntimeStatusSnapshot, StoreError, WipeReason, custody_kek_aad,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) struct PendingPairingEntry {
    pub(super) session: PendingPairingSession,
    pub(super) member_id: MembershipId,
    pub(super) genesis: GroupId,
}

pub(crate) struct WorkspaceEntry {
    pub(super) runtime: Arc<E2eeRuntime>,
    pub(super) pending_pairing: Option<PendingPairingEntry>,
    pub(super) revoked_reason: Option<WipeReason>,
    pub(super) key_id: String,
    pub(super) unlocked: bool,
}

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

fn ensure_entry<'a>(
    engine: &LoroE2eeRuntimeEngine,
    map: &'a mut BTreeMap<WorkspaceId, WorkspaceEntry>,
    workspace_id: &WorkspaceId,
    group_id: Option<GroupId>,
) -> PortResult<&'a mut WorkspaceEntry> {
    if !map.contains_key(workspace_id) {
        let cfg = engine.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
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
                unlocked: false,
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
        let mut guard = engine.workspaces.lock().await;
        let entry = ensure_entry(engine, &mut guard, workspace_id, effective_gid)?;
        Arc::clone(&entry.runtime)
    };
    if let Some(gid) = effective_gid
        && existing.scope().await.is_none()
    {
        let cfg = engine.build_runtime_config(workspace_id, DEFAULT_KEK_ID, DEFAULT_WRITER_ID);
        let rebound = Arc::new(E2eeRuntime::for_group(cfg, gid));
        let mut guard = engine.workspaces.lock().await;
        if let Some(entry) = guard.get_mut(workspace_id) {
            entry.runtime = Arc::clone(&rebound);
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
    match engine.workspace_security_mode(workspace_id) {
        WorkspaceSecurityMode::Plaintext => return Ok(plaintext.to_vec()),
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; local write blocked",
                    workspace_id.0
                ),
            ));
        }
        WorkspaceSecurityMode::Encrypted { .. } => {}
    }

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
            let gate = Arc::clone(&*engine.session_gate.read());
            gate.ensure_encrypted_session(false, false).await?;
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
                    let post = rt.status_snapshot().await.ok();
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
    if let Some(entry) = engine.workspaces.lock().await.get(workspace_id)
        && let Some(reason) = entry.revoked_reason
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
        ));
    }
    if engine.local_data_incompatible(workspace_id, snap) {
        engine.emit_state_v2(crate::e2ee::E2eeStateV2::LocalDataIncompatible {
            workspace_id: workspace_id.clone(),
            reason: super::legacy::REASON.to_string(),
        });
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            super::legacy::REASON,
        ));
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
        if unlocked {
            self.unlocked_workspaces
                .write()
                .insert(workspace_id.clone());
        } else {
            self.unlocked_workspaces.write().remove(workspace_id);
        }
        let mut guard = self.workspaces.lock().await;
        if let Some(entry) = guard.get_mut(workspace_id) {
            entry.unlocked = unlocked;
        }
    }

    pub(super) async fn record_revoked_reason(
        &self,
        workspace_id: &WorkspaceId,
        reason: WipeReason,
    ) {
        self.unlocked_workspaces.write().remove(workspace_id);
        let mut guard = self.workspaces.lock().await;
        if let Some(entry) = guard.get_mut(workspace_id) {
            entry.revoked_reason.get_or_insert(reason);
            entry.unlocked = false;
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
            if state["phase"] == super::legacy::PHASE || state["phase"] == "awaiting_approval" {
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
        let genesis_hash = hex::encode(group_id);
        self.verify_and_pin_mode(
            workspace_id,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            },
        )?;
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
                    let genesis_hash = hex::encode(scope.group_id);
                    self.verify_and_pin_mode(
                        workspace_id,
                        &WorkspaceSecurityMode::Encrypted { genesis_hash },
                    )?;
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
            self.unlocked_workspaces.write().remove(workspace_id);
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.revoked_reason.get_or_insert(reason);
                entry.pending_pairing = None;
                entry.unlocked = false;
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
        self.unlocked_workspaces.write().remove(workspace_id);
        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.revoked_reason = Some(reason);
                entry.pending_pairing = None;
                entry.unlocked = false;
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
        });
    }

    pub(super) async fn finish_runtime_err(
        &self,
        workspace_id: &WorkspaceId,
        err: RuntimeError,
    ) -> PortError {
        if let RuntimeError::PendingWipe { reason } = err {
            self.mark_pending_wipe(workspace_id, reason).await;
        } else if matches!(err, RuntimeError::Locked | RuntimeError::NotInitialized) {
            self.mark_workspace_unlocked(workspace_id, false).await;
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
            self.unlocked_workspaces.write().remove(workspace_id);
            self.emit_state(E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: format!("{E2EE_REASON_PENDING_WIPE}{}", reason.as_str()),
            });
        } else if matches!(err, RuntimeError::Locked | RuntimeError::NotInitialized) {
            self.unlocked_workspaces.write().remove(workspace_id);
        }
        map_runtime_err(&err)
    }
}

pub(super) async fn resolve_active_device_credential_hex(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: Option<&str>,
) -> PortResult<Zeroizing<String>> {
    let expected_gid = expected_genesis_hex
        .map(|raw| decode_hex_32(raw, "genesis_hash"))
        .transpose()?;

    let group_id = match engine.pinned_mode(workspace_id) {
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
            let pinned_gid = decode_hex_32(&genesis_hash, "genesis_hash")?;
            if let Some(exp) = expected_gid
                && exp != pinned_gid
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee workspace genesis_hash mismatch against pinned mode",
                ));
            }
            pinned_gid
        }
        Some(WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Unknown) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee workspace is not in encrypted mode",
            ));
        }
        None => {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee workspace is not pinned yet",
            ));
        }
    };

    let (revoked_reason, entry_unlocked) = {
        let guard = engine.workspaces.lock().await;
        guard.get(workspace_id).map_or((None, false), |entry| {
            (entry.revoked_reason, entry.unlocked)
        })
    };
    if let Some(reason) = revoked_reason {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("e2ee workspace revoked ({})", reason.as_str()),
        ));
    }

    let in_unlocked_set = engine.unlocked_workspaces.read().contains(workspace_id);
    let server_id = engine
        .control_backend
        .profile()
        .server_id
        .as_str()
        .to_string();
    let scope = CustodyScope {
        server_id,
        group_id,
    };
    let loaded = engine
        .store
        .load(&scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "e2ee workspace custody not initialized",
            )
        })?;

    if let Some(wipe) = loaded.safety_flags.effective_wipe_reason() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("e2ee workspace wiped ({})", wipe.as_str()),
        ));
    }
    if loaded.upgrade_required || !loaded.safety_flags.upgrade_halts.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee workspace upgrade required",
        ));
    }
    if loaded.custody_blob.is_empty() {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "e2ee workspace custody blob is empty",
        ));
    }
    if !(entry_unlocked && in_unlocked_set) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "e2ee workspace is locked; unlock before accessing device credential",
        ));
    }

    let container = CustodyContainer::decode(&loaded.custody_blob)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if container.wiped {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee workspace custody container wiped",
        ));
    }
    let encrypted_blob = container
        .encrypted_credential_blob
        .as_deref()
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee workspace custody missing encrypted_credential_blob",
            )
        })?;

    let kek = engine.kek_adapter(workspace_id, "lody-host-kek");
    let aad = custody_kek_aad(&scope, &container.device_id).map_err(|e| map_runtime_err(&e))?;
    let dek = kek
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let raw_cred = loro_e2ee::custody::open_device_credential(
        &dek,
        &group_id,
        &container.device_id,
        encrypted_blob,
    )
    .map_err(|e| map_runtime_err(&e))?;
    Ok(Zeroizing::new(hex::encode(*raw_cred)))
}

pub(super) async fn authorize_encrypted_content(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    expected_genesis_hash: &str,
) -> PortResult<EncryptedContentAuthorization> {
    let expected_gid = decode_hex_32(expected_genesis_hash, "genesis_hash")?;
    let pinned_genesis = match engine.pinned_mode(workspace_id) {
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
            if decode_hex_32(&genesis_hash, "genesis_hash")? != expected_gid {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee workspace genesis_hash mismatch against pinned mode",
                ));
            }
            genesis_hash
        }
        Some(WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Unknown) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("workspace '{}' is not pinned as encrypted", workspace_id.0),
            ));
        }
        None => {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("workspace '{}' is not pinned yet", workspace_id.0),
            ));
        }
    };

    let gate = Arc::clone(&*engine.session_gate.read());
    gate.ensure_encrypted_session(false, false).await?;

    let rt = resolve_runtime_for_command(engine, workspace_id, Some(expected_gid)).await?;
    let mut snap = rt
        .status_snapshot()
        .await
        .map_err(|e| map_runtime_err(&e))?;
    if !snap.locked
        && snap.pending_wipe.is_none()
        && snap.wiped_reason.is_none()
        && snap.upgrade_required.is_none()
        && (!snap.can_seal_writes
            || snap.installed_epochs.is_empty()
            || snap
                .active_epoch
                .is_some_and(|e| !snap.installed_epochs.contains(&e)))
    {
        drop(rt.sync_keyring().await);
        snap = rt
            .status_snapshot()
            .await
            .map_err(|e| map_runtime_err(&e))?;
    }

    if snap.installed_epochs.is_empty() {
        let msg = format!(
            "{E2EE_REASON_AWAITING_KEYS}no usable epoch key installed for workspace '{}'",
            workspace_id.0
        );
        engine.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: msg.clone(),
        });
        return Err(PortError::new(PortErrorKind::Forbidden, msg));
    }

    let credential =
        resolve_active_device_credential_hex(engine, workspace_id, Some(&pinned_genesis)).await?;

    Ok(EncryptedContentAuthorization {
        workspace_id: workspace_id.clone(),
        genesis_hash: pinned_genesis,
        credential,
        active_epoch: snap.active_epoch,
        installed_epochs: snap.installed_epochs,
        can_seal_writes: snap.can_seal_writes,
    })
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
    let bytes = hex::decode(raw.trim()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} invalid hex: {e}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must decode to 32 bytes"),
        )
    })
}

pub(super) fn decode_hex_16(raw: &str, field: &str) -> PortResult<[u8; 16]> {
    let bytes = hex::decode(raw.trim()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} invalid hex: {e}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must decode to 16 bytes"),
        )
    })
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
