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
const DESKTOP_RESET_INTENTS_DIR: &str = "e2ee_reset_intents";
const DESKTOP_RESET_ARCHIVES_DIR: &str = "e2ee_reset_archives";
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetSkippedTarget {
    kind: String,
    id: String,
    reason: String,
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
    #[serde(default)]
    skipped: Vec<ResetSkippedTarget>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetIntentWorkspace {
    workspace_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    genesis_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custody_rev: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custody_blob_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ledger_checkpoint_sha256: Option<String>,
    #[serde(default)]
    has_pin: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetIntentCreation {
    key: String,
    account_id: String,
    request_id: String,
    genesis_hash_hex: String,
    device_credential_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bound_workspace_id: Option<String>,
    #[serde(default)]
    stage: DesktopCreationStage,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetIntent {
    v: u32,
    reset_id: String,
    account_id: String,
    server_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_workspace_id: Option<String>,
    workspaces: Vec<ResetIntentWorkspace>,
    creations: Vec<ResetIntentCreation>,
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

/// Atomically writes a private `0600` JSON file only if it does not already exist.
/// Returns `Ok(true)` if created by this call, or `Ok(false)` if the path already existed.
/// Used for reset intents and per-target archive files so retried or racing resets never
/// overwrite an existing intent or archived key material.
fn write_private_json_once<T: Serialize>(path: &Path, value: &T) -> PortResult<bool> {
    if path.exists() {
        return Ok(false);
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
    let write_res = (|| -> std::io::Result<bool> {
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
            Ok(()) => Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(err) => Err(err),
        }
    })();
    drop(fs::remove_file(&tmp));
    match write_res {
        Ok(created) => Ok(created),
        Err(err) => Err(PortError::new(
            PortErrorKind::Internal,
            format!("write {} failed: {err}", path.display()),
        )),
    }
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

fn read_workspace_records_strict(
    scoped_dir: &Path,
    workspace_id: &WorkspaceId,
) -> Result<Option<PersistedLedgerRecords>, String> {
    let path = workspace_records_path(scoped_dir, workspace_id);
    match fs::read(&path) {
        Ok(raw) => serde_json::from_slice::<PersistedLedgerRecords>(&raw)
            .map(Some)
            .map_err(|err| format!("ledger_parse_error: {err}")),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("ledger_read_error: {err}")),
    }
}

/// Strictly inspects the on-disk ledger records file for `expected_genesis_hash`.
/// Returns `Ok(None)` ONLY on `NotFound`, `Ok(Some(matches))` when parsed cleanly, and
/// `Err(reason)` on any I/O, parse, or record-decoding error so unreadable ledgers are never deleted.
fn workspace_records_match_genesis_strict(
    rec_path: &Path,
    expected_genesis_hash: Option<&str>,
) -> Result<Option<bool>, String> {
    let raw = match fs::read(rec_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("ledger_read_error: {err}")),
    };
    let parsed: PersistedLedgerRecords =
        serde_json::from_slice(&raw).map_err(|err| format!("ledger_parse_error: {err}"))?;
    let Some(expected_gh) = expected_genesis_hash else {
        return Ok(Some(true));
    };
    let Some(genesis_hex) = parsed.records.get(&0) else {
        return Ok(Some(true));
    };
    let genesis_bytes =
        hex::decode(genesis_hex).map_err(|err| format!("ledger_parse_error: {err}"))?;
    let computed = hash_record_bytes(&genesis_bytes, &ProtocolProfile::LODY_V1)
        .map_err(|err| format!("ledger_parse_error: {err}"))?;
    Ok(Some(hex::encode(computed) == expected_gh))
}

fn creation_entry_matches_target(
    curr: &PendingDesktopCreation,
    target: &ResetIntentCreation,
) -> bool {
    curr.account_id == target.account_id
        && curr.request_id == target.request_id
        && curr.genesis_hash_hex == target.genesis_hash_hex
        && curr.device_credential_hash == target.device_credential_hash
        && curr.stage == target.stage
        && curr.bound_workspace_id == target.bound_workspace_id
}

fn workspace_archive_filename(target: &ResetIntentWorkspace) -> String {
    let version_input = format!(
        "{}:{}:{}",
        target.genesis_hash.as_deref().unwrap_or(""),
        target
            .custody_rev
            .map(|r| r.to_string())
            .unwrap_or_default(),
        target.custody_blob_sha256.as_deref().unwrap_or(""),
    );
    let ver = &sha256_hex(version_input.as_bytes())[..16];
    format!(
        "workspace-{}-{ver}.json",
        hex::encode(target.workspace_id.as_bytes())
    )
}

fn creation_archive_filename(target: &ResetIntentCreation) -> String {
    let version_input = format!(
        "{}:{}:{:?}:{}",
        target.genesis_hash_hex,
        target.device_credential_hash,
        target.stage,
        target.bound_workspace_id.as_deref().unwrap_or(""),
    );
    let ver = &sha256_hex(version_input.as_bytes())[..16];
    format!(
        "creation-{}-{ver}.json",
        hex::encode(target.request_id.as_bytes())
    )
}

fn validate_workspace_archive(
    path: &Path,
    account_id: &str,
    target: &ResetIntentWorkspace,
) -> bool {
    let Ok(raw) = fs::read(path) else {
        return false;
    };
    let Ok(obj) = serde_json::from_slice::<Value>(&raw) else {
        return false;
    };
    if obj.get("accountId").and_then(Value::as_str) != Some(account_id)
        || obj.get("workspaceId").and_then(Value::as_str) != Some(target.workspace_id.as_str())
        || obj.get("genesisHash").and_then(Value::as_str) != target.genesis_hash.as_deref()
        || obj.get("rev").and_then(Value::as_u64) != target.custody_rev
    {
        return false;
    }
    let custody_ok = match (
        target.custody_blob_sha256.as_deref(),
        obj.get("custodyBlobHex"),
    ) {
        (Some(expected_sha), Some(Value::String(hex_str))) => {
            let Ok(bytes) = hex::decode(hex_str) else {
                return false;
            };
            sha256_hex(&bytes) == expected_sha
                && (bytes.is_empty() || CustodyContainer::decode(&bytes).is_ok())
        }
        (None, Some(Value::Null) | None) => true,
        _ => false,
    };
    if !custody_ok {
        return false;
    }
    match (
        target.ledger_checkpoint_sha256.as_deref(),
        obj.get("ledgerCheckpointCborHex"),
    ) {
        (Some(expected_sha), Some(Value::String(hex_str))) => {
            let Ok(bytes) = hex::decode(hex_str) else {
                return false;
            };
            sha256_hex(&bytes) == expected_sha
        }
        (None, Some(Value::Null) | None) => true,
        _ => false,
    }
}

fn load_and_validate_reset_intent(
    intent_path: &Path,
    reset_id: &str,
    confirmed_account: &str,
    req_target: &Option<String>,
) -> PortResult<ResetIntent> {
    let raw = fs::read(intent_path).map_err(|err| {
        PortError::retryable(format!("e2ee_reset_intent_unreadable: {err}"), None)
    })?;
    let loaded: ResetIntent = serde_json::from_slice(&raw)
        .map_err(|err| PortError::retryable(format!("e2ee_reset_intent_corrupt: {err}"), None))?;
    if loaded.reset_id != reset_id || loaded.server_id.is_empty() {
        return Err(PortError::retryable("e2ee_reset_intent_corrupt", None));
    }
    if loaded.account_id != confirmed_account || &loaded.target_workspace_id != req_target {
        return Err(PortError::new(PortErrorKind::Conflict, "e2ee_conflict"));
    }
    Ok(loaded)
}

fn validate_creation_archive(path: &Path, target: &ResetIntentCreation) -> bool {
    let Ok(raw) = fs::read(path) else {
        return false;
    };
    let Ok(obj) = serde_json::from_slice::<Value>(&raw) else {
        return false;
    };
    if obj.get("accountId").and_then(Value::as_str) != Some(target.account_id.as_str()) {
        return false;
    }
    let Some(entry_val) = obj.get("entry") else {
        return false;
    };
    let Ok(entry) = serde_json::from_value::<PendingDesktopCreation>(entry_val.clone()) else {
        return false;
    };
    creation_entry_matches_target(&entry, target)
}

fn move_invalid_archive_file_aside(path: &Path) -> PortResult<()> {
    let parent = path.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid archive path: {}", path.display()),
        )
    })?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("archive.json");
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nonce = hex::encode(random_bytes::<4>()?);
    let aside = parent.join(format!("{name}.invalid-{nonce}-{seq}"));
    fs::rename(path, &aside).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!(
                "move invalid archive file {} aside failed: {err}",
                path.display()
            ),
        )
    })
}

