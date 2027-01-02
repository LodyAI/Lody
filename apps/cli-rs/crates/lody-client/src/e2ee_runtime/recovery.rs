//! E2EE recovery vault lifecycle (`RecoveryVault` over `E2eeCloudRpcPort` /
//! `E2eeConvexEndpoint` + `E2eeRuntime` vault commands) and v2 JSON recovery bundles.

use super::at_rest::PendingAtRestKeyGuard;
use super::custody::{
    PersistedVaultEntry, PersistedVaultState, load_vault_state, save_vault_state,
};
use super::lifecycle::{WorkspaceE2eeSlot, map_runtime_err};
use super::ops::{decode_s5, encode_s5};
use super::pins::VerifiedPinProof;
use super::projection::sample_state_event;
use super::recovery_core::{
    CloudVaultOpenError, OptPortExt, RecoveryRevokeTarget, ResPortExt, VaultCreateSpec,
    VaultCredBundle, VaultUnlockCred, cloud_call_unit, cloud_finish_replacement,
    cloud_has_account_vault, cloud_read_entry, cloud_read_index, cloud_replacement_state, conf,
    create_and_upload_recovery_file, create_and_upload_vault, fetch_account_security_events_raw,
    forb, inv, list_account_e2ee_workspaces, map_vault_err, open_cloud_vault,
    parse_account_security_events, probe_cloud_vault_slots, resolve_genesis_record_bytes,
    rp_id_from_locator, unauth, unlock_runtime_with_cred, vault_add_passkey_and_upload,
    vault_remove_slot_and_cas, vault_set_password_and_upload,
};
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint as Ep;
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
    E2eeReplaceCheckpointParams, E2eeReplaceCheckpointResult, E2eeSecurityEventKind,
    E2eeSecurityEventSummary,
};
use lody_ports::{PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::{
    GroupId, ProtocolProfile,
    kdf::Argon2idParams,
    protocol::epoch::EpochHistoryLink,
    protocol::epoch::custody::{NodeDeviceKind::Personal, NodeDeviceSecrets},
    protocol::epoch::envelope::{envelope_routing, open_epoch_envelope},
    protocol::epoch::history::{commit_epoch_key, recover_epoch_history},
    protocol::ledger::evidence::{
        DeviceEvidenceFields, sign_device_evidence_with_rnd, verify_device_evidence,
    },
    protocol::ledger::{
        DeviceKind, KeyBundle, LedgerTip, LedgerView, MembershipId, Operation, RecordBody,
        decode_record, hash_record_bytes,
    },
    protocol::pairing::parse_pairing_string,
    protocol::vault::{
        RecoveryVault, VerifiedPasskeyPrf, normalize_recovery_password, open_recovery_file,
        passkey_entry_id, verify_passkey_prf, verify_passkey_registration,
    },
};
use loro_e2ee::{
    CustodyContainer, CustodyScope, GroupLocalState, KekCustody as _, LedgerCheckpointPayload,
    RuntimeError, SealedRecoveryEntry, custody,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) use super::recovery_core::{
    fetch_and_verify_ledger_from_cloud, fetch_and_verify_ledger_with_position,
};

const RECOVERY_PBKDF2_ITERATIONS: u32 = 210_000;
const MIN_RECOVERY_PBKDF2_ITERATIONS: u32 = 100_000;
const MAX_RECOVERY_PBKDF2_ITERATIONS: u32 = 2_000_000;
const DEFAULT_RECOVERY_FILENAME: &str = "lody-recovery.lodyrecovery";

fn ok_res(f: impl FnOnce(&mut E2eeRecoveryResult)) -> PortResult<Value> {
    let mut r = E2eeRecoveryResult {
        ok: true,
        ..Default::default()
    };
    f(&mut r);
    encode_s5("e2eeRecovery", r)
}

fn restore_ok(
    ws_id: String,
    gh: String,
    vault_id: Option<String>,
    partial: bool,
) -> PortResult<Value> {
    ok_res(|r| {
        r.workspace_id = Some(ws_id.clone());
        r.genesis_hash = Some(gh);
        r.vault_id = vault_id;
        r.restored_workspace_ids = Some(vec![ws_id]);
        r.summary = partial.then(|| "partial_recovery".into());
    })
}

fn resolve_rp_id(
    engine: &LoroE2eeRuntimeEngine,
    payload: &Value,
    pk: Option<&Value>,
) -> PortResult<String> {
    match pk
        .and_then(|v| optional_str(v, "rpId"))
        .or_else(|| optional_str(payload, "rpId"))
    {
        Some(id) => Ok(id.to_string()),
        None => engine.default_rp_id(),
    }
}

fn parse_explicit_passkey_prf(
    cred_id: &str,
    user_verified: Option<bool>,
    prf_b64: &str,
) -> PortResult<(String, VerifiedPasskeyPrf)> {
    let uv = user_verified.ok_inv("passkey.userVerified must be explicitly provided")?;
    let raw = Zeroizing::new(BASE64_STANDARD.decode(prf_b64).err_inv("prfFirstB64")?);
    let prf = verify_passkey_prf(cred_id, uv, Some(raw.as_slice())).err_forb("prf")?;
    Ok((cred_id.to_string(), prf))
}

async fn seal_payload_genesis_rec(
    rt: &loro_e2ee::E2eeRuntime,
    ws: &WorkspaceId,
    engine: &LoroE2eeRuntimeEngine,
    payload: &Value,
    generation: Option<u64>,
) -> PortResult<loro_e2ee::SealedRecoveryEntry> {
    let rec = BASE64_STANDARD
        .decode(require_str(payload, "genesisRecordB64")?)
        .err_inv("genesisRecordB64")?;
    match generation {
        Some(gen_n) => Box::pin(rt.replace_group_in_recovery_vault(&rec, gen_n)).await,
        None => Box::pin(rt.seal_group_to_recovery_vault(&rec)).await,
    }
    .map_err(|e| engine.handle_runtime_err(ws, e))
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn handle_vault_create(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let locator = self.resolve_locator(optional_str(payload, "locator"), None)?;
        let kind = optional_str(payload, "kind").unwrap_or("password");
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        let on_err = |e| self.handle_runtime_err(ws, e);
        match kind {
            "password" => {
                let pw = Zeroizing::new(require_str(payload, "password")?.to_string());
                let kdf = parse_kdf_params(payload)?;
                let vid = rt
                    .create_recovery_vault_with_password(&locator, &pw, kdf)
                    .await
                    .map_err(on_err)?;
                let state = self.refresh_and_emit_status(ws).await?;
                Ok(json!({
                    "workspaceId": ws.0, "vaultId": vid, "kind": "password",
                    "locator": locator, "state": state
                }))
            }
            "file" => {
                let created = rt
                    .create_recovery_vault_with_file(&locator)
                    .await
                    .map_err(on_err)?;
                let b64 = created.recovery_file_base64();
                let state = self.refresh_and_emit_status(ws).await?;
                Ok(json!({
                    "workspaceId": ws.0, "vaultId": created.vault_id(), "kind": "file",
                    "locator": locator, "recoveryFileB64": b64.as_str(), "state": state,
                }))
            }
            other => Err(inv(format!("unsupported vault_create kind '{other}'"))),
        }
    }

    pub(super) async fn handle_vault_unlock(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let vault_id = require_str(payload, "vaultId")?;
        let locator = self.resolve_locator(optional_str(payload, "locator"), None)?;
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        let on_err = |e| self.handle_runtime_err(ws, e);
        if let Some(pk) = payload.get("passkey")
            && let Some(prf_b64) = optional_str(pk, "prfFirstB64")
        {
            let uv = pk.get("userVerified").and_then(Value::as_bool);
            let (_, v) = parse_explicit_passkey_prf(require_str(pk, "credentialId")?, uv, prf_b64)?;
            rt.unlock_recovery_vault_with_passkey(vault_id, &locator, &v)
                .await
                .map_err(on_err)?;
        } else {
            let pw = optional_str(payload, "password").map(|s| Zeroizing::new(s.to_string()));
            let file =
                decode_vault_file(optional_str(payload, "recoveryFileB64").map(str::to_string))?;
            if pw.is_none() && file.is_none() && payload.get("passkey").is_none() {
                return Err(inv(
                    "vault_unlock requires password, recoveryFileB64, or passkey",
                ));
            }
            let pk = payload.get("passkey");
            let rp_id = resolve_rp_id(self, payload, pk)?;
            let allow: Vec<Vec<u8>> = pk
                .and_then(|v| optional_str(v, "credentialId"))
                .map(|c| URL_SAFE_NO_PAD.decode(c).err_inv("credentialId"))
                .transpose()?
                .into_iter()
                .collect();
            unlock_rt_vault(
                self,
                ws,
                &rt,
                vault_id,
                &locator,
                file.as_deref().map(Vec::as_slice),
                pw.as_deref().map(String::as_str),
                Some(&rp_id),
                &allow,
            )
            .await?;
        }
        let sealed = (payload.get("sealGroup").and_then(Value::as_bool) == Some(true))
            .then(|| seal_payload_genesis_rec(&rt, ws, self, payload, None));
        let sealed = match sealed {
            Some(fut) => Some(fut.await?),
            None => None,
        };
        let recovered = if let Some(eid) = optional_str(payload, "recoverEntryId") {
            let rpt = Box::pin(rt.recover_group_from_vault(eid))
                .await
                .map_err(on_err)?;
            self.commit_pin_and_finish_unlock(
                ws,
                GenesisHash::from_bytes(rpt.group_id),
                PendingAtRestKeyGuard::noop(),
            )
            .await?;
            Some(json!({
                "genesisHash": hex::encode(rpt.group_id), "membershipId": hex::encode(rpt.membership_id),
                "recoveryDeviceId": hex::encode(rpt.recovery_device_id),
                "admittedDeviceId": hex::encode(rpt.admitted_device_id), "ledgerEpoch": rpt.ledger_epoch,
                "recoveredEpoch": rpt.recovered_epoch, "partialRecovery": rpt.partial_recovery,
                "installedEpochs": rpt.installed_epochs, "generation": rpt.generation
            }))
        } else {
            None
        };
        let opened_package = if let Some(eid) = optional_str(payload, "openEntryId") {
            let pkg = rt
                .open_group_from_recovery_vault(eid)
                .await
                .map_err(on_err)?;
            Some(json!({
                "genesisHash": pkg.genesis, "membershipId": pkg.membership_id,
                "deviceId": pkg.device_id, "generation": pkg.generation,
                "source": pkg.trust.source, "head": pkg.trust.head, "length": pkg.trust.length
            }))
        } else {
            None
        };
        let state = self.refresh_and_emit_status(ws).await?;
        Ok(json!({
            "workspaceId": ws.0, "vaultId": vault_id, "unlocked": true, "state": state,
            "sealedEntryId": sealed.as_ref().map(|s| &s.entry_id),
            "sealedEntry": sealed.as_ref().map(sealed_recovery_entry_json),
            "recovered": recovered, "openedPackage": opened_package
        }))
    }

    pub(super) async fn handle_vault_add_slot(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let kind = optional_str(payload, "kind").unwrap_or("passkey");
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        let on_err = |e| self.handle_runtime_err(ws, e);
        let mut resp = json!({ "workspaceId": ws.0, "added": true, "kind": kind });
        match kind {
            "passkey" => {
                let label = optional_str(payload, "label").unwrap_or("Passkey");
                let (cred_id, reg, prf) =
                    if let Some(prf_b64) = optional_str(payload, "prfFirstB64") {
                        let cred = require_str(payload, "credentialId")?;
                        let prf_on = payload
                            .get("prfEnabled")
                            .and_then(Value::as_bool)
                            .ok_inv("passkey prfEnabled required")?;
                        let uv = payload.get("userVerified").and_then(Value::as_bool);
                        let (cid, prf) = parse_explicit_passkey_prf(cred, uv, prf_b64)?;
                        (
                            cid.clone(),
                            verify_passkey_registration(&cid, prf_on).err_forb("passkey reg")?,
                            prf,
                        )
                    } else {
                        let rp_id = resolve_rp_id(self, payload, None)?;
                        let uid = match optional_str(payload, "userId") {
                            Some(id) => id.to_string(),
                            None => self.current_account_id().await?,
                        };
                        self.enroll_passkey_via_host_bridge(&rp_id, &uid).await?
                    };
                rt.add_recovery_passkey(&reg, &prf, label)
                    .await
                    .map_err(on_err)?;
                crate::util::json_set(&mut resp, "credentialId", json!(cred_id))?;
            }
            "workspace_entry" | "workspace_entry_replace" => {
                let gen_opt = (kind != "workspace_entry")
                    .then(|| {
                        payload
                            .get("generation")
                            .and_then(Value::as_u64)
                            .ok_inv("generation is required")
                    })
                    .transpose()?;
                let sealed = seal_payload_genesis_rec(&rt, ws, self, payload, gen_opt).await?;
                crate::util::json_set(&mut resp, "entryId", json!(sealed.entry_id))?;
                crate::util::json_set(
                    &mut resp,
                    "sealedEntry",
                    sealed_recovery_entry_json(&sealed),
                )?;
            }
            other => return Err(inv(format!("unsupported vault_add_slot kind '{other}'"))),
        }
        crate::util::json_set(&mut resp, "state", self.refresh_and_emit_status(ws).await?)?;
        Ok(resp)
    }

    pub(super) async fn handle_vault_remove_slot(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let slot_kind = require_str(payload, "slotKind")?;
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        let on_err = |e| self.handle_runtime_err(ws, e);
        match slot_kind {
            "password" => rt.remove_recovery_password().await.map_err(on_err)?,
            "passkey" => rt
                .remove_recovery_passkey(require_str(payload, "credentialId")?)
                .await
                .map_err(on_err)?,
            other => return Err(inv(format!("unsupported slotKind '{other}'"))),
        }
        let state = self.refresh_and_emit_status(ws).await?;
        Ok(json!({ "workspaceId": ws.0, "removed": true, "slotKind": slot_kind, "state": state }))
    }

    pub(super) async fn handle_rewrap_kek(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let ws_lock = self.desktop_workspace_lock(ws);
        let _ws_guard = ws_lock.lock().await;
        let new_key_id = require_str(payload, "newKeyId")?;
        let new_kek = self.kek_adapter(
            ws,
            optional_str(payload, "providerId").unwrap_or("lody-host-kek"),
        );
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        rt.rewrap_kek(&new_kek, new_key_id)
            .await
            .map_err(|e| self.handle_runtime_err(ws, e))?;
        if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = self.workspaces.write().get_mut(ws) {
            slot.key_id = new_key_id.to_string();
        }
        let state = self.refresh_and_emit_status(ws).await?;
        Ok(json!({ "workspaceId": ws.0, "keyId": new_key_id, "state": state }))
    }
}

fn parse_kdf_params(payload: &Value) -> PortResult<Argon2idParams> {
    let d = Argon2idParams::recovery_vault_v1();
    let Some(obj) = payload.get("kdfParams") else {
        return Ok(d);
    };
    let get = |k: &str, def: u32| {
        obj.get(k)
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(def)
    };
    Argon2idParams::new(
        get("memCostKib", d.m_cost_kib),
        get("timeCost", d.t_cost),
        get("parallelism", d.p_cost),
    )
    .err_inv("invalid kdfParams")
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> PortResult<[u8; 32]> {
    type HmacSha256 = hmac::Hmac<sha2::Sha256>;
    let hmac = |msg: &[u8]| -> PortResult<[u8; 32]> {
        let mut m = <HmacSha256 as HmacKeyInit>::new_from_slice(password).map_err(|_| {
            lody_telemetry::tracing::error!("HMAC-SHA256 rejected PBKDF2 key");
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, "hmac_key_init_failed")
        })?;
        m.update(msg);
        Ok(m.finalize().into_bytes().into())
    };
    let mut blk = salt.to_vec();
    blk.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac(&blk)?;
    let mut t = u;
    for _ in 1..iterations {
        u = hmac(&u)?;
        t.iter_mut().zip(u.iter()).for_each(|(d, s)| *d ^= *s);
    }
    Ok(t)
}

fn bundle_cipher(
    ws_id: &str,
    gh: &str,
    dev_id: &str,
    password: &[u8],
    salt: &[u8],
    iterations: u32,
) -> PortResult<(Aes256Gcm, Vec<u8>)> {
    let key = Zeroizing::new(pbkdf2_hmac_sha256(password, salt, iterations)?);
    let aad = serde_json::to_vec(&("lody-e2ee-recovery-file/v2", ws_id, gh, dev_id))
        .err_int("serialize recovery aad")?;
    Ok((Aes256Gcm::new(key.as_ref().into()), aad))
}

pub(super) fn seal_recovery_bundle_json(
    ws_id: &str,
    gh: &str,
    dev_id: &str,
    payload: &Value,
    password: Option<&str>,
) -> PortResult<(String, String)> {
    let trimmed = password
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            inv("invalid_params: recovery password must not be empty and must be at least 12 characters")
        })?;
    if normalize_recovery_password(trimmed).is_err() {
        return Err(inv(
            "invalid_params: recovery password must be at least 12 characters",
        ));
    }
    let pw = Zeroizing::new(trimmed.to_string());
    let (salt, iv) = (random_bytes::<16>()?, random_bytes::<12>()?);
    let (cipher, aad) = bundle_cipher(
        ws_id,
        gh,
        dev_id,
        pw.as_bytes(),
        &salt,
        RECOVERY_PBKDF2_ITERATIONS,
    )?;
    let pt = Zeroizing::new(serde_json::to_vec(payload).err_int("serialize recovery payload")?);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            aes_gcm::aead::Payload {
                msg: &pt,
                aad: &aad,
            },
        )
        .err_int("encrypt recovery bundle")?;
    let env = json!({
        "v": 2, "kind": "lody-e2ee-recovery-bundle", "workspaceId": ws_id, "genesisHash": gh, "deviceId": dev_id,
        "kdf": { "alg": "PBKDF2-SHA256", "iterations": RECOVERY_PBKDF2_ITERATIONS, "saltBase64": BASE64_STANDARD.encode(salt) },
        "cipher": { "alg": "AES-256-GCM", "ivBase64": BASE64_STANDARD.encode(iv), "ciphertextBase64": BASE64_STANDARD.encode(ct) },
    });
    Ok((
        serde_json::to_string_pretty(&env).err_int("encode recovery json")?,
        format!("lody-recovery-{ws_id}.json"),
    ))
}

