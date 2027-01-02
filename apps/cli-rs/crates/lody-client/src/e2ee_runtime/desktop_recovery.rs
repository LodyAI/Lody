//! Desktop E2EE recovery adapters over `loro_e2ee` / `recovery_core`.
//!
//! File dialogs and native passkey prompts stay in Electron Main as thin reverse-RPC
//! host calls; `.lodyrecovery` files are read/written directly here at 0600 so file
//! secrets never cross Main or renderer IPC.

use super::LoroE2eeRuntimeEngine;
use super::custody::write_atomic_0600;
use super::recovery_core::{
    AccountE2eeWorkspaceRow, CloudVaultOpenError, RecoveryRevokeTarget, VaultCreateSpec,
    VaultCredBundle, VaultUnlockCred, cloud_call_unit, cloud_delete_unreferenced,
    cloud_finish_replacement, cloud_has_account_vault, cloud_replacement_state,
    create_and_upload_recovery_file, create_and_upload_vault, encode_cred_id_b64,
    fetch_account_security_events_raw, list_account_e2ee_workspaces, open_cloud_vault,
    parse_account_security_events, probe_cloud_vault_slots, resolve_genesis_record_bytes,
    unlock_runtime_with_cred, vault_add_passkey_and_upload, vault_remove_slot_and_cas,
    vault_set_password_and_upload, verify_enrolled_passkey_parts, verify_passkey_prf_bytes,
};
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint as Ep;
use crate::util::random_bytes;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    RecoveryVault, VaultError, VerifiedPasskeyPrf, VerifiedPasskeyRegistration,
    normalize_recovery_password, open_recovery_file,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

const DESKTOP_PASSKEY_RP_ID: &str = "lody.ai";
const VAULT_PRF_INPUT: &[u8] = b"lody-e2ee/vault-v1/prf-input\0";
const DEFAULT_RECOVERY_FILENAME: &str = "lody-recovery.lodyrecovery";
const MAX_RECOVERY_FILE_BYTES: usize = 4096;
const MAX_RECOVERY_BUNDLE_INSPECT_BYTES: usize = 256 * 1024;
const MOBILE_RECOVERY_BUNDLE_KIND: &str = "lody-e2ee-recovery-bundle";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopMethodsSummary {
    has_file: bool,
    has_password: bool,
    has_passkey: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopWorkspaceRecoveryMeta {
    entry_id: String,
    genesis_hash: String,
    recovery_device_id: String,
    verified_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopRecoveryMeta {
    vault_id: Option<String>,
    methods: DesktopMethodsSummary,
    replacing_vault_id: Option<String>,
    replacing_methods: Option<DesktopMethodsSummary>,
    workspaces: BTreeMap<String, DesktopWorkspaceRecoveryMeta>,
    #[serde(default)]
    replacing_admitted_r: BTreeMap<String, String>,
}

#[derive(Clone, Copy)]
enum DesktopUnlockMethod {
    File,
    Password,
    Passkey,
}

fn rec_err(kind: PortErrorKind, code: &str) -> PortError {
    PortError::new(kind, format!("e2ee_recovery_{code}"))
}
fn inv_rec() -> PortError {
    rec_err(PortErrorKind::InvalidInput, "invalid-input")
}
fn missing_rec() -> PortError {
    rec_err(PortErrorKind::NotFound, "missing")
}
fn forb_rec() -> PortError {
    rec_err(PortErrorKind::Forbidden, "authentication")
}
fn cancelled() -> Value {
    json!({ "outcome": "cancelled" })
}

trait DesktopResExt<T> {
    fn map_cloud(self) -> PortResult<T>;
}
impl<T> DesktopResExt<T> for PortResult<T> {
    fn map_cloud(self) -> PortResult<T> {
        self.map_err(map_cloud_err)
    }
}

fn map_vault_code(err: VaultError) -> PortError {
    match err {
        VaultError::InvalidInput => rec_err(PortErrorKind::InvalidInput, "invalid-input"),
        VaultError::RngFailed => rec_err(PortErrorKind::Unavailable, "random-unavailable"),
        VaultError::AuthenticationFailed | VaultError::LocatorMismatch => {
            rec_err(PortErrorKind::Forbidden, "authentication")
        }
        VaultError::Rollback => rec_err(PortErrorKind::Forbidden, "rollback"),
        VaultError::Conflict => rec_err(PortErrorKind::Conflict, "conflict"),
        VaultError::PrfUnavailable => rec_err(PortErrorKind::Unavailable, "prf-unavailable"),
        VaultError::LastMethod => rec_err(PortErrorKind::Conflict, "last-method"),
    }
}

fn map_cloud_err(err: PortError) -> PortError {
    match err.kind {
        PortErrorKind::Unavailable
        | PortErrorKind::Timeout
        | PortErrorKind::Unauthorized
        | PortErrorKind::CapabilityUnavailable
        | PortErrorKind::EntitlementReadOnly
        | PortErrorKind::Internal => rec_err(PortErrorKind::Unavailable, "unavailable"),
        PortErrorKind::Conflict => rec_err(PortErrorKind::Conflict, "conflict"),
        PortErrorKind::InvalidInput => rec_err(PortErrorKind::InvalidInput, "invalid-input"),
        PortErrorKind::NotFound => rec_err(PortErrorKind::NotFound, "missing"),
        PortErrorKind::Forbidden => rec_err(PortErrorKind::Forbidden, "authentication"),
    }
}

fn map_open_err(err: CloudVaultOpenError) -> PortError {
    match err {
        CloudVaultOpenError::Cloud(e) => map_cloud_err(e),
        CloudVaultOpenError::Vault(e) => map_vault_code(e),
        CloudVaultOpenError::MissingFileSlot
        | CloudVaultOpenError::MissingIndex
        | CloudVaultOpenError::MissingPasskeyWrap => {
            rec_err(PortErrorKind::Forbidden, "authentication")
        }
    }
}

fn map_runtime_vault_unlock_err(err: loro_e2ee::RuntimeError) -> PortError {
    use loro_e2ee::{BackendError, RuntimeError};
    match err {
        RuntimeError::Backend(
            BackendError::Network(_)
            | BackendError::RateLimited
            | BackendError::Unsupported(_)
            | BackendError::Protocol(_)
            | BackendError::Unauthorized(_),
        )
        | RuntimeError::Keyring(_)
        | RuntimeError::ClockSkewOrUnavailable(_) => {
            rec_err(PortErrorKind::Unavailable, "unavailable")
        }
        RuntimeError::Backend(BackendError::Conflict) | RuntimeError::Conflict(_) => {
            rec_err(PortErrorKind::Conflict, "conflict")
        }
        RuntimeError::Store(_) => rec_err(PortErrorKind::Internal, "storage"),
        RuntimeError::InvalidInput(_) => rec_err(PortErrorKind::InvalidInput, "invalid-input"),
        RuntimeError::Backend(BackendError::NotFound)
        | RuntimeError::Protocol(_)
        | RuntimeError::Unauthorized(_)
        | RuntimeError::CorruptCustody(_)
        | RuntimeError::MissingKey(_) => rec_err(PortErrorKind::Forbidden, "authentication"),
        _ => rec_err(PortErrorKind::Internal, "failed"),
    }
}

fn parse_method(
    raw: Option<&str>,
    default: DesktopUnlockMethod,
) -> PortResult<DesktopUnlockMethod> {
    match raw {
        None => Ok(default),
        Some("file") => Ok(DesktopUnlockMethod::File),
        Some("password") => Ok(DesktopUnlockMethod::Password),
        Some("passkey") => Ok(DesktopUnlockMethod::Passkey),
        Some(_) => Err(inv_rec()),
    }
}

fn p_str<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str)
}
fn ws_outcome(ws_id: &str, ok: bool) -> Value {
    json!({ "workspaceId": ws_id, "outcome": if ok { "Committed" } else { "Failed" }, "recoverable": ok })
}

