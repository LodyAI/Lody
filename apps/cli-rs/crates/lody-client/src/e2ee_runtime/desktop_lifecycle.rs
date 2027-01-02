//! Desktop full-mode E2EE custody, status projection, and lifecycle handlers.
//!
//! Bridges the Electron Desktop `E2eeWorkspaceRuntime` lifecycle contract
//! (`prepareCreation`, `recordCreated`, `open`, `close`, `status`, `refresh`,
//! `readIdentity`, `upgradeHalt`, `ingestLedgerRecords`, `ledgerView`,
//! `resetIdentity`) directly onto [`LoroE2eeRuntimeEngine`]'s `e2ee.sqlite3`
//! custody store and host KEK custody (`host/kek-wrap` / `host/kek-unwrap`).
//!
//! Owner decisions enforced here:
//! - App-server custody (`e2ee.sqlite3`) is isolated from legacy Desktop TS
//!   custody (`<dataDir>/e2ee/`). Missing `e2ee.sqlite3` custody returns
//!   `e2ee_missing-binding` (never `local_data_incompatible`) so the UI offers
//!   clean Account Pairing / Recovery Restore for fresh devices.
//! - Zero private key material crosses the JSON-RPC boundary.

use super::custody::{LocalOnlyOfflineBackend, unseal_custody_blob, write_atomic_0600};
use super::lifecycle::map_runtime_err;
use super::pins::VerifiedPinProof;
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::ClientE2eeEngine;
use crate::util::{decode_hex_32, optional_str, random_bytes, random_uuid_v4, require_str};
use lody_core::GenesisHash;
use lody_ports::{
    E2eeAction, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    DeviceKind, LedgerErrorCode, LedgerTip, Role,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    CustodyContainer, CustodyScope, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, GroupLocalState,
    LedgerCheckpointPayload, RuntimeError, StoreError, UpgradeHalt, WipeReason,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

const DESKTOP_CREATIONS_FILE: &str = "e2ee_desktop_creations.json";
const DESKTOP_RECORDS_DIR: &str = "e2ee_ledger_records";
const MAX_HISTORY_PAGE_RECORDS: usize = 512;
const MAX_RECORD_HEX_CHARS: usize = 16_384;

/// Durable progress stage of a Desktop workspace creation across crashes/restarts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum DesktopCreationStage {
    #[default]
    Prepared,
    Rebinding,
    Rebound,
    Completed,
}

/// Public durable record of a Desktop `prepareCreation` intent.
///
/// Holds zero private keys; private device/epoch keys remain KEK-wrapped inside `e2ee.sqlite3`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingDesktopCreation {
    pub(super) account_id: String,
    pub(super) request_id: String,
    pub(super) name: String,
    pub(super) slug: String,
    pub(super) genesis_record_hex: String,
    pub(super) genesis_hash_hex: String,
    pub(super) device_credential_hash: String,
    pub(super) temp_workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) bound_workspace_id: Option<String>,
    #[serde(default)]
    pub(super) stage: DesktopCreationStage,
}

pub(super) enum AccountResolution {
    Confirmed(String),
    OfflineCached(String),
    OfflineUnknown,
    SignedOut,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PersistedDesktopCreations {
    v: u32,
    entries: BTreeMap<String, PendingDesktopCreation>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct PersistedLedgerRecords {
    pub(super) v: u32,
    pub(super) records: BTreeMap<u64, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) position: Option<String>,
}

fn creation_key(account_id: &str, request_id: &str) -> String {
    format!("{account_id}\0{request_id}")
}

pub(super) fn validate_workspace_id(raw: &str) -> PortResult<()> {
    if (1..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_invalid-input",
    ))
}

fn validate_request_id(raw: &str) -> PortResult<()> {
    if (16..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_invalid-input",
    ))
}

fn validate_slug(raw: &str) -> PortResult<()> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 100 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    let (Some(&first_byte), Some(&last_byte)) = (bytes.first(), bytes.last()) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    };
    let valid_edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !valid_edge(first_byte) || !valid_edge(last_byte) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid-input",
        ));
    }
    Ok(())
}

pub(super) fn validate_uuid_v4_like(raw: &str) -> PortResult<()> {
    if raw.len() == 36
        && raw
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase() || b == b'-')
    {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_invalid-input",
    ))
}

pub(super) fn write_private_json_atomic<T: Serialize>(path: &Path, value: &T) -> PortResult<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("serialize failed: {e}")))?;
    write_atomic_0600(path, &bytes)
}

pub(super) fn workspace_records_path(scoped_dir: &Path, workspace_id: &WorkspaceId) -> PathBuf {
    scoped_dir
        .join(DESKTOP_RECORDS_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.0.as_bytes())))
}

fn role_str(role: Role) -> &'static str {
    match role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
        Role::Guest => "guest",
    }
}

fn device_kind_str(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Personal => "personal",
        DeviceKind::Machine => "machine",
        DeviceKind::Recovery => "recovery",
    }
}

pub(super) fn wipe_reason_code(reason: WipeReason) -> &'static str {
    match reason {
        WipeReason::DeviceRevoked => "e2ee_device_revoked",
        WipeReason::MemberRemoved => "e2ee_member_removed",
    }
}

pub(super) fn map_desktop_runtime_err(err: &RuntimeError) -> PortError {
    match err {
        RuntimeError::PendingWipe { reason } => PortError::with_code(
            match reason {
                WipeReason::DeviceRevoked => lody_ports::ErrorCode::E2eeDeviceRevoked,
                WipeReason::MemberRemoved => lody_ports::ErrorCode::E2eeMemberRemoved,
            },
            wipe_reason_code(*reason),
        ),
        RuntimeError::UpgradeRequired { .. } => PortError::with_code(
            lody_ports::ErrorCode::E2eeUpgradeRequired,
            "e2ee_upgrade-required",
        ),
        other => map_runtime_err(other),
    }
}

