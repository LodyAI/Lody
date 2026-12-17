//! E2EE recovery vault lifecycle (`RecoveryVault` over `E2eeCloudRpcPort` /
//! `E2eeConvexEndpoint` + `E2eeRuntime` vault commands) and v2 JSON recovery bundles.

use super::custody::{
    PersistedVaultEntry, PersistedVaultState, load_vault_state, save_vault_state,
};
use super::lifecycle::WorkspaceE2eeSlot;
use super::lifecycle::map_runtime_err;
use super::ops::{decode_s5, encode_s5};
use super::pins::VerifiedPinProof;
use super::projection::sample_state_event;
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::host_bridge::{PasskeyAssertionOutcome, PasskeyRegistrationOutcome};
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use hmac::{KeyInit as HmacKeyInit, Mac};
use lody_core::GenesisHash;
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
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{envelope_routing, open_epoch_envelope};
use loro_e2ee::loro_e2ee_core::protocol::epoch::history::recover_epoch_history;
use loro_e2ee::loro_e2ee_core::protocol::ledger::{DeviceKind, LedgerTip, hash_record_bytes};
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    IndexUpdate, MAX_VAULT_PASSWORD_GENERATIONS, RecoveryVault, VaultCiphertext, VaultError,
    VerifiedPasskeyPrf, VerifiedPasskeyRegistration, normalize_recovery_password,
    open_recovery_file, passkey_entry_id, password_wrap_entry_id, verify_passkey_prf,
    verify_passkey_registration,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    CustodyContainer, CustodyScope, GroupLocalState, KekCustody, LedgerCheckpointPayload,
    RuntimeError, SealedRecoveryEntry,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

const RECOVERY_PBKDF2_ITERATIONS: u32 = 210_000;

/// Non-secret metadata of a Recovery Device `R` sealed into the vault.
fn sealed_recovery_entry_json(sealed: &SealedRecoveryEntry) -> Value {
    json!({
        "entryId": sealed.entry_id,
        "recoveryDeviceId": hex::encode(sealed.recovery_device_id),
        "generation": sealed.generation,
        "admissionRecordHash": hex::encode(sealed.admission_record_hash),
        "trustAnchorHead": hex::encode(sealed.trust_anchor_head),
        "trustAnchorLength": sealed.trust_anchor_length,
        "revokedPriorRecoveryDeviceId": sealed.revoked_prior_recovery_device_id.map(hex::encode),
    })
}

fn map_vault_err(err: VaultError) -> PortError {
    PortError::new(PortErrorKind::Forbidden, format!("recovery vault: {err}"))
}

fn parse_explicit_passkey_fields(
    cred_id: &str,
    user_verified_opt: Option<bool>,
    prf_b64: &str,
) -> PortResult<(String, bool, Zeroizing<Vec<u8>>)> {
    let user_verified = user_verified_opt.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "passkey.userVerified must be explicitly provided",
        )
    })?;
    let bytes =
        Zeroizing::new(BASE64_STANDARD.decode(prf_b64).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("prfFirstB64: {e}"))
        })?);
    Ok((cred_id.to_string(), user_verified, bytes))
}

struct TypedRegistrationPrf {
    cred_id: String,
    prf_enabled: bool,
    prf_output: Option<Zeroizing<[u8; 32]>>,
}

fn validate_typed_registration(
    reg: &PasskeyRegistrationOutcome,
) -> PortResult<TypedRegistrationPrf> {
    if reg.credential_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "passkey registration returned empty credential_id",
        ));
    }
    if !reg.user_verified {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "passkey registration failed user verification (uv=false)",
        ));
    }
    if !reg.prf_enabled {
        return Err(PortError::capability_unavailable(
            "passkey PRF extension is not enabled on this authenticator",
        ));
    }
    let cred_id = URL_SAFE_NO_PAD.encode(&reg.credential_id);
    Ok(TypedRegistrationPrf {
        cred_id,
        prf_enabled: reg.prf_enabled,
        prf_output: reg.prf_output.map(Zeroizing::new),
    })
}

fn validate_typed_assertion(
    assertion: &PasskeyAssertionOutcome,
) -> PortResult<(String, VerifiedPasskeyPrf)> {
    if assertion.credential_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "passkey assertion returned empty credential_id",
        ));
    }
    if !assertion.user_verified {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "passkey assertion failed user verification (uv=false)",
        ));
    }
    if !assertion.prf_enabled {
        return Err(PortError::capability_unavailable(
            "passkey PRF extension did not return output",
        ));
    }
    let prf = Zeroizing::new(assertion.prf_output.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Forbidden,
            "passkey assertion missing 32-byte PRF output",
        )
    })?);
    let cred_id = URL_SAFE_NO_PAD.encode(&assertion.credential_id);
    let verified = verify_passkey_prf(&cred_id, assertion.user_verified, Some(prf.as_slice()))
        .map_err(|e| {
            PortError::new(PortErrorKind::Forbidden, format!("verify_passkey_prf: {e}"))
        })?;
    Ok((cred_id, verified))
}