fn validate_passkey_label(raw: Option<&str>, fallback: &str) -> PortResult<String> {
    let collapsed: String = raw
        .unwrap_or(fallback)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    // Match the 64-character desktop limit while respecting core's 128-byte UTF-8 ceiling.
    if collapsed.is_empty() || collapsed.chars().count() > 64 || collapsed.len() > 128 {
        return Err(inv_rec());
    }
    Ok(collapsed)
}

fn validate_password(raw: Option<&str>) -> PortResult<Zeroizing<String>> {
    let pw = raw.ok_or_else(inv_rec)?;
    drop(normalize_recovery_password(pw).map_err(map_vault_code)?);
    Ok(Zeroizing::new(pw.to_string()))
}

fn account_meta_path(engine: &LoroE2eeRuntimeEngine, account_id: &str) -> Option<PathBuf> {
    let dir = engine.scoped_dir()?;
    let hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    Some(
        dir.join("e2ee_desktop_recovery")
            .join(format!("{hash}.json")),
    )
}

fn load_account_meta(engine: &LoroE2eeRuntimeEngine, account_id: &str) -> DesktopRecoveryMeta {
    account_meta_path(engine, account_id)
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_account_meta(
    engine: &LoroE2eeRuntimeEngine,
    account_id: &str,
    meta: &DesktopRecoveryMeta,
) -> PortResult<()> {
    let Some(path) = account_meta_path(engine, account_id) else {
        return Ok(());
    };
    let encoded =
        serde_json::to_vec_pretty(meta).map_err(|_| rec_err(PortErrorKind::Internal, "storage"))?;
    write_atomic_0600(&path, &encoded).map_err(|_| rec_err(PortErrorKind::Unavailable, "storage"))
}

fn sync_meta_from_vault(meta: &mut DesktopRecoveryMeta, vault: &RecoveryVault, is_replacing: bool) {
    let summary = DesktopMethodsSummary {
        has_file: vault.has_recovery_file(),
        has_password: vault.index().password.is_some(),
        has_passkey: Some(!vault.index().passkeys.is_empty()),
    };
    if is_replacing {
        meta.replacing_vault_id = Some(vault.vault_id().to_string());
        meta.replacing_methods = Some(summary);
    } else {
        meta.vault_id = Some(vault.vault_id().to_string());
        meta.methods = summary;
    }
}

fn save_recovery_file_atomic(path: &Path, bytes: &[u8], locator: &str) -> PortResult<()> {
    write_atomic_0600(path, bytes).map_err(|_| rec_err(PortErrorKind::Unavailable, "storage"))?;
    let readback = read_recovery_file_bounded(path)?;
    open_recovery_file(&readback, locator).map_err(map_vault_code)?;
    Ok(())
}

fn read_recovery_file_bounded(path: &Path) -> PortResult<Zeroizing<Vec<u8>>> {
    let mut f = fs::File::open(path).map_err(|_| rec_err(PortErrorKind::Unavailable, "storage"))?;
    let mut buf = Zeroizing::new(Vec::new());
    (&mut f)
        .take((MAX_RECOVERY_BUNDLE_INSPECT_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|_| rec_err(PortErrorKind::Unavailable, "storage"))?;
    if buf.is_empty() || buf.len() > MAX_RECOVERY_BUNDLE_INSPECT_BYTES {
        return Err(inv_rec());
    }
    if is_mobile_recovery_bundle_json(&buf) {
        return Err(rec_err(PortErrorKind::InvalidInput, "mobile-bundle"));
    }
    if buf.len() > MAX_RECOVERY_FILE_BYTES {
        return Err(inv_rec());
    }
    Ok(buf)
}

fn is_mobile_recovery_bundle_json(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let trimmed = text.trim_start();
    trimmed.starts_with('{')
        && serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|v| v.get("kind").and_then(Value::as_str).map(str::to_owned))
            .as_deref()
            == Some(MOBILE_RECOVERY_BUNDLE_KIND)
}

async fn refresh_desktop_plan_methods(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vid: Option<&String>,
    cached_vid: &mut Option<String>,
    cached_methods: Option<&DesktopMethodsSummary>,
) -> PortResult<Option<DesktopMethodsSummary>> {
    let Some(vid) = vid else {
        return Ok(None);
    };
    let known_pk = (cached_vid.as_deref() == Some(vid.as_str()))
        .then(|| cached_methods.and_then(|m| m.has_passkey))
        .flatten();
    let (has_file, has_password) = probe_cloud_vault_slots(cloud, vid, true, true)
        .await
        .map_cloud()?;
    *cached_vid = Some(vid.clone());
    Ok(Some(DesktopMethodsSummary {
        has_file,
        has_password,
        has_passkey: known_pk,
    }))
}

fn passkeys_json(vault: &RecoveryVault) -> Vec<Value> {
    vault
        .index()
        .passkeys
        .iter()
        .map(|p| json!({ "entryId": p.entry_id, "label": p.label }))
        .collect()
}

async fn authenticate_desktop_passkey_prf(
    pk: &dyn crate::host_bridge::PasskeyAssertionPort,
    allow_ids: &[Vec<u8>],
) -> PortResult<Option<(Vec<u8>, VerifiedPasskeyPrf)>> {
    let Some(assert_out) = pk
        .authenticate_vault_passkey(DESKTOP_PASSKEY_RP_ID, VAULT_PRF_INPUT, allow_ids)
        .await?
    else {
        return Ok(None);
    };
    let cred_id = encode_cred_id_b64(&assert_out.credential_id);
    let prf_bytes = assert_out
        .prf_output
        .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
    let verified = verify_passkey_prf_bytes(&cred_id, assert_out.user_verified, prf_bytes)
        .map_err(map_vault_code)?;
    Ok(Some((assert_out.user_handle.unwrap_or_default(), verified)))
}

async fn desktop_enroll_passkey(
    engine: &LoroE2eeRuntimeEngine,
    vault_id: &str,
    exclude_ids: &[Vec<u8>],
) -> PortResult<Option<(VerifiedPasskeyRegistration, VerifiedPasskeyPrf)>> {
    let pk = engine
        .host_bridge
        .passkey()
        .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
    let user_handle = hex::decode(vault_id).map_err(|_| inv_rec())?;
    let Some(reg_out) = pk
        .register_vault_passkey(
            DESKTOP_PASSKEY_RP_ID,
            &user_handle,
            "Lody recovery vault",
            VAULT_PRF_INPUT,
            exclude_ids,
        )
        .await?
    else {
        return Ok(None);
    };
    let (_, reg, prf_opt) = verify_enrolled_passkey_parts(
        &reg_out.credential_id,
        reg_out.user_verified,
        reg_out.prf_enabled,
        reg_out.prf_output,
        map_vault_code,
    )?;
    let prf = match prf_opt {
        Some(p) => p,
        None => {
            let Some((_, verified)) =
                authenticate_desktop_passkey_prf(pk, &[reg_out.credential_id]).await?
            else {
                return Ok(None);
            };
            verified
        }
    };
    Ok(Some((reg, prf)))
}

async fn desktop_unlock_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    payload: &Value,
    default_method: DesktopUnlockMethod,
    password_opt: Option<&str>,
    expected_vault_id: Option<&str>,
) -> PortResult<Option<(String, Box<VaultCredBundle>)>> {
    let method = parse_method(p_str(payload, "method"), default_method)?;
    let locator = engine.resolve_locator(None, None)?;
    let (vault_id, file, password, prf) = match method {
        DesktopUnlockMethod::File => {
            let Some(path_str) = engine
                .recovery_file_dialog()?
                .choose_open_path()
                .await
                .map_cloud()?
            else {
                return Ok(None);
            };
            let bytes = read_recovery_file_bounded(Path::new(&path_str))?;
            let vid = open_recovery_file(&bytes, &locator)
                .map_err(map_vault_code)?
                .vault_id()
                .to_string();
            if expected_vault_id.is_some_and(|exp| vid != exp) {
                return Err(forb_rec());
            }
            (vid, Some(bytes), None, None)
        }
        DesktopUnlockMethod::Password => {
            let pw = Zeroizing::new(password_opt.ok_or_else(inv_rec)?.to_string());
            let vid = match expected_vault_id {
                Some(exp) => exp.to_string(),
                None => cloud_replacement_state(cloud)
                    .await
                    .map_cloud()?
                    .0
                    .ok_or_else(missing_rec)?,
            };
            (vid, None, Some(pw), None)
        }
        DesktopUnlockMethod::Passkey => {
            let pk = engine
                .host_bridge
                .passkey()
                .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
            let Some((uh, verified)) = authenticate_desktop_passkey_prf(pk, &[]).await? else {
                return Ok(None);
            };
            let vid = match expected_vault_id {
                Some(exp) => exp.to_string(),
                None if uh.len() == 32 => hex::encode(&uh),
                None => cloud_replacement_state(cloud)
                    .await
                    .map_cloud()?
                    .0
                    .ok_or_else(missing_rec)?,
            };
            (vid, None, None, Some(verified))
        }
    };
    let cred = match (&file, &password, &prf) {
        (Some(f), _, _) => VaultUnlockCred::File(f),
        (_, Some(pw), _) => VaultUnlockCred::Password(pw),
        (_, _, Some(pk)) => VaultUnlockCred::Passkey(pk),
        (None, None, None) => {
            lody_telemetry::tracing::error!("desktop unlock resolved with no credential variant");
            return Err(PortError::new(
                PortErrorKind::Internal,
                "missing_unlock_credential",
            ));
        }
    };
    let vault = open_cloud_vault(cloud, &vault_id, &locator, &cred)
        .await
        .map_err(map_open_err)?;
    Ok(Some((
        locator,
        Box::new(VaultCredBundle {
            vault_id,
            vault,
            file,
            password,
            prf,
        }),
    )))
}

