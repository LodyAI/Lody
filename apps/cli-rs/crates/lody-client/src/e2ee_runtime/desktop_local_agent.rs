//! Desktop full-mode local agent pairing (`prepareLocalAgent`, `admitLocalAgent`,
//! `resetLocalAgent`) bridging [`LoroE2eeRuntimeEngine`] (personal device custody)
//! with the embedded daemon's [`LocalAgentE2eeControlPort`] (`E2eeMachineLifecycleController`).
//!
//! Locking & invariants:
//! - Never holds any global or per-account lock across KEK unwrap, daemon RPC, or cloud calls.
//! - Stages active local pairing state in memory (cleared on sign-out, account switch, or reset).
//! - `resetLocalAgent` binds to the live confirmed account and resets ONLY the embedded machine
//!   identity while leaving desktop personal custody intact.

use super::LoroE2eeRuntimeEngine;
use super::custody::{
    LedgerAppendMetadata, UnsealedWorkspaceCustody, append_machine_admission_record,
    append_signed_ledger_record, deliver_machine_epoch_key, find_replaced_machine_device,
    is_machine_device_admitted, verify_machine_prepare_material,
};
use super::desktop_lifecycle::{AccountResolution, map_desktop_runtime_err, validate_workspace_id};
use super::lifecycle::map_runtime_err;
use crate::E2eeCloudRpcPort;
use crate::util::{random_bytes, require_str};
use async_trait::async_trait;
use lody_core::e2ee::machine_pairing::{
    CHECKPOINT_INTERVAL, LocalE2eeActivateRequestV2, LocalE2eePairingRequestV2,
    LocalE2eePrepareReplyV2, LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2,
    LocalE2eeResetRequest, MachineKeyProtection,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, KeyBundle};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    LedgerStateSnapshot, Operation, hash_record_bytes,
};
use loro_e2ee::{E2eeRuntime, LedgerCheckpointPayload, RotationKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Narrow in-process port connecting [`LoroE2eeRuntimeEngine`] to the embedded daemon's
/// `E2eeMachineLifecycleController` without creating circular crate dependencies.
#[async_trait]
pub trait LocalAgentE2eeControlPort: Send + Sync {
    /// Returns the embedded daemon's active machine ID, or `Unavailable` when disabled.
    async fn local_machine_id(&self) -> PortResult<String>;
    /// Dispatches a `LocalE2eePairingRequestV2` (`prepare` or `activate`) to the embedded daemon.
    async fn local_e2ee_pairing(&self, payload: Value) -> PortResult<Value>;
    /// Dispatches a `LocalE2eeResetRequest` to the embedded daemon.
    async fn local_e2ee_reset_identity(&self, payload: Value) -> PortResult<Value>;
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedLocalPairingEntry {
    pub(super) pairing_session_id: String,
    pub(super) checkpoint_position: u64,
    pub(super) checkpoint_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) material: Option<LocalE2eePrepareResponseV2>,
}

fn validate_uuid(raw: &str) -> PortResult<()> {
    let ok = id_bytes_is_uuid(raw.as_bytes());
    if !ok {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    Ok(())
}

fn id_bytes_is_uuid(bytes: &[u8]) -> bool {
    let Ok(arr): Result<[u8; 36], _> = bytes.try_into() else {
        return false;
    };
    matches!(
        arr,
        [
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            _,
            _,
            _,
            _,
            b'-',
            ..
        ]
    ) && arr
        .iter()
        .enumerate()
        .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
}

fn validate_pairing_session_hex(raw: &str) -> PortResult<[u8; 16]> {
    if raw.len() != 32
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    let bytes = hex::decode(raw)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
    bytes
        .try_into()
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))
}

