//! Wave RT-1C Recovery Vault v1 & JSON recovery bundle handlers.
//! Enforces the zero fake-success rule: every backup, file export, password update,
//! and restore performs real cryptographic sealing/verification or returns an explicit
//! `capability_unavailable` / `InvalidInput` / `Forbidden` error.

use super::custody_state::{
    PersistedVaultEntry, PersistedVaultState, load_vault_state, save_vault_state,
};
use super::pins::is_valid_genesis_hash;
use super::projection::sample_state_event;
use super::s5_ops::{
    decode_s5, encode_s5, open_recovery_bundle_json, random_bytes, seal_recovery_bundle_json,
};
use super::{LoroE2eeRuntimeEngine, binding::decode_hex_32, binding::map_runtime_err};
use crate::e2ee::ClientE2eeEngine;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_mobile_projection::{
    E2eeRecoveryMethod, E2eeRecoveryOperation, E2eeRecoveryParams, E2eeRecoveryPasskeySummary,
    E2eeRecoveryResult, E2eeRecoveryVaultPlan, E2eeRecoveryVaultWorkspaceStatus,
    E2eeReplaceCheckpointParams, E2eeReplaceCheckpointResult,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::{RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto};
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::epoch::EpochHistoryLink;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{envelope_routing, open_epoch_envelope};
use loro_e2ee::loro_e2ee_core::protocol::epoch::history::recover_epoch_history;
use loro_e2ee::loro_e2ee_core::protocol::ledger::{LedgerTip, hash_record_bytes};
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    IndexUpdate, MAX_VAULT_PASSWORD_GENERATIONS, RecoveryPackageV2, RecoveryVault, VaultCiphertext,
    normalize_recovery_password, open_recovery_file, password_wrap_entry_id,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    CustodyContainer, CustodyScope, GroupLocalState, KekCustody, LedgerCheckpointPayload,
    RuntimeError,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

pub(super) async fn s5_recovery(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeRecoveryParams = decode_s5("e2eeRecovery", params)?;
    match p.operation {
        E2eeRecoveryOperation::Export => handle_export(engine, p).await,
        E2eeRecoveryOperation::Verify => handle_verify(p).await,
        E2eeRecoveryOperation::Restore => Box::pin(handle_restore(engine, p)).await,
        E2eeRecoveryOperation::VaultPlan => handle_vault_plan(engine).await,
        E2eeRecoveryOperation::VaultSetup => Box::pin(handle_vault_setup(engine, p)).await,
        E2eeRecoveryOperation::VaultSetPassword => {
            Box::pin(handle_vault_set_password(engine, p)).await
        }
        E2eeRecoveryOperation::VaultSaveFile => Box::pin(handle_vault_save_file(engine, p)).await,
        E2eeRecoveryOperation::VaultRestore => Box::pin(handle_vault_restore(engine, p)).await,
        E2eeRecoveryOperation::VaultRemovePassword | E2eeRecoveryOperation::VaultRemovePasskey => {
            handle_vault_remove_slot(engine, p).await
        }
        E2eeRecoveryOperation::VaultListPasskeys => handle_vault_list_passkeys(engine, p).await,
        E2eeRecoveryOperation::VaultAddPasskey => handle_vault_add_passkey(engine, p).await,
        E2eeRecoveryOperation::VaultReplace
        | E2eeRecoveryOperation::VaultContinueReplacement
        | E2eeRecoveryOperation::VaultAbandonReplacement => Err(PortError::capability_unavailable(
            "recovery_vault_replacement_unavailable: whole-vault replacement is not yet supported on mobile",
        )),
        E2eeRecoveryOperation::VaultSecurityEvents => Err(PortError::capability_unavailable(
            "recovery_vault_security_events_unavailable: security events feed is not yet supported",
        )),
    }
}

pub(super) async fn s5_replace_checkpoint(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeReplaceCheckpointParams = decode_s5("e2eeReplaceCheckpoint", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    if let (Some(bundle), Some(pw)) = (p.recovery_bundle_json.as_deref(), p.password.as_deref()) {
        Box::pin(restore_workspace_from_v2_bundle(
            engine,
            Some(&ws),
            bundle,
            pw,
        ))
        .await?;
    } else if p.pairing_code.is_some() {
        drop(engine.handle_sync_ledger(&ws, &json!({})).await?);
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: e2eeReplaceCheckpoint requires pairingCode or recoveryBundleJson+password",
        ));
    }
    drop(engine.refresh_and_emit_status(&ws).await?);
    let ev = sample_state_event(engine, &ws).await?;
    encode_s5(
        "e2eeReplaceCheckpoint",
        E2eeReplaceCheckpointResult {
            ok: true,
            state: ev.state,
            epoch: ev.epoch,
        },
    )
}

async fn handle_export(engine: &LoroE2eeRuntimeEngine, p: E2eeRecoveryParams) -> PortResult<Value> {
    let ws_id = p.workspace_id.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId is required for recovery export",
        )
    })?;
    let ws = WorkspaceId(ws_id.clone());
    let mat = engine.unseal_active_device_material(&ws).await?;
    let loaded = engine
        .store
        .load(&mat.scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee custody not initialized"))?;
    let container = CustodyContainer::decode(&loaded.custody_blob)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let aad = loro_e2ee::custody_kek_aad(&mat.scope, &container.device_id)
        .map_err(|e| map_runtime_err(&e))?;
    let dek = engine
        .kek_adapter(&ws, "lody-host-kek")
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let (secrets, _ident) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &mat.scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .map_err(|e| map_runtime_err(&e))?;

    let dev_hex = hex::encode(mat.device_id);
    let payload = json!({
        "formatVersion": 2,
        "workspaceId": ws_id,
        "genesisHash": mat.genesis_hash,
        "deviceId": dev_hex,
        "deviceCredential": mat.credential_hex.as_str(),
        "deviceSeeds": {
            "signatureSeedBase64": BASE64_STANDARD.encode(secrets.signature_seed),
            "encryptionSeedBase64": BASE64_STANDARD.encode(secrets.encryption_seed),
            "transportSeedBase64": BASE64_STANDARD.encode(secrets.transport_seed),
            "deviceId": dev_hex,
        },
    });
    let (bundle_json, file_name) = seal_recovery_bundle_json(
        &ws_id,
        &mat.genesis_hash,
        &dev_hex,
        &payload,
        p.password.as_deref(),
    )?;
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws_id),
            genesis_hash: Some(mat.genesis_hash),
            bundle_json: Some(bundle_json),
            file_name: Some(file_name),
            ..Default::default()
        },
    )
}

