//! Shared E2EE recovery vault, cloud RPC, passkey verification, and ledger/custody
//! primitives shared by [`super::recovery`] (S5/mobile) and [`super::desktop_recovery`].

use super::LoroE2eeRuntimeEngine;
use super::at_rest::PendingAtRestKeyGuard;
use super::pins::VerifiedPinProof;
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint as Ep;
use crate::host_bridge::PasskeyAssertionOutcome;
use crate::util::random_bytes;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::{RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto};
use loro_e2ee::loro_e2ee_core::{
    GroupId, ProtocolProfile,
    kdf::Argon2idParams,
    protocol::ledger::{
        DeviceKind, LedgerTip, LedgerView, MembershipId, Operation, Role, hash_record_bytes,
        sign_ordinary_record_with_rng,
    },
    protocol::vault::{
        IndexUpdate, RecoveryVault, VaultCiphertext, VaultError, VerifiedPasskeyPrf,
        VerifiedPasskeyRegistration, passkey_entry_id, password_slot_count, password_wrap_entry_id,
        verify_passkey_prf, verify_passkey_registration,
    },
};
use loro_e2ee::{RotationKind, RuntimeError};
use serde_json::Value;
use std::sync::Arc;
use zeroize::Zeroizing;

pub(super) trait OptPortExt<T> {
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

pub(super) trait ResPortExt<T> {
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

pub(super) fn inv(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, m)
}
pub(super) fn forb(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Forbidden, m)
}
pub(super) fn nf(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::NotFound, m)
}
pub(super) fn conf(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Conflict, m)
}
pub(super) fn unauth(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unauthorized, m)
}
pub(super) fn unavail(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Unavailable, m)
}
pub(super) fn int_e(m: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Internal, m)
}
pub(super) fn map_vault_err(err: VaultError) -> PortError {
    forb(format!("recovery vault: {err}"))
}

/// Shared error classification for opening a cloud-backed [`RecoveryVault`], allowing S5 and
/// desktop adapters to share the cloud fetch + cryptographic unlock while preserving their own
/// protocol error codes.
pub(super) enum CloudVaultOpenError {
    Cloud(PortError),
    Vault(VaultError),
    MissingFileSlot,
    MissingIndex,
    MissingPasskeyWrap,
}

impl From<PortError> for CloudVaultOpenError {
    fn from(err: PortError) -> Self {
        Self::Cloud(err)
    }
}

impl From<VaultError> for CloudVaultOpenError {
    fn from(err: VaultError) -> Self {
        Self::Vault(err)
    }
}

impl CloudVaultOpenError {
    pub(super) fn into_s5_err(self) -> PortError {
        match self {
            Self::Cloud(err) => err,
            Self::Vault(err) => map_vault_err(err),
            Self::MissingFileSlot => nf("file slot not found"),
            Self::MissingIndex => nf("recovery vault index not found"),
            Self::MissingPasskeyWrap => nf("passkey PRF wrap slot missing"),
        }
    }
}

pub(super) enum RecoveryRevokeTarget {
    Keep([u8; 32]),
    Only([u8; 32]),
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn has_installed_custody(&self, gid: GroupId) -> PortResult<bool> {
        let st = self
            .store
            .load(&self.custody_scope(gid))
            .await
            .err_int("store load")?;
        Ok(st.is_some_and(|s| !s.custody_blob.is_empty()))
    }

    pub(super) fn default_rp_id(&self) -> PortResult<String> {
        rp_id_from_locator(&self.control_backend().profile().recovery_service_locator())
    }

    pub(super) fn resolve_locator(
        &self,
        explicit: Option<&str>,
        fallback: Option<&str>,
    ) -> PortResult<String> {
        let cfg = |s: Option<&str>| {
            s.map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        };
        let backend = self.control_backend();
        let profile = backend.profile();
        let locator = cfg(explicit)
            .or_else(|| cfg(fallback))
            .unwrap_or_else(|| profile.recovery_service_locator());
        profile.verify_recovery_vault_locator(&locator)?;
        Ok(locator)
    }

