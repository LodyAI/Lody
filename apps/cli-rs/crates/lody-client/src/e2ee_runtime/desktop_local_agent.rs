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
use super::custody::UnsealedWorkspaceCustody;
use super::desktop_lifecycle::{AccountResolution, map_desktop_runtime_err, validate_workspace_id};
use super::lifecycle::map_runtime_err;
use crate::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{random_bytes, require_str};
use async_trait::async_trait;
use lody_core::e2ee::machine_pairing::{
    CHECKPOINT_INTERVAL, LocalE2eeActivateRequestV2, LocalE2eePairingRequestV2,
    LocalE2eePrepareReplyV2, LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2,
    LocalE2eeResetRequest, MachineKeyProtection,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, KeyBundle};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    LedgerStateSnapshot, Operation, hash_record_bytes, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, decode_and_verify_device_evidence,
};
use loro_e2ee::{E2eeRuntime, LedgerCheckpointPayload, RotationKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) signed_record_hex: Option<String>,
}

fn validate_uuid(raw: &str) -> PortResult<()> {
    let bytes = raw.as_bytes();
    let ok = bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit());
    if !ok {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    Ok(())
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
    let msg = err.message.as_str();
    if msg.contains("e2ee_binding_conflict") {
        return PortError::new(PortErrorKind::Conflict, "e2ee_machine_binding_conflict");
    }
    if msg.contains("e2ee_identity_lost") || msg.contains("e2ee_identity-lost") {
        return PortError::new(PortErrorKind::Conflict, "e2ee_machine_identity-lost");
    }
    if msg.contains("e2ee_member_removed") {
        return PortError::new(PortErrorKind::Conflict, "e2ee_member_removed");
    }
    if msg.contains("e2ee_local_agent_pending") {
        return PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_pending");
    }
    if msg.starts_with("e2ee_") {
        return err;
    }
    PortError::new(PortErrorKind::Unavailable, "e2ee_local_agent_unavailable")
}

fn is_machine_admitted(
    view: &LedgerStateSnapshot,
    gid: [u8; 32],
    membership: [u8; 16],
    target: &LocalE2eePrepareResponseV2,
    bundle: &KeyBundle,
) -> bool {
    view.genesis == gid
        && view.devices.get(&target.device_id).is_some_and(|d| {
            d.kind == DeviceKind::Machine
                && d.membership_id == membership
                && d.machine_id.as_ref() == Some(&target.machine_id)
                && &d.key_bundle == bundle
        })
}

