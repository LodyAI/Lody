//! Restart recovery, legacy TS layout fail-closed gating, and narrow
//! key / policy accessors for [`E2eeMachineLifecycleController`].

use super::store::{
    FileE2eeStore, PENDING_WIPE_FILE, RUNTIME_STATE_FILE, atomic_write_private_file,
    ensure_private_dir, map_io_err, random_32, sha256_hex,
};
use super::{
    ACTIVATION_FILE, CONTROLLER_INDEX_FILE, CUSTODY_SUBDIR_NAME, ControllerIndexDisk,
    E2EE_DIR_NAME, E2eeMachineLifecycleController, IncompatibleWorkspaceRecord, ManagedWorkspace,
    MembershipId, PREPARED_DIR_NAME, PairingProof, PersistedWorkspaceIndexEntry,
    VerifiedWorkspaceLedgerSnapshot, derive_mount_state_from_snapshot, open_device_credential,
    open_device_secrets, open_installed_epoch, wipe_reason_to_str,
};
use crate::cloud_link::SecretString;
use crate::e2ee_machine_backend::{E2eeDeviceAccessArgs, MachineSharingReadResult};
use crate::e2ee_mount_fsm::E2eeWorkspaceMountState;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::e2ee::encrypted_attachment::{
    AttachmentContext, EncryptedAttachmentKind, EncryptedAttachmentManifest,
};
use lody_core::e2ee::machine_custody::{MachineKekCustody, WrappedKekBlob as CoreWrappedKekBlob};
use lody_core::e2ee::private_session::{BRANCH_ENVELOPE_BYTES, MachineBranch, PairScope};
use lody_core::e2ee::retained_binding::{
    RetainedModeVerdict, classify_retained_e2ee_mode, identity_directory, remote_bootstrap_path,
};
use lody_core::{
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4, RpcSecretPublicKeyV2,
    RpcSecretRecipientV2,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_telemetry::ResultObserveExt as _;
use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind;
use loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerView;
use loro_e2ee::loro_e2ee_core::{DeviceId, ProtocolProfile};
use loro_e2ee::{
    CoreLedgerVerifier, CustodyContainer, CustodyScope, E2eeStore as _, LedgerCheckpointPayload,
    LedgerVerifier as _, RuntimeError, custody_kek_aad, from_hex, to_lower_hex,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use zeroize::Zeroizing;

impl E2eeMachineLifecycleController {
    pub(super) fn record_authority_confirmed(&self, workspace_id: &str, mono_ms: u64) {
        self.last_authority_confirmed_mono
            .lock()
            .insert(workspace_id.to_string(), mono_ms);
    }

    pub(super) fn read_authority_confirmed(&self, workspace_id: &str) -> Option<u64> {
        self.last_authority_confirmed_mono
            .lock()
            .get(workspace_id)
            .copied()
    }

    /// Restores persisted activated E2EE workspaces across daemon restarts.
    ///
    /// Executes [`Self::resume_pending_wipes`] first (Red Line 5), scans on-disk
    /// directories for legacy TypeScript layouts or `binding.json` conflicts/corruption
    /// (failing closed without ever downgrading to plaintext), and unlocks valid
    /// custody containers to re-push keyrings into `E2eeKeyringBridgePort`.
    /// Per-workspace failures are logged and isolated via `record_incompatible_workspace`
    /// so healthy workspaces and the daemon still start.
    pub async fn restore_persisted_workspaces(&self) -> Vec<String> {
        self.restore_selected_workspaces(None).await
    }

    /// Restore only the explicitly selected account/workspace on a headless machine.
    pub async fn restore_selected_workspaces(&self, selected: Option<(&str, &str)>) -> Vec<String> {
        let wipe_outcome = self.resume_pending_wipes_for_restore().await;

        let index = self.read_controller_index();
        self.scan_legacy_or_corrupt_directories(&index).await;

        let mut restored = Vec::new();
        for (ws_id, entry) in index.workspaces {
            if !entry.activated
                || selected.is_some_and(|(account, workspace)| {
                    account != entry.account_id || workspace != ws_id
                })
            {
                continue;
            }
            let account_hash = sha256_hex(&entry.account_id);
            let acc_prefix = Some(account_hash.chars().take(12).collect::<String>());
            if wipe_outcome.blocked_all
                || wipe_outcome.blocked_account_hashes.contains(&account_hash)
                || wipe_outcome.blocked_workspaces.contains(&ws_id)
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws_id,
                    "skipping mount for workspace with unresolved or unreadable pending_wipe.json"
                );
                if !self.incompatible_workspaces.read().contains_key(&ws_id) {
                    self.record_incompatible_workspace(
                        &ws_id,
                        acc_prefix,
                        "pending_wipe_blocked",
                        "pending_wipe.json scan failed for this workspace or account".to_string(),
                        false,
                    )
                    .await;
                }
                continue;
            }
            let ws_lock = self.workspace_lock(&ws_id);
            let _gate = ws_lock.lock().await;
            if self.workspaces.read().contains_key(&ws_id) {
                restored.push(ws_id);
                continue;
            }
            match Box::pin(self.restore_single_workspace(&ws_id, &entry)).await {
                Ok(true) => restored.push(ws_id),
                Ok(false) => {}
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws_id,
                        error = %err.message,
                        "failed to restore encrypted workspace; isolating workspace"
                    );
                    self.record_incompatible_workspace(
                        &ws_id,
                        acc_prefix,
                        "local_data_incompatible",
                        format!("restore failed: {}", err.message),
                        false,
                    )
                    .await;
                }
            }
        }

        self.bump_state_watch();
        restored
    }

    async fn scan_legacy_or_corrupt_directories(&self, index: &ControllerIndexDisk) {
        let e2ee_dir = self.cfg.data_dir.join(E2EE_DIR_NAME);
        if !e2ee_dir.is_dir() {
            return;
        }
        let Ok(accounts) = fs::read_dir(&e2ee_dir) else {
            return;
        };
        for acc in accounts.flatten() {
            let acc_path = acc.path();
            if acc_path.is_symlink() || !acc_path.is_dir() {
                continue;
            }
            let acc_prefix = acc
                .file_name()
                .to_str()
                .map(|s| s.chars().take(12).collect::<String>());
            let Ok(workspaces) = fs::read_dir(&acc_path) else {
                continue;
            };
            for ws in workspaces.flatten() {
                let ws_path = ws.path();
                if ws_path.is_symlink() || !ws_path.is_dir() {
                    continue;
                }
                let Some(ws_id) = ws.file_name().to_str().map(ToOwned::to_owned) else {
                    continue;
                };
                if ws_path.join("removed.json").is_file() {
                    continue;
                }
                let indexed = index.workspaces.get(&ws_id).is_some_and(|entry| {
                    entry.activated
                        && entry.workspace_id == ws_id
                        && acc.file_name() == sha256_hex(&entry.account_id).as_str()
                });
                if let Some(detail) = detect_legacy_or_corrupt_ws_dir(&ws_path, indexed) {
                    self.record_incompatible_workspace(
                        &ws_id,
                        acc_prefix.clone(),
                        "local_data_incompatible",
                        detail,
                        false,
                    )
                    .await;
                }
            }
        }
    }

    async fn restore_single_workspace(
        &self,
        ws_id: &str,
        entry: &PersistedWorkspaceIndexEntry,
    ) -> PortResult<bool> {
        let acc_prefix = Some(
            sha256_hex(&entry.account_id)
                .chars()
                .take(12)
                .collect::<String>(),
        );
        if self
            .cfg
            .wipe_fence
            .is_removed(&entry.account_id, ws_id)
            .await?
        {
            self.cfg
                .keyring_bridge
                .clear_namespace(ws_id)
                .await
                .log_debug_if_err("e2ee_machine_controller.restore_removed_clear");
            return Ok(false);
        }

        let id_dir = match identity_directory(&self.cfg.data_dir, &entry.account_id, ws_id) {
            Ok(dir) => dir,
            Err(err) => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    format!("invalid identity path: {err}"),
                    false,
                )
                .await;
                return Ok(false);
            }
        };

        match classify_retained_e2ee_mode(
            &self.cfg.data_dir,
            &entry.account_id,
            ws_id,
            Some("e2ee"),
            Some(&entry.genesis_hex),
        ) {
            RetainedModeVerdict::Consistent => {}
            RetainedModeVerdict::Conflict {
                retained_genesis, ..
            } => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "downgrade_blocked",
                    format!("retained genesis conflict ({retained_genesis})"),
                    true,
                )
                .await;
                return Ok(false);
            }
            RetainedModeVerdict::NoBinding => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    "binding.json missing for activated E2EE workspace".to_string(),
                    false,
                )
                .await;
                return Ok(false);
            }
            RetainedModeVerdict::Unreadable { reason } => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    format!("corrupt binding.json: {reason}"),
                    false,
                )
                .await;
                return Ok(false);
            }
        }

        if let Some(detail) = detect_legacy_or_corrupt_ws_dir(&id_dir, true) {
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                detail,
                false,
            )
            .await;
            return Ok(false);
        }

        let (Ok(genesis_hash), Ok(membership_id), Ok(expected_device_id)) = (
            decode_fixed_hex::<32>(&entry.genesis_hex),
            decode_fixed_hex::<16>(&entry.membership_hex),
            decode_fixed_hex::<32>(&entry.device_id_hex),
        ) else {
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                "corrupt hex identifiers in controller-index.json".to_string(),
                false,
            )
            .await;
            return Ok(false);
        };

        let custody = match self.open_custody_for(&entry.account_id, ws_id) {
            Ok(c) => c,
            Err(err) => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    format!("open custody failed: {err}"),
                    false,
                )
                .await;
                return Ok(false);
            }
        };
        let store = Arc::new(FileE2eeStore::new(&id_dir));
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let persisted = match store.load(&scope).await {
            Ok(Some(st)) => st,
            Ok(None) => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    "runtime-state.json missing for activated E2EE workspace".to_string(),
                    false,
                )
                .await;
                return Ok(false);
            }
            Err(err) => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    format!("corrupt runtime-state.json: {err}"),
                    false,
                )
                .await;
                return Ok(false);
            }
        };

        if let Some(reason) = persisted.safety_flags.effective_wipe_reason() {
            self.cfg
                .wipe_fence
                .mark_pending_wipe(
                    &entry.account_id,
                    ws_id,
                    wipe_reason_to_str(reason),
                    Some(&entry.genesis_hex),
                    None,
                    Some(&entry.membership_hex),
                    self.cfg.clock.now_epoch_ms().as_u64(),
                )
                .await?;
            drop(self.resume_pending_wipes().await);
            return Ok(false);
        }

        let Ok(container) = CustodyContainer::decode(&persisted.custody_blob) else {
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                "corrupt custody container encoding".to_string(),
                false,
            )
            .await;
            return Ok(false);
        };
        if container.wiped
            || container.device_id != expected_device_id
            || entry.workspace_id != ws_id
            || container.member_id != membership_id
            || entry.user_id_hex != hex::encode(container.user_id)
        {
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                "custody container identity mismatch or wiped".to_string(),
                false,
            )
            .await;
            return Ok(false);
        }

        let unsealed = match unseal_container_materials(
            &scope,
            genesis_hash,
            &container,
            &persisted.ledger_checkpoint_cbor,
            &custody,
        )
        .await
        {
            Ok(mat) => mat,
            Err(detail) => {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    detail,
                    false,
                )
                .await;
                return Ok(false);
            }
        };

        // Older indexes have no source. Any existing routing record must verify
        // as remote. Only its absence permits the original Rust local receipt.
        let pairing_proof = entry.pairing_proof.unwrap_or_else(|| {
            match remote_bootstrap_path(&id_dir).symlink_metadata() {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => PairingProof::Local {
                    alongside_ts: false,
                },
                _ => PairingProof::Remote,
            }
        });
        if let PairingProof::Local { alongside_ts } = pairing_proof {
            if let Err(err) = super::pairing::verify_local_activation(
                &id_dir.join(super::activation_file(alongside_ts)),
                &entry.account_id,
                ws_id,
                &self.cfg.machine_id,
                &expected_device_id,
                &genesis_hash,
            ) {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    err.to_string(),
                    false,
                )
                .await;
                return Ok(false);
            }
        } else {
            let verified = unsealed
                .ledger_view
                .as_ref()
                .and_then(|view| view.historical_device_signing_key(&expected_device_id))
                .and_then(|pk| {
                    let bytes = fs::read(remote_bootstrap_path(&id_dir)).ok()?;
                    let value = serde_json::from_slice(&bytes).ok()?;
                    super::MachineBootstrapV2::verify_from_json_value(value, pk).ok()
                });
            if !verified.is_some_and(|boot| {
                boot.data.device_id == expected_device_id
                    && boot.data.machine_id == self.cfg.machine_id
                    && boot.data.account_id == entry.account_id
                    && boot.data.workspace_id == ws_id
                    && boot.data.genesis_hash == genesis_hash
            }) {
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    "missing or mismatched Rust machine bootstrap".to_string(),
                    false,
                )
                .await;
                return Ok(false);
            }
        }

        let cred_hex = hex::encode(*unsealed.device_credential);
        let (runtime, e2ee_backend, _) = self.build_workspace_runtime(
            &entry.account_id,
            ws_id,
            genesis_hash,
            &cred_hex,
            Arc::clone(&custody),
        )?;

        if let Err(err) = self
            .install_workspace_at_rest_key(
                ws_id,
                &genesis_hash,
                &container.device_id,
                &unsealed.encryption_seed,
            )
            .await
        {
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                format!("at-rest key install failed: {err}"),
                false,
            )
            .await;
            return Ok(false);
        }
        // `unlock` opens the keys even when it reports an upgrade halt. The workspace is mounted
        // halted below, and the periodic sync clears the halt once this version supports the ledger.
        if let Err(err) = runtime.unlock().await
            && !matches!(err, RuntimeError::UpgradeRequired { .. })
        {
            self.forget_workspace_at_rest_key(ws_id);
            self.record_incompatible_workspace(
                ws_id,
                acc_prefix,
                "local_data_incompatible",
                format!("runtime unlock failed: {err}"),
                false,
            )
            .await;
            return Ok(false);
        }
        let signing_pk_hex = unsealed
            .ledger_view
            .as_ref()
            .and_then(|v| v.historical_device_signing_key(&container.device_id))
            .map(hex::encode);

        match runtime.sync_keyring().await {
            Ok(()) => {}
            Err(RuntimeError::PendingWipe { reason }) => {
                self.cfg
                    .wipe_fence
                    .mark_pending_wipe(
                        &entry.account_id,
                        ws_id,
                        wipe_reason_to_str(reason),
                        Some(&entry.genesis_hex),
                        signing_pk_hex.as_deref(),
                        Some(&entry.membership_hex),
                        self.cfg.clock.now_epoch_ms().as_u64(),
                    )
                    .await?;
                drop(self.resume_pending_wipes().await);
                return Ok(false);
            }
            Err(err) => {
                self.forget_workspace_at_rest_key(ws_id);
                self.record_incompatible_workspace(
                    ws_id,
                    acc_prefix,
                    "local_data_incompatible",
                    format!("sync_keyring on restore failed: {err}"),
                    false,
                )
                .await;
                return Ok(false);
            }
        }

        let rt_snap = runtime.status_snapshot().await.map_err(|e| {
            PortError::new(PortErrorKind::Unavailable, format!("status_snapshot: {e}"))
        })?;
        let mount_state = derive_mount_state_from_snapshot(genesis_hash, &rt_snap);
        let p384_key =
            derive_device_p384_key(&unsealed.signature_seed, &ProtocolProfile::lody_v1());
        let p384_scalar = *p384_key.private_scalar();

        let managed = ManagedWorkspace {
            pairing_proof,
            private_rooms: BTreeMap::new(),
            workspace_id: ws_id.to_string(),
            account_id: entry.account_id.clone(),
            genesis_hash,
            membership_id,
            device_id: container.device_id,
            mount_state,
            runtime,
            e2ee_backend,
            custody,
            store,
            device_credential: unsealed.device_credential,
            transport_seed: unsealed.transport_seed,
            encryption_seed: unsealed.encryption_seed,
            signature_seed: unsealed.signature_seed,
            p384_private_scalar: Zeroizing::new(p384_scalar),
            epoch_keys: unsealed.epoch_keys,
            cached_ledger_view: unsealed.ledger_view,
            signing_public_key_hex: signing_pk_hex,
            write_grace_deadline_ms: rt_snap.write_grace_deadline_ms,
            installed_epochs: rt_snap.installed_epochs,
        };
        self.incompatible_workspaces.write().remove(ws_id);
        self.workspaces.write().insert(
            ws_id.to_string(),
            Arc::new(parking_lot::Mutex::new(managed)),
        );
        Ok(true)
    }

    pub(super) async fn record_incompatible_workspace(
        &self,
        workspace_id: &str,
        account_hash_prefix: Option<String>,
        state: &'static str,
        detail: String,
        is_downgrade_conflict: bool,
    ) {
        self.cfg
            .keyring_bridge
            .clear_namespace(workspace_id)
            .await
            .log_debug_if_err("e2ee_machine_controller.incompatible_clear_namespace");
        self.incompatible_workspaces.write().insert(
            workspace_id.to_string(),
            IncompatibleWorkspaceRecord {
                workspace_id: workspace_id.to_string(),
                account_hash_prefix,
                state,
                detail,
                is_downgrade_conflict,
            },
        );
    }

    pub(super) async fn reload_slot_keys_and_ledger(
        &self,
        slot: &Arc<parking_lot::Mutex<ManagedWorkspace>>,
    ) -> Result<(BTreeMap<u32, Zeroizing<[u8; 32]>>, Option<LedgerView>), String> {
        let (genesis_hash, device_id, custody, store) = {
            let guard = slot.lock();
            (
                guard.genesis_hash,
                guard.device_id,
                Arc::clone(&guard.custody),
                Arc::clone(&guard.store),
            )
        };
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let epoch_keys = self
            .reload_epoch_keys_from_custody(genesis_hash, device_id, &scope, &custody, &store)
            .await?;
        let persisted = store
            .load(&scope)
            .await
            .map_err(|err| format!("load store checkpoint: {err}"))?;
        let ledger_view = persisted
            .as_ref()
            .and_then(|s| restore_ledger_view_from_cbor(&s.ledger_checkpoint_cbor).ok());
        Ok((epoch_keys, ledger_view))
    }

    pub(super) async fn reload_epoch_keys_from_custody(
        &self,
        genesis_hash: [u8; 32],
        device_id: DeviceId,
        scope: &CustodyScope,
        custody: &Arc<dyn MachineKekCustody>,
        store: &Arc<FileE2eeStore>,
    ) -> Result<BTreeMap<u32, Zeroizing<[u8; 32]>>, String> {
        let Some(persisted) = store
            .load(scope)
            .await
            .map_err(|err| format!("load custody store: {err}"))?
        else {
            return Ok(BTreeMap::new());
        };
        if persisted.custody_blob.is_empty() {
            return Ok(BTreeMap::new());
        }
        let container = CustodyContainer::decode(&persisted.custody_blob)
            .map_err(|err| format!("decode custody container: {err}"))?;
        let kek_aad = custody_kek_aad(scope, &container.device_id)
            .map_err(|err| format!("build custody kek aad: {err}"))?;
        let dek = custody
            .unwrap_kek(
                &container.key_id,
                &kek_aad,
                &CoreWrappedKekBlob {
                    provider_id: container.wrapped_dek.provider_id.clone(),
                    ciphertext: container.wrapped_dek.ciphertext.clone(),
                },
            )
            .await
            .map_err(|err| format!("unwrap custody dek: {err}"))?;
        let mut epochs = BTreeMap::new();
        for entry in &container.installed_epochs {
            let key = open_installed_epoch(&dek, &genesis_hash, &device_id, entry)
                .map_err(|err| format!("open installed epoch: {err}"))?;
            epochs.insert(entry.epoch, key);
        }
        Ok(epochs)
    }

    pub(super) fn read_account_id_from_dir(
        &self,
        account_hash: &str,
        workspace_id: &str,
    ) -> Option<String> {
        let dir = self
            .cfg
            .data_dir
            .join(E2EE_DIR_NAME)
            .join(account_hash)
            .join(workspace_id);
        let bytes = fs::read(dir.join(super::RUST_ACTIVATION_FILE))
            .or_else(|_| fs::read(dir.join(ACTIVATION_FILE)))
            .ok()?;
        let val: Value = serde_json::from_slice(&bytes).ok()?;
        val.get("accountId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
    }

    pub(super) fn collect_pending_wipe_workspace_ids(&self) -> Vec<String> {
        let mut out = Vec::new();
        let e2ee_dir = self.cfg.data_dir.join(E2EE_DIR_NAME);
        if let Ok(accounts) = fs::read_dir(e2ee_dir) {
            for acc in accounts.flatten() {
                let acc_path = acc.path();
                if !acc_path.is_dir() {
                    continue;
                }
                if let Ok(wss) = fs::read_dir(acc_path) {
                    for ws in wss.flatten() {
                        if ws.path().join(PENDING_WIPE_FILE).is_file()
                            && let Some(name) = ws.file_name().to_str()
                        {
                            out.push(name.to_string());
                        }
                    }
                }
            }
        }
        out.sort();
        out
    }
}