async fn enroll_passkey_via_host_bridge(
    engine: &LoroE2eeRuntimeEngine,
    rp_id: &str,
    user_id: &str,
) -> PortResult<(String, VerifiedPasskeyRegistration, VerifiedPasskeyPrf)> {
    let passkey_port = engine.host_bridge.passkey().ok_or_else(|| {
        PortError::capability_unavailable("host passkey bridge is required to enroll a passkey")
    })?;
    let challenge = random_bytes::<32>()?;
    let reg_outcome = passkey_port
        .create_credential_typed(&challenge, rp_id, user_id)
        .await?;
    let TypedRegistrationPrf {
        cred_id,
        prf_enabled,
        prf_output: reg_prf,
    } = validate_typed_registration(&reg_outcome)?;
    let reg = verify_passkey_registration(&cred_id, prf_enabled)
        .map_err(|e| PortError::new(PortErrorKind::Forbidden, format!("passkey reg: {e}")))?;
    let prf = if let Some(prf_bytes) = reg_prf {
        verify_passkey_prf(
            &cred_id,
            reg_outcome.user_verified,
            Some(prf_bytes.as_slice()),
        )
        .map_err(|e| PortError::new(PortErrorKind::Forbidden, format!("passkey prf: {e}")))?
    } else {
        let assertion = passkey_port
            .get_assertion_typed(&challenge, rp_id, &[reg_outcome.credential_id])
            .await?;
        let (_asserted_cred, verified) = validate_typed_assertion(&assertion)?;
        verified
    };
    Ok((cred_id, reg, prf))
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn handle_vault_create(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let profile = self.control_backend.profile();
        let locator = optional_str(payload, "locator")
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| profile.recovery_service_locator());
        profile.verify_recovery_vault_locator(&locator)?;
        let kind = optional_str(payload, "kind").unwrap_or("password");
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        match kind {
            "password" => {
                let password = Zeroizing::new(require_str(payload, "password")?.to_string());
                let kdf_params = parse_kdf_params(payload)?;
                let vault_id = rt
                    .create_recovery_vault_with_password(&locator, &password, kdf_params)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "vaultId": vault_id,
                    "kind": "password",
                    "locator": locator,
                    "state": state,
                }))
            }
            "file" => {
                let created = rt
                    .create_recovery_vault_with_file(&locator)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let recovery_file_b64 = created.recovery_file_base64();
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "vaultId": created.vault_id(),
                    "kind": "file",
                    "locator": locator,
                    "recoveryFileB64": recovery_file_b64.as_str(),
                    "state": state,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported vault_create kind '{other}'"),
            )),
        }
    }

    pub(super) async fn handle_vault_unlock(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let profile = self.control_backend.profile();
        let vault_id = require_str(payload, "vaultId")?;
        let locator = optional_str(payload, "locator")
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| profile.recovery_service_locator());
        profile.verify_recovery_vault_locator(&locator)?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        if let Some(password) = optional_str(payload, "password") {
            let pw = Zeroizing::new(password.to_string());
            rt.unlock_recovery_vault_with_password(vault_id, &locator, &pw)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        } else if let Some(file_b64) = optional_str(payload, "recoveryFileB64") {
            let file_bytes = Zeroizing::new(BASE64_STANDARD.decode(file_b64).map_err(|e| {
                PortError::new(PortErrorKind::InvalidInput, format!("recoveryFileB64: {e}"))
            })?);
            rt.unlock_recovery_vault_with_file(vault_id, &locator, file_bytes.as_slice())
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        } else if let Some(passkey_obj) = payload.get("passkey") {
            if let Some(prf_b64) = optional_str(passkey_obj, "prfFirstB64") {
                let cred_id = require_str(passkey_obj, "credentialId")?;
                let (cred_id, user_verified, prf_raw) = parse_explicit_passkey_fields(
                    cred_id,
                    passkey_obj.get("userVerified").and_then(Value::as_bool),
                    prf_b64,
                )?;
                let verified =
                    verify_passkey_prf(&cred_id, user_verified, Some(prf_raw.as_slice())).map_err(
                        |e| PortError::new(PortErrorKind::Forbidden, format!("verify_prf: {e}")),
                    )?;
                rt.unlock_recovery_vault_with_passkey(vault_id, &locator, &verified)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            } else {
                let passkey_port = self.host_bridge.passkey().ok_or_else(|| {
                    PortError::capability_unavailable("passkey bridge required for passkey unlock")
                })?;
                let rp_id = optional_str(passkey_obj, "rpId")
                    .or_else(|| optional_str(payload, "rpId"))
                    .unwrap_or("lody.ai");
                let challenge = random_bytes::<32>()?;
                let mut allow_ids = Vec::new();
                if let Some(cred_id) = optional_str(passkey_obj, "credentialId") {
                    let raw = URL_SAFE_NO_PAD.decode(cred_id).map_err(|e| {
                        PortError::new(PortErrorKind::InvalidInput, format!("credentialId: {e}"))
                    })?;
                    allow_ids.push(raw);
                }
                let assertion = passkey_port
                    .get_assertion_typed(&challenge, rp_id, &allow_ids)
                    .await?;
                let (_cred_id, verified) = validate_typed_assertion(&assertion)?;
                rt.unlock_recovery_vault_with_passkey(vault_id, &locator, &verified)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            }
        } else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "vault_unlock requires password, recoveryFileB64, or passkey",
            ));
        }

        let sealed_entry_id = if payload
            .get("sealGroup")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            let genesis_rec_b64 = require_str(payload, "genesisRecordB64")?;
            let genesis_rec = BASE64_STANDARD.decode(genesis_rec_b64).map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("genesisRecordB64: {e}"),
                )
            })?;
            Some(
                Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            )
        } else {
            None
        };
        let sealed_entry = sealed_entry_id.as_ref().map(sealed_recovery_entry_json);
        let sealed_entry_id = sealed_entry_id.map(|sealed| sealed.entry_id);

        // Cold restore: Recovery Device `R` from the entry admits a fresh personal device.
        let recovered = if let Some(entry_id) = optional_str(payload, "recoverEntryId") {
            let report = Box::pin(rt.recover_group_from_vault(entry_id))
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                workspace_id.clone(),
                GenesisHash::from_bytes(report.group_id),
            ))?;
            self.finish_workspace_unlock(workspace_id).await?;
            Some(json!({
                "genesisHash": hex::encode(report.group_id),
                "membershipId": hex::encode(report.membership_id),
                "recoveryDeviceId": hex::encode(report.recovery_device_id),
                "admittedDeviceId": hex::encode(report.admitted_device_id),
                "ledgerEpoch": report.ledger_epoch,
                "recoveredEpoch": report.recovered_epoch,
                "partialRecovery": report.partial_recovery,
                "installedEpochs": report.installed_epochs,
                "generation": report.generation,
            }))
        } else {
            None
        };

        let opened_package = if let Some(entry_id) = optional_str(payload, "openEntryId") {
            let pkg = rt
                .open_group_from_recovery_vault(entry_id)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            Some(json!({
                "genesisHash": pkg.genesis,
                "membershipId": pkg.membership_id,
                "deviceId": pkg.device_id,
                "generation": pkg.generation,
                "source": pkg.trust.source,
                "head": pkg.trust.head,
                "length": pkg.trust.length,
            }))
        } else {
            None
        };

        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "vaultId": vault_id,
            "unlocked": true,
            "sealedEntryId": sealed_entry_id,
            "sealedEntry": sealed_entry,
            "recovered": recovered,
            "openedPackage": opened_package,
            "state": state,
        }))
    }

    pub(super) async fn handle_vault_add_slot(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let kind = optional_str(payload, "kind").unwrap_or("passkey");
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match kind {
            "passkey" => {
                let label = optional_str(payload, "label").unwrap_or("Passkey");
                let (cred_id, reg, prf) = if let Some(prf_b64) =
                    optional_str(payload, "prfFirstB64")
                {
                    let cred = require_str(payload, "credentialId")?;
                    let prf_enabled = payload
                        .get("prfEnabled")
                        .and_then(Value::as_bool)
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                "passkey prfEnabled must be explicitly provided",
                            )
                        })?;
                    let (cred_id, user_verified, prf_raw) = parse_explicit_passkey_fields(
                        cred,
                        payload.get("userVerified").and_then(Value::as_bool),
                        prf_b64,
                    )?;
                    let reg = verify_passkey_registration(&cred_id, prf_enabled).map_err(|e| {
                        PortError::new(PortErrorKind::Forbidden, format!("passkey reg: {e}"))
                    })?;
                    let prf = verify_passkey_prf(&cred_id, user_verified, Some(prf_raw.as_slice()))
                        .map_err(|e| {
                            PortError::new(PortErrorKind::Forbidden, format!("passkey prf: {e}"))
                        })?;
                    (cred_id, reg, prf)
                } else {
                    let rp_id = optional_str(payload, "rpId").unwrap_or("lody.ai");
                    let user_id = optional_str(payload, "userId").unwrap_or("lody-user");
                    enroll_passkey_via_host_bridge(self, rp_id, user_id).await?
                };

                rt.add_recovery_passkey(&reg, &prf, label)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "passkey",
                    "credentialId": cred_id,
                    "state": state,
                }))
            }
            "workspace_entry" => {
                let genesis_rec_b64 = require_str(payload, "genesisRecordB64")?;
                let genesis_rec = BASE64_STANDARD.decode(genesis_rec_b64).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("genesisRecordB64: {e}"),
                    )
                })?;
                let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "workspace_entry",
                    "entryId": sealed.entry_id,
                    "sealedEntry": sealed_recovery_entry_json(&sealed),
                    "state": state,
                }))
            }
            "workspace_entry_replace" => {
                let genesis_rec_b64 = require_str(payload, "genesisRecordB64")?;
                let genesis_rec = BASE64_STANDARD.decode(genesis_rec_b64).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("genesisRecordB64: {e}"),
                    )
                })?;
                let generation = payload
                    .get("generation")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "generation is required")
                    })?;
                let sealed = Box::pin(rt.replace_group_in_recovery_vault(&genesis_rec, generation))
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "workspace_entry_replace",
                    "entryId": sealed.entry_id,
                    "sealedEntry": sealed_recovery_entry_json(&sealed),
                    "state": state,
                }))
            }
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported vault_add_slot kind '{other}'"),
            )),
        }
    }

    pub(super) async fn handle_vault_remove_slot(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let slot_kind = require_str(payload, "slotKind")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        match slot_kind {
            "password" => {
                rt.remove_recovery_password()
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            }
            "passkey" => {
                let cred_id = require_str(payload, "credentialId")?;
                rt.remove_recovery_passkey(cred_id)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported slotKind '{other}'"),
                ));
            }
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "removed": true,
            "slotKind": slot_kind,
            "state": state,
        }))
    }

    pub(super) async fn handle_rewrap_kek(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let new_key_id = require_str(payload, "newKeyId")?;
        let provider_id = optional_str(payload, "providerId").unwrap_or("lody-host-kek");
        let new_kek = self.kek_adapter(workspace_id, provider_id);
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.rewrap_kek(&new_kek, new_key_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        {
            let mut guard = self.workspaces.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
                slot.key_id = new_key_id.to_string();
            }
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "keyId": new_key_id,
            "state": state,
        }))
    }
}