pub(super) fn open_recovery_bundle_json(bundle_json: &str, password: &str) -> PortResult<Value> {
    let bad = || inv("e2ee_invalid_recovery_bundle");
    let raw: Value = serde_json::from_str(bundle_json).map_err(|_| bad())?;
    let (ws_id, gh, dev_id) = (
        raw.get("workspaceId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(bad)?,
        raw.get("genesisHash")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(bad)?,
        raw.get("deviceId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(bad)?,
    );
    if raw.get("v").and_then(serde_json::Value::as_u64) != Some(2) {
        return Err(inv("e2ee_unsupported_recovery_bundle_version"));
    }
    let kdf = raw
        .get("kdf")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(bad)?;
    let cph = raw
        .get("cipher")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(bad)?;
    let iterations = u32::try_from(
        kdf.get("iterations")
            .and_then(Value::as_u64)
            .unwrap_or(u64::from(RECOVERY_PBKDF2_ITERATIONS)),
    )
    .map_err(|_| bad())?;
    if iterations < MIN_RECOVERY_PBKDF2_ITERATIONS {
        return Err(inv("e2ee_recovery_weak_kdf"));
    }
    if iterations > MAX_RECOVERY_PBKDF2_ITERATIONS {
        return Err(inv("e2ee_recovery_kdf_too_expensive"));
    }
    let b64 = |m: &serde_json::Map<String, Value>, k: &str| -> PortResult<Vec<u8>> {
        BASE64_STANDARD
            .decode(m.get(k).and_then(Value::as_str).ok_or_else(bad)?)
            .map_err(|_| bad())
    };
    let (salt, iv, ct) = (
        b64(kdf, "saltBase64")?,
        b64(cph, "ivBase64")?,
        b64(cph, "ciphertextBase64")?,
    );
    if iv.len() != 12 {
        return Err(bad());
    }
    let (cipher, aad) = bundle_cipher(
        ws_id,
        gh,
        dev_id,
        password.trim().as_bytes(),
        &salt,
        iterations,
    )?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&iv),
                aes_gcm::aead::Payload {
                    msg: &ct,
                    aad: &aad,
                },
            )
            .map_err(|_| forb("e2ee_recovery_decrypt_failed"))?,
    );
    serde_json::from_slice(&plain).map_err(|_| bad())
}