async fn handle_verify(p: E2eeRecoveryParams) -> PortResult<Value> {
    let bundle = p
        .bundle_json
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "bundleJson is required"))?;
    let pw = p
        .password
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "password is required"))?;
    let opened = open_recovery_bundle_json(&bundle, &pw)?;
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: opened["workspaceId"].as_str().map(ToOwned::to_owned),
            genesis_hash: opened["genesisHash"].as_str().map(ToOwned::to_owned),
            summary: Some("verified".to_string()),
            ..Default::default()
        },
    )
}

async fn handle_restore(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let bundle = p
        .bundle_json
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "bundleJson is required"))?;
    let pw = p
        .password
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "password is required"))?;
    let explicit_ws = p
        .workspace_id
        .as_deref()
        .map(|s| WorkspaceId(s.to_string()));
    let (ws_id, genesis_hash) = Box::pin(restore_workspace_from_v2_bundle(
        engine,
        explicit_ws.as_ref(),
        &bundle,
        &pw,
    ))
    .await?;
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws_id.clone()),
            genesis_hash: Some(genesis_hash),
            restored_workspace_ids: Some(vec![ws_id]),
            ..Default::default()
        },
    )
}

async fn restore_workspace_from_v2_bundle(
    engine: &LoroE2eeRuntimeEngine,
    explicit_ws: Option<&WorkspaceId>,
    bundle_json: &str,
    password: &str,
) -> PortResult<(String, String)> {
    let opened = open_recovery_bundle_json(bundle_json, password)?;
    let ws_id = explicit_ws
        .map(|w| w.0.clone())
        .or_else(|| opened["workspaceId"].as_str().map(ToOwned::to_owned))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "workspaceId missing"))?;
    if let Some(bundle_ws) = opened["workspaceId"].as_str()
        && bundle_ws != ws_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "recovery bundle workspaceId mismatch",
        ));
    }
    let genesis_hash = opened["genesisHash"]
        .as_str()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "genesisHash missing"))?
        .to_string();
    if !is_valid_genesis_hash(&genesis_hash) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "recovery bundle contains invalid genesisHash",
        ));
    }
    let gid = decode_hex_32(&genesis_hash, "genesisHash")?;
    let bundle_device_id = opened["deviceId"].as_str().map(str::to_ascii_lowercase);
    let ws = WorkspaceId(ws_id.clone());

    engine.check_pin_isolation(&ws, true)?;
    if matches!(
        engine.pinned_mode(&ws),
        Some(WorkspaceSecurityMode::Plaintext)
    ) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "cannot restore encrypted recovery bundle into a pinned plaintext workspace",
        ));
    }

    // Verify ledger history from cloud (if cloud attached) and verify genesis hash on chain.
    if let Ok(cloud) = engine.require_cloud_rpc() {
        let (_records, view) =
            fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws_id, gid).await?;
        if let Some(ref exp_dev_hex) = bundle_device_id {
            let exp_dev = decode_hex_32(exp_dev_hex, "deviceId")?;
            if !view.inspect_state().devices.contains_key(&exp_dev) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "recovery bundle device is no longer active on verified ledger",
                ));
            }
        }
    }

    let server_id = engine
        .control_backend
        .profile()
        .server_id
        .as_str()
        .to_string();
    let scope = CustodyScope {
        server_id,
        group_id: gid,
    };
    let existing = engine
        .store
        .load(&scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if existing.is_some_and(|st| !st.custody_blob.is_empty()) {
        engine.verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            },
        )?;
        let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
        Box::pin(rt.unlock())
            .await
            .map_err(|e| engine.handle_runtime_err(&ws, e))?;
        if let (Some(actual_dev), Some(exp_dev_hex)) = (rt.device_id().await, bundle_device_id)
            && hex::encode(actual_dev) != exp_dev_hex
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "recovery bundle deviceId does not match local device custody",
            ));
        }
        engine.mark_workspace_unlocked(&ws, true).await;
        drop(engine.refresh_and_emit_status(&ws).await?);
        return Ok((ws_id, genesis_hash));
    }

    Err(PortError::capability_unavailable(
        "recovery_restore_no_custody: v2 JSON bundle verified, but cold restore requires Recovery Vault entry or delivered epoch envelopes",
    ))
}

async fn persisted_or_cached_vault_state(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<Option<PersistedVaultState>> {
    if let Some(disk) = load_vault_state(engine).await? {
        *engine.cached_vault_state.lock().await = Some(disk.clone());
        return Ok(Some(disk));
    }
    Ok(engine.cached_vault_state.lock().await.clone())
}

async fn persist_vault_state(
    engine: &LoroE2eeRuntimeEngine,
    state: PersistedVaultState,
) -> PortResult<()> {
    save_vault_state(engine, &state).await?;
    *engine.cached_vault_state.lock().await = Some(state);
    Ok(())
}

async fn cloud_read_entry(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    vault_id: &str,
    entry_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud
        .call_convex(
            "query",
            "e2eeRecoveryVault:readEntry",
            None,
            json!({ "vaultId": vault_id, "entryId": entry_id }),
        )
        .await?;
    if val.is_null() {
        return Ok(None);
    }
    let dto: RecoveryVaultCiphertextDto = serde_json::from_value(val).map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("decode e2eeRecoveryVault:readEntry: {e}"),
        )
    })?;
    let ct = dto.to_core().map_err(|e| {
        PortError::new(
            PortErrorKind::Forbidden,
            format!("invalid vault ciphertext: {e}"),
        )
    })?;
    Ok(Some(ct))
}