    pub(super) async fn resolve_encrypted_genesis_hash(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        ws: &WorkspaceId,
    ) -> PortResult<String> {
        match self.pinned_mode(ws) {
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
                let gh = crate::util::require_str(&desc, "genesisHash")?.to_owned();
                let mode = WorkspaceSecurityMode::Encrypted {
                    genesis_hash: gh.clone(),
                };
                VerifiedPinProof::from_backend_workspace_describe(ws.clone(), &mode, &desc)?;
                Ok(gh)
            }
        }
    }

    pub(super) async fn assert_passkey_prf(
        &self,
        rp_id: &str,
        allow_ids: &[Vec<u8>],
        missing_err: PortError,
    ) -> PortResult<(String, VerifiedPasskeyPrf)> {
        let pk = self.host_bridge.passkey().ok_or(missing_err)?;
        let assertion = pk
            .get_assertion_typed(&random_bytes::<32>()?, rp_id, allow_ids)
            .await?;
        validate_typed_assertion(&assertion)
    }

    pub(super) async fn enroll_passkey_via_host_bridge(
        &self,
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<(String, VerifiedPasskeyRegistration, VerifiedPasskeyPrf)> {
        let pk = self
            .host_bridge
            .passkey()
            .ok_or_else(|| PortError::capability_unavailable("passkey bridge required"))?;
        let challenge = random_bytes::<32>()?;
        let out = pk
            .create_credential_typed(&challenge, rp_id, user_id)
            .await?;
        drop(check_passkey_flags(
            &out.credential_id,
            out.user_verified,
            out.prf_enabled,
            "registration",
        )?);
        let (cred_id, reg, prf_opt) = verify_enrolled_passkey_parts(
            &out.credential_id,
            out.user_verified,
            out.prf_enabled,
            out.prf_output,
            |e| forb(format!("passkey: {e}")),
        )?;
        let prf = match prf_opt {
            Some(p) => p,
            None => {
                let a = pk
                    .get_assertion_typed(&challenge, rp_id, &[out.credential_id])
                    .await?;
                validate_typed_assertion(&a)?.1
            }
        };
        Ok((cred_id, reg, prf))
    }

    pub(super) async fn recover_group_checked(
        &self,
        ws: &WorkspaceId,
        gid: GroupId,
        rt: &loro_e2ee::E2eeRuntime,
        entry_id: &str,
        mismatch_err: impl FnOnce() -> PortError,
    ) -> PortResult<bool> {
        let report = Box::pin(rt.recover_group_from_vault(entry_id))
            .await
            .map_err(|e| self.handle_runtime_err(ws, e))?;
        if report.group_id != gid {
            return Err(mismatch_err());
        }
        Ok(report.partial_recovery)
    }

    pub(super) async fn refresh_cached_vault(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        vault_id: &str,
        locator_opt: Option<&str>,
    ) -> PortResult<Option<RecoveryVault>> {
        let cached_opt =
            self.cached_recovery_vault.lock().await.clone().filter(|v| {
                v.vault_id() == vault_id && locator_opt.is_none_or(|l| v.locator() == l)
            });
        let Some(mut cached) = cached_opt else {
            return Ok(None);
        };
        if let Some(idx_ct) = cloud_read_index(cloud, vault_id).await? {
            cached.refresh_index(&idx_ct).map_err(map_vault_err)?;
            *self.cached_recovery_vault.lock().await = Some(cached.clone());
        }
        Ok(Some(cached))
    }

    pub(super) async fn clear_cached_vault_if_matches(&self, vault_id: &str) {
        let mut guard = self.cached_recovery_vault.lock().await;
        if guard.as_ref().is_some_and(|v| v.vault_id() == vault_id) {
            *guard = None;
        }
    }

    pub(super) async fn fetch_workspace_recovery_active(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        ws_id: &str,
        genesis_hash: Option<&str>,
        mid_hint: Option<MembershipId>,
        my_uid: Option<[u8; 32]>,
    ) -> Option<bool> {
        let g = GenesisHash::parse_lowercase_hex(genesis_hash?).ok()?;
        let (_, view) = fetch_and_verify_ledger_from_cloud(self, cloud, ws_id, g.into_bytes())
            .await
            .ok()?;
        Some(ledger_has_recovery_for(&view, mid_hint, my_uid))
    }

    pub(super) async fn commit_pin_and_finish_unlock(
        &self,
        ws: &WorkspaceId,
        genesis: GenesisHash,
        guard: PendingAtRestKeyGuard<'_>,
    ) -> PortResult<()> {
        self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
        self.finish_workspace_unlock_with_guard(ws, guard).await
    }

    pub(super) async fn ensure_workspace_unlocked_with_at_rest(
        &self,
        ws: &WorkspaceId,
        genesis: GenesisHash,
        rt: &loro_e2ee::E2eeRuntime,
    ) -> PortResult<()> {
        if rt.is_locked().await || !self.is_workspace_unlocked(ws) {
            let guard = Box::pin(self.unlock_runtime_with_at_rest_key(ws, rt))
                .await
                .map_err(|e| self.handle_runtime_err(ws, e))?;
            self.commit_pin_and_finish_unlock(ws, genesis, guard)
                .await?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn append_signed_op_with_retry(
        &self,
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
            let (rec_cbor, rec_hash) = sign_ordinary_record_with_rng(
                signing_seed,
                signer_id,
                &view.head(),
                op,
                &mut OsCryptoRng,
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
                    view = fetch_and_verify_ledger_from_cloud(self, cloud, ws_id, gid)
                        .await?
                        .1;
                }
                Err(e) => return Err(e),
            }
        }
        Err(conf("ledger append conflict retries exhausted"))
    }

    pub(super) async fn revoke_recovery_devices(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        ws: &WorkspaceId,
        rt: &loro_e2ee::E2eeRuntime,
        gid: GroupId,
        mid: MembershipId,
        target: RecoveryRevokeTarget,
    ) -> PortResult<()> {
        // Finish or clear any staged rotation left by a previous interrupted revoke before reading the ledger.
        drop(Box::pin(self.run_resume_pending_rotations(rt)).await);
        let (_recs, view) = fetch_and_verify_ledger_from_cloud(self, cloud, &ws.0, gid).await?;
        let snap = view.inspect_state();
        let targets: Vec<[u8; 32]> = snap
            .devices
            .iter()
            .filter(|&(d, v)| {
                v.membership_id == mid
                    && v.kind == DeviceKind::Recovery
                    && match target {
                        RecoveryRevokeTarget::Only(t) => *d == t,
                        RecoveryRevokeTarget::Keep(k) => *d != k,
                    }
            })
            .map(|(d, _)| *d)
            .collect();
        if targets.is_empty() {
            return Ok(());
        }
        if snap
            .members
            .get(&mid)
            .is_some_and(|m| matches!(m.role, Role::Owner | Role::Admin))
        {
            for target_device_id in targets {
                let k = RotationKind::RevokeDeviceAndPublishEpoch { target_device_id };
                let _rot = Box::pin(self.run_rotate_epoch(rt, k))
                    .await
                    .map_err(|e| self.handle_runtime_err(ws, e))?;
            }
            return Ok(());
        }
        let custody = self.unseal_workspace_custody(ws).await?;
        let mut v = view;
        for target in targets {
            v = Box::pin(self.append_signed_op_with_retry(
                cloud,
                &ws.0,
                gid,
                v,
                &custody.secrets.signature_seed,
                &custody.device_id,
                &Operation::RevokeDevice { target },
                None,
                None,
            ))
            .await?;
        }
        Ok(())
    }
}