pub(super) async fn s5_recovery(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeRecoveryParams = decode_s5("e2eeRecovery", params)?;
    match p.operation {
        E2eeRecoveryOperation::Export => handle_export(engine, p).await,
        E2eeRecoveryOperation::Verify => {
            let opened = open_recovery_bundle_json(
                &p.bundle_json.ok_inv("bundleJson is required")?,
                &p.password.ok_inv("password is required")?,
            )?;
            ok_res(|r| {
                r.workspace_id = opened
                    .get("workspaceId")
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned);
                r.genesis_hash = opened
                    .get("genesisHash")
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned);
                r.summary = Some("verified".to_string());
            })
        }
        E2eeRecoveryOperation::Restore => {
            let explicit_ws = p
                .workspace_id
                .as_deref()
                .map(|s| WorkspaceId(s.to_string()));
            let (ws_id, gh) = Box::pin(restore_workspace_from_v2_bundle(
                engine,
                explicit_ws.as_ref(),
                &p.bundle_json.ok_inv("bundleJson is required")?,
                &p.password.ok_inv("password is required")?,
            ))
            .await?;
            restore_ok(ws_id, gh, None, false)
        }
        E2eeRecoveryOperation::VaultPlan => handle_vault_plan(engine).await,
        E2eeRecoveryOperation::VaultSetup => {
            Box::pin(run_vault_setup_or_replace(engine, p, false)).await
        }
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
        E2eeRecoveryOperation::VaultReplace => {
            if p.method.is_some()
                || p.new_password.is_some()
                || p.compromised.is_some()
                || p.workspace_id.is_none()
            {
                Box::pin(run_vault_setup_or_replace(engine, p, true)).await
            } else {
                Box::pin(handle_single_workspace_r_replace(engine, p)).await
            }
        }
        E2eeRecoveryOperation::VaultContinueReplacement => {
            Box::pin(handle_vault_continue_replacement(engine, p)).await
        }
        E2eeRecoveryOperation::VaultAbandonReplacement => {
            let cloud = engine.require_cloud_rpc()?;
            let replacing_vid = cloud_replacement_state(&cloud)
                .await?
                .1
                .ok_nf("no vault replacement in progress to abandon")?;
            cloud_call_unit(
                &cloud,
                Ep::E2eeRecoveryVaultAbandonReplacement {
                    vault_id: replacing_vid.clone(),
                },
            )
            .await?;
            engine.clear_cached_vault_if_matches(&replacing_vid).await;
            ok_res(|r| {
                r.vault_id = Some(replacing_vid);
                r.replacement_outcome = Some("abandoned".into());
            })
        }
        E2eeRecoveryOperation::VaultSecurityEvents => handle_vault_security_events(engine, p).await,
    }
}

fn parse_checkpoint_anchor(raw: &str) -> Option<(u64, [u8; 32], Option<[u8; 32]>)> {
    let t = raw.trim();
    if t.starts_with('{') {
        let v: Value = serde_json::from_str(t).ok()?;
        let sd = match v.get("stateDigest") {
            Some(x) => Some(decode_hex_32(x.as_str()?, "sd").ok()?),
            None => None,
        };
        return Some((
            v.get("position").and_then(serde_json::Value::as_u64)?,
            decode_hex_32(v.get("head").and_then(serde_json::Value::as_str)?, "head").ok()?,
            sd,
        ));
    }
    let (pos_s, head_s) = t.split_once(':')?;
    Some((
        pos_s.trim().parse().ok()?,
        decode_hex_32(head_s.trim(), "checkpointHead").ok()?,
        None,
    ))
}