async fn cloud_read_index(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    vault_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud
        .call_convex(
            "query",
            "e2eeRecoveryVault:readIndex",
            None,
            json!({ "vaultId": vault_id }),
        )
        .await?;
    if val.is_null() {
        return Ok(None);
    }
    let dto: RecoveryVaultCiphertextDto = serde_json::from_value(val).map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("decode e2eeRecoveryVault:readIndex: {e}"),
        )
    })?;
    let ct = dto.to_core().map_err(|e| {
        PortError::new(
            PortErrorKind::Forbidden,
            format!("invalid vault index ciphertext: {e}"),
        )
    })?;
    Ok(Some(ct))
}

async fn cloud_put_entry(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    vault_id: &str,
    ct: &VaultCiphertext,
) -> PortResult<()> {
    let dto = RecoveryVaultCiphertextDto::from_core(ct);
    let reply = cloud
        .call_convex(
            "mutation",
            "e2eeRecoveryVault:putImmutable",
            None,
            json!({ "vaultId": vault_id, "entry": dto }),
        )
        .await?;
    if reply.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "e2eeRecoveryVault:putImmutable returned ok=false",
        ));
    }
    Ok(())
}

async fn cloud_cas_index(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    vault_id: &str,
    update: &IndexUpdate,
) -> PortResult<()> {
    let expected = update
        .expected_pin
        .as_ref()
        .map(|p| RecoveryVaultIndexVersionDto {
            revision: p.revision,
            digest: p.digest.clone(),
        });
    let next = RecoveryVaultCiphertextDto::from_core(&update.ciphertext);
    let reply = cloud
        .call_convex(
            "mutation",
            "e2eeRecoveryVault:compareAndSwapIndex",
            None,
            json!({
                "vaultId": vault_id,
                "expected": expected,
                "next": next,
                "referencedEntryIds": update.referenced_entry_ids,
            }),
        )
        .await?;
    let outcome = reply
        .get("outcome")
        .or_else(|| reply.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if outcome.eq_ignore_ascii_case("conflict") {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2eeRecoveryVault index CAS conflict",
        ));
    }
    Ok(())
}

async fn cloud_has_account_vault(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
) -> PortResult<bool> {
    let reply = cloud
        .call_convex(
            "query",
            "e2eeRecoveryVault:hasAccountVault",
            None,
            json!({}),
        )
        .await?;
    reply.get("exists").and_then(Value::as_bool).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "e2eeRecoveryVault:hasAccountVault missing boolean 'exists' field",
        )
    })
}

async fn cloud_replacement_state(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
) -> PortResult<(Option<String>, Option<String>)> {
    let reply = cloud
        .call_convex(
            "query",
            "e2eeRecoveryVault:replacementState",
            None,
            json!({}),
        )
        .await?;
    let current = reply
        .get("current")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let replacing = reply
        .get("replacing")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Ok((current, replacing))
}

async fn open_existing_vault_from_cloud(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    vault_id: &str,
    locator: &str,
    password: Option<&str>,
    file_b64: Option<&str>,
) -> PortResult<RecoveryVault> {
    let map_vault_err = |e: loro_e2ee::loro_e2ee_core::protocol::vault::VaultError| {
        PortError::new(PortErrorKind::Forbidden, format!("recovery vault: {e}"))
    };
    if let Some(fb64) = file_b64 {
        let file_bytes = Zeroizing::new(BASE64_STANDARD.decode(fb64.trim()).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("fileBase64: {e}"))
        })?);
        let file_entry = cloud_read_entry(cloud, vault_id, vault_id)
            .await?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "recovery vault file-wrap slot not found",
                )
            })?;
        let idx_ct = cloud_read_index(cloud, vault_id).await?;
        return RecoveryVault::open_with_file(
            &file_bytes,
            locator,
            &file_entry,
            idx_ct.as_ref(),
            None,
        )
        .map_err(map_vault_err);
    }

    if let Some(pw) = password {
        let idx_ct = cloud_read_index(cloud, vault_id).await?.ok_or_else(|| {
            PortError::new(PortErrorKind::NotFound, "recovery vault index not found")
        })?;
        let mut owned_slots = Vec::with_capacity(MAX_VAULT_PASSWORD_GENERATIONS as usize);
        for gen_idx in 0..MAX_VAULT_PASSWORD_GENERATIONS {
            let entry_id = password_wrap_entry_id(vault_id, gen_idx).map_err(map_vault_err)?;
            owned_slots.push(cloud_read_entry(cloud, vault_id, &entry_id).await?);
        }
        let refs: Vec<Option<&VaultCiphertext>> = owned_slots.iter().map(|o| o.as_ref()).collect();
        let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
        return RecoveryVault::open_with_password(
            vault_id, locator, pw, &refs, &idx_ct, None, has_file,
        )
        .map_err(map_vault_err);
    }

    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "password or fileBase64 is required to open recovery vault",
    ))
}