fn map_local_agent_err(err: PortError) -> PortError {
    match err.code() {
        lody_ports::ErrorCode::E2eeMachineBindingConflict => {
            PortError::with_code(err.code(), "e2ee_machine_binding_conflict").with_source(err)
        }
        lody_ports::ErrorCode::E2eeMachineIdentityLost => {
            PortError::with_code(err.code(), "e2ee_machine_identity-lost").with_source(err)
        }
        lody_ports::ErrorCode::E2eeMemberRemoved => {
            PortError::with_code(err.code(), "e2ee_member_removed").with_source(err)
        }
        lody_ports::ErrorCode::E2eeLocalAgentPending => {
            PortError::with_code(err.code(), "e2ee_local_agent_pending").with_source(err)
        }
        _ => {
            let msg = err.message.as_str();
            if msg.contains("e2ee_binding_conflict") {
                return PortError::with_code(
                    lody_ports::ErrorCode::E2eeMachineBindingConflict,
                    "e2ee_machine_binding_conflict",
                )
                .with_source(err);
            }
            if msg.contains("e2ee_identity_lost") || msg.contains("e2ee_identity-lost") {
                return PortError::with_code(
                    lody_ports::ErrorCode::E2eeMachineIdentityLost,
                    "e2ee_machine_identity-lost",
                )
                .with_source(err);
            }
            if msg.contains("e2ee_member_removed") {
                return PortError::with_code(
                    lody_ports::ErrorCode::E2eeMemberRemoved,
                    "e2ee_member_removed",
                )
                .with_source(err);
            }
            if msg.contains("e2ee_local_agent_pending") {
                return PortError::with_code(
                    lody_ports::ErrorCode::E2eeLocalAgentPending,
                    "e2ee_local_agent_pending",
                )
                .with_source(err);
            }
            if msg.starts_with("e2ee_") {
                return err;
            }
            PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
                .with_source(err)
        }
    }
}

fn verify_prepared_material(
    gid: [u8; 32],
    membership: [u8; 16],
    machine_id: &str,
    session_hex: &str,
    target: &LocalE2eePrepareResponseV2,
) -> PortResult<(KeyBundle, [u8; 32], Vec<u8>)> {
    verify_machine_prepare_material(
        gid,
        membership,
        Some(machine_id),
        session_hex,
        target,
        || PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"),
    )
}