fn is_transient_unwrap_err(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn resolve_desktop_runtime_for_command(
        &self,
        workspace_id: &WorkspaceId,
        group_id: Option<GroupId>,
    ) -> PortResult<Arc<E2eeRuntime>> {
        super::lifecycle::resolve_runtime_for_command(self, workspace_id, group_id).await
    }

    pub(super) fn desktop_creation_lock(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.desktop_creation_locks.write();
        Arc::clone(
            map.entry(key.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    pub(super) fn desktop_workspace_lock(&self, workspace_id: &WorkspaceId) -> Arc<AsyncMutex<()>> {
        let mut map = self.desktop_workspace_locks.write();
        Arc::clone(
            map.entry(workspace_id.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    pub(super) fn desktop_reset_lock(&self, account_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.desktop_reset_locks.write();
        Arc::clone(
            map.entry(account_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    fn ensure_creations_loaded_locked(
        &self,
        mem: &mut BTreeMap<String, PendingDesktopCreation>,
    ) -> PortResult<()> {
        if mem.is_empty()
            && let Some(dir) = self.pins.scoped_dir()
        {
            let path = dir.join(DESKTOP_CREATIONS_FILE);
            if path.exists() {
                let raw = fs::read(&path).map_err(|err| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("e2ee_creations_unreadable: {err}"),
                    )
                })?;
                if let Ok(parsed) = serde_json::from_slice::<PersistedDesktopCreations>(&raw) {
                    *mem = parsed.entries;
                }
            }
        }
        Ok(())
    }

    pub(super) async fn load_creations_map(
        &self,
    ) -> PortResult<BTreeMap<String, PendingDesktopCreation>> {
        let mut mem = self.pending_desktop_creations.lock().await;
        self.ensure_creations_loaded_locked(&mut mem)?;
        Ok(mem.clone())
    }

    /// Atomic read-modify-write over the creations journal under a single lock so
    /// concurrent requests never clobber each other from stale snapshots.
    pub(super) async fn mutate_creations_map<F, R>(&self, mutate: F) -> PortResult<R>
    where
        F: FnOnce(&mut BTreeMap<String, PendingDesktopCreation>) -> PortResult<R>,
    {
        let mut mem = self.pending_desktop_creations.lock().await;
        self.ensure_creations_loaded_locked(&mut mem)?;
        let mut next = mem.clone();
        let output = mutate(&mut next)?;
        if let Some(dir) = self.pins.scoped_dir() {
            let path = dir.join(DESKTOP_CREATIONS_FILE);
            write_private_json_atomic(
                &path,
                &PersistedDesktopCreations {
                    v: 1,
                    entries: next.clone(),
                },
            )?;
        }
        *mem = next;
        Ok(output)
    }

    pub(super) fn load_workspace_records_and_position(
        &self,
        workspace_id: &WorkspaceId,
    ) -> (BTreeMap<u64, String>, Option<String>) {
        let cached = self
            .desktop_ledger_records
            .read()
            .get(workspace_id)
            .cloned();
        let cached_pos = self
            .desktop_ledger_positions
            .read()
            .get(workspace_id)
            .cloned();
        if let Some(recs) = cached {
            return (recs, cached_pos);
        }
        if let Some(dir) = self.pins.scoped_dir() {
            let path = workspace_records_path(&dir, workspace_id);
            if path.exists()
                && let Ok(raw) = fs::read(&path)
                && let Ok(parsed) = serde_json::from_slice::<PersistedLedgerRecords>(&raw)
            {
                self.desktop_ledger_records
                    .write()
                    .insert(workspace_id.clone(), parsed.records.clone());
                // Older desktop joins invented a position. Keep every original and let
                // the control page fetch from genesis to recover the actual offset.
                let position = parsed.position.filter(|p| {
                    *p != format!("p1:{}:{}:pair", workspace_id.0, parsed.records.len())
                });
                if let Some(ref pos) = position {
                    self.desktop_ledger_positions
                        .write()
                        .insert(workspace_id.clone(), pos.clone());
                }
                return (parsed.records, position);
            }
        }
        (BTreeMap::new(), cached_pos)
    }

    pub(super) fn persist_workspace_records(
        &self,
        workspace_id: &WorkspaceId,
        records: BTreeMap<u64, String>,
        position: Option<String>,
    ) -> PortResult<()> {
        if let Some(dir) = self.pins.scoped_dir() {
            let path = workspace_records_path(&dir, workspace_id);
            write_private_json_atomic(
                &path,
                &PersistedLedgerRecords {
                    v: 1,
                    records: records.clone(),
                    position: position.clone(),
                },
            )?;
        }
        self.desktop_ledger_records
            .write()
            .insert(workspace_id.clone(), records);
        let mut positions = self.desktop_ledger_positions.write();
        if let Some(pos) = position {
            positions.insert(workspace_id.clone(), pos);
        } else {
            positions.remove(workspace_id);
        }
        Ok(())
    }

    pub(super) async fn resolve_account(&self) -> AccountResolution {
        let backend = self.control_backend();
        match backend.auth_and_access().current_user_id().await {
            Ok(Some(uid)) => {
                let trimmed = uid.0.trim();
                if !trimmed.is_empty() {
                    let acct = trimmed.to_string();
                    *self.last_bound_account_id.write() = Some(acct.clone());
                    return AccountResolution::Confirmed(acct);
                }
                return AccountResolution::SignedOut;
            }
            Ok(None) => {
                // Explicitly signed out: never fall back to a stale cached account.
                return AccountResolution::SignedOut;
            }
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    error = %err,
                    "resolve_account falling back to offline identity"
                );
            }
        }
        if let Some(uid) = backend.auth_and_access().cached_user_id() {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                return AccountResolution::OfflineCached(trimmed.to_string());
            }
        }
        if let Some(last) = self.last_bound_account_id.read().clone() {
            let trimmed = last.trim();
            if !trimmed.is_empty() {
                return AccountResolution::OfflineCached(trimmed.to_string());
            }
        }
        AccountResolution::OfflineUnknown
    }

    async fn check_expected_account(
        &self,
        expected: Option<&str>,
    ) -> PortResult<AccountResolution> {
        let res = self.resolve_account().await;
        if let Some(expected) = expected.map(str::trim).filter(|s| !s.is_empty())
            && let AccountResolution::Confirmed(ref current) = res
            && current != expected
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_account_mismatch",
            ));
        }
        Ok(res)
    }

    pub(super) fn verify_custody_owner_with_resolution(
        &self,
        workspace_id: &WorkspaceId,
        container: &CustodyContainer,
        expected_account: Option<&str>,
        resolution: &AccountResolution,
    ) -> PortResult<()> {
        if let Some(exp) = expected_account.map(str::trim).filter(|s| !s.is_empty()) {
            if let AccountResolution::Confirmed(current) = resolution
                && current != exp
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_account_mismatch",
                ));
            }
            if container.user_id != Self::account_user_id_bytes(exp) {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
            return Ok(());
        }
        match resolution {
            AccountResolution::Confirmed(current) => {
                if container.user_id != Self::account_user_id_bytes(current) {
                    let removed = self.desktop_readers.write().remove(workspace_id);
                    self.unsealed_deks.write().evict_workspace(workspace_id);
                    self.open_key_rounds.cancel_workspace(workspace_id);
                    if removed.is_some_and(|m| !m.is_empty()) {
                        self.notify_desktop_readers_closed(workspace_id);
                    }
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "e2ee_missing-binding",
                    ));
                }
            }
            AccountResolution::OfflineCached(cached) => {
                let reader_matches_custody = self
                    .desktop_readers
                    .read()
                    .get(workspace_id)
                    .is_some_and(|entries| {
                        entries.values().any(|acct| {
                            acct.as_deref().is_some_and(|a| {
                                Self::account_user_id_bytes(a) == container.user_id
                            })
                        })
                    });
                if !reader_matches_custody
                    && container.user_id != Self::account_user_id_bytes(cached)
                {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "e2ee_missing-binding",
                    ));
                }
            }
            AccountResolution::OfflineUnknown | AccountResolution::SignedOut => {}
        }
        Ok(())
    }

    pub(super) fn custody_scope(&self, group_id: GroupId) -> CustodyScope {
        let backend = self.control_backend();
        CustodyScope {
            server_id: backend.profile().server_id.as_str().to_string(),
            group_id,
        }
    }

    async fn build_desktop_runtime_status(
        &self,
        workspace_id: &WorkspaceId,
        reader_owner: Option<String>,
        expected_account: Option<&str>,
        resolution: Option<&AccountResolution>,
    ) -> PortResult<Value> {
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
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::with_code(
                match wipe {
                    WipeReason::DeviceRevoked => lody_ports::ErrorCode::E2eeDeviceRevoked,
                    WipeReason::MemberRemoved => lody_ports::ErrorCode::E2eeMemberRemoved,
                },
                wipe_reason_code(wipe),
            ));
        }
        if stored.custody_blob.is_empty() {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeMissingBinding,
                "e2ee_missing-binding",
            ));
        }

        let container = CustodyContainer::decode(&stored.custody_blob)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if container.wiped {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeDeviceRevoked,
                "e2ee_device_revoked",
            ));
        }
        let owned_res;
        let acct_res = match resolution {
            Some(r) => r,
            None => {
                owned_res = self.resolve_account().await;
                &owned_res
            }
        };
        self.verify_custody_owner_with_resolution(
            workspace_id,
            &container,
            expected_account,
            acct_res,
        )?;
        let ckpt = if stored.ledger_checkpoint_cbor.is_empty() {
            None
        } else {
            LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor).ok()
        };

        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let snap = rt
            .status_snapshot()
            .await
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if let Some(wipe) = snap.wiped_reason.or(snap.pending_wipe) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                wipe_reason_code(wipe),
            ));
        }

        let ledger_snap = rt.inspect_verified_ledger().await.ok().or_else(|| {
            ckpt.as_ref().and_then(|c| {
                self.restore_retained_runtime(c)
                    .ok()
                    .map(|view| view.inspect_state())
            })
        });

        let device_id_bytes = rt.device_id().await.unwrap_or(container.device_id);
        let device_id_hex = hex::encode(device_id_bytes);
        let own_device = ledger_snap
            .as_ref()
            .and_then(|s| s.devices.get(&device_id_bytes));
        let signing_public_key = own_device
            .map(|d| hex::encode(d.key_bundle.transport_public_key()))
            .filter(|s| s.len() == 64);
        let membership_id_bytes = own_device
            .map(|d| d.membership_id)
            .or(Some(container.member_id));
        let membership_id = membership_id_bytes.map(hex::encode);
        let member_role = membership_id_bytes.and_then(|mid| {
            ledger_snap
                .as_ref()
                .and_then(|s| s.members.get(&mid))
                .map(|m| role_str(m.role))
        });
        let device_kind = own_device.map(|d| device_kind_str(d.kind));

        let epoch = ledger_snap
            .as_ref()
            .map(|s| s.epoch)
            .or(snap.active_epoch)
            .unwrap_or(0);
        let rotation_required = ledger_snap.as_ref().is_some_and(|s| s.rotation_required);
        let installed_epochs = if !snap.installed_epochs.is_empty() {
            snap.installed_epochs.clone()
        } else {
            container
                .installed_epochs
                .iter()
                .map(|e| e.epoch)
                .collect::<Vec<_>>()
        };
        let has_current_key = installed_epochs.contains(&epoch);
        let write_epoch = if has_current_key {
            Some(epoch)
        } else {
            installed_epochs.iter().copied().max()
        };
        let has_device_credential = container.encrypted_credential_blob.is_some();
        let upgrade_required_at =
            snap.upgrade_required
                .as_ref()
                .map(|h| h.position)
                .or_else(|| {
                    stored
                        .safety_flags
                        .upgrade_halts
                        .first()
                        .map(|h| h.position)
                });

        let length = ckpt.as_ref().map_or(1, |c| c.length);
        let head_hash = ckpt
            .as_ref()
            .map(|c| hex::encode(c.head))
            .unwrap_or_else(|| genesis_hash.clone());
        let state_digest = ckpt
            .as_ref()
            .map(|c| hex::encode(c.state_digest))
            .unwrap_or_else(|| genesis_hash.clone());
        let (_, position) = self.load_workspace_records_and_position(workspace_id);

        let mut obj = json!({
            "workspaceId": workspace_id.0,
            "genesisHash": genesis_hash,
            "length": length,
            "headHash": head_hash,
            "stateDigest": state_digest,
            "position": position,
            "epoch": epoch,
            "rotationRequired": rotation_required,
            "deviceId": device_id_hex,
            "membershipId": membership_id,
            "memberRole": member_role,
            "deviceKind": device_kind,
            "hasCurrentKey": has_current_key,
            "writeEpoch": write_epoch,
            "hasDeviceCredential": has_device_credential,
            "continuityPending": false,
        });
        if let Some(spk) = signing_public_key {
            crate::util::json_set(&mut obj, "signingPublicKey", json!(spk))?;
        }
        if let Some(owner) = reader_owner {
            crate::util::json_set(&mut obj, "readerOwner", json!(owner))?;
        }
        if let Some(pos) = upgrade_required_at {
            crate::util::json_set(&mut obj, "upgradeRequiredAt", json!(pos))?;
        }
        Ok(obj)
    }

    pub(super) async fn handle_desktop_prepare_creation(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let account_id = require_str(payload, "accountId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        let request_id = require_str(payload, "requestId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        let name = require_str(payload, "name")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        let slug = require_str(payload, "slug")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();

        if account_id.is_empty()
            || account_id.len() > 256
            || name.trim().is_empty()
            || name.len() > 200
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        validate_request_id(&request_id)?;
        validate_slug(&slug)?;
        let _acct_res = self.check_expected_account(Some(&account_id)).await?;

        let key = creation_key(&account_id, &request_id);
        let op_lock = self.desktop_creation_lock(&key);
        let _op_guard = op_lock.lock().await;

        let entries = self.load_creations_map().await?;
        if let Some(existing) = entries.get(&key).cloned() {
            if existing.name != name || existing.slug != slug {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            let gid = decode_hex_32(&existing.genesis_hash_hex, "genesisHashHex")?;
            let scope = self.custody_scope(gid);
            let loaded = self
                .store
                .load(&scope)
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local"))?;
            let temp_ws = WorkspaceId(existing.temp_workspace_id.clone());
            let mut unwrap_ok = false;
            let mut transient_err: Option<PortError> = None;
            if let Some(bound_ws_str) = existing.bound_workspace_id.as_deref() {
                let bound_ws = WorkspaceId(bound_ws_str.to_string());
                match unseal_custody_blob(self, &bound_ws, &scope, &loaded, false).await {
                    Ok(_) => unwrap_ok = true,
                    Err(err) => {
                        if is_transient_unwrap_err(&err) {
                            transient_err = Some(err);
                        }
                    }
                }
            }
            if !unwrap_ok {
                match unseal_custody_blob(self, &temp_ws, &scope, &loaded, false).await {
                    Ok(_) => unwrap_ok = true,
                    Err(err) => {
                        if is_transient_unwrap_err(&err) {
                            transient_err = Some(err);
                        }
                    }
                }
            }
            if !unwrap_ok {
                if let Some(err) = transient_err {
                    return Err(err);
                }
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_incomplete-local",
                ));
            }
            return Ok(json!({
                "accountId": existing.account_id,
                "requestId": existing.request_id,
                "name": existing.name,
                "slug": existing.slug,
                "genesisRecordHex": existing.genesis_record_hex,
                "genesisHashHex": existing.genesis_hash_hex,
                "deviceCredentialHash": existing.device_credential_hash,
            }));
        }

        let temp_nonce = hex::encode(random_bytes::<8>()?);
        let temp_ws = WorkspaceId(format!("create-{request_id}-{temp_nonce}"));
        let setup_cloud = Arc::new(LocalOnlyOfflineBackend::local_create_capture());
        let setup_cfg = E2eeRuntimeConfig::new(
            self.control_backend().profile().server_id.as_str(),
            temp_ws.0.clone(),
            Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
            Arc::clone(&self.store),
            Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
            Arc::new(loro_e2ee::DirectKeyringSync::new()),
        );
        let rt_temp = Arc::new(E2eeRuntime::new(setup_cfg));
        let user_bytes = Self::account_user_id_bytes(&account_id);
        let membership_id = random_bytes::<16>()?;
        let gid: GroupId = Box::pin(rt_temp.create_group(user_bytes, membership_id))
            .await
            .map_err(|e| map_desktop_runtime_err(&e))?;
        let genesis_hash_hex = hex::encode(gid);

        let ledger_page = setup_cloud
            .fetch_ledger_events(&gid, 0, 4)
            .await
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("read genesis cbor: {e}"))
            })?;
        let genesis_bytes = ledger_page
            .events
            .first()
            .map(|ev| ev.signed_event_cbor.clone())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "missing genesis record after create",
                )
            })?;
        let genesis_record_hex = hex::encode(&genesis_bytes);

        // Align persisted ledger checkpoint to the genesis-only record (length = 1) that
        // Desktop submits to `e2eeWorkspaces:create`, so local history matches the server 1:1.
        let genesis_view = self
            .verifier
            .verify_ledger(
                gid,
                &[genesis_bytes.as_slice()],
                LedgerTip {
                    head: gid,
                    length: 1,
                },
                &ProtocolProfile::LODY_V1,
            )
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let retained = genesis_view
            .export_retained_state(None)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let genesis_ckpt = LedgerCheckpointPayload {
            genesis: gid,
            head: retained.head,
            length: retained.length,
            state_digest: retained.state_digest,
            retained_state_v7: retained.bytes,
        };
        let genesis_ckpt_cbor = genesis_ckpt
            .encode()
            .map_err(|e| map_desktop_runtime_err(&e))?;

        let scope = self.custody_scope(gid);
        let mut stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local"))?;
        let expected_rev = stored.rev;
        stored.ledger_checkpoint_cbor = genesis_ckpt_cbor;
        let _rev = self
            .store
            .save_atomic(&scope, Some(expected_rev), &stored)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        // Readback verification through host KEK unwrap before reporting ready.
        let reloaded = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local"))?;
        let raw_custody = unseal_custody_blob(self, &temp_ws, &scope, &reloaded, false).await?;
        let cred_hex = raw_custody
            .credential_hex
            .as_ref()
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local"))?;
        let cred_bytes = decode_hex_32(cred_hex.as_str(), "credentialHex")?;
        let device_credential_hash = hex::encode(Sha256::digest(cred_bytes));

        let entry = PendingDesktopCreation {
            account_id: account_id.clone(),
            request_id: request_id.clone(),
            name: name.clone(),
            slug: slug.clone(),
            genesis_record_hex: genesis_record_hex.clone(),
            genesis_hash_hex: genesis_hash_hex.clone(),
            device_credential_hash: device_credential_hash.clone(),
            temp_workspace_id: temp_ws.0,
            bound_workspace_id: None,
            stage: DesktopCreationStage::Prepared,
        };
        let key_for_save = key.clone();
        self.mutate_creations_map(|map| {
            map.insert(key_for_save, entry);
            Ok(())
        })
        .await?;

        Ok(json!({
            "accountId": account_id,
            "requestId": request_id,
            "name": name,
            "slug": slug,
            "genesisRecordHex": genesis_record_hex,
            "genesisHashHex": genesis_hash_hex,
            "deviceCredentialHash": device_credential_hash,
        }))
    }

    pub(super) async fn handle_desktop_record_created(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let ws_raw = optional_str(payload, "workspaceId").unwrap_or(&workspace_id.0);
        validate_workspace_id(ws_raw)?;
        let real_ws = WorkspaceId(ws_raw.to_string());
        let genesis_hash = require_str(payload, "genesisHash")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();
        let gid = decode_hex_32(&genesis_hash, "genesisHash")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let request_id = optional_str(payload, "requestId").map(ToOwned::to_owned);

        let scope = self.custody_scope(gid);
        let existing_pin_matches = match self.pinned_mode(&real_ws) {
            Some(WorkspaceSecurityMode::Encrypted {
                genesis_hash: ref pinned,
            }) if pinned == &genesis_hash => true,
            Some(_) => {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            None => false,
        };

        let entries = self.load_creations_map().await?;
        let matched_key = entries
            .iter()
            .find(|(_, entry)| {
                if let Some(ref rid) = request_id {
                    entry.request_id == *rid
                } else {
                    entry.genesis_hash_hex == genesis_hash
                }
            })
            .map(|(k, _)| k.clone());

        let Some(entry_key) = matched_key else {
            if existing_pin_matches
                && let Ok(Some(loaded)) = self.store.load(&scope).await
                && !loaded.custody_blob.is_empty()
            {
                return Ok(json!({
                    "workspaceId": real_ws.0,
                    "genesisHash": genesis_hash,
                    "recorded": true,
                }));
            }
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        };

        let op_lock = self.desktop_creation_lock(&entry_key);
        let _op_guard = op_lock.lock().await;
        let ws_lock = self.desktop_workspace_lock(&real_ws);
        let _ws_guard = ws_lock.lock().await;
        let fresh_entries = self.load_creations_map().await?;
        let entry = fresh_entries.get(&entry_key).cloned().ok_or_else(|| {
            PortError::with_code(
                lody_ports::ErrorCode::E2eeMissingBinding,
                "e2ee_missing-binding",
            )
        })?;
        if entry.genesis_hash_hex != genesis_hash {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }
        if let Some(ref bound) = entry.bound_workspace_id
            && bound != &real_ws.0
        {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }

        // Step 1: Persist target workspace ID and progress marker BEFORE rebinding KEK so
        // any crash or failure during rebind/pin/record write can resume cleanly on retry.
        let initial_stage = entry.stage;
        if entry.bound_workspace_id.as_deref() != Some(real_ws.0.as_str())
            || entry.stage == DesktopCreationStage::Prepared
        {
            let key_for_save = entry_key.clone();
            let ws_for_save = real_ws.0.clone();
            self.mutate_creations_map(|map| {
                if let Some(slot) = map.get_mut(&key_for_save) {
                    slot.bound_workspace_id = Some(ws_for_save);
                    if slot.stage == DesktopCreationStage::Prepared {
                        slot.stage = DesktopCreationStage::Rebinding;
                    }
                }
                Ok(())
            })
            .await?;
        }

        // Step 2: Idempotent KEK rebind — on retry (stage != Prepared), detect if the custody
        // blob is already wrapped under `real_ws`. Any mismatch error falls through to `temp_ws`
        // rewrap (Electron `host/kek-unwrap` returns `-32005` on namespace mismatch).
        let stored_before_rebind = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local"))?;
        let already_rebound = if initial_stage == DesktopCreationStage::Prepared {
            false
        } else {
            unseal_custody_blob(self, &real_ws, &scope, &stored_before_rebind, false)
                .await
                .is_ok()
        };
        if !already_rebound {
            let temp_ws = WorkspaceId(entry.temp_workspace_id.clone());
            let temp_cfg = E2eeRuntimeConfig::new(
                self.control_backend().profile().server_id.as_str(),
                temp_ws.0.clone(),
                Arc::new(LocalOnlyOfflineBackend::offline()) as Arc<dyn E2eeBackend>,
                Arc::clone(&self.store),
                Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
                Arc::new(loro_e2ee::DirectKeyringSync::new()),
            );
            let rt_temp = E2eeRuntime::for_group(temp_cfg, gid);
            Box::pin(rt_temp.unlock())
                .await
                .map_err(|e| map_desktop_runtime_err(&e))?;
            let real_kek = self.kek_adapter(&real_ws, "lody-host-kek");
            rt_temp
                .rewrap_kek(&real_kek, DEFAULT_KEK_ID)
                .await
                .map_err(|e| map_desktop_runtime_err(&e))?;
        }
        if matches!(
            initial_stage,
            DesktopCreationStage::Prepared | DesktopCreationStage::Rebinding
        ) {
            let key_for_save = entry_key.clone();
            self.mutate_creations_map(|map| {
                if let Some(slot) = map.get_mut(&key_for_save)
                    && matches!(
                        slot.stage,
                        DesktopCreationStage::Prepared | DesktopCreationStage::Rebinding
                    )
                {
                    slot.stage = DesktopCreationStage::Rebound;
                }
                Ok(())
            })
            .await?;
        }

        // Step 3: Idempotent pin commit.
        if !existing_pin_matches {
            self.commit_verified_pin(VerifiedPinProof::from_verified_workspace_create(
                real_ws.clone(),
                GenesisHash::from_bytes(gid),
            ))?;
        }

        // Step 4: Idempotent genesis ledger record persistence.
        let (mut records, existing_pos) = self.load_workspace_records_and_position(&real_ws);
        if let std::collections::btree_map::Entry::Vacant(vacant) = records.entry(0) {
            vacant.insert(entry.genesis_record_hex.clone());
            self.persist_workspace_records(&real_ws, records, existing_pos)?;
        }

        // Step 5: Idempotent unlock & finalize progress marker.
        let real_rt = self
            .resolve_desktop_runtime_for_command(&real_ws, Some(gid))
            .await?;
        if real_rt.is_locked().await || !self.is_workspace_unlocked(&real_ws) {
            let guard = Box::pin(self.unlock_runtime_with_at_rest_key(&real_ws, &real_rt))
                .await
                .map_err(|e| {
                    let mapped = map_desktop_runtime_err(&e);
                    drop(self.handle_runtime_err(&real_ws, e));
                    mapped
                })?;
            self.finish_workspace_unlock_with_guard(&real_ws, guard)
                .await?;
            self.refresh_bound_account_id();
        }

        let key_for_save = entry_key.clone();
        let ws_for_save = real_ws.0.clone();
        self.mutate_creations_map(|map| {
            if let Some(slot) = map.get_mut(&key_for_save) {
                slot.bound_workspace_id = Some(ws_for_save);
                slot.stage = DesktopCreationStage::Completed;
            }
            Ok(())
        })
        .await?;
        drop(self.refresh_and_emit_status(&real_ws).await);

        Ok(json!({
            "workspaceId": real_ws.0,
            "genesisHash": genesis_hash,
            "recorded": true,
        }))
    }

    pub(super) async fn handle_desktop_open(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        self.open_desktop_lease(workspace_id, payload, None).await
    }

    pub(super) async fn open_desktop_lease(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
        read_generation: Option<(u64, u64)>,
    ) -> PortResult<Value> {
        let start_ms = self.clock.now_epoch_ms().as_i64();
        validate_workspace_id(&workspace_id.0)?;
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _ws_guard = ws_lock.lock().await;
        let expected_account = optional_str(payload, "expectedAccountId");
        let acct_res = self.check_expected_account(expected_account).await?;

        let observed = payload.get("observed").filter(|v| v.is_object());
        let observed_genesis = observed
            .and_then(|o| optional_str(o, "genesisHash"))
            .map(ToOwned::to_owned);

        let genesis_hash = match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                if let Some(ref obs_gh) = observed_genesis
                    && obs_gh != &genesis_hash
                {
                    return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                }
                genesis_hash
            }
            Some(WorkspaceSecurityMode::Plaintext) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    reason = "pinned_mode_plaintext",
                    "e2ee desktop_open missing binding"
                );
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
            Some(WorkspaceSecurityMode::Unknown) | None => {
                // Never treat legacy TS `<dataDir>/e2ee/` markers as `local_data_incompatible`
                // on desktop full mode; missing app-server custody is a fresh device (`missing-binding`).
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    reason = "pinned_mode_missing",
                    "e2ee desktop_open missing binding"
                );
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
        };

        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    reason = "missing_store_row",
                    "e2ee desktop_open missing binding"
                );
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                wipe_reason_code(wipe),
            ));
        }
        if stored.custody_blob.is_empty() {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                reason = "empty_custody_blob",
                "e2ee desktop_open missing binding"
            );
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
        self.verify_custody_owner_with_resolution(
            workspace_id,
            &container,
            expected_account,
            &acct_res,
        )?;

        if let Some(generation) = read_generation {
            let AccountResolution::Confirmed(ref account) = acct_res else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_account_mismatch",
                ));
            };
            let view = self.load_retained_ledger_view(gid).await?;
            let retained = view.inspect_state();
            let membership = Self::personal_membership(&retained, &container.device_id, account)?;
            if retained.genesis != gid || membership != container.member_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_identity_mismatch",
                ));
            }
            self.check_read_generation(workspace_id, generation)?;
        }

        if let Some(obs) = observed
            && !stored.ledger_checkpoint_cbor.is_empty()
            && let Ok(ckpt) = LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
            && let Some(obs_len) = obs.get("length").and_then(Value::as_u64)
            && let Some(obs_head) = optional_str(obs, "headHash")
            && obs_len == ckpt.length
            && obs_head != hex::encode(ckpt.head)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_local-evidence-conflict",
            ));
        }

        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let mut did_unlock = false;
        let unlock_start_ms = self.clock.now_epoch_ms().as_i64();
        if rt.is_locked().await || !self.is_workspace_unlocked(workspace_id) {
            did_unlock = true;
            if let Some(generation) = read_generation {
                self.check_read_runtime(workspace_id, generation, &rt)?;
            }
            let unlocked = Box::pin(self.unlock_runtime_with_at_rest_key(workspace_id, &rt)).await;
            if let Some(generation) = read_generation {
                self.check_read_runtime(workspace_id, generation, &rt)?;
            }
            let guard = unlocked.map_err(|e| {
                let mapped = map_desktop_runtime_err(&e);
                drop(self.handle_runtime_err(workspace_id, e));
                mapped
            })?;
            self.finish_workspace_unlock_with_guard(workspace_id, guard)
                .await?;
            self.refresh_bound_account_id();
        }
        let unlock_ms = if did_unlock {
            u64::try_from(
                self.clock
                    .now_epoch_ms()
                    .as_i64()
                    .saturating_sub(unlock_start_ms)
                    .max(0),
            )
            .unwrap_or(0)
        } else {
            0
        };

        let reader_owner = match optional_str(payload, "readerOwner") {
            Some(owner) => owner.to_owned(),
            None => random_uuid_v4()?,
        };
        let reader_account = expected_account
            .map(ToOwned::to_owned)
            .or_else(|| match &acct_res {
                AccountResolution::Confirmed(a) | AccountResolution::OfflineCached(a) => {
                    Some(a.clone())
                }
                AccountResolution::OfflineUnknown | AccountResolution::SignedOut => None,
            });
        if let Some(generation) = read_generation {
            self.check_read_runtime(workspace_id, generation, &rt)?;
        }
        self.desktop_readers
            .write()
            .entry(workspace_id.clone())
            .or_default()
            .insert(reader_owner.clone(), reader_account.clone());

        let status_start_ms = self.clock.now_epoch_ms().as_i64();
        let status = self
            .build_desktop_runtime_status(
                workspace_id,
                Some(reader_owner),
                expected_account,
                Some(&acct_res),
            )
            .await?;
        let now_ms = self.clock.now_epoch_ms().as_i64();
        let status_ms = u64::try_from(now_ms.saturating_sub(status_start_ms).max(0)).unwrap_or(0);
        let duration_ms = u64::try_from(now_ms.saturating_sub(start_ms).max(0)).unwrap_or(0);
        let status_state = status.get("state").and_then(Value::as_str).unwrap_or("");
        let can_seal_writes = status
            .get("canSealWrites")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let active_epoch = status
            .get("activeEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            did_unlock,
            unlock_ms,
            status_ms,
            duration_ms,
            state = status_state,
            can_seal_writes,
            active_epoch,
            "e2ee desktop_open completed"
        );
        if read_generation.is_none() {
            self.maybe_spawn_open_key_round(workspace_id, reader_account.as_deref(), &status);
        }
        Ok(status)
    }

    pub(super) fn release_desktop_reader_lease(
        &self,
        workspace_id: &WorkspaceId,
        reader_owner: Option<&str>,
    ) {
        let closed = {
            let mut readers_map = self.desktop_readers.write();
            if let Some(entries) = readers_map.get_mut(workspace_id) {
                if let Some(owner) = reader_owner {
                    entries.remove(owner);
                } else {
                    entries.clear();
                }
                if entries.is_empty() {
                    readers_map.remove(workspace_id);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if closed {
            self.unsealed_deks.write().evict_workspace(workspace_id);
            self.open_key_rounds.cancel_workspace(workspace_id);
            self.prune_expired_feature_originals(workspace_id);
            self.notify_desktop_readers_closed(workspace_id);
        }
    }

    pub(super) async fn handle_desktop_close(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let expected_account = optional_str(payload, "expectedAccountId");
        if let Some(exp) = expected_account
            && let AccountResolution::Confirmed(current) = self.resolve_account().await
            && current != exp
        {
            return Ok(json!({ "workspaceId": workspace_id.0, "closed": false }));
        }

        let reader_owner = optional_str(payload, "readerOwner");
        self.release_desktop_reader_lease(workspace_id, reader_owner);
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            has_reader_owner = reader_owner.is_some(),
            "e2ee desktop_close completed"
        );

        Ok(json!({ "workspaceId": workspace_id.0, "closed": true }))
    }

    fn has_matching_desktop_reader(
        &self,
        workspace_id: &WorkspaceId,
        expected_account: Option<&str>,
        acct_res: &AccountResolution,
    ) -> bool {
        let (matched, closed) = {
            let mut readers_map = self.desktop_readers.write();
            if let Some(entries) = readers_map.get_mut(workspace_id) {
                if let AccountResolution::Confirmed(ref curr) = *acct_res {
                    entries.retain(|_, acct| acct.as_deref().is_none_or(|a| a == curr));
                }
                if let Some(exp) = expected_account.map(str::trim).filter(|s| !s.is_empty()) {
                    entries.retain(|_, acct| acct.as_deref().is_none_or(|a| a == exp));
                }
                let matched = !entries.is_empty();
                if !matched {
                    readers_map.remove(workspace_id);
                }
                (matched, !matched)
            } else {
                (false, false)
            }
        };
        if closed {
            self.unsealed_deks.write().evict_workspace(workspace_id);
            self.open_key_rounds.cancel_workspace(workspace_id);
            self.notify_desktop_readers_closed(workspace_id);
        }
        matched
    }

    pub(super) async fn handle_desktop_status(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let expected_account = optional_str(payload, "expectedAccountId");
        let acct_res = self.check_expected_account(expected_account).await?;

        let has_matching_reader =
            self.has_matching_desktop_reader(workspace_id, expected_account, &acct_res);
        if !has_matching_reader {
            return match self.pinned_mode(workspace_id) {
                Some(WorkspaceSecurityMode::Encrypted { .. }) => Err(PortError::with_code(
                    lody_ports::ErrorCode::E2eeNotOpen,
                    "e2ee_not_open",
                )),
                _ => Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                )),
            };
        }
        let reader_owner = optional_str(payload, "readerOwner").map(ToOwned::to_owned);
        self.build_desktop_runtime_status(
            workspace_id,
            reader_owner,
            expected_account,
            Some(&acct_res),
        )
        .await
    }

    pub(super) async fn handle_desktop_refresh(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let start_ms = self.clock.now_epoch_ms().as_i64();
        validate_workspace_id(&workspace_id.0)?;
        let key_mode = optional_str(payload, "keyMode").unwrap_or("full");
        if !matches!(key_mode, "full" | "receive" | "distribute" | "none") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let expected_account = optional_str(payload, "expectedAccountId");
        let acct_res = self.check_expected_account(expected_account).await?;

        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _ws_guard = ws_lock.lock().await;
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
        else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        };
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let has_matching_reader =
            self.has_matching_desktop_reader(workspace_id, expected_account, &acct_res);
        if !has_matching_reader {
            if let Some(stored) = self
                .store
                .load(&self.custody_scope(gid))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("{e}")))?
                && let Some(wipe) = stored.safety_flags.effective_wipe_reason()
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    wipe_reason_code(wipe),
                ));
            }
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeNotOpen,
                "e2ee_not_open",
            ));
        }

        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        if rt.is_locked().await {
            self.mark_workspace_unlocked(workspace_id, false);
            if let Ok(snap) = rt.status_snapshot().await
                && let Some(wipe) = snap.wiped_reason.or(snap.pending_wipe)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    wipe_reason_code(wipe),
                ));
            }
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeNotOpen,
                "e2ee_not_open",
            ));
        }

        let ledger_start_ms = self.clock.now_epoch_ms().as_i64();
        match rt.sync_ledger().await {
            Ok(_) => {
                drop(self.refresh_and_emit_status(workspace_id).await);
            }
            Err(err @ RuntimeError::PendingWipe { .. }) => {
                let removed = self.desktop_readers.write().remove(workspace_id);
                self.open_key_rounds.cancel_workspace(workspace_id);
                if removed.is_some_and(|m| !m.is_empty()) {
                    self.notify_desktop_readers_closed(workspace_id);
                }
                let mapped = map_desktop_runtime_err(&err);
                drop(self.handle_runtime_err(workspace_id, err));
                return Err(mapped);
            }
            Err(err @ RuntimeError::UpgradeRequired { .. }) => {
                let mapped = map_desktop_runtime_err(&err);
                drop(self.handle_runtime_err(workspace_id, err));
                return Err(mapped);
            }
            Err(err @ (RuntimeError::Locked | RuntimeError::NotInitialized)) => {
                drop(self.handle_runtime_err(workspace_id, err));
                return Err(PortError::with_code(
                    lody_ports::ErrorCode::E2eeNotOpen,
                    "e2ee_not_open",
                ));
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "desktop_refresh ledger sync error"
                );
                return Err(map_desktop_runtime_err(&err));
            }
        }
        let ledger_sync_ms = u64::try_from(
            self.clock
                .now_epoch_ms()
                .as_i64()
                .saturating_sub(ledger_start_ms)
                .max(0),
        )
        .unwrap_or(0);
        let envelope_start_ms = self.clock.now_epoch_ms().as_i64();
        if key_mode != "none" {
            match rt.sync_envelopes().await {
                Ok(_) => {
                    drop(self.refresh_and_emit_status(workspace_id).await);
                }
                Err(err @ RuntimeError::PendingWipe { .. }) => {
                    let removed = self.desktop_readers.write().remove(workspace_id);
                    self.open_key_rounds.cancel_workspace(workspace_id);
                    if removed.is_some_and(|m| !m.is_empty()) {
                        self.notify_desktop_readers_closed(workspace_id);
                    }
                    let mapped = map_desktop_runtime_err(&err);
                    drop(self.handle_runtime_err(workspace_id, err));
                    return Err(mapped);
                }
                Err(err @ RuntimeError::UpgradeRequired { .. }) => {
                    let mapped = map_desktop_runtime_err(&err);
                    drop(self.handle_runtime_err(workspace_id, err));
                    return Err(mapped);
                }
                Err(err @ (RuntimeError::Locked | RuntimeError::NotInitialized)) => {
                    drop(self.handle_runtime_err(workspace_id, err));
                    return Err(PortError::with_code(
                        lody_ports::ErrorCode::E2eeNotOpen,
                        "e2ee_not_open",
                    ));
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        error = %err,
                        "desktop_refresh envelope sync error"
                    );
                    return Err(map_desktop_runtime_err(&err));
                }
            }
        }
        let envelope_sync_ms = if key_mode != "none" {
            u64::try_from(
                self.clock
                    .now_epoch_ms()
                    .as_i64()
                    .saturating_sub(envelope_start_ms)
                    .max(0),
            )
            .unwrap_or(0)
        } else {
            0
        };
        let status_start_ms = self.clock.now_epoch_ms().as_i64();
        let status = self
            .build_desktop_runtime_status(workspace_id, None, expected_account, Some(&acct_res))
            .await?;
        let now_ms = self.clock.now_epoch_ms().as_i64();
        let status_ms = u64::try_from(now_ms.saturating_sub(status_start_ms).max(0)).unwrap_or(0);
        let duration_ms = u64::try_from(now_ms.saturating_sub(start_ms).max(0)).unwrap_or(0);
        let status_state = status.get("state").and_then(Value::as_str).unwrap_or("");
        let can_seal_writes = status
            .get("canSealWrites")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let active_epoch = status
            .get("activeEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            key_mode,
            ledger_sync_ms,
            envelope_sync_ms,
            status_ms,
            duration_ms,
            state = status_state,
            can_seal_writes,
            active_epoch,
            "e2ee desktop_refresh completed"
        );
        Ok(status)
    }

    pub(super) async fn handle_desktop_read_identity(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let account_id = require_str(payload, "accountId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let ws_raw = optional_str(payload, "workspaceId").unwrap_or(&workspace_id.0);
        validate_workspace_id(ws_raw)?;
        let ws = WorkspaceId(ws_raw.to_string());
        let _acct_res = self.check_expected_account(Some(account_id)).await?;

        let genesis_hash = match self.pinned_mode(&ws) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
        };
        let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if stored.custody_blob.is_empty() || stored.safety_flags.effective_wipe_reason().is_some() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        }
        let container = CustodyContainer::decode(&stored.custody_blob)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if container.wiped || container.user_id != Self::account_user_id_bytes(account_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        }

        Ok(json!({
            "workspaceId": ws.0,
            "genesisHash": genesis_hash,
        }))
    }

    pub(super) async fn handle_desktop_upgrade_halt(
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
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if !stored.custody_blob.is_empty()
            && let Ok(container) = CustodyContainer::decode(&stored.custody_blob)
        {
            let acct_res = self.resolve_account().await;
            self.verify_custody_owner_with_resolution(workspace_id, &container, None, &acct_res)?;
        }
        let upgrade_required_at = stored
            .safety_flags
            .upgrade_halts
            .first()
            .map(|h| h.position);
        Ok(json!({ "upgradeRequiredAt": upgrade_required_at }))
    }

    pub(super) async fn handle_desktop_ingest_ledger_records(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let ws_guard = ws_lock.lock().await;
        let page = payload.get("page").unwrap_or(payload);
        let page_ws = require_str(page, "workspaceId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let page_genesis = require_str(page, "genesisHash")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let start_index = page
            .get("startIndex")
            .and_then(Value::as_u64)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let records_arr = page
            .get("recordsHex")
            .and_then(Value::as_array)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        if records_arr.len() > MAX_HISTORY_PAGE_RECORDS {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let ckpt_obj = page
            .get("checkpoint")
            .filter(|v| v.is_object())
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let ckpt_length = ckpt_obj
            .get("length")
            .and_then(Value::as_u64)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let ckpt_head_hex = require_str(ckpt_obj, "headHash")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let ckpt_head = decode_hex_32(ckpt_head_hex, "checkpoint.headHash")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let position_str = require_str(page, "position")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?
            .to_string();

        let pinned_genesis = match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
        };
        if page_ws != workspace_id.0 || page_genesis != pinned_genesis {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let page_end = start_index
            .checked_add(records_arr.len() as u64)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        if page_end > ckpt_length {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let expected_prefix = format!("p1:{}:{page_end}:", workspace_id.0);
        if !position_str.starts_with(&expected_prefix) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }

        let mut raw_records: Vec<(u64, String, Vec<u8>)> = Vec::with_capacity(records_arr.len());
        for (idx, item) in records_arr.iter().enumerate() {
            let Some(rec_hex) = item.as_str() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_invalid-input",
                ));
            };
            if rec_hex.is_empty() || rec_hex.len() > MAX_RECORD_HEX_CHARS {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_invalid-input",
                ));
            }
            let bytes = hex::decode(rec_hex)
                .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
            raw_records.push((start_index + idx as u64, rec_hex.to_string(), bytes));
        }

        if page_end == ckpt_length
            && let Some((_, _, last_bytes)) = raw_records.last()
        {
            let computed = hash_record_bytes(last_bytes, &ProtocolProfile::LODY_V1)
                .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-ledger"))?;
            if computed != ckpt_head {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_invalid-ledger",
                ));
            }
        }

        let gid = decode_hex_32(&pinned_genesis, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let mut stored: GroupLocalState = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        if stored.ledger_checkpoint_cbor.is_empty() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        }
        let ckpt = LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor)
            .map_err(|e| map_desktop_runtime_err(&e))?;
        if start_index > ckpt.length {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }

        let current_view = self.restore_retained_runtime(&ckpt)?;

        let (mut known_records, existing_pos) =
            self.load_workspace_records_and_position(workspace_id);
        for (pos, rec_hex, _) in &raw_records {
            if let Some(prev) = known_records.get(pos)
                && prev != rec_hex
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_local-evidence-conflict",
                ));
            }
        }

        if ckpt_length <= ckpt.length
            && !current_view.has_verified_tip(LedgerTip {
                head: ckpt_head,
                length: ckpt_length,
            })
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_local-evidence-conflict",
            ));
        }

        if page_end <= ckpt.length {
            let mut updated_any = false;
            for (pos, rec_hex, _) in raw_records {
                if let std::collections::btree_map::Entry::Vacant(entry) = known_records.entry(pos)
                {
                    entry.insert(rec_hex);
                    updated_any = true;
                }
            }
            if updated_any || existing_pos.is_none() {
                self.persist_workspace_records(workspace_id, known_records, Some(position_str))?;
            }
            return self
                .build_desktop_runtime_status(workspace_id, None, None, None)
                .await;
        }

        let suffix: Vec<&[u8]> = raw_records
            .iter()
            .filter(|(pos, _, _)| *pos >= ckpt.length)
            .map(|(_, _, bytes)| bytes.as_slice())
            .collect();
        let last_suffix_bytes = suffix
            .last()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        let page_head = hash_record_bytes(last_suffix_bytes, &ProtocolProfile::LODY_V1)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-ledger"))?;
        let new_view = match self.verifier.extend_ledger(
            &current_view,
            &suffix,
            LedgerTip {
                head: page_head,
                length: page_end,
            },
        ) {
            Ok(v) => v,
            Err(err) if err.code == LedgerErrorCode::UpgradeRequired => {
                let halt_pos = err.position.unwrap_or(ckpt.length);
                let halt_head = raw_records
                    .iter()
                    .find(|(pos, _, _)| *pos == halt_pos)
                    .and_then(|(_, _, b)| hash_record_bytes(b, &ProtocolProfile::LODY_V1).ok())
                    .unwrap_or(page_head);
                let expected_rev = stored.rev;
                stored.upgrade_required = true;
                stored.safety_flags.upgrade_halts.push(UpgradeHalt {
                    position: halt_pos,
                    head: halt_head,
                    required_version: err.required_version,
                    required_capabilities: err.required_capabilities.clone(),
                    detail: err.to_string(),
                });
                let _rev = self
                    .store
                    .save_atomic(&scope, Some(expected_rev), &stored)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                return self
                    .build_desktop_runtime_status(workspace_id, None, None, None)
                    .await;
            }
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "e2ee_invalid-ledger",
                ));
            }
        };

        let retained = new_view
            .export_retained_state(None)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let next_ckpt = LedgerCheckpointPayload {
            genesis: gid,
            head: retained.head,
            length: retained.length,
            state_digest: retained.state_digest,
            retained_state_v7: retained.bytes,
        };
        let expected_rev = stored.rev;
        stored.ledger_checkpoint_cbor = next_ckpt
            .encode()
            .map_err(|e| map_desktop_runtime_err(&e))?;
        // Records an older version could not read are verified now.
        stored.safety_flags.upgrade_halts.retain(|halt| {
            !new_view.has_verified_tip(LedgerTip {
                head: halt.head,
                length: halt.position + 1,
            })
        });
        stored.upgrade_required = !stored.safety_flags.upgrade_halts.is_empty();
        match self
            .store
            .save_atomic(&scope, Some(expected_rev), &stored)
            .await
        {
            Ok(_rev) => {}
            // A background key round synced the ledger meanwhile: apply the page to what it saved.
            Err(StoreError::Conflict { .. }) => {
                drop(ws_guard);
                return Box::pin(self.handle_desktop_ingest_ledger_records(workspace_id, payload))
                    .await;
            }
            Err(e) => return Err(PortError::new(PortErrorKind::Internal, e.to_string())),
        }

        for (pos, rec_hex, _) in raw_records {
            known_records.insert(pos, rec_hex);
        }
        self.persist_workspace_records(workspace_id, known_records, Some(position_str))?;

        let rt = self
            .resolve_desktop_runtime_for_command(workspace_id, Some(gid))
            .await?;
        if let Ok(guard) = Box::pin(self.unlock_runtime_with_at_rest_key(workspace_id, &rt)).await {
            drop(
                self.finish_workspace_unlock_with_guard(workspace_id, guard)
                    .await,
            );
        }
        self.build_desktop_runtime_status(workspace_id, None, None, None)
            .await
    }

    pub(super) async fn handle_desktop_ledger_view(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let status = self
            .build_desktop_runtime_status(workspace_id, None, None, None)
            .await?;
        let genesis_hash = status
            .get("genesisHash")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                PortError::with_code(
                    lody_ports::ErrorCode::E2eeMissingBinding,
                    "e2ee_missing-binding",
                )
            })?;
        let gid = decode_hex_32(genesis_hash, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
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
        let (records, _) = self.load_workspace_records_and_position(workspace_id);
        let mut records_hex = Vec::with_capacity(records.len());
        let mut record_positions = Vec::with_capacity(records.len());
        for (pos, rec_hex) in records {
            record_positions.push(pos);
            records_hex.push(rec_hex);
        }

        Ok(json!({
            "status": status,
            "stateHex": hex::encode(&ckpt.retained_state_v7),
            "recordsHex": records_hex,
            "recordPositions": record_positions,
        }))
    }

    pub(super) async fn handle_desktop_e2ee_action(
        &self,
        workspace_id: &WorkspaceId,
        action: E2eeAction,
        payload: &Value,
    ) -> PortResult<Value> {
        match action {
            E2eeAction::DesktopPrepareCreation => {
                self.handle_desktop_prepare_creation(payload).await
            }
            E2eeAction::DesktopRecordCreated => {
                Box::pin(self.handle_desktop_record_created(workspace_id, payload)).await
            }
            E2eeAction::DesktopOpen => self.handle_desktop_open(workspace_id, payload).await,
            E2eeAction::DesktopClose => self.handle_desktop_close(workspace_id, payload).await,
            E2eeAction::DesktopStatus => self.handle_desktop_status(workspace_id, payload).await,
            E2eeAction::DesktopRefresh => self.handle_desktop_refresh(workspace_id, payload).await,
            E2eeAction::DesktopReadIdentity => {
                self.handle_desktop_read_identity(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopUpgradeHalt => self.handle_desktop_upgrade_halt(workspace_id).await,
            E2eeAction::DesktopIngestLedgerRecords => {
                Box::pin(self.handle_desktop_ingest_ledger_records(workspace_id, payload)).await
            }
            E2eeAction::DesktopLedgerView => self.handle_desktop_ledger_view(workspace_id).await,
            E2eeAction::DesktopResetIdentity => {
                self.handle_desktop_reset_identity(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopContentStreamsToken => {
                self.handle_desktop_content_streams_token(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopPrivate => {
                Box::pin(self.desktop_private(workspace_id, payload)).await
            }
            E2eeAction::DesktopSeal => self.handle_desktop_seal(workspace_id, payload).await,
            E2eeAction::DesktopOpenContent => {
                self.handle_desktop_open_content(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopPrepareDispatch => {
                self.handle_desktop_prepare_dispatch(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopAcceptDispatchResponse => {
                self.handle_desktop_accept_dispatch_response(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopPrepareFeatureRpc => {
                self.handle_desktop_prepare_feature_rpc(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopAcceptFeatureRpcResponse => {
                self.handle_desktop_accept_feature_rpc_response(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopSignPermissionResponse => {
                self.handle_desktop_sign_permission_response(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopSignScheduleDeclaration => {
                self.handle_desktop_sign_schedule_declaration(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopSignForkClaimResolution => {
                self.handle_desktop_sign_fork_claim_resolution(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopPrepareLocalAgent => {
                self.handle_desktop_prepare_local_agent(workspace_id).await
            }
            E2eeAction::DesktopAdmitLocalAgent => {
                self.handle_desktop_admit_local_agent(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopResetLocalAgent => {
                self.handle_desktop_reset_local_agent(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopRequestAccountPairing => {
                self.handle_desktop_request_account_pairing(payload).await
            }
            E2eeAction::DesktopAccountPairingRequest => {
                self.handle_desktop_account_pairing_request(payload).await
            }
            E2eeAction::DesktopCancelAccountPairing => {
                self.handle_desktop_cancel_account_pairing(payload).await
            }
            E2eeAction::DesktopAccountPairingCode => {
                self.handle_desktop_account_pairing_code().await
            }
            E2eeAction::DesktopInspectAccountPairing => {
                self.handle_desktop_inspect_account_pairing(payload).await
            }
            E2eeAction::DesktopApproveAccountPairing => {
                self.handle_desktop_approve_account_pairing(payload).await
            }
            E2eeAction::DesktopDeclineAccountPairing => {
                self.handle_desktop_decline_account_pairing(payload).await
            }
            E2eeAction::DesktopManagementState => {
                self.handle_desktop_management_state(workspace_id).await
            }
            E2eeAction::DesktopUpdateKeys => self.handle_desktop_update_keys(workspace_id).await,
            E2eeAction::DesktopRevokeDevice => {
                self.handle_desktop_revoke_device(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopRevokeDeviceAndRotate => {
                self.handle_desktop_revoke_device_and_rotate(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopCreateMemberInvitation => {
                Box::pin(self.handle_desktop_create_member_invitation(workspace_id, payload)).await
            }
            E2eeAction::DesktopRevokeMemberInvitation => {
                Box::pin(self.handle_desktop_revoke_member_invitation(workspace_id, payload)).await
            }
            E2eeAction::DesktopPrepareMemberJoin => {
                Box::pin(self.handle_desktop_prepare_member_join(workspace_id, payload)).await
            }
            E2eeAction::DesktopClaimMemberJoin => {
                Box::pin(self.handle_desktop_claim_member_join(workspace_id, payload)).await
            }
            E2eeAction::DesktopCancelPendingMemberJoin => {
                Box::pin(self.handle_desktop_cancel_pending_member_join(workspace_id, payload))
                    .await
            }
            E2eeAction::DesktopApproveMemberJoin => {
                Box::pin(self.handle_desktop_approve_member_join(workspace_id, payload)).await
            }
            E2eeAction::DesktopRejectMemberJoin => {
                Box::pin(self.handle_desktop_reject_member_join(workspace_id, payload)).await
            }
            E2eeAction::DesktopRetryMemberKeyDelivery => {
                Box::pin(self.handle_desktop_retry_member_key_delivery(workspace_id, payload)).await
            }
            E2eeAction::DesktopRemoveMember => {
                Box::pin(self.handle_desktop_remove_member(workspace_id, payload)).await
            }
            E2eeAction::DesktopSetMemberRole => {
                Box::pin(self.handle_desktop_set_member_role(workspace_id, payload)).await
            }
            E2eeAction::DesktopTransferOwnership => {
                Box::pin(self.handle_desktop_transfer_ownership(workspace_id, payload)).await
            }
            E2eeAction::DesktopReadMachineSharing => {
                Box::pin(self.handle_desktop_read_machine_sharing(workspace_id, payload)).await
            }
            E2eeAction::DesktopUpdateMachineSharing => {
                Box::pin(self.handle_desktop_update_machine_sharing(workspace_id, payload)).await
            }
            E2eeAction::DesktopBeginRemoteMachinePairing => {
                Box::pin(self.handle_desktop_begin_remote_machine_pairing(workspace_id, payload))
                    .await
            }
            E2eeAction::DesktopInspectRemoteMachinePairing => {
                Box::pin(self.handle_desktop_inspect_remote_machine_pairing(workspace_id, payload))
                    .await
            }
            E2eeAction::DesktopApproveRemoteMachinePairing => {
                Box::pin(self.handle_desktop_approve_remote_machine_pairing(workspace_id, payload))
                    .await
            }
            E2eeAction::DesktopCancelRemoteMachinePairing => {
                Box::pin(self.handle_desktop_cancel_remote_machine_pairing(workspace_id, payload))
                    .await
            }
            E2eeAction::DesktopPendingMemberJoin => {
                Box::pin(self.handle_desktop_pending_member_join(workspace_id)).await
            }
            E2eeAction::DesktopMemberJoinRequests => {
                Box::pin(self.handle_desktop_member_join_requests(workspace_id)).await
            }
            E2eeAction::DesktopMemberKeyDeliveries => {
                Box::pin(self.handle_desktop_member_key_deliveries(workspace_id)).await
            }
            E2eeAction::DesktopRecoveryReplacementPlan => {
                self.handle_desktop_recovery_replacement_plan().await
            }
            E2eeAction::DesktopRecentAccountSecurityEvents => {
                self.handle_desktop_recent_account_security_events().await
            }
            E2eeAction::DesktopRecoveryPasskeyAvailable => {
                self.handle_desktop_recovery_passkey_available().await
            }
            E2eeAction::DesktopRecoveryPasskeyDefaultLabel => {
                self.handle_desktop_recovery_passkey_default_label().await
            }
            E2eeAction::DesktopCreateRecoveryVault => {
                self.handle_desktop_create_recovery_vault(payload).await
            }
            E2eeAction::DesktopSaveRecoveryVaultFile => {
                self.handle_desktop_save_recovery_vault_file(payload).await
            }
            E2eeAction::DesktopSetRecoveryPassword => {
                self.handle_desktop_set_recovery_password(payload).await
            }
            E2eeAction::DesktopRemoveRecoveryPassword => {
                self.handle_desktop_remove_recovery_password(payload).await
            }
            E2eeAction::DesktopSetupWorkspaceRecovery => {
                self.handle_desktop_setup_workspace_recovery(workspace_id, payload)
                    .await
            }
            E2eeAction::DesktopSetupRecoveryForWorkspaces => {
                self.handle_desktop_setup_recovery_for_workspaces(payload)
                    .await
            }
            E2eeAction::DesktopListRecoveryPasskeys => {
                self.handle_desktop_list_recovery_passkeys(payload).await
            }
            E2eeAction::DesktopAddRecoveryPasskey => {
                self.handle_desktop_add_recovery_passkey(payload).await
            }
            E2eeAction::DesktopRemoveRecoveryPasskey => {
                self.handle_desktop_remove_recovery_passkey(payload).await
            }
            E2eeAction::DesktopBeginRecoveryReplacement => {
                self.handle_desktop_begin_recovery_replacement().await
            }
            E2eeAction::DesktopReplaceRecoveryVault => {
                self.handle_desktop_replace_recovery_vault(payload).await
            }
            E2eeAction::DesktopContinueRecoveryReplacement => {
                self.handle_desktop_continue_recovery_replacement(payload)
                    .await
            }
            E2eeAction::DesktopAbandonRecoveryReplacement => {
                self.handle_desktop_abandon_recovery_replacement().await
            }
            E2eeAction::DesktopInspectRecoveryFile => {
                self.handle_desktop_inspect_recovery_file().await
            }
            E2eeAction::DesktopRestoreFromRecoveryFile => {
                self.handle_desktop_restore_from_recovery_file(payload)
                    .await
            }
            E2eeAction::PinSecurityMode
            | E2eeAction::Status
            | E2eeAction::GetState
            | E2eeAction::CreateGroup
            | E2eeAction::SyncLedger
            | E2eeAction::SyncEnvelopes
            | E2eeAction::PairInitiate
            | E2eeAction::PairApprove
            | E2eeAction::PairComplete
            | E2eeAction::PairListPending
            | E2eeAction::PairWithdraw
            | E2eeAction::PairDecline
            | E2eeAction::InviteMember
            | E2eeAction::AdmitMember
            | E2eeAction::RotateEpoch
            | E2eeAction::ResumePendingRotations
            | E2eeAction::RevokeDevice
            | E2eeAction::RemoveMember
            | E2eeAction::ListDevices
            | E2eeAction::WriteDeviceNote
            | E2eeAction::ExportNotificationKeys
            | E2eeAction::RpcSecretSend
            | E2eeAction::AgentConfig
            | E2eeAction::VaultCreate
            | E2eeAction::VaultUnlock
            | E2eeAction::VaultAddSlot
            | E2eeAction::VaultRemoveSlot
            | E2eeAction::RewrapKek
            | E2eeAction::Lock
            | E2eeAction::Unlock
            | E2eeAction::CompletePendingWipe
            | E2eeAction::ResetRevokedIdentity
            | E2eeAction::SecurityCode => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported e2ee action '{}'", action.as_str()),
            )),
        }
    }
}

pub(super) fn desktop_readers_map() -> BTreeMap<WorkspaceId, BTreeMap<String, Option<String>>> {
    BTreeMap::new()
}

#[cfg(test)]
#[path = "desktop_content_rpc_tests.rs"]
mod desktop_content_rpc_tests;

#[cfg(test)]
#[path = "desktop_pairing_management_tests.rs"]
mod desktop_pairing_management_tests;

#[cfg(test)]
#[path = "desktop_recovery_tests.rs"]
mod desktop_recovery_tests;