pub(super) fn rp_id_from_locator(locator: &str) -> PortResult<String> {
    url::Url::parse(locator)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .map(|h| h.trim_matches(|c| c == '[' || c == ']').to_string())
        .filter(|h| !h.is_empty())
        .ok_inv("cannot derive passkey rpId from recovery service locator")
}

pub(super) fn encode_cred_id_b64(credential_id: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(credential_id)
}

pub(super) fn verify_passkey_prf_bytes(
    cred_id_b64: &str,
    user_verified: bool,
    prf_output: [u8; 32],
) -> Result<VerifiedPasskeyPrf, VaultError> {
    let prf = Zeroizing::new(prf_output);
    verify_passkey_prf(cred_id_b64, user_verified, Some(prf.as_slice()))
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
    Ok(encode_cred_id_b64(cred))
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

pub(super) fn verify_enrolled_passkey_parts(
    cred_id: &[u8],
    uv: bool,
    prf_enabled: bool,
    prf_output: Option<[u8; 32]>,
    on_err: impl Fn(VaultError) -> PortError,
) -> PortResult<(
    String,
    VerifiedPasskeyRegistration,
    Option<VerifiedPasskeyPrf>,
)> {
    let cred_b64 = encode_cred_id_b64(cred_id);
    let reg = verify_passkey_registration(&cred_b64, prf_enabled).map_err(&on_err)?;
    let prf = prf_output
        .map(|b| verify_passkey_prf_bytes(&cred_b64, uv, b).map_err(&on_err))
        .transpose()?;
    Ok((cred_b64, reg, prf))
}

/// Newest stored password wraps with their generations, latest first. The index revision bounds
/// the generation, so this needs no master key.
async fn load_password_wraps(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    index_revision: Option<u64>,
    limit: usize,
) -> PortResult<Vec<(u64, VaultCiphertext)>> {
    let mut found = Vec::new();
    for generation in (0..password_slot_count(index_revision.unwrap_or(0))).rev() {
        let eid = password_wrap_entry_id(vault_id, generation).map_err(map_vault_err)?;
        if let Some(entry) = cloud_read_entry(cloud, vault_id, &eid).await? {
            found.push((generation, entry));
            if found.len() == limit {
                break;
            }
        }
    }
    Ok(found)
}

async fn cloud_read_ct(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ep: Ep,
    label: &str,
) -> PortResult<Option<VaultCiphertext>> {
    let val = cloud.call_e2ee_endpoint(ep).await?;
    if val.is_null() {
        return Ok(None);
    }
    let dto: RecoveryVaultCiphertextDto =
        serde_json::from_value(val).map_err(|e| unavail(format!("decode {label}: {e}")))?;
    dto.to_core()
        .map(Some)
        .map_err(|e| forb(format!("invalid vault ciphertext: {e}")))
}

pub(super) async fn cloud_read_entry(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    entry_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    cloud_read_ct(
        cloud,
        Ep::E2eeRecoveryVaultReadEntry {
            vault_id: vault_id.into(),
            entry_id: entry_id.into(),
        },
        "e2eeRecoveryVault:readEntry",
    )
    .await
}

pub(super) async fn cloud_read_index(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
) -> PortResult<Option<VaultCiphertext>> {
    cloud_read_ct(
        cloud,
        Ep::E2eeRecoveryVaultReadIndex {
            vault_id: vault_id.into(),
        },
        "e2eeRecoveryVault:readIndex",
    )
    .await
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
    if cloud
        .call_e2ee_endpoint(ep)
        .await?
        .get("ok")
        .and_then(Value::as_bool)
        == Some(false)
    {
        return Err(unavail("e2eeRecoveryVault:putImmutable returned ok=false"));
    }
    Ok(())
}

fn pin_dto(
    pin: &loro_e2ee::loro_e2ee_core::protocol::vault::IndexPin,
) -> RecoveryVaultIndexVersionDto {
    RecoveryVaultIndexVersionDto {
        revision: pin.revision,
        digest: pin.digest.clone(),
    }
}

async fn cloud_cas_index(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    update: &IndexUpdate,
) -> PortResult<()> {
    let ep = Ep::E2eeRecoveryVaultCompareAndSwapIndex {
        vault_id: vault_id.into(),
        expected: update.expected_pin.as_ref().map(pin_dto),
        next: RecoveryVaultCiphertextDto::from_core(&update.ciphertext),
        referenced_entry_ids: update.referenced_entry_ids.clone(),
    };
    let reply = cloud.call_e2ee_endpoint(ep).await?;
    if reply
        .get("outcome")
        .or_else(|| reply.get("status"))
        .and_then(Value::as_str)
        .is_some_and(|s| s.eq_ignore_ascii_case("conflict"))
    {
        return Err(conf("e2eeRecoveryVault index CAS conflict"));
    }
    Ok(())
}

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

pub(super) async fn cloud_call_unit(cloud: &Arc<dyn E2eeCloudRpcPort>, ep: Ep) -> PortResult<()> {
    drop(cloud.call_e2ee_endpoint(ep).await?);
    Ok(())
}

pub(super) async fn cloud_delete_unreferenced(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    entry_id: &str,
    update: &IndexUpdate,
) -> PortResult<()> {
    cloud_call_unit(
        cloud,
        Ep::E2eeRecoveryVaultDeleteUnreferenced {
            vault_id: vault_id.into(),
            entry_id: entry_id.into(),
            expected_index: pin_dto(&update.new_pin),
        },
    )
    .await
}

pub(super) async fn cloud_finish_replacement(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    old_vid: &str,
    new_vid: &str,
) -> PortResult<()> {
    cloud_call_unit(
        cloud,
        Ep::E2eeRecoveryVaultFinishReplacement {
            old_vault_id: old_vid.into(),
            new_vault_id: new_vid.into(),
        },
    )
    .await
}

pub(super) async fn cloud_has_account_vault(cloud: &Arc<dyn E2eeCloudRpcPort>) -> PortResult<bool> {
    cloud
        .call_e2ee_endpoint(Ep::E2eeRecoveryVaultHasAccountVault)
        .await?
        .get("exists")
        .and_then(Value::as_bool)
        .ok_or_else(|| unavail("missing boolean 'exists' field"))
}

pub(super) async fn cloud_replacement_state(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
) -> PortResult<(Option<String>, Option<String>)> {
    let r = cloud
        .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReplacementState)
        .await?;
    Ok((
        trim_non_empty(r.get("current").unwrap_or(&serde_json::Value::Null)).map(ToOwned::to_owned),
        trim_non_empty(r.get("replacing").unwrap_or(&serde_json::Value::Null))
            .map(ToOwned::to_owned),
    ))
}

