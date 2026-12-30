//! Only an explicit receive may acknowledge a mailbox delivery. No path
//! distributes keys, signs product requests or relies on an offline account.
use super::{
    LoroE2eeRuntimeEngine,
    desktop_lifecycle::{AccountResolution, map_desktop_runtime_err, validate_workspace_id},
    lifecycle::WorkspaceE2eeSlot,
};
use crate::e2ee::{ClientE2eeEngine, DesktopPersonalRead, DesktopPersonalState};
use crate::util::{decode_hex_32, random_uuid_v4};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::CustodyContainer;
use loro_e2ee::loro_e2ee_core::{
    DeviceId,
    protocol::ledger::{
        LedgerStateSnapshot,
        types::{DeviceKind, MembershipId},
    },
};
use serde_json::json;
use std::sync::{Arc, atomic::Ordering};

fn denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "e2ee_reader_unverified")
}

#[derive(PartialEq, Eq)]
enum Purpose {
    Open,
    Verify,
    Receive,
}

/// Receipt never borrows a reader from this or another window, and cannot
/// strand one if the RPC times out in the middle of an unlock or delivery.
struct ReceiptLease<'a> {
    engine: &'a LoroE2eeRuntimeEngine,
    workspace: &'a WorkspaceId,
    owner: String,
}

impl Drop for ReceiptLease<'_> {
    fn drop(&mut self) {
        self.engine
            .release_desktop_reader(self.workspace, &self.owner);
    }
}

impl LoroE2eeRuntimeEngine {
    pub(super) fn personal_membership(
        ledger: &LedgerStateSnapshot,
        device: &DeviceId,
        account: &str,
    ) -> PortResult<MembershipId> {
        let active = ledger.devices.get(device).ok_or_else(denied)?;
        let member = ledger
            .members
            .get(&active.membership_id)
            .ok_or_else(denied)?;
        if active.kind != DeviceKind::Personal
            || active.device_id != *device
            || member.user_id != Self::account_user_id_bytes(account)
        {
            return Err(denied());
        }
        Ok(active.membership_id)
    }

    pub(super) fn read_generation(&self, ws: &WorkspaceId) -> (u64, u64) {
        (
            self.logout_gen.load(Ordering::SeqCst),
            self.private_rings.lock().ws_gen(ws),
        )
    }

    pub(super) fn check_read_generation(
        &self,
        ws: &WorkspaceId,
        expected: (u64, u64),
    ) -> PortResult<()> {
        if self.logout_in_progress.load(Ordering::SeqCst) != 0
            || self.read_generation(ws) != expected
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) fn check_read_runtime(
        &self,
        ws: &WorkspaceId,
        generation: (u64, u64),
        expected: &Arc<loro_e2ee::E2eeRuntime>,
    ) -> PortResult<()> {
        self.check_read_generation(ws, generation)?;
        if !matches!(self.workspaces.read().get(ws),
            Some(WorkspaceE2eeSlot::Encrypted(slot)) if Arc::ptr_eq(&slot.runtime, expected))
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) fn personal_reader_current(
        &self,
        ws: &WorkspaceId,
        account: &str,
        owner: &str,
        generation: (u64, u64),
    ) -> bool {
        self.check_read_generation(ws, generation).is_ok()
            && self.is_workspace_unlocked(ws)
            && self
                .desktop_readers
                .read()
                .get(ws)
                .and_then(|entries| entries.get(owner))
                .and_then(|bound| bound.as_deref())
                == Some(account)
    }