/// Maximum number of ephemeral `rpc-secret` v2 recipient seeds retained in memory across
/// mounted workspaces before oldest entries are evicted.
const MAX_RPC_SECRET_SEEDS: usize = 256;

#[derive(Default)]
pub(super) struct RpcSecretSeedCache {
    seeds: BTreeMap<(String, String), Zeroizing<[u8; 32]>>,
    order: std::collections::VecDeque<(String, String)>,
}

impl RpcSecretSeedCache {
    pub(super) fn insert(&mut self, key: (String, String), seed: Zeroizing<[u8; 32]>) {
        if self.seeds.contains_key(&key) {
            self.order.retain(|existing| existing != &key);
        }
        self.seeds.insert(key.clone(), seed);
        self.order.push_back(key);
        while self.seeds.len() > MAX_RPC_SECRET_SEEDS {
            if let Some(oldest) = self.order.pop_front() {
                self.seeds.remove(&oldest);
            } else {
                break;
            }
        }
    }

    pub(super) fn get(&self, key: &(String, String)) -> Option<&Zeroizing<[u8; 32]>> {
        self.seeds.get(key)
    }

    pub(super) fn remove_workspace(&mut self, workspace_id: &str) {
        self.seeds.retain(|(ws, _), _| ws != workspace_id);
        self.order.retain(|(ws, _)| ws != workspace_id);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.seeds.len()
    }
}

