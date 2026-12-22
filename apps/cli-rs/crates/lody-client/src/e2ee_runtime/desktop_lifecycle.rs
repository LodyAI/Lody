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

use super::custody::unseal_custody_blob;
use super::lifecycle::{WorkspaceE2eeSlot, map_runtime_err};
use super::pins::VerifiedPinProof;
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::ClientE2eeEngine;
use crate::util::{decode_hex_32, optional_str, random_bytes, random_uuid_v4, require_str};
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::loro_e2ee_core::protocol::ledger::state_v7::RetainedStateExpectation;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    DeviceKind, LedgerErrorCode, LedgerTip, Role,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    CustodyContainer, CustodyScope, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, GroupLocalState,
    LedgerCheckpointPayload, RuntimeError, SimControlCloud, UpgradeHalt, WipeReason,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

const DESKTOP_CREATIONS_FILE: &str = "e2ee_desktop_creations.json";
const DESKTOP_RECORDS_DIR: &str = "e2ee_ledger_records";
const MAX_HISTORY_PAGE_RECORDS: usize = 512;
const MAX_RECORD_HEX_CHARS: usize = 16_384;
static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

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
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PersistedDesktopCreations {
    v: u32,
    entries: BTreeMap<String, PendingDesktopCreation>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PersistedLedgerRecords {
    v: u32,
    records: BTreeMap<u64, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<String>,
}

fn creation_key(account_id: &str, request_id: &str) -> String {
    format!("{account_id}\0{request_id}")
}

fn validate_workspace_id(raw: &str) -> PortResult<()> {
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
    let valid_edge = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !valid_edge(bytes[0]) || !valid_edge(bytes[bytes.len() - 1]) {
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

fn validate_uuid_v4_like(raw: &str) -> PortResult<()> {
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

fn write_private_json_atomic<T: Serialize>(path: &Path, value: &T) -> PortResult<()> {
    let parent = path.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid path: {}", path.display()),
        )
    })?;
    fs::create_dir_all(parent)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("mkdir failed: {e}")))?;
    let bytes = serde_json::to_vec(value)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("serialize failed: {e}")))?;
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".{}.tmp.{}.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("e2ee"),
        std::process::id(),
        seq
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        drop(fs::remove_file(&tmp));
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("write {} failed: {err}", path.display()),
        ));
    }
    Ok(())
}

fn workspace_records_path(scoped_dir: &Path, workspace_id: &WorkspaceId) -> PathBuf {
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

fn wipe_reason_code(reason: WipeReason) -> &'static str {
    match reason {
        WipeReason::DeviceRevoked => "e2ee_device_revoked",
        WipeReason::MemberRemoved => "e2ee_member_removed",
    }
}

fn map_desktop_runtime_err(err: &RuntimeError) -> PortError {
    match err {
        RuntimeError::PendingWipe { reason } => {
            PortError::new(PortErrorKind::Forbidden, wipe_reason_code(*reason))
        }
        RuntimeError::UpgradeRequired { .. } => {
            PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade-required")
        }
        other => map_runtime_err(other),
    }
}

impl LoroE2eeRuntimeEngine {
    async fn load_creations_map(&self) -> PortResult<BTreeMap<String, PendingDesktopCreation>> {
        let mut mem = self.pending_desktop_creations.lock().await;
        if mem.is_empty()
            && let Some(dir) = self.pins.scoped_dir()
        {
            let path = dir.join(DESKTOP_CREATIONS_FILE);
            if path.exists()
                && let Ok(raw) = fs::read(&path)
                && let Ok(parsed) = serde_json::from_slice::<PersistedDesktopCreations>(&raw)
            {
                *mem = parsed.entries;
            }
        }
        Ok(mem.clone())
    }

