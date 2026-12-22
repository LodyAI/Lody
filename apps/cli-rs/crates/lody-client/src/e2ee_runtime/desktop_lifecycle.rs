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
use tokio::sync::Mutex as AsyncMutex;

const DESKTOP_CREATIONS_FILE: &str = "e2ee_desktop_creations.json";
const DESKTOP_RECORDS_DIR: &str = "e2ee_ledger_records";
const DESKTOP_RESET_ARCHIVES_DIR: &str = "e2ee_reset_archives";
const DESKTOP_RESET_PLANS_DIR: &str = "e2ee_reset_plans";
const DESKTOP_RESET_RECEIPTS_DIR: &str = "e2ee_reset_receipts";
const MAX_HISTORY_PAGE_RECORDS: usize = 512;
const MAX_RECORD_HEX_CHARS: usize = 16_384;
static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetReceipt {
    v: u32,
    reset_id: String,
    account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPlanTarget {
    workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custody_rev: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custody_blob_sha256: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPlanCreation {
    key: String,
    account_id: String,
    request_id: String,
    genesis_hash_hex: String,
    device_credential_hash: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPlan {
    v: u32,
    reset_id: String,
    account_id: String,
    server_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_workspace_id: Option<String>,
    targets: Vec<ResetPlanTarget>,
    #[serde(default)]
    matching_creations: Vec<ResetPlanCreation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archive: Option<String>,
}

enum AccountResolution {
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

/// Atomically writes a private `0600` JSON file only if it does not already exist,
/// returning the lowercase SHA-256 hex digest of the file bytes on disk.
/// Used for reset archives and durable reset plans so retried resets can never
/// overwrite original key material with post-delete empty/null snapshots.
fn write_private_json_once_sha256<T: Serialize>(path: &Path, value: &T) -> PortResult<String> {
    if path.exists() {
        let existing = fs::read(path).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("read {} failed: {e}", path.display()),
            )
        })?;
        return Ok(sha256_hex(&existing));
    }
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
        ".{}.once.{}.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("e2ee"),
        std::process::id(),
        seq
    ));
    let mut existed = false;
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
        drop(file);
        match fs::hard_link(&tmp, path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                existed = true;
                Ok(())
            }
            Err(err) => Err(err),
        }
    })();
    drop(fs::remove_file(&tmp));
    if let Err(err) = write_res {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("write {} failed: {err}", path.display()),
        ));
    }
    if existed {
        let existing = fs::read(path).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("read {} failed: {e}", path.display()),
            )
        })?;
        return Ok(sha256_hex(&existing));
    }
    Ok(sha256_hex(&bytes))
}

fn write_private_json_once<T: Serialize>(path: &Path, value: &T) -> PortResult<()> {
    let _sha = write_private_json_once_sha256(path, value)?;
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

fn is_transient_unwrap_err(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

fn account_dir_hash(account_id: &str) -> String {
    hex::encode(Sha256::digest(account_id.as_bytes()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn workspace_records_match_genesis(rec_path: &Path, expected_genesis_hash: &str) -> bool {
    let Ok(raw) = fs::read(rec_path) else {
        return true;
    };
    let Ok(parsed) = serde_json::from_slice::<PersistedLedgerRecords>(&raw) else {
        return true;
    };
    let Some(genesis_hex) = parsed.records.get(&0) else {
        return true;
    };
    let Ok(genesis_bytes) = hex::decode(genesis_hex) else {
        return true;
    };
    let Ok(computed) = hash_record_bytes(&genesis_bytes, &ProtocolProfile::LODY_V1) else {
        return true;
    };
    hex::encode(computed) == expected_genesis_hash
}

enum ArchiveReconstruction {
    Valid(ResetPlan),
    Conflict,
    IncompleteOrInvalid(String),
}

fn quarantine_incomplete_archive(archive_dir: &Path, reset_id: &str) -> PortResult<PathBuf> {
    let parent = archive_dir.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid archive dir: {}", archive_dir.display()),
        )
    })?;
    let nonce = hex::encode(random_bytes::<6>()?);
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let target = parent.join(format!("{reset_id}.incomplete-{nonce}-{seq}"));
    fs::rename(archive_dir, &target).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!(
                "quarantine incomplete reset archive {} -> {} failed: {err}",
                archive_dir.display(),
                target.display()
            ),
        )
    })?;
    Ok(target)
}

