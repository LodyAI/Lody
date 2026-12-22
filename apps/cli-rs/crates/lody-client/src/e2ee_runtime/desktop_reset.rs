//! Desktop E2EE single-intent identity reset (`desktop_reset_identity`).
//!
//! Separated from [`super::desktop_lifecycle`] to keep each module well below the workspace
//! file-line ceiling.

use super::LoroE2eeRuntimeEngine;
use super::desktop_lifecycle::{
    AccountResolution, DesktopCreationStage, PendingDesktopCreation, PersistedLedgerRecords,
    TEMP_FILE_SEQ, validate_uuid_v4_like, validate_workspace_id, wipe_reason_code,
    workspace_records_path, write_private_json_atomic,
};
use super::lifecycle::WorkspaceE2eeSlot;
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::{CustodyContainer, GroupLocalState};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tokio::sync::Mutex as AsyncMutex;

const DESKTOP_RESET_INTENTS_DIR: &str = "e2ee_reset_intents";
const DESKTOP_RESET_ARCHIVES_DIR: &str = "e2ee_reset_archives";
const DESKTOP_RESET_RECEIPTS_DIR: &str = "e2ee_reset_receipts";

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

#[derive(Clone, Debug, PartialEq, Eq)]
enum CreationLink {
    Workspace(String),
    Standalone,
    Conflict,
}

/// Single shared rule deciding which workspace a creation record belongs to:
/// bound records belong only to `bound_workspace_id`; unbound records belong to the unique
/// workspace whose genesis matches, or `Conflict` if multiple workspaces claim that genesis.
fn resolve_creation_link(
    bound_workspace_id: Option<&str>,
    genesis_hash_hex: &str,
    workspace_geneses: &BTreeMap<String, Option<String>>,
) -> CreationLink {
    if let Some(bws) = bound_workspace_id {
        return CreationLink::Workspace(bws.to_string());
    }
    let mut matched: Option<&str> = None;
    for (ws_id, gh) in workspace_geneses {
        if gh.as_deref() == Some(genesis_hash_hex) {
            if matched.is_some() {
                return CreationLink::Conflict;
            }
            matched = Some(ws_id.as_str());
        }
    }
    match matched {
        Some(ws_id) => CreationLink::Workspace(ws_id.to_string()),
        None => CreationLink::Standalone,
    }
}

fn has_genesis_conflict(
    workspace_id: &str,
    genesis_hash: Option<&str>,
    all_pins: &BTreeMap<WorkspaceId, WorkspaceSecurityMode>,
    all_creations: &BTreeMap<String, PendingDesktopCreation>,
) -> bool {
    let Some(gh) = genesis_hash else {
        return false;
    };
    all_pins.iter().any(|(other, mode)| {
        other.0 != workspace_id
            && matches!(mode, WorkspaceSecurityMode::Encrypted { genesis_hash: o } if o == gh)
    }) || all_creations.values().any(|c| {
        c.genesis_hash_hex == gh
            && c.bound_workspace_id
                .as_deref()
                .is_some_and(|other| other != workspace_id)
    })
}