pub(super) async fn probe_cloud_vault_slots(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    check_file: bool,
    check_password: bool,
) -> PortResult<(bool, bool)> {
    let has_file = !check_file || cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
    let has_password = if check_password {
        let rev = cloud_read_index(cloud, vault_id).await?.map(|i| i.revision);
        !load_password_wraps(cloud, vault_id, rev, 1)
            .await?
            .is_empty()
    } else {
        true
    };
    Ok((has_file, has_password))
}

pub(super) async fn open_cloud_vault(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    locator: &str,
    cred: &VaultUnlockCred<'_>,
) -> Result<RecoveryVault, CloudVaultOpenError> {
    let idx = cloud_read_index(cloud, vault_id).await?;
    Ok(match cred {
        VaultUnlockCred::File(fb) => {
            let entry = cloud_read_entry(cloud, vault_id, vault_id)
                .await?
                .ok_or(CloudVaultOpenError::MissingFileSlot)?;
            RecoveryVault::open_with_file(fb, locator, &entry, idx.as_ref(), None)?
        }
        VaultUnlockCred::Password(pw) => {
            let idx = idx.ok_or(CloudVaultOpenError::MissingIndex)?;
            let owned = load_password_wraps(cloud, vault_id, Some(idx.revision), 2).await?;
            let refs: Vec<(u64, &VaultCiphertext)> = owned.iter().map(|(g, e)| (*g, e)).collect();
            let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
            RecoveryVault::open_with_password(vault_id, locator, pw, &refs, &idx, None, has_file)?
        }
        VaultUnlockCred::Passkey(verified) => {
            let eid = passkey_entry_id(vault_id, verified.credential_id())?;
            let wrap = cloud_read_entry(cloud, vault_id, &eid)
                .await?
                .ok_or(CloudVaultOpenError::MissingPasskeyWrap)?;
            let has_file = cloud_read_entry(cloud, vault_id, vault_id).await?.is_some();
            RecoveryVault::open_with_passkey(
                vault_id,
                locator,
                verified,
                &wrap,
                idx.as_ref(),
                None,
                has_file,
            )?
        }
    })
}

