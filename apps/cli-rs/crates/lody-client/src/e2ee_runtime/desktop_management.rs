//! Desktop full-mode E2EE device management (`managementState`, `updateKeys`,
//! `revokeDevice`, `revokeDeviceAndRotate`) matching `packages/platform/src/e2ee-workspaces.ts`.

use super::LoroE2eeRuntimeEngine;
use super::custody::UnsealedWorkspaceCustody;
use super::desktop_lifecycle::{map_desktop_runtime_err, validate_workspace_id};
use super::lifecycle::map_runtime_err;
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{decode_hex_32, require_str};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, Role};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    LedgerStateSnapshot, Operation, sign_ordinary_record_with_rng,
};
use loro_e2ee::{
    CustodyContainer, E2eeRuntime, LedgerCheckpointPayload, RotationKind, RuntimeError, WipeReason,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

fn device_kind_str(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Personal => "personal",
        DeviceKind::Machine => "machine",
        DeviceKind::Recovery => "recovery",
    }
}

fn parse_transport_key_hex(payload: &Value) -> PortResult<String> {
    let raw = require_str(payload, "signingPublicKey")
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
    if raw.len() == 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Ok(raw.to_string());
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_invalid-input",
    ))
}

fn find_device_by_transport_key(snap: &LedgerStateSnapshot, key_hex: &str) -> Option<[u8; 32]> {
    snap.devices.iter().find_map(|(did, dev)| {
        (hex::encode(dev.key_bundle.transport_public_key()) == key_hex).then_some(*did)
    })
}

fn owner_can_govern_without(
    snap: &LedgerStateSnapshot,
    owner_mid: &[u8; 16],
    excluding: &[u8; 32],
) -> bool {
    snap.devices.iter().any(|(did, dev)| {
        did != excluding && &dev.membership_id == owner_mid && dev.kind != DeviceKind::Machine
    })
}

