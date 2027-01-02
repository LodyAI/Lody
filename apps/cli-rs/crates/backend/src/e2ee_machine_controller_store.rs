#![forbid(unsafe_code)]

use super::{BadPendingWipeMarker, E2eePendingWipeRecord, E2eeRemovedTombstone, E2eeWipeFencePort};
use async_trait::async_trait;
use lody_core::e2ee::retained_binding::identity_directory;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::{
    CustodyScope, E2eeStore, EpochWriteObservation, GroupLocalState, MigrationReceipt, PendingWipe,
    RewrapJournal, SafetyFlags, StagedCandidateRecord, StoreError, UpgradeHalt, WipeReason,
    WrappedKekBlob, clock::random_bytes, from_hex, to_lower_hex,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) const RUNTIME_STATE_FILE: &str = "runtime-state.json";
pub(super) const PENDING_WIPE_FILE: &str = "pending_wipe.json";
const REMOVED_FILE: &str = "removed.json";
const E2EE_DIR_NAME: &str = "e2ee";

/// Standalone atomic filesystem implementation matching `lody-sqlite::E2eeWipeFenceStore`.
#[derive(Debug, Clone)]
pub struct LocalFsE2eeWipeFence {
    data_dir: PathBuf,
}

impl LocalFsE2eeWipeFence {
    #[must_use]
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }
}