fn parse_kdf_params(payload: &Value) -> PortResult<Argon2idParams> {
    let Some(obj) = payload.get("kdfParams") else {
        return Ok(Argon2idParams::recovery_vault_v1());
    };
    let m_cost = obj
        .get("memCostKib")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().m_cost_kib);
    let t_cost = obj
        .get("timeCost")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().t_cost);
    let p_cost = obj
        .get("parallelism")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(Argon2idParams::recovery_vault_v1().p_cost);
    Argon2idParams::new(m_cost, t_cost, p_cost).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid kdfParams: {e}"),
        )
    })
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    type HmacSha256 = hmac::Hmac<sha2::Sha256>;
    let mut block_input = Vec::with_capacity(salt.len() + 4);
    block_input.extend_from_slice(salt);
    block_input.extend_from_slice(&1u32.to_be_bytes());
    let mut mac = <HmacSha256 as HmacKeyInit>::new_from_slice(password)
        .unwrap_or_else(|_| unreachable!("HMAC accepts arbitrary key length"));
    mac.update(&block_input);
    let mut u = mac.finalize().into_bytes();
    let mut t = u;
    for _ in 1..iterations {
        let mut iter_mac = <HmacSha256 as HmacKeyInit>::new_from_slice(password)
            .unwrap_or_else(|_| unreachable!("HMAC accepts arbitrary key length"));
        iter_mac.update(&u);
        u = iter_mac.finalize().into_bytes();
        for (dst, src) in t.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&t);
    out
}