struct DesktopCoveredWs {
    ws: WorkspaceId,
    genesis_hash: String,
    gid: [u8; 32],
    rt: Arc<loro_e2ee::E2eeRuntime>,
    member: loro_e2ee::loro_e2ee_core::protocol::ledger::MembershipId,
}

fn decode_hex_32_opt(s: &str) -> Option<[u8; 32]> {
    hex::decode(s).ok().and_then(|v| v.try_into().ok())
}

fn ledger_recovery_status(
    has_active_r: Option<bool>,
    meta: Option<&DesktopWorkspaceRecoveryMeta>,
) -> Value {
    match (has_active_r, meta) {
        (Some(true), Some(m)) => json!({ "kind": "verified", "update": m.verified_at }),
        (Some(true), None) => json!({ "kind": "saved" }),
        (Some(false), Some(_)) => json!({ "kind": "revoked" }),
        (Some(false), None) => json!({ "kind": "notSet" }),
        (None, _) => json!({ "kind": "unknown" }),
    }
}

impl LoroE2eeRuntimeEngine {
    pub(super) fn clear_cached_vault_sync(&self) -> (bool, bool) {
        let v = self
            .cached_recovery_vault
            .try_lock()
            .map(|mut g| *g = None)
            .is_ok();
        let s = self
            .cached_vault_state
            .try_lock()
            .map(|mut g| *g = None)
            .is_ok();
        (v, s)
    }