async fn handle_vault_plan(engine: &LoroE2eeRuntimeEngine) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let exists = cloud_has_account_vault(&cloud).await?;
    let (current_cloud_vault, replacing_vault) = cloud_replacement_state(&cloud).await?;
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = current_cloud_vault.or_else(|| persisted.as_ref().map(|p| p.vault_id.clone()));

    let mut has_file = persisted.as_ref().is_some_and(|p| p.has_file);
    let mut has_password = persisted.as_ref().is_some_and(|p| p.has_password);

    if exists && let Some(ref vid) = vault_id {
        if !has_file {
            has_file = cloud_read_entry(&cloud, vid, vid).await?.is_some();
        }
        if !has_password {
            for gen_idx in 0..MAX_VAULT_PASSWORD_GENERATIONS {
                if let Ok(pw_eid) = password_wrap_entry_id(vid, gen_idx)
                    && cloud_read_entry(&cloud, vid, &pw_eid).await?.is_some()
                {
                    has_password = true;
                    break;
                }
            }
        }
    }

    let encrypted_pins: Vec<(WorkspaceId, String)> = engine
        .pins
        .read()
        .iter()
        .filter_map(|(ws, mode)| match mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                Some((ws.clone(), genesis_hash.clone()))
            }
            _ => None,
        })
        .collect();

    let mut workspaces = Vec::with_capacity(encrypted_pins.len());
    for (ws, genesis_hash) in encrypted_pins {
        let entry_opt = persisted.as_ref().and_then(|p| p.entries.get(&ws.0));
        let (covered, backed_up, backup_missing) = match (&vault_id, entry_opt) {
            (Some(vid), Some(entry)) if exists => {
                let live = cloud_read_entry(&cloud, vid, &entry.entry_id)
                    .await?
                    .is_some();
                (true, live, Some(!live))
            }
            (_, Some(_)) => (true, false, Some(true)),
            _ => (false, false, Some(true)),
        };
        workspaces.push(E2eeRecoveryVaultWorkspaceStatus {
            workspace_id: ws.0.clone(),
            name: ws.0,
            genesis_hash: Some(genesis_hash),
            covered,
            backed_up,
            backup_missing,
        });
    }

    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            vault_id: vault_id.clone(),
            vault_plan: Some(E2eeRecoveryVaultPlan {
                has_vault: exists,
                replacing: replacing_vault.is_some(),
                has_password,
                has_file,
                passkey_count: 0,
                passkey_unconfirmed: None,
                passkey_supported: Some(engine.host_bridge.passkey().is_some()),
                vault_id,
                workspaces,
            }),
            ..Default::default()
        },
    )
}

async fn collect_unlocked_encrypted_workspaces(
    engine: &LoroE2eeRuntimeEngine,
    preferred_ws: Option<&str>,
) -> PortResult<Vec<WorkspaceId>> {
    let mut out: Vec<WorkspaceId> = Vec::new();
    if let Some(ws_str) = preferred_ws {
        let ws = WorkspaceId(ws_str.to_string());
        if !engine.unlocked_workspaces.read().contains(&ws) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!("workspace '{}' must be unlocked for vaultSetup", ws.0),
            ));
        }
        out.push(ws);
    }
    let others: Vec<WorkspaceId> = engine.unlocked_workspaces.read().iter().cloned().collect();
    for ws in others {
        if !out.contains(&ws)
            && matches!(
                engine.pinned_mode(&ws),
                Some(WorkspaceSecurityMode::Encrypted { .. })
            )
        {
            out.push(ws);
        }
    }
    if out.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "at least one unlocked encrypted workspace is required for vaultSetup",
        ));
    }
    Ok(out)
}

async fn resolve_genesis_record_bytes(
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_hash: &str,
) -> PortResult<Vec<u8>> {
    let gid = decode_hex_32(genesis_hash, "genesisHash")?;
    let page = cloud
        .call_convex(
            "action",
            "e2eeWorkspaces:history",
            Some(&ws.0),
            json!({ "workspaceId": ws.0, "fromIndex": 0, "limit": 1 }),
        )
        .await?;
    let rec_hex = page["recordsHex"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "cloud ledger missing genesis record for vault sealing",
            )
        })?;
    let rec_bytes = hex::decode(rec_hex).map_err(|_| {
        PortError::new(
            PortErrorKind::Forbidden,
            "invalid genesis recordHex from cloud ledger",
        )
    })?;
    let actual_hash = hash_record_bytes(&rec_bytes, &ProtocolProfile::LODY_V1).map_err(|e| {
        PortError::new(PortErrorKind::Forbidden, format!("bad genesis record: {e}"))
    })?;
    if actual_hash != gid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "cloud genesis record hash does not match pinned genesisHash",
        ));
    }
    Ok(rec_bytes)
}

