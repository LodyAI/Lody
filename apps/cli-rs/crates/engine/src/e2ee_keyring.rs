//! In-process declarative E2EE keyring synchronization over [`LoroEngineHub`].
//!
//! Aligns with the 2-method `KeyringSync` contract (`apply_state` + `clear_namespace`) and the
//! `NamespaceWiper` fail-closed wipe contract (`drop_namespace` / `drop_namespace_async`) without
//! adding a `loro-e2ee` crate dependency to `lody-engine`.

use crate::hub::{LoroEngineHub, WorkspaceE2eeLifecycleState, map_v2_err};
use crate::workspace_bundle::open_flock_from_bytes;
use lody_ports::{EpochKeyMaterial, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{ClientRequest, EncryptionPolicy, RepoError, RoomKey};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;
use zeroize::Zeroizing;

/// Logical owner contributing keyring material to a shared [`LoroEngineHub`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum KeyringOwner {
    Personal,
    Machine,
}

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

#[derive(Clone)]
struct MergedKeyringState {
    genesis: [u8; 32],
    content_version: u8,
    admitted_writers: BTreeSet<[u8; 32]>,
    admitted_devices: BTreeMap<[u8; 32], [u8; 97]>,
    epoch_keys: BTreeMap<u32, [u8; 32]>,
    seal_epoch: Option<u32>,
    /// Active local signers keyed by writer name (`""` for unnamed content-v0 signer).
    local_signers: BTreeMap<String, HubKeyringSigner>,
    /// Named writers whose owner currently holds sealing while another owner may still seal.
    held_writers: BTreeSet<String>,
    sealing_held: bool,
    receiving_held: bool,
}

impl Drop for MergedKeyringState {
    fn drop(&mut self) {
        for key in self.epoch_keys.values_mut() {
            key.fill(0);
        }
    }
}

#[derive(Default)]
pub(crate) struct WorkspaceKeyringOwners {
    owners: BTreeMap<KeyringOwner, HubKeyringState>,
    last_merged: Option<MergedKeyringState>,
    machine_room_encrypted: bool,
}

impl WorkspaceKeyringOwners {
    /// The merged namespace may also contain a personal signer.
    pub(crate) fn machine_device_id(&self) -> Option<[u8; 32]> {
        let machine = self.owners.get(&KeyringOwner::Machine)?;
        Some(machine.local_signer.as_ref()?.device_id)
    }

    pub(crate) fn owners(&self) -> Vec<KeyringOwner> {
        self.owners.keys().copied().collect()
    }

    /// The genesis and one epoch key of a content-v1 workspace. `None` picks the sealing epoch.
    pub(crate) fn content_v1_key(
        &self,
        epoch: Option<u32>,
    ) -> Option<([u8; 32], u32, Zeroizing<[u8; 32]>)> {
        let merged = self
            .last_merged
            .as_ref()
            .filter(|m| m.content_version == 1)?;
        let newest = || merged.epoch_keys.last_key_value().map(|(epoch, _)| *epoch);
        let epoch = epoch.or(merged.seal_epoch).or_else(newest)?;
        let key = merged.epoch_keys.get(&epoch)?;
        Some((merged.genesis, epoch, Zeroizing::new(*key)))
    }
}

/// In-process declarative keyring synchronization adapter backed by [`LoroEngineHub`].
///
/// Tracks per-owner snapshots (`Personal` and `Machine`) on the shared [`LoroEngineHub`] and
/// installs their merged union so both signers can read and write side by side.
#[derive(Clone)]
pub struct HubKeyringAdapter {
    hub: Arc<LoroEngineHub>,
    owner: KeyringOwner,
}

impl fmt::Debug for HubKeyringAdapter {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let cached = self.hub.keyring_owners.lock().len();
        f.debug_struct("HubKeyringAdapter")
            .field("owner", &self.owner)
            .field("cached_namespaces", &cached)
            .finish()
    }
}

