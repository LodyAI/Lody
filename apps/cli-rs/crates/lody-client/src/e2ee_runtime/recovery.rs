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
use crate::e2ee_endpoints::E2eeConvexEndpoint as Ep;
use crate::host_bridge::{PasskeyAssertionOutcome, PasskeyRegistrationOutcome};
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use NodeDeviceKind::Personal;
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
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::{RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto};
use loro_e2ee::loro_e2ee_core::{
    GroupId, ProtocolProfile,
    kdf::Argon2idParams,
    protocol::epoch::EpochHistoryLink,
    protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets},
    protocol::epoch::envelope::{envelope_routing, open_epoch_envelope},
    protocol::epoch::history::{commit_epoch_key, recover_epoch_history},
    protocol::ledger::evidence::{
        DeviceEvidenceFields, sign_device_evidence_with_rnd, verify_device_evidence,
    },
    protocol::ledger::{
        DeviceKind, KeyBundle, LedgerTip, LedgerView, MembershipId, Operation, RecordBody, Role,
        decode_record, hash_record_bytes, sign_ordinary_record_with_rng,
    },
    protocol::pairing::parse_pairing_string,
    protocol::vault::{
        IndexUpdate, MAX_VAULT_PASSWORD_GENERATIONS, RecoveryVault, VaultCiphertext, VaultError,
        VerifiedPasskeyPrf, VerifiedPasskeyRegistration, normalize_recovery_password,
        open_recovery_file, passkey_entry_id, password_wrap_entry_id, verify_passkey_prf,
        verify_passkey_registration,
    },
};
use loro_e2ee::{
    CustodyContainer, CustodyScope, GroupLocalState, KekCustody as _, LedgerCheckpointPayload,
    RotationKind, RuntimeError, SealedRecoveryEntry, custody,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

const RECOVERY_PBKDF2_ITERATIONS: u32 = 210_000;

fn rp_id_from_locator(locator: &str) -> PortResult<String> {
    url::Url::parse(locator)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .map(|h| h.trim_matches(|c| c == '[' || c == ']').to_string())
        .filter(|h| !h.is_empty())
        .ok_inv("cannot derive passkey rpId from recovery service locator")
}

fn custody_scope(engine: &LoroE2eeRuntimeEngine, group_id: GroupId) -> CustodyScope {
    let server_id = engine
        .control_backend
        .profile()
        .server_id
        .as_str()
        .to_string();
    CustodyScope {
        server_id,
        group_id,
    }
}

trait OptPortExt<T> {
    fn ok_inv(self, msg: &str) -> PortResult<T>;
    fn ok_forb(self, msg: &str) -> PortResult<T>;
    fn ok_nf(self, msg: &str) -> PortResult<T>;
}

impl<T> OptPortExt<T> for Option<T> {
    fn ok_inv(self, msg: &str) -> PortResult<T> {
        self.ok_or_else(|| inv(msg))
    }
    fn ok_forb(self, msg: &str) -> PortResult<T> {
        self.ok_or_else(|| forb(msg))
    }
    fn ok_nf(self, msg: &str) -> PortResult<T> {
        self.ok_or_else(|| nf(msg))
    }
}

trait ResPortExt<T> {
    fn err_inv(self, prefix: &str) -> PortResult<T>;
    fn err_forb(self, prefix: &str) -> PortResult<T>;
    fn err_int(self, prefix: &str) -> PortResult<T>;
}

impl<T, E: std::fmt::Display> ResPortExt<T> for Result<T, E> {
    fn err_inv(self, p: &str) -> PortResult<T> {
        self.map_err(|e| inv(format!("{p}: {e}")))
    }
    fn err_forb(self, p: &str) -> PortResult<T> {
        self.map_err(|e| forb(format!("{p}: {e}")))
    }
    fn err_int(self, p: &str) -> PortResult<T> {
        self.map_err(|e| int_e(format!("{p}: {e}")))
    }
}

fn res_ok<T, E>(r: Result<T, E>) -> Option<T> {
    r.ok()
}
fn inv(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, m)
}
fn forb(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Forbidden, m)
}
fn nf(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::NotFound, m)
}
fn conf(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Conflict, m)
}
fn unauth(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unauthorized, m)
}
fn unavail(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unavailable, m)
}
fn int_e(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Internal, m)
}

fn resolve_locator(
    engine: &LoroE2eeRuntimeEngine,
    explicit: Option<&str>,
    fallback: Option<&str>,
) -> PortResult<String> {
    let pick = |s: Option<&str>| {
        s.map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned)
    };
    let profile = engine.control_backend.profile();
    let locator = pick(explicit)
        .or_else(|| pick(fallback))
        .unwrap_or_else(|| profile.recovery_service_locator());
    profile.verify_recovery_vault_locator(&locator)?;
    Ok(locator)
}

async fn resolve_encrypted_genesis_hash(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
) -> PortResult<String> {
    match engine.pinned_mode(ws) {
        Some(WorkspaceSecurityMode::Plaintext) => Err(forb(
            "cannot access encrypted recovery on plaintext workspace",
        )),
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => Ok(genesis_hash),
        _ => {
            let desc = cloud
                .call_e2ee_endpoint(Ep::E2eeWorkspacesDescribe {
                    workspace_id: ws.0.clone(),
                })
                .await?;
            let gh = require_str(&desc, "genesisHash")?.to_owned();
            let mode = WorkspaceSecurityMode::Encrypted {
                genesis_hash: gh.clone(),
            };
            VerifiedPinProof::from_backend_workspace_describe(ws.clone(), &mode, &desc)?;
            Ok(gh)
        }
    }
}

fn decode_vault_ct(val: Value, label: &str) -> PortResult<Option<VaultCiphertext>> {
    if val.is_null() {
        return Ok(None);
    }
    let dto: RecoveryVaultCiphertextDto =
        serde_json::from_value(val).map_err(|e| unavail(format!("decode {label}: {e}")))?;
    dto.to_core()
        .map(Some)
        .map_err(|e| forb(format!("invalid vault ciphertext: {e}")))
}

async fn load_password_slots(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
) -> PortResult<Vec<Option<VaultCiphertext>>> {
    let mut owned = Vec::with_capacity(MAX_VAULT_PASSWORD_GENERATIONS as usize);
    for g in 0..MAX_VAULT_PASSWORD_GENERATIONS {
        let eid = password_wrap_entry_id(vault_id, g).map_err(map_vault_err)?;
        owned.push(cloud_read_entry(cloud, vault_id, &eid).await?);
    }
    Ok(owned)
}

async fn assert_passkey_prf(
    engine: &LoroE2eeRuntimeEngine,
    rp_id: &str,
    allow_ids: &[Vec<u8>],
    missing_err: PortError,
) -> PortResult<(String, VerifiedPasskeyPrf)> {
    let pk = engine.host_bridge.passkey().ok_or(missing_err)?;
    let assertion = pk
        .get_assertion_typed(&random_bytes::<32>()?, rp_id, allow_ids)
        .await?;
    validate_typed_assertion(&assertion)
}

async fn has_installed_custody(engine: &LoroE2eeRuntimeEngine, gid: GroupId) -> PortResult<bool> {
    let st = engine
        .store
        .load(&custody_scope(engine, gid))
        .await
        .err_int("store load")?;
    Ok(st.is_some_and(|s| !s.custody_blob.is_empty()))
}

async fn refresh_cached_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    locator_opt: Option<&str>,
) -> PortResult<Option<RecoveryVault>> {
    let cached_opt = engine
        .cached_recovery_vault
        .lock()
        .await
        .clone()
        .filter(|v| v.vault_id() == vault_id && locator_opt.is_none_or(|l| v.locator() == l));
    let Some(mut cached) = cached_opt else {
        return Ok(None);
    };
    if let Some(idx_ct) = cloud_read_index(cloud, vault_id).await? {
        cached.refresh_index(&idx_ct).map_err(map_vault_err)?;
        *engine.cached_recovery_vault.lock().await = Some(cached.clone());
    }
    Ok(Some(cached))
}

async fn open_vault_with_cred_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    locator: &str,
    file_bytes: Option<&[u8]>,
    password: Option<&str>,
    use_cache: bool,
) -> PortResult<(RecoveryVault, Option<VerifiedPasskeyPrf>)> {
    if let Some(fb) = file_bytes {
        let entry = cloud_read_entry(cloud, vault_id, vault_id)
            .await?
            .ok_nf("file slot not found")?;
        let idx = cloud_read_index(cloud, vault_id).await?;
        return Ok((
            RecoveryVault::open_with_file(fb, locator, &entry, idx.as_ref(), None)
                .map_err(map_vault_err)?,
            None,
        ));
    }
    if let Some(pw) = password {
        let idx = cloud_read_index(cloud, vault_id)
            .await?
            .ok_nf("recovery vault index not found")?;
        let owned = load_password_slots(cloud, vault_id).await?;
        let refs: Vec<Option<&VaultCiphertext>> = owned.iter().map(|o| o.as_ref()).collect();
        let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
        let v =
            RecoveryVault::open_with_password(vault_id, locator, pw, &refs, &idx, None, has_file)
                .map_err(map_vault_err)?;
        return Ok((v, None));
    }
    if use_cache
        && let Some(cached) = refresh_cached_vault(engine, cloud, vault_id, Some(locator)).await?
    {
        return Ok((cached, None));
    }
    let missing = inv("password or fileBase64 is required to open recovery vault");
    let rp_id = rp_id_from_locator(locator)?;
    let (cred_id, verified) = assert_passkey_prf(engine, &rp_id, &[], missing).await?;
    let eid = passkey_entry_id(vault_id, &cred_id).map_err(map_vault_err)?;
    let wrap = cloud_read_entry(cloud, vault_id, &eid)
        .await?
        .ok_nf("passkey PRF wrap slot missing")?;
    let idx = cloud_read_index(cloud, vault_id).await?;
    let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
    let v = RecoveryVault::open_with_passkey(
        vault_id,
        locator,
        &verified,
        &wrap,
        idx.as_ref(),
        None,
        has_file,
    )
    .map_err(map_vault_err)?;
    Ok((v, Some(verified)))
}