pub(super) enum VaultCreateSpec {
    File,
    Password(Zeroizing<String>),
    Passkey {
        vault_id: String,
        reg: VerifiedPasskeyRegistration,
        prf: VerifiedPasskeyPrf,
        label: String,
    },
}

pub(super) async fn create_and_upload_vault(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    locator: &str,
    spec: VaultCreateSpec,
    reserve_replacement: bool,
    on_file: impl FnOnce(&[u8]) -> PortResult<()>,
) -> Result<VaultCredBundle, CloudVaultOpenError> {
    let kdf = Argon2idParams::recovery_vault_v1();
    let (vault, ct, idx_opt, file, password, prf) = match spec {
        VaultCreateSpec::File => {
            let (v, b, ct) = RecoveryVault::create_with_file(locator, &mut OsCryptoRng)?;
            (v, ct, None, Some(b), None, None)
        }
        VaultCreateSpec::Password(pw) => {
            let (v, ct, idx) =
                RecoveryVault::create_with_password(locator, &pw, &kdf, &mut OsCryptoRng)?;
            (v, ct, Some(idx), None, Some(pw), None)
        }
        VaultCreateSpec::Passkey {
            vault_id,
            reg,
            prf,
            label,
        } => {
            let (v, ct, idx) = RecoveryVault::create_with_passkey(
                &vault_id,
                locator,
                &reg,
                &prf,
                &label,
                &mut OsCryptoRng,
            )?;
            (v, ct, Some(idx), None, None, Some(prf))
        }
    };
    if let Some(ref fb) = file {
        on_file(fb)?;
    }
    if reserve_replacement {
        let ep = Ep::E2eeRecoveryVaultReserveReplacementVault {
            vault_id: vault.vault_id().into(),
        };
        cloud_call_unit(cloud, ep).await?;
    }
    cloud_put_and_optional_cas(cloud, vault.vault_id(), &ct, idx_opt.as_ref()).await?;
    Ok(VaultCredBundle {
        vault_id: vault.vault_id().to_string(),
        vault,
        file,
        password,
        prf,
    })
}