impl HubKeyringAdapter {
    #[must_use]
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self::for_owner(hub, KeyringOwner::Machine)
    }

    #[must_use]
    pub fn for_owner(hub: Arc<LoroEngineHub>, owner: KeyringOwner) -> Self {
        Self { hub, owner }
    }

    #[must_use]
    pub fn owner(&self) -> KeyringOwner {
        self.owner
    }

    #[must_use]
    pub fn hub(&self) -> &Arc<LoroEngineHub> {
        &self.hub
    }

    #[must_use]
    pub fn has_cached_namespace(&self, workspace_id: &WorkspaceId) -> bool {
        self.hub
            .keyring_owners
            .lock()
            .get(workspace_id)
            .is_some_and(|entry| !entry.owners.is_empty())
    }

    #[must_use]
    pub fn lifecycle_state(&self, workspace_id: &WorkspaceId) -> WorkspaceE2eeLifecycleState {
        self.hub.workspace_e2ee_lifecycle_state(workspace_id)
    }

    /// Idempotently applies `state` for this adapter's [`KeyringOwner`] to `workspace_id`,
    /// merging with any other owner installed on the shared hub while enforcing all 5 E2EE red
    /// lines:
    /// - Refuses genesis conflicts fail-closed (`Forbidden`).
    /// - Activates `receive_holds` before key/device eviction or empty-key halts (Red Line 3).
    /// - Applies `seal_epoch` and `sealing_held` before releasing `receive_holds` (Red Line 2).
    /// - Only releases `receive_holds` when at least one owner may receive, after all keys and
    ///   writers are installed.
    pub fn apply_state(
        &self,
        workspace_id: &WorkspaceId,
        state: &HubKeyringState,
    ) -> PortResult<()> {
        self.apply_state_for_owner(self.owner, workspace_id, state)
    }

    /// Applies `state` for an explicit `owner` on `workspace_id` and installs the merged result.
    pub fn apply_state_for_owner(
        &self,
        owner: KeyringOwner,
        workspace_id: &WorkspaceId,
        state: &HubKeyringState,
    ) -> PortResult<()> {
        validate_desired_state(state)?;
        let _op = self.hub.keyring_op_lock.lock();

        if let Some(existing) = self.hub.workspace_e2ee_state(workspace_id)
            && existing.genesis != state.genesis
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "conflicting workspace genesis hash",
            ));
        }

        let (mut next_owners, prev_merged, mut machine_room_encrypted) = {
            let guard = self.hub.keyring_owners.lock();
            match guard.get(workspace_id) {
                Some(entry) => (
                    entry.owners.clone(),
                    entry.last_merged.clone(),
                    entry.machine_room_encrypted,
                ),
                None => (BTreeMap::new(), None, false),
            }
        };
        // Personal pairing can publish a held state before the first usable key.
        // Only a verified writable epoch permits retiring a pre-pairing restore.
        let ready = |s: &HubKeyringState| {
            s.content_version == 1
                && !s.receiving_held
                && !s.sealing_held
                && s.seal_epoch.is_some()
                && s.local_signer.as_ref().is_some_and(|signer| {
                    s.admitted_devices
                        .iter()
                        .any(|(id, _)| *id == signer.device_id)
                })
        };
        let first_unlock = owner == KeyringOwner::Personal
            && ready(state)
            && !next_owners.contains_key(&KeyringOwner::Machine)
            && !next_owners.get(&owner).is_some_and(ready);
        next_owners.insert(owner, state.clone());
        let merged = merge_owner_states(&next_owners)?;

        self.install_merged_state(workspace_id, &merged, prev_merged.as_ref(), first_unlock)?;
        // During an UpgradeRequired halt (`receiving_held == true`), defer opening the namespace
        // database until receiving resumes so a sealed schema_version = 2 file is not mutated or
        // rejected before the halt clears.
        if !merged.receiving_held && !machine_room_encrypted {
            self.encrypt_machine_room(workspace_id)?;
            machine_room_encrypted = true;
        }

        self.hub.keyring_owners.lock().insert(
            workspace_id.clone(),
            WorkspaceKeyringOwners {
                owners: next_owners,
                last_merged: Some(merged),
                machine_room_encrypted,
            },
        );
        Ok(())
    }

    /// Clears this adapter's [`KeyringOwner`] from `workspace_id`, leaving any other owner's
    /// verified keys, admitted devices, and signer intact. When no owner remains, clears all
    /// in-memory keyring secrets while retaining the encrypted workspace pin until
    /// [`Self::drop_namespace`] completes (Red Line 5).
    pub fn clear_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.clear_namespace_for_owner(self.owner, workspace_id)
    }

    /// Clears an explicit `owner` from `workspace_id` and re-applies any remaining owner.
    pub fn clear_namespace_for_owner(
        &self,
        owner: KeyringOwner,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        let _op = self.hub.keyring_op_lock.lock();
        let (mut next_owners, prev_merged, machine_room_encrypted) = {
            let guard = self.hub.keyring_owners.lock();
            match guard.get(workspace_id) {
                Some(entry) => (
                    entry.owners.clone(),
                    entry.last_merged.clone(),
                    entry.machine_room_encrypted,
                ),
                None => {
                    drop(guard);
                    self.hub.clear_workspace_keyring_memory(workspace_id);
                    return Ok(());
                }
            }
        };
        next_owners.remove(&owner);

        if next_owners.is_empty() {
            self.hub.keyring_owners.lock().remove(workspace_id);
            self.hub.clear_workspace_keyring_memory(workspace_id);
            return Ok(());
        }

        let merged = merge_owner_states(&next_owners)?;
        self.install_merged_state(workspace_id, &merged, prev_merged.as_ref(), false)?;

        self.hub.keyring_owners.lock().insert(
            workspace_id.clone(),
            WorkspaceKeyringOwners {
                owners: next_owners,
                last_merged: Some(merged),
                machine_room_encrypted,
            },
        );
        Ok(())
    }

    /// Fail-closed namespace wipe (Red Line 5): clears this owner's in-memory keyring state,
    /// then drops the durable namespace and propagates any `DropNamespace` error. The owners
    /// share one copy of the data, so it stays until the last of them leaves.
    pub fn drop_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.clear_namespace(workspace_id)?;
        if self.has_cached_namespace(workspace_id) {
            return Ok(());
        }
        self.hub.drop_workspace_fail_closed(workspace_id)
    }

    /// Async counterpart to [`Self::drop_namespace`] for `NamespaceWiper` bridges.
    pub async fn drop_namespace_async(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.clear_namespace(workspace_id)?;
        if self.has_cached_namespace(workspace_id) {
            return Ok(());
        }
        self.hub
            .drop_workspace_fail_closed_async(workspace_id)
            .await
    }

    /// Older daemons created this machine's Flock room before they had the workspace's keys, so
    /// the engine holds it as plaintext, and one such room keeps the whole workspace from syncing.
    fn encrypt_machine_room(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let machine_id = &self.hub.machine_id().0;
        let room = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        let created = self.hub.engine().execute(ClientRequest::CreateRoom {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            encryption: EncryptionPolicy::Encrypted,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        });
        match created {
            Ok(_) => Ok(()),
            Err(RepoError::EncryptionPolicyMismatch(_)) => {
                let bytes = self.hub.export_flock_bytes_or_empty(workspace_id, &room)?;
                let mut rows = open_flock_from_bytes(Some(&bytes), machine_id)?;
                let rows = rows.export_json(None, None, None);
                self.hub.delete_room(workspace_id, &room)?;
                self.hub
                    .import_flock_bundle_into_engine(workspace_id, &room, rows)
            }
            Err(err) => Err(map_v2_err(err)),
        }
    }

    fn install_merged_state(
        &self,
        workspace_id: &WorkspaceId,
        merged: &MergedKeyringState,
        prev_merged: Option<&MergedKeyringState>,
        first_personal_unlock: bool,
    ) -> PortResult<()> {
        let keys_evicted = (merged.receiving_held && merged.epoch_keys.is_empty())
            || prev_merged.is_some_and(|prev| {
                prev.content_version != merged.content_version
                    || prev
                        .epoch_keys
                        .keys()
                        .any(|ep| !merged.epoch_keys.contains_key(ep))
                    || prev
                        .admitted_devices
                        .keys()
                        .any(|dev| !merged.admitted_devices.contains_key(dev))
                    || (prev.seal_epoch.is_some() && merged.seal_epoch.is_none())
            });

        let need_hold = merged.receiving_held || keys_evicted;
        if need_hold {
            self.hub.set_workspace_receive_hold(workspace_id, true)?;
        }

        if keys_evicted {
            self.hub
                .clear_workspace_keyring_under_hold(workspace_id, true)?;
        }

        let installed_epochs: BTreeSet<u32> = merged.epoch_keys.keys().copied().collect();
        match merged.content_version {
            0 => self.apply_v0_identity_and_writers(
                workspace_id,
                merged,
                prev_merged,
                keys_evicted,
                &installed_epochs,
            )?,
            1 => self.apply_v1_identity_and_devices(
                workspace_id,
                merged,
                prev_merged,
                keys_evicted,
                &installed_epochs,
                first_personal_unlock,
            )?,
            other => {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    format!("unsupported content_version {other}"),
                ));
            }
        }

        if !merged.epoch_keys.is_empty() {
            let materials: Vec<EpochKeyMaterial> = merged
                .epoch_keys
                .iter()
                .map(|(epoch, key)| EpochKeyMaterial {
                    epoch: u64::from(*epoch),
                    key_bytes: key.to_vec(),
                })
                .collect();
            self.hub.install_epoch_keys(workspace_id, &materials)?;
        }

        self.hub.set_workspace_sealing_state_with_writer_holds(
            workspace_id,
            merged.seal_epoch,
            merged.sealing_held,
            &merged.held_writers,
        )?;

        if !merged.receiving_held {
            self.hub.set_workspace_receive_hold(workspace_id, false)?;
        }

        Ok(())
    }

    fn apply_v0_identity_and_writers(
        &self,
        workspace_id: &WorkspaceId,
        merged: &MergedKeyringState,
        prev_merged: Option<&MergedKeyringState>,
        was_evicted: bool,
        installed_epochs: &BTreeSet<u32>,
    ) -> PortResult<()> {
        let keyring = self.hub.keyring();
        let mut named_writers = BTreeSet::new();

        if !was_evicted
            && let Some(prev) = prev_merged
            && keyring.has_namespace(&workspace_id.0)
        {
            for old_writer in prev.local_signers.keys() {
                if !merged.local_signers.contains_key(old_writer) {
                    let writer_opt = (!old_writer.trim().is_empty()).then_some(old_writer.as_str());
                    keyring
                        .remove_writer_signer(&workspace_id.0, writer_opt)
                        .map_err(map_v2_err)?;
                }
            }
        }

        let mut signing_pubkey = [0u8; 32];
        let mut configured_pubkeys = BTreeSet::new();
        if let Some(unnamed) = merged.local_signers.get("") {
            let seed: [u8; 32] = unnamed.signing_key.as_slice().try_into().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "content-v0 signer seed must be 32 bytes",
                )
            })?;
            signing_pubkey = keyring
                .configure_namespace(&workspace_id.0, merged.genesis, Some(seed))
                .map_err(map_v2_err)?
                .unwrap_or([0u8; 32]);
            configured_pubkeys.insert(signing_pubkey);
        } else {
            keyring
                .configure_namespace(&workspace_id.0, merged.genesis, None)
                .map_err(map_v2_err)
                .map(|_| ())?;
        }

        for (writer, signer) in &merged.local_signers {
            if writer.trim().is_empty() {
                continue;
            }
            let seed: [u8; 32] = signer.signing_key.as_slice().try_into().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "content-v0 signer seed must be 32 bytes",
                )
            })?;
            let pk = keyring
                .configure_writer_signer(&workspace_id.0, writer, seed)
                .map_err(map_v2_err)?;
            named_writers.insert(writer.clone());
            configured_pubkeys.insert(pk);
            if signing_pubkey == [0u8; 32] {
                signing_pubkey = pk;
            }
        }

        let mut seeded_admitted = self
            .hub
            .workspace_e2ee_state(workspace_id)
            .map(|st| st.admitted_pubkeys)
            .unwrap_or_default();
        seeded_admitted.extend(configured_pubkeys.iter().copied());

        let mut desired_writers = merged.admitted_writers.clone();
        let implicit_single_writer = merged.admitted_writers.is_empty()
            && prev_merged.is_none_or(|p| p.admitted_writers.is_empty());
        if implicit_single_writer {
            desired_writers.extend(configured_pubkeys.iter().copied());
        }

        self.hub.record_declarative_keyring_v0(
            workspace_id,
            merged.genesis,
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
        merged: &MergedKeyringState,
        prev_merged: Option<&MergedKeyringState>,
        was_evicted: bool,
        installed_epochs: &BTreeSet<u32>,
        first_personal_unlock: bool,
    ) -> PortResult<()> {
        let keyring = self.hub.keyring();
        keyring
            .configure_namespace_v1(&workspace_id.0, merged.genesis)
            .map_err(map_v2_err)?;

        if !was_evicted && let Some(prev) = prev_merged {
            for old_writer in prev.local_signers.keys() {
                if !merged.local_signers.contains_key(old_writer) {
                    let writer_opt = (!old_writer.trim().is_empty()).then_some(old_writer.as_str());
                    keyring
                        .remove_writer_signer(&workspace_id.0, writer_opt)
                        .map_err(map_v2_err)?;
                }
            }
        }

        let mut admitted_ids: BTreeSet<[u8; 32]> = BTreeSet::new();
        for (device_id, public_key) in &merged.admitted_devices {
            keyring
                .admit_device_pubkey(&workspace_id.0, *device_id, *public_key)
                .map_err(map_v2_err)?;
            admitted_ids.insert(*device_id);
        }

        let mut named_writers = BTreeSet::new();
        let mut signing_pubkey = [0u8; 32];
        for (writer, signer) in &merged.local_signers {
            let p384_pk = keyring
                .configure_writer_device_signer(
                    &workspace_id.0,
                    writer,
                    signer.device_id,
                    &signer.signing_key,
                )
                .map_err(map_v2_err)?;
            named_writers.insert(writer.clone());
            admitted_ids.insert(signer.device_id);
            if signing_pubkey == [0u8; 32] {
                let digest = Sha256::digest(p384_pk);
                signing_pubkey.copy_from_slice(&digest[..32]);
            }
        }

        // The signer now matches its admitted public key. Finish recovery before
        // publishing the new workspace state or installing its epoch keys.
        if first_personal_unlock {
            self.hub.recover_pre_pairing_restore(workspace_id)?;
        }
        self.hub.record_declarative_keyring_v1(
            workspace_id,
            merged.genesis,
            signing_pubkey,
            admitted_ids.len(),
            named_writers,
            installed_epochs.clone(),
        );
        Ok(())
    }
}