async fn handle_vault_setup(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let target_workspaces =
        collect_unlocked_encrypted_workspaces(engine, p.workspace_id.as_deref()).await?;
    let primary_ws = target_workspaces[0].clone();

    let method = match p.method {
        Some(m) => m,
        None => {
            if p.new_password.is_some() || p.password.is_some() {
                E2eeRecoveryMethod::Password
            } else {
                E2eeRecoveryMethod::File
            }
        }
    };

    let locator = p
        .service_locator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());
    engine
        .control_backend
        .profile()
        .verify_recovery_vault_locator(&locator)?;

    let password_opt = p.new_password.or(p.password);
    if matches!(method, E2eeRecoveryMethod::Passkey) {
        return Err(PortError::capability_unavailable(
            "passkey_vault_setup_unavailable: creating a new passkey-only vault is not supported on mobile",
        ));
    }
    if matches!(method, E2eeRecoveryMethod::Password) {
        let pw = password_opt.as_deref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "password is required for Password recovery vault setup",
            )
        })?;
        drop(normalize_recovery_password(pw).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "recovery password must be at least 12 characters",
            )
        })?);
    }

    // Never create an orphan recovery vault or overwrite local vault_id when an account vault
    // already exists, and complete all fallible `history` reads before any `putImmutable`.
    if cloud_has_account_vault(&cloud).await? {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "recovery vault already exists for account",
        ));
    }
    let (current_cloud_vault, replacing_vault) = cloud_replacement_state(&cloud).await?;
    if current_cloud_vault.is_some() || replacing_vault.is_some() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "recovery vault already exists for account",
        ));
    }

    let mut prefetched = Vec::with_capacity(target_workspaces.len());
    for u_ws in &target_workspaces {
        let mat = engine.unseal_active_device_material(u_ws).await?;
        let genesis_rec = resolve_genesis_record_bytes(&cloud, u_ws, &mat.genesis_hash).await?;
        prefetched.push((u_ws.clone(), mat.genesis_hash, genesis_rec));
    }

    let (vault_id, recovery_file_b64, has_password, has_file) = match method {
        E2eeRecoveryMethod::Passkey => unreachable!("checked above"),
        E2eeRecoveryMethod::Password => {
            let pw = password_opt.as_deref().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "password is required for Password recovery vault setup",
                )
            })?;
            let created = engine
                .handle_vault_create(
                    &primary_ws,
                    &json!({ "kind": "password", "password": pw, "locator": locator }),
                )
                .await?;
            let vid = created["vaultId"]
                .as_str()
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "vault_create missing vaultId")
                })?
                .to_string();
            (vid, None, true, false)
        }
        E2eeRecoveryMethod::File => {
            let created = engine
                .handle_vault_create(&primary_ws, &json!({ "kind": "file", "locator": locator }))
                .await?;
            let vid = created["vaultId"]
                .as_str()
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "vault_create missing vaultId")
                })?
                .to_string();
            let file_b64 = created["recoveryFileB64"]
                .as_str()
                .map(ToOwned::to_owned)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "vault_create(file) missing recoveryFileB64",
                    )
                })?;
            (vid, Some(file_b64), false, true)
        }
    };

    let mut entries = BTreeMap::new();
    let mut backed_up_workspace_ids = Vec::with_capacity(prefetched.len());
    for (idx, (u_ws, genesis_hash, genesis_rec)) in prefetched.into_iter().enumerate() {
        if idx > 0 {
            let unlock_args = match (&password_opt, &recovery_file_b64) {
                (Some(pw), _) => {
                    json!({ "vaultId": vault_id, "locator": locator, "password": pw })
                }
                (None, Some(fb64)) => {
                    json!({ "vaultId": vault_id, "locator": locator, "recoveryFileB64": fb64 })
                }
                (None, None) => {
                    return Err(PortError::capability_unavailable(
                        "missing unlock credential to seal additional workspace into recovery vault",
                    ));
                }
            };
            drop(engine.handle_vault_unlock(&u_ws, &unlock_args).await?);
        }
        let slot_res = engine
            .handle_vault_add_slot(
                &u_ws,
                &json!({
                    "kind": "workspace_entry",
                    "genesisRecordB64": BASE64_STANDARD.encode(&genesis_rec),
                }),
            )
            .await?;
        let entry_id = slot_res["entryId"]
            .as_str()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "vault_add_slot workspace_entry missing entryId",
                )
            })?
            .to_string();
        entries.insert(
            u_ws.0.clone(),
            PersistedVaultEntry {
                entry_id,
                genesis_hash,
            },
        );
        backed_up_workspace_ids.push(u_ws.0);
    }

    persist_vault_state(
        engine,
        PersistedVaultState {
            vault_id: vault_id.clone(),
            locator,
            has_password,
            has_file,
            entries,
        },
    )
    .await?;

    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(primary_ws.0),
            vault_id: Some(vault_id),
            recovery_file_b64,
            file_name: if has_file {
                Some("lody-recovery.lodyrecovery".to_string())
            } else {
                None
            },
            backed_up_workspace_ids: Some(backed_up_workspace_ids),
            ..Default::default()
        },
    )
}

async fn handle_vault_set_password(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let new_pw = Zeroizing::new(p.new_password.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "newPassword is required for vaultSetPassword",
        )
    })?);
    drop(normalize_recovery_password(&new_pw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "new recovery password must be at least 12 characters",
        )
    })?);

    let (cloud_current, _) = cloud_replacement_state(&cloud).await?;
    let mut state = persisted_or_cached_vault_state(engine)
        .await?
        .unwrap_or_default();
    let vault_id = cloud_current
        .or_else(|| (!state.vault_id.is_empty()).then(|| state.vault_id.clone()))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "no existing recovery vault found for vaultSetPassword",
            )
        })?;
    let locator = p
        .service_locator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| (!state.locator.is_empty()).then(|| state.locator.clone()))
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());

    let mut vault = open_existing_vault_from_cloud(
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;

    let (pw_ct, idx_update) = vault
        .set_password(&new_pw, &Argon2idParams::default(), &mut OsCryptoRng)
        .map_err(|e| {
            PortError::new(PortErrorKind::Forbidden, format!("vault set_password: {e}"))
        })?;
    cloud_put_entry(&cloud, &vault_id, &pw_ct).await?;
    cloud_cas_index(&cloud, &vault_id, &idx_update).await?;

    state.vault_id = vault_id.clone();
    state.locator = locator;
    state.has_password = true;
    persist_vault_state(engine, state).await?;

    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: p.workspace_id,
            vault_id: Some(vault_id),
            summary: Some("password_updated".to_string()),
            ..Default::default()
        },
    )
}

async fn handle_vault_save_file(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (cloud_current, _) = cloud_replacement_state(&cloud).await?;
    let mut state = persisted_or_cached_vault_state(engine)
        .await?
        .unwrap_or_default();
    let vault_id = cloud_current
        .or_else(|| (!state.vault_id.is_empty()).then(|| state.vault_id.clone()))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "no existing recovery vault found for vaultSaveFile",
            )
        })?;
    let locator = p
        .service_locator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| (!state.locator.is_empty()).then(|| state.locator.clone()))
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());

    let mut vault = open_existing_vault_from_cloud(
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;

    let (recovery_file_cbor, file_wrap_ct) =
        vault.create_recovery_file(&mut OsCryptoRng).map_err(|e| {
            PortError::new(
                PortErrorKind::Conflict,
                format!("vault create_recovery_file: {e}"),
            )
        })?;
    cloud_put_entry(&cloud, &vault_id, &file_wrap_ct).await?;
    let _verified = RecoveryVault::open_with_file(
        recovery_file_cbor.as_slice(),
        &locator,
        &file_wrap_ct,
        None,
        None,
    )
    .map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("re-open newly generated recovery file failed: {e}"),
        )
    })?;

    state.vault_id = vault_id.clone();
    state.locator = locator;
    state.has_file = true;
    persist_vault_state(engine, state).await?;

    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: p.workspace_id,
            vault_id: Some(vault_id),
            recovery_file_b64: Some(BASE64_STANDARD.encode(recovery_file_cbor.as_slice())),
            file_name: Some("lody-recovery.lodyrecovery".to_string()),
            ..Default::default()
        },
    )
}