fn try_reconstruct_plan_from_archive(
    archive_dir: &Path,
    reset_id: &str,
    confirmed_account: &str,
    req_target: Option<&str>,
) -> ArchiveReconstruction {
    let manifest_path = archive_dir.join("manifest.json");
    if !manifest_path.exists() {
        return ArchiveReconstruction::IncompleteOrInvalid("missing manifest.json".to_string());
    }
    let raw_manifest = match fs::read(&manifest_path) {
        Ok(b) => b,
        Err(err) => {
            return ArchiveReconstruction::IncompleteOrInvalid(format!(
                "read manifest.json failed: {err}"
            ));
        }
    };
    let manifest: Value = match serde_json::from_slice(&raw_manifest) {
        Ok(v) => v,
        Err(err) => {
            return ArchiveReconstruction::IncompleteOrInvalid(format!(
                "parse manifest.json failed: {err}"
            ));
        }
    };
    if manifest.get("resetId").and_then(Value::as_str) != Some(reset_id) {
        return ArchiveReconstruction::IncompleteOrInvalid("manifest resetId mismatch".to_string());
    }
    let Some(manifest_account) = manifest.get("accountId").and_then(Value::as_str) else {
        return ArchiveReconstruction::IncompleteOrInvalid(
            "manifest missing accountId".to_string(),
        );
    };
    let manifest_target = match manifest.get("targetWorkspaceId") {
        Some(Value::String(s)) => Some(s.as_str()),
        Some(Value::Null) | None => None,
        _ => {
            return ArchiveReconstruction::IncompleteOrInvalid(
                "manifest invalid targetWorkspaceId".to_string(),
            );
        }
    };
    if manifest_account != confirmed_account || manifest_target != req_target {
        return ArchiveReconstruction::Conflict;
    }
    let Some(server_id) = manifest
        .get("serverId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
    else {
        return ArchiveReconstruction::IncompleteOrInvalid("manifest missing serverId".to_string());
    };
    let Some(archived_ws_arr) = manifest.get("archivedWorkspaces").and_then(Value::as_array) else {
        return ArchiveReconstruction::IncompleteOrInvalid(
            "manifest missing archivedWorkspaces".to_string(),
        );
    };
    let Some(has_pending_creations) = manifest.get("hasPendingCreations").and_then(Value::as_bool)
    else {
        return ArchiveReconstruction::IncompleteOrInvalid(
            "manifest missing hasPendingCreations".to_string(),
        );
    };
    let Some(files_obj) = manifest.get("files").and_then(Value::as_object) else {
        return ArchiveReconstruction::IncompleteOrInvalid(
            "manifest missing files SHA-256 map".to_string(),
        );
    };

    let mut archived_ws_ids: Vec<String> = Vec::with_capacity(archived_ws_arr.len());
    let mut expected_file_names: BTreeSet<String> = BTreeSet::new();
    for item in archived_ws_arr {
        let Some(ws_id) = item.as_str() else {
            return ArchiveReconstruction::IncompleteOrInvalid(
                "manifest archivedWorkspaces contains non-string".to_string(),
            );
        };
        let fname = format!("workspace-{}.json", hex::encode(ws_id.as_bytes()));
        expected_file_names.insert(fname);
        archived_ws_ids.push(ws_id.to_string());
    }
    if has_pending_creations {
        expected_file_names.insert("pending-creations.json".to_string());
    }
    if files_obj.len() != expected_file_names.len()
        || !expected_file_names
            .iter()
            .all(|name| files_obj.contains_key(name))
    {
        return ArchiveReconstruction::IncompleteOrInvalid(
            "manifest files map does not match expected archived entries".to_string(),
        );
    }

    let read_and_verify_file = |fname: &str| -> Result<Vec<u8>, String> {
        let Some(expected_sha) = files_obj.get(fname).and_then(Value::as_str) else {
            return Err(format!("manifest missing SHA-256 for {fname}"));
        };
        if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("manifest invalid SHA-256 for {fname}"));
        }
        let path = archive_dir.join(fname);
        let raw = fs::read(&path).map_err(|err| format!("read {fname} failed: {err}"))?;
        if sha256_hex(&raw) != expected_sha {
            return Err(format!("SHA-256 mismatch for {fname}"));
        }
        Ok(raw)
    };

    let mut targets = Vec::with_capacity(archived_ws_ids.len());
    for ws_id in &archived_ws_ids {
        let fname = format!("workspace-{}.json", hex::encode(ws_id.as_bytes()));
        let raw = match read_and_verify_file(&fname) {
            Ok(b) => b,
            Err(reason) => return ArchiveReconstruction::IncompleteOrInvalid(reason),
        };
        let obj: Value = match serde_json::from_slice(&raw) {
            Ok(v) => v,
            Err(err) => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "parse {fname} failed: {err}"
                ));
            }
        };
        if obj.get("accountId").and_then(Value::as_str) != Some(confirmed_account)
            || obj.get("workspaceId").and_then(Value::as_str) != Some(ws_id.as_str())
        {
            return ArchiveReconstruction::IncompleteOrInvalid(format!(
                "{fname} identity fields invalid"
            ));
        }
        if let Some(target_ws) = req_target
            && ws_id != target_ws
        {
            return ArchiveReconstruction::Conflict;
        }
        let genesis_hash = match obj.get("genesisHash") {
            Some(Value::String(gh)) => {
                if decode_hex_32(gh, "genesisHash").is_err() {
                    return ArchiveReconstruction::IncompleteOrInvalid(format!(
                        "{fname} invalid genesisHash"
                    ));
                }
                Some(gh.clone())
            }
            Some(Value::Null) | None => None,
            _ => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "{fname} malformed genesisHash"
                ));
            }
        };
        let custody_rev = match obj.get("rev") {
            Some(Value::Number(n)) => n.as_u64(),
            Some(Value::Null) | None => None,
            _ => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "{fname} malformed rev"
                ));
            }
        };
        let custody_blob_sha256 = match obj.get("custodyBlobHex") {
            Some(Value::String(hex_str)) => {
                let Ok(bytes) = hex::decode(hex_str) else {
                    return ArchiveReconstruction::IncompleteOrInvalid(format!(
                        "{fname} invalid custodyBlobHex"
                    ));
                };
                if !bytes.is_empty() && CustodyContainer::decode(&bytes).is_err() {
                    return ArchiveReconstruction::IncompleteOrInvalid(format!(
                        "{fname} corrupt custody container"
                    ));
                }
                Some(sha256_hex(&bytes))
            }
            Some(Value::Null) | None => None,
            _ => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "{fname} malformed custodyBlobHex"
                ));
            }
        };
        targets.push(ResetPlanTarget {
            workspace_id: ws_id.clone(),
            genesis_hash,
            custody_rev,
            custody_blob_sha256,
        });
    }

    let mut matching_creations = Vec::new();
    if has_pending_creations {
        let raw = match read_and_verify_file("pending-creations.json") {
            Ok(b) => b,
            Err(reason) => return ArchiveReconstruction::IncompleteOrInvalid(reason),
        };
        let obj: Value = match serde_json::from_slice(&raw) {
            Ok(v) => v,
            Err(err) => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "parse pending-creations.json failed: {err}"
                ));
            }
        };
        if obj.get("accountId").and_then(Value::as_str) != Some(confirmed_account) {
            return ArchiveReconstruction::IncompleteOrInvalid(
                "pending-creations.json accountId mismatch".to_string(),
            );
        }
        let Some(entries_val) = obj.get("entries") else {
            return ArchiveReconstruction::IncompleteOrInvalid(
                "pending-creations.json missing entries".to_string(),
            );
        };
        let entries: Vec<PendingDesktopCreation> = match serde_json::from_value(entries_val.clone())
        {
            Ok(e) => e,
            Err(err) => {
                return ArchiveReconstruction::IncompleteOrInvalid(format!(
                    "parse pending-creations entries failed: {err}"
                ));
            }
        };
        for entry in entries {
            if entry.account_id != confirmed_account
                || decode_hex_32(&entry.genesis_hash_hex, "genesisHashHex").is_err()
            {
                return ArchiveReconstruction::IncompleteOrInvalid(
                    "pending-creations entry invalid".to_string(),
                );
            }
            if let Some(target_ws) = req_target
                && entry.bound_workspace_id.as_deref() != Some(target_ws)
            {
                return ArchiveReconstruction::Conflict;
            }
            let key = creation_key(&entry.account_id, &entry.request_id);
            matching_creations.push(ResetPlanCreation {
                key,
                account_id: entry.account_id,
                request_id: entry.request_id,
                genesis_hash_hex: entry.genesis_hash_hex,
                device_credential_hash: entry.device_credential_hash,
            });
        }
    }

    let archived_any = !targets.is_empty() || !matching_creations.is_empty();
    ArchiveReconstruction::Valid(ResetPlan {
        v: 1,
        reset_id: reset_id.to_string(),
        account_id: confirmed_account.to_string(),
        server_id,
        target_workspace_id: req_target.map(ToOwned::to_owned),
        targets,
        matching_creations,
        archive: archived_any.then(|| archive_dir.display().to_string()),
    })
}

