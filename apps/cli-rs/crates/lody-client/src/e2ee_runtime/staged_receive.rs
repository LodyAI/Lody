//! Receive a committed publication when the publisher never delivered a mailbox copy.

use super::LoroE2eeRuntimeEngine;
use super::lifecycle::WorkspaceE2eeSlot;
use crate::e2ee_adapter::receive_staged_envelope;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::{
    E2eeRuntime, EnvelopeRecord, EnvelopeSyncReport, EpochStagedGroupDto, EpochStagedGroupKeyDto,
};
use loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, verify_epoch_envelope_signature,
};
use loro_e2ee_core::protocol::epoch::staging::parse_epoch_publication_record;
use loro_e2ee_core::protocol::ledger::{DeviceKind, LedgerStateSnapshot};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

impl LoroE2eeRuntimeEngine {
    /// An unlocked personal device can receive its missing current key from
    /// either the committed publication or its ordinary mailbox.
    pub(super) async fn receive_missing_epoch(
        &self,
        ws: &WorkspaceId,
        rt: &Arc<E2eeRuntime>,
        snap: &LedgerStateSnapshot,
    ) -> PortResult<Option<EnvelopeSyncReport>> {
        let generation = self.logout_gen.load(Ordering::SeqCst);
        if !self.is_workspace_unlocked(ws)
            || snap.epoch == 0
            || rt.installed_epochs().await.contains(&snap.epoch)
        {
            return Ok(None);
        }
        let Some(device) = rt.device_id().await else {
            return Ok(None);
        };
        let Some(active) = snap.devices.get(&device) else {
            return Ok(None);
        };
        if active.kind != DeviceKind::Personal || !snap.members.contains_key(&active.membership_id)
        {
            return Ok(None);
        }
        let envelope = self.read_staged_envelope(ws, snap, device).await;
        // Neither the staged page nor its mailbox fallback may follow a logout
        // or a replacement of the workspace runtime.
        let current = rt.inspect_verified_ledger().await;
        if self.logout_gen.load(Ordering::SeqCst) != generation
            || self.logout_in_progress.load(Ordering::SeqCst) != 0
            || !matches!(
                self.workspaces.read().get(ws),
                Some(WorkspaceE2eeSlot::Encrypted(slot)) if slot.unlocked && Arc::ptr_eq(&slot.runtime, rt)
            )
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "e2ee workspace changed during key receipt",
            ));
        }
        if current.map_err(|err| self.finish_runtime_err(ws, err))? != *snap {
            return Ok(None);
        }
        if let Some(envelope) = envelope {
            let report = receive_staged_envelope(rt, snap.genesis, device, envelope)
                .await
                .map_err(|err| self.finish_runtime_err(ws, err))?;
            if report.installed_epochs.contains(&snap.epoch) {
                return Ok(Some(report));
            }
        }
        // Activation has no follow-up refresh. Older servers and publications
        // without this device's copy can still have a valid mailbox delivery.
        rt.sync_envelopes()
            .await
            .map(Some)
            .map_err(|err| self.finish_runtime_err(ws, err))
    }

    async fn read_staged_envelope(
        &self,
        ws: &WorkspaceId,
        snap: &LedgerStateSnapshot,
        device: [u8; 32],
    ) -> Option<EnvelopeRecord> {
        let cloud = self.cloud_rpc()?;
        let view = self.load_retained_ledger_view(snap.genesis).await.ok()?;
        if view.inspect_state() != *snap {
            return None;
        }
        let record = view.epoch_publication_record(snap.epoch)?;
        let publication = parse_epoch_publication_record(record).ok()?;
        let key = EpochStagedGroupKeyDto {
            genesis: hex::encode(snap.genesis),
            epoch: snap.epoch,
            commitment: hex::encode(snap.epoch_commitment),
            record_hash: hex::encode(publication.record_hash),
        };
        let credential = {
            let custody = self
                .unseal_workspace_custody_checked(ws, Some(&key.genesis), false)
                .await
                .ok()?;
            if custody.device_id != device
                || custody.checkpoint != Some((view.head(), view.length()))
            {
                return None;
            }
            custody.credential_hex
        };
        let request = E2eeConvexEndpoint::E2eeEpochStagingReadGroup {
            workspace_id: ws.0.clone(),
            credential,
            key,
        };
        let reply = tokio::time::timeout(Duration::from_secs(5), cloud.call_e2ee_endpoint(request))
            .await
            .ok()?
            .ok()?;
        let dto: EpochStagedGroupDto = serde_json::from_value(reply).ok()?;
        // to_core binds epoch, commitment and record hash to the original. As on
        // paired machines, a publisher who has since left can authenticate that record.
        let group = dto.to_core().ok()?;
        if group.key.genesis != snap.genesis
            || group.record != record
            || group.key.epoch != snap.epoch
            || group.key.commitment != snap.epoch_commitment
        {
            return None;
        }
        let sender = publication.signer_device_id;
        let signing_key = view.historical_device_signing_key(&sender)?;
        let mut mine = None;
        for row in group.envelopes {
            let context = EpochEnvelopeContext {
                genesis: snap.genesis,
                epoch: snap.epoch,
                sender_device_id: sender,
                recipient_device_id: row.recipient_device_id,
            };
            verify_epoch_envelope_signature(&context, signing_key, &row.frame).ok()?;
            if row.recipient_device_id == device {
                mine = Some(row.frame);
            }
        }
        let envelope_cbor = mine?;
        let digest = Sha256::digest(&envelope_cbor);
        Some(EnvelopeRecord {
            id: hex::encode(digest.get(..16)?),
            epoch: snap.epoch,
            envelope_cbor,
        })
    }
}