async fn handle_vault_restore(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    if let Some(ref bundle) = p.bundle_json {
        let pw = p.password.as_deref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "password is required for bundleJson",
            )
        })?;
        let explicit_ws = p
            .workspace_id
            .as_deref()
            .map(|s| WorkspaceId(s.to_string()));
        let (ws_id, genesis_hash) = Box::pin(restore_workspace_from_v2_bundle(
            engine,
            explicit_ws.as_ref(),
            bundle,
            pw,
        ))
        .await?;
        return encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                workspace_id: Some(ws_id.clone()),
                genesis_hash: Some(genesis_hash),
                restored_workspace_ids: Some(vec![ws_id]),
                ..Default::default()
            },
        );
    }

    if let Some(ref fb64) = p.file_base64
        && let Ok(raw) = BASE64_STANDARD.decode(fb64.trim())
        && raw.first() == Some(&b'{')
    {
        let text = String::from_utf8(raw).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 recovery bundle")
        })?;
        let pw = p.password.as_deref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "password is required for .lodykey.json recovery file",
            )
        })?;
        let explicit_ws = p
            .workspace_id
            .as_deref()
            .map(|s| WorkspaceId(s.to_string()));
        let (ws_id, genesis_hash) = Box::pin(restore_workspace_from_v2_bundle(
            engine,
            explicit_ws.as_ref(),
            &text,
            pw,
        ))
        .await?;
        return encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                workspace_id: Some(ws_id.clone()),
                genesis_hash: Some(genesis_hash),
                restored_workspace_ids: Some(vec![ws_id]),
                ..Default::default()
            },
        );
    }

    let cloud = engine.require_cloud_rpc()?;
    let locator = p
        .service_locator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());
    engine
        .control_backend
        .profile()
        .verify_recovery_vault_locator(&locator)?;

    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = if let Some(ref fb64) = p.file_base64 {
        let raw_bytes = Zeroizing::new(BASE64_STANDARD.decode(fb64.trim()).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("fileBase64: {e}"))
        })?);
        let parsed = open_recovery_file(&raw_bytes, &locator).map_err(|e| {
            PortError::new(
                PortErrorKind::Forbidden,
                format!("invalid recovery file or service locator mismatch: {e}"),
            )
        })?;
        parsed.vault_id().to_string()
    } else {
        let (current_cloud, _) = cloud_replacement_state(&cloud).await?;
        current_cloud
            .or_else(|| persisted.as_ref().map(|s| s.vault_id.clone()))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "no recovery vaultId available for restore",
                )
            })?
    };

    let vault = open_existing_vault_from_cloud(
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;

    let target_ws_id = p.workspace_id.clone().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId is required for vaultRestore",
        )
    })?;
    let target_ws = WorkspaceId(target_ws_id.clone());
    let expected_genesis = match engine.pinned_mode(&target_ws) {
        Some(WorkspaceSecurityMode::Plaintext) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "cannot restore recovery vault entry into pinned plaintext workspace",
            ));
        }
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => Some(genesis_hash),
        _ => None,
    };

    let candidate_entry_id = p.entry_id.clone().or_else(|| {
        persisted
            .as_ref()
            .and_then(|s| s.entries.get(&target_ws_id).map(|e| e.entry_id.clone()))
    });

    let mut matched_pkg: Option<(String, RecoveryPackageV2)> = None;
    for entry_ref in &vault.index().entries {
        if entry_ref.retired {
            continue;
        }
        if let Some(ref wanted_eid) = candidate_entry_id
            && &entry_ref.entry_id != wanted_eid
        {
            continue;
        }
        if let Some(ref exp_gid) = expected_genesis
            && &entry_ref.genesis != exp_gid
        {
            continue;
        }
        let Some(entry_ct) = cloud_read_entry(&cloud, &vault_id, &entry_ref.entry_id).await? else {
            continue;
        };
        if let Ok(pkg) = vault.open_workspace_entry(entry_ref, &entry_ct) {
            matched_pkg = Some((entry_ref.entry_id.clone(), pkg));
            break;
        }
    }

    let (open_entry_id, pkg) = matched_pkg.ok_or_else(|| {
        PortError::new(
            PortErrorKind::NotFound,
            "no valid workspace entry found in recovery vault for workspace",
        )
    })?;

    let gid = decode_hex_32(&pkg.genesis, "pkg.genesis")?;
    let (_records, ledger_view) =
        fetch_and_verify_ledger_from_cloud(engine, &cloud, &target_ws_id, gid).await?;
    let pkg_head = decode_hex_32(&pkg.trust.head, "pkg.trust.head")?;
    let expected_genesis_hash =
        hash_record_bytes(&pkg.trust.genesis_record, &ProtocolProfile::LODY_V1).map_err(|e| {
            PortError::new(
                PortErrorKind::Forbidden,
                format!("invalid pkg genesis record: {e}"),
            )
        })?;
    if expected_genesis_hash != gid || !ledger_view.has_verified_record_hash(&pkg_head) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "recovery package trust anchor failed verified ledger check",
        ));
    }

    engine.verify_and_pin_mode(
        &target_ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: pkg.genesis.clone(),
        },
    )?;

    let server_id = engine
        .control_backend
        .profile()
        .server_id
        .as_str()
        .to_string();
    let scope = CustodyScope {
        server_id,
        group_id: gid,
    };
    let has_local_custody = engine
        .store
        .load(&scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .is_some_and(|st| !st.custody_blob.is_empty());

    if has_local_custody {
        let mut unlock_args = json!({
            "vaultId": vault_id,
            "locator": locator,
            "openEntryId": open_entry_id,
        });
        if let Some(ref pw) = p.password {
            unlock_args["password"] = json!(pw);
        }
        if let Some(ref fb64) = p.file_base64 {
            unlock_args["recoveryFileB64"] = json!(fb64);
        }
        drop(engine.handle_vault_unlock(&target_ws, &unlock_args).await?);
        let rt = engine
            .resolve_runtime_for_command(&target_ws, Some(gid))
            .await?;
        Box::pin(rt.unlock())
            .await
            .map_err(|e| engine.handle_runtime_err(&target_ws, e))?;
        engine.mark_workspace_unlocked(&target_ws, true).await;
        drop(engine.refresh_and_emit_status(&target_ws).await?);
        return encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                workspace_id: Some(target_ws_id.clone()),
                genesis_hash: Some(pkg.genesis.clone()),
                vault_id: Some(vault_id),
                restored_workspace_ids: Some(vec![target_ws_id]),
                ..Default::default()
            },
        );
    }

    // Cold restore without existing local custody: only succeed if we can fetch and
    // cryptographically verify an epoch envelope from mailbox using recovered secrets.
    let transport_seed: [u8; 32] = pkg
        .transport_private
        .get(16..)
        .and_then(|s| s.try_into().ok())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "invalid transport_private key in recovery package",
            )
        })?;
    let device_secrets = loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets {
        signature_seed: pkg.signature_seed,
        transport_seed,
        encryption_seed: pkg.encryption_private,
    };
    let recovered = try_install_custody_from_mailbox(
        engine,
        &cloud,
        &target_ws,
        &scope,
        &ledger_view,
        &device_secrets,
        &pkg.credential_secret,
    )
    .await?;

    if !recovered {
        return Err(PortError::capability_unavailable(
            "vault_cold_restore_unavailable: vault entry verified against ledger, but cold-device epoch delivery is unavailable",
        ));
    }

    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(target_ws_id.clone()),
            genesis_hash: Some(pkg.genesis.clone()),
            vault_id: Some(vault_id),
            restored_workspace_ids: Some(vec![target_ws_id]),
            ..Default::default()
        },
    )
}