fn strip_pairing_uri_prefix(raw: &str) -> String {
    let t = raw.trim();
    for p in ["lody://pair/", "lody://e2ee/pair?"] {
        let matched = t
            .as_bytes()
            .get(..p.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(p.as_bytes()));
        if matched && let Some(rest) = t.get(p.len()..) {
            if !p.ends_with('?') {
                return rest.trim().to_string();
            }
            if let Some(c) = rest.split('&').find_map(|s| s.strip_prefix("code=")) {
                return c.trim().to_string();
            }
        }
    }
    t.to_string()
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
    } else if let Some(code) = p.pairing_code.as_deref().map(str::trim) {
        if code.is_empty() {
            return Err(inv("invalid_params: pairingCode must not be empty"));
        }
        if let Some((pos, head_hash, state_digest)) = parse_checkpoint_anchor(code) {
            let cloud = engine.require_cloud_rpc()?;
            engine.check_pin_isolation(&ws, true)?;
            let gh = engine.resolve_encrypted_genesis_hash(&cloud, &ws).await?;
            let genesis = GenesisHash::parse_lowercase_hex(&gh)?;
            let gid = genesis.into_bytes();
            let (recs, _) = fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws.0, gid).await?;
            let prof = ProtocolProfile::LODY_V1;
            let rec_opt = recs.get(pos as usize);
            let sd_ok = state_digest.is_none_or(|exp| {
                rec_opt.and_then(|r| decode_record(r, &prof).ok()).is_some_and(|d| {
                    matches!(d.body, RecordBody::Ordinary { operation: Operation::Checkpoint { state_digest, .. }, .. } if state_digest == exp)
                })
            });
            if rec_opt.and_then(|r| hash_record_bytes(r, &prof).ok()) != Some(head_hash) || !sd_ok {
                return Err(forb(
                    "checkpoint anchor verification failed against verified ledger",
                ));
            }
            engine
                .commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
            let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
            if !engine.has_installed_custody(gid).await? && pos > 0 {
                let _head =
                    Box::pin(rt.sync_ledger_from_trusted_checkpoint(pos, head_hash, state_digest))
                        .await
                        .map_err(|e| engine.handle_runtime_err(&ws, e))?;
            } else {
                drop(engine.handle_sync_ledger(&ws, &json!({}), false).await?);
            }
        } else {
            let norm = strip_pairing_uri_prefix(code);
            if parse_pairing_string(&norm).is_err() {
                return Err(inv(
                    "invalid_params: unrecognized pairingCode or checkpoint anchor",
                ));
            }
            if !engine.is_workspace_unlocked(&ws) {
                return Err(unauth(
                    "workspace must be unlocked to replace checkpoint via pairingCode",
                ));
            }
            let rt = engine.resolve_runtime_for_command(&ws, None).await?;
            let _ok = Box::pin(rt.approve_pairing(&norm))
                .await
                .map_err(|e| engine.handle_runtime_err(&ws, e))?;
        }
    } else {
        return Err(inv(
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
    let ws_id = p
        .workspace_id
        .ok_inv("workspaceId is required for recovery export")?;
    let ws = WorkspaceId(ws_id.clone());
    let custody = engine.unseal_workspace_custody_uncached(&ws).await?;
    let dev_hex = hex::encode(custody.device_id);
    let rt = engine
        .resolve_runtime_for_command(&ws, Some(custody.scope.group_id))
        .await?;
    let mut epoch_keys = serde_json::Map::new();
    for ep in rt.installed_epochs().await {
        if let Some(key) = custody.open_epoch_by_number(ep)? {
            let b64 = Zeroizing::new(BASE64_STANDARD.encode(*key));
            epoch_keys.insert(ep.to_string(), json!(b64.as_str()));
        }
    }
    let payload = json!({
        "formatVersion": 2, "workspaceId": ws_id, "genesisHash": custody.genesis_hash,
        "deviceId": dev_hex, "deviceCredential": custody.credential_hex.as_str(), "epochKeys": epoch_keys,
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
    ok_res(|r| {
        r.workspace_id = Some(ws_id);
        r.genesis_hash = Some(custody.genesis_hash);
        r.bundle_json = Some(bundle_json);
        r.file_name = Some(file_name);
    })
}

async fn record_persisted_vault(
    engine: &LoroE2eeRuntimeEngine,
    persisted: Option<PersistedVaultState>,
    vault: Option<RecoveryVault>,
    vault_id: &str,
    locator: &str,
    entry: Option<(&str, String, String)>,
) -> PortResult<()> {
    let mut state = persisted.filter(|s| s.vault_id == vault_id);
    if let Some(ref v) = vault {
        let mut s = state.unwrap_or_default();
        s.vault_id = vault_id.to_string();
        s.locator = locator.to_string();
        s.has_password = v.index().password.is_some();
        s.has_file = v.has_recovery_file();
        state = Some(s);
    }
    if let Some(v) = vault {
        *engine.cached_recovery_vault.lock().await = Some(v);
    }
    if entry.is_some() || state.is_some() {
        let mut s = state.unwrap_or_default();
        s.vault_id = vault_id.to_string();
        s.locator = locator.to_string();
        if let Some((ws_id, entry_id, genesis_hash)) = entry {
            s.entries.insert(
                ws_id.to_string(),
                PersistedVaultEntry {
                    entry_id,
                    genesis_hash,
                },
            );
        }
        persist_vault_state(engine, s).await?;
    }
    Ok(())
}

fn decode_seed_32(obj: &Value, field: &str) -> PortResult<[u8; 32]> {
    let raw = BASE64_STANDARD
        .decode(require_str(obj, field)?.trim())
        .err_inv(field)?;
    raw.as_slice()
        .try_into()
        .map_err(|_| inv(format!("{field} must be 32 bytes")))
}

async fn resolve_best_bundle_epoch(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &LedgerView,
    opened: &Value,
    secrets: &NodeDeviceSecrets,
    device_id: [u8; 32],
) -> PortResult<(u32, Zeroizing<[u8; 32]>)> {
    let mut best: Option<(u32, Zeroizing<[u8; 32]>)> = None;
    if let Some(map) = opened.get("epochKeys").and_then(Value::as_object) {
        for (ep_s, key_v) in map {
            let (Ok(ep), Some(b64)) = (ep_s.parse::<u32>(), key_v.as_str()) else {
                continue;
            };
            let raw = Zeroizing::new(BASE64_STANDARD.decode(b64.trim()).err_inv("epoch key")?);
            let arr: [u8; 32] = raw.as_slice().try_into().err_inv("epoch key length")?;
            let pkt = view
                .epoch_history_packet(ep)
                .ok_forb("unknown epoch on ledger")?;
            if commit_epoch_key(&scope.group_id, ep, &arr) != pkt.commitment {
                return Err(forb(format!(
                    "epoch {ep} key failed ledger commitment check"
                )));
            }
            if best.as_ref().is_none_or(|(b, _)| ep > *b) {
                best = Some((ep, Zeroizing::new(arr)));
            }
        }
    }
    if best
        .as_ref()
        .is_none_or(|(b, _)| *b < view.inspect_state().epoch)
        && let Some(cred_hex) = opened.get("deviceCredential").and_then(Value::as_str)
        && let Ok(cred) = decode_hex_32(cred_hex, "deviceCredential")
        && let Some((ep, key)) =
            fetch_highest_mailbox_epoch(cloud, ws, scope, view, secrets, &cred, device_id).await?
        && best.as_ref().is_none_or(|(b, _)| ep > *b)
    {
        best = Some((ep, key));
    }
    best.ok_forb("recovery bundle lacks verified epoch keys for cold restore")
}

async fn restore_workspace_from_v2_bundle(
    engine: &LoroE2eeRuntimeEngine,
    explicit_ws: Option<&WorkspaceId>,
    bundle_json: &str,
    pw: &str,
) -> PortResult<(String, String)> {
    let opened = open_recovery_bundle_json(bundle_json, pw)?;
    let ws_id = explicit_ws
        .map(|w| w.0.clone())
        .or_else(|| {
            opened
                .get("workspaceId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .ok_inv("workspaceId missing")?;
    if opened
        .get("workspaceId")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|b| b != ws_id)
    {
        return Err(forb("recovery bundle workspaceId mismatch"));
    }
    let genesis_hash = opened
        .get("genesisHash")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .ok_inv("genesisHash missing")?
        .to_string();
    let genesis =
        GenesisHash::parse_lowercase_hex(&genesis_hash).map_err(|_| inv("invalid genesisHash"))?;
    let gid = genesis.into_bytes();
    let bundle_dev = opened
        .get("deviceId")
        .and_then(serde_json::Value::as_str)
        .map(str::to_ascii_lowercase);
    let ws = WorkspaceId(ws_id.clone());

    engine.check_pin_isolation(&ws, true)?;
    if matches!(
        engine.pinned_mode(&ws),
        Some(WorkspaceSecurityMode::Plaintext)
    ) {
        return Err(forb(
            "cannot restore encrypted recovery bundle into a pinned plaintext workspace",
        ));
    }
    let ledger_opt = if let Ok(cloud) = engine.require_cloud_rpc() {
        let ledger = fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws_id, gid).await?;
        if let Some(ref hex) = bundle_dev
            && !ledger
                .1
                .inspect_state()
                .devices
                .contains_key(&decode_hex_32(hex, "deviceId")?)
        {
            return Err(forb(
                "recovery bundle device is no longer active on verified ledger",
            ));
        }
        Some(ledger)
    } else {
        None
    };

    let scope = engine.custody_scope(gid);
    if engine.has_installed_custody(gid).await? {
        let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
        let guard = Box::pin(engine.unlock_runtime_with_at_rest_key(&ws, &rt))
            .await
            .map_err(|e| engine.handle_runtime_err(&ws, e))?;
        if let (Some(actual), Some(exp)) = (rt.device_id().await, bundle_dev)
            && hex::encode(actual) != exp
        {
            return Err(forb(
                "recovery bundle deviceId does not match local device custody",
            ));
        }
        engine
            .commit_pin_and_finish_unlock(&ws, genesis, guard)
            .await?;
        drop(engine.refresh_and_emit_status(&ws).await?);
        return Ok((ws_id, genesis_hash));
    }

    let cloud = engine.require_cloud_rpc()?;
    let (_recs, view) = ledger_opt.ok_inv("verified ledger unavailable")?;
    let profile = ProtocolProfile::LODY_V1;
    let seeds = opened
        .get("deviceSeeds")
        .ok_inv("recovery bundle missing deviceSeeds")?;
    let b_secrets = NodeDeviceSecrets {
        signature_seed: decode_seed_32(seeds, "signatureSeedBase64")?,
        encryption_seed: decode_seed_32(seeds, "encryptionSeedBase64")?,
        transport_seed: decode_seed_32(seeds, "transportSeedBase64")?,
    };
    let b_id = b_secrets
        .derive_identity(&profile)
        .err_forb("bundle identity")?
        .device_id;
    if bundle_dev.as_ref().is_some_and(|h| *h != hex::encode(b_id)) {
        return Err(forb(
            "recovery bundle deviceSeeds do not match bundle deviceId",
        ));
    }
    let dev = view
        .inspect_state()
        .devices
        .get(&b_id)
        .cloned()
        .ok_forb("bundle device inactive")?;
    let (ep, key) =
        resolve_best_bundle_epoch(&cloud, &ws, &scope, &view, &opened, &b_secrets, b_id).await?;
    let c_secrets = NodeDeviceSecrets {
        transport_seed: random_bytes::<32>()?,
        encryption_seed: random_bytes::<32>()?,
        signature_seed: random_bytes::<32>()?,
    };
    let c_cred = Zeroizing::new(random_bytes::<32>()?);
    let c_hash: [u8; 32] = Sha256::digest(*c_cred).into();
    let ci = c_secrets
        .derive_identity(&profile)
        .err_int("derive identity")?;
    let c_kb = KeyBundle::from_parts(
        &ci.control_public_key,
        &ci.signing_public_key,
        &ci.encryption_public_key,
        &ci.transport_public_key,
    )
    .err_int("key bundle")?;
    let evf = DeviceEvidenceFields {
        genesis: gid,
        target_membership_id: dev.membership_id,
        kind: DeviceKind::Personal,
        key_bundle: c_kb.clone(),
        machine_id: None,
    };
    let (ev, digest) = sign_device_evidence_with_rnd(
        &c_secrets.signature_seed,
        &evf,
        &random_bytes::<32>()?,
        &profile,
    )
    .err_int("sign evidence")?;
    verify_device_evidence(&ev, &evf, &digest, &profile).err_int("verify evidence")?;
    let final_view = Box::pin(engine.append_signed_op_with_retry(
        &cloud,
        &ws_id,
        gid,
        view,
        &b_secrets.signature_seed,
        &b_id,
        &Operation::AdmitDevice {
            kind: DeviceKind::Personal,
            key_bundle: c_kb,
            possession_digest: digest,
            machine_id: None,
            replaces: None,
        },
        Some(c_hash),
        Some(&ev),
    ))
    .await?;
    let recovered = recover_verified_epoch_history(&gid, &final_view, ep, &key)?;
    engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
    Box::pin(seal_and_install_custody_and_unlock(
        engine,
        &ws,
        &scope,
        &final_view,
        &c_secrets,
        &c_cred,
        dev.membership_id,
        &recovered,
    ))
    .await?;
    Ok((ws_id, genesis_hash))
}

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

async fn fetch_highest_mailbox_epoch(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &LedgerView,
    secrets: &NodeDeviceSecrets,
    cred_bytes: &[u8; 32],
    recip_dev_id: [u8; 32],
) -> PortResult<Option<(u32, Zeroizing<[u8; 32]>)>> {
    let cred_hex = Zeroizing::new(hex::encode(cred_bytes));
    let profile = ProtocolProfile::LODY_V1;
    for ep in (0..=view.inspect_state().epoch).rev() {
        let mut cursor: Option<String> = None;
        for _page in 0..32 {
            let reply = cloud
                .call_e2ee_endpoint(Ep::E2eeMailboxFetch {
                    workspace_id: ws.0.clone(),
                    credential: cred_hex.clone(),
                    epoch: ep,
                    cursor: cursor.clone(),
                    limit: 100,
                })
                .await?;
            for item in reply
                .as_array()
                .or_else(|| reply.get("items").and_then(serde_json::Value::as_array))
                .into_iter()
                .flatten()
            {
                let Some(frame) = item
                    .get("frameHex")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|s| hex::decode(s).ok())
                else {
                    continue;
                };
                let Ok(rt_info) = envelope_routing(&frame) else {
                    continue;
                };
                if rt_info.genesis != scope.group_id || rt_info.recipient_device_id != recip_dev_id
                {
                    continue;
                }
                if let (Some(pk), Some(p)) = (
                    view.historical_device_signing_key(&rt_info.sender_device_id),
                    view.epoch_history_packet(rt_info.epoch),
                ) && let Ok(k) = open_epoch_envelope(
                    &rt_info,
                    &profile,
                    pk,
                    &secrets.encryption_seed,
                    &p.commitment,
                    &frame,
                ) {
                    return Ok(Some((rt_info.epoch, k)));
                }
            }
            let Some(next) = reply
                .get("next")
                .unwrap_or(&serde_json::Value::Null)
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                break;
            };
            cursor = Some(next.to_string());
        }
    }
    Ok(None)
}

fn recover_verified_epoch_history(
    gid: &GroupId,
    view: &LedgerView,
    highest_ep: u32,
    epoch_key: &[u8; 32],
) -> PortResult<Vec<(u32, Zeroizing<[u8; 32]>)>> {
    let links = (0..=highest_ep)
        .map(|ep| {
            let pkt = view
                .epoch_history_packet(ep)
                .ok_forb(&format!("missing epoch packet {ep}"))?;
            let packet = (ep != 0)
                .then(|| {
                    pkt.packet
                        .as_slice()
                        .try_into()
                        .map_err(|_| forb("invalid epoch history packet len"))
                })
                .transpose()?;
            Ok(EpochHistoryLink {
                epoch: pkt.epoch,
                commitment: pkt.commitment,
                packet,
                base_epoch: pkt.base_epoch,
            })
        })
        .collect::<PortResult<Vec<_>>>()?;
    Ok(
        recover_epoch_history(gid, &links, Some(highest_ep), epoch_key)
            .err_forb("recover epoch")?
            .into_iter()
            .collect(),
    )
}

#[allow(clippy::too_many_arguments)]
async fn seal_and_install_custody_and_unlock(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &LedgerView,
    secrets: &NodeDeviceSecrets,
    cred_bytes: &[u8; 32],
    mid: MembershipId,
    recovered_epochs: &[(u32, Zeroizing<[u8; 32]>)],
) -> PortResult<()> {
    let rt_err = |e| map_runtime_err(&e);
    let member = view
        .inspect_state()
        .members
        .get(&mid)
        .cloned()
        .ok_forb("membership missing")?;
    let mut rng = OsCryptoRng;
    let dek = Zeroizing::new(random_bytes::<32>()?);
    let gid = &scope.group_id;
    let (ident, enc_dev) = custody::seal_device_secrets(
        &dek,
        gid,
        Personal,
        secrets,
        &ProtocolProfile::LODY_V1,
        &mut rng,
    )
    .map_err(rt_err)?;
    let did = &ident.device_id;
    let enc_cred =
        custody::seal_device_credential(&dek, gid, did, cred_bytes, &mut rng).map_err(rt_err)?;
    let key_id = custody::scoped_kek_key_id(DEFAULT_KEK_ID, scope);
    let kek_aad = loro_e2ee::custody_kek_aad(scope, did).map_err(rt_err)?;
    let wrapped_dek = engine
        .kek_adapter(ws, "lody-host-kek")
        .wrap_kek(&key_id, &kek_aad, &dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let installed_epochs = recovered_epochs
        .iter()
        .filter_map(|(ep, k)| {
            view.epoch_history_packet(*ep).map(|pkt| {
                custody::seal_installed_epoch(&dek, gid, did, *ep, &pkt.commitment, k, &mut rng)
                    .map_err(rt_err)
            })
        })
        .collect::<PortResult<Vec<_>>>()?;
    let container = CustodyContainer {
        version: 1,
        wiped: false,
        key_id,
        wrapped_dek,
        device_id: ident.device_id,
        member_id: mid,
        user_id: member.user_id,
        encrypted_device_blob: enc_dev,
        installed_epochs,
        encrypted_credential_blob: Some(enc_cred),
    };
    let ret = view
        .export_retained_state(None)
        .err_int("export retained ledger state")?;
    let ckpt = LedgerCheckpointPayload {
        genesis: ret.genesis,
        head: ret.head,
        length: ret.length,
        state_digest: ret.state_digest,
        retained_state_v7: ret.bytes,
    };
    let existing_rev = engine
        .store
        .load(scope)
        .await
        .err_int("store load")?
        .map(|s| s.rev);
    let _saved = engine
        .store
        .save_atomic(
            scope,
            existing_rev,
            &GroupLocalState {
                rev: existing_rev.map_or(1, |r| r.saturating_add(1)),
                upgrade_required: false,
                custody_blob: container.encode().map_err(rt_err)?,
                ledger_checkpoint_cbor: ckpt.encode().map_err(rt_err)?,
                member_id: Some(hex::encode(mid)),
                safety_flags: Default::default(),
            },
        )
        .await
        .err_int("store save")?;
    // New keys replace any prior runtime slot on this device, so it unlocks cleanly from the new store state.
    engine
        .workspaces
        .write()
        .retain(|id, slot| id != ws || !matches!(slot, WorkspaceE2eeSlot::Encrypted(_)));
    let rt =
        super::lifecycle::resolve_runtime_for_command(engine, ws, Some(scope.group_id)).await?;
    let guard = Box::pin(engine.unlock_runtime_with_at_rest_key(ws, &rt))
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))?;
    engine.finish_workspace_unlock_with_guard(ws, guard).await?;
    drop(engine.refresh_and_emit_status(ws).await?);
    Ok(())
}

pub(super) async fn try_install_custody_from_mailbox(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    scope: &CustodyScope,
    view: &LedgerView,
    secrets: &NodeDeviceSecrets,
    cred: &[u8; 32],
) -> PortResult<bool> {
    let id = secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .err_int("derive identity")?;
    let Some(dev) = view.inspect_state().devices.get(&id.device_id).cloned() else {
        return Ok(false);
    };
    let Some((ep, key)) =
        fetch_highest_mailbox_epoch(cloud, ws, scope, view, secrets, cred, id.device_id).await?
    else {
        return Ok(false);
    };
    let rec = recover_verified_epoch_history(&scope.group_id, view, ep, &key)?;
    Box::pin(seal_and_install_custody_and_unlock(
        engine,
        ws,
        scope,
        view,
        secrets,
        cred,
        dev.membership_id,
        &rec,
    ))
    .await?;
    Ok(true)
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

async fn resolve_vault_id_and_locator(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    service_locator: Option<&str>,
    missing_msg: &str,
) -> PortResult<(String, String, Option<PersistedVaultState>)> {
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vid = cloud_replacement_state(cloud)
        .await?
        .0
        .or_else(|| {
            persisted
                .as_ref()
                .filter(|s| !s.vault_id.is_empty())
                .map(|s| s.vault_id.clone())
        })
        .ok_nf(missing_msg)?;
    let loc = engine.resolve_locator(
        service_locator,
        persisted.as_ref().map(|s| s.locator.as_str()),
    )?;
    Ok((vid, loc, persisted))
}

async fn open_p_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    p: &E2eeRecoveryParams,
    override_vid: Option<&str>,
    missing_msg: &str,
) -> PortResult<(String, Option<PersistedVaultState>, VaultCredBundle)> {
    let (vid, loc, persisted) = match override_vid {
        Some(v) => (
            v.to_string(),
            engine.resolve_locator(p.service_locator.as_deref(), None)?,
            None,
        ),
        None => {
            resolve_vault_id_and_locator(engine, cloud, p.service_locator.as_deref(), missing_msg)
                .await?
        }
    };
    let file = decode_vault_file(p.file_base64.clone())?;
    let password = p.password.clone().map(Zeroizing::new);
    let (vault, prf) = if file.is_none()
        && password.is_none()
        && override_vid.is_none()
        && let Some(cached) = engine.refresh_cached_vault(cloud, &vid, Some(&loc)).await?
    {
        (cached, None)
    } else {
        let mut prf = None;
        let cred = if let Some(ref fb) = file {
            VaultUnlockCred::File(fb)
        } else if let Some(ref pw) = password {
            VaultUnlockCred::Password(pw)
        } else {
            let missing = inv("password or fileBase64 is required to open recovery vault");
            let verified = engine
                .assert_passkey_prf(&rp_id_from_locator(&loc)?, &[], missing)
                .await?
                .1;
            VaultUnlockCred::Passkey(prf.insert(verified))
        };
        (
            open_cloud_vault(cloud, &vid, &loc, &cred)
                .await
                .map_err(CloudVaultOpenError::into_s5_err)?,
            prf,
        )
    };
    *engine.cached_recovery_vault.lock().await = Some(vault.clone());
    Ok((
        loc,
        persisted,
        VaultCredBundle {
            vault_id: vault.vault_id().to_string(),
            vault,
            file,
            password,
            prf,
        },
    ))
}

async fn handle_vault_plan(engine: &LoroE2eeRuntimeEngine) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let exists = cloud_has_account_vault(&cloud).await?;
    let (cur_vault, replacing_vault) = cloud_replacement_state(&cloud).await?;
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = cur_vault.or_else(|| persisted.as_ref().map(|p| p.vault_id.clone()));

    let mut has_file = persisted.as_ref().is_some_and(|p| p.has_file);
    let mut has_password = persisted.as_ref().is_some_and(|p| p.has_password);
    let (mut passkey_count, mut passkey_unconfirmed) = (0i64, None);
    if exists && let Some(ref vid) = vault_id {
        let (pf, pp) = probe_cloud_vault_slots(&cloud, vid, !has_file, !has_password).await?;
        has_file |= pf;
        has_password |= pp;
        if let Some(cached) = engine.refresh_cached_vault(&cloud, vid, None).await? {
            passkey_count = cached.index().passkeys.len() as i64;
            passkey_unconfirmed = Some(false);
        } else {
            passkey_unconfirmed = Some(cloud_read_index(&cloud, vid).await?.is_some());
        }
    }

    let account_id = Result::ok(engine.current_account_id().await);
    let mut ws_candidates: BTreeMap<String, (String, Option<String>, Option<MembershipId>)> =
        list_account_e2ee_workspaces(&cloud, account_id.as_deref())
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.id, (r.name, r.genesis_hash, r.member_id_hint)))
            .collect();
    for (ws, mode) in engine.pins.snapshot() {
        if let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode {
            ws_candidates
                .entry(ws.0.clone())
                .or_insert((ws.0, Some(genesis_hash), None));
        }
    }
    let my_uid = account_id
        .as_deref()
        .and_then(super::encode_account_id_bytes);
    let mut workspaces = Vec::with_capacity(ws_candidates.len());
    for (ws_id, (name, genesis_hash, mid_hint)) in ws_candidates {
        let entry_opt = persisted.as_ref().and_then(|p| p.entries.get(&ws_id));
        let (covered, backed_up, backup_missing) = match (&vault_id, entry_opt) {
            (Some(vid), Some(e)) => {
                let live = exists && cloud_read_entry(&cloud, vid, &e.entry_id).await?.is_some();
                (true, live, Some(!live))
            }
            (None, Some(_)) => (true, false, Some(true)),
            _ if exists && vault_id.is_some() => {
                let active = engine
                    .fetch_workspace_recovery_active(
                        &cloud,
                        &ws_id,
                        genesis_hash.as_deref(),
                        mid_hint,
                        my_uid,
                    )
                    .await
                    == Some(true);
                (active, active, Some(!active))
            }
            _ => (false, false, Some(true)),
        };
        workspaces.push(E2eeRecoveryVaultWorkspaceStatus {
            workspace_id: ws_id,
            name,
            genesis_hash,
            covered,
            backed_up,
            backup_missing,
        });
    }
    let plan = E2eeRecoveryVaultPlan {
        has_vault: exists,
        replacing: replacing_vault.is_some(),
        has_password,
        has_file,
        passkey_count,
        passkey_unconfirmed,
        passkey_supported: Some(engine.host_bridge.passkey().is_some()),
        vault_id: vault_id.clone(),
        workspaces,
    };
    ok_res(|r| {
        r.vault_id = vault_id;
        r.vault_plan = Some(plan);
    })
}