impl LoroE2eeRuntimeEngine {
    fn desktop_creation_lock(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.desktop_creation_locks.write();
        Arc::clone(
            map.entry(key.to_string())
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
                match serde_json::from_slice::<PersistedDesktopCreations>(&raw) {
                    Ok(parsed) => {
                        *mem = parsed.entries;
                    }
                    Err(parse_err) => {
                        let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
                        let ts = self.clock.now_epoch_ms().as_u64();
                        let quarantine =
                            dir.join(format!("e2ee_desktop_creations.corrupt-{ts}-{seq}.json"));
                        fs::rename(&path, &quarantine).map_err(|rename_err| {
                            PortError::new(
                                PortErrorKind::Internal,
                                format!(
                                    "e2ee_creations_corrupt_quarantine_failed: parse={parse_err}, rename={rename_err}"
                                ),
                            )
                        })?;
                        lody_telemetry::tracing::warn!(
                            quarantine_path = %quarantine.display(),
                            error = %parse_err,
                            "quarantined corrupt desktop creations journal without overwriting"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    async fn load_creations_map(&self) -> PortResult<BTreeMap<String, PendingDesktopCreation>> {
        let mut mem = self.pending_desktop_creations.lock().await;
        self.ensure_creations_loaded_locked(&mut mem)?;
        Ok(mem.clone())
    }

    /// Atomic read-modify-write over the creations journal under a single lock so
    /// concurrent requests never clobber each other from stale snapshots.
    async fn mutate_creations_map<F, R>(&self, mutate: F) -> PortResult<R>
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

    async fn resolve_account(&self) -> AccountResolution {
        match self
            .control_backend
            .auth_and_access()
            .current_user_id()
            .await
        {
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
        if let Some(uid) = self.control_backend.auth_and_access().cached_user_id() {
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

    fn verify_custody_owner_with_resolution(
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
                    self.desktop_readers.write().remove(workspace_id);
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

        let temp_nonce = hex::encode(random_bytes::<6>()?);
        let temp_ws = WorkspaceId(format!("create-{request_id}-{temp_nonce}"));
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
        let fresh_entries = self.load_creations_map().await?;
        let entry = fresh_entries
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
            .resolve_runtime_for_command(&real_ws, Some(gid))
            .await?;
        if real_rt.is_locked().await || !self.is_workspace_unlocked(&real_ws) {
            Box::pin(real_rt.unlock()).await.map_err(|e| {
                let mapped = map_desktop_runtime_err(&e);
                drop(self.handle_runtime_err(&real_ws, e));
                mapped
            })?;
            self.finish_workspace_unlock(&real_ws).await?;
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
        validate_workspace_id(&workspace_id.0)?;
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
        self.verify_custody_owner_with_resolution(
            workspace_id,
            &container,
            expected_account,
            &acct_res,
        )?;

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
        let reader_account = expected_account
            .map(ToOwned::to_owned)
            .or_else(|| match &acct_res {
                AccountResolution::Confirmed(a) | AccountResolution::OfflineCached(a) => {
                    Some(a.clone())
                }
                AccountResolution::OfflineUnknown | AccountResolution::SignedOut => None,
            });
        self.desktop_readers
            .write()
            .entry(workspace_id.clone())
            .or_default()
            .insert(reader_owner.clone(), reader_account);

        self.build_desktop_runtime_status(
            workspace_id,
            Some(reader_owner),
            expected_account,
            Some(&acct_res),
        )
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
            && let AccountResolution::Confirmed(current) = self.resolve_account().await
            && current != exp
        {
            return Ok(json!({ "workspaceId": workspace_id.0, "closed": false }));
        }

        let reader_owner = optional_str(payload, "readerOwner");
        let mut readers_map = self.desktop_readers.write();
        if let Some(entries) = readers_map.get_mut(workspace_id) {
            if let Some(owner) = reader_owner {
                entries.remove(owner);
            } else {
                entries.clear();
            }
            if entries.is_empty() {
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
        let expected_account = optional_str(payload, "expectedAccountId");
        let acct_res = self.check_expected_account(expected_account).await?;

        let has_matching_reader = {
            let mut readers_map = self.desktop_readers.write();
            if let Some(entries) = readers_map.get_mut(workspace_id) {
                if let AccountResolution::Confirmed(ref curr) = acct_res {
                    entries.retain(|_, acct| acct.as_deref().is_none_or(|a| a == curr));
                }
                if let Some(exp) = expected_account.map(str::trim).filter(|s| !s.is_empty()) {
                    entries.retain(|_, acct| acct.as_deref().is_none_or(|a| a == exp));
                }
                let matched = !entries.is_empty();
                if !matched {
                    readers_map.remove(workspace_id);
                }
                matched
            } else {
                false
            }
        };
        if !has_matching_reader && !self.is_workspace_unlocked(workspace_id) {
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
        self.build_desktop_runtime_status(workspace_id, None, None, None)
            .await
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

        // Destructive reset MUST bind to a live-confirmed current account; never fall back
        // to cached or previous-generation account state.
        let confirmed_account = match self.resolve_account().await {
            AccountResolution::Confirmed(acct) => acct,
            AccountResolution::SignedOut => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_account_unavailable",
                ));
            }
            AccountResolution::OfflineCached(_) | AccountResolution::OfflineUnknown => {
                return Err(PortError::retryable("e2ee_account_unconfirmed", None));
            }
        };
        let explicit_account = optional_str(payload, "accountId")
            .or_else(|| optional_str(payload, "expectedAccountId"));
        if let Some(exp) = explicit_account
            && exp != confirmed_account
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_account_mismatch",
            ));
        }
        let expected_user_bytes = Self::account_user_id_bytes(&confirmed_account);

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
        let req_target = target_ws.as_ref().map(|w| w.0.clone());

        let scoped_dir = self.pins.scoped_dir().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_reset-archive-unavailable")
        })?;
        let acct_hash = account_dir_hash(&confirmed_account);
        let receipt_path = scoped_dir
            .join(DESKTOP_RESET_RECEIPTS_DIR)
            .join(&acct_hash)
            .join(format!("{reset_id}.json"));

        // Idempotent retry: same (account, resetId) returns the exact original result without
        // deleting workspaces created after the original reset.
        if receipt_path.exists() {
            let raw = fs::read(&receipt_path).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("read reset receipt failed: {err}"),
                )
            })?;
            let receipt: ResetReceipt = serde_json::from_slice(&raw).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("parse reset receipt failed: {err}"),
                )
            })?;
            if receipt.account_id != confirmed_account || receipt.target_workspace_id != req_target
            {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            return Ok(json!({ "archive": receipt.archive }));
        }