fn recovery_bundle_aad(workspace_id: &str, genesis_hash: &str, device_id: &str) -> Vec<u8> {
    serde_json::to_vec(&(
        "lody-e2ee-recovery-file/v2",
        workspace_id,
        genesis_hash,
        device_id,
    ))
    .unwrap_or_default()
}

pub(super) fn seal_recovery_bundle_json(
    workspace_id: &str,
    genesis_hash: &str,
    device_id: &str,
    payload: &Value,
    password: Option<&str>,
) -> PortResult<(String, String)> {
    let passphrase = password
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()))
        .unwrap_or_else(|| Zeroizing::new(hex::encode(random_bytes::<16>().unwrap_or([0u8; 16]))));
    let salt = random_bytes::<16>()?;
    let iv = random_bytes::<12>()?;
    let key = Zeroizing::new(pbkdf2_hmac_sha256(
        passphrase.as_bytes(),
        &salt,
        RECOVERY_PBKDF2_ITERATIONS,
    ));
    let aad = recovery_bundle_aad(workspace_id, genesis_hash, device_id);
    let plaintext = Zeroizing::new(serde_json::to_vec(payload).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize recovery payload: {e}"),
            e,
        )
    })?);
    let cipher = Aes256Gcm::new(key.as_ref().into());
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            aes_gcm::aead::Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("encrypt recovery bundle: {e}"),
            )
        })?;
    let envelope = json!({
        "v": 2,
        "kind": "lody-e2ee-recovery-bundle",
        "workspaceId": workspace_id,
        "genesisHash": genesis_hash,
        "deviceId": device_id,
        "kdf": {
            "alg": "PBKDF2-SHA256",
            "iterations": RECOVERY_PBKDF2_ITERATIONS,
            "saltBase64": BASE64_STANDARD.encode(salt),
        },
        "cipher": {
            "alg": "AES-256-GCM",
            "ivBase64": BASE64_STANDARD.encode(iv),
            "ciphertextBase64": BASE64_STANDARD.encode(ct),
        }
    });
    let json_text = serde_json::to_string_pretty(&envelope).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("encode recovery json: {e}"),
            e,
        )
    })?;
    let file_name = format!("lody-recovery-{workspace_id}.json");
    Ok((json_text, file_name))
}

pub(super) fn open_recovery_bundle_json(bundle_json: &str, password: &str) -> PortResult<Value> {
    let raw: Value = serde_json::from_str(bundle_json)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))?;
    let version = raw.get("v").and_then(Value::as_u64);
    let workspace_id = raw
        .get("workspaceId")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let genesis_hash = raw
        .get("genesisHash")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let device_id = raw.get("deviceId").and_then(Value::as_str).ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
    })?;
    if version != Some(2) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_unsupported_recovery_bundle_version",
        ));
    }
    let kdf = raw.get("kdf").and_then(Value::as_object).ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
    })?;
    let cipher_obj = raw
        .get("cipher")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let iterations = u32::try_from(
        kdf.get("iterations")
            .and_then(Value::as_u64)
            .unwrap_or(u64::from(RECOVERY_PBKDF2_ITERATIONS)),
    )
    .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))?;
    if iterations < 100_000 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_recovery_weak_kdf",
        ));
    }
    let salt_b64 = kdf
        .get("saltBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let iv_b64 = cipher_obj
        .get("ivBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let ct_b64 = cipher_obj
        .get("ciphertextBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle")
        })?;
    let salt = BASE64_STANDARD
        .decode(salt_b64)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))?;
    let iv = BASE64_STANDARD
        .decode(iv_b64)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))?;
    let ct = BASE64_STANDARD
        .decode(ct_b64)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))?;
    if iv.len() != 12 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid_recovery_bundle",
        ));
    }
    let key = Zeroizing::new(pbkdf2_hmac_sha256(
        password.trim().as_bytes(),
        &salt,
        iterations,
    ));
    let aad = recovery_bundle_aad(workspace_id, genesis_hash, device_id);
    let cipher = Aes256Gcm::new(key.as_ref().into());
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&iv),
                aes_gcm::aead::Payload {
                    msg: &ct,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "e2ee_recovery_decrypt_failed")
            })?,
    );
    serde_json::from_slice(&plain)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid_recovery_bundle"))
}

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
            Box::pin(handle_vault_remove_slot(engine, p)).await
        }
        E2eeRecoveryOperation::VaultListPasskeys => handle_vault_list_passkeys(engine, p).await,
        E2eeRecoveryOperation::VaultAddPasskey => {
            Box::pin(handle_vault_add_passkey(engine, p)).await
        }
        E2eeRecoveryOperation::VaultReplace => Box::pin(handle_vault_replace(engine, p)).await,
        E2eeRecoveryOperation::VaultContinueReplacement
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
    // Single custody unseal: one SQLite load + one KEK unwrap (eliminating prior 3x unwrap_kek).
    let custody = engine.unseal_workspace_custody(&ws).await?;
    let dev_hex = hex::encode(custody.device_id);
    let payload = json!({
        "formatVersion": 2,
        "workspaceId": ws_id,
        "genesisHash": custody.genesis_hash,
        "deviceId": dev_hex,
        "deviceCredential": custody.credential_hex.as_str(),
        "deviceSeeds": {
            "signatureSeedBase64": BASE64_STANDARD.encode(custody.secrets.signature_seed),
            "encryptionSeedBase64": BASE64_STANDARD.encode(custody.secrets.encryption_seed),
            "transportSeedBase64": BASE64_STANDARD.encode(custody.secrets.transport_seed),
            "deviceId": dev_hex,
        },
    });
    let (bundle_json, file_name) = seal_recovery_bundle_json(
        &ws_id,
        &custody.genesis_hash,
        &dev_hex,
        &payload,
        p.password.as_deref(),
    )?;
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws_id),
            genesis_hash: Some(custody.genesis_hash),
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
    let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "recovery bundle contains invalid genesisHash",
        )
    })?;
    let gid = genesis.into_bytes();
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
    let existing = engine.store.load(&scope).await.map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("store load: {e}"), e)
    })?;
    if existing.is_some_and(|st| !st.custody_blob.is_empty()) {
        engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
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
        engine.finish_workspace_unlock(&ws).await?;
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    entry_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultReadEntry {
            vault_id: vault_id.to_string(),
            entry_id: entry_id.to_string(),
        })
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultReadIndex {
            vault_id: vault_id.to_string(),
        })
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    ct: &VaultCiphertext,
) -> PortResult<()> {
    let dto = RecoveryVaultCiphertextDto::from_core(ct);
    let reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultPutImmutable {
            vault_id: vault_id.to_string(),
            entry: dto,
        })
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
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
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultCompareAndSwapIndex {
            vault_id: vault_id.to_string(),
            expected,
            next,
            referenced_entry_ids: update.referenced_entry_ids.clone(),
        })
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