impl LoroE2eeRuntimeEngine {
    fn require_local_agent_control(
        &self,
    ) -> PortResult<std::sync::Arc<dyn LocalAgentE2eeControlPort>> {
        self.local_agent_control
            .read()
            .as_ref()
            .map(std::sync::Arc::clone)
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
            })
    }

    fn load_local_pairing_entry(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<PersistedLocalPairingEntry>> {
        Ok(self
            .desktop_local_pairings
            .read()
            .get(&workspace_id.0)
            .cloned())
    }

    fn save_local_pairing_entry(
        &self,
        workspace_id: &WorkspaceId,
        entry: Option<PersistedLocalPairingEntry>,
    ) -> PortResult<()> {
        let mut guard = self.desktop_local_pairings.write();
        match entry {
            Some(v) => {
                guard.insert(workspace_id.0.clone(), v);
            }
            None => {
                guard.remove(&workspace_id.0);
            }
        }
        Ok(())
    }

    fn compute_checkpoint_pin(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        ledger_length: u64,
    ) -> (u64, [u8; 32]) {
        let last_pos = ledger_length.saturating_sub(1);
        let ckpt_pos = (last_pos / CHECKPOINT_INTERVAL) * CHECKPOINT_INTERVAL;
        if ckpt_pos == 0 {
            return (0, genesis);
        }
        let (records, _) = self.load_workspace_records_and_position(workspace_id);
        if let Some(rec_hex) = records.get(&ckpt_pos)
            && let Ok(raw) = hex::decode(rec_hex)
            && let Ok(hash) = hash_record_bytes(&raw, &ProtocolProfile::LODY_V1)
        {
            return (ckpt_pos, hash);
        }
        (0, genesis)
    }

    pub(super) async fn handle_desktop_prepare_local_agent(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let local_agent = self.require_local_agent_control()?;
        let machine_id = local_agent
            .local_machine_id()
            .await
            .map_err(map_local_agent_err)?;

        let account_id = match self.resolve_account().await {
            AccountResolution::Confirmed(a) | AccountResolution::OfflineCached(a) => a,
            AccountResolution::SignedOut | AccountResolution::OfflineUnknown => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_account_unavailable",
                ));
            }
        };

        let custody = self.unseal_workspace_custody(workspace_id).await?;
        let gid = custody.scope.group_id;
        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        // Sync ledger if blind backend is online; fall back to local verified snapshot if offline.
        let view = match rt.sync_ledger().await {
            Ok(v) => v,
            Err(_) => rt
                .inspect_verified_ledger()
                .await
                .map_err(|e| map_desktop_runtime_err(&e))?,
        };
        let own_dev = view.devices.get(&custody.device_id).ok_or_else(|| {
            PortError::with_code(
                lody_ports::ErrorCode::E2eeDeviceRevoked,
                "e2ee_device_revoked",
            )
        })?;
        if own_dev.kind != DeviceKind::Personal {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_invalid-input",
            ));
        }
        let approver_signing_pk: [u8; 97] = own_dev
            .key_bundle
            .signing_public_key()
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))?;
        let membership_id = own_dev.membership_id;
        let ledger_len = custody.checkpoint.map(|(_, l)| l).unwrap_or(1);

        let mut entry = self.load_local_pairing_entry(workspace_id)?;
        // If an older staged session is already admitted on the verified ledger, rotate to a fresh
        // pairing session ID so re-pairing never gets stuck on a completed session.
        let needs_fresh = match &entry {
            None => true,
            Some(existing) => {
                if let Some(ref mat) = existing.material {
                    if let Ok((bundle, _, _)) = verify_prepared_material(
                        gid,
                        membership_id,
                        &machine_id,
                        &existing.pairing_session_id,
                        mat,
                    ) {
                        is_machine_device_admitted(&view, gid, membership_id, mat, &bundle)
                    } else {
                        true
                    }
                } else {
                    false
                }
            }
        };
        if needs_fresh {
            let (ckpt_pos, ckpt_hash) = self.compute_checkpoint_pin(workspace_id, gid, ledger_len);
            let fresh = PersistedLocalPairingEntry {
                pairing_session_id: hex::encode(random_bytes::<16>()?),
                checkpoint_position: ckpt_pos,
                checkpoint_hash: hex::encode(ckpt_hash),
                material: None,
            };
            self.save_local_pairing_entry(workspace_id, Some(fresh.clone()))?;
            entry = Some(fresh);
        }

        let mut active_entry =
            entry.ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_invalid-input"))?;

        // Call embedded daemon `prepare`; retry once with a fresh session ID if superseded.
        let mut attempts = 0usize;
        let prepared = loop {
            attempts += 1;
            let psid = validate_pairing_session_hex(&active_entry.pairing_session_id)?;
            let ckpt_hash: [u8; 32] = hex::decode(&active_entry.checkpoint_hash)
                .ok()
                .and_then(|v| v.try_into().ok())
                .unwrap_or(gid);
            let req = LocalE2eePairingRequestV2::Prepare(LocalE2eePrepareRequestV2 {
                machine_id: machine_id.clone(),
                account_id: account_id.clone(),
                workspace_id: workspace_id.0.clone(),
                genesis_hash: gid,
                approver_device_id: custody.device_id,
                approver_signing_public_key: approver_signing_pk,
                checkpoint_position: active_entry.checkpoint_position,
                checkpoint_hash: ckpt_hash,
                membership_id,
                pairing_session_id: psid,
            });
            let req_val = serde_json::to_value(&req)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            let reply_val = local_agent
                .local_e2ee_pairing(req_val)
                .await
                .map_err(map_local_agent_err)?;
            let reply: LocalE2eePrepareReplyV2 =
                serde_json::from_value(reply_val).map_err(|_| {
                    PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
                })?;
            match reply {
                LocalE2eePrepareReplyV2::Prepare(mat) => break mat,
                LocalE2eePrepareReplyV2::Superseded(_) if attempts < 2 => {
                    if active_entry.material.is_some() {
                        return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                    }
                    let (ckpt_pos, ckpt_hash) =
                        self.compute_checkpoint_pin(workspace_id, gid, ledger_len);
                    active_entry = PersistedLocalPairingEntry {
                        pairing_session_id: hex::encode(random_bytes::<16>()?),
                        checkpoint_position: ckpt_pos,
                        checkpoint_hash: hex::encode(ckpt_hash),
                        material: None,
                    };
                    self.save_local_pairing_entry(workspace_id, Some(active_entry.clone()))?;
                }
                LocalE2eePrepareReplyV2::Superseded(_) => {
                    return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                }
            }
        };

        let (bundle, _digest, _enc_pk) = verify_prepared_material(
            gid,
            membership_id,
            &machine_id,
            &active_entry.pairing_session_id,
            &prepared,
        )?;
        if let Some(ref existing_mat) = active_entry.material
            && existing_mat != &prepared
        {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }
        active_entry.material = Some(prepared.clone());
        self.save_local_pairing_entry(workspace_id, Some(active_entry.clone()))?;

        let admitted = is_machine_device_admitted(&view, gid, membership_id, &prepared, &bundle);
        let protection = match prepared.protection {
            MachineKeyProtection::OsKeystore => "os-keystore",
            MachineKeyProtection::File => "file",
        };
        Ok(json!({
            "pairingSessionId": active_entry.pairing_session_id,
            "protection": protection,
            "admitted": admitted,
            "deviceId": hex::encode(prepared.device_id),
        }))
    }

    /// Appends any fixed-position writer prefix due before an ordinary record:
    /// - position 1: `DeclareCapabilities([1, 2])` (formats-v1 §4.5)
    /// - position 129*k (k >= 1): `Checkpoint` (formats-v1 §4.7)
    pub(super) async fn ensure_desktop_ledger_writer_prefix(
        &self,
        workspace_id: &WorkspaceId,
        cloud: &dyn E2eeCloudRpcPort,
        rt: &E2eeRuntime,
        custody: &mut UnsealedWorkspaceCustody,
    ) -> PortResult<LedgerStateSnapshot> {
        let mut snapshot = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
        custody.refresh_from_store(self.store.as_ref()).await?;

        for _ in 0..2 {
            let stored = self
                .store
                .load(&custody.scope)
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                .ok_or_else(|| {
                    PortError::with_code(
                        lody_ports::ErrorCode::E2eeMissingBinding,
                        "e2ee_missing-binding",
                    )
                })?;
            let ckpt = LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
                .map_err(|e| map_desktop_runtime_err(&e))?;
            let op = if ckpt.length == 1 {
                Operation::DeclareCapabilities {
                    capabilities: vec![1, 2],
                }
            } else if ckpt.length > 0 && ckpt.length % CHECKPOINT_INTERVAL == 0 {
                Operation::Checkpoint {
                    parent_position: ckpt.length - 1,
                    state_digest: ckpt.state_digest,
                }
            } else {
                return Ok(snapshot);
            };

            drop(
                append_signed_ledger_record(
                    cloud,
                    workspace_id,
                    custody,
                    &ckpt.head,
                    &op,
                    LedgerAppendMetadata::default(),
                    || PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"),
                )
                .await?,
            );
            let prev_len = ckpt.length;
            snapshot = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
            custody.refresh_from_store(self.store.as_ref()).await?;
            let next_len = custody.checkpoint.map(|(_, len)| len).unwrap_or(0);
            if next_len <= prev_len {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
        }
        Ok(snapshot)
    }

    pub(super) async fn handle_desktop_admit_local_agent(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        self.require_open_desktop_reader(workspace_id).await?;
        let session_hex = require_str(payload, "pairingSessionId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        let psid = validate_pairing_session_hex(&session_hex)?;

        let local_agent = self.require_local_agent_control()?;
        let machine_id = local_agent
            .local_machine_id()
            .await
            .map_err(map_local_agent_err)?;
        let account_id = match self.resolve_account().await {
            AccountResolution::Confirmed(a) | AccountResolution::OfflineCached(a) => a,
            AccountResolution::SignedOut | AccountResolution::OfflineUnknown => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_account_unavailable",
                ));
            }
        };

        let entry = self
            .load_local_pairing_entry(workspace_id)?
            .filter(|e| e.pairing_session_id == session_hex)
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_conflict"))?;
        let target = entry
            .material
            .clone()
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_conflict"))?;

        let mut custody = self.unseal_workspace_custody(workspace_id).await?;
        let gid = custody.scope.group_id;
        let membership = custody.member_id;
        let (bundle, digest, enc_pk) =
            verify_prepared_material(gid, membership, &machine_id, &session_hex, &target)?;

        let cloud = self.require_cloud_rpc()?;
        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let snapshot = self
            .ensure_desktop_ledger_writer_prefix(workspace_id, cloud.as_ref(), &rt, &mut custody)
            .await?;

        if !is_machine_device_admitted(&snapshot, gid, membership, &target, &bundle) {
            if snapshot.devices.contains_key(&target.device_id) {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            let replaces = find_replaced_machine_device(
                &snapshot,
                &target.device_id,
                membership,
                &target.machine_id,
            );
            let head = custody
                .checkpoint
                .map(|(h, _)| h)
                .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))?;
            let _hash = append_machine_admission_record(
                cloud.as_ref(),
                workspace_id,
                &custody,
                &head,
                &bundle,
                digest,
                replaces,
                &target,
                None,
                || PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"),
                || PortError::new(PortErrorKind::Conflict, "e2ee_conflict"),
            )
            .await?;
        }

        let mut view = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
        if !is_machine_device_admitted(&view, gid, membership, &target, &bundle) {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }
        if view.rotation_required {
            let _rotated_epoch = Box::pin(self.run_rotate_epoch(&rt, RotationKind::PublishEpoch))
                .await
                .map_err(|e| map_runtime_err(&e))?;
            view = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
        }
        custody.refresh_from_store(self.store.as_ref()).await?;
        if view.rotation_required
            || !is_machine_device_admitted(&view, gid, membership, &target, &bundle)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }

        // Seal & deliver current epoch key envelope to the machine via mailbox.
        deliver_machine_epoch_key(
            cloud.as_ref(),
            workspace_id,
            &custody,
            &view,
            &session_hex,
            target.device_id,
            &enc_pk,
            || PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"),
            || PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"),
            || PortError::new(PortErrorKind::Conflict, "e2ee_conflict"),
        )
        .await?;

        // Activate the embedded daemon so it installs keys, joins Streams, and starts RPC handling.
        let own_dev = view.devices.get(&custody.device_id).ok_or_else(|| {
            PortError::with_code(
                lody_ports::ErrorCode::E2eeDeviceRevoked,
                "e2ee_device_revoked",
            )
        })?;
        let approver_signing_pk: [u8; 97] = own_dev
            .key_bundle
            .signing_public_key()
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger"))?;
        let ckpt_hash: [u8; 32] = hex::decode(&entry.checkpoint_hash)
            .ok()
            .and_then(|v| v.try_into().ok())
            .unwrap_or(gid);
        let activate_req = LocalE2eePairingRequestV2::Activate(LocalE2eeActivateRequestV2 {
            machine_id,
            account_id,
            workspace_id: workspace_id.0.clone(),
            genesis_hash: gid,
            approver_device_id: custody.device_id,
            approver_signing_public_key: approver_signing_pk,
            checkpoint_position: entry.checkpoint_position,
            checkpoint_hash: ckpt_hash,
            pairing_session_id: psid,
            machine_device_id: target.device_id,
        });
        let activate_val = serde_json::to_value(&activate_req)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let ready = match local_agent.local_e2ee_pairing(activate_val).await {
            Ok(_) => true,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err.message,
                    "embedded local agent activate failed after admission; caller can retry"
                );
                false
            }
        };

        Ok(json!({
            "admitted": true,
            "ready": ready,
        }))
    }

    pub(super) async fn handle_desktop_reset_local_agent(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        if payload.get("confirm").and_then(Value::as_bool) != Some(true) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let reset_id = require_str(payload, "resetId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        validate_uuid(&reset_id)?;
        let expected_account = payload
            .get("expectedAccountId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        // Destructive reset must bind to the live confirmed account (#4871 invariant).
        let account_id = match self.resolve_account().await {
            AccountResolution::Confirmed(acct) => {
                if let Some(exp) = expected_account
                    && exp != acct
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_account_mismatch",
                    ));
                }
                acct
            }
            AccountResolution::SignedOut => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_account_unavailable",
                ));
            }
            AccountResolution::OfflineCached(_) | AccountResolution::OfflineUnknown => {
                return Err(PortError::retryable("e2ee_account_unavailable", None));
            }
        };

        let local_agent = self.require_local_agent_control()?;
        let machine_id = local_agent
            .local_machine_id()
            .await
            .map_err(map_local_agent_err)?;

        let reset_req = LocalE2eeResetRequest {
            machine_id,
            account_id,
            workspace_id: workspace_id.0.clone(),
            reset_id: reset_id.clone(),
        };
        let req_val = serde_json::to_value(&reset_req)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let reply = local_agent
            .local_e2ee_reset_identity(req_val)
            .await
            .map_err(map_local_agent_err)?;

        // Clear staged local pairing journal while preserving desktop personal identity & custody.
        self.save_local_pairing_entry(workspace_id, None)?;
        self.desktop_rpc_originals.write().remove(workspace_id);

        Ok(json!({
            "ok": true,
            "resetId": reset_id,
            "archive": reply.get("archive").cloned().unwrap_or(Value::Null),
        }))
    }
}