async fn collect_unlocked_encrypted_workspaces(
    engine: &LoroE2eeRuntimeEngine,
    preferred_ws: Option<&str>,
) -> PortResult<Vec<WorkspaceId>> {
    let mut out = Vec::new();
    if let Some(ws_str) = preferred_ws {
        let ws = WorkspaceId(ws_str.to_string());
        if !engine.is_workspace_unlocked(&ws) {
            return Err(unauth(format!(
                "workspace '{}' must be unlocked for vaultSetup",
                ws.0
            )));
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
        return Err(inv(
            "at least one unlocked encrypted workspace is required for vaultSetup",
        ));
    }
    Ok(out)
}

async fn finalize_vault_backup(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    locator: &str,
    bundle: &VaultCredBundle,
    old_vid_to_finish: Option<&str>,
    target_ws: Vec<WorkspaceId>,
) -> PortResult<(WorkspaceId, Vec<String>)> {
    let cred = bundle
        .as_cred()
        .ok_inv("missing recovery vault credential")?;
    let vault_id = &bundle.vault_id;
    let revoke = old_vid_to_finish.is_some();
    let mut entries = BTreeMap::new();
    let mut backed_up = Vec::with_capacity(target_ws.len());
    for ws in &target_ws {
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) = engine.pinned_mode(ws) else {
            return Err(forb("missing encrypted workspace pin"));
        };
        let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash)?;
        let genesis_rec = resolve_genesis_record_bytes(cloud, ws, &genesis_hash).await?;
        let rt = engine.resolve_runtime_for_command(ws, None).await?;
        unlock_runtime_with_cred(&rt, vault_id, locator, &cred)
            .await
            .map_err(|e| engine.handle_runtime_err(ws, e))?;
        let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
            .await
            .map_err(|e| engine.handle_runtime_err(ws, e))?;
        if revoke {
            let member = rt
                .member_id()
                .await
                .ok_forb("missing workspace membership")?;
            Box::pin(engine.revoke_recovery_devices(
                cloud,
                ws,
                &rt,
                genesis.into_bytes(),
                member,
                RecoveryRevokeTarget::Keep(sealed.recovery_device_id),
            ))
            .await?;
        }
        entries.insert(
            ws.0.clone(),
            PersistedVaultEntry {
                entry_id: sealed.entry_id,
                genesis_hash,
            },
        );
        backed_up.push(ws.0.clone());
    }
    if let Some(old_vid) = old_vid_to_finish {
        cloud_finish_replacement(cloud, old_vid, vault_id).await?;
        drop(engine.refresh_cached_vault(cloud, vault_id, None).await?);
    }
    persist_vault_state(
        engine,
        PersistedVaultState {
            vault_id: vault_id.clone(),
            locator: locator.into(),
            has_password: bundle.password.is_some() || bundle.vault.index().password.is_some(),
            has_file: bundle.file.is_some() || bundle.vault.has_recovery_file(),
            entries,
        },
    )
    .await?;
    if revoke {
        for ws in &target_ws {
            drop(engine.refresh_and_emit_status(ws).await?);
        }
    }
    let first_ws = target_ws.first().cloned().ok_or_else(|| {
        lody_ports::PortError::new(
            lody_ports::PortErrorKind::Internal,
            "no target workspace for backup",
        )
    })?;
    Ok((first_ws, backed_up))
}