fn effective_persisted_mount_state(
    mount_state: &E2eeWorkspaceMountState,
    genesis_hash: [u8; 32],
    upgrade_required: bool,
    has_wipe_reason: bool,
) -> Option<E2eeWorkspaceMountState> {
    if has_wipe_reason {
        return Some(E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash,
            pending_wipe_persisted: true,
        });
    }
    if upgrade_required {
        let required_version = match mount_state {
            E2eeWorkspaceMountState::UpgradeRequired {
                required_version, ..
            } => *required_version,
            _ => 2,
        };
        return Some(E2eeWorkspaceMountState::UpgradeRequired {
            genesis_hash,
            required_version,
        });
    }
    None
}

impl E2eeMachineLifecycleController {
    pub(super) fn scrub_workspace_rpc_seeds(&self, workspace_id: &str) {
        self.rpc_secret_seeds.lock().remove_workspace(workspace_id);
    }

    /// Lists workspace IDs currently mounted in the lifecycle controller.
    #[must_use]
    pub fn list_managed_workspace_ids(&self) -> Vec<String> {
        self.workspaces.read().keys().cloned().collect()
    }

    /// Generates and retains an ephemeral `rpc-secret` v2 recipient keypair bound to `workspace_id`.
    pub fn prepare_rpc_secret(&self, workspace_id: &str) -> PortResult<RpcSecretPublicKeyV2> {
        if !self.workspaces.read().contains_key(workspace_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("e2ee workspace '{workspace_id}' is not mounted"),
            ));
        }
        let seed = Zeroizing::new(random_32()?);
        let key_bytes = random_32()?;
        let key_id = URL_SAFE_NO_PAD.encode(&key_bytes[..16]);
        let recipient = RpcSecretRecipientV2::from_seed_and_key_id(*seed, key_id)?;
        let pk = recipient.public_key().clone();
        self.rpc_secret_seeds
            .lock()
            .insert((workspace_id.to_string(), pk.key_id.clone()), seed);
        Ok(pk)
    }

    /// Registers an externally generated `(workspace_id, key_id) -> seed` entry for unsealing.
    pub fn register_rpc_secret_seed(
        &self,
        workspace_id: &str,
        key_id: String,
        seed: Zeroizing<[u8; 32]>,
    ) {
        self.rpc_secret_seeds
            .lock()
            .insert((workspace_id.to_string(), key_id), seed);
    }

    /// Returns the `rpc-secret` v2 seed (`Zeroizing<[u8; 32]>`) if `workspace_id` is fail-closed-checked active.
    pub fn rpc_secret_seed(
        &self,
        workspace_id: &str,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
        {
            return Ok(None);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        {
            let guard = slot.lock();
            if guard.mount_state.is_fail_closed() {
                return Ok(None);
            }
            if let Some(seed) = self
                .rpc_secret_seeds
                .lock()
                .get(&(workspace_id.to_string(), key_id.to_string()))
            {
                return Ok(Some(seed.clone()));
            }
            Ok(Some(guard.encryption_seed.clone()))
        }
    }

    /// Returns the admitted local device's P-384 signing seed (`Zeroizing<[u8; 32]>`).
    pub fn signing_seed(&self, workspace_id: &str) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
        {
            return Ok(None);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let guard = slot.lock();
        if guard.mount_state.is_fail_closed() {
            return Ok(None);
        }
        Ok(Some(guard.signature_seed.clone()))
    }

    /// Returns the local device's derived raw P-384 private scalar (`Zeroizing<[u8; 48]>`).
    pub fn p384_private_scalar(
        &self,
        workspace_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 48]>>> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
        {
            return Ok(None);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let guard = slot.lock();
        if guard.mount_state.is_fail_closed() {
            return Ok(None);
        }
        Ok(Some(guard.p384_private_scalar.clone()))
    }

    /// Returns the workspace content encryption key for `epoch` (`Zeroizing<[u8; 32]>`).
    pub fn workspace_epoch_key(
        &self,
        workspace_id: &str,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
        {
            return Ok(None);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let guard = slot.lock();
        if guard.mount_state.is_fail_closed() {
            return Ok(None);
        }
        Ok(guard.epoch_keys.get(&epoch).cloned())
    }

    /// Load one owner's branch on demand. The cache stores only a signed
    /// envelope under the existing custody wipe boundary. No workspace permit
    /// is held over the network, and normal Streams operations never call this.
    pub async fn load_private_branch(
        &self,
        workspace_id: &str,
        scope: PairScope,
    ) -> PortResult<Option<MachineBranch>> {
        let unavailable = || PortError::capability_unavailable("private branch unavailable");
        let slot = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(unavailable)?;
        let account = {
            let guard = slot.lock();
            if guard.mount_state.is_fail_closed()
                || guard.device_id != scope.machine
                || guard.genesis_hash != scope.genesis
            {
                return Err(unavailable());
            }
            guard.account_id.clone()
        };
        let dir = identity_directory(&self.cfg.data_dir, &account, workspace_id)?
            .join(CUSTODY_SUBDIR_NAME);
        let digest = Sha256::new()
            .chain_update(scope.genesis)
            .chain_update(scope.member)
            .chain_update(scope.version)
            .chain_update(scope.machine)
            .finalize();
        let path = dir.join(format!("private-{}.bin", hex::encode(digest)));
        let open = |frame: &[u8], retained| {
            let sender = frame
                .get(1..33)
                .and_then(|bytes| bytes.try_into().ok())
                .ok_or_else(unavailable)?;
            self.receive_private_branch(workspace_id, scope, sender, frame, retained)
        };
        // Reauthenticate cached bytes on every cold open. A corrupt copy is
        // repairable by fetching the same immutable slot, never by changing scope.
        if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
            && fs::symlink_metadata(&path)
                .is_ok_and(|m| m.is_file() && m.len() == BRANCH_ENVELOPE_BYTES as u64)
            && let Ok(bytes) = fs::read(&path)
            && let Ok(branch) = open(&bytes, true)
        {
            return Ok(Some(branch));
        }
        let access = self.device_access_for_workspace(workspace_id)?;
        let Some(original) = self
            .machine_backend
            .private_branch_original(&access, &scope.member, &scope.version)
            .await?
        else {
            return Ok(None);
        };
        let ws_lock = self.workspace_lock(workspace_id);
        let _gate = ws_lock.lock().await;
        if !self
            .workspaces
            .read()
            .get(workspace_id)
            .is_some_and(|s| Arc::ptr_eq(s, &slot))
        {
            return Err(unavailable());
        }
        let branch = open(&original, false)?;
        // Cache failure costs another fetch after restart. It never invalidates
        // the signed envelope or blocks a currently usable writer.
        atomic_write_private_file(&path, &original).log_debug_if_err("private_branch.cache");
        Ok(Some(branch))
    }

    /// Open a signed private-session branch with the mounted machine identity.
    /// Read the retained ledger outside the slot lock and never expose its encryption seed.
    fn receive_private_branch(
        &self,
        workspace_id: &str,
        scope: PairScope,
        sender: &[u8; 32],
        envelope: &[u8],
        retained: bool,
    ) -> PortResult<MachineBranch> {
        let unavailable =
            || PortError::capability_unavailable("private machine identity unavailable");
        let slot = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(unavailable)?;
        let snapshot = self
            .verified_ledger_snapshot_sync(workspace_id)?
            .ok_or_else(unavailable)?;
        let view = snapshot.ledger_view.as_ref().ok_or_else(unavailable)?;
        let local = snapshot.device_id.ok_or_else(unavailable)?;
        let seed = {
            let guard = slot.lock();
            if guard.mount_state.is_fail_closed()
                || guard.device_id != local
                || guard.genesis_hash != scope.genesis
            {
                return Err(unavailable());
            }
            guard.encryption_seed.clone()
        };
        let open = if retained {
            MachineBranch::reopen
        } else {
            MachineBranch::receive
        };
        let branch = open(view, scope, sender, &local, &seed, envelope)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "private branch rejected"))?;
        let current = self
            .verified_ledger_snapshot_sync(workspace_id)?
            .ok_or_else(unavailable)?;
        let latest = current.ledger_view.as_ref().ok_or_else(unavailable)?;
        if !self
            .workspaces
            .read()
            .get(workspace_id)
            .is_some_and(|s| Arc::ptr_eq(s, &slot))
            || current.device_id != Some(local)
            || current.mount_state.is_fail_closed()
            || view.require_continuation(latest).is_err()
            || (!retained && !latest.content_permissions(sender).0)
            || latest.active_device(&local).is_none()
        {
            return Err(unavailable());
        }
        Ok(branch)
    }

    /// Returns the admitted local device ID for `workspace_id`, if mounted.
    #[must_use]
    pub fn workspace_device_id(&self, workspace_id: &str) -> Option<DeviceId> {
        self.workspaces
            .read()
            .get(workspace_id)
            .map(|slot| slot.lock().device_id)
    }

    /// Synchronous snapshot read for `VerifiedLedgerSnapshotSource` (re-checks retained `binding.json` & `runtime-state.json`).
    pub fn verified_ledger_snapshot_sync(
        &self,
        workspace_id: &str,
    ) -> PortResult<Option<VerifiedWorkspaceLedgerSnapshot>> {
        if self
            .incompatible_workspaces
            .read()
            .contains_key(workspace_id)
        {
            return Ok(None);
        }
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let (
            account_id,
            genesis_hash,
            membership_id,
            device_id,
            mount_state,
            store,
            installed_epochs,
            write_grace_deadline_ms,
            cached_ledger_view,
        ) = {
            let guard = slot.lock();
            (
                guard.account_id.clone(),
                guard.genesis_hash,
                guard.membership_id,
                guard.device_id,
                guard.mount_state.clone(),
                Arc::clone(&guard.store),
                guard.installed_epochs.clone(),
                guard.write_grace_deadline_ms,
                guard.cached_ledger_view.clone(),
            )
        };

        let genesis_hex = to_lower_hex(&genesis_hash);
        if !matches!(
            classify_retained_e2ee_mode(
                &self.cfg.data_dir,
                &account_id,
                workspace_id,
                Some("e2ee"),
                Some(&genesis_hex),
            ),
            RetainedModeVerdict::Consistent
        ) {
            return Ok(None);
        }

        let id_dir = identity_directory(&self.cfg.data_dir, &account_id, workspace_id)?;
        if id_dir.join(PENDING_WIPE_FILE).exists() || id_dir.join("removed.json").exists() {
            return Ok(None);
        }

        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: genesis_hash,
        };
        let persisted = store.load_sync(&scope).map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("runtime-state sync load: {e}"),
            )
        })?;
        let Some(persisted) = persisted else {
            return Ok(None);
        };
        let disk_view = restore_ledger_view_from_cbor(&persisted.ledger_checkpoint_cbor)
            .ok()
            .or(cached_ledger_view);
        let Some(disk_view) = disk_view else {
            return Ok(None);
        };
        let ledger = disk_view.inspect_state();
        if let Some(effective_mount_state) = effective_persisted_mount_state(
            &mount_state,
            genesis_hash,
            persisted.upgrade_required,
            persisted.safety_flags.effective_wipe_reason().is_some(),
        ) {
            return Ok(Some(VerifiedWorkspaceLedgerSnapshot {
                workspace_id: workspace_id.to_string(),
                mount_state: effective_mount_state,
                ledger,
                ledger_view: Some(disk_view),
                device_id: Some(device_id),
                member_id: Some(membership_id),
                installed_epochs,
                write_grace_deadline_ms,
                can_seal_writes: false,
            }));
        }

        Ok(Some(VerifiedWorkspaceLedgerSnapshot {
            workspace_id: workspace_id.to_string(),
            mount_state: mount_state.clone(),
            ledger,
            ledger_view: Some(disk_view),
            device_id: Some(device_id),
            member_id: Some(membership_id),
            installed_epochs,
            write_grace_deadline_ms,
            can_seal_writes: mount_state.allows_writes(),
        }))
    }

    pub fn authenticated_server_time_ms(&self) -> Option<u64> {
        let v = self
            .authenticated_server_time_ms
            .load(std::sync::atomic::Ordering::Acquire);
        (v > 0).then_some(v)
    }

    /// Reads the current signed `MachineSharingV4` head (inlining version) via device-scoped backend access.
    pub async fn read_machine_sharing_policy(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        if let Some(server_ms) = self.machine_backend.fetch_server_time_ms().await {
            self.observe_authenticated_server_time_ms(server_ms);
        }
        let access = self.device_access_for_workspace(&scope.workspace_id.0)?;
        self.machine_backend
            .sharing_read_head(&access, scope, true)
            .await
    }

    /// Reads a specific revision of `MachineSharingV4` via device-scoped backend access.
    pub async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        let access = self.device_access_for_workspace(&scope.workspace_id.0)?;
        match self
            .machine_backend
            .sharing_read_version(&access, scope, revision)
            .await?
        {
            MachineSharingReadResult::Version(v4) => Ok(v4),
            MachineSharingReadResult::Removed(_) | MachineSharingReadResult::Missing => {
                Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("machine sharing policy revision {revision} absent"),
                ))
            }
        }
    }

    pub(super) fn device_access_for_workspace(
        &self,
        workspace_id: &str,
    ) -> PortResult<E2eeDeviceAccessArgs> {
        let slot = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("e2ee workspace '{workspace_id}' is not mounted"),
                )
            })?;
        let guard = slot.lock();
        if guard.mount_state.is_fail_closed()
            || guard.device_credential == Zeroizing::new([0u8; 32])
        {
            return Err(PortError::auth_revoked(
                "e2ee workspace is fail-closed or credential scrubbed",
            ));
        }
        let cli_token = self.cli_token.read().clone();
        Ok(E2eeDeviceAccessArgs::new(
            workspace_id.to_string(),
            SecretString::new(hex::encode(*guard.device_credential)),
        )
        .with_cli_token(cli_token))
    }

    async fn resolve_attachment_endpoint(
        &self,
        workspace_id: &str,
    ) -> PortResult<(String, SecretString)> {
        let access = self.device_access_for_workspace(workspace_id)?;
        let token_reply = self
            .machine_backend
            .content_streams_token(&access, None, false)
            .await?;
        let base_url = self
            .machine_backend
            .default_attachment_base_url()
            .to_string();
        let attachment_token = token_reply.attachment_token.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee attachmentToken missing from contentStreamsToken reply",
            )
        })?;
        Ok((base_url, attachment_token))
    }

    /// Uploads one encrypted Today asset chunk to the main API origin with the workspace
    /// attachment grant.
    pub async fn put_today_asset_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
        ciphertext: &[u8],
    ) -> PortResult<()> {
        let (_attachment_service, attachment_token) =
            self.resolve_attachment_endpoint(workspace_id).await?;
        self.machine_backend
            .put_today_asset_chunk(&attachment_token, workspace_id, asset_id, index, ciphertext)
            .await
    }

    /// Downloads one encrypted Today asset chunk with the workspace attachment grant.
    pub async fn get_today_asset_chunk(
        &self,
        workspace_id: &str,
        asset_id: &str,
        index: u32,
    ) -> PortResult<Vec<u8>> {
        let (_attachment_service, attachment_token) =
            self.resolve_attachment_endpoint(workspace_id).await?;
        self.machine_backend
            .get_today_asset_chunk(&attachment_token, workspace_id, asset_id, index)
            .await
    }

    /// Streams, encrypts (4 MiB AES-256-GCM chunks), and uploads `file_path` to the cloud relay.
    pub async fn upload_encrypted_attachment_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        kind: EncryptedAttachmentKind,
        file_path: &Path,
        file_name: &str,
        mime_type: &str,
    ) -> PortResult<(EncryptedAttachmentManifest, String, u64)> {
        let (base_url, attachment_token) = self.resolve_attachment_endpoint(workspace_id).await?;
        let mut file = fs::File::open(file_path).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("failed to open attachment '{}': {err}", file_path.display()),
            )
        })?;
        let size_bytes = file
            .metadata()
            .map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("failed to stat attachment '{}': {err}", file_path.display()),
                )
            })?
            .len();
        let ctx = AttachmentContext {
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
        };
        let (manifest, sha256) = self
            .machine_backend
            .upload_encrypted_attachment_from_reader(
                &base_url,
                &attachment_token,
                ctx,
                kind,
                file_name,
                mime_type,
                size_bytes,
                &mut file,
            )
            .await?;
        Ok((manifest, sha256, size_bytes))
    }

    /// Downloads, AEAD-authenticates, and decrypts an attachment described by `manifest` into `dest_path`.
    pub async fn download_encrypted_attachment_file(
        &self,
        workspace_id: &str,
        session_id: &str,
        manifest: &EncryptedAttachmentManifest,
        dest_path: &Path,
    ) -> PortResult<(u64, String)> {
        let (base_url, attachment_token) = self.resolve_attachment_endpoint(workspace_id).await?;
        if let Some(parent) = dest_path.parent() {
            ensure_private_dir(parent)?;
        }
        let tmp_path = dest_path.with_extension("tmp.download");
        let ctx = AttachmentContext {
            workspace_id: workspace_id.to_string(),
            session_id: session_id.to_string(),
        };
        let result: PortResult<(u64, String)> = async {
            let mut out = fs::File::create(&tmp_path).map_err(map_io_err)?;
            self.machine_backend
                .download_encrypted_attachment_to_writer(
                    &base_url,
                    &attachment_token,
                    ctx,
                    manifest,
                    &mut out,
                )
                .await?;
            drop(out);
            let mut check = fs::File::open(&tmp_path).map_err(map_io_err)?;
            let mut hasher = Sha256::new();
            let mut total = 0u64;
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = std::io::Read::read(&mut check, &mut buf).map_err(map_io_err)?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                total = total.saturating_add(n as u64);
            }
            let sha = hex::encode(hasher.finalize());
            fs::rename(&tmp_path, dest_path).map_err(map_io_err)?;
            Ok((total, sha))
        }
        .await;
        if result.is_err()
            && let Err(rm_err) = fs::remove_file(&tmp_path)
            && rm_err.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(error = %rm_err, "e2ee attachment cleanup failed");
        }
        result
    }
}