    async fn save_creations_map(
        &self,
        entries: BTreeMap<String, PendingDesktopCreation>,
    ) -> PortResult<()> {
        let mut mem = self.pending_desktop_creations.lock().await;
        if let Some(dir) = self.pins.scoped_dir() {
            let path = dir.join(DESKTOP_CREATIONS_FILE);
            write_private_json_atomic(
                &path,
                &PersistedDesktopCreations {
                    v: 1,
                    entries: entries.clone(),
                },
            )?;
        }
        *mem = entries;
        Ok(())
    }

    fn load_workspace_records_and_position(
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
                if let Some(ref pos) = parsed.position {
                    self.desktop_ledger_positions
                        .write()
                        .insert(workspace_id.clone(), pos.clone());
                }
                return (parsed.records, parsed.position);
            }
        }
        (BTreeMap::new(), cached_pos)
    }

    fn persist_workspace_records(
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
        if let Some(pos) = position {
            self.desktop_ledger_positions
                .write()
                .insert(workspace_id.clone(), pos);
        }
        Ok(())
    }

    async fn resolve_effective_account_id(&self) -> Option<String> {
        if let Ok(acct) = self.current_account_id().await {
            return Some(acct);
        }
        if let Some(uid) = self.control_backend.auth_and_access().cached_user_id() {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
        self.last_bound_account_id.read().clone()
    }

    async fn check_expected_account(&self, expected: Option<&str>) -> PortResult<()> {
        let Some(expected) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        if let Some(current) = self.resolve_effective_account_id().await
            && current != expected
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_account_mismatch",
            ));
        }
        Ok(())
    }

    fn custody_scope(&self, group_id: GroupId) -> CustodyScope {
        CustodyScope {
            server_id: self
                .control_backend
                .profile()
                .server_id
                .as_str()
                .to_string(),
            group_id,
        }
    }

    async fn build_desktop_runtime_status(
        &self,
        workspace_id: &WorkspaceId,
        reader_owner: Option<String>,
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
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                wipe_reason_code(wipe),
            ));
        }
        if stored.custody_blob.is_empty() {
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
        let ckpt = if stored.ledger_checkpoint_cbor.is_empty() {
            None
        } else {
            LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor).ok()
        };

        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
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
                let expected = RetainedStateExpectation {
                    genesis: c.genesis,
                    position: c.length.saturating_sub(1),
                    head: c.head,
                    state_digest: Some(c.state_digest),
                    supported_capabilities: None,
                };
                self.verifier
                    .restore_retained_state(
                        &c.retained_state_v7,
                        &expected,
                        &ProtocolProfile::LODY_V1,
                    )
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
            obj["signingPublicKey"] = json!(spk);
        }
        if let Some(owner) = reader_owner {
            obj["readerOwner"] = json!(owner);
        }
        if let Some(pos) = upgrade_required_at {
            obj["upgradeRequiredAt"] = json!(pos);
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
        self.check_expected_account(Some(&account_id)).await?;

        let key = creation_key(&account_id, &request_id);
        let mut entries = self.load_creations_map().await?;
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
            let kek_ws = existing
                .bound_workspace_id
                .as_deref()
                .map(|w| WorkspaceId(w.to_string()))
                .unwrap_or_else(|| WorkspaceId(existing.temp_workspace_id.clone()));
            drop(
                unseal_custody_blob(self, &kek_ws, &scope, &loaded, false)
                    .await
                    .map_err(|_| {
                        PortError::new(PortErrorKind::Internal, "e2ee_incomplete-local")
                    })?,
            );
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

        let temp_ws = WorkspaceId(format!("create-{request_id}"));
        let setup_cloud = Arc::new(SimControlCloud::default());
        let setup_cfg = E2eeRuntimeConfig::new(
            self.control_backend.profile().server_id.as_str(),
            temp_ws.0.clone(),
            Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
            Arc::clone(&self.store),
            Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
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
        };
        entries.insert(key, entry);
        self.save_creations_map(entries).await?;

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
        if let Some(existing_mode) = self.pinned_mode(&real_ws) {
            match existing_mode {
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: ref pinned,
                } if pinned == &genesis_hash => {
                    if let Ok(Some(loaded)) = self.store.load(&scope).await
                        && !loaded.custody_blob.is_empty()
                    {
                        return Ok(json!({
                            "workspaceId": real_ws.0,
                            "genesisHash": genesis_hash,
                            "recorded": true,
                        }));
                    }
                }
                _ => {
                    return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                }
            }
        }

        let mut entries = self.load_creations_map().await?;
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
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
        };
        let entry = entries
            .get(&entry_key)
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if entry.genesis_hash_hex != genesis_hash {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }
        if let Some(ref bound) = entry.bound_workspace_id
            && bound != &real_ws.0
        {
            return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
        }

        let temp_ws = WorkspaceId(entry.temp_workspace_id.clone());
        let temp_cfg = E2eeRuntimeConfig::new(
            self.control_backend.profile().server_id.as_str(),
            temp_ws.0.clone(),
            Arc::new(SimControlCloud::default()) as Arc<dyn E2eeBackend>,
            Arc::clone(&self.store),
            Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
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

        self.commit_verified_pin(VerifiedPinProof::from_verified_workspace_create(
            real_ws.clone(),
            GenesisHash::from_bytes(gid),
        ))?;

        let mut records = BTreeMap::new();
        records.insert(0, entry.genesis_record_hex.clone());
        self.persist_workspace_records(&real_ws, records, None)?;

        let real_rt = self
            .resolve_runtime_for_command(&real_ws, Some(gid))
            .await?;
        Box::pin(real_rt.unlock()).await.map_err(|e| {
            let mapped = map_desktop_runtime_err(&e);
            drop(self.handle_runtime_err(&real_ws, e));
            mapped
        })?;
        self.finish_workspace_unlock(&real_ws).await?;
        self.refresh_bound_account_id();

        if let Some(slot) = entries.get_mut(&entry_key) {
            slot.bound_workspace_id = Some(real_ws.0.clone());
        }
        self.save_creations_map(entries).await?;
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
        validate_workspace_id(&workspace_id.0)?;
        let expected_account = optional_str(payload, "expectedAccountId");
        self.check_expected_account(expected_account).await?;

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
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                ));
            }
            Some(WorkspaceSecurityMode::Unknown) | None => {
                // Never treat legacy TS `<dataDir>/e2ee/` markers as `local_data_incompatible`
                // on desktop full mode; missing app-server custody is a fresh device (`missing-binding`).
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
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        if let Some(wipe) = stored.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                wipe_reason_code(wipe),
            ));
        }
        if stored.custody_blob.is_empty() {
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
        if let Some(exp_acct) = expected_account
            && container.user_id != Self::account_user_id_bytes(exp_acct)
        {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee_missing-binding",
            ));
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
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        if rt.is_locked().await || !self.is_workspace_unlocked(workspace_id) {
            Box::pin(rt.unlock()).await.map_err(|e| {
                let mapped = map_desktop_runtime_err(&e);
                drop(self.handle_runtime_err(workspace_id, e));
                mapped
            })?;
            self.finish_workspace_unlock(workspace_id).await?;
            self.refresh_bound_account_id();
        }

        let reader_owner = match optional_str(payload, "readerOwner") {
            Some(owner) => owner.to_owned(),
            None => random_uuid_v4()?,
        };
        self.desktop_readers
            .write()
            .entry(workspace_id.clone())
            .or_default()
            .insert(reader_owner.clone());

        self.build_desktop_runtime_status(workspace_id, Some(reader_owner))
            .await
    }

    pub(super) async fn handle_desktop_close(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let expected_account = optional_str(payload, "expectedAccountId");
        if let Some(exp) = expected_account
            && let Some(current) = self.resolve_effective_account_id().await
            && current != exp
        {
            return Ok(json!({ "workspaceId": workspace_id.0, "closed": false }));
        }

        let reader_owner = optional_str(payload, "readerOwner");
        let mut readers_map = self.desktop_readers.write();
        if let Some(set) = readers_map.get_mut(workspace_id) {
            if let Some(owner) = reader_owner {
                set.remove(owner);
            } else {
                set.clear();
            }
            if set.is_empty() {
                readers_map.remove(workspace_id);
            }
        }
        drop(readers_map);

        Ok(json!({ "workspaceId": workspace_id.0, "closed": true }))
    }

    pub(super) async fn handle_desktop_status(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let has_reader = self
            .desktop_readers
            .read()
            .get(workspace_id)
            .is_some_and(|s| !s.is_empty());
        if !has_reader && !self.is_workspace_unlocked(workspace_id) {
            return match self.pinned_mode(workspace_id) {
                Some(WorkspaceSecurityMode::Encrypted { .. }) => {
                    Err(PortError::new(PortErrorKind::Unavailable, "e2ee_not_open"))
                }
                _ => Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_missing-binding",
                )),
            };
        }
        let reader_owner = optional_str(payload, "readerOwner").map(ToOwned::to_owned);
        self.build_desktop_runtime_status(workspace_id, reader_owner)
            .await
    }

    pub(super) async fn handle_desktop_refresh(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let key_mode = optional_str(payload, "keyMode").unwrap_or("full");
        if let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
        {
            let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
            let rt = self
                .resolve_runtime_for_command(workspace_id, Some(gid))
                .await?;
            match rt.sync_ledger().await {
                Ok(_) => {
                    drop(self.refresh_and_emit_status(workspace_id).await);
                }
                Err(
                    err @ (RuntimeError::PendingWipe { .. } | RuntimeError::UpgradeRequired { .. }),
                ) => {
                    let mapped = map_desktop_runtime_err(&err);
                    drop(self.handle_runtime_err(workspace_id, err));
                    return Err(mapped);
                }
                Err(err) => {
                    // Availability first: transient offline/sync errors preserve local status.
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        error = %err,
                        "desktop_refresh transient ledger sync error"
                    );
                }
            }
            if key_mode != "none" {
                match rt.sync_envelopes().await {
                    Ok(_) => {
                        drop(self.refresh_and_emit_status(workspace_id).await);
                    }
                    Err(err @ RuntimeError::PendingWipe { .. }) => {
                        let mapped = map_desktop_runtime_err(&err);
                        drop(self.handle_runtime_err(workspace_id, err));
                        return Err(mapped);
                    }
                    Err(err) => {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %workspace_id.0,
                            error = %err,
                            "desktop_refresh transient envelope sync error"
                        );
                    }
                }
            }
        }
        self.build_desktop_runtime_status(workspace_id, None).await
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
        self.check_expected_account(Some(account_id)).await?;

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
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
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
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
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
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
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

        let expected = RetainedStateExpectation {
            genesis: ckpt.genesis,
            position: ckpt.length.saturating_sub(1),
            head: ckpt.head,
            state_digest: Some(ckpt.state_digest),
            supported_capabilities: None,
        };
        let current_view = self
            .verifier
            .restore_retained_state(
                &ckpt.retained_state_v7,
                &expected,
                &ProtocolProfile::LODY_V1,
            )
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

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
            return self.build_desktop_runtime_status(workspace_id, None).await;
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
                return self.build_desktop_runtime_status(workspace_id, None).await;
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
        let _rev = self
            .store
            .save_atomic(&scope, Some(expected_rev), &stored)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        for (pos, rec_hex, _) in raw_records {
            known_records.insert(pos, rec_hex);
        }
        self.persist_workspace_records(workspace_id, known_records, Some(position_str))?;

        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        drop(rt.unlock().await);
        self.build_desktop_runtime_status(workspace_id, None).await
    }

    pub(super) async fn handle_desktop_ledger_view(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&workspace_id.0)?;
        let status = self
            .build_desktop_runtime_status(workspace_id, None)
            .await?;
        let genesis_hash = status["genesisHash"]
            .as_str()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
        let gid = decode_hex_32(genesis_hash, "genesisHash")?;
        let scope = self.custody_scope(gid);
        let stored = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_missing-binding"))?;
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

    pub(super) async fn handle_desktop_reset_identity(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        if payload.get("confirm").and_then(Value::as_bool) != Some(true) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_invalid-input",
            ));
        }
        let reset_id = require_str(payload, "resetId")
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input"))?;
        validate_uuid_v4_like(reset_id)?;

        let target_ws = optional_str(payload, "workspaceId")
            .map(|w| {
                validate_workspace_id(w)?;
                Ok::<_, PortError>(WorkspaceId(w.to_string()))
            })
            .transpose()?
            .or_else(|| {
                let raw = workspace_id.0.as_str();
                (raw != "__account__" && !raw.is_empty()).then(|| workspace_id.clone())
            });

        let server_id = self
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string();
        let targets: Vec<(WorkspaceId, Option<GroupId>)> = match &target_ws {
            Some(ws) => {
                let gid = match self.pinned_mode(ws) {
                    Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                        decode_hex_32(&genesis_hash, "genesisHash").ok()
                    }
                    _ => None,
                };
                vec![(ws.clone(), gid)]
            }
            None => self
                .pins
                .snapshot()
                .into_iter()
                .filter_map(|(ws, mode)| match mode {
                    WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                        Some((ws, decode_hex_32(&genesis_hash, "genesisHash").ok()))
                    }
                    _ => None,
                })
                .collect(),
        };

        let mut archived_any = false;
        let archive_dir = self
            .pins
            .scoped_dir()
            .map(|dir| dir.join("e2ee_reset_archives").join(reset_id));

        for (ws, maybe_gid) in targets {
            self.desktop_readers.write().remove(&ws);
            let slot = self.workspaces.write().remove(&ws);
            if let Some(WorkspaceE2eeSlot::Encrypted(enc)) = slot {
                drop(enc.runtime.lock().await);
            }
            if let Some(gid) = maybe_gid {
                let scope = self.custody_scope(gid);
                if let Ok(Some(_)) = self.store.load(&scope).await {
                    archived_any = true;
                }
                if let Err(err) = self.store.delete(&scope).await {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("delete custody failed: {err}"),
                    ));
                }
            }
            if self
                .pins
                .remove_pin_for_explicit_reset(&server_id, Some(&ws))?
            {
                archived_any = true;
            }
            self.desktop_ledger_records.write().remove(&ws);
            self.desktop_ledger_positions.write().remove(&ws);
            if let Some(dir) = self.pins.scoped_dir() {
                let rec_path = workspace_records_path(&dir, &ws);
                if rec_path.exists() {
                    if let Some(ref arch) = archive_dir {
                        drop(fs::create_dir_all(arch));
                        if let Some(fname) = rec_path.file_name() {
                            drop(fs::rename(&rec_path, arch.join(fname)));
                        }
                    } else {
                        drop(fs::remove_file(&rec_path));
                    }
                    archived_any = true;
                }
            }
        }

        // Prune matching pending creations so a reset workspace starts fresh.
        let mut creations = self.load_creations_map().await?;
        let before_len = creations.len();
        creations.retain(|_, entry| match &target_ws {
            Some(ws) => entry.bound_workspace_id.as_deref() != Some(ws.0.as_str()),
            None => false,
        });
        if creations.len() != before_len {
            self.save_creations_map(creations).await?;
            archived_any = true;
        }

        let archive = archived_any
            .then(|| archive_dir.map(|p| p.display().to_string()))
            .flatten();
        Ok(json!({ "archive": archive }))
    }
}

pub(super) fn desktop_readers_map() -> BTreeMap<WorkspaceId, BTreeSet<String>> {
    BTreeMap::new()
}