fn account_dir_hash(account_id: &str) -> String {
    hex::encode(Sha256::digest(account_id.as_bytes()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Atomically writes a private `0600` JSON file only if it does not already exist.
/// Returns `Ok(true)` if created by this call, or `Ok(false)` if the path already existed.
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

fn load_and_validate_unfinished_intent(
    intent_path: &Path,
    expected_reset_id: &str,
    confirmed_account: &str,
) -> PortResult<ResetIntent> {
    let raw = fs::read(intent_path).map_err(|err| {
        PortError::retryable(format!("e2ee_reset_intent_unreadable: {err}"), None)
    })?;
    let loaded: ResetIntent = serde_json::from_slice(&raw)
        .map_err(|err| PortError::retryable(format!("e2ee_reset_intent_corrupt: {err}"), None))?;
    if loaded.reset_id != expected_reset_id
        || loaded.server_id.is_empty()
        || loaded.account_id != confirmed_account
    {
        return Err(PortError::retryable("e2ee_reset_intent_corrupt", None));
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

        // Before Phase 1 of this request, finish every unfinished intent for the confirmed account
        // (oldest first) scoped to this request (`req_target`: single workspace or account-wide).
        // Intents belonging to other accounts and groups outside this request's scope are untouched.
        let prior_skipped = self
            .drain_unfinished_intents(
                &scoped_dir,
                &acct_hash,
                &confirmed_account,
                reset_id,
                req_target.as_deref(),
            )
            .await?;

        let intent_path = scoped_dir
            .join(DESKTOP_RESET_INTENTS_DIR)
            .join(&acct_hash)
            .join(format!("{reset_id}.json"));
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

            // Build the full workspace -> genesis map once so `resolve_creation_link` applies
            // identically across ownership, single-workspace intent, account intent, and Phase 3.
            let mut all_ws_geneses: BTreeMap<String, Option<String>> = BTreeMap::new();
            for (ws, mode) in &pin_snapshot {
                if let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode {
                    all_ws_geneses.insert(ws.0.clone(), Some(genesis_hash.clone()));
                }
            }
            for entry in creations.values() {
                if entry.account_id == confirmed_account
                    && let Some(ref bws) = entry.bound_workspace_id
                {
                    all_ws_geneses
                        .entry(bws.clone())
                        .or_insert_with(|| Some(entry.genesis_hash_hex.clone()));
                }
            }
            let candidate_ws: BTreeMap<WorkspaceId, Option<String>> = match &target_ws {
                Some(ws) => {
                    let gh = all_ws_geneses.get(&ws.0).cloned().flatten();
                    BTreeMap::from([(ws.clone(), gh)])
                }
                None => all_ws_geneses
                    .iter()
                    .map(|(k, v)| (WorkspaceId(k.clone()), v.clone()))
                    .collect(),
            };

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
                        && match resolve_creation_link(
                            e.bound_workspace_id.as_deref(),
                            &e.genesis_hash_hex,
                            &all_ws_geneses,
                        ) {
                            CreationLink::Workspace(ref owner) => owner == &ws.0,
                            CreationLink::Conflict => {
                                genesis_hash.as_deref() == Some(e.genesis_hash_hex.as_str())
                            }
                            CreationLink::Standalone => false,
                        }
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

            let target_ws_gh = target_ws
                .as_ref()
                .and_then(|ws| all_ws_geneses.get(&ws.0).and_then(Option::as_deref));
            let intent_creations: Vec<ResetIntentCreation> = creations
                .iter()
                .filter(|(_, entry)| {
                    entry.account_id == confirmed_account
                        && match &target_ws {
                            Some(ws) => match resolve_creation_link(
                                entry.bound_workspace_id.as_deref(),
                                &entry.genesis_hash_hex,
                                &all_ws_geneses,
                            ) {
                                CreationLink::Workspace(ref owner) => owner == &ws.0,
                                CreationLink::Conflict => {
                                    target_ws_gh == Some(entry.genesis_hash_hex.as_str())
                                }
                                CreationLink::Standalone => false,
                            },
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

        let (archive, skipped) = self
            .execute_reset_intent(
                &scoped_dir,
                &acct_hash,
                &intent,
                &intent_path,
                &prior_skipped,
                None,
            )
            .await?;
        Ok(json!({ "archive": archive, "skipped": skipped }))
    }

    /// Finishes every unfinished intent for `confirmed_account` (those without a receipt), oldest
    /// first, scoped to `scope_filter` (`None` = account-wide, `Some(ws)` = single workspace).
    /// Returns the merged `skipped` entries, or fails closed with a retryable error before the
    /// caller writes any new intent.
    async fn drain_unfinished_intents(
        &self,
        scoped_dir: &Path,
        acct_hash: &str,
        confirmed_account: &str,
        current_reset_id: &str,
        scope_filter: Option<&str>,
    ) -> PortResult<Vec<ResetSkippedTarget>> {
        let intents_dir = scoped_dir.join(DESKTOP_RESET_INTENTS_DIR).join(acct_hash);
        let entries = match fs::read_dir(&intents_dir) {
            Ok(rd) => rd,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => {
                return Err(PortError::retryable(
                    format!("e2ee_reset_intent_list_failed: {err}"),
                    None,
                ));
            }
        };

        let receipts_dir = scoped_dir.join(DESKTOP_RESET_RECEIPTS_DIR).join(acct_hash);
        let mut pending: Vec<(std::time::SystemTime, String, std::path::PathBuf)> = Vec::new();
        for entry_res in entries {
            let entry = entry_res.map_err(|err| {
                PortError::retryable(format!("e2ee_reset_intent_list_failed: {err}"), None)
            })?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let Some(old_reset_id) = name.strip_suffix(".json") else {
                continue;
            };
            if old_reset_id == current_reset_id {
                continue;
            }
            let old_receipt_path = receipts_dir.join(format!("{old_reset_id}.json"));
            let has_receipt = old_receipt_path.try_exists().map_err(|err| {
                PortError::retryable(format!("e2ee_reset_receipt_check_failed: {err}"), None)
            })?;
            if has_receipt {
                continue;
            }
            let mtime = fs::metadata(&path)
                .and_then(|m| m.modified())
                .map_err(|err| {
                    PortError::retryable(format!("e2ee_reset_intent_unreadable: {err}"), None)
                })?;
            pending.push((mtime, old_reset_id.to_string(), path));
        }

        pending.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut merged_skipped = Vec::new();
        for (_, old_reset_id, old_intent_path) in pending {
            let old_intent = load_and_validate_unfinished_intent(
                &old_intent_path,
                &old_reset_id,
                confirmed_account,
            )?;
            let (_, old_skipped) = self
                .execute_reset_intent(
                    scoped_dir,
                    acct_hash,
                    &old_intent,
                    &old_intent_path,
                    &[],
                    scope_filter,
                )
                .await
                .map_err(|err| {
                    if err.disposition().is_retryable() {
                        err
                    } else {
                        PortError::retryable(err.message, None)
                    }
                })?;
            merged_skipped.extend(old_skipped);
        }
        Ok(merged_skipped)
    }

    /// Pure read-only check verifying whether every target of `intent` outside `scope_filter`
    /// already has a valid archive and no remaining active matching state. Any read error or
    /// still-active target returns `false` so the intent stays receipt-less without failing.
    async fn out_of_scope_targets_already_done(
        &self,
        scoped_dir: &Path,
        archive_dir: &Path,
        intent: &ResetIntent,
        scope_filter: Option<&str>,
        intent_ws_geneses: &BTreeMap<String, Option<String>>,
    ) -> bool {
        let Some(scope_ws) = scope_filter else {
            return true;
        };
        let scope_ws_gh = intent_ws_geneses.get(scope_ws).and_then(Option::as_deref);

        for target in &intent.workspaces {
            if target.workspace_id == scope_ws {
                continue;
            }
            let ws_file = archive_dir.join(workspace_archive_filename(target));
            if !ws_file.exists()
                || !validate_workspace_archive(&ws_file, &intent.account_id, target)
            {
                return false;
            }
            let ws = WorkspaceId(target.workspace_id.clone());
            match self.pins.read_pin_strict(&intent.server_id, &ws) {
                Ok(Some(WorkspaceSecurityMode::Encrypted { genesis_hash }))
                    if target
                        .genesis_hash
                        .as_deref()
                        .is_none_or(|gh| gh == genesis_hash) =>
                {
                    return false;
                }
                Ok(_) => {}
                Err(_) => return false,
            }
            if let Some(gid) = target
                .genesis_hash
                .as_deref()
                .and_then(|gh| decode_hex_32(gh, "genesisHash").ok())
            {
                match self.store.load(&self.custody_scope(gid)).await {
                    Ok(Some(row)) => {
                        let is_tombstone = row.custody_blob.is_empty()
                            && row.ledger_checkpoint_cbor.is_empty()
                            && target
                                .custody_rev
                                .is_some_and(|r| row.rev == r.saturating_add(1));
                        let matches_target =
                            target
                                .custody_blob_sha256
                                .as_deref()
                                .is_some_and(|expected| {
                                    sha256_hex(&row.custody_blob) == expected
                                        && target.custody_rev.is_none_or(|r| row.rev == r)
                                });
                        if is_tombstone || matches_target {
                            return false;
                        }
                    }
                    Ok(None) => {}
                    Err(_) => return false,
                }
            }
            let rec_path = workspace_records_path(scoped_dir, &ws);
            match workspace_records_match_genesis_strict(&rec_path, target.genesis_hash.as_deref())
            {
                Ok(None) | Ok(Some(false)) => {}
                Ok(Some(true)) | Err(_) => return false,
            }
        }

        let mut remaining_creations = Vec::new();
        for target in &intent.creations {
            let in_scope = match resolve_creation_link(
                target.bound_workspace_id.as_deref(),
                &target.genesis_hash_hex,
                intent_ws_geneses,
            ) {
                CreationLink::Workspace(ref owner) => owner == scope_ws,
                CreationLink::Conflict => scope_ws_gh == Some(target.genesis_hash_hex.as_str()),
                CreationLink::Standalone => false,
            };
            if !in_scope {
                remaining_creations.push(target);
            }
        }
        if !remaining_creations.is_empty() {
            let Ok(current_creations) = self.read_creations_map_strict().await else {
                return false;
            };
            for target in remaining_creations {
                let c_file = archive_dir.join(creation_archive_filename(target));
                if !c_file.exists() || !validate_creation_archive(&c_file, target) {
                    return false;
                }
                if current_creations
                    .get(&target.key)
                    .is_some_and(|curr| creation_entry_matches_target(curr, target))
                {
                    return false;
                }
            }
        }
        true
    }

    async fn execute_reset_intent(
        &self,
        scoped_dir: &Path,
        acct_hash: &str,
        intent: &ResetIntent,
        intent_path: &Path,
        prior_skipped: &[ResetSkippedTarget],
        scope_filter: Option<&str>,
    ) -> PortResult<(Option<String>, Vec<ResetSkippedTarget>)> {
        let intent_ws_geneses: BTreeMap<String, Option<String>> = intent
            .workspaces
            .iter()
            .map(|w| (w.workspace_id.clone(), w.genesis_hash.clone()))
            .collect();
        let scope_ws_gh =
            scope_filter.and_then(|ws_id| intent_ws_geneses.get(ws_id).and_then(Option::as_deref));
        let in_scope_ws = |ws_id: &str| scope_filter.is_none_or(|s| ws_id == s);
        let in_scope_creation = |c: &ResetIntentCreation| match scope_filter {
            None => true,
            Some(s) => match resolve_creation_link(
                c.bound_workspace_id.as_deref(),
                &c.genesis_hash_hex,
                &intent_ws_geneses,
            ) {
                CreationLink::Workspace(ref owner) => owner == s,
                CreationLink::Conflict => scope_ws_gh == Some(c.genesis_hash_hex.as_str()),
                CreationLink::Standalone => false,
            },
        };

        let matched_any_ws = intent
            .workspaces
            .iter()
            .any(|w| in_scope_ws(&w.workspace_id));
        let matched_any_creation = intent.creations.iter().any(&in_scope_creation);
        let covers_all_targets = scope_filter.is_none()
            || (intent
                .workspaces
                .iter()
                .all(|w| in_scope_ws(&w.workspace_id))
                && intent.creations.iter().all(&in_scope_creation));
        if let Some(s) = scope_filter
            && !matched_any_ws
            && !matched_any_creation
            && intent.target_workspace_id.as_deref() != Some(s)
        {
            return Ok((None, prior_skipped.to_vec()));
        }

        let archive_dir = scoped_dir
            .join(DESKTOP_RESET_ARCHIVES_DIR)
            .join(acct_hash)
            .join(&intent.reset_id);
        let receipt_path = scoped_dir
            .join(DESKTOP_RESET_RECEIPTS_DIR)
            .join(acct_hash)
            .join(format!("{}.json", intent.reset_id));

        // Phase 2 (Archive per target from the intent):
        // Keep valid existing archive files, write missing/invalid ones from matching active state
        // (moving invalid files aside without deleting them), and skip any target whose archive is
        // missing/invalid and whose artifacts either fail to read or no longer match the intent.
        let mut skipped: Vec<ResetSkippedTarget> = prior_skipped.to_vec();
        let mut valid_ws_archives: BTreeSet<String> = BTreeSet::new();
        let mut valid_creation_archives: BTreeSet<String> = BTreeSet::new();
        let mut skipped_ws_ids: BTreeSet<String> = BTreeSet::new();
        let mut skipped_genesis_hashes: BTreeSet<String> = BTreeSet::new();
        let mut skipped_creation_keys: BTreeSet<String> = BTreeSet::new();

        for target in &intent.workspaces {
            if !in_scope_ws(&target.workspace_id) {
                continue;
            }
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
                let (records, position) = match read_workspace_records_strict(scoped_dir, &ws) {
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

        if matched_any_creation {
            let current_creations_res = self.read_creations_map_strict().await;
            for target in &intent.creations {
                if !in_scope_creation(target) {
                    continue;
                }
                let c_file = archive_dir.join(creation_archive_filename(target));
                if c_file.exists() && validate_creation_archive(&c_file, target) {
                    valid_creation_archives.insert(target.key.clone());
                    continue;
                }
                let current_creations = match &current_creations_res {
                    Ok(map) => map,
                    Err(reason) => {
                        if skipped_creation_keys.insert(target.key.clone()) {
                            skipped.push(ResetSkippedTarget {
                                kind: "creation".to_string(),
                                id: target.request_id.clone(),
                                reason: reason.clone(),
                            });
                        }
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
                    if skipped_creation_keys.insert(target.key.clone()) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: target.request_id.clone(),
                            reason: reason.to_string(),
                        });
                    }
                }
            }
        }

        // Phase 3 (Unified workspace + linked-creation delete groups, atomic & all-or-nothing):
        // Group each workspace with creations linked via `resolve_creation_link`, acquire linked
        // creation locks (sorted by key) then the workspace lock, validate the entire group
        // (including `genesis_conflict`) before any delete, and keep or delete together.
        let mut handled_creation_keys: BTreeSet<String> = BTreeSet::new();
        for target in &intent.workspaces {
            if !in_scope_ws(&target.workspace_id) {
                continue;
            }
            let mut linked_creations: Vec<&ResetIntentCreation> = intent
                .creations
                .iter()
                .filter(|c| {
                    match resolve_creation_link(
                        c.bound_workspace_id.as_deref(),
                        &c.genesis_hash_hex,
                        &intent_ws_geneses,
                    ) {
                        CreationLink::Workspace(ref owner) => owner == &target.workspace_id,
                        CreationLink::Conflict => {
                            target.genesis_hash.as_deref() == Some(c.genesis_hash_hex.as_str())
                        }
                        CreationLink::Standalone => false,
                    }
                })
                .collect();
            linked_creations.sort_by(|a, b| a.key.cmp(&b.key));
            for c in &linked_creations {
                handled_creation_keys.insert(c.key.clone());
            }

            if !valid_ws_archives.contains(&target.workspace_id)
                || linked_creations
                    .iter()
                    .any(|c| !valid_creation_archives.contains(&c.key))
            {
                if valid_ws_archives.contains(&target.workspace_id)
                    && skipped_ws_ids.insert(target.workspace_id.clone())
                {
                    skipped.push(ResetSkippedTarget {
                        kind: "workspace".to_string(),
                        id: target.workspace_id.clone(),
                        reason: "linked_creation_not_archived".to_string(),
                    });
                    if let Some(ref gh) = target.genesis_hash {
                        skipped_genesis_hashes.insert(gh.clone());
                    }
                }
                for c in &linked_creations {
                    if valid_creation_archives.contains(&c.key)
                        && skipped_creation_keys.insert(c.key.clone())
                    {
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
                if skipped_ws_ids.insert(target.workspace_id.clone()) {
                    skipped.push(ResetSkippedTarget {
                        kind: "workspace".to_string(),
                        id: target.workspace_id.clone(),
                        reason: reason.clone(),
                    });
                }
                if let Some(ref gh) = target.genesis_hash {
                    skipped_genesis_hashes.insert(gh.clone());
                }
                for c in &linked_creations {
                    if skipped_creation_keys.insert(c.key.clone()) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: c.request_id.clone(),
                            reason: reason.clone(),
                        });
                    }
                }
            };

            let all_pins = match self.pins.read_all_pins_strict(&intent.server_id, &ws) {
                Ok(pins) => pins,
                Err(reason) => {
                    skip_group(reason);
                    continue;
                }
            };
            let current_pin = all_pins.get(&ws).cloned();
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

            let rec_path = workspace_records_path(scoped_dir, &ws);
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

            // Validate linked creations and reject any genesis claimed by another workspace.
            if !linked_creations.is_empty() || target.genesis_hash.is_some() {
                let current_creations = match self.read_creations_map_strict().await {
                    Ok(map) => map,
                    Err(reason) => {
                        skip_group(reason);
                        continue;
                    }
                };
                if has_genesis_conflict(
                    &target.workspace_id,
                    target.genesis_hash.as_deref(),
                    &all_pins,
                    &current_creations,
                ) {
                    skip_group("genesis_conflict".to_string());
                    continue;
                }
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

            // 1. Conditional SQLite CAS fence first: on `Conflict`, zero state is touched.
            if let (Some(s), Some(row)) = (scope.as_ref(), current_row.as_ref())
                && !is_resuming_tombstone
            {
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

            // 2. Delete linked creation records while the workspace pin still links them to W.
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

            // 3. Delete custody row, readers/runtime, and ledger records.
            if let (Some(s), Some(_)) = (scope.as_ref(), current_row.as_ref())
                && let Err(err) = self.store.delete(s).await
            {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("delete custody failed: {err}"),
                ));
            }

            self.desktop_readers.write().remove(&ws);
            let slot = self.workspaces.write().remove(&ws);
            if let Some(WorkspaceE2eeSlot::Encrypted(enc)) = slot {
                drop(enc.runtime.lock().await);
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

            // 4. Remove the workspace pin LAST so any mid-delete interrupt leaves W pinned to G
            //    and recoverable under both the original resetId and a new resetId after restart.
            if pin_belongs_to_intent {
                let _removed_pin = self.pins.remove_pin_if_matches_for_explicit_reset(
                    &intent.server_id,
                    &ws,
                    target.genesis_hash.as_deref(),
                )?;
            }
        }

        // Phase 3b (Standalone creation records with no linked workspace):
        // Only runs when scope is account-wide (`scope_filter.is_none()`).
        // Take each target's per-(accountId, requestId) lock for atomic check-and-delete.
        if scope_filter.is_none() {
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
                    if skipped_creation_keys.insert(target.key.clone()) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: target.request_id.clone(),
                            reason: "workspace_kept".to_string(),
                        });
                    }
                    continue;
                }
                let op_lock = self.desktop_creation_lock(&target.key);
                let _op_guard = op_lock.lock().await;
                if let Err(reason) = self.read_creations_map_strict().await {
                    if skipped_creation_keys.insert(target.key.clone()) {
                        skipped.push(ResetSkippedTarget {
                            kind: "creation".to_string(),
                            id: target.request_id.clone(),
                            reason,
                        });
                    }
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
                if let Some(skip_item) = maybe_skip
                    && skipped_creation_keys.insert(target.key.clone())
                {
                    skipped.push(skip_item);
                }
            }
        }

        // Phase 4 (Receipt last): write the intent receipt ONLY when every group in `intent` has
        // completed (either covered by this scope, or all remaining groups are already done).
        let all_targets_completed = if covers_all_targets {
            true
        } else {
            self.out_of_scope_targets_already_done(
                scoped_dir,
                &archive_dir,
                intent,
                scope_filter,
                &intent_ws_geneses,
            )
            .await
        };
        if !all_targets_completed {
            return Ok((None, skipped));
        }

        let archive = (!valid_ws_archives.is_empty()
            || !valid_creation_archives.is_empty()
            || !covers_all_targets)
            .then(|| archive_dir.display().to_string());
        write_private_json_atomic(
            &receipt_path,
            &ResetReceipt {
                v: 1,
                reset_id: intent.reset_id.clone(),
                account_id: intent.account_id.clone(),
                target_workspace_id: intent.target_workspace_id.clone(),
                archive: archive.clone(),
                skipped: skipped.clone(),
            },
        )?;
        if let Err(err) = fs::remove_file(intent_path)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(
                error = %err,
                intent = %intent_path.display(),
                "best-effort cleanup of completed reset intent failed"
            );
        }
        Ok((archive, skipped))
    }
}