fn default_rp_id(engine: &LoroE2eeRuntimeEngine) -> PortResult<String> {
    rp_id_from_locator(&engine.control_backend.profile().recovery_service_locator())
}

fn ok_res(f: impl FnOnce(&mut E2eeRecoveryResult)) -> PortResult<Value> {
    let mut r = E2eeRecoveryResult {
        ok: true,
        ..Default::default()
    };
    f(&mut r);
    encode_s5("e2eeRecovery", r)
}

#[allow(clippy::too_many_arguments)]
async fn append_signed_op_with_retry(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws_id: &str,
    gid: GroupId,
    mut view: LedgerView,
    signing_seed: &[u8; 32],
    signer_id: &[u8; 32],
    op: &Operation,
    cred_hash: Option<[u8; 32]>,
    evidence: Option<&[u8]>,
) -> PortResult<LedgerView> {
    let profile = ProtocolProfile::LODY_V1;
    let (cred_hex, ev_hex) = (cred_hash.map(hex::encode), evidence.map(hex::encode));
    for attempt in 0..3u8 {
        let mut rng = OsCryptoRng;
        let (rec_cbor, rec_hash) = sign_ordinary_record_with_rng(
            signing_seed,
            signer_id,
            &view.head(),
            op,
            &mut rng,
            &profile,
        )
        .err_int("sign record")?;
        let tip = LedgerTip {
            head: rec_hash,
            length: view.length() + 1,
        };
        let next_view = view
            .extend_ledger(&[&rec_cbor], tip)
            .err_forb("extend ledger")?;
        let ep = Ep::E2eeWorkspacesAppendRecord {
            workspace_id: ws_id.into(),
            request_id: hex::encode(rec_hash),
            record_hex: hex::encode(&rec_cbor),
            credential_hash: cred_hex.clone(),
            machine_pairing_session_id: None,
            evidence_hex: ev_hex.clone(),
        };
        match cloud.call_e2ee_endpoint(ep).await {
            Ok(_) => return Ok(next_view),
            Err(e) if attempt < 2 && e.kind == PortErrorKind::Conflict => {
                view = fetch_and_verify_ledger_from_cloud(engine, cloud, ws_id, gid)
                    .await?
                    .1;
            }
            Err(e) => return Err(e),
        }
    }
    Err(conf("ledger append conflict retries exhausted"))
}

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
    forb(format!("recovery vault: {err}"))
}

fn parse_explicit_passkey_fields(
    cred_id: &str,
    user_verified_opt: Option<bool>,
    prf_b64: &str,
) -> PortResult<(String, bool, Zeroizing<Vec<u8>>)> {
    let uv = user_verified_opt.ok_inv("passkey.userVerified must be explicitly provided")?;
    let bytes = Zeroizing::new(BASE64_STANDARD.decode(prf_b64).err_inv("prfFirstB64")?);
    Ok((cred_id.to_string(), uv, bytes))
}

fn check_passkey_flags(cred: &[u8], uv: bool, prf_on: bool, kind: &str) -> PortResult<String> {
    if cred.is_empty() {
        return Err(inv(format!("passkey {kind} returned empty credential_id")));
    }
    if !uv {
        return Err(forb(format!(
            "passkey {kind} failed user verification (uv=false)"
        )));
    }
    if !prf_on {
        return Err(PortError::capability_unavailable(
            "passkey PRF extension is not enabled",
        ));
    }
    Ok(URL_SAFE_NO_PAD.encode(cred))
}

type TypedPasskeyReg = (String, bool, Option<Zeroizing<[u8; 32]>>);

fn validate_typed_registration(reg: &PasskeyRegistrationOutcome) -> PortResult<TypedPasskeyReg> {
    let cred_id = check_passkey_flags(
        &reg.credential_id,
        reg.user_verified,
        reg.prf_enabled,
        "registration",
    )?;
    Ok((cred_id, reg.prf_enabled, reg.prf_output.map(Zeroizing::new)))
}

fn validate_typed_assertion(
    a: &PasskeyAssertionOutcome,
) -> PortResult<(String, VerifiedPasskeyPrf)> {
    let cred_id = check_passkey_flags(
        &a.credential_id,
        a.user_verified,
        a.prf_enabled,
        "assertion",
    )?;
    let prf = Zeroizing::new(
        a.prf_output
            .ok_forb("passkey assertion missing PRF output")?,
    );
    let verified = verify_passkey_prf(&cred_id, a.user_verified, Some(prf.as_slice()))
        .err_forb("verify_passkey_prf")?;
    Ok((cred_id, verified))
}

async fn enroll_passkey_via_host_bridge(
    engine: &LoroE2eeRuntimeEngine,
    rp_id: &str,
    user_id: &str,
) -> PortResult<(String, VerifiedPasskeyRegistration, VerifiedPasskeyPrf)> {
    let cap = || PortError::capability_unavailable("passkey bridge required");
    let pk = engine.host_bridge.passkey().ok_or_else(cap)?;
    let challenge = random_bytes::<32>()?;
    let out = pk
        .create_credential_typed(&challenge, rp_id, user_id)
        .await?;
    let (cred_id, prf_on, reg_prf) = validate_typed_registration(&out)?;
    let reg = verify_passkey_registration(&cred_id, prf_on).err_forb("passkey reg")?;
    let prf = if let Some(b) = reg_prf {
        verify_passkey_prf(&cred_id, out.user_verified, Some(b.as_slice()))
            .err_forb("passkey prf")?
    } else {
        let a = pk
            .get_assertion_typed(&challenge, rp_id, &[out.credential_id])
            .await?;
        validate_typed_assertion(&a)?.1
    };
    Ok((cred_id, reg, prf))
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn handle_vault_create(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let locator = resolve_locator(self, optional_str(payload, "locator"), None)?;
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
                Ok(
                    json!({ "workspaceId": ws.0, "vaultId": vid, "kind": "password", "locator": locator, "state": state }),
                )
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
        let locator = resolve_locator(self, optional_str(payload, "locator"), None)?;
        let rt = self.resolve_runtime_for_command(ws, None).await?;
        let on_err = |e| self.handle_runtime_err(ws, e);
        if let Some(pk) = payload.get("passkey")
            && let Some(prf_b64) = optional_str(pk, "prfFirstB64")
        {
            let uv = pk.get("userVerified").and_then(Value::as_bool);
            let (cid, uv, prf) =
                parse_explicit_passkey_fields(require_str(pk, "credentialId")?, uv, prf_b64)?;
            let v = verify_passkey_prf(&cid, uv, Some(prf.as_slice())).err_forb("prf")?;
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
            let rp_opt = pk
                .and_then(|v| optional_str(v, "rpId"))
                .or_else(|| optional_str(payload, "rpId"));
            let cid = pk.and_then(|v| optional_str(v, "credentialId"));
            let allow: Vec<Vec<u8>> = cid
                .map(|c| URL_SAFE_NO_PAD.decode(c).err_inv("credentialId"))
                .transpose()?
                .into_iter()
                .collect();
            let rp_id = rp_opt
                .map(str::to_string)
                .map_or_else(|| default_rp_id(self), Ok)?;
            unlock_rt_vault(self, ws, &rt, vault_id, &locator, file, pw, &rp_id, &allow).await?;
        }
        let sealed_opt = if payload
            .get("sealGroup")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            let rec = BASE64_STANDARD
                .decode(require_str(payload, "genesisRecordB64")?)
                .err_inv("genesisRecordB64")?;
            Some(
                Box::pin(rt.seal_group_to_recovery_vault(&rec))
                    .await
                    .map_err(on_err)?,
            )
        } else {
            None
        };
        let sealed_entry = sealed_opt.as_ref().map(sealed_recovery_entry_json);
        let sealed_entry_id = sealed_opt.map(|sealed| sealed.entry_id);
        let recovered = if let Some(entry_id) = optional_str(payload, "recoverEntryId") {
            let rpt = Box::pin(rt.recover_group_from_vault(entry_id))
                .await
                .map_err(on_err)?;
            let gh = GenesisHash::from_bytes(rpt.group_id);
            self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), gh))?;
            self.finish_workspace_unlock(ws).await?;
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
        let opened_package = if let Some(entry_id) = optional_str(payload, "openEntryId") {
            let pkg = rt
                .open_group_from_recovery_vault(entry_id)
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
            "sealedEntryId": sealed_entry_id, "sealedEntry": sealed_entry,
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
                let (cred_id, reg, prf) = if let Some(prf_b64) =
                    optional_str(payload, "prfFirstB64")
                {
                    let cred = require_str(payload, "credentialId")?;
                    let prf_on = payload
                        .get("prfEnabled")
                        .and_then(Value::as_bool)
                        .ok_inv("passkey prfEnabled required")?;
                    let uv = payload.get("userVerified").and_then(Value::as_bool);
                    let (cred_id, uv, prf_raw) = parse_explicit_passkey_fields(cred, uv, prf_b64)?;
                    let reg =
                        verify_passkey_registration(&cred_id, prf_on).err_forb("passkey reg")?;
                    let prf = verify_passkey_prf(&cred_id, uv, Some(prf_raw.as_slice()))
                        .err_forb("prf")?;
                    (cred_id, reg, prf)
                } else {
                    let rp_id = optional_str(payload, "rpId")
                        .map(ToOwned::to_owned)
                        .map_or_else(|| default_rp_id(self), Ok)?;
                    let uid = match optional_str(payload, "userId") {
                        Some(id) => id.to_string(),
                        None => self.current_account_id().await?,
                    };
                    enroll_passkey_via_host_bridge(self, &rp_id, &uid).await?
                };
                rt.add_recovery_passkey(&reg, &prf, label)
                    .await
                    .map_err(on_err)?;
                resp["credentialId"] = json!(cred_id);
            }
            "workspace_entry" | "workspace_entry_replace" => {
                let rec = BASE64_STANDARD
                    .decode(require_str(payload, "genesisRecordB64")?)
                    .err_inv("genesisRecordB64")?;
                let sealed = if kind == "workspace_entry" {
                    Box::pin(rt.seal_group_to_recovery_vault(&rec))
                        .await
                        .map_err(on_err)?
                } else {
                    let generation = payload
                        .get("generation")
                        .and_then(Value::as_u64)
                        .ok_inv("generation is required")?;
                    Box::pin(rt.replace_group_in_recovery_vault(&rec, generation))
                        .await
                        .map_err(on_err)?
                };
                resp["entryId"] = json!(sealed.entry_id);
                resp["sealedEntry"] = sealed_recovery_entry_json(&sealed);
            }
            other => return Err(inv(format!("unsupported vault_add_slot kind '{other}'"))),
        }
        resp["state"] = self.refresh_and_emit_status(ws).await?;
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

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    type HmacSha256 = hmac::Hmac<sha2::Sha256>;
    let hmac = |msg: &[u8]| {
        let mut m = <HmacSha256 as HmacKeyInit>::new_from_slice(password)
            .unwrap_or_else(|_| unreachable!("HMAC key"));
        m.update(msg);
        m.finalize().into_bytes()
    };
    let mut blk = salt.to_vec();
    blk.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac(&blk);
    let mut t = u;
    for _ in 1..iterations {
        u = hmac(&u);
        t.iter_mut().zip(u.iter()).for_each(|(d, s)| *d ^= *s);
    }
    t.into()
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
    ws_id: &str,
    gh: &str,
    dev_id: &str,
    payload: &Value,
    password: Option<&str>,
) -> PortResult<(String, String)> {
    let pw = password
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()))
        .unwrap_or_else(|| Zeroizing::new(hex::encode(random_bytes::<16>().unwrap_or([0u8; 16]))));
    let (salt, iv) = (random_bytes::<16>()?, random_bytes::<12>()?);
    let key = Zeroizing::new(pbkdf2_hmac_sha256(
        pw.as_bytes(),
        &salt,
        RECOVERY_PBKDF2_ITERATIONS,
    ));
    let aad = recovery_bundle_aad(ws_id, gh, dev_id);
    let pt = Zeroizing::new(serde_json::to_vec(payload).err_int("serialize recovery payload")?);
    let aead = aes_gcm::aead::Payload {
        msg: &pt,
        aad: &aad,
    };
    let ct = Aes256Gcm::new(key.as_ref().into())
        .encrypt(Nonce::from_slice(&iv), aead)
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