pub(super) async fn create_and_upload_recovery_file(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault: &mut RecoveryVault,
    on_file: impl FnOnce(&[u8]) -> PortResult<()>,
) -> Result<Zeroizing<Vec<u8>>, CloudVaultOpenError> {
    let (file_bytes, ct) = vault.create_recovery_file(&mut OsCryptoRng)?;
    on_file(&file_bytes)?;
    cloud_put_entry(cloud, vault.vault_id(), &ct).await?;
    Ok(file_bytes)
}

pub(super) async fn vault_set_password_and_upload(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault: &mut RecoveryVault,
    new_password: &str,
) -> Result<(), CloudVaultOpenError> {
    let kdf = Argon2idParams::recovery_vault_v1();
    let (pw_ct, idx) = vault.set_password(new_password, &kdf, &mut OsCryptoRng)?;
    Ok(cloud_put_and_optional_cas(cloud, vault.vault_id(), &pw_ct, Some(&idx)).await?)
}

pub(super) async fn vault_add_passkey_and_upload(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault: &mut RecoveryVault,
    reg: &VerifiedPasskeyRegistration,
    prf: &VerifiedPasskeyPrf,
    label: &str,
) -> Result<(), CloudVaultOpenError> {
    let (prf_ct, idx_opt) = vault.add_passkey(reg, prf, label, &mut OsCryptoRng)?;
    Ok(cloud_put_and_optional_cas(cloud, vault.vault_id(), &prf_ct, idx_opt.as_ref()).await?)
}

