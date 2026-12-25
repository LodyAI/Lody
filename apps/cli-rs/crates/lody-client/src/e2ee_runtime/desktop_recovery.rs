//! Desktop E2EE recovery adapters over `loro_e2ee` / `recovery.rs`.
//!
//! File dialogs and native passkey prompts stay in Electron Main as thin reverse-RPC
//! host calls; `.lodyrecovery` files are read/written directly here at 0600 so file
//! secrets never cross Main or renderer IPC.

use super::LoroE2eeRuntimeEngine;
use super::custody::write_atomic_0600;
use super::pins::VerifiedPinProof;
use super::recovery::{
    cloud_cas_index, cloud_has_account_vault, cloud_put_and_optional_cas, cloud_put_entry,
    cloud_read_entry, cloud_read_index, cloud_replacement_state,
    fetch_and_verify_ledger_from_cloud, has_installed_custody, load_password_slots,
    resolve_genesis_record_bytes, resolve_locator, revoke_prior_recovery_devices,
    revoke_specific_recovery_device,
};
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint as Ep;
use crate::util::random_bytes;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::RecoveryVaultIndexVersionDto;
use loro_e2ee::loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee::loro_e2ee_core::protocol::ledger::{DeviceKind, LedgerView, MembershipId};
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    IndexUpdate, MAX_VAULT_PASSWORD_GENERATIONS, RecoveryVault, VaultCiphertext, VaultError,
    VerifiedPasskeyPrf, VerifiedPasskeyRegistration, normalize_recovery_password,
    open_recovery_file, passkey_entry_id, password_wrap_entry_id, verify_passkey_prf,
    verify_passkey_registration,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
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

struct UnlockedDesktopVault {
    vault_id: String,
    vault: RecoveryVault,
    file: Option<Zeroizing<Vec<u8>>>,
    password: Option<Zeroizing<String>>,
    prf: Option<VerifiedPasskeyPrf>,
}

struct AccountWorkspaceRow {
    id: String,
    name: String,
    genesis_hash: Option<String>,
}