async fn pin_and_finish_unlock(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    genesis: GenesisHash,
) -> PortResult<()> {
    engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
    engine.finish_workspace_unlock(ws).await?;
    drop(engine.refresh_and_emit_status(ws).await?);
    Ok(())
}

pub(super) fn open_recovery_bundle_json(bundle_json: &str, password: &str) -> PortResult<Value> {
    let bad = || inv("e2ee_invalid_recovery_bundle");
    let raw: Value = serde_json::from_str(bundle_json).map_err(|_| bad())?;
    let ws_id = raw["workspaceId"].as_str().ok_or_else(bad)?;
    let gh = raw["genesisHash"].as_str().ok_or_else(bad)?;
    let dev_id = raw["deviceId"].as_str().ok_or_else(bad)?;
    if raw["v"].as_u64() != Some(2) {
        return Err(inv("e2ee_unsupported_recovery_bundle_version"));
    }
    let kdf = raw["kdf"].as_object().ok_or_else(bad)?;
    let cph = raw["cipher"].as_object().ok_or_else(bad)?;
    let def_it = u64::from(RECOVERY_PBKDF2_ITERATIONS);
    let iterations = u32::try_from(
        kdf.get("iterations")
            .and_then(Value::as_u64)
            .unwrap_or(def_it),
    )
    .map_err(|_| bad())?;
    if iterations < 100_000 {
        return Err(inv("e2ee_recovery_weak_kdf"));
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
    let key = Zeroizing::new(pbkdf2_hmac_sha256(
        password.trim().as_bytes(),
        &salt,
        iterations,
    ));
    let aad = recovery_bundle_aad(ws_id, gh, dev_id);
    let pt = Aes256Gcm::new(key.as_ref().into()).decrypt(
        Nonce::from_slice(&iv),
        aes_gcm::aead::Payload {
            msg: &ct,
            aad: &aad,
        },
    );
    let plain = Zeroizing::new(pt.map_err(|_| forb("e2ee_recovery_decrypt_failed"))?);
    serde_json::from_slice(&plain).map_err(|_| bad())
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
        E2eeRecoveryOperation::VaultContinueReplacement => {
            Box::pin(handle_vault_continue_replacement(engine, p)).await
        }
        E2eeRecoveryOperation::VaultAbandonReplacement => {
            Box::pin(handle_vault_abandon_replacement(engine, p)).await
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
            v["position"].as_u64()?,
            decode_hex_32(v["head"].as_str()?, "head").ok()?,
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
        if t.len() >= p.len() && t[..p.len()].eq_ignore_ascii_case(p) {
            if !p.ends_with('?') {
                return t[p.len()..].trim().to_string();
            }
            if let Some(c) = t[p.len()..]
                .split('&')
                .find_map(|s| s.strip_prefix("code="))
            {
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
            let gh = resolve_encrypted_genesis_hash(engine, &cloud, &ws).await?;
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
            if !has_installed_custody(engine, gid).await? && pos > 0 {
                let fut = rt.sync_ledger_from_trusted_checkpoint(pos, head_hash, state_digest);
                drop(
                    Box::pin(fut)
                        .await
                        .map_err(|e| engine.handle_runtime_err(&ws, e))?,
                );
            } else {
                drop(engine.handle_sync_ledger(&ws, &json!({})).await?);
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
    let custody = engine.unseal_workspace_custody(&ws).await?;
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

async fn handle_verify(p: E2eeRecoveryParams) -> PortResult<Value> {
    let bundle = p.bundle_json.ok_inv("bundleJson is required")?;
    let pw = p.password.ok_inv("password is required")?;
    let opened = open_recovery_bundle_json(&bundle, &pw)?;
    ok_res(|r| {
        r.workspace_id = opened["workspaceId"].as_str().map(ToOwned::to_owned);
        r.genesis_hash = opened["genesisHash"].as_str().map(ToOwned::to_owned);
        r.summary = Some("verified".to_string());
    })
}

async fn handle_restore(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let bundle = p.bundle_json.ok_inv("bundleJson is required")?;
    let pw = p.password.ok_inv("password is required")?;
    let explicit_ws = p
        .workspace_id
        .as_deref()
        .map(|s| WorkspaceId(s.to_string()));
    let (ws_id, gh) = Box::pin(restore_workspace_from_v2_bundle(
        engine,
        explicit_ws.as_ref(),
        &bundle,
        &pw,
    ))
    .await?;
    ok_res(|r| {
        r.workspace_id = Some(ws_id.clone());
        r.genesis_hash = Some(gh);
        r.restored_workspace_ids = Some(vec![ws_id]);
    })
}

fn build_unlock_cred<'a>(
    file: Option<&'a [u8]>,
    prf: Option<&'a VerifiedPasskeyPrf>,
    pw: Option<&'a str>,
) -> VaultUnlockCred<'a> {
    if let Some(fb) = file {
        VaultUnlockCred::File(fb)
    } else if let Some(pk) = prf {
        VaultUnlockCred::Passkey(pk)
    } else {
        VaultUnlockCred::Password(pw.unwrap_or_default())
    }
}

type ProvisionedVault = (
    String,
    Option<Zeroizing<Vec<u8>>>,
    Option<VerifiedPasskeyPrf>,
);

async fn cloud_put_and_optional_cas(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vid: &str,
    ct: &VaultCiphertext,
    idx_opt: Option<&IndexUpdate>,
) -> PortResult<()> {
    cloud_put_entry(cloud, vid, ct).await?;
    if let Some(idx) = idx_opt {
        cloud_cas_index(cloud, vid, idx).await?;
    }
    Ok(())
}

async fn provision_account_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    locator: &str,
    method: E2eeRecoveryMethod,
    pw_opt: Option<&str>,
    label: Option<&str>,
    reserve_replacement: bool,
) -> PortResult<ProvisionedVault> {
    let kdf = Argon2idParams::recovery_vault_v1();
    let (mut vault, ct, idx_opt, file_bytes, prf) = match method {
        E2eeRecoveryMethod::Passkey => {
            let rp_id = rp_id_from_locator(locator)?;
            let uid = engine.current_account_id().await?;
            let (_cid, reg, prf) = enroll_passkey_via_host_bridge(engine, &rp_id, &uid).await?;
            let lbl = label
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Passkey");
            let vid = hex::encode(random_bytes::<32>()?);
            let (v, ct, idx) = RecoveryVault::create_with_passkey(
                &vid,
                locator,
                &reg,
                &prf,
                lbl,
                &mut OsCryptoRng,
            )
            .map_err(map_vault_err)?;
            (v, ct, Some(idx), None, Some(prf))
        }
        E2eeRecoveryMethod::Password => {
            let pw = pw_opt.ok_inv("password is required for Password vault")?;
            let (v, ct, idx) =
                RecoveryVault::create_with_password(locator, pw, &kdf, &mut OsCryptoRng)
                    .map_err(map_vault_err)?;
            (v, ct, Some(idx), None, None)
        }
        E2eeRecoveryMethod::File => {
            let (v, bytes, ct) = RecoveryVault::create_with_file(locator, &mut OsCryptoRng)
                .map_err(map_vault_err)?;
            (v, ct, None, Some(bytes), None)
        }
    };
    let vid = vault.vault_id().to_string();
    if reserve_replacement {
        let ep = Ep::E2eeRecoveryVaultReserveReplacementVault {
            vault_id: vid.clone(),
        };
        drop(cloud.call_e2ee_endpoint(ep).await?);
    }
    cloud_put_and_optional_cas(cloud, &vid, &ct, idx_opt.as_ref()).await?;
    if matches!(method, E2eeRecoveryMethod::File)
        && let Some(pw) = pw_opt
    {
        let (pw_ct, idx) = vault
            .set_password(pw, &kdf, &mut OsCryptoRng)
            .map_err(map_vault_err)?;
        cloud_put_and_optional_cas(cloud, &vid, &pw_ct, Some(&idx)).await?;
    }
    *engine.cached_recovery_vault.lock().await = Some(vault);
    Ok((vid, file_bytes, prf))
}

async fn upsert_persisted_vault_entry(
    engine: &LoroE2eeRuntimeEngine,
    persisted: Option<PersistedVaultState>,
    vault_id: &str,
    locator: &str,
    ws_id: &str,
    entry_id: String,
    genesis_hash: String,
) -> PortResult<()> {
    let mut state = persisted
        .filter(|s| s.vault_id == vault_id)
        .unwrap_or_default();
    state.vault_id = vault_id.to_string();
    state.locator = locator.to_string();
    state.entries.insert(
        ws_id.to_string(),
        PersistedVaultEntry {
            entry_id,
            genesis_hash,
        },
    );
    persist_vault_state(engine, state).await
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
    let pick_ws = explicit_ws
        .map(|w| w.0.clone())
        .or_else(|| opened["workspaceId"].as_str().map(str::to_string));
    let ws_id = pick_ws.ok_inv("workspaceId missing")?;
    if opened["workspaceId"].as_str().is_some_and(|b| b != ws_id) {
        return Err(forb("recovery bundle workspaceId mismatch"));
    }
    let genesis_hash = opened["genesisHash"]
        .as_str()
        .ok_inv("genesisHash missing")?
        .to_string();
    let genesis =
        GenesisHash::parse_lowercase_hex(&genesis_hash).map_err(|_| inv("invalid genesisHash"))?;
    let gid = genesis.into_bytes();
    let bundle_dev = opened["deviceId"].as_str().map(str::to_ascii_lowercase);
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
    let cloud_opt = res_ok(engine.require_cloud_rpc());
    let ledger_opt = if let Some(ref cloud) = cloud_opt {
        let ledger = fetch_and_verify_ledger_from_cloud(engine, cloud, &ws_id, gid).await?;
        if let Some(ref hex) = bundle_dev {
            let dev = decode_hex_32(hex, "deviceId")?;
            if !ledger.1.inspect_state().devices.contains_key(&dev) {
                return Err(forb(
                    "recovery bundle device is no longer active on verified ledger",
                ));
            }
        }
        Some(ledger)
    } else {
        None
    };

    let scope = custody_scope(engine, gid);
    if has_installed_custody(engine, gid).await? {
        engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
        let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
        Box::pin(rt.unlock())
            .await
            .map_err(|e| engine.handle_runtime_err(&ws, e))?;
        if let (Some(actual), Some(exp)) = (rt.device_id().await, bundle_dev)
            && hex::encode(actual) != exp
        {
            return Err(forb(
                "recovery bundle deviceId does not match local device custody",
            ));
        }
        engine.finish_workspace_unlock(&ws).await?;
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
    let kb_r = KeyBundle::from_parts(
        &ci.control_public_key,
        &ci.signing_public_key,
        &ci.encryption_public_key,
        &ci.transport_public_key,
    );
    let c_kb = kb_r.err_int("key bundle")?;
    let evf = DeviceEvidenceFields {
        genesis: gid,
        target_membership_id: dev.membership_id,
        kind: DeviceKind::Personal,
        key_bundle: c_kb.clone(),
        machine_id: None,
    };
    let rnd = random_bytes::<32>()?;
    let (ev, digest) =
        sign_device_evidence_with_rnd(&c_secrets.signature_seed, &evf, &rnd, &profile)
            .err_int("sign evidence")?;
    verify_device_evidence(&ev, &evf, &digest, &profile).err_int("verify evidence")?;
    let admit = Operation::AdmitDevice {
        kind: DeviceKind::Personal,
        key_bundle: c_kb,
        possession_digest: digest,
        machine_id: None,
        replaces: None,
    };
    let fut = append_signed_op_with_retry(
        engine,
        &cloud,
        &ws_id,
        gid,
        view,
        &b_secrets.signature_seed,
        &b_id,
        &admit,
        Some(c_hash),
        Some(&ev),
    );
    let final_view = Box::pin(fut).await?;
    let recovered = recover_verified_epoch_history(&gid, &final_view, ep, &key)?;
    engine.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
    let inst = seal_and_install_custody_and_unlock(
        engine,
        &ws,
        &scope,
        &final_view,
        &c_secrets,
        &c_cred,
        dev.membership_id,
        &recovered,
    );
    Box::pin(inst).await?;
    Ok((ws_id, genesis_hash))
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
    let ep = Ep::E2eeRecoveryVaultReadEntry {
        vault_id: vault_id.into(),
        entry_id: entry_id.into(),
    };
    decode_vault_ct(
        cloud.call_e2ee_endpoint(ep).await?,
        "e2eeRecoveryVault:readEntry",
    )
}

async fn cloud_read_index(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud
        .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReadIndex {
            vault_id: vault_id.into(),
        })
        .await?;
    decode_vault_ct(val, "e2eeRecoveryVault:readIndex")
}

async fn cloud_put_entry(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    ct: &VaultCiphertext,
) -> PortResult<()> {
    let ep = Ep::E2eeRecoveryVaultPutImmutable {
        vault_id: vault_id.into(),
        entry: RecoveryVaultCiphertextDto::from_core(ct),
    };
    let reply = cloud.call_e2ee_endpoint(ep).await?;
    if reply.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(unavail("e2eeRecoveryVault:putImmutable returned ok=false"));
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
    let ep = Ep::E2eeRecoveryVaultCompareAndSwapIndex {
        vault_id: vault_id.into(),
        expected,
        next: RecoveryVaultCiphertextDto::from_core(&update.ciphertext),
        referenced_entry_ids: update.referenced_entry_ids.clone(),
    };
    let reply = cloud.call_e2ee_endpoint(ep).await?;
    let outcome = reply
        .get("outcome")
        .or_else(|| reply.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if outcome.eq_ignore_ascii_case("conflict") {
        return Err(conf("e2eeRecoveryVault index CAS conflict"));
    }
    Ok(())
}

async fn cloud_has_account_vault(cloud: &Arc<dyn E2eeCloudRpcPort>) -> PortResult<bool> {
    let reply = cloud
        .call_e2ee_endpoint(Ep::E2eeRecoveryVaultHasAccountVault)
        .await?;
    reply
        .get("exists")
        .and_then(Value::as_bool)
        .ok_or_else(|| unavail("missing boolean 'exists' field"))
}

async fn cloud_replacement_state(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
) -> PortResult<(Option<String>, Option<String>)> {
    let reply = cloud
        .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReplacementState)
        .await?;
    let pick = |k: &str| {
        reply
            .get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    Ok((pick("current"), pick("replacing")))
}

async fn open_p_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    p: &E2eeRecoveryParams,
    missing_msg: &str,
) -> PortResult<(String, String, Option<PersistedVaultState>, RecoveryVault)> {
    let (vid, loc, persisted) =
        resolve_vault_id_and_locator(engine, cloud, p.service_locator.as_deref(), missing_msg)
            .await?;
    let file_bytes = decode_vault_file(p.file_base64.clone())?;
    let fb = file_bytes.as_deref().map(Vec::as_slice);
    let (vault, _) =
        open_vault_with_cred_from_cloud(engine, cloud, &vid, &loc, fb, p.password.as_deref(), true)
            .await?;
    *engine.cached_recovery_vault.lock().await = Some(vault.clone());
    Ok((vid, loc, persisted, vault))
}

async fn resolve_vault_id_and_locator(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    service_locator: Option<&str>,
    missing_msg: &str,
) -> PortResult<(String, String, Option<PersistedVaultState>)> {
    let persisted = persisted_or_cached_vault_state(engine).await?;
    let vault_id = cloud_replacement_state(cloud)
        .await?
        .0
        .or_else(|| {
            persisted
                .as_ref()
                .filter(|s| !s.vault_id.is_empty())
                .map(|s| s.vault_id.clone())
        })
        .ok_nf(missing_msg)?;
    let locator = resolve_locator(
        engine,
        service_locator,
        persisted.as_ref().map(|s| s.locator.as_str()),
    )?;
    Ok((vault_id, locator, persisted))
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
        if !has_file {
            has_file = cloud_read_entry(&cloud, vid, vid).await?.is_some();
        }
        if !has_password {
            for g in 0..MAX_VAULT_PASSWORD_GENERATIONS {
                if let Ok(eid) = password_wrap_entry_id(vid, g)
                    && cloud_read_entry(&cloud, vid, &eid).await?.is_some()
                {
                    has_password = true;
                    break;
                }
            }
        }
        if let Some(cached) = refresh_cached_vault(engine, &cloud, vid, None).await? {
            passkey_count = cached.index().passkeys.len() as i64;
            passkey_unconfirmed = Some(false);
        } else {
            passkey_unconfirmed = Some(cloud_read_index(&cloud, vid).await?.is_some());
        }
    }

    let account_id = res_ok(engine.current_account_id().await);
    let mut ws_candidates: BTreeMap<String, (String, Option<String>, Option<MembershipId>)> =
        BTreeMap::new();
    fn trim_s(v: &Value) -> Option<&str> {
        v.as_str().map(str::trim).filter(|s| !s.is_empty())
    }
    if let Ok(list_val) = cloud.call_e2ee_endpoint(Ep::E2eeMembersWorkspaces).await {
        let items = list_val
            .as_array()
            .or_else(|| list_val["workspaces"].as_array())
            .cloned()
            .unwrap_or_default();
        for item in items {
            let Some(ws_id) = trim_s(&item["id"]).or_else(|| trim_s(&item["workspaceId"])) else {
                continue;
            };
            if item["contentMode"].as_str().is_some_and(|m| m != "e2ee") {
                continue;
            }
            let name = trim_s(&item["name"]).unwrap_or(ws_id).to_string();
            let gh = trim_s(&item["genesisHash"]).map(ToOwned::to_owned);
            let mid = member_id_hint(&item, account_id.as_deref());
            ws_candidates.insert(ws_id.to_string(), (name, gh, mid));
        }
    }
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
        let (covered, backed_up, backup_missing) = if let (Some(vid), Some(e)) =
            (&vault_id, entry_opt)
        {
            let live = exists && cloud_read_entry(&cloud, vid, &e.entry_id).await?.is_some();
            (true, live, Some(!live))
        } else if entry_opt.is_some() {
            (true, false, Some(true))
        } else if exists
            && vault_id.is_some()
            && let Some(ref gh) = genesis_hash
            && let Ok(gen_h) = GenesisHash::parse_lowercase_hex(gh)
            && let Ok((_, view)) =
                fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws_id, gen_h.into_bytes()).await
            && ledger_has_recovery_for(&view, mid_hint, my_uid)
        {
            (true, true, Some(false))
        } else {
            (false, false, Some(true))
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

fn ledger_has_recovery_for(
    view: &LedgerView,
    mid_hint: Option<MembershipId>,
    my_uid: Option<[u8; 32]>,
) -> bool {
    let snap = view.inspect_state();
    let my_mid = mid_hint.or_else(|| {
        my_uid.and_then(|u| {
            snap.members
                .iter()
                .find(|(_, m)| m.user_id == u)
                .map(|(id, _)| *id)
        })
    });
    my_mid.is_some_and(|mid| {
        snap.devices
            .values()
            .any(|d| d.kind == DeviceKind::Recovery && d.membership_id == mid)
    })
}

fn decode_member_id_hex(val: Option<&Value>) -> Option<MembershipId> {
    let raw = hex::decode(val?.as_str()?.trim()).ok()?;
    MembershipId::try_from(raw.as_slice()).ok()
}

fn member_id_hint(item: &Value, account_id: Option<&str>) -> Option<MembershipId> {
    if let Some(mid) = decode_member_id_hex(item.get("membershipId")) {
        return Some(mid);
    }
    let acct = account_id.map(str::trim).filter(|s| !s.is_empty())?;
    for m in item.get("members")?.as_array()? {
        let uid = m["userId"].as_str().or_else(|| m["user"]["id"].as_str());
        if uid == Some(acct)
            && let Some(mid) = decode_member_id_hex(m.get("membershipId").or_else(|| m.get("id")))
        {
            return Some(mid);
        }
    }
    None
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

async fn resolve_genesis_record_bytes(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_hash: &str,
) -> PortResult<Vec<u8>> {
    let gid = GenesisHash::parse_lowercase_hex(genesis_hash)?.into_bytes();
    let ep = Ep::E2eeWorkspacesHistory {
        workspace_id: ws.0.clone(),
        from_index: 0,
        limit: Some(1),
    };
    let page = cloud.call_e2ee_endpoint(ep).await?;
    let rec_hex = page["recordsHex"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .ok_or_else(|| unavail("cloud ledger missing genesis record for vault sealing"))?;
    let rec_bytes = hex::decode(rec_hex).err_forb("invalid genesis recordHex")?;
    if hash_record_bytes(&rec_bytes, &ProtocolProfile::LODY_V1).err_forb("bad genesis record")?
        != gid
    {
        return Err(forb(
            "cloud genesis record hash does not match pinned genesisHash",
        ));
    }
    Ok(rec_bytes)
}

#[allow(clippy::too_many_arguments)]
async fn seal_workspaces_into_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    locator: &str,
    cred: &VaultUnlockCred<'_>,
    skip_unlock_ws: Option<&WorkspaceId>,
    revoke_prior_r: bool,
    workspaces: &[WorkspaceId],
) -> PortResult<(BTreeMap<String, PersistedVaultEntry>, Vec<String>)> {
    let mut entries = BTreeMap::new();
    let mut backed_up_ids = Vec::with_capacity(workspaces.len());
    for ws in workspaces {
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) = engine.pinned_mode(ws) else {
            return Err(forb("missing encrypted workspace pin"));
        };
        let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash)?;
        let genesis_rec = resolve_genesis_record_bytes(cloud, ws, &genesis_hash).await?;
        let rt = engine.resolve_runtime_for_command(ws, None).await?;
        if skip_unlock_ws != Some(ws) {
            unlock_runtime_with_cred(&rt, vault_id, locator, cred)
                .await
                .map_err(|e| engine.handle_runtime_err(ws, e))?;
        }
        let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
            .await
            .map_err(|e| engine.handle_runtime_err(ws, e))?;
        if revoke_prior_r {
            let member = rt
                .member_id()
                .await
                .ok_forb("missing workspace membership")?;
            let r_id = sealed.recovery_device_id;
            let gid = genesis.into_bytes();
            Box::pin(revoke_prior_recovery_devices(
                engine, cloud, ws, &rt, gid, member, r_id,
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
        backed_up_ids.push(ws.0.clone());
    }
    Ok((entries, backed_up_ids))
}

fn select_vault_method_and_pw(
    method: Option<E2eeRecoveryMethod>,
    new_pw: Option<String>,
    pw: Option<String>,
) -> PortResult<(E2eeRecoveryMethod, Option<Zeroizing<String>>)> {
    let pw_opt = new_pw.or(pw).map(Zeroizing::new);
    if let Some(s) = pw_opt.as_deref() {
        drop(
            normalize_recovery_password(s)
                .map_err(|_| inv("recovery password must be at least 12 characters"))?,
        );
    }
    let m = method.unwrap_or(if pw_opt.is_some() {
        E2eeRecoveryMethod::Password
    } else {
        E2eeRecoveryMethod::File
    });
    Ok((m, pw_opt))
}

async fn handle_vault_setup(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let target_ws =
        collect_unlocked_encrypted_workspaces(engine, p.workspace_id.as_deref()).await?;
    let primary_ws = target_ws[0].clone();
    let (method, password_opt) = select_vault_method_and_pw(p.method, p.new_password, p.password)?;
    let locator = resolve_locator(engine, p.service_locator.as_deref(), None)?;
    let (cur_cloud, rep_cloud) = cloud_replacement_state(&cloud).await?;
    if cloud_has_account_vault(&cloud).await? || cur_cloud.is_some() || rep_cloud.is_some() {
        return Err(conf("recovery vault already exists for account"));
    }
    let pw_s = password_opt.as_deref().map(String::as_str);
    let lbl = p.passkey_label.as_deref();
    let (vault_id, file_bytes, pk_prf) =
        provision_account_vault(engine, &cloud, &locator, method, pw_s, lbl, false).await?;
    let cred = build_unlock_cred(
        file_bytes.as_deref().map(Vec::as_slice),
        pk_prf.as_ref(),
        pw_s,
    );
    let fut = seal_workspaces_into_vault(
        engine, &cloud, &vault_id, &locator, &cred, None, false, &target_ws,
    );
    let (entries, backed_up) = Box::pin(fut).await?;
    let (has_password, has_file) = (password_opt.is_some(), file_bytes.is_some());
    let st = PersistedVaultState {
        vault_id: vault_id.clone(),
        locator,
        has_password,
        has_file,
        entries,
    };
    persist_vault_state(engine, st).await?;
    ok_res(|r| {
        r.workspace_id = Some(primary_ws.0);
        r.vault_id = Some(vault_id);
        r.recovery_file_b64 = file_bytes.map(|b| BASE64_STANDARD.encode(&*b));
        r.file_name = has_file.then(|| "lody-recovery.lodyrecovery".into());
        r.backed_up_workspace_ids = Some(backed_up);
    })
}

async fn save_vault_flag(
    engine: &LoroE2eeRuntimeEngine,
    vault: RecoveryVault,
    persisted: Option<PersistedVaultState>,
    locator: &str,
    pw_flag: Option<bool>,
    file_flag: Option<bool>,
) -> PortResult<String> {
    let vid = vault.vault_id().to_string();
    *engine.cached_recovery_vault.lock().await = Some(vault);
    if let Some(mut st) = persisted.or_else(|| pw_flag.or(file_flag).map(|_| Default::default())) {
        st.vault_id = vid.clone();
        st.locator = locator.to_string();
        if let Some(v) = pw_flag {
            st.has_password = v;
        }
        if let Some(v) = file_flag {
            st.has_file = v;
        }
        persist_vault_state(engine, st).await?;
    }
    Ok(vid)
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
    let (vid, loc, persisted, mut vault) = open_p_vault(engine, &cloud, &p, msg).await?;
    let kdf = Argon2idParams::recovery_vault_v1();
    let (pw_ct, idx) = vault
        .set_password(&new_pw, &kdf, &mut OsCryptoRng)
        .err_forb("set_pw")?;
    cloud_put_and_optional_cas(&cloud, &vid, &pw_ct, Some(&idx)).await?;
    let vid = save_vault_flag(engine, vault, persisted, &loc, Some(true), None).await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(vid);
        r.summary = Some("password_updated".into());
    })
}

async fn handle_vault_save_file(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let msg = "no existing recovery vault found for vaultSaveFile";
    let (vid, loc, persisted, mut vault) = open_p_vault(engine, &cloud, &p, msg).await?;
    let (file_cbor, ct) = vault
        .create_recovery_file(&mut OsCryptoRng)
        .map_err(|e| conf(format!("create_recovery_file: {e}")))?;
    cloud_put_entry(&cloud, &vid, &ct).await?;
    let _ok = RecoveryVault::open_with_file(&file_cbor, &loc, &ct, None, None)
        .err_int("re-open newly generated recovery file failed")?;
    let vid = save_vault_flag(engine, vault, persisted, &loc, None, Some(true)).await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(vid);
        r.recovery_file_b64 = Some(BASE64_STANDARD.encode(file_cbor.as_slice()));
        r.file_name = Some("lody-recovery.lodyrecovery".into());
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
        let fut = restore_workspace_from_v2_bundle(engine, explicit_ws.as_ref(), bundle, pw);
        let (ws_id, gh) = Box::pin(fut).await?;
        return ok_res(|r| {
            r.workspace_id = Some(ws_id.clone());
            r.genesis_hash = Some(gh);
            r.restored_workspace_ids = Some(vec![ws_id]);
        });
    }
    let ws = recovery_workspace(p.workspace_id)?;
    engine.check_pin_isolation(&ws, true)?;
    let cloud = engine.require_cloud_rpc()?;
    let locator = resolve_locator(engine, p.service_locator.as_deref(), None)?;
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

    let genesis_hash = resolve_encrypted_genesis_hash(engine, &cloud, &ws).await?;
    let genesis = GenesisHash::parse_lowercase_hex(&genesis_hash)?;
    let gid = genesis.into_bytes();
    let rt = engine.resolve_runtime_for_command(&ws, Some(gid)).await?;
    let entry_id = p.entry_id;
    unlock_account_vault(engine, &ws, &rt, &vault_id, &locator, file, password).await?;
    let on_err = |e| engine.handle_runtime_err(&ws, e);
    let entries = rt.list_recovery_vault_entries().await.map_err(on_err)?;
    let entry = entries
        .into_iter()
        .find(|r| {
            !r.retired
                && r.genesis == genesis_hash
                && entry_id.as_ref().is_none_or(|id| id == &r.entry_id)
        })
        .ok_nf("no active recovery entry for workspace")?;
    let mut partial = false;
    if has_installed_custody(engine, gid).await? {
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
        Box::pin(rt.unlock()).await.map_err(on_err)?;
    } else {
        let report = Box::pin(rt.recover_group_from_vault(&entry.entry_id))
            .await
            .map_err(on_err)?;
        partial = report.partial_recovery;
        if report.group_id != gid {
            return Err(forb("recovered group mismatch"));
        }
    }
    pin_and_finish_unlock(engine, &ws, genesis).await?;
    upsert_persisted_vault_entry(
        engine,
        persisted,
        &vault_id,
        &locator,
        &ws.0,
        entry.entry_id,
        genesis_hash.clone(),
    )
    .await?;
    ok_res(|r| {
        r.workspace_id = Some(ws.0.clone());
        r.genesis_hash = Some(genesis_hash);
        r.vault_id = Some(vault_id);
        r.restored_workspace_ids = Some(vec![ws.0]);
        r.summary = partial.then(|| "partial_recovery".into());
    })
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
    file: Option<Zeroizing<Vec<u8>>>,
    password: Option<Zeroizing<String>>,
    rp_id: &str,
    allow_ids: &[Vec<u8>],
) -> PortResult<()> {
    let prf;
    let cred = if let Some(ref bytes) = file {
        VaultUnlockCred::File(bytes)
    } else if let Some(ref pw) = password {
        VaultUnlockCred::Password(pw)
    } else {
        let missing = inv("password or fileBase64 is required to unlock recovery vault");
        prf = assert_passkey_prf(engine, rp_id, allow_ids, missing)
            .await?
            .1;
        VaultUnlockCred::Passkey(&prf)
    };
    unlock_runtime_with_cred(rt, vault_id, locator, &cred)
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))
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
    let rp_id = if file.is_none() && password.is_none() {
        rp_id_from_locator(locator)?
    } else {
        String::new()
    };
    unlock_rt_vault(
        engine,
        ws,
        rt,
        vault_id,
        locator,
        file,
        password,
        &rp_id,
        &[],
    )
    .await
}