pub(super) async fn vault_remove_slot_and_cas(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault: &mut RecoveryVault,
    passkey_entry_id: Option<&str>,
) -> Result<(String, IndexUpdate), CloudVaultOpenError> {
    let (removed, idx) = match passkey_entry_id {
        Some(eid) => (
            eid.to_string(),
            vault.remove_passkey(eid, &mut OsCryptoRng)?,
        ),
        None => {
            let (r, idx) = vault.remove_password(&mut OsCryptoRng)?;
            (r.entry_id, idx)
        }
    };
    cloud_cas_index(cloud, vault.vault_id(), &idx).await?;
    Ok((removed, idx))
}

pub(super) struct VaultCredBundle {
    pub(super) vault_id: String,
    pub(super) vault: RecoveryVault,
    pub(super) file: Option<Zeroizing<Vec<u8>>>,
    pub(super) password: Option<Zeroizing<String>>,
    pub(super) prf: Option<VerifiedPasskeyPrf>,
}

impl VaultCredBundle {
    pub(super) fn as_cred(&self) -> Option<VaultUnlockCred<'_>> {
        if let Some(ref fb) = self.file {
            Some(VaultUnlockCred::File(fb))
        } else if let Some(ref pw) = self.password {
            Some(VaultUnlockCred::Password(pw))
        } else {
            self.prf.as_ref().map(VaultUnlockCred::Passkey)
        }
    }
}

pub(super) enum VaultUnlockCred<'a> {
    Password(&'a str),
    File(&'a [u8]),
    Passkey(&'a VerifiedPasskeyPrf),
}

pub(super) async fn unlock_runtime_with_cred(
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

pub(super) struct AccountE2eeWorkspaceRow {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) genesis_hash: Option<String>,
    pub(super) member_id_hint: Option<MembershipId>,
}

impl AccountE2eeWorkspaceRow {
    pub(super) fn parsed_genesis(&self) -> Option<GenesisHash> {
        self.genesis_hash
            .as_deref()
            .and_then(|gh| GenesisHash::parse_lowercase_hex(gh).ok())
    }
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
        let uid = m
            .get("userId")
            .and_then(serde_json::Value::as_str)
            .or_else(|| {
                m.get("user")
                    .and_then(|v| v.get("id"))
                    .and_then(serde_json::Value::as_str)
            });
        if uid == Some(acct)
            && let Some(mid) = decode_member_id_hex(m.get("membershipId").or_else(|| m.get("id")))
        {
            return Some(mid);
        }
    }
    None
}

fn trim_non_empty(v: &Value) -> Option<&str> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty())
}

pub(super) async fn list_account_e2ee_workspaces(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    account_id: Option<&str>,
) -> PortResult<Vec<AccountE2eeWorkspaceRow>> {
    let val = cloud.call_e2ee_endpoint(Ep::E2eeMembersWorkspaces).await?;
    let items = val
        .as_array()
        .or_else(|| val.get("workspaces").and_then(Value::as_array))
        .into_iter()
        .flatten();
    let mut rows = Vec::new();
    for item in items {
        let Some(id) =
            trim_non_empty(item.get("id").unwrap_or(&serde_json::Value::Null)).or_else(|| {
                trim_non_empty(item.get("workspaceId").unwrap_or(&serde_json::Value::Null))
            })
        else {
            continue;
        };
        if item
            .get("contentMode")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|m| m != "e2ee")
        {
            continue;
        }
        rows.push(AccountE2eeWorkspaceRow {
            id: id.to_string(),
            name: trim_non_empty(item.get("name").unwrap_or(&serde_json::Value::Null))
                .unwrap_or(id)
                .to_string(),
            genesis_hash: trim_non_empty(
                item.get("genesisHash").unwrap_or(&serde_json::Value::Null),
            )
            .map(ToOwned::to_owned),
            member_id_hint: member_id_hint(item, account_id),
        });
    }
    Ok(rows)
}