fn merge_owner_states(
    owners: &BTreeMap<KeyringOwner, HubKeyringState>,
) -> PortResult<MergedKeyringState> {
    let first = owners.values().next().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            "cannot merge empty keyring owner set",
        )
    })?;
    let genesis = first.genesis;
    let content_version = first.content_version;

    let mut admitted_writers = BTreeSet::new();
    let mut admitted_devices: BTreeMap<[u8; 32], [u8; 97]> = BTreeMap::new();
    let mut epoch_keys: BTreeMap<u32, [u8; 32]> = BTreeMap::new();
    let mut local_signers: BTreeMap<String, HubKeyringSigner> = BTreeMap::new();
    let mut held_writers = BTreeSet::new();

    for owner_state in owners.values() {
        if owner_state.genesis != genesis {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "conflicting workspace genesis hash",
            ));
        }
        if owner_state.content_version != content_version {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "conflicting workspace content_version",
            ));
        }

        admitted_writers.extend(owner_state.admitted_writers.iter().copied());

        for (device_id, public_key) in &owner_state.admitted_devices {
            if let Some(existing) = admitted_devices.get(device_id)
                && existing != public_key
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "conflicting admitted device public key",
                ));
            }
            admitted_devices.insert(*device_id, *public_key);
        }

        for (epoch, key) in &owner_state.epoch_keys {
            if let Some(existing) = epoch_keys.get(epoch)
                && existing != key
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "conflicting epoch key material",
                ));
            }
            epoch_keys.insert(*epoch, *key);
        }

        if let Some(signer) = &owner_state.local_signer {
            let key = if signer.writer.trim().is_empty() {
                String::new()
            } else {
                signer.writer.clone()
            };
            if let Some(existing) = local_signers.get(&key)
                && (existing.device_id != signer.device_id
                    || existing.signing_key != signer.signing_key)
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("conflicting local signer for writer '{key}'"),
                ));
            }
            local_signers.insert(key.clone(), signer.clone());
            if owner_state.sealing_held && !key.is_empty() {
                held_writers.insert(key);
            }
        }
    }

    // Receiving stays held only when no owner may receive, and namespace sealing stays held only
    // when no owner may seal; a held owner still has its own writer held in `held_writers` (or its
    // signer removed when revoked/locked) so the other owner keeps reading and sealing.
    let receiving_held = owners.values().all(|o| o.receiving_held);
    let sealing_held = owners.values().all(|o| o.sealing_held);
    let seal_epoch = owners
        .values()
        .filter(|o| !o.sealing_held)
        .filter_map(|o| o.seal_epoch)
        .max()
        .or_else(|| owners.values().filter_map(|o| o.seal_epoch).max());

    Ok(MergedKeyringState {
        genesis,
        content_version,
        admitted_writers,
        admitted_devices,
        epoch_keys,
        seal_epoch,
        local_signers,
        held_writers,
        sealing_held,
        receiving_held,
    })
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
