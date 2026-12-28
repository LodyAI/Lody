//! Desktop E2EE identity reset (`desktop_reset_identity`).
//!
//! Confirms the live account, archives every target in scope before deleting,
//! deletes custody, pin, ledger records, active readers/runtime, and pending
//! creations (treating already-missing artifacts as no-ops), then writes an
//! idempotent receipt.

use super::LoroE2eeRuntimeEngine;
use super::desktop_lifecycle::{
    AccountResolution, PendingDesktopCreation, validate_uuid_v4_like, validate_workspace_id,
    workspace_records_path, write_private_json_atomic,
};
use super::lifecycle::WorkspaceE2eeSlot;
use crate::util::{decode_hex_32, optional_str, require_str};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::CustodyContainer;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

const DESKTOP_RESET_ARCHIVES_DIR: &str = "e2ee_reset_archives";
const DESKTOP_RESET_RECEIPTS_DIR: &str = "e2ee_reset_receipts";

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

fn account_dir_hash(account_id: &str) -> String {
    hex::encode(Sha256::digest(account_id.as_bytes()))
}

fn read_reset_receipt(dir: &Path, account_id: &str, reset_id: &str) -> Option<ResetReceipt> {
    let path = dir
        .join(DESKTOP_RESET_RECEIPTS_DIR)
        .join(account_dir_hash(account_id))
        .join(format!("{reset_id}.json"));
    let raw = fs::read(&path).ok()?;
    serde_json::from_slice::<ResetReceipt>(&raw).ok()
}