struct UnsealedRestoreMaterial {
    device_credential: Zeroizing<[u8; 32]>,
    transport_seed: Zeroizing<[u8; 32]>,
    encryption_seed: Zeroizing<[u8; 32]>,
    signature_seed: Zeroizing<[u8; 32]>,
    epoch_keys: BTreeMap<u32, Zeroizing<[u8; 32]>>,
    ledger_view: Option<LedgerView>,
}

async fn unseal_container_materials(
    scope: &CustodyScope,
    genesis_hash: [u8; 32],
    container: &CustodyContainer,
    checkpoint_cbor: &[u8],
    custody: &Arc<dyn MachineKekCustody>,
) -> Result<UnsealedRestoreMaterial, String> {
    let kek_aad = custody_kek_aad(scope, &container.device_id)
        .map_err(|err| format!("build custody kek aad: {err}"))?;
    let dek = custody
        .unwrap_kek(
            &container.key_id,
            &kek_aad,
            &CoreWrappedKekBlob {
                provider_id: container.wrapped_dek.provider_id.clone(),
                ciphertext: container.wrapped_dek.ciphertext.clone(),
            },
        )
        .await
        .map_err(|e| format!("unwrap workspace dek failed: {e}"))?;

    let profile = ProtocolProfile::LODY_V1;
    let (secrets, identity) = open_device_secrets(
        &dek,
        &genesis_hash,
        NodeDeviceKind::Personal,
        &profile,
        &container.encrypted_device_blob,
    )
    .map_err(|e| format!("open device custody failed: {e}"))?;
    if identity.device_id != container.device_id {
        return Err("custody device_id mismatch".to_string());
    }
    let cred_blob = container
        .encrypted_credential_blob
        .as_deref()
        .ok_or_else(|| "missing encrypted device credential".to_string())?;
    let device_credential =
        open_device_credential(&dek, &genesis_hash, &container.device_id, cred_blob)
            .map_err(|e| format!("open device credential failed: {e}"))?;

    let mut epoch_keys = BTreeMap::new();
    for entry in &container.installed_epochs {
        let key = open_installed_epoch(&dek, &genesis_hash, &container.device_id, entry)
            .map_err(|e| format!("open epoch {} failed: {e}", entry.epoch))?;
        epoch_keys.insert(entry.epoch, key);
    }

    let ledger_view = if checkpoint_cbor.is_empty() {
        None
    } else {
        Some(restore_ledger_view_from_cbor(checkpoint_cbor)?)
    };

    Ok(UnsealedRestoreMaterial {
        device_credential,
        transport_seed: Zeroizing::new(secrets.transport_seed),
        encryption_seed: Zeroizing::new(secrets.encryption_seed),
        signature_seed: Zeroizing::new(secrets.signature_seed),
        epoch_keys,
        ledger_view,
    })
}