async fn cloud_has_account_vault(cloud: &Arc<dyn E2eeCloudRpcPort>) -> PortResult<bool> {
    let reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultHasAccountVault)
        .await?;
    reply.get("exists").and_then(Value::as_bool).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "e2eeRecoveryVault:hasAccountVault missing boolean 'exists' field",
        )
    })
}

async fn cloud_replacement_state(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
) -> PortResult<(Option<String>, Option<String>)> {
    let reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeRecoveryVaultReplacementState)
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

async fn resolve_vault_id_and_locator(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    service_locator: Option<&str>,
    missing_msg: &str,
) -> PortResult<(String, String, Option<PersistedVaultState>)> {
    let (current_cloud, _) = cloud_replacement_state(cloud).await?;
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = current_cloud
        .or_else(|| {
            persisted
                .as_ref()
                .filter(|s| !s.vault_id.is_empty())
                .map(|s| s.vault_id.clone())
        })
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, missing_msg))?;
    let locator = service_locator
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            persisted
                .as_ref()
                .filter(|s| !s.locator.is_empty())
                .map(|s| s.locator.clone())
        })
        .unwrap_or_else(|| engine.control_backend.profile().recovery_service_locator());
    engine
        .control_backend
        .profile()
        .verify_recovery_vault_locator(&locator)?;
    Ok((vault_id, locator, persisted))
}