    /// No runtime creation, native unwrap, device notes or network recovery.
    /// Read the same verified checkpoint that a subsequent open will require.
    pub(super) async fn retained_personal_state(
        &self,
        ws: &WorkspaceId,
        account: &str,
    ) -> PortResult<DesktopPersonalState> {
        use DesktopPersonalState::*;
        validate_workspace_id(&ws.0)?;
        let generation = self.read_generation(ws);
        let lock = self.desktop_workspace_lock(ws);
        let _guard = lock.lock().await;
        self.check_pin_isolation(ws, true)?;
        if account.trim().is_empty()
            || !matches!(self.resolve_account().await, AccountResolution::Confirmed(id) if id == account)
        {
            return Err(denied());
        }
        self.check_read_generation(ws, generation)?;
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) = self.pinned_mode(ws) else {
            return Ok(MissingBinding);
        };
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let Some(stored) = self
            .store
            .load(&self.custody_scope(gid))
            .await
            .map_err(|_| denied())?
        else {
            return Ok(MissingBinding);
        };
        if stored.custody_blob.is_empty() {
            return Ok(MissingBinding);
        }
        let container = CustodyContainer::decode(&stored.custody_blob).map_err(|_| denied())?;
        if container.user_id != Self::account_user_id_bytes(account) {
            return Ok(MissingBinding);
        }
        if container.wiped || stored.safety_flags.effective_wipe_reason().is_some() {
            return Ok(AccessLost);
        }
        if stored.upgrade_required || !stored.safety_flags.upgrade_halts.is_empty() {
            return Ok(UpgradeRequired);
        }
        let retained = self.load_retained_ledger_view(gid).await?.inspect_state();
        self.check_read_generation(ws, generation)?;
        if retained.genesis != gid
            || Self::personal_membership(&retained, &container.device_id, account)?
                != container.member_id
        {
            return Err(denied());
        }
        let rt = match self.workspaces.read().get(ws) {
            Some(WorkspaceE2eeSlot::Encrypted(slot)) => slot.runtime.clone(),
            _ => return Ok(Locked),
        };
        let status = rt
            .status_snapshot()
            .await
            .map_err(|err| map_desktop_runtime_err(&err))?;
        self.check_read_runtime(ws, generation, &rt)?;
        if status.pending_wipe.is_some() || status.wiped_reason.is_some() {
            return Ok(AccessLost);
        }
        if status.upgrade_required.is_some() {
            return Ok(UpgradeRequired);
        }
        if status.locked || !self.is_workspace_unlocked(ws) {
            return Ok(Locked);
        }
        if rt.device_id().await != Some(container.device_id)
            || self.local_data_incompatible(ws, &status)
        {
            return Err(denied());
        }
        self.check_read_runtime(ws, generation, &rt)?;
        Ok(if status.installed_epochs.contains(&retained.epoch) {
            Ready
        } else {
            KeysPending
        })
    }

    pub(super) async fn verified_personal_read(
        &self,
        ws: &WorkspaceId,
        account: &str,
        owner: &str,
        open: bool,
    ) -> PortResult<DesktopPersonalRead> {
        let purpose = if open { Purpose::Open } else { Purpose::Verify };
        self.personal_access(ws, account, owner, purpose)
            .await?
            .ok_or_else(denied)
    }

    pub(super) async fn receive_for_personal_device(
        &self,
        ws: &WorkspaceId,
        account: &str,
    ) -> PortResult<DesktopPersonalState> {
        let lease = ReceiptLease {
            engine: self,
            workspace: ws,
            owner: random_uuid_v4()?,
        };
        let access = self
            .personal_access(ws, account, &lease.owner, Purpose::Receive)
            .await?;
        Ok(if access.is_some() {
            DesktopPersonalState::Ready
        } else {
            DesktopPersonalState::KeysPending
        })
    }

    /// None means a verified, active personal device still lacks its current
    /// key. An ordinary reader cannot turn that state into a content lease.
    async fn personal_access(
        &self,
        ws: &WorkspaceId,
        account: &str,
        owner: &str,
        purpose: Purpose,
    ) -> PortResult<Option<DesktopPersonalRead>> {
        let generation = self.read_generation(ws);
        self.check_pin_isolation(ws, true)?;
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) = self.pinned_mode(ws) else {
            return Err(denied());
        };
        if account.trim().is_empty()
            || owner.is_empty()
            || !matches!(self.resolve_account().await, AccountResolution::Confirmed(id) if id == account)
        {
            return Err(denied());
        }
        self.check_read_generation(ws, generation)?;
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        if purpose != Purpose::Verify {
            let params = json!({
                "expectedAccountId":account, "readerOwner":owner, "observed":{"genesisHash":genesis_hash}
            });
            self.open_desktop_lease(ws, &params, Some(generation))
                .await?;
        }
        let lock = self.desktop_workspace_lock(ws);
        let _guard = lock.lock().await;
        let current = || {
            if self.personal_reader_current(ws, account, owner, generation)
                && matches!(self.pinned_mode(ws), Some(WorkspaceSecurityMode::Encrypted { genesis_hash: pin }) if pin == genesis_hash)
            {
                Ok(())
            } else {
                Err(denied())
            }
        };
        current()?;
        let rt = self
            .resolve_desktop_runtime_for_command(ws, Some(gid))
            .await?;
        let runtime_error = |error| {
            if matches!(error, loro_e2ee::RuntimeError::PendingWipe { .. }) {
                self.release_desktop_reader_lease(ws, None);
            }
            let mapped = map_desktop_runtime_err(&error);
            drop(self.handle_runtime_err(ws, error));
            mapped
        };
        let mut may_receive = purpose == Purpose::Receive;
        loop {
            current()?;
            let synced = rt.sync_ledger().await;
            // A late result, even a terminal one, cannot evict a replacement
            // runtime's readers after a workspace reset or account switch.
            self.check_read_runtime(ws, generation, &rt)?;
            let verified = synced.map_err(runtime_error)?;
            current()?;
            let device = rt.device_id().await.ok_or_else(denied)?;
            let membership = Self::personal_membership(&verified, &device, account)?;
            let status = rt
                .status_snapshot()
                .await
                .map_err(|err| map_desktop_runtime_err(&err))?;
            if verified.genesis != gid
                || status.locked
                || status.pending_wipe.is_some()
                || status.wiped_reason.is_some()
                || status.upgrade_required.is_some()
                || self.local_data_incompatible(ws, &status)
            {
                return Err(denied());
            }
            let retained = self.load_verified_ledger_view_for_desktop(ws, gid).await?;
            if retained.inspect_state() != verified
                || !matches!(self.resolve_account().await, AccountResolution::Confirmed(id) if id == account)
            {
                return Err(denied());
            }
            self.check_read_runtime(ws, generation, &rt)?;
            current()?;
            if status.installed_epochs.contains(&verified.epoch) {
                return Ok(Some(DesktopPersonalRead {
                    generation,
                    genesis: genesis_hash,
                    device: hex::encode(device),
                    membership: hex::encode(membership),
                    ledger_head: hex::encode(retained.head()),
                    machines: verified
                        .devices
                        .values()
                        .filter(|d| d.kind == DeviceKind::Machine && d.membership_id == membership)
                        .filter_map(|d| d.machine_id.clone())
                        .collect(),
                }));
            }
            if !may_receive {
                return Ok(None);
            }
            // Exactly one receipt attempt followed by a fresh ledger and
            // custody check. A receipt alone never confirms a usable key.
            may_receive = false;
            if verified.epoch == 0 {
                // Genesis has no staged publication. Only the original
                // device-addressed mailbox can carry this delivery.
                let received = rt.sync_envelopes().await;
                self.check_read_runtime(ws, generation, &rt)?;
                drop(received.map_err(runtime_error)?);
            } else {
                drop(Box::pin(self.receive_missing_epoch(ws, &rt, &verified)).await?);
            }
            self.check_read_runtime(ws, generation, &rt)?;
            if !matches!(self.resolve_account().await, AccountResolution::Confirmed(id) if id == account)
            {
                return Err(denied());
            }
            self.check_read_runtime(ws, generation, &rt)?;
        }
    }
}