async fn run_vault_setup_or_replace(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
    is_replace: bool,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (cur_cloud, rep_cloud) = cloud_replacement_state(&cloud).await?;
    let old_vid = if is_replace {
        if rep_cloud.is_some() {
            return Err(conf("vault replacement already in progress"));
        }
        Some(cur_cloud.ok_nf("no existing account vault to replace")?)
    } else {
        if cloud_has_account_vault(&cloud).await? || cur_cloud.is_some() || rep_cloud.is_some() {
            return Err(conf("recovery vault already exists for account"));
        }
        None
    };
    let target_ws =
        collect_unlocked_encrypted_workspaces(engine, p.workspace_id.as_deref()).await?;
    let locator = engine.resolve_locator(p.service_locator.as_deref(), None)?;
    let pw_opt = p.new_password.or(p.password).map(Zeroizing::new);
    if let Some(s) = pw_opt.as_deref() {
        drop(
            normalize_recovery_password(s)
                .map_err(|_| inv("recovery password must be at least 12 characters"))?,
        );
    }
    let method = p.method.unwrap_or(if pw_opt.is_some() {
        E2eeRecoveryMethod::Password
    } else {
        E2eeRecoveryMethod::File
    });
    let lbl = p
        .passkey_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Passkey");
    let (spec, deferred_pw) = match method {
        E2eeRecoveryMethod::Passkey => {
            let rp_id = rp_id_from_locator(&locator)?;
            let uid = engine.current_account_id().await?;
            let (_cid, reg, prf) = engine.enroll_passkey_via_host_bridge(&rp_id, &uid).await?;
            (
                VaultCreateSpec::Passkey {
                    vault_id: hex::encode(random_bytes::<32>()?),
                    reg,
                    prf,
                    label: lbl.to_string(),
                },
                None,
            )
        }
        E2eeRecoveryMethod::Password => (
            VaultCreateSpec::Password(pw_opt.ok_inv("password is required for Password vault")?),
            None,
        ),
        E2eeRecoveryMethod::File => (VaultCreateSpec::File, pw_opt),
    };
    let mut bundle = create_and_upload_vault(&cloud, &locator, spec, old_vid.is_some(), |_| Ok(()))
        .await
        .map_err(CloudVaultOpenError::into_s5_err)?;
    if let Some(pw) = deferred_pw {
        vault_set_password_and_upload(&cloud, &mut bundle.vault, &pw)
            .await
            .map_err(CloudVaultOpenError::into_s5_err)?;
        bundle.password = Some(pw);
    }
    *engine.cached_recovery_vault.lock().await = Some(bundle.vault.clone());
    let (primary_ws, backed_up) = finalize_vault_backup(
        engine,
        &cloud,
        &locator,
        &bundle,
        old_vid.as_deref(),
        target_ws,
    )
    .await?;
    ok_res(|r| {
        if is_replace {
            r.replacement_outcome = Some("finished".into());
        } else {
            r.workspace_id = Some(primary_ws.0);
        }
        r.vault_id = Some(bundle.vault_id);
        r.file_name = bundle
            .file
            .as_ref()
            .map(|_| DEFAULT_RECOVERY_FILENAME.into());
        r.recovery_file_b64 = bundle.file.map(|b| BASE64_STANDARD.encode(&*b));
        r.backed_up_workspace_ids = Some(backed_up);
    })
}