enum VaultUnlockCred<'a> {
    Password(&'a str),
    File(&'a [u8]),
    Passkey(&'a VerifiedPasskeyPrf),
}

async fn unlock_runtime_with_cred(
    rt: &loro_e2ee::E2eeRuntime,
    vault_id: &str,
    locator: &str,
    cred: &VaultUnlockCred<'_>,
) -> Result<(), RuntimeError> {
    match cred {
        VaultUnlockCred::Password(pw) => {
            rt.unlock_recovery_vault_with_password(vault_id, locator, pw)
                .await
        }
        VaultUnlockCred::File(bytes) => {
            rt.unlock_recovery_vault_with_file(vault_id, locator, bytes)
                .await
        }
        VaultUnlockCred::Passkey(prf) => {
            rt.unlock_recovery_vault_with_passkey(vault_id, locator, prf)
                .await
        }
    }
}

async fn revoke_prior_recovery_devices(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    rt: &loro_e2ee::E2eeRuntime,
    gid: GroupId,
    mid: MembershipId,
    keep_r: [u8; 32],
) -> PortResult<()> {
    let (_recs, view) = fetch_and_verify_ledger_from_cloud(engine, cloud, &ws.0, gid).await?;
    let snap = view.inspect_state();
    let targets: Vec<[u8; 32]> = snap
        .devices
        .iter()
        .filter(|&(d, v)| v.membership_id == mid && v.kind == DeviceKind::Recovery && *d != keep_r)
        .map(|(d, _)| *d)
        .collect();
    if targets.is_empty() {
        return Ok(());
    }
    let is_mgr = |m: &_| matches!(m, Role::Owner | Role::Admin);
    if snap.members.get(&mid).is_some_and(|m| is_mgr(&m.role)) {
        for target_device_id in targets {
            let k = RotationKind::RevokeDeviceAndPublishEpoch { target_device_id };
            let r = Box::pin(rt.rotate_epoch(k)).await;
            let _rot = r.map_err(|e| engine.handle_runtime_err(ws, e))?;
        }
        return Ok(());
    }
    let custody = engine.unseal_workspace_custody(ws).await?;
    let mut v = view;
    for target in targets {
        let op = Operation::RevokeDevice { target };
        let seed = &custody.secrets.signature_seed;
        let fut = append_signed_op_with_retry(
            engine,
            cloud,
            &ws.0,
            gid,
            v,
            seed,
            &custody.device_id,
            &op,
            None,
            None,
        );
        v = Box::pin(fut).await?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn complete_whole_vault_replacement(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    old_vid: &str,
    new_vid: &str,
    locator: &str,
    cred: VaultUnlockCred<'_>,
    has_password: bool,
    has_file: bool,
    preferred_ws: Option<&str>,
) -> PortResult<Vec<String>> {
    let target_ws = collect_unlocked_encrypted_workspaces(engine, preferred_ws).await?;
    let fut = seal_workspaces_into_vault(
        engine, cloud, new_vid, locator, &cred, None, true, &target_ws,
    );
    let (entries, backed_up) = Box::pin(fut).await?;
    let ep = Ep::E2eeRecoveryVaultFinishReplacement {
        old_vault_id: old_vid.into(),
        new_vault_id: new_vid.into(),
    };
    let _fin = cloud.call_e2ee_endpoint(ep).await?;
    let _cached = refresh_cached_vault(engine, cloud, new_vid, None).await?;
    let st = PersistedVaultState {
        vault_id: new_vid.into(),
        locator: locator.into(),
        has_password,
        has_file,
        entries,
    };
    persist_vault_state(engine, st).await?;
    for ws in &target_ws {
        drop(engine.refresh_and_emit_status(ws).await?);
    }
    Ok(backed_up)
}

async fn handle_vault_replace(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    if p.method.is_some()
        || p.new_password.is_some()
        || p.compromised.is_some()
        || p.workspace_id.is_none()
    {
        return Box::pin(handle_whole_vault_replace(engine, p)).await;
    }
    Box::pin(handle_single_workspace_r_replace(engine, p)).await
}

async fn handle_whole_vault_replace(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (current_opt, replacing_opt) = cloud_replacement_state(&cloud).await?;
    if replacing_opt.is_some() {
        return Err(conf("vault replacement already in progress"));
    }
    let old_vault_id = current_opt.ok_nf("no existing account vault to replace")?;
    let locator = resolve_locator(engine, p.service_locator.as_deref(), None)?;
    let _unlocked =
        collect_unlocked_encrypted_workspaces(engine, p.workspace_id.as_deref()).await?;
    let (method, password_opt) = select_vault_method_and_pw(p.method, p.new_password, p.password)?;
    let pw_s = password_opt.as_deref().map(String::as_str);
    let lbl = p.passkey_label.as_deref();
    let (new_vid, rec_file, pk_prf) =
        provision_account_vault(engine, &cloud, &locator, method, pw_s, lbl, true).await?;
    let cred = build_unlock_cred(
        rec_file.as_deref().map(Vec::as_slice),
        pk_prf.as_ref(),
        pw_s,
    );
    let has_file = rec_file.is_some();
    let fut = complete_whole_vault_replacement(
        engine,
        &cloud,
        &old_vault_id,
        &new_vid,
        &locator,
        cred,
        password_opt.is_some(),
        has_file,
        p.workspace_id.as_deref(),
    );
    let backed_up = Box::pin(fut).await?;
    ok_res(|r| {
        r.vault_id = Some(new_vid);
        r.recovery_file_b64 = rec_file.map(|b| BASE64_STANDARD.encode(&*b));
        r.file_name = has_file.then(|| "lody-recovery.lodyrecovery".into());
        r.backed_up_workspace_ids = Some(backed_up);
        r.replacement_outcome = Some("finished".into());
    })
}

async fn handle_vault_continue_replacement(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let (current_opt, replacing_opt) = cloud_replacement_state(&cloud).await?;
    let old_vid = current_opt.ok_nf("no active account vault during replacement")?;
    let new_vid = replacing_opt.ok_nf("no vault replacement in progress")?;
    let locator = resolve_locator(engine, p.service_locator.as_deref(), None)?;
    let file_opt = decode_vault_file(p.file_base64)?;
    let pw_opt = p.password.map(Zeroizing::new);
    let (fb, pws) = (
        file_opt.as_deref().map(Vec::as_slice),
        pw_opt.as_deref().map(String::as_str),
    );
    let (vault, pk_prf) =
        open_vault_with_cred_from_cloud(engine, &cloud, &new_vid, &locator, fb, pws, false).await?;
    let has_pw = vault.index().password.is_some() || pw_opt.is_some();
    let has_file = file_opt.is_some()
        || cloud_read_entry(&cloud, &new_vid, &new_vid)
            .await?
            .is_some();
    *engine.cached_recovery_vault.lock().await = Some(vault);
    let cred = build_unlock_cred(fb, pk_prf.as_ref(), pws);
    let fut = complete_whole_vault_replacement(
        engine,
        &cloud,
        &old_vid,
        &new_vid,
        &locator,
        cred,
        has_pw,
        has_file,
        p.workspace_id.as_deref(),
    );
    let backed_up = Box::pin(fut).await?;
    ok_res(|r| {
        r.vault_id = Some(new_vid);
        r.backed_up_workspace_ids = Some(backed_up);
        r.replacement_outcome = Some("finished".into());
    })
}

async fn handle_vault_abandon_replacement(
    engine: &LoroE2eeRuntimeEngine,
    _p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let replacing_vid = cloud_replacement_state(&cloud)
        .await?
        .1
        .ok_nf("no vault replacement in progress to abandon")?;
    let ep = Ep::E2eeRecoveryVaultAbandonReplacement {
        vault_id: replacing_vid.clone(),
    };
    drop(cloud.call_e2ee_endpoint(ep).await?);
    let mut guard = engine.cached_recovery_vault.lock().await;
    if guard
        .as_ref()
        .is_some_and(|v| v.vault_id() == replacing_vid)
    {
        *guard = None;
    }
    drop(guard);
    ok_res(|r| {
        r.vault_id = Some(replacing_vid);
        r.replacement_outcome = Some("abandoned".into());
    })
}

async fn handle_vault_security_events(
    engine: &LoroE2eeRuntimeEngine,
    p: E2eeRecoveryParams,
) -> PortResult<Value> {
    let cloud = engine.require_cloud_rpc()?;
    let ep = Ep::AccountSecurityEventsList {
        cursor: p.cursor,
        limit: p.limit,
    };
    let reply = cloud.call_e2ee_endpoint(ep).await?;
    let disabled = reply.get("disabled").and_then(Value::as_bool);
    let next = reply
        .get("nextCursor")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let mut events = Vec::new();
    for item in reply
        .get("events")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let kind = match item.get("kind").and_then(Value::as_str) {
            Some("personal_device_recovered") => E2eeSecurityEventKind::PersonalDeviceRecovered,
            Some("vault_replacement_reserved") => E2eeSecurityEventKind::VaultReplacementReserved,
            Some("vault_replacement_finished") => E2eeSecurityEventKind::VaultReplacementFinished,
            _ => continue,
        };
        let occurred_at = item
            .get("occurredAt")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        events.push(E2eeSecurityEventSummary { kind, occurred_at });
    }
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
    let member = rt
        .member_id()
        .await
        .ok_forb("missing workspace membership")?;
    let record = resolve_genesis_record_bytes(&cloud, &ws, &genesis_hash).await?;
    let file = decode_vault_file(p.file_base64)?;
    let pw = p.password.map(Zeroizing::new);
    unlock_account_vault(engine, &ws, &rt, &vault_id, &locator, file, pw).await?;
    let on_err = |e| engine.handle_runtime_err(&ws, e);
    let mid_hex = hex::encode(member);
    let entries = rt.list_recovery_vault_entries().await.map_err(on_err)?;
    let prev = entries
        .into_iter()
        .find(|r| !r.retired && r.genesis == genesis_hash && r.membership_id == mid_hex)
        .ok_nf("missing active recovery entry")?;
    let generation = prev
        .generation
        .checked_add(1)
        .ok_or_else(|| conf("exhausted generation"))?;
    let prior = rt
        .open_group_from_recovery_vault(&prev.entry_id)
        .await
        .map_err(on_err)?;
    let prior_id = decode_hex_32(&prior.device_id, "recovery device")?;
    drop(prior);
    let fut = rt.replace_group_in_recovery_vault(&record, generation);
    let sealed = Box::pin(fut).await.map_err(on_err)?;
    if sealed.revoked_prior_recovery_device_id != Some(prior_id) {
        return Err(conf("prior recovery device revocation unconfirmed"));
    }
    let sid = sealed.entry_id;
    upsert_persisted_vault_entry(
        engine,
        persisted,
        &vault_id,
        &locator,
        &ws.0,
        sid,
        genesis_hash,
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
    let msg = "no existing recovery vault found for slot removal";
    let (vid, loc, persisted, mut vault) = open_p_vault(engine, &cloud, &p, msg).await?;
    let is_pw = matches!(p.operation, E2eeRecoveryOperation::VaultRemovePassword);
    let idx = if is_pw {
        vault
            .remove_password(&mut OsCryptoRng)
            .map_err(map_vault_err)?
            .1
    } else {
        let raw_id = p
            .entry_id
            .as_deref()
            .ok_inv("entryId is required for passkey removal")?;
        let eid = if vault
            .index()
            .passkeys
            .iter()
            .any(|pk| pk.entry_id == raw_id)
        {
            raw_id.to_string()
        } else {
            passkey_entry_id(&vid, raw_id).map_err(map_vault_err)?
        };
        vault
            .remove_passkey(&eid, &mut OsCryptoRng)
            .map_err(map_vault_err)?
    };
    cloud_cas_index(&cloud, &vid, &idx).await?;
    let vid = save_vault_flag(engine, vault, persisted, &loc, is_pw.then_some(false), None).await?;
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(vid);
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
    let (vid, _, _, vault) = open_p_vault(engine, &cloud, &p, "missing recovery vaultId").await?;
    let passkeys = vault
        .index()
        .passkeys
        .iter()
        .map(|pk| E2eeRecoveryPasskeySummary {
            entry_id: pk.entry_id.clone(),
            label: pk.label.clone(),
        })
        .collect();
    ok_res(|r| {
        r.vault_id = Some(vid);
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
    let (vid, loc, _, mut vault) = open_p_vault(engine, &cloud, &p, msg).await?;
    let label = p.passkey_label.as_deref().unwrap_or("Passkey");
    let rp_id = rp_id_from_locator(&loc)?;
    let user_id = engine.current_account_id().await?;
    let (_cid, reg, prf) = enroll_passkey_via_host_bridge(engine, &rp_id, &user_id).await?;
    let (prf_ct, idx_opt) = vault
        .add_passkey(&reg, &prf, label, &mut OsCryptoRng)
        .map_err(map_vault_err)?;
    cloud_put_and_optional_cas(&cloud, &vid, &prf_ct, idx_opt.as_ref()).await?;
    *engine.cached_recovery_vault.lock().await = Some(vault);
    ok_res(|r| {
        r.workspace_id = p.workspace_id;
        r.vault_id = Some(vid);
    })
}

pub(super) async fn fetch_and_verify_ledger_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    workspace_id: &str,
    gid: GroupId,
) -> PortResult<(Vec<Vec<u8>>, LedgerView)> {
    let mut all_records = Vec::new();
    let mut from_index = 0usize;
    for _page in 0..64 {
        let ep = Ep::E2eeWorkspacesHistory {
            workspace_id: workspace_id.into(),
            from_index: from_index as u64,
            limit: None,
        };
        let reply = cloud.call_e2ee_endpoint(ep).await?;
        let batch = reply["recordsHex"].as_array().cloned().unwrap_or_default();
        if batch.is_empty() {
            break;
        }
        from_index = from_index.saturating_add(batch.len());
        for hex_val in batch {
            let h = hex_val
                .as_str()
                .ok_forb("non-string recordHex in ledger history")?;
            all_records.push(hex::decode(h).err_forb("invalid hex record in ledger history")?);
        }
        if reply["nextCursor"].is_null() {
            break;
        }
    }
    if all_records.is_empty() {
        return Err(nf("workspace ledger history is empty"));
    }
    let prof = ProtocolProfile::LODY_V1;
    let last_hash =
        hash_record_bytes(&all_records[all_records.len() - 1], &prof).err_forb("hash tip")?;
    let slices: Vec<&[u8]> = all_records.iter().map(Vec::as_slice).collect();
    let tip = LedgerTip {
        head: last_hash,
        length: all_records.len() as u64,
    };
    let view = engine
        .verifier
        .verify_ledger(gid, &slices, tip, &prof)
        .err_forb("verify ledger")?;
    Ok((all_records, view))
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
    let snap = view.inspect_state();
    for ep in (0..=snap.epoch).rev() {
        let mut cursor: Option<String> = None;
        for _page in 0..32 {
            let req = Ep::E2eeMailboxFetch {
                workspace_id: ws.0.clone(),
                credential: cred_hex.clone(),
                epoch: ep,
                cursor: cursor.clone(),
                limit: 100,
            };
            let reply = cloud.call_e2ee_endpoint(req).await?;
            let items = reply
                .as_array()
                .or_else(|| reply["items"].as_array())
                .cloned()
                .unwrap_or_default();
            for item in items {
                let Some(hex_s) = item["frameHex"].as_str() else {
                    continue;
                };
                let Ok(frame) = hex::decode(hex_s) else {
                    continue;
                };
                let Ok(rt_info) = envelope_routing(&frame) else {
                    continue;
                };
                if rt_info.genesis != scope.group_id || rt_info.recipient_device_id != recip_dev_id
                {
                    continue;
                }
                let sender_pk = view.historical_device_signing_key(&rt_info.sender_device_id);
                let pkt = view.epoch_history_packet(rt_info.epoch);
                let (Some(pk), Some(p)) = (sender_pk, pkt) else {
                    continue;
                };
                if let Ok(k) = open_epoch_envelope(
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
            match reply
                .get("next")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(next) => cursor = Some(next.to_string()),
                None => break,
            }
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
    let mut links = Vec::with_capacity(highest_ep as usize + 1);
    for ep in 0..=highest_ep {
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
        links.push(EpochHistoryLink {
            epoch: pkt.epoch,
            commitment: pkt.commitment,
            packet,
            base_epoch: pkt.base_epoch,
        });
    }
    let map = recover_epoch_history(gid, &links, Some(highest_ep), epoch_key)
        .err_forb("recover epoch")?;
    Ok(map.into_iter().collect())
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
    let profile = ProtocolProfile::LODY_V1;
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
    let (ident, enc_dev) =
        custody::seal_device_secrets(&dek, gid, Personal, secrets, &profile, &mut rng)
            .map_err(rt_err)?;
    let did = &ident.device_id;
    let enc_cred =
        custody::seal_device_credential(&dek, gid, did, cred_bytes, &mut rng).map_err(rt_err)?;
    let key_id = custody::scoped_kek_key_id(DEFAULT_KEK_ID, scope);
    let kek_aad = loro_e2ee::custody_kek_aad(scope, did).map_err(rt_err)?;
    let wrap = engine
        .kek_adapter(ws, "lody-host-kek")
        .wrap_kek(&key_id, &kek_aad, &dek)
        .await;
    let wrapped_dek = wrap.map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let mut installed_epochs = Vec::new();
    for (ep, k) in recovered_epochs {
        if let Some(pkt) = view.epoch_history_packet(*ep) {
            let r =
                custody::seal_installed_epoch(&dek, gid, did, *ep, &pkt.commitment, k, &mut rng);
            installed_epochs.push(r.map_err(rt_err)?);
        }
    }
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
    let local_state = GroupLocalState {
        rev: existing_rev.map_or(1, |r| r.saturating_add(1)),
        upgrade_required: false,
        custody_blob: container.encode().map_err(rt_err)?,
        ledger_checkpoint_cbor: ckpt.encode().map_err(rt_err)?,
        member_id: Some(hex::encode(mid)),
        safety_flags: Default::default(),
    };
    let _saved = engine
        .store
        .save_atomic(scope, existing_rev, &local_state)
        .await
        .err_int("store save")?;
    let rt = engine
        .resolve_runtime_for_command(ws, Some(scope.group_id))
        .await?;
    Box::pin(rt.unlock())
        .await
        .map_err(|e| engine.handle_runtime_err(ws, e))?;
    engine.finish_workspace_unlock(ws).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_parsers_and_rp_id_contracts() {
        let (h, d) = ("aa".repeat(32), "bb".repeat(32));
        let p1 = parse_checkpoint_anchor(&format!("7:{h}")).unwrap();
        assert_eq!((p1.0, p1.1, p1.2), (7, [0xaa; 32], None));
        let j = format!(r#"{{"position":3,"head":"{h}","stateDigest":"{d}"}}"#);
        let p2 = parse_checkpoint_anchor(&j).unwrap();
        assert_eq!((p2.0, p2.2), (3, Some([0xbb; 32])));
        let bad = format!(r#"{{"position":1,"head":"{h}","stateDigest":"bad"}}"#);
        assert!(parse_checkpoint_anchor(&bad).is_none());
        assert!(parse_checkpoint_anchor("not-an-anchor").is_none());
        assert_eq!(strip_pairing_uri_prefix("LODY://PAIR/abc-123 "), "abc-123");
        let u = "lody://e2ee/pair?x=1&code=xyz";
        assert_eq!(strip_pairing_uri_prefix(u), "xyz");
        assert_eq!(strip_pairing_uri_prefix("raw"), "raw");
        let rp = rp_id_from_locator("HTTPS://Lody.Example:8443/v").unwrap();
        assert_eq!(rp, "lody.example");
        assert!(rp_id_from_locator("not-a-url").is_err());
        let kdf = parse_kdf_params(&json!({})).unwrap();
        assert_eq!((kdf.m_cost_kib, kdf.t_cost, kdf.p_cost), (65_536, 3, 1));
    }

    #[test]
    fn recovery_bundle_v2_roundtrip_and_failure_contracts() {
        let (gh, dev, pw) = ("11".repeat(32), "22".repeat(32), "pw");
        let payload = json!({
            "workspaceId": "ws", "genesisHash": gh, "deviceId": dev,
            "deviceCredential": "33".repeat(32),
            "epochKeys": [{"epoch": 0, "keyHex": "44".repeat(32)}],
        });
        let (b, fname) = seal_recovery_bundle_json("ws", &gh, &dev, &payload, Some(pw)).unwrap();
        assert_eq!(fname, "lody-recovery-ws.json");
        let opened = open_recovery_bundle_json(&b, pw).unwrap();
        assert_eq!(opened["deviceCredential"], json!("33".repeat(32)));
        assert_eq!(opened["epochKeys"][0]["keyHex"], json!("44".repeat(32)));
        assert_eq!(
            open_recovery_bundle_json(&b, "bad").unwrap_err().kind,
            PortErrorKind::Forbidden
        );
        let mut weak: Value = serde_json::from_str(&b).unwrap();
        weak["kdf"]["iterations"] = json!(5000);
        assert!(
            open_recovery_bundle_json(&weak.to_string(), pw)
                .unwrap_err()
                .message
                .contains("weak_kdf")
        );
        let mut tampered: Value = serde_json::from_str(&b).unwrap();
        tampered["workspaceId"] = json!("other");
        let err = open_recovery_bundle_json(&tampered.to_string(), pw).unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }
}
