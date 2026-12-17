//! In-process declarative E2EE keyring synchronization over [`LoroEngineHub`].
//!
//! Aligns with the 2-method `KeyringSync` contract (`apply_state` + `clear_namespace`) and the
//! `NamespaceWiper` fail-closed wipe contract (`drop_namespace` / `drop_namespace_async`) without
//! adding a `loro-e2ee` crate dependency to `lody-engine`.

use crate::hub::{LoroEngineHub, WorkspaceE2eeLifecycleState, map_v2_err};
use lody_ports::{EpochKeyMaterial, PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

/// Local writer signing material applied by [`HubKeyringAdapter`].
#[derive(Clone)]
pub struct HubKeyringSigner {
    pub writer: String,
    pub device_id: [u8; 32],
    /// 32-byte Ed25519 seed for `content_version == 0`, or 48-byte raw P-384 scalar / PKCS#8 DER
    /// key for `content_version == 1`.
    pub signing_key: Vec<u8>,
}

impl fmt::Debug for HubKeyringSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HubKeyringSigner")
            .field("writer", &self.writer)
            .field("device_id_prefix", &hex::encode(&self.device_id[..4]))
            .field("signing_key", &"[REDACTED]")
            .finish()
    }
}

impl Drop for HubKeyringSigner {
    fn drop(&mut self) {
        self.signing_key.fill(0);
    }
}

/// Declarative idempotent namespace keyring snapshot consumed by [`HubKeyringAdapter`].
#[derive(Clone)]
pub struct HubKeyringState {
    pub genesis: [u8; 32],
    pub content_version: u8,
    /// Admitted Ed25519 writer verifying keys (`content_version == 0`).
    pub admitted_writers: BTreeSet<[u8; 32]>,
    /// Admitted P-384 device public keys (`content_version == 1`).
    pub admitted_devices: Vec<([u8; 32], [u8; 97])>,
    /// Installed `(epoch, 32-byte epoch_key)` pairs.
    pub epoch_keys: Vec<(u32, [u8; 32])>,
    /// Active sealing epoch (`None` uses the highest installed epoch unless `sealing_held`).
    pub seal_epoch: Option<u32>,
    /// Optional local writer signing material (`None` when read-only, halted, or locked).
    pub local_signer: Option<HubKeyringSigner>,
    /// Red Line 2 / 3: hold outbound sealing while keeping inbound reads operational.
    pub sealing_held: bool,
    /// Red Line 3 / 5: physically halt inbound pulls and content opens.
    pub receiving_held: bool,
}

impl fmt::Debug for HubKeyringState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let epochs: Vec<u32> = self.epoch_keys.iter().map(|(ep, _)| *ep).collect();
        f.debug_struct("HubKeyringState")
            .field("genesis_hex", &hex::encode(self.genesis))
            .field("content_version", &self.content_version)
            .field("admitted_writers_len", &self.admitted_writers.len())
            .field("admitted_devices_len", &self.admitted_devices.len())
            .field("epochs", &epochs)
            .field("seal_epoch", &self.seal_epoch)
            .field("local_signer", &self.local_signer)
            .field("sealing_held", &self.sealing_held)
            .field("receiving_held", &self.receiving_held)
            .finish()
    }
}

impl Drop for HubKeyringState {
    fn drop(&mut self) {
        for (_, key) in &mut self.epoch_keys {
            key.fill(0);
        }
    }
}

/// In-process declarative keyring synchronization adapter backed by [`LoroEngineHub`].
#[derive(Clone)]
pub struct HubKeyringAdapter {
    hub: Arc<LoroEngineHub>,
    last_applied: Arc<Mutex<BTreeMap<WorkspaceId, HubKeyringState>>>,
    op_lock: Arc<Mutex<()>>,
}

impl fmt::Debug for HubKeyringAdapter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let cached = self.last_applied.lock().len();
        f.debug_struct("HubKeyringAdapter")
            .field("cached_namespaces", &cached)
            .finish()
    }
}