async fn open_existing_vault_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    locator: &str,
    password: Option<&str>,
    file_b64: Option<&str>,
) -> PortResult<RecoveryVault> {
    let vault = if let Some(fb64) = file_b64 {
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
        RecoveryVault::open_with_file(&file_bytes, locator, &file_entry, idx_ct.as_ref(), None)
            .map_err(map_vault_err)?
    } else if let Some(pw) = password {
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
        RecoveryVault::open_with_password(vault_id, locator, pw, &refs, &idx_ct, None, has_file)
            .map_err(map_vault_err)?
    } else if let Some(mut cached) = engine
        .cached_recovery_vault
        .lock()
        .await
        .clone()
        .filter(|v| v.vault_id() == vault_id && v.locator() == locator)
    {
        if let Some(idx_ct) = cloud_read_index(cloud, vault_id).await? {
            cached.refresh_index(&idx_ct).map_err(map_vault_err)?;
        }
        cached
    } else if let Some(passkey_port) = engine.host_bridge.passkey() {
        let challenge = random_bytes::<32>()?;
        let assertion = passkey_port
            .get_assertion_typed(&challenge, "lody.ai", &[])
            .await?;
        let (cred_id, verified) = validate_typed_assertion(&assertion)?;
        let prf_eid = passkey_entry_id(vault_id, &cred_id).map_err(map_vault_err)?;
        let prf_wrap = cloud_read_entry(cloud, vault_id, &prf_eid)
            .await?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "passkey PRF wrap slot not found in recovery vault",
                )
            })?;
        let idx_ct = cloud_read_index(cloud, vault_id).await?;
        let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
        RecoveryVault::open_with_passkey(
            vault_id,
            locator,
            &verified,
            &prf_wrap,
            idx_ct.as_ref(),
            None,
            has_file,
        )
        .map_err(map_vault_err)?
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "password or fileBase64 is required to open recovery vault",
        ));
    };

    *engine.cached_recovery_vault.lock().await = Some(vault.clone());
    Ok(vault)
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
        .snapshot()
        .into_iter()
        .filter_map(|(ws, mode)| match mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Some((ws, genesis_hash)),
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
        if !engine.is_workspace_unlocked(&ws) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!("workspace '{}' must be unlocked for vaultSetup", ws.0),
            ));
        }
        out.push(ws);
    }
    for ws in engine.unlocked_encrypted_workspaces() {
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_hash: &str,
) -> PortResult<Vec<u8>> {
    let gid = GenesisHash::parse_lowercase_hex(genesis_hash)?.into_bytes();
    let page = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesHistory {
            workspace_id: ws.0.clone(),
            from_index: 0,
            limit: Some(1),
        })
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

    let password_opt = p.new_password.or(p.password).map(Zeroizing::new);
    if matches!(method, E2eeRecoveryMethod::Passkey) {
        return Err(PortError::capability_unavailable(
            "passkey_vault_setup_unavailable: creating a new passkey-only vault is not supported on mobile",
        ));
    }
    if let Some(pw) = password_opt.as_deref() {
        drop(normalize_recovery_password(pw).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "recovery password must be at least 12 characters",
            )
        })?);
    }

    // Check account conflicts and all selected genesis records before publishing a wrap.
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
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) = engine.pinned_mode(u_ws)
        else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "missing encrypted workspace pin",
            ));
        };
        let genesis_rec = resolve_genesis_record_bytes(&cloud, u_ws, &genesis_hash).await?;
        let rt = engine.resolve_runtime_for_command(u_ws, None).await?;
        prefetched.push((u_ws, rt, genesis_hash, genesis_rec));
    }

    let primary = &prefetched[0].1;
    let primary_error = |e| engine.handle_runtime_err(&primary_ws, e);
    let kdf = Argon2idParams::recovery_vault_v1();
    let (vault_id, file) = match method {
        E2eeRecoveryMethod::Passkey => unreachable!("checked above"),
        E2eeRecoveryMethod::Password => {
            let password = password_opt.as_deref().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "password is required for Password recovery vault setup",
                )
            })?;
            let id = primary
                .create_recovery_vault_with_password(&locator, password, kdf)
                .await
                .map_err(primary_error)?;
            (id, None)
        }
        E2eeRecoveryMethod::File => {
            let created = primary
                .create_recovery_vault_with_file(&locator)
                .await
                .map_err(primary_error)?;
            if let Some(password) = password_opt.as_deref() {
                primary
                    .set_recovery_password(password, kdf)
                    .await
                    .map_err(primary_error)?;
            }
            (created.vault_id().to_owned(), Some(created))
        }
    };

    let mut entries = BTreeMap::new();
    let mut backed_up_workspace_ids = Vec::with_capacity(prefetched.len());
    for (ws, rt, genesis_hash, genesis_rec) in prefetched {
        // Each workspace has a separate runtime. Reopen the same account vault before
        // sealing the next group so its CAS starts at the most recent index.
        if ws != &primary_ws {
            if let Some(created) = &file {
                rt.unlock_recovery_vault_with_file(
                    &vault_id,
                    &locator,
                    created.recovery_file_bytes(),
                )
                .await
                .map_err(|e| engine.handle_runtime_err(ws, e))?;
            } else if let Some(password) = password_opt.as_deref() {
                rt.unlock_recovery_vault_with_password(&vault_id, &locator, password)
                    .await
                    .map_err(|e| engine.handle_runtime_err(ws, e))?;
            }
        }
        let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
            .await
            .map_err(|e| engine.handle_runtime_err(ws, e))?;
        entries.insert(
            ws.0.clone(),
            PersistedVaultEntry {
                entry_id: sealed.entry_id,
                genesis_hash,
            },
        );
        backed_up_workspace_ids.push(ws.0.clone());
    }
    let has_password = password_opt.is_some();
    let has_file = file.is_some();
    let recovery_file_b64 = file.map(|f| f.recovery_file_base64());
    // Preserve account-level slot management after setup. This cache never authorizes restore.
    open_existing_vault_from_cloud(
        engine,
        &cloud,
        &vault_id,
        &locator,
        password_opt.as_deref().map(String::as_str),
        recovery_file_b64.as_deref().map(String::as_str),
    )
    .await?;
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
            recovery_file_b64: recovery_file_b64.map(|mut b| std::mem::take(&mut *b)),
            file_name: has_file.then(|| "lody-recovery.lodyrecovery".to_string()),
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

    let (vault_id, locator, persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "no existing recovery vault found for vaultSetPassword",
    )
    .await?;
    let mut state = persisted.unwrap_or_default();

    let mut vault = open_existing_vault_from_cloud(
        engine,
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
    *engine.cached_recovery_vault.lock().await = Some(vault);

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
    let (vault_id, locator, persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "no existing recovery vault found for vaultSaveFile",
    )
    .await?;
    let mut state = persisted.unwrap_or_default();

    let mut vault = open_existing_vault_from_cloud(
        engine,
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
    *engine.cached_recovery_vault.lock().await = Some(vault);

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
    let file = decode_vault_file(p.file_base64)?;
    let password = p.password.map(Zeroizing::new);
    let bundle = if let Some(bytes) = file.as_ref().filter(|bytes| bytes.first() == Some(&b'{')) {
        Some(std::str::from_utf8(bytes).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "invalid UTF-8 recovery bundle")
        })?)
    } else {
        p.bundle_json.as_deref()
    };
    if let Some(bundle) = bundle {
        let pw = password.as_deref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "password is required for recovery bundle",
            )
        })?;
        let explicit_ws = p.workspace_id.map(WorkspaceId);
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
    let ws = recovery_workspace(p.workspace_id)?;
    engine.check_pin_isolation(&ws, true)?;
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
    let vault_id = if let Some(raw_bytes) = &file {
        let parsed = open_recovery_file(raw_bytes, &locator).map_err(|e| {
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

    // Use the selected workspace's genesis only to route to an authenticated index entry.
    // The runtime verifies the package, exact trust tip and live R before admission.
    let genesis_hash = match engine.pinned_mode(&ws) {
        Some(WorkspaceSecurityMode::Plaintext) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "cannot restore into pinned plaintext workspace",
            ));
        }
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
        _ => {
            let desc = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesDescribe {
                    workspace_id: ws.0.clone(),
                })
                .await?;
            let genesis_hash = require_str(&desc, "genesisHash")?.to_owned();
            VerifiedPinProof::from_backend_workspace_describe(
                ws.clone(),
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hash.clone(),
                },
                &desc,
            )?;
            genesis_hash
        }
    };
    let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash)?;
    let gid = genesis.into_bytes();
    let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
    let entry_id = p.entry_id;
    unlock_account_vault(engine, &ws, &rt, &vault_id, &locator, file, password).await?;
    let on_error = |e| engine.handle_runtime_err(&ws, e);
    let entry = rt
        .list_recovery_vault_entries()
        .await
        .map_err(on_error)?
        .into_iter()
        .find(|r| {
            !r.retired
                && r.genesis == genesis_hash
                && entry_id.as_ref().is_none_or(|id| id == &r.entry_id)
        })
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                "no active recovery entry for workspace",
            )
        })?;
    let scope = CustodyScope {
        server_id: engine
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string(),
        group_id: gid,
    };
    let has_custody = engine
        .store
        .load(&scope)
        .await
        .map_err(|e| PortError::from_source(PortErrorKind::Internal, "load recovery custody", e))?
        .is_some_and(|st| !st.custody_blob.is_empty());
    let mut partial = false;
    if has_custody {
        // An existing personal identity must never be overwritten by cold admission.
        let pkg = rt
            .open_group_from_recovery_vault(&entry.entry_id)
            .await
            .map_err(on_error)?;
        let (records, view) =
            fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws.0, gid).await?;
        let device = decode_hex_32(&pkg.device_id, "recovery device")?;
        let tip = LedgerTip {
            head: decode_hex_32(&pkg.trust.head, "trust head")?,
            length: pkg.trust.length,
        };
        if records.first() != Some(&pkg.trust.genesis_record)
            || !view.has_verified_tip(tip)
            || !view.inspect_state().devices.get(&device).is_some_and(|d| {
                d.kind == DeviceKind::Recovery && hex::encode(d.membership_id) == pkg.membership_id
            })
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invalid recovery trust anchor or inactive recovery device",
            ));
        }
        Box::pin(rt.unlock()).await.map_err(on_error)?;
    } else {
        let report = Box::pin(rt.recover_group_from_vault(&entry.entry_id))
            .await
            .map_err(on_error)?;
        partial = report.partial_recovery;
        if report.group_id != gid {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "recovered group mismatch",
            ));
        }
    }
    engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
    engine.finish_workspace_unlock(&ws).await?;
    drop(engine.refresh_and_emit_status(&ws).await?);
    let mut state = persisted
        .filter(|s| s.vault_id == vault_id)
        .unwrap_or_default();
    state.vault_id = vault_id.clone();
    state.locator = locator;
    state.entries.insert(
        ws.0.clone(),
        PersistedVaultEntry {
            entry_id: entry.entry_id,
            genesis_hash: genesis_hash.clone(),
        },
    );
    persist_vault_state(engine, state).await?;
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws.0.clone()),
            genesis_hash: Some(genesis_hash),
            vault_id: Some(vault_id),
            restored_workspace_ids: Some(vec![ws.0]),
            summary: partial.then(|| "partial_recovery".into()),
            ..Default::default()
        },
    )
}