fn verify_prepared_material(
    gid: [u8; 32],
    membership: [u8; 16],
    machine_id: &str,
    session_hex: &str,
    target: &LocalE2eePrepareResponseV2,
) -> PortResult<(KeyBundle, [u8; 32], Vec<u8>)> {
    let profile = ProtocolProfile::LODY_V1;
    let (proof, digest) = decode_and_verify_device_evidence(&target.possession_evidence)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
    let keys = &proof.key_bundle;
    if proof.kind != AdmissionDeviceKind::Machine
        || proof.genesis != gid
        || proof.target_membership_id != membership
        || proof.machine_id.as_deref() != Some(machine_id)
        || target.machine_id != machine_id
        || keys.device_id(&profile) != target.device_id
        || hex::encode(target.pairing_session_id) != session_hex
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    target.verify_binding_signature(gid, &keys.signing_public_key)?;
    let bundle = KeyBundle::from_parts(
        &keys.control_public_key,
        &keys.signing_public_key,
        &keys.encryption_public_key,
        &keys.transport_public_key,
    )
    .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
    Ok((bundle, digest, keys.encryption_public_key.to_vec()))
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
        let own_dev = view
            .devices
            .get(&custody.device_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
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
                        is_machine_admitted(&view, gid, membership_id, mat, &bundle)
                            && existing.signed_record_hex.is_some()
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
                request_id: None,
                signed_record_hex: None,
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
                    if active_entry.material.is_some() || active_entry.signed_record_hex.is_some() {
                        return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                    }
                    let (ckpt_pos, ckpt_hash) =
                        self.compute_checkpoint_pin(workspace_id, gid, ledger_len);
                    active_entry = PersistedLocalPairingEntry {
                        pairing_session_id: hex::encode(random_bytes::<16>()?),
                        checkpoint_position: ckpt_pos,
                        checkpoint_hash: hex::encode(ckpt_hash),
                        material: None,
                        request_id: None,
                        signed_record_hex: None,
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

        let admitted = is_machine_admitted(&view, gid, membership_id, &prepared, &bundle);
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
    async fn ensure_desktop_ledger_writer_prefix(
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
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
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

            let sig_seed = custody.signature_seed();
            let (record, hash) = sign_ordinary_record_with_rng(
                &sig_seed,
                &custody.device_id,
                &ckpt.head,
                &op,
                &mut OsCryptoRng,
                &ProtocolProfile::LODY_V1,
            )
            .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
            let _append_res = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id: workspace_id.0.clone(),
                    request_id: hex::encode(hash),
                    record_hex: hex::encode(&record),
                    credential_hash: None,
                    machine_pairing_session_id: None,
                    evidence_hex: None,
                })
                .await?;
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

        let mut entry = self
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

        if !is_machine_admitted(&snapshot, gid, membership, &target, &bundle) {
            if snapshot.devices.contains_key(&target.device_id) {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            let replaces = snapshot
                .devices
                .iter()
                .find(|(did, d)| {
                    *did != &target.device_id
                        && d.kind == DeviceKind::Machine
                        && d.membership_id == membership
                        && d.machine_id.as_ref() == Some(&target.machine_id)
                })
                .map(|(did, _)| *did);

            let (req_id_hex, record_hex, rec_hash_hex) = if let (Some(req_id), Some(rec_hex)) =
                (entry.request_id.clone(), entry.signed_record_hex.clone())
            {
                let raw = hex::decode(&rec_hex)
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_corrupt"))?;
                let hash = hash_record_bytes(&raw, &ProtocolProfile::LODY_V1)
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_corrupt"))?;
                (req_id, rec_hex, hex::encode(hash))
            } else {
                let op = Operation::AdmitDevice {
                    kind: DeviceKind::Machine,
                    key_bundle: bundle.clone(),
                    possession_digest: digest,
                    machine_id: Some(target.machine_id.clone()),
                    replaces,
                };
                let head = custody.checkpoint.map(|(h, _)| h).ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "e2ee_invalid-ledger")
                })?;
                let sig_seed = custody.signature_seed();
                let (record, hash) = sign_ordinary_record_with_rng(
                    &sig_seed,
                    &custody.device_id,
                    &head,
                    &op,
                    &mut OsCryptoRng,
                    &ProtocolProfile::LODY_V1,
                )
                .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
                let req_id_hex = hex::encode(hash);
                let rec_hex = hex::encode(&record);
                entry.request_id = Some(req_id_hex.clone());
                entry.signed_record_hex = Some(rec_hex.clone());
                self.save_local_pairing_entry(workspace_id, Some(entry.clone()))?;
                (req_id_hex, rec_hex, hex::encode(hash))
            };

            let append_res = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id: workspace_id.0.clone(),
                    request_id: req_id_hex,
                    record_hex,
                    credential_hash: Some(hex::encode(target.credential_hash)),
                    machine_pairing_session_id: None,
                    evidence_hex: Some(hex::encode(&target.possession_evidence)),
                })
                .await?;
            if append_res["status"] != "committed" || append_res["recordHash"] != rec_hash_hex {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            let confirmed = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
            if !is_machine_admitted(&confirmed, gid, membership, &target, &bundle) {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            if replaces.is_some() || confirmed.rotation_required {
                let _rotated_epoch = Box::pin(rt.rotate_epoch(RotationKind::PublishEpoch))
                    .await
                    .map_err(|e| map_runtime_err(&e))?;
            }
        }

        let view = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
        custody.refresh_from_store(self.store.as_ref()).await?;
        if view.rotation_required || !is_machine_admitted(&view, gid, membership, &target, &bundle)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_key-update-required",
            ));
        }

        // Seal & deliver current epoch key envelope to the machine via mailbox.
        let epoch_key = custody
            .open_installed_epoch(view.epoch, &view.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_key-update-required"))?;
        let ctx = EpochEnvelopeContext {
            genesis: gid,
            epoch: view.epoch,
            sender_device_id: custody.device_id,
            recipient_device_id: target.device_id,
        };
        let sig_seed = custody.signature_seed();
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &ProtocolProfile::LODY_V1,
            &sig_seed,
            &enc_pk,
            &epoch_key,
            Some(&view.epoch_commitment),
            &mut OsCryptoRng,
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed"))?;
        let frame_hex = hex::encode(frame);
        let mut id_hasher = Sha256::new();
        id_hasher.update(b"lody-e2ee/machine-mailbox-id/v1\0");
        id_hasher.update(session_hex.as_bytes());
        id_hasher.update(b"\0");
        id_hasher.update(target.device_id);
        id_hasher.update(view.epoch.to_be_bytes());
        let mailbox_id = hex::encode(&id_hasher.finalize()[..16]);
        let receipt = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id: workspace_id.0.clone(),
                credential: custody.credential_hex.clone(),
                id: mailbox_id,
                frame_hex: frame_hex.clone(),
                include_receipt: true,
            })
            .await?;
        if receipt["frameHex"] != frame_hex {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }

        // Activate the embedded daemon so it installs keys, joins Streams, and starts RPC handling.
        let own_dev = view
            .devices
            .get(&custody.device_id)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"))?;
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
