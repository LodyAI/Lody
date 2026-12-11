use super::LoroE2eeRuntimeEngine;
use super::binding::{optional_str, require_str};
use crate::host_bridge::{PasskeyAssertionOutcome, PasskeyRegistrationOutcome};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    VerifiedPasskeyPrf, verify_passkey_prf, verify_passkey_registration,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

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
        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
    Ok((cred_id, verified))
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
                let (vault_id, recovery_file) = rt
                    .create_recovery_vault_with_file(&locator)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let recovery_file_b64 = BASE64_STANDARD.encode(recovery_file.as_slice());
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "vaultId": vault_id,
                    "kind": "file",
                    "locator": locator,
                    "recoveryFileB64": recovery_file_b64,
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
                    verify_passkey_prf(&cred_id, user_verified, Some(prf_raw.as_slice()))
                        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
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
                let mut challenge = [0u8; 32];
                getrandom::fill(&mut challenge).map_err(|e| {
                    PortError::new(PortErrorKind::Internal, format!("CSPRNG failed: {e}"))
                })?;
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
                rt.seal_group_to_recovery_vault(&genesis_rec)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            )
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
                    let reg = verify_passkey_registration(&cred_id, prf_enabled)
                        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
                    let prf = verify_passkey_prf(&cred_id, user_verified, Some(prf_raw.as_slice()))
                        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;
                    (cred_id, reg, prf)
                } else if let Some(passkey_port) = self.host_bridge.passkey() {
                    let rp_id = optional_str(payload, "rpId").unwrap_or("lody.ai");
                    let user_id = optional_str(payload, "userId").unwrap_or("lody-user");
                    let mut challenge = [0u8; 32];
                    getrandom::fill(&mut challenge).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}"))
                    })?;
                    let reg_outcome = passkey_port
                        .create_credential_typed(&challenge, rp_id, user_id)
                        .await?;
                    let TypedRegistrationPrf {
                        cred_id,
                        prf_enabled,
                        prf_output: reg_prf,
                    } = validate_typed_registration(&reg_outcome)?;
                    let reg = verify_passkey_registration(&cred_id, prf_enabled)
                        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?;

                    let prf = if let Some(prf_bytes) = reg_prf {
                        verify_passkey_prf(
                            &cred_id,
                            reg_outcome.user_verified,
                            Some(prf_bytes.as_slice()),
                        )
                        .map_err(|e| PortError::new(PortErrorKind::Forbidden, e.to_string()))?
                    } else {
                        let assertion = passkey_port
                            .get_assertion_typed(&challenge, rp_id, &[reg_outcome.credential_id])
                            .await?;
                        let (_asserted_cred, verified) = validate_typed_assertion(&assertion)?;
                        verified
                    };
                    (cred_id, reg, prf)
                } else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "vault_add_slot requires credentialId + prfFirstB64 or host passkey bridge",
                    ));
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
                let entry_id = rt
                    .seal_group_to_recovery_vault(&genesis_rec)
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "added": true,
                    "kind": "workspace_entry",
                    "entryId": entry_id,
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
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.key_id = new_key_id.to_string();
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
    Argon2idParams::new(m_cost, t_cost, p_cost)
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))
}