pub(super) fn restore_ledger_view_from_cbor(checkpoint_cbor: &[u8]) -> Result<LedgerView, String> {
    let ckpt = LedgerCheckpointPayload::decode(checkpoint_cbor)
        .map_err(|err| format!("decode ledger checkpoint: {err}"))?;
    let expected =
        loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation {
            genesis: ckpt.genesis,
            position: ckpt.length.saturating_sub(1),
            head: ckpt.head,
            state_digest: Some(ckpt.state_digest),
            supported_capabilities: None,
        };
    CoreLedgerVerifier::default()
        .restore_retained_state(
            &ckpt.retained_state_v7,
            &expected,
            &ProtocolProfile::LODY_V1,
        )
        .map_err(|e| format!("restore retained ledger failed: {e}"))
}

fn decode_fixed_hex<const N: usize>(raw: &str) -> Result<[u8; N], String> {
    let bytes = from_hex(raw).map_err(|err| format!("decode hex: {err}"))?;
    <[u8; N]>::try_from(bytes).map_err(|_| format!("expected {N} bytes"))
}

pub(super) fn requires_os_custody(ws_dir: &Path) -> bool {
    let mut marker = ws_dir.as_os_str().to_owned();
    marker.push(".require-os");
    Path::new(&marker).try_exists().unwrap_or(true)
}