async fn handle_vault_remove_slot(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let ws_id = p
        .workspace_id
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "workspaceId is required"))?;
    let ws = WorkspaceId(ws_id.clone());
    let slot_kind = if matches!(p.operation, E2eeRecoveryOperation::VaultRemovePassword) {
        "password"
    } else {
        "passkey"
    };
    drop(
        engine
            .handle_vault_remove_slot(
                &ws,
                &json!({ "slotKind": slot_kind, "credentialId": p.entry_id }),
            )
            .await?,
    );
    if slot_kind == "password"
        && let Some(mut st) = persisted_or_cached_vault_state(engine).await?
    {
        st.has_password = false;
        persist_vault_state(engine, st).await?;
    }
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws_id),
            ..Default::default()
        },
    )
}

async fn handle_vault_list_passkeys(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let exists = cloud_has_account_vault(&cloud).await?;
    if !exists {
        return encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                passkeys: Some(Vec::new()),
                pending_passkey_removals: Some(Vec::new()),
                ..Default::default()
            },
        );
    }
    let (current_cloud, _) = cloud_replacement_state(&cloud).await?;
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = current_cloud
        .or_else(|| persisted.as_ref().map(|s| s.vault_id.clone()))
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "missing recovery vaultId"))?;
    let locator = p
        .service_locator
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| persisted.as_ref().map(|s| s.locator.clone()))
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());

    let vault = open_existing_vault_from_cloud(
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;
    let passkeys = vault
        .index()
        .passkeys
        .iter()
        .map(|pk| E2eeRecoveryPasskeySummary {
            entry_id: pk.entry_id.clone(),
            label: pk.label.clone(),
        })
        .collect();
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            vault_id: Some(vault_id),
            passkeys: Some(passkeys),
            pending_passkey_removals: Some(Vec::new()),
            ..Default::default()
        },
    )
}

async fn handle_vault_add_passkey(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let ws_id = p
        .workspace_id
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "workspaceId is required"))?;
    let ws = WorkspaceId(ws_id.clone());
    drop(
        engine
            .handle_vault_add_slot(
                &ws,
                &json!({
                    "kind": "passkey",
                    "label": p.passkey_label.as_deref().unwrap_or("Passkey"),
                }),
            )
            .await?,
    );
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws_id),
            ..Default::default()
        },
    )
}

pub(super) async fn fetch_and_verify_ledger_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    workspace_id: &str,
    gid: GroupId,
) -> PortResult<(
    Vec<Vec<u8>>,
    loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerView,
)> {
    let mut all_records: Vec<Vec<u8>> = Vec::new();
    let mut from_index = 0usize;
    for _page in 0..64 {
        let reply = cloud
            .call_convex(
                "action",
                "e2eeWorkspaces:history",
                Some(workspace_id),
                json!({ "workspaceId": workspace_id, "fromIndex": from_index }),
            )
            .await?;
        let batch = reply["recordsHex"].as_array().cloned().unwrap_or_default();
        if batch.is_empty() {
            break;
        }
        let batch_len = batch.len();
        for hex_val in batch {
            let rec_hex = hex_val.as_str().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    "non-string recordHex in ledger history",
                )
            })?;
            let rec = hex::decode(rec_hex).map_err(|_| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid hex record in ledger history",
                )
            })?;
            all_records.push(rec);
        }
        from_index = from_index.saturating_add(batch_len);
        if reply["nextCursor"].is_null() {
            break;
        }
    }
    if all_records.is_empty() {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "workspace ledger history is empty",
        ));
    }
    let profile = ProtocolProfile::LODY_V1;
    let last_hash = hash_record_bytes(&all_records[all_records.len() - 1], &profile)
        .map_err(|e| PortError::new(PortErrorKind::Forbidden, format!("hash ledger tip: {e}")))?;
    let slices: Vec<&[u8]> = all_records.iter().map(Vec::as_slice).collect();
    let tip = LedgerTip {
        head: last_hash,
        length: all_records.len() as u64,
    };
    let view = engine
        .verifier
        .verify_ledger(gid, &slices, tip, &profile)
        .map_err(|e| PortError::new(PortErrorKind::Forbidden, format!("verify ledger: {e}")))?;
    Ok((all_records, view))
}