fn recovery_workspace(id: Option<String>) -> PortResult<WorkspaceId> {
    id.filter(|id| !id.trim().is_empty())
        .map(WorkspaceId)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "workspaceId is required for recovery",
            )
        })
}

fn decode_vault_file(encoded: Option<String>) -> PortResult<Option<Zeroizing<Vec<u8>>>> {
    encoded
        .map(|text| {
            BASE64_STANDARD
                .decode(Zeroizing::new(text).trim())
                .map(Zeroizing::new)
                .map_err(|_| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid recovery file encoding",
                    )
                })
        })
        .transpose()
}

async fn unlock_account_vault(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    rt: &loro_e2ee::E2eeRuntime,
    vault_id: &str,
    locator: &str,
    file: Option<Zeroizing<Vec<u8>>>,
    password: Option<Zeroizing<String>>,
) -> PortResult<()> {
    let result = if let Some(bytes) = file {
        rt.unlock_recovery_vault_with_file(vault_id, locator, &bytes)
            .await
    } else if let Some(pw) = password {
        rt.unlock_recovery_vault_with_password(vault_id, locator, &pw)
            .await
    } else {
        let bridge = engine.host_bridge.passkey().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "password or fileBase64 is required to unlock recovery vault",
            )
        })?;
        let assertion = bridge
            .get_assertion_typed(&random_bytes::<32>()?, "lody.ai", &[])
            .await?;
        let (_, verified) = validate_typed_assertion(&assertion)?;
        rt.unlock_recovery_vault_with_passkey(vault_id, locator, &verified)
            .await
    };
    result.map_err(|e| engine.handle_runtime_err(ws, e))
}