pub(super) fn has_ts_device(ws_dir: &Path) -> std::io::Result<bool> {
    let entries = match fs::read_dir(ws_dir.join(CUSTODY_SUBDIR_NAME)) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    };
    for entry in entries {
        if entry?
            .file_name()
            .to_string_lossy()
            .ends_with(".machine.device")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn detect_legacy_or_corrupt_ws_dir(ws_dir: &Path, indexed: bool) -> Option<String> {
    if requires_os_custody(ws_dir) {
        return Some("legacy TS E2EE '.require-os' marker detected".to_string());
    }
    // A TS original is never a Rust credential. An indexed Rust runtime can
    // coexist with it, subject to full restore and device signature checks.
    if !indexed && has_ts_device(ws_dir).unwrap_or(true) {
        return Some("legacy TS '*.machine.device' custody layout detected".to_string());
    }
    if ws_dir.join("binding.json").exists()
        && !ws_dir.join(RUNTIME_STATE_FILE).exists()
        && !ws_dir.join(PREPARED_DIR_NAME).exists()
        && !ws_dir.join(PENDING_WIPE_FILE).exists()
    {
        return Some("binding.json present without runtime-state.json".to_string());
    }
    if ws_dir.join(RUNTIME_STATE_FILE).exists() {
        let store = FileE2eeStore::new(ws_dir);
        if let Err(err) = store.has_valid_state_file_sync() {
            return Some(format!("corrupt runtime-state.json: {err}"));
        }
    }
    None
}

impl E2eeMachineLifecycleController {
    pub(super) fn read_controller_index(&self) -> ControllerIndexDisk {
        let path = self
            .cfg
            .data_dir
            .join(E2EE_DIR_NAME)
            .join(CONTROLLER_INDEX_FILE);
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return ControllerIndexDisk::default();
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    path = %path.display(),
                    error = %err,
                    "failed to read e2ee controller-index.json; treating index as empty"
                );
                return ControllerIndexDisk::default();
            }
        };
        match serde_json::from_slice(&bytes) {
            Ok(index) => index,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    path = %path.display(),
                    error = %err,
                    "failed to parse e2ee controller-index.json; treating index as empty"
                );
                ControllerIndexDisk::default()
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn persist_workspace_index_entry(
        &self,
        account_id: &str,
        workspace_id: &str,
        genesis_hash: [u8; 32],
        membership_id: MembershipId,
        user_id: [u8; 32],
        device_id: DeviceId,
        pairing_proof: PairingProof,
    ) -> PortResult<()> {
        let mut idx = self.read_controller_index();
        idx.workspaces.insert(
            workspace_id.to_string(),
            PersistedWorkspaceIndexEntry {
                account_id: account_id.to_string(),
                workspace_id: workspace_id.to_string(),
                genesis_hex: hex::encode(genesis_hash),
                membership_hex: hex::encode(membership_id),
                user_id_hex: hex::encode(user_id),
                device_id_hex: hex::encode(device_id),
                active_pairing_session_hex: None,
                superseded_sessions_hex: Vec::new(),
                pairing_proof: Some(pairing_proof),
                activated: true,
            },
        );
        let dir = self.cfg.data_dir.join(E2EE_DIR_NAME);
        ensure_private_dir(&dir)?;
        let bytes = serde_json::to_vec_pretty(&idx).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode controller index: {e}"),
            )
        })?;
        atomic_write_private_file(&dir.join(CONTROLLER_INDEX_FILE), &bytes)
    }

    /// Registers a runtime hook for stopping or erasing encrypted workspace plugin runtimes
    /// when a workspace identity is locked, revoked, reset, or removed.
    pub fn set_plugin_custody_hook(&self, hook: Arc<dyn E2eePluginCustodyHook>) {
        *self.plugin_custody_hook.write() = Some(hook);
    }

    /// Returns `<identity.repositoryDirectory>/plugins` for an unlocked encrypted workspace,
    /// or `Ok(None)` when locked, unpaired, revoked, reset, or missing a verified signing key.
    pub fn active_encrypted_plugin_root(
        &self,
        workspace_id: &str,
    ) -> PortResult<Option<std::path::PathBuf>> {
        let Some(slot) = self.workspaces.read().get(workspace_id).cloned() else {
            return Ok(None);
        };
        let (account_id, genesis_hash, signing_pk_hex) = {
            let guard = slot.lock();
            let E2eeWorkspaceMountState::Unlocked { genesis_hash, .. } = guard.mount_state else {
                return Ok(None);
            };
            let Some(signing_pk_hex) = guard.signing_public_key_hex.clone() else {
                return Ok(None);
            };
            (guard.account_id.clone(), genesis_hash, signing_pk_hex)
        };
        let id_dir =
            lody_core::e2ee::identity_directory(&self.cfg.data_dir, &account_id, workspace_id)?;
        Ok(Some(
            id_dir
                .join("content")
                .join(hex::encode(genesis_hash))
                .join(signing_pk_hex)
                .join("plugins"),
        ))
    }

    pub(super) async fn notify_plugin_workspace_stopped(&self, workspace_id: &str) {
        let hook = self.plugin_custody_hook.read().clone();
        if let Some(hook) = hook {
            let ws_id = workspace_id.to_string();
            drop(tokio::task::spawn_blocking(move || hook.on_workspace_stopped(&ws_id)).await);
        }
    }

    pub(super) async fn erase_identity_plugins_in_dir(
        &self,
        workspace_id: &str,
        id_dir: &std::path::Path,
    ) {
        self.notify_plugin_workspace_stopped(workspace_id).await;
        let content_dir = id_dir.join("content");
        let Ok(genesis_entries) = fs::read_dir(&content_dir) else {
            return;
        };
        let hook = self.plugin_custody_hook.read().clone();
        for genesis_entry in genesis_entries.flatten() {
            let Ok(pk_entries) = fs::read_dir(genesis_entry.path()) else {
                continue;
            };
            for pk_entry in pk_entries.flatten() {
                let plugins_dir = pk_entry.path().join("plugins");
                if !plugins_dir.exists() {
                    continue;
                }
                if let Some(ref h) = hook {
                    let h = Arc::clone(h);
                    let ws_id = workspace_id.to_string();
                    let root = plugins_dir.clone();
                    drop(
                        tokio::task::spawn_blocking(move || h.on_workspace_erased(&ws_id, &root))
                            .await,
                    );
                }
                if plugins_dir.exists() {
                    fs::remove_dir_all(&plugins_dir)
                        .log_debug_if_err("e2ee_machine_controller.erase_identity_plugins");
                }
            }
        }
    }

    pub(super) fn remove_workspace_index_entry(&self, workspace_id: &str) -> PortResult<()> {
        let mut idx = self.read_controller_index();
        if idx.workspaces.remove(workspace_id).is_some() {
            let dir = self.cfg.data_dir.join(E2EE_DIR_NAME);
            ensure_private_dir(&dir)?;
            let bytes = serde_json::to_vec_pretty(&idx).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("encode controller index: {e}"),
                )
            })?;
            atomic_write_private_file(&dir.join(CONTROLLER_INDEX_FILE), &bytes)?;
        }
        Ok(())
    }
}