pub(super) async fn try_install_custody_from_mailbox(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerView,
    secrets: &loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets,
    credential_bytes: &[u8; 32],
) -> PortResult<bool> {
    let credential_hex = hex::encode(credential_bytes);
    let profile = ProtocolProfile::LODY_V1;
    let identity = secrets
        .derive_identity(&profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("derive identity: {e}")))?;
    let snap = view.inspect_state();
    let Some(active_dev) = snap.devices.get(&identity.device_id) else {
        return Ok(false);
    };
    let mut opened_epoch: Option<(u32, Zeroizing<[u8; 32]>)> = None;
    'epochs: for ep in (0..=snap.epoch).rev() {
        let mut cursor: Option<String> = None;
        for _page in 0..32 {
            let mailbox_reply = cloud
                .call_convex(
                    "query",
                    "e2eeMailbox:fetch",
                    Some(&ws.0),
                    json!({
                        "workspaceId": ws.0,
                        "credential": credential_hex,
                        "epoch": ep,
                        "cursor": cursor,
                        "limit": 100,
                    }),
                )
                .await?;
            let items = mailbox_reply
                .as_array()
                .or_else(|| mailbox_reply.get("items").and_then(Value::as_array))
                .cloned()
                .unwrap_or_default();

            for item in items {
                let Some(frame_hex) = item["frameHex"].as_str() else {
                    continue;
                };
                let Ok(frame_bytes) = hex::decode(frame_hex) else {
                    continue;
                };
                let Ok(routing) = envelope_routing(&frame_bytes) else {
                    continue;
                };
                if routing.genesis != scope.group_id
                    || routing.recipient_device_id != identity.device_id
                {
                    continue;
                }
                let Some(sender_pk) = view.historical_device_signing_key(&routing.sender_device_id)
                else {
                    continue;
                };
                let Some(pkt) = view.epoch_history_packet(routing.epoch) else {
                    continue;
                };
                if let Ok(key) = open_epoch_envelope(
                    &routing,
                    &profile,
                    sender_pk,
                    &secrets.encryption_seed,
                    &pkt.commitment,
                    &frame_bytes,
                ) {
                    opened_epoch = Some((routing.epoch, key));
                    break 'epochs;
                }
            }
            match mailbox_reply
                .get("next")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(next_cur) => cursor = Some(next_cur.to_string()),
                None => break,
            }
        }
    }
    let Some((delivered_epoch, epoch_key)) = opened_epoch else {
        return Ok(false);
    };

    let mut links = Vec::with_capacity(delivered_epoch as usize + 1);
    for ep in 0..=delivered_epoch {
        let pkt = view.epoch_history_packet(ep).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                format!("missing epoch history packet for epoch {ep}"),
            )
        })?;
        let packet_arr = if ep == 0 {
            None
        } else {
            let arr: [u8; 72] = pkt.packet.as_slice().try_into().map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "invalid epoch history packet len")
            })?;
            Some(arr)
        };
        links.push(EpochHistoryLink {
            epoch: pkt.epoch,
            commitment: pkt.commitment,
            packet: packet_arr,
            base_epoch: pkt.base_epoch,
        });
    }
    let recovered_epochs =
        recover_epoch_history(&scope.group_id, &links, Some(delivered_epoch), &epoch_key).map_err(
            |e| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    format!("recover epoch history: {e}"),
                )
            },
        )?;

    let member = snap.members.get(&active_dev.membership_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Forbidden,
            "device membership missing on verified ledger",
        )
    })?;
    let mut rng = OsCryptoRng;
    let dek = Zeroizing::new(random_bytes::<32>()?);
    let (sealed_ident, encrypted_device_blob) = loro_e2ee::custody::seal_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        secrets,
        &profile,
        &mut rng,
    )
    .map_err(|e| map_runtime_err(&e))?;
    let encrypted_credential_blob = loro_e2ee::custody::seal_device_credential(
        &dek,
        &scope.group_id,
        &sealed_ident.device_id,
        credential_bytes,
        &mut rng,
    )
    .map_err(|e| map_runtime_err(&e))?;
    let scoped_key_id = loro_e2ee::custody::scoped_kek_key_id(super::DEFAULT_KEK_ID, scope);
    let kek_aad = loro_e2ee::custody_kek_aad(scope, &sealed_ident.device_id)
        .map_err(|e| map_runtime_err(&e))?;
    let wrapped_dek = engine
        .kek_adapter(ws, "lody-host-kek")
        .wrap_kek(&scoped_key_id, &kek_aad, &dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;

    let mut installed_epochs = Vec::new();
    for (ep, k) in &recovered_epochs {
        if let Some(ep_pkt) = view.epoch_history_packet(*ep) {
            installed_epochs.push(
                loro_e2ee::custody::seal_installed_epoch(
                    &dek,
                    &scope.group_id,
                    &sealed_ident.device_id,
                    *ep,
                    &ep_pkt.commitment,
                    k,
                    &mut rng,
                )
                .map_err(|e| map_runtime_err(&e))?,
            );
        }
    }

    let container = CustodyContainer {
        version: 1,
        wiped: false,
        key_id: scoped_key_id,
        wrapped_dek,
        device_id: sealed_ident.device_id,
        member_id: active_dev.membership_id,
        user_id: member.user_id,
        encrypted_device_blob,
        installed_epochs,
        encrypted_credential_blob: Some(encrypted_credential_blob),
    };
    let retained = view.export_retained_state(None).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("export retained ledger state: {e}"),
        )
    })?;
    let ckpt_cbor = LedgerCheckpointPayload {
        genesis: retained.genesis,
        head: retained.head,
        length: retained.length,
        state_digest: retained.state_digest,
        retained_state_v7: retained.bytes,
    }
    .encode()
    .map_err(|e| map_runtime_err(&e))?;

    let existing_rev = engine
        .store
        .load(scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .map(|s| s.rev);
    let local_state = GroupLocalState {
        rev: existing_rev.map_or(1, |r| r.saturating_add(1)),
        upgrade_required: false,
        custody_blob: container.encode().map_err(|e| map_runtime_err(&e))?,
        ledger_checkpoint_cbor: ckpt_cbor,
        member_id: Some(hex::encode(active_dev.membership_id)),
        safety_flags: Default::default(),
    };
    let _saved_rev = engine
        .store
        .save_atomic(scope, existing_rev, &local_state)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    let rt = engine
        .resolve_runtime_for_command(ws, Some(scope.group_id))
        .await?;
    Box::pin(rt.unlock())
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))?;
    engine.mark_workspace_unlocked(ws, true).await;
    drop(engine.refresh_and_emit_status(ws).await?);
    Ok(true)
}
