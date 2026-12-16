use super::LoroE2eeRuntimeEngine;
use super::binding::map_runtime_err;
use super::s5_ops::ActiveDeviceMaterial;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use lody_core::e2ee::machine_pairing::LocalE2eePrepareResponseV2;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle, Operation, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, decode_and_verify_device_evidence,
};
use loro_e2ee::{
    CustodyContainer, KekCustody, LedgerCheckpointPayload, RotationKind, RuntimeError,
    custody_kek_aad,
};
use sha2::{Digest, Sha256};

fn invalid() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "unverified machine admission")
}

impl LoroE2eeRuntimeEngine {
    async fn machine_checkpoint(&self, owner: &ActiveDeviceMaterial) -> PortResult<[u8; 32]> {
        let state = self
            .store
            .load(&owner.scope)
            .await
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        LedgerCheckpointPayload::decode(&state.ledger_checkpoint_cbor)
            .map(|c| c.head)
            .map_err(|_| invalid())
    }

    pub(super) async fn admit_machine(
        &self,
        ws: &WorkspaceId,
        owner: &ActiveDeviceMaterial,
        session: &str,
        target: &LocalE2eePrepareResponseV2,
    ) -> PortResult<()> {
        let gid = owner.scope.group_id;
        let membership = owner.membership_id.ok_or_else(invalid)?;
        let profile = ProtocolProfile::LODY_V1;
        let (proof, digest) = decode_and_verify_device_evidence(&target.possession_evidence)
            .map_err(|_| invalid())?;
        let keys = &proof.key_bundle;
        if proof.kind != AdmissionDeviceKind::Machine
            || proof.genesis != gid
            || proof.target_membership_id != membership
            || proof.machine_id.as_ref() != Some(&target.machine_id)
            || keys.device_id(&profile) != target.device_id
            || hex::encode(target.pairing_session_id) != session
        {
            return Err(invalid());
        }
        target.verify_binding_signature(gid, &keys.signing_public_key)?;
        let bundle = KeyBundle::from_parts(
            &keys.control_public_key,
            &keys.signing_public_key,
            &keys.encryption_public_key,
            &keys.transport_public_key,
        )
        .map_err(|_| invalid())?;
        let cloud = self.require_cloud_rpc()?;
        let snapshot = owner
            .runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        let device_admitted =
            |view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerStateSnapshot| {
                view.genesis == gid
                    && view.devices.get(&target.device_id).is_some_and(|d| {
                        d.kind == DeviceKind::Machine
                            && d.membership_id == membership
                            && d.machine_id.as_ref() == Some(&target.machine_id)
                            && d.key_bundle == bundle
                    })
            };
        let active = |view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerStateSnapshot| {
            !view.rotation_required && device_admitted(view)
        };
        if snapshot.devices.contains_key(&target.device_id) {
            if !active(&snapshot) {
                return Err(invalid());
            }
            let result = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingAuthorizeExisting {
                    workspace_id: ws.0.clone(),
                    credential: owner.credential_hex.clone(),
                    pairing_session_id: session.to_string(),
                })
                .await?;
            if !matches!(result["status"].as_str(), Some("admitted" | "ready")) {
                return Err(invalid());
            }
        } else {
            let replaces = snapshot
                .devices
                .iter()
                .filter(|(did, d)| {
                    *did != &target.device_id
                        && d.kind == DeviceKind::Machine
                        && d.membership_id == membership
                        && d.machine_id.as_ref() == Some(&target.machine_id)
                })
                .map(|(did, _)| *did)
                .next();
            let op = Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: bundle.clone(),
                possession_digest: digest,
                machine_id: Some(target.machine_id.clone()),
                replaces,
            };
            let head = self.machine_checkpoint(owner).await?;
            let (record, hash) = sign_ordinary_record_with_rng(
                &owner.signature_seed,
                &owner.device_id,
                &head,
                &op,
                &mut OsCryptoRng,
                &profile,
            )
            .map_err(|_| invalid())?;
            let result = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id: ws.0.clone(),
                    request_id: hex::encode(hash),
                    record_hex: hex::encode(record),
                    credential_hash: Some(hex::encode(target.credential_hash)),
                    machine_pairing_session_id: Some(session.to_string()),
                    evidence_hex: Some(hex::encode(&target.possession_evidence)),
                })
                .await?;
            if result["status"] != "committed" || result["recordHash"] != hex::encode(hash) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "machine admission unconfirmed",
                ));
            }
            let confirmed = owner
                .runtime
                .sync_ledger()
                .await
                .map_err(|e| map_runtime_err(&e))?;
            if !device_admitted(&confirmed) || self.machine_checkpoint(owner).await? != hash {
                return Err(invalid());
            }
            if replaces.is_some() || confirmed.rotation_required {
                let _rotated_epoch =
                    Box::pin(owner.runtime.rotate_epoch(RotationKind::PublishEpoch))
                        .await
                        .map_err(|e| map_runtime_err(&e))?;
            }
        }
        let view = owner
            .runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        if !active(&view) {
            return Err(invalid());
        }
        let state = self
            .store
            .load(&owner.scope)
            .await
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        let container = CustodyContainer::decode(&state.custody_blob).map_err(|_| invalid())?;
        let entry = container
            .installed_epochs
            .iter()
            .find(|e| e.epoch == view.epoch && e.commitment == view.epoch_commitment)
            .ok_or_else(invalid)?;
        let aad =
            custody_kek_aad(&owner.scope, &owner.device_id).map_err(|e| map_runtime_err(&e))?;
        let dek = self
            .kek_adapter(ws, "lody-host-kek")
            .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
            .await
            .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
        let key = loro_e2ee::custody::open_installed_epoch(&dek, &gid, &owner.device_id, entry)
            .map_err(|e| map_runtime_err(&e))?;
        let ctx = EpochEnvelopeContext {
            genesis: gid,
            epoch: view.epoch,
            sender_device_id: owner.device_id,
            recipient_device_id: target.device_id,
        };
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &profile,
            &owner.signature_seed,
            &keys.encryption_public_key,
            &key,
            Some(&entry.commitment),
            &mut OsCryptoRng,
        )
        .map_err(|_| invalid())?;
        let frame_hex = hex::encode(frame);
        let mut id_hasher = Sha256::new();
        id_hasher.update(b"lody-e2ee/machine-mailbox-id/v1\0");
        id_hasher.update(session.as_bytes());
        id_hasher.update(b"\0");
        id_hasher.update(target.device_id);
        id_hasher.update(view.epoch.to_be_bytes());
        let mailbox_id = hex::encode(&id_hasher.finalize()[..16]);
        let receipt = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id: ws.0.clone(),
                credential: owner.credential_hex.clone(),
                id: mailbox_id,
                frame_hex: frame_hex.clone(),
                include_receipt: true,
            })
            .await?;
        if receipt["frameHex"] != frame_hex {
            return Err(invalid());
        }
        Ok(())
    }
}