impl HubKeyringAdapter {
    #[must_use]
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            hub,
            last_applied: Arc::new(Mutex::new(BTreeMap::new())),
            op_lock: Arc::new(Mutex::new(())),
        }
    }

    #[must_use]
    pub fn hub(&self) -> &Arc<LoroEngineHub> {
        &self.hub
    }

    #[must_use]
    pub fn has_cached_namespace(&self, workspace_id: &WorkspaceId) -> bool {
        self.last_applied.lock().contains_key(workspace_id)
    }

    #[must_use]
    pub fn lifecycle_state(&self, workspace_id: &WorkspaceId) -> WorkspaceE2eeLifecycleState {
        self.hub.workspace_e2ee_lifecycle_state(workspace_id)
    }

    /// Idempotently applies `state` to `workspace_id` while enforcing all 5 E2EE red lines:
    /// - Refuses genesis conflicts fail-closed (`Forbidden`).
    /// - Activates `receive_holds` before key/device eviction or empty-key halts (Red Line 3).
    /// - Applies `seal_epoch` and `sealing_held` before releasing `receive_holds` (Red Line 2).
    /// - Only releases `receive_holds` when `!state.receiving_held` after all keys and writers
    ///   are installed.
    pub fn apply_state(
        &self,
        workspace_id: &WorkspaceId,
        state: &HubKeyringState,
    ) -> PortResult<()> {
        validate_desired_state(state)?;
        let _op = self.op_lock.lock();

        if let Some(existing) = self.hub.workspace_e2ee_state(workspace_id)
            && existing.genesis != state.genesis
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "conflicting workspace genesis hash",
            ));
        }

        let prev_state = self.last_applied.lock().get(workspace_id).cloned();
        let keys_evicted = (state.receiving_held && state.epoch_keys.is_empty())
            || prev_state.as_ref().is_some_and(|prev| {
                prev.content_version != state.content_version
                    || prev
                        .epoch_keys
                        .iter()
                        .any(|(ep, _)| !state.epoch_keys.iter().any(|(s_ep, _)| s_ep == ep))
                    || prev.admitted_devices.iter().any(|(dev, _)| {
                        !state.admitted_devices.iter().any(|(s_dev, _)| s_dev == dev)
                    })
                    || (prev.seal_epoch.is_some() && state.seal_epoch.is_none())
            });

        let need_hold = state.receiving_held || keys_evicted;
        if need_hold {
            self.hub.set_workspace_receive_hold(workspace_id, true)?;
        }

        if keys_evicted {
            self.hub
                .clear_workspace_keyring_under_hold(workspace_id, true)?;
        }

        let installed_epochs: BTreeSet<u32> = state.epoch_keys.iter().map(|(ep, _)| *ep).collect();
        match state.content_version {
            0 => self.apply_v0_identity_and_writers(
                workspace_id,
                state,
                prev_state.as_ref(),
                keys_evicted,
                &installed_epochs,
            )?,
            1 => self.apply_v1_identity_and_devices(
                workspace_id,
                state,
                prev_state.as_ref(),
                keys_evicted,
                &installed_epochs,
            )?,
            other => {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    format!("unsupported content_version {other}"),
                ));
            }
        }

        if !state.epoch_keys.is_empty() {
            let materials: Vec<EpochKeyMaterial> = state
                .epoch_keys
                .iter()
                .map(|(epoch, key)| EpochKeyMaterial {
                    epoch: u64::from(*epoch),
                    key_bytes: key.to_vec(),
                })
                .collect();
            self.hub.install_epoch_keys(workspace_id, &materials)?;
        }

        self.hub
            .set_workspace_sealing_state(workspace_id, state.seal_epoch, state.sealing_held)?;

        if !state.receiving_held {
            self.hub.set_workspace_receive_hold(workspace_id, false)?;
        }

        self.last_applied
            .lock()
            .insert(workspace_id.clone(), state.clone());
        Ok(())
    }

    /// Clears all in-memory keyring secrets for `workspace_id` while retaining the encrypted
    /// workspace pin until [`Self::drop_namespace`] completes (Red Line 5).
    pub fn clear_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let _op = self.op_lock.lock();
        self.last_applied.lock().remove(workspace_id);
        self.hub.clear_workspace_keyring_memory(workspace_id);
        Ok(())
    }

    /// Fail-closed namespace wipe (Red Line 5): clears in-memory keyring state, then drops the
    /// durable namespace and propagates any `DropNamespace` error.
    pub fn drop_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let _op = self.op_lock.lock();
        self.last_applied.lock().remove(workspace_id);
        self.hub.drop_workspace_fail_closed(workspace_id)
    }

    /// Async counterpart to [`Self::drop_namespace`] for `NamespaceWiper` bridges.
    pub async fn drop_namespace_async(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        {
            let _op = self.op_lock.lock();
            self.last_applied.lock().remove(workspace_id);
        }
        self.hub
            .drop_workspace_fail_closed_async(workspace_id)
            .await
    }

    fn apply_v0_identity_and_writers(
        &self,
        workspace_id: &WorkspaceId,
        state: &HubKeyringState,
        prev_state: Option<&HubKeyringState>,
        was_evicted: bool,
        installed_epochs: &BTreeSet<u32>,
    ) -> PortResult<()> {
        let keyring = self.hub.keyring();
        let mut named_writers = BTreeSet::new();

        if !was_evicted
            && let Some(prev) = prev_state
            && let Some(old_signer) = &prev.local_signer
        {
            let signer_changed_or_removed = match &state.local_signer {
                None => true,
                Some(new_signer) => new_signer.writer != old_signer.writer,
            };
            if signer_changed_or_removed && keyring.has_namespace(&workspace_id.0) {
                let writer_opt =
                    (!old_signer.writer.trim().is_empty()).then_some(old_signer.writer.as_str());
                keyring
                    .remove_writer_signer(&workspace_id.0, writer_opt)
                    .map_err(map_v2_err)?;
            }
        }

        let signing_pubkey = if let Some(signer) = &state.local_signer {
            let seed: [u8; 32] = signer.signing_key.as_slice().try_into().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "content-v0 signer seed must be 32 bytes",
                )
            })?;
            if signer.writer.trim().is_empty() {
                keyring
                    .configure_namespace(&workspace_id.0, state.genesis, Some(seed))
                    .map_err(map_v2_err)?
                    .unwrap_or([0u8; 32])
            } else {
                keyring
                    .configure_namespace(&workspace_id.0, state.genesis, None)
                    .map_err(map_v2_err)
                    .map(|_| ())?;
                named_writers.insert(signer.writer.clone());
                keyring
                    .configure_writer_signer(&workspace_id.0, &signer.writer, seed)
                    .map_err(map_v2_err)?
            }
        } else {
            keyring
                .configure_namespace(&workspace_id.0, state.genesis, None)
                .map_err(map_v2_err)
                .map(|_| ())?;
            [0u8; 32]
        };

        let mut seeded_admitted = self
            .hub
            .workspace_e2ee_state(workspace_id)
            .map(|st| st.admitted_pubkeys)
            .unwrap_or_default();
        if state.local_signer.is_some() {
            seeded_admitted.insert(signing_pubkey);
        }

        let mut desired_writers = state.admitted_writers.clone();
        let implicit_single_writer = state.admitted_writers.is_empty()
            && prev_state.is_none_or(|p| p.admitted_writers.is_empty());
        if implicit_single_writer && state.local_signer.is_some() {
            desired_writers.insert(signing_pubkey);
        }

        self.hub.record_declarative_keyring_v0(
            workspace_id,
            state.genesis,
            signing_pubkey,
            seeded_admitted,
            named_writers,
            installed_epochs.clone(),
        );
        self.hub
            .sync_workspace_admitted_writers(workspace_id, desired_writers)
    }

    fn apply_v1_identity_and_devices(
        &self,
        workspace_id: &WorkspaceId,
        state: &HubKeyringState,
        prev_state: Option<&HubKeyringState>,
        was_evicted: bool,
        installed_epochs: &BTreeSet<u32>,
    ) -> PortResult<()> {
        let keyring = self.hub.keyring();
        keyring
            .configure_namespace_v1(&workspace_id.0, state.genesis)
            .map_err(map_v2_err)?;

        if !was_evicted
            && let Some(prev) = prev_state
            && let Some(old_signer) = &prev.local_signer
        {
            let signer_changed_or_removed = match &state.local_signer {
                None => true,
                Some(new_signer) => new_signer.writer != old_signer.writer,
            };
            if signer_changed_or_removed {
                let writer_opt =
                    (!old_signer.writer.trim().is_empty()).then_some(old_signer.writer.as_str());
                keyring
                    .remove_writer_signer(&workspace_id.0, writer_opt)
                    .map_err(map_v2_err)?;
            }
        }

        let mut admitted_ids: BTreeSet<[u8; 32]> = BTreeSet::new();
        for (device_id, public_key) in &state.admitted_devices {
            keyring
                .admit_device_pubkey(&workspace_id.0, *device_id, *public_key)
                .map_err(map_v2_err)?;
            admitted_ids.insert(*device_id);
        }

        let mut named_writers = BTreeSet::new();
        let signing_pubkey = if let Some(signer) = &state.local_signer {
            let p384_pk = keyring
                .configure_writer_device_signer(
                    &workspace_id.0,
                    &signer.writer,
                    signer.device_id,
                    &signer.signing_key,
                )
                .map_err(map_v2_err)?;
            named_writers.insert(signer.writer.clone());
            admitted_ids.insert(signer.device_id);
            let digest = Sha256::digest(p384_pk);
            let mut out = [0u8; 32];
            out.copy_from_slice(&digest[..32]);
            out
        } else {
            [0u8; 32]
        };

        self.hub.record_declarative_keyring_v1(
            workspace_id,
            state.genesis,
            signing_pubkey,
            admitted_ids.len(),
            named_writers,
            installed_epochs.clone(),
        );
        Ok(())
    }
}

fn validate_desired_state(state: &HubKeyringState) -> PortResult<()> {
    match state.content_version {
        0 => {
            if let Some(signer) = &state.local_signer
                && signer.signing_key.len() != 32
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "content-v0 signer seed must be 32 bytes",
                ));
            }
        }
        1 => {
            if let Some(signer) = &state.local_signer
                && signer.writer.trim().is_empty()
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "content-v1 local signer requires a non-empty writer name",
                ));
            }
        }
        other => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unsupported content_version {other}"),
            ));
        }
    }

    if let Some(seal_epoch) = state.seal_epoch
        && !state.epoch_keys.iter().any(|(ep, _)| *ep == seal_epoch)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("seal_epoch {seal_epoch} is not present in epoch_keys"),
        ));
    }

    Ok(())
}