pub(super) fn parse_account_security_events(reply: &Value) -> Vec<(String, String, i64)> {
    reply
        .get("events")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(idx, item)| {
            let kind = item.get("kind").and_then(Value::as_str)?;
            let at = item
                .get("occurredAt")
                .and_then(Value::as_i64)
                .unwrap_or_default();
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("{kind}:{at}:{idx}"));
            Some((id, kind.to_string(), at))
        })
        .collect()
}

pub(super) async fn fetch_account_security_events_raw(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    cursor: Option<String>,
    limit: Option<i64>,
) -> PortResult<Value> {
    cloud
        .call_e2ee_endpoint(Ep::AccountSecurityEventsList { cursor, limit })
        .await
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

pub(super) async fn resolve_genesis_record_bytes(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_hash: &str,
) -> PortResult<Vec<u8>> {
    let gid = GenesisHash::parse_lowercase_hex(genesis_hash)?.into_bytes();
    let page = cloud
        .call_e2ee_endpoint(Ep::E2eeWorkspacesHistory {
            workspace_id: ws.0.clone(),
            from_index: 0,
            limit: Some(1),
        })
        .await?;
    let rec_hex = page
        .get("recordsHex")
        .unwrap_or(&serde_json::Value::Null)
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

pub(super) async fn fetch_and_verify_ledger_from_cloud(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    workspace_id: &str,
    gid: GroupId,
) -> PortResult<(Vec<Vec<u8>>, LedgerView)> {
    let (records, view, _) =
        fetch_and_verify_ledger_with_position(engine, cloud, workspace_id, gid).await?;
    Ok((records, view))
}

pub(super) async fn fetch_and_verify_ledger_with_position(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    workspace_id: &str,
    gid: GroupId,
) -> PortResult<(Vec<Vec<u8>>, LedgerView, Option<String>)> {
    let (mut all_records, mut position, mut from_index) = (Vec::new(), None, 0usize);
    for _page in 0..64 {
        let reply = cloud
            .call_e2ee_endpoint(Ep::E2eeWorkspacesHistory {
                workspace_id: workspace_id.into(),
                from_index: from_index as u64,
                limit: None,
            })
            .await?;
        let Some(batch) = reply
            .get("recordsHex")
            .and_then(serde_json::Value::as_array)
            .filter(|b| !b.is_empty())
        else {
            break;
        };
        from_index = from_index.saturating_add(batch.len());
        // Only the history service can supply the offset for a later "after" read.
        position = reply
            .get("position")
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .filter(|p| p.starts_with(&format!("p1:{workspace_id}:{from_index}:")))
            .map(str::to_owned);
        for hex_val in batch {
            let h = hex_val
                .as_str()
                .ok_forb("non-string recordHex in ledger history")?;
            all_records.push(hex::decode(h).err_forb("invalid hex record in ledger history")?);
        }
        if reply
            .get("nextCursor")
            .is_none_or(serde_json::Value::is_null)
        {
            break;
        }
    }
    let Some(tip_record) = all_records.last() else {
        return Err(nf("workspace ledger history is empty"));
    };
    let prof = ProtocolProfile::LODY_V1;
    let last_hash = hash_record_bytes(tip_record, &prof).err_forb("hash tip")?;
    let slices: Vec<&[u8]> = all_records.iter().map(Vec::as_slice).collect();
    let view = engine
        .verifier
        .verify_ledger(
            gid,
            &slices,
            LedgerTip {
                head: last_hash,
                length: all_records.len() as u64,
            },
            &prof,
        )
        .err_forb("verify ledger")?;
    Ok((all_records, view, position))
}