    pub(super) async fn clear_cached_vault_async(&self, v_done: bool, s_done: bool) {
        if !v_done {
            *self.cached_recovery_vault.lock().await = None;
        }
        if !s_done {
            *self.cached_vault_state.lock().await = None;
        }
    }

    async fn finish_vault_op(
        &self,
        account_id: &str,
        vault: RecoveryVault,
        out: Value,
    ) -> PortResult<Value> {
        let mut meta = load_account_meta(self, account_id);
        sync_meta_from_vault(&mut meta, &vault, false);
        save_account_meta(self, account_id, &meta)?;
        *self.cached_recovery_vault.lock().await = Some(vault);
        Ok(out)
    }

    async fn default_passkey_label_str(&self) -> String {
        match self.host_bridge.passkey() {
            Some(pk) => pk
                .default_label()
                .await
                .unwrap_or_else(|_| "This device".to_string()),
            None => "This device".to_string(),
        }
    }

    fn recovery_file_dialog(&self) -> PortResult<&dyn crate::host_bridge::RecoveryFileDialogPort> {
        self.host_bridge
            .recovery_file_dialog()
            .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "unavailable"))
    }

    async fn desktop_cloud_and_account(&self) -> PortResult<(Arc<dyn E2eeCloudRpcPort>, String)> {
        let cloud = self.require_cloud_rpc().map_cloud()?;
        let account_id = self.current_account_id().await.map_cloud()?;
        Ok((cloud, account_id))
    }

    async fn unlock_default_vault(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        payload: &Value,
        default_method: DesktopUnlockMethod,
    ) -> PortResult<Option<(String, Box<VaultCredBundle>)>> {
        let pw_opt = payload.get("options").and_then(|o| p_str(o, "password"));
        desktop_unlock_vault(self, cloud, payload, default_method, pw_opt, None).await
    }

    async fn resolve_and_unlock_custody_rt(
        &self,
        ws_id: &str,
        genesis: GenesisHash,
    ) -> PortResult<(WorkspaceId, Arc<loro_e2ee::E2eeRuntime>)> {
        let ws = WorkspaceId(ws_id.to_string());
        let rt = self
            .resolve_desktop_runtime_for_command(&ws, Some(genesis.into_bytes()))
            .await?;
        self.ensure_workspace_unlocked_with_at_rest(&ws, genesis, &rt)
            .await?;
        Ok((ws, rt))
    }

    async fn provision_desktop_vault(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        locator: &str,
        method: DesktopUnlockMethod,
        payload: &Value,
        reserve_replacement: bool,
    ) -> PortResult<Option<Box<VaultCredBundle>>> {
        let (spec, path_opt) = match method {
            DesktopUnlockMethod::File => {
                let Some(p) = self
                    .recovery_file_dialog()?
                    .choose_save_path(DEFAULT_RECOVERY_FILENAME)
                    .await
                    .map_cloud()?
                else {
                    return Ok(None);
                };
                (VaultCreateSpec::File, Some(p))
            }
            DesktopUnlockMethod::Password => (
                VaultCreateSpec::Password(validate_password(p_str(payload, "password"))?),
                None,
            ),
            DesktopUnlockMethod::Passkey => {
                let fallback = self.default_passkey_label_str().await;
                let label = validate_passkey_label(p_str(payload, "label"), &fallback)?;
                let vault_id = hex::encode(
                    random_bytes::<32>()
                        .map_err(|_| rec_err(PortErrorKind::Unavailable, "random-unavailable"))?,
                );
                let Some((reg, prf)) = desktop_enroll_passkey(self, &vault_id, &[]).await? else {
                    return Ok(None);
                };
                (
                    VaultCreateSpec::Passkey {
                        vault_id,
                        reg,
                        prf,
                        label,
                    },
                    None,
                )
            }
        };
        let bundle = create_and_upload_vault(cloud, locator, spec, reserve_replacement, |bytes| {
            match path_opt.as_deref() {
                Some(p) => save_recovery_file_atomic(Path::new(p), bytes, locator),
                None => Ok(()),
            }
        })
        .await
        .map_err(map_open_err)?;
        Ok(Some(Box::new(bundle)))
    }

    async fn desktop_seal_one_workspace(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        ws_id: &str,
        genesis_hash: &str,
        locator: &str,
        unlocked: &VaultCredBundle,
    ) -> PortResult<DesktopWorkspaceRecoveryMeta> {
        let genesis = GenesisHash::parse_lowercase_hex(genesis_hash)?;
        let (ws, rt) = self.resolve_and_unlock_custody_rt(ws_id, genesis).await?;
        let genesis_rec = resolve_genesis_record_bytes(cloud, &ws, genesis_hash)
            .await
            .map_cloud()?;
        let mut custody = self.unseal_workspace_custody(&ws).await?;
        drop(
            self.ensure_desktop_ledger_writer_prefix(&ws, cloud.as_ref(), &rt, &mut custody)
                .await?,
        );
        let cred = unlocked.as_cred().ok_or_else(inv_rec)?;
        unlock_runtime_with_cred(&rt, &unlocked.vault_id, locator, &cred)
            .await
            .map_err(map_runtime_vault_unlock_err)?;
        let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
            .await
            .map_err(|e| self.handle_runtime_err(&ws, e))?;
        Ok(DesktopWorkspaceRecoveryMeta {
            entry_id: sealed.entry_id,
            genesis_hash: genesis_hash.to_string(),
            recovery_device_id: hex::encode(sealed.recovery_device_id),
            verified_at: self.clock.now_epoch_ms().0 as i64,
        })
    }

    pub(super) async fn handle_desktop_recovery_passkey_available(&self) -> PortResult<Value> {
        let available = match self.host_bridge.passkey() {
            Some(pk) => pk.is_available().await.unwrap_or(false),
            None => false,
        };
        Ok(json!({ "available": available }))
    }

    pub(super) async fn handle_desktop_recovery_passkey_default_label(&self) -> PortResult<Value> {
        Ok(json!({ "label": self.default_passkey_label_str().await }))
    }

    pub(super) async fn handle_desktop_recent_account_security_events(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_cloud()?;
        let reply = fetch_account_security_events_raw(&cloud, None, Some(20))
            .await
            .map_cloud()?;
        let out = parse_account_security_events(&reply)
            .into_iter()
            .map(|(id, kind, occurred_at)| json!({ "id": id, "kind": kind, "occurredAt": occurred_at }))
            .collect();
        Ok(Value::Array(out))
    }

    async fn desktop_seal_workspace_from_rows(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        account_id: &str,
        rows: &[AccountE2eeWorkspaceRow],
        ws_id: &str,
        locator: &str,
        unlocked: &VaultCredBundle,
    ) -> PortResult<()> {
        let gh = rows
            .iter()
            .find(|r| r.id == ws_id)
            .and_then(|r| r.genesis_hash.as_deref())
            .ok_or_else(missing_rec)?;
        let rec_meta = self
            .desktop_seal_one_workspace(cloud, ws_id, gh, locator, unlocked)
            .await?;
        let mut acct_meta = load_account_meta(self, account_id);
        acct_meta.workspaces.insert(ws_id.to_string(), rec_meta);
        save_account_meta(self, account_id, &acct_meta)
    }

    pub(super) async fn handle_desktop_recovery_replacement_plan(&self) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let mut meta = load_account_meta(self, &account_id);
        let exists = cloud_has_account_vault(&cloud).await.map_cloud()?;
        let (cur_vid, rep_vid) = cloud_replacement_state(&cloud).await.map_cloud()?;

        let cached_cur = meta.methods.clone();
        let methods = refresh_desktop_plan_methods(
            &cloud,
            cur_vid.as_ref().filter(|_| exists),
            &mut meta.vault_id,
            Some(&cached_cur),
        )
        .await?;
        if let Some(ref m) = methods {
            meta.methods = m.clone();
        }
        let cached_rep = meta.replacing_methods.clone();
        let rep_methods = refresh_desktop_plan_methods(
            &cloud,
            rep_vid.as_ref(),
            &mut meta.replacing_vault_id,
            cached_rep.as_ref(),
        )
        .await?;
        if rep_methods.is_none() {
            meta.replacing_vault_id = None;
        }
        meta.replacing_methods = rep_methods.clone();
        save_account_meta(self, &account_id, &meta)?;

        let my_uid = super::encode_account_id_bytes(&account_id);
        let (mut covered, mut uncovered) = (Vec::new(), Vec::new());
        for row in list_account_e2ee_workspaces(&cloud, None)
            .await
            .map_cloud()?
        {
            let held = match row.parsed_genesis() {
                Some(g) => self
                    .has_installed_custody(g.into_bytes())
                    .await
                    .unwrap_or(false),
                None => false,
            };
            if held {
                let active = self
                    .fetch_workspace_recovery_active(
                        &cloud,
                        &row.id,
                        row.genesis_hash.as_deref(),
                        None,
                        my_uid,
                    )
                    .await;
                let status = ledger_recovery_status(active, meta.workspaces.get(&row.id));
                covered.push(json!({ "id": row.id, "name": row.name, "status": status }));
            } else {
                uncovered.push(json!({ "id": row.id, "name": row.name }));
            }
        }
        let mut out = json!({
            "hasVault": exists,
            "replacing": rep_vid.is_some(),
            "covered": covered,
            "uncovered": uncovered,
        });
        if let Some(m) = methods {
            crate::util::json_set(
                &mut out,
                "methods",
                serde_json::to_value(m).unwrap_or(Value::Null),
            )?;
        }
        if let Some(rm) = rep_methods {
            crate::util::json_set(
                &mut out,
                "replacingMethods",
                serde_json::to_value(rm).unwrap_or(Value::Null),
            )?;
        }
        Ok(out)
    }

    async fn desktop_seal_workspaces_best_effort(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        account_id: &str,
        rows: &[AccountE2eeWorkspaceRow],
        ws_ids: &[String],
        locator: &str,
        unlocked: &VaultCredBundle,
    ) -> Vec<Value> {
        let mut results = Vec::with_capacity(ws_ids.len());
        for ws_id in ws_ids {
            let ok = self
                .desktop_seal_workspace_from_rows(cloud, account_id, rows, ws_id, locator, unlocked)
                .await
                .is_ok();
            results.push(ws_outcome(ws_id, ok));
        }
        results
    }

    pub(super) async fn handle_desktop_create_recovery_vault(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        if cloud_has_account_vault(&cloud).await.map_cloud()? {
            return Err(rec_err(PortErrorKind::Conflict, "exists"));
        }
        let method = parse_method(p_str(payload, "method"), DesktopUnlockMethod::File)?;
        let backup_ws_id = match payload.get("backupWorkspaceId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() && s.len() <= 128 => Some(s.clone()),
            _ => return Err(inv_rec()),
        };
        let locator = self.resolve_locator(None, None)?;
        let Some(unlocked) = self
            .provision_desktop_vault(&cloud, &locator, method, payload, false)
            .await?
        else {
            return Ok(cancelled());
        };
        let vault_id = unlocked.vault_id.clone();
        self.finish_vault_op(&account_id, unlocked.vault.clone(), Value::Null)
            .await?;

        if matches!(method, DesktopUnlockMethod::Passkey)
            && let Some(ws_id) = backup_ws_id
        {
            let rows = list_account_e2ee_workspaces(&cloud, None)
                .await
                .unwrap_or_default();
            let results = self
                .desktop_seal_workspaces_best_effort(
                    &cloud,
                    &account_id,
                    &rows,
                    &[ws_id],
                    &locator,
                    &unlocked,
                )
                .await;
            return Ok(json!({
                "outcome": "created",
                "vaultId": vault_id,
                "backup": { "outcome": "settled", "results": results },
            }));
        }
        Ok(json!({ "outcome": "created", "vaultId": vault_id }))
    }

    pub(super) async fn handle_desktop_save_recovery_vault_file(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some(path_str) = self
            .recovery_file_dialog()?
            .choose_save_path(DEFAULT_RECOVERY_FILENAME)
            .await
            .map_cloud()?
        else {
            return Ok(cancelled());
        };
        let Some((locator, mut unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::Passkey)
            .await?
        else {
            return Ok(cancelled());
        };
        drop(
            create_and_upload_recovery_file(&cloud, &mut unlocked.vault, |bytes| {
                save_recovery_file_atomic(Path::new(&path_str), bytes, &locator)
            })
            .await
            .map_err(map_open_err)?,
        );
        let vault_id = unlocked.vault_id;
        self.finish_vault_op(
            &account_id,
            unlocked.vault,
            json!({ "outcome": "saved", "vaultId": vault_id }),
        )
        .await
    }

    pub(super) async fn handle_desktop_set_recovery_password(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let new_pw = validate_password(p_str(payload, "password"))?;
        let cur_pw = p_str(payload, "currentPassword");
        let Some((_, mut unlocked)) = desktop_unlock_vault(
            self,
            &cloud,
            payload,
            DesktopUnlockMethod::File,
            cur_pw,
            None,
        )
        .await?
        else {
            return Ok(cancelled());
        };
        vault_set_password_and_upload(&cloud, &mut unlocked.vault, &new_pw)
            .await
            .map_err(map_open_err)?;
        self.finish_vault_op(&account_id, unlocked.vault, json!({ "outcome": "updated" }))
            .await
    }

    async fn desktop_remove_slot(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        payload: &Value,
        default_method: DesktopUnlockMethod,
        entry_id: Option<&str>,
    ) -> PortResult<Option<(RecoveryVault, bool)>> {
        let Some((_, mut unlocked)) = self
            .unlock_default_vault(cloud, payload, default_method)
            .await?
        else {
            return Ok(None);
        };
        let (removed_id, idx) = vault_remove_slot_and_cas(cloud, &mut unlocked.vault, entry_id)
            .await
            .map_err(map_open_err)?;
        let deleted = cloud_delete_unreferenced(cloud, &unlocked.vault_id, &removed_id, &idx)
            .await
            .is_ok();
        Ok(Some((unlocked.vault, deleted)))
    }

    pub(super) async fn handle_desktop_remove_recovery_password(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some((vault, deleted)) = self
            .desktop_remove_slot(&cloud, payload, DesktopUnlockMethod::Passkey, None)
            .await?
        else {
            return Ok(cancelled());
        };
        let pending = !deleted;
        self.finish_vault_op(
            &account_id,
            vault,
            json!({ "outcome": if pending { "incomplete" } else { "removed" }, "pending": pending }),
        )
        .await
    }

    pub(super) async fn handle_desktop_setup_workspace_recovery(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some((locator, unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        let rows = list_account_e2ee_workspaces(&cloud, None)
            .await
            .map_cloud()?;
        self.desktop_seal_workspace_from_rows(
            &cloud,
            &account_id,
            &rows,
            &workspace_id.0,
            &locator,
            &unlocked,
        )
        .await?;
        self.finish_vault_op(
            &account_id,
            unlocked.vault,
            json!({ "outcome": "Committed", "recoverable": true }),
        )
        .await
    }

    pub(super) async fn handle_desktop_setup_recovery_for_workspaces(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let arr = payload
            .get("workspaceIds")
            .and_then(Value::as_array)
            .ok_or_else(inv_rec)?;
        if arr.is_empty() || arr.len() > 256 {
            return Err(inv_rec());
        }
        let ws_ids = arr
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .map(str::to_owned)
                    .ok_or_else(inv_rec)
            })
            .collect::<PortResult<Vec<_>>>()?;
        let Some((locator, unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        let rows = list_account_e2ee_workspaces(&cloud, None)
            .await
            .map_cloud()?;
        let results = self
            .desktop_seal_workspaces_best_effort(
                &cloud,
                &account_id,
                &rows,
                &ws_ids,
                &locator,
                &unlocked,
            )
            .await;
        self.finish_vault_op(
            &account_id,
            unlocked.vault,
            json!({ "outcome": "settled", "results": results }),
        )
        .await
    }

    pub(super) async fn handle_desktop_list_recovery_passkeys(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some((_, unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        let passkeys = passkeys_json(&unlocked.vault);
        self.finish_vault_op(
            &account_id,
            unlocked.vault,
            json!({ "outcome": "listed", "passkeys": passkeys, "pending": [] }),
        )
        .await
    }

    pub(super) async fn handle_desktop_add_recovery_passkey(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let label = validate_passkey_label(p_str(payload, "label"), "")?;
        let Some((_, mut unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        let exclude: Vec<Vec<u8>> = unlocked
            .vault
            .index()
            .passkeys
            .iter()
            .filter_map(|p| URL_SAFE_NO_PAD.decode(&p.credential_id).ok())
            .collect();
        let Some((reg, prf)) = desktop_enroll_passkey(self, &unlocked.vault_id, &exclude).await?
        else {
            return Ok(cancelled());
        };
        vault_add_passkey_and_upload(&cloud, &mut unlocked.vault, &reg, &prf, &label)
            .await
            .map_err(map_open_err)?;
        let count = unlocked.vault.index().passkeys.len();
        self.finish_vault_op(
            &account_id,
            unlocked.vault,
            json!({ "outcome": "added", "passkeys": count }),
        )
        .await
    }

    pub(super) async fn handle_desktop_remove_recovery_passkey(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let entry_id = p_str(payload, "entryId")
            .filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            .ok_or_else(inv_rec)?;
        let Some((vault, removed_ok)) = self
            .desktop_remove_slot(&cloud, payload, DesktopUnlockMethod::File, Some(entry_id))
            .await?
        else {
            return Ok(cancelled());
        };
        let passkeys = passkeys_json(&vault);
        self.finish_vault_op(
            &account_id,
            vault,
            json!({
                "outcome": if removed_ok { "removed" } else { "incomplete" },
                "passkeys": passkeys,
                "pending": [],
            }),
        )
        .await
    }

    pub(super) async fn handle_desktop_begin_recovery_replacement(&self) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let (current_opt, replacing_opt) = cloud_replacement_state(&cloud).await.map_cloud()?;
        if replacing_opt.is_some() {
            return Err(rec_err(PortErrorKind::Conflict, "replacing"));
        }
        if current_opt.is_none() {
            return Err(missing_rec());
        }
        let locator = self.resolve_locator(None, None)?;
        let Some(unlocked) = self
            .provision_desktop_vault(
                &cloud,
                &locator,
                DesktopUnlockMethod::File,
                &json!({}),
                true,
            )
            .await?
        else {
            return Ok(cancelled());
        };
        let mut meta = load_account_meta(self, &account_id);
        sync_meta_from_vault(&mut meta, &unlocked.vault, true);
        meta.replacing_admitted_r.clear();
        save_account_meta(self, &account_id, &meta)?;
        Ok(json!({ "outcome": "begun", "vaultId": unlocked.vault_id }))
    }

    async fn desktop_revoke_covered_batch(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        covered: &[DesktopCoveredWs],
        keep_ids: Option<&[[u8; 32]]>,
    ) -> PortResult<()> {
        for (idx, item) in covered.iter().enumerate() {
            let keep_r = match keep_ids {
                None => [0u8; 32],
                Some(k) => *k.get(idx).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "keep_ids shorter than covered workspaces",
                    )
                })?,
            };
            Box::pin(self.revoke_recovery_devices(
                cloud,
                &item.ws,
                &item.rt,
                item.gid,
                item.member,
                RecoveryRevokeTarget::Keep(keep_r),
            ))
            .await
            .map_cloud()?;
        }
        Ok(())
    }

    fn clear_replacing_and_save_meta(
        &self,
        account_id: &str,
        meta: &mut DesktopRecoveryMeta,
    ) -> PortResult<()> {
        meta.replacing_vault_id = None;
        meta.replacing_methods = None;
        meta.replacing_admitted_r.clear();
        save_account_meta(self, account_id, meta)
    }

    async fn desktop_finish_replacement(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        account_id: &str,
        old_vid: &str,
        locator: &str,
        unlocked: VaultCredBundle,
        compromised: bool,
    ) -> PortResult<Value> {
        let mut meta = load_account_meta(self, account_id);
        let mut covered = Vec::new();
        for row in list_account_e2ee_workspaces(cloud, None)
            .await
            .map_cloud()?
        {
            let Some(genesis) = row.parsed_genesis() else {
                continue;
            };
            let gid = genesis.into_bytes();
            let held = self
                .has_installed_custody(gid)
                .await
                .map_err(|_| rec_err(PortErrorKind::Internal, "storage"))?;
            if !held {
                continue;
            }
            let (ws, rt) = self.resolve_and_unlock_custody_rt(&row.id, genesis).await?;
            let member = rt.member_id().await.ok_or_else(forb_rec)?;
            covered.push(DesktopCoveredWs {
                ws,
                genesis_hash: row.genesis_hash.unwrap_or_default(),
                gid,
                rt,
                member,
            });
        }
        if compromised {
            self.desktop_revoke_covered_batch(cloud, &covered, None)
                .await?;
        }
        let mut admitted_keep = Vec::with_capacity(covered.len());
        for item in &covered {
            let rec_meta = self
                .desktop_seal_one_workspace(
                    cloud,
                    &item.ws.0,
                    &item.genesis_hash,
                    locator,
                    &unlocked,
                )
                .await?;
            let keep_r = decode_hex_32_opt(&rec_meta.recovery_device_id).unwrap_or([0u8; 32]);
            admitted_keep.push(keep_r);
            meta.workspaces.insert(item.ws.0.clone(), rec_meta.clone());
            meta.replacing_admitted_r
                .insert(item.ws.0.clone(), rec_meta.recovery_device_id);
            save_account_meta(self, account_id, &meta)?;
        }
        if !compromised {
            self.desktop_revoke_covered_batch(cloud, &covered, Some(&admitted_keep))
                .await?;
        }
        cloud_finish_replacement(cloud, old_vid, &unlocked.vault_id)
            .await
            .map_cloud()?;
        sync_meta_from_vault(&mut meta, &unlocked.vault, false);
        self.clear_replacing_and_save_meta(account_id, &mut meta)?;
        *self.cached_recovery_vault.lock().await = Some(unlocked.vault);
        Ok(json!({ "outcome": "Committed" }))
    }

    async fn desktop_run_replacement(
        &self,
        payload: &Value,
        is_continue: bool,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let (old_vid_opt, rep_opt) = cloud_replacement_state(&cloud).await.map_cloud()?;
        let old_vid = old_vid_opt.ok_or_else(missing_rec)?;
        let compromised = payload
            .get("compromised")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (locator, unlocked) = if is_continue {
            let new_vid = rep_opt.ok_or_else(missing_rec)?;
            let pw_opt = payload.get("options").and_then(|o| p_str(o, "password"));
            let Some(res) = desktop_unlock_vault(
                self,
                &cloud,
                payload,
                DesktopUnlockMethod::File,
                pw_opt,
                Some(&new_vid),
            )
            .await?
            else {
                return Ok(cancelled());
            };
            res
        } else {
            if rep_opt.is_some() {
                return Err(rec_err(PortErrorKind::Conflict, "replacing"));
            }
            let method = parse_method(p_str(payload, "method"), DesktopUnlockMethod::File)?;
            let locator = self.resolve_locator(None, None)?;
            let Some(unlocked) = self
                .provision_desktop_vault(&cloud, &locator, method, payload, true)
                .await?
            else {
                return Ok(cancelled());
            };
            let mut meta = load_account_meta(self, &account_id);
            sync_meta_from_vault(&mut meta, &unlocked.vault, true);
            save_account_meta(self, &account_id, &meta)?;
            (locator, unlocked)
        };
        self.desktop_finish_replacement(
            &cloud,
            &account_id,
            &old_vid,
            &locator,
            *unlocked,
            compromised,
        )
        .await
    }

    pub(super) async fn handle_desktop_continue_recovery_replacement(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        self.desktop_run_replacement(payload, true).await
    }

    pub(super) async fn handle_desktop_replace_recovery_vault(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        self.desktop_run_replacement(payload, false).await
    }

    pub(super) async fn handle_desktop_abandon_recovery_replacement(&self) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some(rep_vid) = cloud_replacement_state(&cloud).await.map_cloud()?.1 else {
            return Ok(json!({ "outcome": "Committed" }));
        };
        let mut meta = load_account_meta(self, &account_id);
        if !meta.replacing_admitted_r.is_empty() {
            let rows = list_account_e2ee_workspaces(&cloud, None)
                .await
                .map_cloud()?;
            for (ws_id, new_r_hex) in meta.replacing_admitted_r.clone() {
                if let (Some(target_r), Some(row)) = (
                    decode_hex_32_opt(&new_r_hex),
                    rows.iter().find(|r| r.id == ws_id),
                ) && let Some(genesis) = row.parsed_genesis()
                    && self
                        .has_installed_custody(genesis.into_bytes())
                        .await
                        .unwrap_or(false)
                {
                    let (ws, rt) = self.resolve_and_unlock_custody_rt(&ws_id, genesis).await?;
                    if let Some(member) = rt.member_id().await {
                        Box::pin(self.revoke_recovery_devices(
                            &cloud,
                            &ws,
                            &rt,
                            genesis.into_bytes(),
                            member,
                            RecoveryRevokeTarget::Only(target_r),
                        ))
                        .await
                        .map_cloud()?;
                    }
                }
                meta.replacing_admitted_r.remove(&ws_id);
                if meta
                    .workspaces
                    .get(&ws_id)
                    .is_some_and(|w| w.recovery_device_id == new_r_hex)
                {
                    meta.workspaces.remove(&ws_id);
                }
                save_account_meta(self, &account_id, &meta)?;
            }
        }
        cloud_call_unit(
            &cloud,
            Ep::E2eeRecoveryVaultAbandonReplacement {
                vault_id: rep_vid.clone(),
            },
        )
        .await
        .map_cloud()?;
        self.clear_replacing_and_save_meta(&account_id, &mut meta)?;
        self.clear_cached_vault_if_matches(&rep_vid).await;
        Ok(json!({ "outcome": "Committed" }))
    }

    pub(super) async fn handle_desktop_inspect_recovery_file(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_cloud()?;
        let Some((_, unlocked)) = self
            .unlock_default_vault(&cloud, &Value::Null, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        let workspaces = unlocked
            .vault
            .index()
            .entries
            .iter()
            .filter(|e| !e.retired)
            .count();
        Ok(json!({
            "outcome": "opened",
            "vaultId": unlocked.vault_id,
            "workspaces": workspaces,
        }))
    }

    pub(super) async fn handle_desktop_restore_from_recovery_file(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let (cloud, account_id) = self.desktop_cloud_and_account().await?;
        let Some((locator, unlocked)) = self
            .unlock_default_vault(&cloud, payload, DesktopUnlockMethod::File)
            .await?
        else {
            return Ok(cancelled());
        };
        self.finish_vault_op(&account_id, unlocked.vault.clone(), Value::Null)
            .await?;

        let rows = list_account_e2ee_workspaces(&cloud, None)
            .await
            .map_cloud()?;
        let cred = unlocked.as_cred().ok_or_else(inv_rec)?;
        let mut results = Vec::new();
        for entry in unlocked.vault.index().entries.iter().filter(|e| !e.retired) {
            let Some(row) = rows
                .iter()
                .find(|r| r.genesis_hash.as_deref() == Some(entry.genesis.as_str()))
            else {
                continue;
            };
            let Ok(genesis) = GenesisHash::parse_lowercase_hex(&entry.genesis) else {
                continue;
            };
            let gid = genesis.into_bytes();
            if self.has_installed_custody(gid).await.unwrap_or(false) {
                continue;
            }
            let ws = WorkspaceId(row.id.clone());
            let attempt: PortResult<bool> = async {
                let rt = self
                    .resolve_desktop_runtime_for_command(&ws, Some(gid))
                    .await?;
                unlock_runtime_with_cred(&rt, &unlocked.vault_id, &locator, &cred)
                    .await
                    .map_err(map_runtime_vault_unlock_err)?;
                let partial = self
                    .recover_group_checked(&ws, gid, &rt, &entry.entry_id, forb_rec)
                    .await?;
                self.commit_pin_and_finish_unlock(
                    &ws,
                    genesis,
                    super::at_rest::PendingAtRestKeyGuard::noop(),
                )
                .await?;
                if let Err(err) = self.refresh_and_emit_status(&ws).await {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        error = %err,
                        "best-effort status refresh after recovery restore failed"
                    );
                }
                Ok(partial)
            }
            .await;
            let mut item = json!({
                "workspaceId": row.id,
                "name": row.name,
                "outcome": if attempt.is_ok() { "Committed" } else { "Failed" },
            });
            if attempt.is_ok_and(|partial| partial) {
                crate::util::json_set(&mut item, "partialEpochKey", json!(true))?;
            }
            results.push(item);
        }
        Ok(json!({ "outcome": "restored", "results": results }))
    }
}