#[async_trait]
impl E2eeWipeFencePort for LocalFsE2eeWipeFence {
    async fn mark_pending_wipe(
        &self,
        account_id: &str,
        workspace_id: &str,
        reason: &str,
        genesis_hash: Option<&str>,
        signing_public_key: Option<&str>,
        membership_id: Option<&str>,
        marked_at_ms: u64,
    ) -> PortResult<()> {
        let dir = identity_directory(&self.data_dir, account_id, workspace_id)?;
        ensure_private_dir(&dir)?;
        let record = E2eePendingWipeRecord {
            account_hash: sha256_hex(account_id),
            workspace_id: workspace_id.to_string(),
            reason: reason.to_string(),
            genesis_hash: genesis_hash.map(ToOwned::to_owned),
            signing_public_key: signing_public_key.map(ToOwned::to_owned),
            membership_id: membership_id.map(ToOwned::to_owned),
            marked_at_ms,
        };
        let bytes = serde_json::to_vec_pretty(&record).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode pending wipe record: {e}"),
            )
        })?;
        atomic_write_private_file(&dir.join(PENDING_WIPE_FILE), &bytes)
    }

    async fn list_pending_wipes(&self) -> Vec<Result<E2eePendingWipeRecord, BadPendingWipeMarker>> {
        let e2ee_dir = self.data_dir.join(E2EE_DIR_NAME);
        if !e2ee_dir.exists() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let accounts = match fs::read_dir(&e2ee_dir) {
            Ok(iter) => iter,
            Err(err) => {
                out.push(Err(BadPendingWipeMarker {
                    account_hash: None,
                    workspace_id: None,
                    error: format!("read e2ee directory failed: {err}"),
                }));
                return out;
            }
        };
        for acc in accounts {
            let acc = match acc {
                Ok(entry) => entry,
                Err(err) => {
                    out.push(Err(BadPendingWipeMarker {
                        account_hash: None,
                        workspace_id: None,
                        error: format!("read e2ee account entry failed: {err}"),
                    }));
                    continue;
                }
            };
            let acc_path = acc.path();
            let acc_hash = acc.file_name().to_string_lossy().into_owned();
            if !acc_path.is_dir() {
                continue;
            }
            let workspaces = match fs::read_dir(&acc_path) {
                Ok(iter) => iter,
                Err(err) => {
                    out.push(Err(BadPendingWipeMarker {
                        account_hash: Some(acc_hash),
                        workspace_id: None,
                        error: format!("read account e2ee directory failed: {err}"),
                    }));
                    continue;
                }
            };
            for ws in workspaces {
                let ws = match ws {
                    Ok(entry) => entry,
                    Err(err) => {
                        out.push(Err(BadPendingWipeMarker {
                            account_hash: Some(acc_hash.clone()),
                            workspace_id: None,
                            error: format!("read workspace e2ee entry failed: {err}"),
                        }));
                        continue;
                    }
                };
                let ws_id = ws.file_name().to_string_lossy().into_owned();
                let marker = ws.path().join(PENDING_WIPE_FILE);
                match fs::symlink_metadata(&marker) {
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) => {
                        out.push(Err(BadPendingWipeMarker {
                            account_hash: Some(acc_hash.clone()),
                            workspace_id: Some(ws_id),
                            error: format!("stat pending_wipe.json failed: {err}"),
                        }));
                        continue;
                    }
                    Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
                        out.push(Err(BadPendingWipeMarker {
                            account_hash: Some(acc_hash.clone()),
                            workspace_id: Some(ws_id),
                            error: "pending_wipe.json is not a regular file".to_string(),
                        }));
                        continue;
                    }
                    Ok(_) => {}
                }
                match fs::read(&marker)
                    .map_err(|err| format!("read pending_wipe.json failed: {err}"))
                    .and_then(|bytes| {
                        serde_json::from_slice::<E2eePendingWipeRecord>(&bytes)
                            .map_err(|err| format!("invalid pending_wipe.json: {err}"))
                    }) {
                    Ok(rec) => out.push(Ok(rec)),
                    Err(error) => out.push(Err(BadPendingWipeMarker {
                        account_hash: Some(acc_hash.clone()),
                        workspace_id: Some(ws_id),
                        error,
                    })),
                }
            }
        }
        out
    }

    async fn finalize_removed_tombstone(
        &self,
        account_id: &str,
        workspace_id: &str,
        tombstone: &E2eeRemovedTombstone,
    ) -> PortResult<()> {
        let dir = identity_directory(&self.data_dir, account_id, workspace_id)?;
        ensure_private_dir(&dir)?;
        let bytes = serde_json::to_vec_pretty(tombstone).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encode removed tombstone: {e}"),
            )
        })?;
        atomic_write_private_file(&dir.join(REMOVED_FILE), &bytes)?;
        let pending_path = dir.join(PENDING_WIPE_FILE);
        if pending_path.exists() {
            fs::remove_file(&pending_path).map_err(map_io_err)?;
        }
        Ok(())
    }

    async fn is_removed(&self, account_id: &str, workspace_id: &str) -> PortResult<bool> {
        let dir = identity_directory(&self.data_dir, account_id, workspace_id)?;
        Ok(dir.join(REMOVED_FILE).is_file())
    }

    async fn clear_removed_for_repair(
        &self,
        account_id: &str,
        workspace_id: &str,
    ) -> PortResult<bool> {
        let dir = identity_directory(&self.data_dir, account_id, workspace_id)?;
        let removed_path = dir.join(REMOVED_FILE);
        let pending_path = dir.join(PENDING_WIPE_FILE);
        let mut cleared = false;
        if removed_path.exists() {
            fs::remove_file(&removed_path).map_err(map_io_err)?;
            cleared = true;
        }
        if pending_path.exists() {
            fs::remove_file(&pending_path).map_err(map_io_err)?;
        }
        Ok(cleared)
    }
}