        let plan_path = scoped_dir
            .join(DESKTOP_RESET_PLANS_DIR)
            .join(&acct_hash)
            .join(format!("{reset_id}.json"));
        let archive_dir = scoped_dir
            .join(DESKTOP_RESET_ARCHIVES_DIR)
            .join(&acct_hash)
            .join(reset_id);
        let default_server_id = self
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string();

        let mut plan_from_disk: Option<ResetPlan> = None;
        if plan_path.exists() {
            // Interrupted reset retry: reuse the durable plan and skip archiving completely so
            // existing archive files are never overwritten with post-delete empty/null values.
            let raw = fs::read(&plan_path).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("read reset plan failed: {err}"),
                )
            })?;
            let loaded_plan: ResetPlan = serde_json::from_slice(&raw).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("parse reset plan failed: {err}"),
                )
            })?;
            if loaded_plan.account_id != confirmed_account
                || loaded_plan.target_workspace_id != req_target
            {
                return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
            }
            plan_from_disk = Some(loaded_plan);
        } else if archive_dir.exists() {
            // Reconstruct ONLY from a complete, SHA-256-verified manifest. If the archive is
            // incomplete or invalid (no deletes have run yet because no plan exists), move it
            // aside without deleting it and redo the full archive from current state.
            match try_reconstruct_plan_from_archive(
                &archive_dir,
                reset_id,
                &confirmed_account,
                req_target.as_deref(),
            ) {
                ArchiveReconstruction::Valid(reconstructed) => {
                    write_private_json_once(&plan_path, &reconstructed)?;
                    plan_from_disk = Some(reconstructed);
                }
                ArchiveReconstruction::Conflict => {
                    return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
                }
                ArchiveReconstruction::IncompleteOrInvalid(reason) => {
                    let quarantined = quarantine_incomplete_archive(&archive_dir, reset_id)?;
                    lody_telemetry::tracing::warn!(
                        reset_id = %reset_id,
                        reason = %reason,
                        quarantined = %quarantined.display(),
                        "moved incomplete or invalid reset archive aside before redoing archive"
                    );
                }
            }
        }

        let plan: ResetPlan = if let Some(loaded_plan) = plan_from_disk {
            loaded_plan
        } else {
            let server_id = default_server_id;
            let creations = self.load_creations_map().await?;
            let pin_snapshot = self.pins.snapshot();

            // Build candidate list strictly filtered to workspaces owned by `confirmed_account`.
            let mut candidate_ws: BTreeMap<WorkspaceId, Option<String>> = BTreeMap::new();
            match &target_ws {
                Some(ws) => {
                    let gh = match pin_snapshot.get(ws) {
                        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                            Some(genesis_hash.clone())
                        }
                        _ => creations
                            .values()
                            .find(|e| {
                                e.account_id == confirmed_account
                                    && e.bound_workspace_id.as_deref() == Some(ws.0.as_str())
                            })
                            .map(|e| e.genesis_hash_hex.clone()),
                    };
                    candidate_ws.insert(ws.clone(), gh);
                }
                None => {
                    for (ws, mode) in &pin_snapshot {
                        if let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode {
                            candidate_ws.insert(ws.clone(), Some(genesis_hash.clone()));
                        }
                    }
                    for entry in creations.values() {
                        if entry.account_id == confirmed_account
                            && let Some(ref bws) = entry.bound_workspace_id
                        {
                            candidate_ws
                                .entry(WorkspaceId(bws.clone()))
                                .or_insert_with(|| Some(entry.genesis_hash_hex.clone()));
                        }
                    }
                }
            }

            struct OwnedResetTarget {
                ws: WorkspaceId,
                genesis_hash: Option<String>,
                stored: Option<GroupLocalState>,
                records: BTreeMap<u64, String>,
                position: Option<String>,
                has_pin: bool,
            }

            let mut owned_targets: Vec<OwnedResetTarget> = Vec::new();
            for (ws, genesis_hash) in candidate_ws {
                let gid = genesis_hash
                    .as_deref()
                    .and_then(|gh| decode_hex_32(gh, "genesisHash").ok());
                let stored = match gid {
                    Some(g) => self
                        .store
                        .load(&self.custody_scope(g))
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
                    None => None,
                };
                let has_owned_creation = creations.values().any(|e| {
                    e.account_id == confirmed_account
                        && (e.bound_workspace_id.as_deref() == Some(ws.0.as_str())
                            || genesis_hash
                                .as_deref()
                                .is_some_and(|gh| e.genesis_hash_hex == gh))
                });
                let owned_by_confirmed = match stored
                    .as_ref()
                    .filter(|s| !s.custody_blob.is_empty())
                    .and_then(|s| CustodyContainer::decode(&s.custody_blob).ok())
                {
                    // Authoritative check: CustodyContainer user_id MUST match confirmed account.
                    Some(container) => container.user_id == expected_user_bytes,
                    // Corrupt/missing custody: only touch if a creation journal entry links it to
                    // confirmed account, or (for explicit single-workspace reset) no foreign owner exists.
                    None => {
                        has_owned_creation
                            || (target_ws.is_some() && pin_snapshot.contains_key(&ws))
                    }
                };
                if !owned_by_confirmed {
                    continue;
                }
                let (records, position) = self.load_workspace_records_and_position(&ws);
                let has_pin = matches!(
                    pin_snapshot.get(&ws),
                    Some(WorkspaceSecurityMode::Encrypted { .. })
                );
                if stored.is_none() && !has_pin && records.is_empty() && !has_owned_creation {
                    continue;
                }
                owned_targets.push(OwnedResetTarget {
                    ws,
                    genesis_hash,
                    stored,
                    records,
                    position,
                    has_pin,
                });
            }

            // Collect matching pending creations owned strictly by `confirmed_account`,
            // bound to their exact archived genesis and device credential hash.
            let matching_creations: Vec<ResetPlanCreation> = creations
                .iter()
                .filter(|(_, entry)| {
                    entry.account_id == confirmed_account
                        && match &target_ws {
                            Some(ws) => entry.bound_workspace_id.as_deref() == Some(ws.0.as_str()),
                            None => true,
                        }
                })
                .map(|(k, entry)| ResetPlanCreation {
                    key: k.clone(),
                    account_id: entry.account_id.clone(),
                    request_id: entry.request_id.clone(),
                    genesis_hash_hex: entry.genesis_hash_hex.clone(),
                    device_credential_hash: entry.device_credential_hash.clone(),
                })
                .collect();

            // Phase 1 (Archive BEFORE Manifest BEFORE Plan BEFORE Remove): write & fsync every
            // archive file, then write `manifest.json` atomically LAST with per-file SHA-256
            // digests as the completion marker, before persisting the reset plan.
            let archived_any = !owned_targets.is_empty() || !matching_creations.is_empty();
            if archived_any {
                fs::create_dir_all(&archive_dir).map_err(|err| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("create reset archive dir failed: {err}"),
                    )
                })?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    drop(fs::set_permissions(
                        &archive_dir,
                        fs::Permissions::from_mode(0o700),
                    ));
                }
                let mut archived_workspaces: Vec<String> = Vec::with_capacity(owned_targets.len());
                let mut archived_files: BTreeMap<String, String> = BTreeMap::new();
                for target in &owned_targets {
                    let ws_filename =
                        format!("workspace-{}.json", hex::encode(target.ws.0.as_bytes()));
                    let ws_file = archive_dir.join(&ws_filename);
                    let payload_json = json!({
                        "v": 1,
                        "serverId": server_id,
                        "accountId": confirmed_account,
                        "workspaceId": target.ws.0,
                        "genesisHash": target.genesis_hash,
                        "hasPin": target.has_pin,
                        "rev": target.stored.as_ref().map(|s| s.rev),
                        "custodyBlobHex": target.stored.as_ref().map(|s| hex::encode(&s.custody_blob)),
                        "ledgerCheckpointCborHex": target.stored.as_ref().map(|s| hex::encode(&s.ledger_checkpoint_cbor)),
                        "safetyFlags": target.stored.as_ref().map(|s| json!({
                            "upgradeRequired": s.upgrade_required,
                            "effectiveWipeReason": s.safety_flags.effective_wipe_reason().map(wipe_reason_code),
                            "upgradeHaltPositions": s.safety_flags.upgrade_halts.iter().map(|h| h.position).collect::<Vec<_>>(),
                        })),
                        "ledgerRecords": target.records,
                        "ledgerPosition": target.position,
                    });
                    let sha = write_private_json_once_sha256(&ws_file, &payload_json)?;
                    archived_files.insert(ws_filename, sha);
                    archived_workspaces.push(target.ws.0.clone());
                }
                if !matching_creations.is_empty() {
                    let archived_creations: Vec<&PendingDesktopCreation> = matching_creations
                        .iter()
                        .filter_map(|c| creations.get(&c.key))
                        .collect();
                    let sha = write_private_json_once_sha256(
                        &archive_dir.join("pending-creations.json"),
                        &json!({
                            "v": 1,
                            "accountId": confirmed_account,
                            "entries": archived_creations,
                        }),
                    )?;
                    archived_files.insert("pending-creations.json".to_string(), sha);
                }
                write_private_json_once(
                    &archive_dir.join("manifest.json"),
                    &json!({
                        "v": 2,
                        "resetId": reset_id,
                        "accountId": confirmed_account,
                        "serverId": server_id,
                        "targetWorkspaceId": target_ws.as_ref().map(|w| w.0.as_str()),
                        "archivedWorkspaces": archived_workspaces,
                        "hasPendingCreations": !matching_creations.is_empty(),
                        "files": archived_files,
                        "archivedAtMs": self.clock.now_epoch_ms().as_u64(),
                    }),
                )?;
            }

            let new_plan = ResetPlan {
                v: 1,
                reset_id: reset_id.to_string(),
                account_id: confirmed_account.clone(),
                server_id,
                target_workspace_id: req_target.clone(),
                targets: owned_targets
                    .iter()
                    .map(|t| ResetPlanTarget {
                        workspace_id: t.ws.0.clone(),
                        genesis_hash: t.genesis_hash.clone(),
                        custody_rev: t.stored.as_ref().map(|s| s.rev),
                        custody_blob_sha256: t.stored.as_ref().map(|s| sha256_hex(&s.custody_blob)),
                    })
                    .collect(),
                matching_creations,
                archive: archived_any.then(|| archive_dir.display().to_string()),
            };
            write_private_json_once(&plan_path, &new_plan)?;
            new_plan
        };

        // Phase 2: Archive and plan are durably on disk — execute/resume idempotent deletes
        // strictly per-workspace all-or-nothing: if a workspace's custody row is kept for any
        // reason (version/hash mismatch or missing archived digest), keep its pin, ledger, and
        // creation record too so no workspace is ever left half-deleted.
        let mut kept_workspace_ids: BTreeSet<String> = BTreeSet::new();
        let mut kept_genesis_hashes: BTreeSet<String> = BTreeSet::new();
        for target in &plan.targets {
            let ws = WorkspaceId(target.workspace_id.clone());
            let current_pin = self.pinned_mode(&ws);
            let pin_belongs_to_archived = match (&current_pin, target.genesis_hash.as_deref()) {
                (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(archived_gh)) => {
                    genesis_hash == archived_gh
                }
                (Some(WorkspaceSecurityMode::Encrypted { .. }), None) => true,
                _ => false,
            };
            let pin_replaced_by_newer = match (&current_pin, target.genesis_hash.as_deref()) {
                (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(archived_gh)) => {
                    genesis_hash != archived_gh
                }
                (Some(WorkspaceSecurityMode::Plaintext), _) => true,
                _ => false,
            };

            let mut custody_kept = false;
            if let Some(gh) = target.genesis_hash.as_deref()
                && let Ok(gid) = decode_hex_32(gh, "genesisHash")
            {
                let scope = self.custody_scope(gid);
                let current_row = self
                    .store
                    .load(&scope)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if let Some(row) = current_row {
                    let matches_archived =
                        target
                            .custody_blob_sha256
                            .as_deref()
                            .is_some_and(|expected_sha| {
                                sha256_hex(&row.custody_blob) == expected_sha
                                    && target.custody_rev.is_none_or(|r| row.rev == r)
                            });
                    if matches_archived {
                        if let Err(err) = self.store.delete(&scope).await {
                            return Err(PortError::new(
                                PortErrorKind::Internal,
                                format!("delete custody failed: {err}"),
                            ));
                        }
                    } else {
                        custody_kept = true;
                    }
                }
            }

            if pin_replaced_by_newer || custody_kept {
                kept_workspace_ids.insert(target.workspace_id.clone());
                if let Some(ref gh) = target.genesis_hash {
                    kept_genesis_hashes.insert(gh.clone());
                }
                continue;
            }

            self.desktop_readers.write().remove(&ws);
            let slot = self.workspaces.write().remove(&ws);
            if let Some(WorkspaceE2eeSlot::Encrypted(enc)) = slot {
                drop(enc.runtime.lock().await);
            }

            if pin_belongs_to_archived {
                let _removed_pin = self
                    .pins
                    .remove_pin_for_explicit_reset(&plan.server_id, Some(&ws))?;
            }

            self.desktop_ledger_records.write().remove(&ws);
            self.desktop_ledger_positions.write().remove(&ws);
            let rec_path = workspace_records_path(&scoped_dir, &ws);
            if rec_path.exists() {
                let record_matches = match target.genesis_hash.as_deref() {
                    Some(expected_gh) => workspace_records_match_genesis(&rec_path, expected_gh),
                    None => true,
                };
                if record_matches
                    && let Err(err) = fs::remove_file(&rec_path)
                    && err.kind() != std::io::ErrorKind::NotFound
                {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("remove ledger records failed: {err}"),
                    ));
                }
            }
        }

        if !plan.matching_creations.is_empty() {
            let archived_creations = plan.matching_creations.clone();
            self.mutate_creations_map(|map| {
                for archived in &archived_creations {
                    if kept_genesis_hashes.contains(&archived.genesis_hash_hex) {
                        continue;
                    }
                    let matches_archived = map.get(&archived.key).is_some_and(|curr| {
                        let bound_kept = curr
                            .bound_workspace_id
                            .as_ref()
                            .is_some_and(|ws_id| kept_workspace_ids.contains(ws_id));
                        !bound_kept
                            && curr.account_id == archived.account_id
                            && curr.request_id == archived.request_id
                            && curr.genesis_hash_hex == archived.genesis_hash_hex
                            && curr.device_credential_hash == archived.device_credential_hash
                    });
                    if matches_archived {
                        map.remove(&archived.key);
                    }
                }
                Ok(())
            })
            .await?;
        }

        write_private_json_atomic(
            &receipt_path,
            &ResetReceipt {
                v: 1,
                reset_id: reset_id.to_string(),
                account_id: confirmed_account,
                target_workspace_id: req_target,
                archive: plan.archive.clone(),
            },
        )?;
        if let Err(err) = fs::remove_file(&plan_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(
                error = %err,
                plan = %plan_path.display(),
                "best-effort cleanup of completed reset plan failed"
            );
        }
        Ok(json!({ "archive": plan.archive }))
    }
}

pub(super) fn desktop_readers_map() -> BTreeMap<WorkspaceId, BTreeMap<String, Option<String>>> {
    BTreeMap::new()
}