fn write_reset_receipt(dir: &Path, receipt: &ResetReceipt) -> PortResult<()> {
    let path = dir
        .join(DESKTOP_RESET_RECEIPTS_DIR)
        .join(account_dir_hash(&receipt.account_id))
        .join(format!("{}.json", receipt.reset_id));
    write_private_json_atomic(&path, receipt)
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

        let explicit_ws = optional_str(payload, "workspaceId").map(ToOwned::to_owned);
        let target_workspace_id = explicit_ws.or_else(|| {
            if !workspace_id.0.is_empty() && workspace_id.0 != "__account__" {
                Some(workspace_id.0.clone())
            } else {
                None
            }
        });
        if let Some(ref ws) = target_workspace_id {
            validate_workspace_id(ws)?;
        }

        // Destructive reset always requires a live confirmed account.
        let expected_account = optional_str(payload, "expectedAccountId")
            .or_else(|| optional_str(payload, "accountId"));
        let account_id = match self.resolve_account().await {
            AccountResolution::Confirmed(acct) => {
                if let Some(exp) = expected_account
                    && exp != acct
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_account_mismatch",
                    ));
                }
                acct
            }
            AccountResolution::SignedOut => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_account_unavailable",
                ));
            }
            AccountResolution::OfflineCached(_) | AccountResolution::OfflineUnknown => {
                return Err(PortError::retryable("e2ee_account_unavailable", None));
            }
        };

        let reset_lock = self.desktop_reset_lock(&account_id);
        let _reset_guard = reset_lock.lock().await;

        let scoped_dir = self.pins.scoped_dir();
        if let Some(ref dir) = scoped_dir
            && let Some(receipt) = read_reset_receipt(dir, &account_id, reset_id)
        {
            return Ok(json!({ "archive": receipt.archive }));
        }

        let account_user_bytes = Self::account_user_id_bytes(&account_id);
        let all_pins = self.pins.snapshot();
        let all_creations = self.load_creations_map().await?;

        // 1. Collect workspaces and pending creations in scope for this confirmed account.
        let mut target_workspaces: BTreeMap<WorkspaceId, Option<String>> = BTreeMap::new();
        let mut target_creation_keys: BTreeSet<String> = BTreeSet::new();

        if let Some(ref ws_str) = target_workspace_id {
            let ws = WorkspaceId(ws_str.clone());
            let pin_genesis = match all_pins.get(&ws) {
                Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                    Some(genesis_hash.clone())
                }
                _ => None,
            };
            let mut belongs_to_account = true;
            if let Some(ref gh) = pin_genesis
                && let Ok(gid) = decode_hex_32(gh, "genesisHash")
                && let Some(stored) = self
                    .store
                    .load(&self.custody_scope(gid))
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                && !stored.custody_blob.is_empty()
                && let Ok(container) = CustodyContainer::decode(&stored.custody_blob)
                && container.user_id != account_user_bytes
            {
                belongs_to_account = false;
            }
            if belongs_to_account {
                let mut linked_genesis = pin_genesis.clone();
                for (key, entry) in &all_creations {
                    if entry.account_id != account_id {
                        continue;
                    }
                    let bound_match = entry.bound_workspace_id.as_deref() == Some(ws_str.as_str());
                    let genesis_match = entry.bound_workspace_id.is_none()
                        && pin_genesis.as_deref() == Some(entry.genesis_hash_hex.as_str());
                    if bound_match || genesis_match {
                        target_creation_keys.insert(key.clone());
                        if linked_genesis.is_none() {
                            linked_genesis = Some(entry.genesis_hash_hex.clone());
                        }
                    }
                }
                if pin_genesis.is_some() || !target_creation_keys.is_empty() {
                    target_workspaces.insert(ws, linked_genesis);
                }
            }
        } else {
            for (ws, mode) in &all_pins {
                let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode else {
                    continue;
                };
                let Ok(gid) = decode_hex_32(genesis_hash, "genesisHash") else {
                    continue;
                };
                if let Some(stored) = self
                    .store
                    .load(&self.custody_scope(gid))
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                    && !stored.custody_blob.is_empty()
                    && let Ok(container) = CustodyContainer::decode(&stored.custody_blob)
                    && container.user_id == account_user_bytes
                {
                    target_workspaces.insert(ws.clone(), Some(genesis_hash.clone()));
                }
            }
            for (key, entry) in &all_creations {
                if entry.account_id != account_id {
                    continue;
                }
                target_creation_keys.insert(key.clone());
                if let Some(ref bws) = entry.bound_workspace_id {
                    target_workspaces
                        .entry(WorkspaceId(bws.clone()))
                        .or_insert_with(|| Some(entry.genesis_hash_hex.clone()));
                }
            }
        }

        // 2. Write archives for every target in scope before deleting anything.
        let mut archive_path_out: Option<String> = None;
        if let Some(ref dir) = scoped_dir
            && (!target_workspaces.is_empty() || !target_creation_keys.is_empty())
        {
            let archive_dir = dir
                .join(DESKTOP_RESET_ARCHIVES_DIR)
                .join(account_dir_hash(&account_id))
                .join(reset_id);
            fs::create_dir_all(&archive_dir).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("mkdir archive: {e}"))
            })?;

            for (ws, gh_opt) in &target_workspaces {
                let mut custody_blob_hex: Option<String> = None;
                let mut ledger_ckpt_hex: Option<String> = None;
                let mut custody_rev: Option<u64> = None;
                if let Some(gh) = gh_opt
                    && let Ok(gid) = decode_hex_32(gh, "genesisHash")
                    && let Some(stored) = self
                        .store
                        .load(&self.custody_scope(gid))
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                {
                    custody_rev = Some(stored.rev);
                    if !stored.custody_blob.is_empty() {
                        custody_blob_hex = Some(hex::encode(&stored.custody_blob));
                    }
                    if !stored.ledger_checkpoint_cbor.is_empty() {
                        ledger_ckpt_hex = Some(hex::encode(&stored.ledger_checkpoint_cbor));
                    }
                }
                let (records, position) = self.load_workspace_records_and_position(ws);
                let ws_file = archive_dir.join(format!("ws-{}.json", hex::encode(ws.0.as_bytes())));
                if !ws_file.exists() {
                    write_private_json_atomic(
                        &ws_file,
                        &json!({
                            "workspaceId": ws.0,
                            "accountId": account_id,
                            "genesisHash": gh_opt,
                            "custodyRev": custody_rev,
                            "custodyBlobHex": custody_blob_hex,
                            "ledgerCheckpointCborHex": ledger_ckpt_hex,
                            "ledgerRecords": records,
                            "ledgerPosition": position,
                        }),
                    )?;
                }
            }

            if !target_creation_keys.is_empty() {
                let archived_creations: Vec<&PendingDesktopCreation> = target_creation_keys
                    .iter()
                    .filter_map(|k| all_creations.get(k))
                    .collect();
                let creations_file = archive_dir.join("pending-creations.json");
                if !creations_file.exists() {
                    write_private_json_atomic(&creations_file, &archived_creations)?;
                }
            }

            archive_path_out = Some(archive_dir.to_string_lossy().into_owned());
        }

        // 3. Delete custody, pin, ledger records, active readers/runtime, and pending creations.
        for (ws, gh_opt) in &target_workspaces {
            let removed = self.desktop_readers.write().remove(ws);
            self.open_key_rounds.cancel_workspace(ws);
            if removed.is_some_and(|m| !m.is_empty()) {
                self.notify_desktop_readers_closed(ws);
            }
            self.private_rings.lock().reset_workspace(ws);
            self.unsealed_deks.write().evict_workspace(ws);
            let slot = self.workspaces.write().remove(ws);
            if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slot {
                drop(s.runtime.lock().await);
            }
            self.last_unlocked_epoch.write().remove(ws);
            if let Some(ring) = self.at_rest_keys.as_ref() {
                ring.forget(&ws.0);
            }
            if let Some(gh) = gh_opt
                && let Ok(gid) = decode_hex_32(gh, "genesisHash")
            {
                let scope = self.custody_scope(gid);
                self.store
                    .delete(&scope)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
            drop(self.wiper.drop_namespace(&ws.0).await);
            self.remove_pin_for_reset(ws)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            self.desktop_ledger_records.write().remove(ws);
            self.desktop_ledger_positions.write().remove(ws);
            if let Some(ref dir) = scoped_dir {
                let rec_path = workspace_records_path(dir, ws);
                match fs::remove_file(&rec_path) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            format!("remove ledger records: {e}"),
                        ));
                    }
                }
            }
            self.desktop_rpc_originals.write().remove(ws);
            self.desktop_local_pairings.write().remove(&ws.0);
        }

        if !target_creation_keys.is_empty() {
            for key in &target_creation_keys {
                if let Some(entry) = all_creations.get(key)
                    && let Ok(gid) = decode_hex_32(&entry.genesis_hash_hex, "genesisHash")
                {
                    self.store
                        .delete(&self.custody_scope(gid))
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                }
            }
            self.mutate_creations_map(|map| {
                for key in &target_creation_keys {
                    map.remove(key);
                }
                Ok(())
            })
            .await?;
        }

        // 4. Write receipt.
        if let Some(ref dir) = scoped_dir {
            write_reset_receipt(
                dir,
                &ResetReceipt {
                    v: 1,
                    reset_id: reset_id.to_string(),
                    account_id: account_id.clone(),
                    target_workspace_id,
                    archive: archive_path_out.clone(),
                },
            )?;
        }

        Ok(json!({ "archive": archive_path_out }))
    }
}