/// Persistent file-backed [`E2eeStore`] storing `GroupLocalState` atomically per `(account, workspace)`.
#[derive(Clone)]
pub(super) struct FileE2eeStore {
    state_path: PathBuf,
    io_lock: Arc<Mutex<()>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedStoreFile {
    server_id: String,
    group_hex: String,
    rev: u64,
    upgrade_required: bool,
    custody_hex: String,
    ledger_checkpoint_hex: String,
    member_id: Option<String>,
    safety_flags: PersistedSafetyFlags,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedSafetyFlags {
    epoch_write_observations: Vec<PersistedEpochObs>,
    upgrade_halts: Vec<PersistedUpgradeHalt>,
    pending_wipe: Option<PersistedPendingWipe>,
    wiped_reason: Option<String>,
    staged_candidates: Vec<PersistedStagedCandidate>,
    migration_receipt: Option<PersistedMigrationReceipt>,
    rewrap_journal: Option<PersistedRewrapJournal>,
    corrupt_key_epochs: Vec<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEpochObs {
    observed_epoch: u32,
    first_observed_wall_ms: u64,
    last_observed_wall_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUpgradeHalt {
    position: u64,
    head_hex: String,
    required_version: Option<u64>,
    required_capabilities: Vec<u32>,
    detail: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPendingWipe {
    reason: String,
    detected_at_ms: u64,
    ledger_position: u64,
    ledger_head_hex: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedStagedCandidate {
    epoch: u32,
    parent_position: u64,
    parent_head_hex: String,
    commitment_hex: String,
    record_hash_hex: String,
    signed_record_hex: String,
    envelopes_hex: String,
    protected_candidate_hex: String,
    stage_token: Option<String>,
    created_at_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedMigrationReceipt {
    migrated_at_ms: u64,
    legacy_transport_pubkey_hex: String,
    canonical_device_id_hex: String,
    migrated_epochs: Vec<u32>,
    migrated_candidate_epochs: Vec<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedRewrapJournal {
    old_key_id: String,
    old_provider_id: String,
    old_ciphertext_hex: String,
    new_key_id: String,
    new_provider_id: String,
    new_ciphertext_hex: String,
    encrypted_journal_hex: String,
}

pub(super) fn wipe_reason_to_str(reason: WipeReason) -> &'static str {
    reason.as_str()
}

fn wipe_reason_from_str(raw: &str) -> Result<WipeReason, StoreError> {
    match raw {
        "member_removed" => Ok(WipeReason::MemberRemoved),
        "device_revoked" => Ok(WipeReason::DeviceRevoked),
        other => Err(StoreError::Corrupt(format!("unknown wipe reason: {other}"))),
    }
}

fn decode_32_hex(hex_str: &str, field: &str) -> Result<[u8; 32], StoreError> {
    let bytes =
        from_hex(hex_str).map_err(|e| StoreError::Corrupt(format!("bad hex for {field}: {e}")))?;
    bytes
        .try_into()
        .map_err(|_| StoreError::Corrupt(format!("{field} expected 32 bytes")))
}

impl PersistedSafetyFlags {
    fn from_flags(flags: &SafetyFlags) -> Self {
        Self {
            epoch_write_observations: flags
                .epoch_write_observations
                .iter()
                .map(|o| PersistedEpochObs {
                    observed_epoch: o.observed_epoch,
                    first_observed_wall_ms: o.first_observed_wall_ms,
                    last_observed_wall_ms: o.last_observed_wall_ms,
                })
                .collect(),
            upgrade_halts: flags
                .upgrade_halts
                .iter()
                .map(|h| PersistedUpgradeHalt {
                    position: h.position,
                    head_hex: hex::encode(h.head),
                    required_version: h.required_version,
                    required_capabilities: h.required_capabilities.clone(),
                    detail: h.detail.clone(),
                })
                .collect(),
            pending_wipe: flags.pending_wipe.as_ref().map(|w| PersistedPendingWipe {
                reason: wipe_reason_to_str(w.reason).to_string(),
                detected_at_ms: w.detected_at_ms,
                ledger_position: w.ledger_position,
                ledger_head_hex: hex::encode(w.ledger_head),
            }),
            wiped_reason: flags
                .wiped_reason
                .map(|r| wipe_reason_to_str(r).to_string()),
            staged_candidates: flags
                .staged_candidates
                .iter()
                .map(|c| PersistedStagedCandidate {
                    epoch: c.epoch,
                    parent_position: c.parent_position,
                    parent_head_hex: hex::encode(c.parent_head),
                    commitment_hex: hex::encode(c.commitment),
                    record_hash_hex: hex::encode(c.record_hash),
                    signed_record_hex: hex::encode(&c.signed_record_cbor),
                    envelopes_hex: hex::encode(&c.envelopes_cbor),
                    protected_candidate_hex: hex::encode(&c.protected_candidate_blob),
                    stage_token: c.stage_token.clone(),
                    created_at_ms: c.created_at_ms,
                })
                .collect(),
            migration_receipt: flags.migration_receipt.as_ref().map(|m| {
                PersistedMigrationReceipt {
                    migrated_at_ms: m.migrated_at_ms,
                    legacy_transport_pubkey_hex: hex::encode(m.legacy_transport_pubkey),
                    canonical_device_id_hex: hex::encode(m.canonical_device_id),
                    migrated_epochs: m.migrated_epochs.clone(),
                    migrated_candidate_epochs: m.migrated_candidate_epochs.clone(),
                }
            }),
            rewrap_journal: flags
                .rewrap_journal
                .as_ref()
                .map(|j| PersistedRewrapJournal {
                    old_key_id: j.old_key_id.clone(),
                    old_provider_id: j.old_wrapped_dek.provider_id.clone(),
                    old_ciphertext_hex: hex::encode(&j.old_wrapped_dek.ciphertext),
                    new_key_id: j.new_key_id.clone(),
                    new_provider_id: j.new_wrapped_dek.provider_id.clone(),
                    new_ciphertext_hex: hex::encode(&j.new_wrapped_dek.ciphertext),
                    encrypted_journal_hex: hex::encode(&j.encrypted_journal_blob),
                }),
            corrupt_key_epochs: flags.corrupt_key_epochs.iter().copied().collect(),
        }
    }

    fn into_flags(self) -> Result<SafetyFlags, StoreError> {
        let mut upgrade_halts = Vec::with_capacity(self.upgrade_halts.len());
        for h in self.upgrade_halts {
            upgrade_halts.push(UpgradeHalt {
                position: h.position,
                head: decode_32_hex(&h.head_hex, "upgrade_halt.head")?,
                required_version: h.required_version,
                required_capabilities: h.required_capabilities,
                detail: h.detail,
            });
        }
        let pending_wipe = match self.pending_wipe {
            None => None,
            Some(w) => Some(PendingWipe {
                reason: wipe_reason_from_str(&w.reason)?,
                detected_at_ms: w.detected_at_ms,
                ledger_position: w.ledger_position,
                ledger_head: decode_32_hex(&w.ledger_head_hex, "pending_wipe.ledger_head")?,
            }),
        };
        let wiped_reason = self
            .wiped_reason
            .as_deref()
            .map(wipe_reason_from_str)
            .transpose()?;
        let mut staged_candidates = Vec::with_capacity(self.staged_candidates.len());
        for c in self.staged_candidates {
            staged_candidates.push(StagedCandidateRecord {
                epoch: c.epoch,
                parent_position: c.parent_position,
                parent_head: decode_32_hex(&c.parent_head_hex, "staged.parent_head")?,
                commitment: decode_32_hex(&c.commitment_hex, "staged.commitment")?,
                record_hash: decode_32_hex(&c.record_hash_hex, "staged.record_hash")?,
                signed_record_cbor: from_hex(&c.signed_record_hex)
                    .map_err(|e| StoreError::Corrupt(format!("staged.signed_record: {e}")))?,
                envelopes_cbor: from_hex(&c.envelopes_hex)
                    .map_err(|e| StoreError::Corrupt(format!("staged.envelopes: {e}")))?,
                protected_candidate_blob: from_hex(&c.protected_candidate_hex)
                    .map_err(|e| StoreError::Corrupt(format!("staged.protected: {e}")))?,
                stage_token: c.stage_token,
                created_at_ms: c.created_at_ms,
            });
        }
        let migration_receipt = match self.migration_receipt {
            None => None,
            Some(m) => Some(MigrationReceipt {
                migrated_at_ms: m.migrated_at_ms,
                legacy_transport_pubkey: decode_32_hex(
                    &m.legacy_transport_pubkey_hex,
                    "migration.legacy_transport_pubkey",
                )?,
                canonical_device_id: decode_32_hex(
                    &m.canonical_device_id_hex,
                    "migration.canonical_device_id",
                )?,
                migrated_epochs: m.migrated_epochs,
                migrated_candidate_epochs: m.migrated_candidate_epochs,
            }),
        };
        let rewrap_journal = match self.rewrap_journal {
            None => None,
            Some(j) => Some(RewrapJournal {
                old_key_id: j.old_key_id,
                old_wrapped_dek: WrappedKekBlob {
                    provider_id: j.old_provider_id,
                    ciphertext: from_hex(&j.old_ciphertext_hex)
                        .map_err(|e| StoreError::Corrupt(format!("rewrap.old: {e}")))?,
                },
                new_key_id: j.new_key_id,
                new_wrapped_dek: WrappedKekBlob {
                    provider_id: j.new_provider_id,
                    ciphertext: from_hex(&j.new_ciphertext_hex)
                        .map_err(|e| StoreError::Corrupt(format!("rewrap.new: {e}")))?,
                },
                encrypted_journal_blob: from_hex(&j.encrypted_journal_hex)
                    .map_err(|e| StoreError::Corrupt(format!("rewrap.journal: {e}")))?,
            }),
        };
        Ok(SafetyFlags {
            epoch_write_observations: self
                .epoch_write_observations
                .into_iter()
                .map(|o| EpochWriteObservation {
                    observed_epoch: o.observed_epoch,
                    first_observed_wall_ms: o.first_observed_wall_ms,
                    last_observed_wall_ms: o.last_observed_wall_ms,
                })
                .collect(),
            upgrade_halts,
            pending_wipe,
            wiped_reason,
            staged_candidates,
            migration_receipt,
            rewrap_journal,
            corrupt_key_epochs: self.corrupt_key_epochs.into_iter().collect(),
        })
    }
}

impl FileE2eeStore {
    pub(super) fn new(identity_dir: &Path) -> Self {
        Self {
            state_path: identity_dir.join(RUNTIME_STATE_FILE),
            io_lock: Arc::new(Mutex::new(())),
        }
    }

    pub(super) fn load_sync(
        &self,
        scope: &CustodyScope,
    ) -> Result<Option<GroupLocalState>, StoreError> {
        let _guard = self.io_lock.lock();
        let Some(parsed) = self.read_file_checked(scope)? else {
            return Ok(None);
        };
        let custody_blob = if parsed.custody_hex.is_empty() {
            Vec::new()
        } else {
            from_hex(&parsed.custody_hex)
                .map_err(|e| StoreError::Corrupt(format!("custody hex: {e}")))?
        };
        let ledger_checkpoint_cbor = if parsed.ledger_checkpoint_hex.is_empty() {
            Vec::new()
        } else {
            from_hex(&parsed.ledger_checkpoint_hex)
                .map_err(|e| StoreError::Corrupt(format!("checkpoint hex: {e}")))?
        };
        Ok(Some(GroupLocalState {
            rev: parsed.rev,
            upgrade_required: parsed.upgrade_required,
            custody_blob,
            ledger_checkpoint_cbor,
            member_id: parsed.member_id,
            safety_flags: parsed.safety_flags.into_flags()?,
        }))
    }

    pub(super) fn has_valid_state_file_sync(&self) -> Result<bool, StoreError> {
        let _guard = self.io_lock.lock();
        let meta = match fs::symlink_metadata(&self.state_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(StoreError::Storage(err.to_string())),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(StoreError::Corrupt(
                "refusing symlink or non-regular runtime-state.json".into(),
            ));
        }
        let raw = fs::read(&self.state_path).map_err(|e| StoreError::Storage(e.to_string()))?;
        let parsed: PersistedStoreFile = serde_json::from_slice(&raw)
            .map_err(|e| StoreError::Corrupt(format!("decode runtime-state: {e}")))?;
        if parsed.custody_hex.is_empty() || parsed.ledger_checkpoint_hex.is_empty() {
            return Err(StoreError::Corrupt(
                "persisted runtime-state missing custody or checkpoint".into(),
            ));
        }
        Ok(true)
    }

    fn read_file_checked(
        &self,
        scope: &CustodyScope,
    ) -> Result<Option<PersistedStoreFile>, StoreError> {
        let meta = match fs::symlink_metadata(&self.state_path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(StoreError::Storage(err.to_string())),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(StoreError::Corrupt(
                "refusing symlink or non-regular runtime-state.json".into(),
            ));
        }
        let raw = fs::read(&self.state_path).map_err(|e| StoreError::Storage(e.to_string()))?;
        let parsed: PersistedStoreFile = serde_json::from_slice(&raw)
            .map_err(|e| StoreError::Corrupt(format!("decode runtime-state: {e}")))?;
        if parsed.server_id != scope.server_id || parsed.group_hex != to_lower_hex(&scope.group_id)
        {
            return Err(StoreError::Corrupt(
                "persisted runtime-state scope mismatch".into(),
            ));
        }
        Ok(Some(parsed))
    }
}

#[async_trait]
impl E2eeStore for FileE2eeStore {
    async fn load(&self, scope: &CustodyScope) -> Result<Option<GroupLocalState>, StoreError> {
        self.load_sync(scope)
    }

    async fn save_atomic(
        &self,
        scope: &CustodyScope,
        expected_rev: Option<u64>,
        state: &GroupLocalState,
    ) -> Result<u64, StoreError> {
        let _guard = self.io_lock.lock();
        let current = self.read_file_checked(scope)?;
        let actual_rev = current.as_ref().map(|c| c.rev);
        if actual_rev != expected_rev {
            return Err(StoreError::Conflict {
                expected: expected_rev,
                actual: actual_rev,
            });
        }
        let next_rev = actual_rev.map_or(1, |r| r.saturating_add(1));
        if let Some(parent) = self.state_path.parent() {
            ensure_private_dir(parent).map_err(|e| StoreError::Storage(e.to_string()))?;
        }
        let encoded = PersistedStoreFile {
            server_id: scope.server_id.clone(),
            group_hex: to_lower_hex(&scope.group_id),
            rev: next_rev,
            upgrade_required: state.upgrade_required,
            custody_hex: hex::encode(&state.custody_blob),
            ledger_checkpoint_hex: hex::encode(&state.ledger_checkpoint_cbor),
            member_id: state.member_id.clone(),
            safety_flags: PersistedSafetyFlags::from_flags(&state.safety_flags),
        };
        let bytes = serde_json::to_vec(&encoded).map_err(|e| StoreError::Storage(e.to_string()))?;
        atomic_write_private_file(&self.state_path, &bytes)
            .map_err(|e| StoreError::Storage(e.to_string()))?;
        Ok(next_rev)
    }

    async fn delete(&self, _scope: &CustodyScope) -> Result<(), StoreError> {
        let _guard = self.io_lock.lock();
        match fs::remove_file(&self.state_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(StoreError::Storage(err.to_string())),
        }
    }
}

pub(super) fn sha256_hex(raw: &str) -> String {
    hex::encode(Sha256::digest(raw.as_bytes()))
}

pub(super) fn random_32() -> PortResult<[u8; 32]> {
    let bytes = random_bytes::<32>().map_err(|e| {
        PortError::new(PortErrorKind::Unavailable, format!("OS CSPRNG failed: {e}"))
    })?;
    Ok(*bytes)
}

pub(super) fn map_io_err(err: std::io::Error) -> PortError {
    PortError::new(PortErrorKind::Unavailable, err.to_string())
}

pub(super) fn ensure_private_dir(dir: &Path) -> PortResult<()> {
    fs::create_dir_all(dir).map_err(map_io_err)?;
    let meta = fs::symlink_metadata(dir).map_err(map_io_err)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("refusing non-directory/symlink at {}", dir.display()),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(map_io_err)?;
    }
    Ok(())
}

pub(crate) fn atomic_write_private_file(target: &Path, content: &[u8]) -> PortResult<()> {
    let dir = target
        .parent()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing parent dir"))?;
    ensure_private_dir(dir)?;
    if let Ok(meta) = fs::symlink_metadata(target)
        && meta.file_type().is_symlink()
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("refusing symlink target {}", target.display()),
        ));
    }
    lody_core::fs_util::write_atomic_0600(target, content).map_err(map_io_err)
}