/// Signs `operation` onto the writer prefix returned by `prepare_management_write` and
/// appends it. One call per prepare: the next record needs a fresh head.
pub(super) async fn append_ledger_operation(
    workspace_id: &WorkspaceId,
    cloud: &dyn E2eeCloudRpcPort,
    custody: &UnsealedWorkspaceCustody,
    operation: &Operation,
) -> PortResult<()> {
    let (head, _) = custody
        .checkpoint
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))?;
    let (record, rec_hash) = sign_ordinary_record_with_rng(
        &custody.signature_seed(),
        &custody.device_id,
        &head,
        operation,
        &mut OsCryptoRng,
        &ProtocolProfile::LODY_V1,
    )
    .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
    let rec_hash_hex = hex::encode(rec_hash);
    let append_res = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
            workspace_id: workspace_id.0.clone(),
            request_id: rec_hash_hex.clone(),
            record_hex: hex::encode(&record),
            credential_hash: None,
            machine_pairing_session_id: None,
            evidence_hex: None,
        })
        .await?;
    if append_res["status"] != "committed" || append_res["recordHash"] != rec_hash_hex {
        return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
    }
    Ok(())
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn prepare_management_write(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(
        UnsealedWorkspaceCustody,
        Arc<dyn E2eeCloudRpcPort>,
        Arc<E2eeRuntime>,
        LedgerStateSnapshot,
    )> {
        let mut custody = self.unseal_workspace_custody(workspace_id).await?;
        let cloud = self.require_cloud_rpc()?;
        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(custody.scope.group_id))
            .await?;
        if rt.is_locked().await {
            let guard = self.prepare_at_rest_key_from_custody(workspace_id, &custody);
            Box::pin(rt.unlock())
                .await
                .map_err(|e| map_runtime_err(&e))?;
            self.finish_workspace_unlock_with_guard(workspace_id, guard)
                .await?;
        }
        drop(Box::pin(self.run_resume_pending_rotations(&rt)).await);
        let snap = self
            .ensure_desktop_ledger_writer_prefix(workspace_id, cloud.as_ref(), &rt, &mut custody)
            .await?;
        Ok((custody, cloud, rt, snap))
    }

    pub(super) async fn handle_desktop_management_state(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let genesis_hash = match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
        };
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let stored = self
            .store
            .load(&self.custody_scope(gid))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            let code = match wipe {
                WipeReason::MemberRemoved => "e2ee_member_removed",
                WipeReason::DeviceRevoked => "e2ee_device_revoked",
            };
            return Err(PortError::new(PortErrorKind::Forbidden, code));
        }
        if stored.custody_blob.is_empty() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        }
        let container = CustodyContainer::decode(&stored.custody_blob)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if container.wiped {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_device_revoked",
            ));
        }
        let acct_res = self.resolve_account().await;
        self.verify_custody_owner_with_resolution(workspace_id, &container, None, &acct_res)?;

        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let snap = match rt.inspect_verified_ledger().await {
            Ok(s) => s,
            Err(_) => {
                let ckpt = LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
                    .map_err(|e| map_desktop_runtime_err(&e))?;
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
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))?
                    .inspect_state()
            }
        };

        let own_id = rt.device_id().await.unwrap_or(container.device_id);
        let own_dev = snap.devices.get(&own_id);
        let may_rotate = own_dev.is_some_and(|d| d.kind == DeviceKind::Personal)
            && own_dev
                .and_then(|d| snap.members.get(&d.membership_id))
                .is_some_and(|m| matches!(m.role, Role::Owner | Role::Admin));
        let owner_mid = snap
            .members
            .iter()
            .find_map(|(mid, m)| (m.role == Role::Owner).then_some(*mid));

        let mut personal_counts: BTreeMap<[u8; 16], usize> = BTreeMap::new();
        let mut recovery_members: BTreeSet<[u8; 16]> = BTreeSet::new();
        for dev in snap.devices.values() {
            match dev.kind {
                DeviceKind::Personal => *personal_counts.entry(dev.membership_id).or_insert(0) += 1,
                DeviceKind::Recovery => {
                    recovery_members.insert(dev.membership_id);
                }
                DeviceKind::Machine => {}
            }
        }

        let devices: Vec<Value> = snap
            .devices
            .iter()
            .filter_map(|(did, entry)| {
                let member = snap.members.get(&entry.membership_id)?;
                let is_self = *did == own_id;
                let may_revoke = own_dev.is_some_and(|a| {
                    a.kind == DeviceKind::Personal
                        && entry.membership_id == a.membership_id
                        && owner_mid.is_none_or(|omid| {
                            entry.membership_id != omid
                                || owner_can_govern_without(&snap, &omid, did)
                        })
                });
                let may_revoke_and_rotate = may_rotate
                    && entry.kind != DeviceKind::Recovery
                    && own_dev.is_some_and(|a| !is_self && entry.membership_id == a.membership_id);
                Some(json!({
                    "key": hex::encode(entry.key_bundle.transport_public_key()),
                    "deviceId": hex::encode(did),
                    "kind": device_kind_str(entry.kind),
                    "cryptoUserId": hex::encode(member.user_id),
                    "machineId": entry.machine_id,
                    "self": is_self,
                    "mayRevoke": may_revoke,
                    "mayRevokeAndRotate": may_revoke_and_rotate,
                    "requiresRecoveryConfirmation": entry.kind == DeviceKind::Personal
                        && personal_counts.get(&entry.membership_id).copied().unwrap_or(0) == 1,
                    "recoveryDeviceAvailable": recovery_members.contains(&entry.membership_id),
                }))
            })
            .collect();

        Ok(json!({
            "epoch": snap.epoch,
            "rotationRequired": snap.rotation_required,
            "updatePending": !stored.safety_flags.staged_candidates.is_empty(),
            "updateInProgress": false,
            "mayRotate": may_rotate,
            "devices": devices,
        }))
    }

    pub(super) async fn handle_desktop_revoke_device(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let target_key = parse_transport_key_hex(payload)?;
        let confirmed_recovery_only = payload
            .get("confirmedRecoveryOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _guard = ws_lock.lock().await;
        let (custody, cloud, rt, snap) = self.prepare_management_write(workspace_id).await?;

        let Some(target_id) = find_device_by_transport_key(&snap, &target_key) else {
            return Ok(json!({ "ok": true }));
        };
        let target_dev = snap.devices.get(&target_id).ok_or_else(|| {
            PortError::new(PortErrorKind::Forbidden, "e2ee_management_unauthorized")
        })?;
        let own_dev = snap
            .devices
            .get(&custody.device_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
        let personal_count = snap
            .devices
            .values()
            .filter(|d| d.membership_id == own_dev.membership_id && d.kind == DeviceKind::Personal)
            .count();
        if own_dev.kind != DeviceKind::Personal
            || target_dev.membership_id != own_dev.membership_id
            || (target_dev.kind == DeviceKind::Personal
                && personal_count == 1
                && !confirmed_recovery_only)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_management_unauthorized",
            ));
        }

        append_ledger_operation(
            workspace_id,
            cloud.as_ref(),
            &custody,
            &Operation::RevokeDevice { target: target_id },
        )
        .await?;
        match rt.sync_ledger().await {
            Ok(_) => drop(self.refresh_and_emit_status(workspace_id).await),
            Err(err @ RuntimeError::PendingWipe { .. }) => {
                drop(self.handle_runtime_err(workspace_id, err))
            }
            Err(err) => return Err(map_runtime_err(&err)),
        }
        Ok(json!({ "ok": true }))
    }

    pub(super) async fn handle_desktop_revoke_device_and_rotate(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let target_key = parse_transport_key_hex(payload)?;
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _guard = ws_lock.lock().await;
        let (_custody, _cloud, rt, snap) = self.prepare_management_write(workspace_id).await?;
        if let Some(target_device_id) = find_device_by_transport_key(&snap, &target_key) {
            let _ep = Box::pin(self.run_rotate_epoch(
                &rt,
                RotationKind::RevokeDeviceAndPublishEpoch { target_device_id },
            ))
            .await
            .map_err(|e| self.finish_runtime_err(workspace_id, e))?;
        } else if snap.rotation_required {
            let _ep = Box::pin(self.run_rotate_epoch(&rt, RotationKind::PublishEpoch))
                .await
                .map_err(|e| self.finish_runtime_err(workspace_id, e))?;
        }
        drop(self.refresh_and_emit_status(workspace_id).await);
        Ok(json!({ "ok": true }))
    }

    pub(super) async fn handle_desktop_update_keys(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _guard = ws_lock.lock().await;
        let (_custody, _cloud, rt, snap) = self.prepare_management_write(workspace_id).await?;
        if snap.rotation_required {
            let _ep = Box::pin(self.run_rotate_epoch(&rt, RotationKind::PublishEpoch))
                .await
                .map_err(|e| self.finish_runtime_err(workspace_id, e))?;
        }
        drop(self.refresh_and_emit_status(workspace_id).await);
        Ok(json!({ "ok": true }))
    }
}