async fn handle_vault_set_password(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let new_pw = Zeroizing::new(p.new_password.clone().ok_inv("newPassword required")?);
    if normalize_recovery_password(&new_pw).is_err() {
        return Err(inv("new recovery password must be at least 12 characters"));
    }
    let msg = "no existing recovery vault found for vaultSetPassword";
    let (loc, persisted, mut bundle) = open_p_vault(engine, &cloud, &p, None, msg).await?;
    vault_set_password_and_upload(&cloud, &mut bundle.vault, &new_pw)
        .await
        .map_err(CloudVaultOpenError::into_s5_err)?;
    record_persisted_vault(
        engine,
        persisted,
        Some(bundle.vault),
        &bundle.vault_id,
        &loc,
        None,
    )
    .await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(bundle.vault_id);
        r.summary = Some("password_updated".into());
    })
}

async fn handle_vault_save_file(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let msg = "no existing recovery vault found for vaultSaveFile";
    let (loc, persisted, mut bundle) = open_p_vault(engine, &cloud, &p, None, msg).await?;
    let file_cbor = create_and_upload_recovery_file(&cloud, &mut bundle.vault, |bytes| {
        open_recovery_file(bytes, &loc).err_int("re-open newly generated recovery file failed")?;
        Ok(())
    })
    .await
    .map_err(CloudVaultOpenError::into_s5_err)?;
    record_persisted_vault(
        engine,
        persisted,
        Some(bundle.vault),
        &bundle.vault_id,
        &loc,
        None,
    )
    .await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(bundle.vault_id);
        r.recovery_file_b64 = Some(BASE64_STANDARD.encode(file_cbor.as_slice()));
        r.file_name = Some(DEFAULT_RECOVERY_FILENAME.into());
    })
}

async fn handle_vault_restore(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let file = decode_vault_file(p.file_base64)?;
    let password = p.password.map(Zeroizing::new);
    let bundle = match file.as_ref().filter(|b| b.first() == Some(&b'{')) {
        Some(bytes) => {
            Some(std::str::from_utf8(bytes).map_err(|_| inv("invalid UTF-8 recovery bundle"))?)
        }
        None => p.bundle_json.as_deref(),
    };
    if let Some(bundle) = bundle {
        let pw = password
            .as_deref()
            .ok_inv("password is required for recovery bundle")?;
        let explicit_ws = p.workspace_id.map(WorkspaceId);
        let (ws_id, gh) = Box::pin(restore_workspace_from_v2_bundle(
            engine,
            explicit_ws.as_ref(),
            bundle,
            pw,
        ))
        .await?;
        return restore_ok(ws_id, gh, None, false);
    }
    let ws = recovery_workspace(p.workspace_id)?;
    engine.check_pin_isolation(&ws, true)?;
    let cloud = engine.require_cloud_rpc()?;
    let locator = engine.resolve_locator(p.service_locator.as_deref(), None)?;
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = if let Some(raw_bytes) = &file {
        open_recovery_file(raw_bytes, &locator)
            .err_forb("invalid recovery file or service locator mismatch")?
            .vault_id()
            .to_string()
    } else {
        cloud_replacement_state(&cloud)
            .await?
            .0
            .or_else(|| persisted.as_ref().map(|s| s.vault_id.clone()))
            .filter(|s| !s.is_empty())
            .ok_nf("no recovery vaultId available for restore")?
    };

    let genesis_hash = engine.resolve_encrypted_genesis_hash(&cloud, &ws).await?;
    let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash)?;
    let gid = genesis.into_bytes();
    let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
    unlock_rt_vault(
        engine,
        &ws,
        &rt,
        &vault_id,
        &locator,
        file.as_deref().map(Vec::as_slice),
        password.as_deref().map(String::as_str),
        None,
        &[],
    )
    .await?;
    let on_err = |e| engine.handle_runtime_err(&ws, e);
    let entry = rt
        .list_recovery_vault_entries()
        .await
        .map_err(on_err)?
        .into_iter()
        .find(|r| {
            !r.retired
                && r.genesis == genesis_hash
                && p.entry_id.as_ref().is_none_or(|id| id == &r.entry_id)
        })
        .ok_nf("no active recovery entry for workspace")?;
    let mut partial = false;
    let guard = if engine.has_installed_custody(gid).await? {
        let pkg = rt
            .open_group_from_recovery_vault(&entry.entry_id)
            .await
            .map_err(on_err)?;
        let (records, view) =
            fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws.0, gid).await?;
        let dev = decode_hex_32(&pkg.device_id, "recovery device")?;
        let tip = LedgerTip {
            head: decode_hex_32(&pkg.trust.head, "trust head")?,
            length: pkg.trust.length,
        };
        let r_ok = view.inspect_state().devices.get(&dev).is_some_and(|d| {
            d.kind == DeviceKind::Recovery && hex::encode(d.membership_id) == pkg.membership_id
        });
        if records.first() != Some(&pkg.trust.genesis_record)
            || !view.has_verified_tip(tip)
            || !r_ok
        {
            return Err(forb(
                "invalid recovery trust anchor or inactive recovery device",
            ));
        }
        Box::pin(engine.unlock_runtime_with_at_rest_key(&ws, &rt))
            .await
            .map_err(on_err)?
    } else {
        partial = engine
            .recover_group_checked(&ws, gid, &rt, &entry.entry_id, || {
                forb("recovered group mismatch")
            })
            .await?;
        PendingAtRestKeyGuard::noop()
    };
    engine
        .commit_pin_and_finish_unlock(&ws, genesis, guard)
        .await?;
    drop(engine.refresh_and_emit_status(&ws).await?);
    record_persisted_vault(
        engine,
        persisted,
        None,
        &vault_id,
        &locator,
        Some((&ws.0, entry.entry_id, genesis_hash.clone())),
    )
    .await?;
    restore_ok(ws.0, genesis_hash, Some(vault_id), partial)
}