/// Lifecycle callback invoked by [`E2eeMachineLifecycleController`] to stop or erase
/// encrypted workspace plugin runtimes and their identity-bound plugin custody.
pub trait E2eePluginCustodyHook: Send + Sync {
    fn on_workspace_stopped(&self, workspace_id: &str);
    fn on_workspace_erased(&self, workspace_id: &str, plugin_root: &std::path::Path);
}

#[cfg(test)]
mod recovery_safety_tests {
    use super::*;

    #[test]
    fn persisted_wipe_and_upgrade_flags_override_stale_unlocked_mount_state() {
        let genesis = [0x33u8; 32];
        let unlocked = E2eeWorkspaceMountState::Unlocked {
            genesis_hash: genesis,
            active_epoch: 1,
            sealing_held: false,
        };

        assert_eq!(
            effective_persisted_mount_state(&unlocked, genesis, false, false),
            None
        );

        let upgrade = effective_persisted_mount_state(&unlocked, genesis, true, false)
            .expect("persisted upgrade_required must override Unlocked");
        assert!(matches!(
            upgrade,
            E2eeWorkspaceMountState::UpgradeRequired {
                genesis_hash,
                required_version: 2,
            } if genesis_hash == genesis
        ));
        assert!(upgrade.is_fail_closed());

        let wiping = effective_persisted_mount_state(&unlocked, genesis, true, true)
            .expect("persisted wipe reason must override Unlocked and UpgradeRequired");
        assert!(matches!(
            wiping,
            E2eeWorkspaceMountState::RevokedWiping {
                genesis_hash,
                pending_wipe_persisted: true,
            } if genesis_hash == genesis
        ));
        assert!(wiping.is_fail_closed());
    }

    #[test]
    fn rpc_secret_seed_cache_enforces_bounded_capacity_and_fifo_eviction() {
        let mut cache = RpcSecretSeedCache::default();
        for i in 0..(MAX_RPC_SECRET_SEEDS + 16) {
            cache.insert(
                ("ws_1".to_string(), format!("key-{i}")),
                Zeroizing::new([u8::try_from(i % 256).unwrap(); 32]),
            );
        }
        assert_eq!(cache.len(), MAX_RPC_SECRET_SEEDS);
        assert!(
            cache
                .get(&("ws_1".to_string(), "key-0".to_string()))
                .is_none()
        );
        assert!(
            cache
                .get(&(
                    "ws_1".to_string(),
                    format!("key-{}", MAX_RPC_SECRET_SEEDS + 15)
                ))
                .is_some()
        );
        cache.remove_workspace("ws_1");
        assert_eq!(cache.len(), 0);
    }
}