fn rec_err(kind: PortErrorKind, code: &str) -> PortError {
    PortError::new(kind, format!("e2ee_recovery_{code}"))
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

fn parse_method(
    raw: Option<&str>,
    default: DesktopUnlockMethod,
) -> PortResult<DesktopUnlockMethod> {
    match raw {
        None => Ok(default),
        Some("file") => Ok(DesktopUnlockMethod::File),
        Some("password") => Ok(DesktopUnlockMethod::Password),
        Some("passkey") => Ok(DesktopUnlockMethod::Passkey),
        Some(_) => Err(rec_err(PortErrorKind::InvalidInput, "invalid-input")),
    }
}

fn payload_option_password(payload: &Value) -> Option<&str> {
    payload
        .get("options")
        .and_then(|o| o.get("password"))
        .and_then(Value::as_str)
}

fn validate_passkey_label(raw: Option<&str>, fallback: &str) -> PortResult<String> {
    let collapsed: String = raw
        .unwrap_or(fallback)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    // Match the 64-character desktop limit while respecting core's 128-byte UTF-8 ceiling.
    if collapsed.is_empty() || collapsed.chars().count() > 64 || collapsed.len() > 128 {
        return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input"));
    }
    Ok(collapsed)
}

fn validate_password(raw: Option<&str>) -> PortResult<Zeroizing<String>> {
    let pw = raw.ok_or_else(|| rec_err(PortErrorKind::InvalidInput, "invalid-input"))?;
    drop(normalize_recovery_password(pw).map_err(map_vault_code)?);
    Ok(Zeroizing::new(pw.to_string()))
}

fn is_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let nonce = hex::encode(
        random_bytes::<8>().map_err(|_| rec_err(PortErrorKind::Unavailable, "storage"))?,
    );
    let tmp = parent.join(format!(".lody-recovery-{nonce}.tmp"));
    let write_res: std::io::Result<()> = (|| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        drop(fs::remove_file(&tmp));
        return Err(rec_err(PortErrorKind::Unavailable, "storage"));
    }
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
        return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input"));
    }
    if is_mobile_recovery_bundle_json(&buf) {
        return Err(rec_err(PortErrorKind::InvalidInput, "mobile-bundle"));
    }
    if buf.len() > MAX_RECOVERY_FILE_BYTES {
        return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input"));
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

async fn cloud_delete_unreferenced(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    entry_id: &str,
    update: &IndexUpdate,
) -> PortResult<()> {
    drop(
        cloud
            .call_e2ee_endpoint(Ep::E2eeRecoveryVaultDeleteUnreferenced {
                vault_id: vault_id.to_string(),
                entry_id: entry_id.to_string(),
                expected_index: RecoveryVaultIndexVersionDto {
                    revision: update.new_pin.revision,
                    digest: update.new_pin.digest.clone(),
                },
            })
            .await
            .map_err(map_cloud_err)?,
    );
    Ok(())
}

async fn probe_vault_methods(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    known_passkey: Option<bool>,
) -> PortResult<DesktopMethodsSummary> {
    let has_file = cloud_read_entry(cloud, vault_id, vault_id)
        .await
        .map_err(map_cloud_err)?
        .is_some();
    let mut has_password = false;
    for g in 0..MAX_VAULT_PASSWORD_GENERATIONS {
        if let Ok(eid) = password_wrap_entry_id(vault_id, g)
            && cloud_read_entry(cloud, vault_id, &eid)
                .await
                .map_err(map_cloud_err)?
                .is_some()
        {
            has_password = true;
            break;
        }
    }
    Ok(DesktopMethodsSummary {
        has_file,
        has_password,
        has_passkey: known_passkey,
    })
}

async fn list_account_e2ee_workspaces(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
) -> PortResult<Vec<AccountWorkspaceRow>> {
    let val = cloud
        .call_e2ee_endpoint(Ep::E2eeMembersWorkspaces)
        .await
        .map_err(map_cloud_err)?;
    let items = val
        .as_array()
        .or_else(|| val.get("workspaces").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    let mut rows = Vec::new();
    for item in items {
        let Some(id) = item["id"]
            .as_str()
            .or_else(|| item["workspaceId"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if item["contentMode"].as_str().is_some_and(|m| m != "e2ee") {
            continue;
        }
        let name = item["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let genesis_hash = item["genesisHash"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        rows.push(AccountWorkspaceRow {
            id: id.to_string(),
            name,
            genesis_hash,
        });
    }
    Ok(rows)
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
    let user_handle =
        hex::decode(vault_id).map_err(|_| rec_err(PortErrorKind::InvalidInput, "invalid-input"))?;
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
    let cred_b64 = URL_SAFE_NO_PAD.encode(&reg_out.credential_id);
    let reg =
        verify_passkey_registration(&cred_b64, reg_out.prf_enabled).map_err(map_vault_code)?;
    let prf = if let Some(raw_prf) = reg_out.prf_output {
        let z = Zeroizing::new(raw_prf);
        verify_passkey_prf(&cred_b64, reg_out.user_verified, Some(z.as_slice()))
            .map_err(map_vault_code)?
    } else {
        let Some(assert_out) = pk
            .authenticate_vault_passkey(
                DESKTOP_PASSKEY_RP_ID,
                VAULT_PRF_INPUT,
                &[reg_out.credential_id],
            )
            .await?
        else {
            return Ok(None);
        };
        let a_cred = URL_SAFE_NO_PAD.encode(&assert_out.credential_id);
        let z = assert_out
            .prf_output
            .map(Zeroizing::new)
            .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
        verify_passkey_prf(&a_cred, assert_out.user_verified, Some(z.as_slice()))
            .map_err(map_vault_code)?
    };
    Ok(Some((reg, prf)))
}

async fn desktop_unlock_vault(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    locator: &str,
    method: DesktopUnlockMethod,
    password_opt: Option<&str>,
    expected_vault_id: Option<&str>,
) -> PortResult<Option<Box<UnlockedDesktopVault>>> {
    match method {
        DesktopUnlockMethod::File => {
            let dialog = engine
                .host_bridge
                .recovery_file_dialog()
                .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "unavailable"))?;
            let Some(path_str) = dialog.choose_open_path().await.map_err(map_cloud_err)? else {
                return Ok(None);
            };
            let file_bytes = read_recovery_file_bounded(Path::new(&path_str))?;
            let vault_id = open_recovery_file(&file_bytes, locator)
                .map_err(map_vault_code)?
                .vault_id()
                .to_string();
            if expected_vault_id.is_some_and(|exp| vault_id != exp) {
                return Err(rec_err(PortErrorKind::Forbidden, "authentication"));
            }
            let entry = cloud_read_entry(cloud, &vault_id, &vault_id)
                .await
                .map_err(map_cloud_err)?
                .ok_or_else(|| rec_err(PortErrorKind::Forbidden, "authentication"))?;
            let idx = cloud_read_index(cloud, &vault_id)
                .await
                .map_err(map_cloud_err)?;
            let vault =
                RecoveryVault::open_with_file(&file_bytes, locator, &entry, idx.as_ref(), None)
                    .map_err(map_vault_code)?;
            Ok(Some(Box::new(UnlockedDesktopVault {
                vault_id,
                vault,
                file: Some(file_bytes),
                password: None,
                prf: None,
            })))
        }
        DesktopUnlockMethod::Password => {
            let pw = password_opt
                .ok_or_else(|| rec_err(PortErrorKind::InvalidInput, "invalid-input"))?;
            let vault_id = match expected_vault_id {
                Some(v) => v.to_string(),
                None => cloud_replacement_state(cloud)
                    .await
                    .map_err(map_cloud_err)?
                    .0
                    .ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?,
            };
            let idx = cloud_read_index(cloud, &vault_id)
                .await
                .map_err(map_cloud_err)?
                .ok_or_else(|| rec_err(PortErrorKind::Forbidden, "authentication"))?;
            let owned = load_password_slots(cloud, &vault_id)
                .await
                .map_err(map_cloud_err)?;
            let refs: Vec<Option<&VaultCiphertext>> = owned.iter().map(|o| o.as_ref()).collect();
            let has_file = cloud_read_entry(cloud, &vault_id, &vault_id)
                .await
                .map_err(map_cloud_err)?
                .is_some();
            let vault = RecoveryVault::open_with_password(
                &vault_id, locator, pw, &refs, &idx, None, has_file,
            )
            .map_err(map_vault_code)?;
            Ok(Some(Box::new(UnlockedDesktopVault {
                vault_id,
                vault,
                file: None,
                password: Some(Zeroizing::new(pw.to_string())),
                prf: None,
            })))
        }
        DesktopUnlockMethod::Passkey => {
            let pk = engine
                .host_bridge
                .passkey()
                .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
            let Some(assert_out) = pk
                .authenticate_vault_passkey(DESKTOP_PASSKEY_RP_ID, VAULT_PRF_INPUT, &[])
                .await?
            else {
                return Ok(None);
            };
            let cred_id = URL_SAFE_NO_PAD.encode(&assert_out.credential_id);
            let prf_bytes = assert_out
                .prf_output
                .map(Zeroizing::new)
                .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "prf-unavailable"))?;
            let verified = verify_passkey_prf(
                &cred_id,
                assert_out.user_verified,
                Some(prf_bytes.as_slice()),
            )
            .map_err(map_vault_code)?;
            let hint_vid = assert_out
                .user_handle
                .as_deref()
                .filter(|h| h.len() == 32)
                .map(hex::encode);
            let vault_id = match expected_vault_id {
                Some(exp) => exp.to_string(),
                None => match hint_vid {
                    Some(v) => v,
                    None => cloud_replacement_state(cloud)
                        .await?
                        .0
                        .ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?,
                },
            };
            let eid = passkey_entry_id(&vault_id, &cred_id).map_err(map_vault_code)?;
            let wrap = cloud_read_entry(cloud, &vault_id, &eid)
                .await?
                .ok_or_else(|| rec_err(PortErrorKind::Forbidden, "authentication"))?;
            let idx = cloud_read_index(cloud, &vault_id).await?;
            let has_file = cloud_read_entry(cloud, &vault_id, &vault_id)
                .await?
                .is_some();
            let vault = RecoveryVault::open_with_passkey(
                &vault_id,
                locator,
                &verified,
                &wrap,
                idx.as_ref(),
                None,
                has_file,
            )
            .map_err(map_vault_code)?;
            Ok(Some(Box::new(UnlockedDesktopVault {
                vault_id,
                vault,
                file: None,
                password: None,
                prf: Some(verified),
            })))
        }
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

async fn unlock_desktop_runtime_vault(
    rt: &loro_e2ee::E2eeRuntime,
    vault_id: &str,
    locator: &str,
    unlocked: &UnlockedDesktopVault,
) -> PortResult<()> {
    let res = if let Some(ref fb) = unlocked.file {
        rt.unlock_recovery_vault_with_file(vault_id, locator, fb)
            .await
    } else if let Some(ref pw) = unlocked.password {
        rt.unlock_recovery_vault_with_password(vault_id, locator, pw)
            .await
    } else if let Some(ref p) = unlocked.prf {
        rt.unlock_recovery_vault_with_passkey(vault_id, locator, p)
            .await
    } else {
        return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input"));
    };
    res.map_err(map_runtime_vault_unlock_err)
}

fn ledger_recovery_status(
    view: &LedgerView,
    my_uid: Option<[u8; 32]>,
    meta: Option<&DesktopWorkspaceRecoveryMeta>,
) -> Value {
    let snap = view.inspect_state();
    let my_mid: Option<MembershipId> = my_uid.and_then(|u| {
        snap.members
            .iter()
            .find(|(_, m)| m.user_id == u)
            .map(|(id, _)| *id)
    });
    let has_active_r = my_mid.is_some_and(|mid| {
        snap.devices
            .values()
            .any(|d| d.kind == DeviceKind::Recovery && d.membership_id == mid)
    });
    if has_active_r {
        return match meta {
            Some(m) => json!({ "kind": "verified", "update": m.verified_at }),
            None => json!({ "kind": "saved" }),
        };
    }
    if meta.is_some() {
        return json!({ "kind": "revoked" });
    }
    json!({ "kind": "notSet" })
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

    async fn save_vault_meta_and_cache(
        &self,
        account_id: &str,
        vault: RecoveryVault,
        is_replacing: bool,
    ) -> PortResult<()> {
        let mut meta = load_account_meta(self, account_id);
        sync_meta_from_vault(&mut meta, &vault, is_replacing);
        save_account_meta(self, account_id, &meta)?;
        if !is_replacing {
            *self.cached_recovery_vault.lock().await = Some(vault);
        }
        Ok(())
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

    async fn provision_desktop_vault(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        locator: &str,
        method: DesktopUnlockMethod,
        payload: &Value,
        reserve_replacement: bool,
    ) -> PortResult<Option<Box<UnlockedDesktopVault>>> {
        let kdf = Argon2idParams::recovery_vault_v1();
        match method {
            DesktopUnlockMethod::File => {
                let dialog = self
                    .host_bridge
                    .recovery_file_dialog()
                    .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "unavailable"))?;
                let Some(path_str) = dialog
                    .choose_save_path(DEFAULT_RECOVERY_FILENAME)
                    .await
                    .map_err(map_cloud_err)?
                else {
                    return Ok(None);
                };
                let (vault, file_bytes, ct) =
                    RecoveryVault::create_with_file(locator, &mut OsCryptoRng)
                        .map_err(map_vault_code)?;
                let vault_id = vault.vault_id().to_string();
                save_recovery_file_atomic(Path::new(&path_str), &file_bytes, locator)?;
                if reserve_replacement {
                    drop(
                        cloud
                            .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReserveReplacementVault {
                                vault_id: vault_id.clone(),
                            })
                            .await
                            .map_err(map_cloud_err)?,
                    );
                }
                cloud_put_entry(cloud, &vault_id, &ct)
                    .await
                    .map_err(map_cloud_err)?;
                Ok(Some(Box::new(UnlockedDesktopVault {
                    vault_id,
                    vault,
                    file: Some(file_bytes),
                    password: None,
                    prf: None,
                })))
            }
            DesktopUnlockMethod::Password => {
                let pw = validate_password(payload.get("password").and_then(Value::as_str))?;
                let (vault, ct, idx) =
                    RecoveryVault::create_with_password(locator, &pw, &kdf, &mut OsCryptoRng)
                        .map_err(map_vault_code)?;
                let vault_id = vault.vault_id().to_string();
                if reserve_replacement {
                    drop(
                        cloud
                            .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReserveReplacementVault {
                                vault_id: vault_id.clone(),
                            })
                            .await
                            .map_err(map_cloud_err)?,
                    );
                }
                cloud_put_and_optional_cas(cloud, &vault_id, &ct, Some(&idx))
                    .await
                    .map_err(map_cloud_err)?;
                Ok(Some(Box::new(UnlockedDesktopVault {
                    vault_id,
                    vault,
                    file: None,
                    password: Some(pw),
                    prf: None,
                })))
            }
            DesktopUnlockMethod::Passkey => {
                let fallback = self.default_passkey_label_str().await;
                let label = validate_passkey_label(
                    payload.get("label").and_then(Value::as_str),
                    &fallback,
                )?;
                let vault_id = hex::encode(
                    random_bytes::<32>()
                        .map_err(|_| rec_err(PortErrorKind::Unavailable, "random-unavailable"))?,
                );
                let Some((reg, prf)) = desktop_enroll_passkey(self, &vault_id, &[]).await? else {
                    return Ok(None);
                };
                let (vault, ct, idx) = RecoveryVault::create_with_passkey(
                    &vault_id,
                    locator,
                    &reg,
                    &prf,
                    &label,
                    &mut OsCryptoRng,
                )
                .map_err(map_vault_code)?;
                if reserve_replacement {
                    drop(
                        cloud
                            .call_e2ee_endpoint(Ep::E2eeRecoveryVaultReserveReplacementVault {
                                vault_id: vault_id.clone(),
                            })
                            .await
                            .map_err(map_cloud_err)?,
                    );
                }
                cloud_put_and_optional_cas(cloud, &vault_id, &ct, Some(&idx))
                    .await
                    .map_err(map_cloud_err)?;
                Ok(Some(Box::new(UnlockedDesktopVault {
                    vault_id,
                    vault,
                    file: None,
                    password: None,
                    prf: Some(prf),
                })))
            }
        }
    }

    async fn desktop_seal_one_workspace(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        account_id: &str,
        ws_id: &str,
        genesis_hash: &str,
        locator: &str,
        unlocked: &UnlockedDesktopVault,
    ) -> PortResult<DesktopWorkspaceRecoveryMeta> {
        let ws = WorkspaceId(ws_id.to_string());
        let genesis = GenesisHash::parse_lowercase_hex(genesis_hash)?;
        let gid = genesis.into_bytes();
        let genesis_rec = resolve_genesis_record_bytes(cloud, &ws, genesis_hash)
            .await
            .map_err(map_cloud_err)?;
        let rt = self
            .resolve_desktop_runtime_for_command(&ws, Some(gid))
            .await?;
        if rt.is_locked().await || !self.is_workspace_unlocked(&ws) {
            Box::pin(rt.unlock())
                .await
                .map_err(|e| self.handle_runtime_err(&ws, e))?;
            self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(ws.clone(), genesis))?;
            self.finish_workspace_unlock(&ws).await?;
        }
        let mut custody = self.unseal_workspace_custody(&ws).await?;
        drop(
            self.ensure_desktop_ledger_writer_prefix(&ws, cloud.as_ref(), &rt, &mut custody)
                .await?,
        );
        unlock_desktop_runtime_vault(&rt, &unlocked.vault_id, locator, unlocked).await?;
        let sealed = Box::pin(rt.seal_group_to_recovery_vault(&genesis_rec))
            .await
            .map_err(|e| self.handle_runtime_err(&ws, e))?;
        let rec_meta = DesktopWorkspaceRecoveryMeta {
            entry_id: sealed.entry_id,
            genesis_hash: genesis_hash.to_string(),
            recovery_device_id: hex::encode(sealed.recovery_device_id),
            verified_at: self.clock.now_epoch_ms().0 as i64,
        };
        let mut acct_meta = load_account_meta(self, account_id);
        acct_meta
            .workspaces
            .insert(ws_id.to_string(), rec_meta.clone());
        save_account_meta(self, account_id, &acct_meta)?;
        Ok(rec_meta)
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
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let reply = cloud
            .call_e2ee_endpoint(Ep::AccountSecurityEventsList {
                cursor: None,
                limit: Some(20),
            })
            .await
            .map_err(map_cloud_err)?;
        let out: Vec<Value> = reply
            .get("events")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(idx, item)| {
                let kind = item.get("kind").and_then(Value::as_str)?;
                let occurred_at = item
                    .get("occurredAt")
                    .and_then(Value::as_i64)
                    .unwrap_or_default();
                let id = item
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| format!("{kind}:{occurred_at}:{idx}"));
                Some(json!({ "id": id, "kind": kind, "occurredAt": occurred_at }))
            })
            .collect();
        Ok(Value::Array(out))
    }

    pub(super) async fn handle_desktop_recovery_replacement_plan(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let mut meta = load_account_meta(self, &account_id);
        let exists = cloud_has_account_vault(&cloud)
            .await
            .map_err(map_cloud_err)?;
        let (cur_vid, rep_vid) = cloud_replacement_state(&cloud)
            .await
            .map_err(map_cloud_err)?;

        let methods = if exists && let Some(ref vid) = cur_vid {
            let known_pk = (meta.vault_id.as_deref() == Some(vid.as_str()))
                .then_some(meta.methods.has_passkey)
                .flatten();
            let probed = probe_vault_methods(&cloud, vid, known_pk).await?;
            meta.vault_id = Some(vid.clone());
            meta.methods = probed.clone();
            Some(probed)
        } else {
            None
        };

        let replacing_methods = if let Some(ref rvid) = rep_vid {
            let known_pk = (meta.replacing_vault_id.as_deref() == Some(rvid.as_str()))
                .then(|| meta.replacing_methods.as_ref().and_then(|m| m.has_passkey))
                .flatten();
            let probed = probe_vault_methods(&cloud, rvid, known_pk).await?;
            meta.replacing_vault_id = Some(rvid.clone());
            meta.replacing_methods = Some(probed.clone());
            Some(probed)
        } else {
            meta.replacing_vault_id = None;
            meta.replacing_methods = None;
            None
        };
        save_account_meta(self, &account_id, &meta)?;

        let my_uid = super::encode_account_id_bytes(&account_id);
        let mut covered = Vec::new();
        let mut uncovered = Vec::new();
        for row in list_account_e2ee_workspaces(&cloud).await? {
            let held = match row
                .genesis_hash
                .as_deref()
                .and_then(|gh| GenesisHash::parse_lowercase_hex(gh).ok())
            {
                Some(g) => has_installed_custody(self, g.into_bytes())
                    .await
                    .unwrap_or(false),
                None => false,
            };
            if held {
                let status = if let Some(ref gh) = row.genesis_hash
                    && let Ok(g) = GenesisHash::parse_lowercase_hex(gh)
                    && let Ok((_, view)) =
                        fetch_and_verify_ledger_from_cloud(self, &cloud, &row.id, g.into_bytes())
                            .await
                {
                    ledger_recovery_status(&view, my_uid, meta.workspaces.get(&row.id))
                } else {
                    json!({ "kind": "unknown" })
                };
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
            out["methods"] = serde_json::to_value(m).unwrap_or(Value::Null);
        }
        if let Some(rm) = replacing_methods {
            out["replacingMethods"] = serde_json::to_value(rm).unwrap_or(Value::Null);
        }
        Ok(out)
    }

    pub(super) async fn handle_desktop_create_recovery_vault(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        if cloud_has_account_vault(&cloud)
            .await
            .map_err(map_cloud_err)?
        {
            return Err(rec_err(PortErrorKind::Conflict, "exists"));
        }
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let backup_ws_id = match payload.get("backupWorkspaceId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.is_empty() && s.len() <= 128 => Some(s.clone()),
            _ => return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input")),
        };
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = self
            .provision_desktop_vault(&cloud, &locator, method, payload, false)
            .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let vault_id = unlocked.vault_id.clone();
        self.save_vault_meta_and_cache(&account_id, unlocked.vault.clone(), false)
            .await?;

        if matches!(method, DesktopUnlockMethod::Passkey)
            && let Some(ws_id) = backup_ws_id
        {
            let row = list_account_e2ee_workspaces(&cloud)
                .await
                .unwrap_or_default()
                .into_iter()
                .find(|r| r.id == ws_id);
            let result = if let Some(r) = row
                && let Some(gh) = r.genesis_hash
                && self
                    .desktop_seal_one_workspace(
                        &cloud,
                        &account_id,
                        &ws_id,
                        &gh,
                        &locator,
                        &unlocked,
                    )
                    .await
                    .is_ok()
            {
                json!({ "workspaceId": ws_id, "outcome": "Committed", "recoverable": true })
            } else {
                json!({ "workspaceId": ws_id, "outcome": "Failed", "recoverable": false })
            };
            return Ok(json!({
                "outcome": "created",
                "vaultId": vault_id,
                "backup": { "outcome": "settled", "results": [result] },
            }));
        }
        Ok(json!({ "outcome": "created", "vaultId": vault_id }))
    }

    pub(super) async fn handle_desktop_save_recovery_vault_file(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::Passkey,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let dialog = self
            .host_bridge
            .recovery_file_dialog()
            .ok_or_else(|| rec_err(PortErrorKind::Unavailable, "unavailable"))?;
        let Some(path_str) = dialog
            .choose_save_path(DEFAULT_RECOVERY_FILENAME)
            .await
            .map_err(map_cloud_err)?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let Some(mut unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let (file_bytes, ct) = unlocked
            .vault
            .create_recovery_file(&mut OsCryptoRng)
            .map_err(map_vault_code)?;
        save_recovery_file_atomic(Path::new(&path_str), &file_bytes, &locator)?;
        cloud_put_entry(&cloud, &unlocked.vault_id, &ct)
            .await
            .map_err(map_cloud_err)?;
        let vault_id = unlocked.vault_id;
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "saved", "vaultId": vault_id }))
    }

    pub(super) async fn handle_desktop_set_recovery_password(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let new_pw = validate_password(payload.get("password").and_then(Value::as_str))?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let cur_pw = payload.get("currentPassword").and_then(Value::as_str);
        let locator = resolve_locator(self, None, None)?;
        let Some(mut unlocked) =
            desktop_unlock_vault(self, &cloud, &locator, method, cur_pw, None).await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let kdf = Argon2idParams::recovery_vault_v1();
        let (pw_ct, idx) = unlocked
            .vault
            .set_password(&new_pw, &kdf, &mut OsCryptoRng)
            .map_err(map_vault_code)?;
        cloud_put_and_optional_cas(&cloud, &unlocked.vault_id, &pw_ct, Some(&idx))
            .await
            .map_err(map_cloud_err)?;
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "updated" }))
    }

    pub(super) async fn handle_desktop_remove_recovery_password(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::Passkey,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(mut unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let (removed_ref, idx) = unlocked
            .vault
            .remove_password(&mut OsCryptoRng)
            .map_err(map_vault_code)?;
        cloud_cas_index(&cloud, &unlocked.vault_id, &idx)
            .await
            .map_err(map_cloud_err)?;
        let pending =
            cloud_delete_unreferenced(&cloud, &unlocked.vault_id, &removed_ref.entry_id, &idx)
                .await
                .is_err();
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({
            "outcome": if pending { "incomplete" } else { "removed" },
            "pending": pending,
        }))
    }

    pub(super) async fn handle_desktop_setup_workspace_recovery(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let gh = list_account_e2ee_workspaces(&cloud)
            .await?
            .into_iter()
            .find(|r| r.id == workspace_id.0)
            .and_then(|r| r.genesis_hash)
            .ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?;
        self.desktop_seal_one_workspace(
            &cloud,
            &account_id,
            &workspace_id.0,
            &gh,
            &locator,
            &unlocked,
        )
        .await?;
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "Committed", "recoverable": true }))
    }

    pub(super) async fn handle_desktop_setup_recovery_for_workspaces(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let ws_ids: Vec<String> = payload
            .get("workspaceIds")
            .and_then(Value::as_array)
            .ok_or_else(|| rec_err(PortErrorKind::InvalidInput, "invalid-input"))?
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| rec_err(PortErrorKind::InvalidInput, "invalid-input"))
            })
            .collect::<PortResult<Vec<_>>>()?;
        if ws_ids.is_empty() || ws_ids.len() > 256 {
            return Err(rec_err(PortErrorKind::InvalidInput, "invalid-input"));
        }
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let rows = list_account_e2ee_workspaces(&cloud).await?;
        let mut results = Vec::with_capacity(ws_ids.len());
        for ws_id in ws_ids {
            let ok = if let Some(r) = rows.iter().find(|r| r.id == ws_id)
                && let Some(ref gh) = r.genesis_hash
            {
                self.desktop_seal_one_workspace(
                    &cloud,
                    &account_id,
                    &ws_id,
                    gh,
                    &locator,
                    &unlocked,
                )
                .await
                .is_ok()
            } else {
                false
            };
            results.push(json!({
                "workspaceId": ws_id,
                "outcome": if ok { "Committed" } else { "Failed" },
                "recoverable": ok,
            }));
        }
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "settled", "results": results }))
    }

    pub(super) async fn handle_desktop_list_recovery_passkeys(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let passkeys: Vec<Value> = unlocked
            .vault
            .index()
            .passkeys
            .iter()
            .map(|p| json!({ "entryId": p.entry_id, "label": p.label }))
            .collect();
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "listed", "passkeys": passkeys, "pending": [] }))
    }

    pub(super) async fn handle_desktop_add_recovery_passkey(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let label = validate_passkey_label(payload.get("label").and_then(Value::as_str), "")?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(mut unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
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
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let (prf_ct, idx_opt) = unlocked
            .vault
            .add_passkey(&reg, &prf, &label, &mut OsCryptoRng)
            .map_err(map_vault_code)?;
        cloud_put_and_optional_cas(&cloud, &unlocked.vault_id, &prf_ct, idx_opt.as_ref())
            .await
            .map_err(map_cloud_err)?;
        let count = unlocked.vault.index().passkeys.len();
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({ "outcome": "added", "passkeys": count }))
    }

    pub(super) async fn handle_desktop_remove_recovery_passkey(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let entry_id = payload
            .get("entryId")
            .and_then(Value::as_str)
            .filter(|s| is_hex_64(s))
            .ok_or_else(|| rec_err(PortErrorKind::InvalidInput, "invalid-input"))?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(mut unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let idx = unlocked
            .vault
            .remove_passkey(entry_id, &mut OsCryptoRng)
            .map_err(map_vault_code)?;
        cloud_cas_index(&cloud, &unlocked.vault_id, &idx)
            .await
            .map_err(map_cloud_err)?;
        let removed_ok = cloud_delete_unreferenced(&cloud, &unlocked.vault_id, entry_id, &idx)
            .await
            .is_ok();
        let passkeys: Vec<Value> = unlocked
            .vault
            .index()
            .passkeys
            .iter()
            .map(|p| json!({ "entryId": p.entry_id, "label": p.label }))
            .collect();
        self.save_vault_meta_and_cache(&account_id, unlocked.vault, false)
            .await?;
        Ok(json!({
            "outcome": if removed_ok { "removed" } else { "incomplete" },
            "passkeys": passkeys,
            "pending": [],
        }))
    }

    pub(super) async fn handle_desktop_begin_recovery_replacement(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let (current_opt, replacing_opt) = cloud_replacement_state(&cloud)
            .await
            .map_err(map_cloud_err)?;
        if replacing_opt.is_some() {
            return Err(rec_err(PortErrorKind::Conflict, "replacing"));
        }
        if current_opt.is_none() {
            return Err(rec_err(PortErrorKind::NotFound, "missing"));
        }
        let locator = resolve_locator(self, None, None)?;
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
            return Ok(json!({ "outcome": "cancelled" }));
        };
        let mut meta = load_account_meta(self, &account_id);
        sync_meta_from_vault(&mut meta, &unlocked.vault, true);
        meta.replacing_admitted_r.clear();
        save_account_meta(self, &account_id, &meta)?;
        Ok(json!({ "outcome": "begun", "vaultId": unlocked.vault_id }))
    }

    async fn desktop_finish_replacement(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        account_id: &str,
        old_vid: &str,
        locator: &str,
        unlocked: UnlockedDesktopVault,
        compromised: bool,
    ) -> PortResult<Value> {
        let mut meta = load_account_meta(self, account_id);
        let mut covered = Vec::new();
        for row in list_account_e2ee_workspaces(cloud).await? {
            let Some(ref gh) = row.genesis_hash else {
                continue;
            };
            let Ok(genesis) = GenesisHash::parse_lowercase_hex(gh) else {
                continue;
            };
            let gid = genesis.into_bytes();
            let held = has_installed_custody(self, gid)
                .await
                .map_err(|_| rec_err(PortErrorKind::Internal, "storage"))?;
            if !held {
                continue;
            }
            let ws = WorkspaceId(row.id.clone());
            let rt = self
                .resolve_desktop_runtime_for_command(&ws, Some(gid))
                .await?;
            if rt.is_locked().await || !self.is_workspace_unlocked(&ws) {
                Box::pin(rt.unlock())
                    .await
                    .map_err(|e| self.handle_runtime_err(&ws, e))?;
                self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                    ws.clone(),
                    genesis,
                ))?;
                self.finish_workspace_unlock(&ws).await?;
            }
            let member = rt
                .member_id()
                .await
                .ok_or_else(|| rec_err(PortErrorKind::Forbidden, "authentication"))?;
            covered.push((row.id, gh.clone(), ws, gid, rt, member));
        }

        // Phase 1 (compromised only): revoke old recovery devices everywhere first.
        if compromised {
            for (_, _, ws, gid, rt, member) in &covered {
                Box::pin(revoke_prior_recovery_devices(
                    self, cloud, ws, rt, *gid, *member, [0u8; 32],
                ))
                .await
                .map_err(map_cloud_err)?;
            }
        }

        // Phase 2: seal every covered workspace into the new vault before revoking any old R.
        let mut admitted_keep: Vec<([u8; 32], usize)> = Vec::with_capacity(covered.len());
        for (idx, (ws_id, gh, _, _, _, _)) in covered.iter().enumerate() {
            let rec_meta = self
                .desktop_seal_one_workspace(cloud, account_id, ws_id, gh, locator, &unlocked)
                .await?;
            let keep_r: [u8; 32] = hex::decode(&rec_meta.recovery_device_id)
                .ok()
                .and_then(|v| v.try_into().ok())
                .unwrap_or([0u8; 32]);
            meta.workspaces.insert(ws_id.clone(), rec_meta.clone());
            meta.replacing_admitted_r
                .insert(ws_id.clone(), rec_meta.recovery_device_id);
            save_account_meta(self, account_id, &meta)?;
            admitted_keep.push((keep_r, idx));
        }

        // Phase 3 (non-compromised): only once every workspace is backed up in the new vault,
        // revoke the superseded old recovery devices.
        if !compromised {
            for (keep_r, idx) in admitted_keep {
                let (_, _, ws, gid, rt, member) = &covered[idx];
                Box::pin(revoke_prior_recovery_devices(
                    self, cloud, ws, rt, *gid, *member, keep_r,
                ))
                .await
                .map_err(map_cloud_err)?;
            }
        }

        // Phase 4: promote the new vault and retire the old one last.
        drop(
            cloud
                .call_e2ee_endpoint(Ep::E2eeRecoveryVaultFinishReplacement {
                    old_vault_id: old_vid.to_string(),
                    new_vault_id: unlocked.vault_id,
                })
                .await
                .map_err(map_cloud_err)?,
        );
        sync_meta_from_vault(&mut meta, &unlocked.vault, false);
        meta.replacing_vault_id = None;
        meta.replacing_methods = None;
        meta.replacing_admitted_r.clear();
        save_account_meta(self, account_id, &meta)?;
        *self.cached_recovery_vault.lock().await = Some(unlocked.vault);
        Ok(json!({ "outcome": "Committed" }))
    }

    pub(super) async fn handle_desktop_continue_recovery_replacement(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let (old_vid_opt, new_vid_opt) = cloud_replacement_state(&cloud)
            .await
            .map_err(map_cloud_err)?;
        let old_vid = old_vid_opt.ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?;
        let new_vid = new_vid_opt.ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?;
        let compromised = payload
            .get("compromised")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            Some(&new_vid),
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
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

    pub(super) async fn handle_desktop_replace_recovery_vault(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let (old_vid_opt, rep_opt) = cloud_replacement_state(&cloud)
            .await
            .map_err(map_cloud_err)?;
        if rep_opt.is_some() {
            return Err(rec_err(PortErrorKind::Conflict, "replacing"));
        }
        let old_vid = old_vid_opt.ok_or_else(|| rec_err(PortErrorKind::NotFound, "missing"))?;
        let compromised = payload
            .get("compromised")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = self
            .provision_desktop_vault(&cloud, &locator, method, payload, true)
            .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        self.save_vault_meta_and_cache(&account_id, unlocked.vault.clone(), true)
            .await?;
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

    pub(super) async fn handle_desktop_abandon_recovery_replacement(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let Some(rep_vid) = cloud_replacement_state(&cloud)
            .await
            .map_err(map_cloud_err)?
            .1
        else {
            return Ok(json!({ "outcome": "Committed" }));
        };
        let mut meta = load_account_meta(self, &account_id);
        if !meta.replacing_admitted_r.is_empty() {
            let rows = list_account_e2ee_workspaces(&cloud).await?;
            for (ws_id, new_r_hex) in meta.replacing_admitted_r.clone() {
                let target_r: Option<[u8; 32]> =
                    hex::decode(&new_r_hex).ok().and_then(|v| v.try_into().ok());
                if let Some(target_r) = target_r
                    && let Some(row) = rows.iter().find(|r| r.id == ws_id)
                    && let Some(ref gh) = row.genesis_hash
                    && let Ok(genesis) = GenesisHash::parse_lowercase_hex(gh)
                {
                    let gid = genesis.into_bytes();
                    if has_installed_custody(self, gid).await.unwrap_or(false) {
                        let ws = WorkspaceId(ws_id.clone());
                        let rt = self
                            .resolve_desktop_runtime_for_command(&ws, Some(gid))
                            .await?;
                        if rt.is_locked().await || !self.is_workspace_unlocked(&ws) {
                            Box::pin(rt.unlock())
                                .await
                                .map_err(|e| self.handle_runtime_err(&ws, e))?;
                            self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                                ws.clone(),
                                genesis,
                            ))?;
                            self.finish_workspace_unlock(&ws).await?;
                        }
                        if let Some(member) = rt.member_id().await {
                            Box::pin(revoke_specific_recovery_device(
                                self, &cloud, &ws, &rt, gid, member, target_r,
                            ))
                            .await
                            .map_err(map_cloud_err)?;
                        }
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
        drop(
            cloud
                .call_e2ee_endpoint(Ep::E2eeRecoveryVaultAbandonReplacement {
                    vault_id: rep_vid.clone(),
                })
                .await
                .map_err(map_cloud_err)?,
        );
        meta.replacing_vault_id = None;
        meta.replacing_methods = None;
        meta.replacing_admitted_r.clear();
        save_account_meta(self, &account_id, &meta)?;
        let mut guard = self.cached_recovery_vault.lock().await;
        if guard.as_ref().is_some_and(|v| v.vault_id() == rep_vid) {
            *guard = None;
        }
        drop(guard);
        Ok(json!({ "outcome": "Committed" }))
    }

    pub(super) async fn handle_desktop_inspect_recovery_file(&self) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            DesktopUnlockMethod::File,
            None,
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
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
        let cloud = self.require_cloud_rpc().map_err(map_cloud_err)?;
        let account_id = self.current_account_id().await.map_err(map_cloud_err)?;
        let method = parse_method(
            payload.get("method").and_then(Value::as_str),
            DesktopUnlockMethod::File,
        )?;
        let locator = resolve_locator(self, None, None)?;
        let Some(unlocked) = desktop_unlock_vault(
            self,
            &cloud,
            &locator,
            method,
            payload_option_password(payload),
            None,
        )
        .await?
        else {
            return Ok(json!({ "outcome": "cancelled" }));
        };
        self.save_vault_meta_and_cache(&account_id, unlocked.vault.clone(), false)
            .await?;

        let rows = list_account_e2ee_workspaces(&cloud).await?;
        let active_entries: Vec<_> = unlocked
            .vault
            .index()
            .entries
            .iter()
            .filter(|e| !e.retired)
            .cloned()
            .collect();

        let mut results = Vec::new();
        for entry in active_entries {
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
            if has_installed_custody(self, gid).await.unwrap_or(false) {
                continue;
            }
            let ws = WorkspaceId(row.id.clone());
            let attempt: PortResult<bool> = async {
                let rt = self
                    .resolve_desktop_runtime_for_command(&ws, Some(gid))
                    .await?;
                unlock_desktop_runtime_vault(&rt, &unlocked.vault_id, &locator, &unlocked).await?;
                let report = Box::pin(rt.recover_group_from_vault(&entry.entry_id))
                    .await
                    .map_err(|e| self.handle_runtime_err(&ws, e))?;
                if report.group_id != gid {
                    return Err(rec_err(PortErrorKind::Forbidden, "authentication"));
                }
                self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                    ws.clone(),
                    genesis,
                ))?;
                self.finish_workspace_unlock(&ws).await?;
                if let Err(err) = self.refresh_and_emit_status(&ws).await {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        error = %err,
                        "best-effort status refresh after recovery restore failed"
                    );
                }
                Ok(report.partial_recovery)
            }
            .await;

            match attempt {
                Ok(partial) => {
                    let mut item = json!({
                        "workspaceId": row.id,
                        "name": row.name,
                        "outcome": "Committed",
                    });
                    if partial {
                        item["partialEpochKey"] = json!(true);
                    }
                    results.push(item);
                }
                Err(_) => {
                    results.push(json!({
                        "workspaceId": row.id,
                        "name": row.name,
                        "outcome": "Failed",
                    }));
                }
            }
        }
        Ok(json!({ "outcome": "restored", "results": results }))
    }
}