fn ensure_archive_dir(archive_dir: &Path) -> PortResult<()> {
    if archive_dir.exists() {
        return Ok(());
    }
    fs::create_dir_all(archive_dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("create reset archive dir failed: {err}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(
            archive_dir,
            fs::Permissions::from_mode(0o700),
        ));
    }
    Ok(())
}

impl LoroE2eeRuntimeEngine {
    fn desktop_creation_lock(&self, key: &str) -> Arc<AsyncMutex<()>> {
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

    fn desktop_reset_lock(&self, account_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.desktop_reset_locks.write();
        Arc::clone(
            map.entry(account_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    async fn read_creations_map_strict(
        &self,
    ) -> Result<BTreeMap<String, PendingDesktopCreation>, String> {
        let _mem = self.pending_desktop_creations.lock().await;
        if let Some(dir) = self.pins.scoped_dir() {
            let path = dir.join(DESKTOP_CREATIONS_FILE);
            match fs::read(&path) {
                Ok(raw) => serde_json::from_slice::<PersistedDesktopCreations>(&raw)
                    .map(|p| p.entries)
                    .map_err(|err| format!("creation_parse_error: {err}")),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
                Err(err) => Err(format!("creation_read_error: {err}")),
            }
        } else {
            Ok(_mem.clone())
        }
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
        let ws_lock = self.desktop_workspace_lock(&real_ws);
        let _ws_guard = ws_lock.lock().await;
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
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _ws_guard = ws_lock.lock().await;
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
        let ws_lock = self.desktop_workspace_lock(workspace_id);
        let _ws_guard = ws_lock.lock().await;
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

        // Serialize concurrent resets for the same account against each other without blocking
        // non-reset workspace operations (`prepare`/`record`/`open`/`rewrap`) on other workspaces.
        let reset_lock = self.desktop_reset_lock(&confirmed_account);
        let _reset_guard = reset_lock.lock().await;

        let scoped_dir = self.pins.scoped_dir().ok_or_else(|| {
            PortError::new(PortErrorKind::Unavailable, "e2ee_reset-archive-unavailable")
        })?;
        let acct_hash = account_dir_hash(&confirmed_account);
        let receipt_path = scoped_dir
            .join(DESKTOP_RESET_RECEIPTS_DIR)
            .join(&acct_hash)
            .join(format!("{reset_id}.json"));

        // Idempotent retry: same (account, resetId) returns the exact original result without
        // touching state created after the original reset.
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
            return Ok(json!({ "archive": receipt.archive, "skipped": receipt.skipped }));
        }

        let intent_path = scoped_dir
            .join(DESKTOP_RESET_INTENTS_DIR)
            .join(&acct_hash)
            .join(format!("{reset_id}.json"));
        let archive_dir = scoped_dir
            .join(DESKTOP_RESET_ARCHIVES_DIR)
            .join(&acct_hash)
            .join(reset_id);
        let server_id = self
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string();

        // Phase 1 (Single Source of Truth — Durable Intent BEFORE any side effect):
        // Once an intent file exists for `resetId`, its target list is final and active state is
        // never re-scanned. An unreadable or corrupt intent fails closed with a retryable error.
        let intent_exists = intent_path.try_exists().map_err(|err| {
            PortError::retryable(format!("e2ee_reset_intent_unreadable: {err}"), None)
        })?;
        let intent: ResetIntent = if intent_exists {
            load_and_validate_reset_intent(&intent_path, reset_id, &confirmed_account, &req_target)?
        } else {
            let creations = self.load_creations_map().await?;
            let pin_snapshot = self.pins.snapshot();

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

            let mut workspaces = Vec::new();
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
                    Some(container) => container.user_id == expected_user_bytes,
                    None => {
                        has_owned_creation
                            || (target_ws.is_some() && pin_snapshot.contains_key(&ws))
                    }
                };
                if !owned_by_confirmed {
                    continue;
                }
                let ledger_confirmed_empty =
                    matches!(read_workspace_records_strict(&scoped_dir, &ws), Ok(None));
                let has_pin = matches!(
                    pin_snapshot.get(&ws),
                    Some(WorkspaceSecurityMode::Encrypted { .. })
                );
                if stored.is_none() && !has_pin && ledger_confirmed_empty && !has_owned_creation {
                    continue;
                }
                workspaces.push(ResetIntentWorkspace {
                    workspace_id: ws.0,
                    genesis_hash,
                    custody_rev: stored.as_ref().map(|s| s.rev),
                    custody_blob_sha256: stored.as_ref().map(|s| sha256_hex(&s.custody_blob)),
                    ledger_checkpoint_sha256: stored
                        .as_ref()
                        .map(|s| sha256_hex(&s.ledger_checkpoint_cbor)),
                    has_pin,
                });
            }

            let intent_creations: Vec<ResetIntentCreation> = creations
                .iter()
                .filter(|(_, entry)| {
                    entry.account_id == confirmed_account
                        && match &target_ws {
                            Some(ws) => entry.bound_workspace_id.as_deref() == Some(ws.0.as_str()),
                            None => true,
                        }
                })
                .map(|(k, entry)| ResetIntentCreation {
                    key: k.clone(),
                    account_id: entry.account_id.clone(),
                    request_id: entry.request_id.clone(),
                    genesis_hash_hex: entry.genesis_hash_hex.clone(),
                    device_credential_hash: entry.device_credential_hash.clone(),
                    bound_workspace_id: entry.bound_workspace_id.clone(),
                    stage: entry.stage,
                })
                .collect();

            let new_intent = ResetIntent {
                v: 1,
                reset_id: reset_id.to_string(),
                account_id: confirmed_account.clone(),
                server_id,
                target_workspace_id: req_target.clone(),
                workspaces,
                creations: intent_creations,
            };
            let created = write_private_json_once(&intent_path, &new_intent).map_err(|err| {
                PortError::retryable(format!("write reset intent failed: {err}"), None)
            })?;
            if created {
                new_intent
            } else {
                load_and_validate_reset_intent(
                    &intent_path,
                    reset_id,
                    &confirmed_account,
                    &req_target,
                )?
            }
        };

        // Phase 2 (Archive per target from the intent):
        // Keep valid existing archive files, write missing/invalid ones from matching active state
        // (moving invalid files aside without deleting them), and skip any target whose archive is
        // missing/invalid and whose artifacts either fail to read or no longer match the intent.
        let mut skipped: Vec<ResetSkippedTarget> = Vec::new();
        let mut valid_ws_archives: BTreeSet<String> = BTreeSet::new();
        let mut valid_creation_archives: BTreeSet<String> = BTreeSet::new();
        let mut skipped_ws_ids: BTreeSet<String> = BTreeSet::new();
        let mut skipped_genesis_hashes: BTreeSet<String> = BTreeSet::new();

        for target in &intent.workspaces {
            let ws = WorkspaceId(target.workspace_id.clone());
            let ws_file = archive_dir.join(workspace_archive_filename(target));
            if ws_file.exists() && validate_workspace_archive(&ws_file, &intent.account_id, target)
            {
                valid_ws_archives.insert(target.workspace_id.clone());
                continue;
            }

            let mut skip_ws = |reason: String| {
                skipped.push(ResetSkippedTarget {
                    kind: "workspace".to_string(),
                    id: target.workspace_id.clone(),
                    reason,
                });
                skipped_ws_ids.insert(target.workspace_id.clone());
                if let Some(ref gh) = target.genesis_hash {
                    skipped_genesis_hashes.insert(gh.clone());
                }
            };

            let current_pin = match self.pins.read_pin_strict(&intent.server_id, &ws) {
                Ok(pin) => pin,
                Err(reason) => {
                    skip_ws(reason);
                    continue;
                }
            };
            let pin_matches = match (&current_pin, target.genesis_hash.as_deref()) {
                (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(gh)) => {
                    genesis_hash == gh
                }
                (Some(WorkspaceSecurityMode::Encrypted { .. }), None) => true,
                (None, _) => !target.has_pin,
                _ => false,
            };
            let current_row = match target
                .genesis_hash
                .as_deref()
                .and_then(|gh| decode_hex_32(gh, "genesisHash").ok())
            {
                Some(gid) => match self.store.load(&self.custody_scope(gid)).await {
                    Ok(row) => row,
                    Err(err) => {
                        skip_ws(format!("custody_read_error: {err}"));
                        continue;
                    }
                },
                None => None,
            };
            let custody_matches = match (&current_row, target.custody_blob_sha256.as_deref()) {
                (Some(row), Some(expected_sha)) => {
                    sha256_hex(&row.custody_blob) == expected_sha
                        && target.custody_rev.is_none_or(|r| row.rev == r)
                }
                (None, None) => true,
                _ => false,
            };

            if pin_matches && custody_matches {
                let (records, position) = match read_workspace_records_strict(&scoped_dir, &ws) {
                    Ok(Some(parsed)) => (parsed.records, parsed.position),
                    Ok(None) => (BTreeMap::new(), None),
                    Err(reason) => {
                        skip_ws(reason);
                        continue;
                    }
                };
                if ws_file.exists() {
                    move_invalid_archive_file_aside(&ws_file)?;
                }
                ensure_archive_dir(&archive_dir)?;
                let payload_json = json!({
                    "v": 1,
                    "serverId": intent.server_id,
                    "accountId": intent.account_id,
                    "workspaceId": target.workspace_id,
                    "genesisHash": target.genesis_hash,
                    "hasPin": target.has_pin,
                    "rev": current_row.as_ref().map(|s| s.rev),
                    "custodyBlobHex": current_row.as_ref().map(|s| hex::encode(&s.custody_blob)),
                    "ledgerCheckpointCborHex": current_row.as_ref().map(|s| hex::encode(&s.ledger_checkpoint_cbor)),
                    "safetyFlags": current_row.as_ref().map(|s| json!({
                        "upgradeRequired": s.upgrade_required,
                        "effectiveWipeReason": s.safety_flags.effective_wipe_reason().map(wipe_reason_code),
                        "upgradeHaltPositions": s.safety_flags.upgrade_halts.iter().map(|h| h.position).collect::<Vec<_>>(),
                    })),
                    "ledgerRecords": records,
                    "ledgerPosition": position,
                });
                let created = write_private_json_once(&ws_file, &payload_json)?;
                if !created && !validate_workspace_archive(&ws_file, &intent.account_id, target) {
                    return Err(PortError::retryable(
                        "e2ee_reset_archive_concurrent_invalid",
                        None,
                    ));
                }
                valid_ws_archives.insert(target.workspace_id.clone());
            } else {
                skip_ws(
                    if ws_file.exists() {
                        "archive_invalid_and_state_changed"
                    } else {
                        "archive_missing_and_state_changed"
                    }
                    .to_string(),
                );
            }
        }

        if !intent.creations.is_empty() {
            let current_creations_res = self.read_creations_map_strict().await;
            for target in &intent.creations {
                let c_file = archive_dir.join(creation_archive_filename(target));
                if c_file.exists() && validate_creation_archive(&c_file, target) {
                    valid_creation_archives.insert(target.key.clone());
                    continue;
                }
                let current_creations = match &current_creations_res {
                    Ok(map) => map,
                    Err(reason) => {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: target.request_id.clone(),
                            reason: reason.clone(),
                        });
                        if let Some(ref bws) = target.bound_workspace_id {
                            valid_ws_archives.remove(bws);
                            if skipped_ws_ids.insert(bws.clone()) {
                                skipped.push(ResetSkippedTarget {
                                    kind: "workspace".to_string(),
                                    id: bws.clone(),
                                    reason: reason.clone(),
                                });
                            }
                            skipped_genesis_hashes.insert(target.genesis_hash_hex.clone());
                        }
                        continue;
                    }
                };
                let active_matches = current_creations
                    .get(&target.key)
                    .filter(|curr| creation_entry_matches_target(curr, target));
                if let Some(curr) = active_matches {
                    if c_file.exists() {
                        move_invalid_archive_file_aside(&c_file)?;
                    }
                    ensure_archive_dir(&archive_dir)?;
                    let created = write_private_json_once(
                        &c_file,
                        &json!({
                            "v": 1,
                            "accountId": target.account_id,
                            "entry": curr,
                        }),
                    )?;
                    if !created && !validate_creation_archive(&c_file, target) {
                        return Err(PortError::retryable(
                            "e2ee_reset_archive_concurrent_invalid",
                            None,
                        ));
                    }
                    valid_creation_archives.insert(target.key.clone());
                } else {
                    let reason = if c_file.exists() {
                        "archive_invalid_and_state_changed"
                    } else {
                        "archive_missing_and_state_changed"
                    };
                    skipped.push(ResetSkippedTarget {
                        kind: "creation".to_string(),
                        id: target.request_id.clone(),
                        reason: reason.to_string(),
                    });
                }
            }
        }