/// Rotate the selected membership's R inside the existing account vault.
async fn handle_vault_replace(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let ws = recovery_workspace(p.workspace_id)?;
    if !engine.is_workspace_unlocked(&ws) {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "workspace must be unlocked for vaultReplace",
        ));
    }
    let cloud = engine.require_cloud_rpc()?;
    let (vault_id, locator, persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "no account vault to replace",
    )
    .await?;
    let rt = engine.resolve_runtime_for_command(&ws, None).await?;
    let scope = rt
        .scope()
        .await
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "missing workspace scope"))?;
    let genesis_hash = hex::encode(scope.group_id);
    let member = rt
        .member_id()
        .await
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "missing workspace membership"))?;
    let record = resolve_genesis_record_bytes(&cloud, &ws, &genesis_hash).await?;
    unlock_account_vault(
        engine,
        &ws,
        &rt,
        &vault_id,
        &locator,
        decode_vault_file(p.file_base64)?,
        p.password.map(Zeroizing::new),
    )
    .await?;
    let on_error = |e| engine.handle_runtime_err(&ws, e);
    let membership_id = hex::encode(member);
    let previous = rt
        .list_recovery_vault_entries()
        .await
        .map_err(on_error)?
        .into_iter()
        .find(|r| !r.retired && r.genesis == genesis_hash && r.membership_id == membership_id)
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "missing active recovery entry"))?;
    let generation = previous
        .generation
        .checked_add(1)
        .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "exhausted recovery generation"))?;
    // The runtime can replace an unreadable package without revoking its unknown R.
    // Require a readable predecessor so the caller can rely on confirmed revocation.
    let prior = rt
        .open_group_from_recovery_vault(&previous.entry_id)
        .await
        .map_err(on_error)?;
    let prior_id = decode_hex_32(&prior.device_id, "recovery device")?;
    drop(prior);
    let sealed = Box::pin(rt.replace_group_in_recovery_vault(&record, generation))
        .await
        .map_err(on_error)?;
    if sealed.revoked_prior_recovery_device_id != Some(prior_id) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "prior recovery device revocation unconfirmed",
        ));
    }
    let mut state = persisted
        .filter(|s| s.vault_id == vault_id)
        .unwrap_or_default();
    state.vault_id = vault_id.clone();
    state.locator = locator;
    state.entries.insert(
        ws.0.clone(),
        PersistedVaultEntry {
            entry_id: sealed.entry_id,
            genesis_hash,
        },
    );
    persist_vault_state(engine, state).await?;
    drop(engine.refresh_and_emit_status(&ws).await?);
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: Some(ws.0.clone()),
            vault_id: Some(vault_id),
            backed_up_workspace_ids: Some(vec![ws.0]),
            replacement_outcome: Some("replaced".into()),
            ..Default::default()
        },
    )
}

async fn handle_vault_remove_slot(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (vault_id, locator, persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "no existing recovery vault found for slot removal",
    )
    .await?;
    let mut vault = open_existing_vault_from_cloud(
        engine,
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;
    let is_password = matches!(p.operation, E2eeRecoveryOperation::VaultRemovePassword);
    let idx_update = if is_password {
        let (_old_ref, update) = vault
            .remove_password(&mut OsCryptoRng)
            .map_err(map_vault_err)?;
        update
    } else {
        let raw_id = p.entry_id.as_deref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "entryId is required for passkey removal",
            )
        })?;
        let resolved_eid = if vault
            .index()
            .passkeys
            .iter()
            .any(|pk| pk.entry_id == raw_id)
        {
            raw_id.to_string()
        } else {
            passkey_entry_id(&vault_id, raw_id).map_err(map_vault_err)?
        };
        vault
            .remove_passkey(&resolved_eid, &mut OsCryptoRng)
            .map_err(map_vault_err)?
    };
    cloud_cas_index(&cloud, &vault_id, &idx_update).await?;
    *engine.cached_recovery_vault.lock().await = Some(vault);
    if is_password && let Some(mut st) = persisted {
        st.has_password = false;
        persist_vault_state(engine, st).await?;
    }
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: p.workspace_id,
            vault_id: Some(vault_id),
            ..Default::default()
        },
    )
}

async fn handle_vault_list_passkeys(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    if !cloud_has_account_vault(&cloud).await? {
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
    let (vault_id, locator, _persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "missing recovery vaultId",
    )
    .await?;
    let vault = open_existing_vault_from_cloud(
        engine,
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
    let cloud = engine.require_cloud_rpc()?;
    let (vault_id, locator, _persisted) = resolve_vault_id_and_locator(
        engine,
        &cloud,
        p.service_locator.as_deref(),
        "no existing recovery vault found for vaultAddPasskey",
    )
    .await?;
    let mut vault = open_existing_vault_from_cloud(
        engine,
        &cloud,
        &vault_id,
        &locator,
        p.password.as_deref(),
        p.file_base64.as_deref(),
    )
    .await?;
    let label = p.passkey_label.as_deref().unwrap_or("Passkey");
    let (_cred_id, reg, prf) =
        enroll_passkey_via_host_bridge(engine, "lody.ai", "lody-user").await?;
    let (prf_ct, idx_update_opt) = vault
        .add_passkey(&reg, &prf, label, &mut OsCryptoRng)
        .map_err(map_vault_err)?;
    cloud_put_entry(&cloud, &vault_id, &prf_ct).await?;
    if let Some(idx_update) = idx_update_opt {
        cloud_cas_index(&cloud, &vault_id, &idx_update).await?;
    }
    *engine.cached_recovery_vault.lock().await = Some(vault);
    encode_s5(
        "e2eeRecovery",
        E2eeRecoveryResult {
            ok: true,
            workspace_id: p.workspace_id,
            vault_id: Some(vault_id),
            ..Default::default()
        },
    )
}

pub(super) async fn fetch_and_verify_ledger_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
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
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesHistory {
                workspace_id: workspace_id.to_string(),
                from_index: from_index as u64,
                limit: None,
            })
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerView,
    secrets: &NodeDeviceSecrets,
    credential_bytes: &[u8; 32],
) -> PortResult<bool> {
    let credential_hex = Zeroizing::new(hex::encode(credential_bytes));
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
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxFetch {
                    workspace_id: ws.0.clone(),
                    credential: credential_hex.clone(),
                    epoch: ep,
                    cursor: cursor.clone(),
                    limit: 100,
                })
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
    let scoped_key_id = loro_e2ee::custody::scoped_kek_key_id(DEFAULT_KEK_ID, scope);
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
        .map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("store load: {e}"), e)
        })?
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
        .map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("store save: {e}"), e)
        })?;

    let rt = engine
        .resolve_runtime_for_command(ws, Some(scope.group_id))
        .await?;
    Box::pin(rt.unlock())
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))?;
    engine.finish_workspace_unlock(ws).await?;
    drop(engine.refresh_and_emit_status(ws).await?);
    Ok(true)
}