fn recovery_workspace(id: Option<String>) -> PortResult<WorkspaceId> {
    id.filter(|id| !id.trim().is_empty())
        .map(WorkspaceId)
        .ok_inv("workspaceId is required for recovery")
}

fn decode_vault_file(encoded: Option<String>) -> PortResult<Option<Zeroizing<Vec<u8>>>> {
    encoded
        .map(|text| {
            BASE64_STANDARD
                .decode(Zeroizing::new(text).trim())
                .map(Zeroizing::new)
                .map_err(|_| inv("invalid recovery file encoding"))
        })
        .transpose()
}

#[allow(clippy::too_many_arguments)]
async fn unlock_rt_vault(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    rt: &loro_e2ee::E2eeRuntime,
    vault_id: &str,
    locator: &str,
    file: Option<&[u8]>,
    password: Option<&str>,
    rp_id_opt: Option<&str>,
    allow_ids: &[Vec<u8>],
) -> PortResult<()> {
    let prf;
    let cred = if let Some(bytes) = file {
        VaultUnlockCred::File(bytes)
    } else if let Some(pw) = password {
        VaultUnlockCred::Password(pw)
    } else {
        let rp_id = match rp_id_opt {
            Some(id) => id.to_string(),
            None => rp_id_from_locator(locator)?,
        };
        let missing = inv("password or fileBase64 is required to unlock recovery vault");
        prf = engine
            .assert_passkey_prf(&rp_id, allow_ids, missing)
            .await?
            .1;
        VaultUnlockCred::Passkey(&prf)
    };
    unlock_runtime_with_cred(rt, vault_id, locator, &cred)
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))
}

async fn handle_vault_continue_replacement(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (current_opt, replacing_opt) = cloud_replacement_state(&cloud).await?;
    let old_vid = current_opt.ok_nf("no active account vault during replacement")?;
    let new_vid = replacing_opt.ok_nf("no vault replacement in progress")?;
    let target_ws =
        collect_unlocked_encrypted_workspaces(engine, p.workspace_id.as_deref()).await?;
    let (locator, _, bundle) = open_p_vault(engine, &cloud, &p, Some(&new_vid), "").await?;
    let (_primary, backed_up) =
        finalize_vault_backup(engine, &cloud, &locator, &bundle, Some(&old_vid), target_ws).await?;
    ok_res(|r| {
        r.vault_id = Some(new_vid);
        r.backed_up_workspace_ids = Some(backed_up);
        r.replacement_outcome = Some("finished".into());
    })
}

async fn handle_vault_security_events(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let reply = fetch_account_security_events_raw(&cloud, p.cursor, p.limit).await?;
    let disabled = reply.get("disabled").and_then(Value::as_bool);
    let next = reply
        .get("nextCursor")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let events = parse_account_security_events(&reply)
        .into_iter()
        .filter_map(|(_id, kind_s, occurred_at)| {
            let kind = match kind_s.as_str() {
                "personal_device_recovered" => E2eeSecurityEventKind::PersonalDeviceRecovered,
                "vault_replacement_reserved" => E2eeSecurityEventKind::VaultReplacementReserved,
                "vault_replacement_finished" => E2eeSecurityEventKind::VaultReplacementFinished,
                _ => return None,
            };
            Some(E2eeSecurityEventSummary { kind, occurred_at })
        })
        .collect();
    ok_res(|r| {
        r.security_events = Some(events);
        r.security_events_disabled = disabled;
        r.summary = next;
    })
}

/// Rotate the selected membership's R inside the existing account vault.
async fn handle_single_workspace_r_replace(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let ws = recovery_workspace(p.workspace_id)?;
    if !engine.is_workspace_unlocked(&ws) {
        return Err(unauth("workspace must be unlocked for vaultReplace"));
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
    let scope = rt.scope().await.ok_forb("missing workspace scope")?;
    let genesis_hash = hex::encode(scope.group_id);
    let mid_hex = hex::encode(
        rt.member_id()
            .await
            .ok_forb("missing workspace membership")?,
    );
    let record = resolve_genesis_record_bytes(&cloud, &ws, &genesis_hash).await?;
    let file = decode_vault_file(p.file_base64)?;
    let pw = p.password.map(Zeroizing::new);
    unlock_rt_vault(
        engine,
        &ws,
        &rt,
        &vault_id,
        &locator,
        file.as_deref().map(Vec::as_slice),
        pw.as_deref().map(String::as_str),
        None,
        &[],
    )
    .await?;
    let on_err = |e| engine.handle_runtime_err(&ws, e);
    let prev = rt
        .list_recovery_vault_entries()
        .await
        .map_err(on_err)?
        .into_iter()
        .find(|r| !r.retired && r.genesis == genesis_hash && r.membership_id == mid_hex)
        .ok_nf("missing active recovery entry")?;
    let generation = prev
        .generation
        .checked_add(1)
        .ok_or_else(|| conf("exhausted generation"))?;
    let prior_id = decode_hex_32(
        &rt.open_group_from_recovery_vault(&prev.entry_id)
            .await
            .map_err(on_err)?
            .device_id,
        "recovery device",
    )?;
    let sealed = Box::pin(rt.replace_group_in_recovery_vault(&record, generation))
        .await
        .map_err(on_err)?;
    if sealed.revoked_prior_recovery_device_id != Some(prior_id) {
        return Err(conf("prior recovery device revocation unconfirmed"));
    }
    record_persisted_vault(
        engine,
        persisted,
        None,
        &vault_id,
        &locator,
        Some((&ws.0, sealed.entry_id, genesis_hash)),
    )
    .await?;
    drop(engine.refresh_and_emit_status(&ws).await?);
    ok_res(|r| {
        r.workspace_id = Some(ws.0.clone());
        r.vault_id = Some(vault_id);
        r.backed_up_workspace_ids = Some(vec![ws.0]);
        r.replacement_outcome = Some("replaced".into());
    })
}

async fn handle_vault_remove_slot(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (loc, persisted, mut bundle) = open_p_vault(
        engine,
        &cloud,
        &p,
        None,
        "no existing recovery vault found for slot removal",
    )
    .await?;
    let is_pw = matches!(p.operation, E2eeRecoveryOperation::VaultRemovePassword);
    let pk_eid = if is_pw {
        None
    } else {
        let raw_id = p
            .entry_id
            .as_deref()
            .ok_inv("entryId is required for passkey removal")?;
        Some(
            if bundle
                .vault
                .index()
                .passkeys
                .iter()
                .any(|pk| pk.entry_id == raw_id)
            {
                raw_id.to_string()
            } else {
                passkey_entry_id(&bundle.vault_id, raw_id).map_err(map_vault_err)?
            },
        )
    };
    drop(
        vault_remove_slot_and_cas(&cloud, &mut bundle.vault, pk_eid.as_deref())
            .await
            .map_err(CloudVaultOpenError::into_s5_err)?,
    );
    record_persisted_vault(
        engine,
        persisted,
        Some(bundle.vault),
        &bundle.vault_id,
        &loc,
        None,
    )
    .await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(bundle.vault_id);
    })
}

async fn handle_vault_list_passkeys(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    if !cloud_has_account_vault(&cloud).await? {
        return ok_res(|r| {
            r.passkeys = Some(Vec::new());
            r.pending_passkey_removals = Some(Vec::new());
        });
    }
    let (_, _, bundle) = open_p_vault(engine, &cloud, &p, None, "missing recovery vaultId").await?;
    let passkeys = bundle
        .vault
        .index()
        .passkeys
        .iter()
        .map(|pk| E2eeRecoveryPasskeySummary {
            entry_id: pk.entry_id.clone(),
            label: pk.label.clone(),
        })
        .collect();
    ok_res(|r| {
        r.vault_id = Some(bundle.vault_id);
        r.passkeys = Some(passkeys);
        r.pending_passkey_removals = Some(Vec::new());
    })
}

async fn handle_vault_add_passkey(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let msg = "no existing recovery vault found for vaultAddPasskey";
    let (loc, _, mut bundle) = open_p_vault(engine, &cloud, &p, None, msg).await?;
    let label = p.passkey_label.as_deref().unwrap_or("Passkey");
    let rp_id = rp_id_from_locator(&loc)?;
    let user_id = engine.current_account_id().await?;
    let (_cid, reg, prf) = engine
        .enroll_passkey_via_host_bridge(&rp_id, &user_id)
        .await?;
    vault_add_passkey_and_upload(&cloud, &mut bundle.vault, &reg, &prf, label)
        .await
        .map_err(CloudVaultOpenError::into_s5_err)?;
    *engine.cached_recovery_vault.lock().await = Some(bundle.vault);
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(bundle.vault_id);
    })
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