        // Phase 3 (Unified workspace + linked-creation delete groups, atomic & all-or-nothing):
        // Each workspace target and all creation records linked to it (by `bound_workspace_id` or
        // `genesis_hash`) form one delete group. Acquire linked creation locks (sorted by key)
        // first, then the workspace lock — matching `record_created`'s exact lock order — validate
        // every member before any deletion, and either keep or delete the entire group together.
        let mut handled_creation_keys: BTreeSet<String> = BTreeSet::new();
        for target in &intent.workspaces {
            let mut linked_creations: Vec<&ResetIntentCreation> = intent
                .creations
                .iter()
                .filter(|c| {
                    c.bound_workspace_id.as_deref() == Some(target.workspace_id.as_str())
                        || target
                            .genesis_hash
                            .as_deref()
                            .is_some_and(|gh| c.genesis_hash_hex == gh)
                })
                .collect();
            linked_creations.sort_by(|a, b| a.key.cmp(&b.key));
            for c in &linked_creations {
                handled_creation_keys.insert(c.key.clone());
            }

            if !valid_ws_archives.contains(&target.workspace_id) {
                for c in &linked_creations {
                    if valid_creation_archives.contains(&c.key) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: c.request_id.clone(),
                            reason: "workspace_kept".to_string(),
                        });
                    }
                }
                continue;
            }
            if linked_creations
                .iter()
                .any(|c| !valid_creation_archives.contains(&c.key))
            {
                if skipped_ws_ids.insert(target.workspace_id.clone()) {
                    skipped.push(ResetSkippedTarget {
                        kind: "workspace".to_string(),
                        id: target.workspace_id.clone(),
                        reason: "linked_creation_not_archived".to_string(),
                    });
                }
                if let Some(ref gh) = target.genesis_hash {
                    skipped_genesis_hashes.insert(gh.clone());
                }
                for c in &linked_creations {
                    if valid_creation_archives.contains(&c.key) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: c.request_id.clone(),
                            reason: "workspace_kept".to_string(),
                        });
                    }
                }
                continue;
            }

            let creation_locks: Vec<Arc<AsyncMutex<()>>> = linked_creations
                .iter()
                .map(|c| self.desktop_creation_lock(&c.key))
                .collect();
            let mut _creation_guards = Vec::with_capacity(creation_locks.len());
            for lock in &creation_locks {
                _creation_guards.push(lock.lock().await);
            }
            let ws = WorkspaceId(target.workspace_id.clone());
            let ws_lock = self.desktop_workspace_lock(&ws);
            let _ws_guard = ws_lock.lock().await;

            let mut skip_group = |reason: String| {
                skipped_ws_ids.insert(target.workspace_id.clone());
                if let Some(ref gh) = target.genesis_hash {
                    skipped_genesis_hashes.insert(gh.clone());
                }
                skipped.push(ResetSkippedTarget {
                    kind: "workspace".to_string(),
                    id: target.workspace_id.clone(),
                    reason: reason.clone(),
                });
                for c in &linked_creations {
                    skipped.push(ResetSkippedTarget {
                        kind: "creation".to_string(),
                        id: c.request_id.clone(),
                        reason: reason.clone(),
                    });
                }
            };

            let current_pin = match self.pins.read_pin_strict(&intent.server_id, &ws) {
                Ok(pin) => pin,
                Err(reason) => {
                    skip_group(reason);
                    continue;
                }
            };
            let pin_belongs_to_intent = match (&current_pin, target.genesis_hash.as_deref()) {
                (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(gh)) => {
                    genesis_hash == gh
                }
                (Some(WorkspaceSecurityMode::Encrypted { .. }), None) => true,
                _ => false,
            };
            let pin_replaced_by_newer = match (&current_pin, target.genesis_hash.as_deref()) {
                (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(gh)) => {
                    genesis_hash != gh
                }
                (Some(WorkspaceSecurityMode::Plaintext), _) => true,
                _ => false,
            };

            let scope = target
                .genesis_hash
                .as_deref()
                .and_then(|gh| decode_hex_32(gh, "genesisHash").ok())
                .map(|gid| self.custody_scope(gid));
            let current_row = match scope.as_ref() {
                Some(s) => match self.store.load(s).await {
                    Ok(row) => row,
                    Err(err) => {
                        skip_group(format!("custody_read_error: {err}"));
                        continue;
                    }
                },
                None => None,
            };
            let is_resuming_tombstone = current_row.as_ref().is_some_and(|row| {
                row.custody_blob.is_empty()
                    && row.ledger_checkpoint_cbor.is_empty()
                    && target
                        .custody_rev
                        .is_some_and(|exp_rev| row.rev == exp_rev.saturating_add(1))
            });
            let custody_mismatch = !is_resuming_tombstone
                && match (&current_row, target.custody_blob_sha256.as_deref()) {
                    (Some(row), Some(expected_sha)) => {
                        sha256_hex(&row.custody_blob) != expected_sha
                            || target.custody_rev.is_some_and(|r| row.rev != r)
                    }
                    (Some(_), None) => true,
                    (None, _) => false,
                };
            if pin_replaced_by_newer || custody_mismatch {
                skip_group(if custody_mismatch {
                    "custody_version_mismatch".to_string()
                } else {
                    "workspace_replaced".to_string()
                });
                continue;
            }

            let rec_path = workspace_records_path(&scoped_dir, &ws);
            let ledger_should_delete = match workspace_records_match_genesis_strict(
                &rec_path,
                target.genesis_hash.as_deref(),
            ) {
                Ok(Some(matches)) => matches,
                Ok(None) => false,
                Err(reason) => {
                    skip_group(reason);
                    continue;
                }
            };

            // Validate every linked creation record's readability and version BEFORE any delete.
            if !linked_creations.is_empty() {
                let current_creations = match self.read_creations_map_strict().await {
                    Ok(map) => map,
                    Err(reason) => {
                        skip_group(reason);
                        continue;
                    }
                };
                let creation_changed = linked_creations.iter().any(|c| {
                    current_creations
                        .get(&c.key)
                        .is_some_and(|curr| !creation_entry_matches_target(curr, c))
                });
                if creation_changed {
                    skip_group("creation_version_mismatch".to_string());
                    continue;
                }
            }

            if let (Some(s), Some(row)) = (scope.as_ref(), current_row.as_ref()) {
                if !is_resuming_tombstone {
                    let tombstone = GroupLocalState {
                        rev: row.rev,
                        upgrade_required: false,
                        custody_blob: Vec::new(),
                        ledger_checkpoint_cbor: Vec::new(),
                        member_id: None,
                        safety_flags: Default::default(),
                    };
                    match self.store.save_atomic(s, Some(row.rev), &tombstone).await {
                        Ok(_) => {}
                        Err(loro_e2ee::StoreError::Conflict { .. }) => {
                            skip_group("custody_version_mismatch".to_string());
                            continue;
                        }
                        Err(err) => {
                            return Err(PortError::new(
                                PortErrorKind::Internal,
                                format!("conditional custody delete fence failed: {err}"),
                            ));
                        }
                    }
                }
                if let Err(err) = self.store.delete(s).await {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("delete custody failed: {err}"),
                    ));
                }
            }

            self.desktop_readers.write().remove(&ws);
            let slot = self.workspaces.write().remove(&ws);
            if let Some(WorkspaceE2eeSlot::Encrypted(enc)) = slot {
                drop(enc.runtime.lock().await);
            }

            if pin_belongs_to_intent {
                let _removed_pin = self.pins.remove_pin_if_matches_for_explicit_reset(
                    &intent.server_id,
                    &ws,
                    target.genesis_hash.as_deref(),
                )?;
            }

            self.desktop_ledger_records.write().remove(&ws);
            self.desktop_ledger_positions.write().remove(&ws);
            if ledger_should_delete
                && let Err(err) = fs::remove_file(&rec_path)
                && err.kind() != std::io::ErrorKind::NotFound
            {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("remove ledger records failed: {err}"),
                ));
            }

            if !linked_creations.is_empty() {
                let linked_owned: Vec<ResetIntentCreation> =
                    linked_creations.iter().map(|c| (*c).clone()).collect();
                self.mutate_creations_map(|map| {
                    for c in &linked_owned {
                        if map
                            .get(&c.key)
                            .is_some_and(|curr| creation_entry_matches_target(curr, c))
                        {
                            map.remove(&c.key);
                        }
                    }
                    Ok(())
                })
                .await?;
            }
        }

        // Phase 3b (Standalone creation records with no linked workspace):
        // Take each target's per-(accountId, requestId) lock for atomic check-and-delete.
        for target in &intent.creations {
            if handled_creation_keys.contains(&target.key)
                || !valid_creation_archives.contains(&target.key)
            {
                continue;
            }
            if skipped_genesis_hashes.contains(&target.genesis_hash_hex)
                || target
                    .bound_workspace_id
                    .as_ref()
                    .is_some_and(|ws_id| skipped_ws_ids.contains(ws_id))
            {
                skipped.push(ResetSkippedTarget {
                    kind: "creation".to_string(),
                    id: target.request_id.clone(),
                    reason: "workspace_kept".to_string(),
                });
                continue;
            }
            let op_lock = self.desktop_creation_lock(&target.key);
            let _op_guard = op_lock.lock().await;
            if let Err(reason) = self.read_creations_map_strict().await {
                skipped.push(ResetSkippedTarget {
                    kind: "creation".to_string(),
                    id: target.request_id.clone(),
                    reason,
                });
                continue;
            }
            let target_clone = target.clone();
            let maybe_skip = self
                .mutate_creations_map(|map| {
                    if let Some(curr) = map.get(&target_clone.key) {
                        if creation_entry_matches_target(curr, &target_clone) {
                            map.remove(&target_clone.key);
                            Ok(None)
                        } else {
                            Ok(Some(ResetSkippedTarget {
                                kind: "creation".to_string(),
                                id: target_clone.request_id.clone(),
                                reason: "creation_version_mismatch".to_string(),
                            }))
                        }
                    } else {
                        Ok(None)
                    }
                })
                .await?;
            if let Some(skip_item) = maybe_skip {
                skipped.push(skip_item);
            }
        }

        // Phase 4 (Receipt last): every target is now either deleted or skipped.
        let archive = (!valid_ws_archives.is_empty() || !valid_creation_archives.is_empty())
            .then(|| archive_dir.display().to_string());
        write_private_json_atomic(
            &receipt_path,
            &ResetReceipt {
                v: 1,
                reset_id: reset_id.to_string(),
                account_id: confirmed_account,
                target_workspace_id: req_target,
                archive: archive.clone(),
                skipped: skipped.clone(),
            },
        )?;
        if let Err(err) = fs::remove_file(&intent_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(
                error = %err,
                intent = %intent_path.display(),
                "best-effort cleanup of completed reset intent failed"
            );
        }
        Ok(json!({ "archive": archive, "skipped": skipped }))
    }
}

pub(super) fn desktop_readers_map() -> BTreeMap<WorkspaceId, BTreeMap<String, Option<String>>> {
    BTreeMap::new()
}
