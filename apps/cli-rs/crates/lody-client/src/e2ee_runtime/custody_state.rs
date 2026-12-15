//! KEK-sealed persistence for Wave RT-1C member invite link secrets, pending join
//! credentials/custody seeds, and account recovery vault metadata.

use super::binding::map_runtime_err;
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::{KekCustody, RuntimeError, WrappedKekBlob};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use zeroize::Zeroizing;

const LINK_SECRETS_FILE: &str = "e2ee_link_secrets.json";
const PENDING_JOINS_FILE: &str = "e2ee_pending_joins.json";
const VAULT_STATE_FILE: &str = "e2ee_vault_state.json";

const LINK_SECRETS_NS: &str = "__lody_account_link_secrets__";
const PENDING_JOINS_NS: &str = "__lody_account_pending_joins__";
const VAULT_STATE_NS: &str = "__lody_account_recovery_vault__";

const LINK_SECRETS_AAD: &[u8] = b"lody-e2ee/custody-state/link-secrets/v1";
const PENDING_JOINS_AAD: &[u8] = b"lody-e2ee/custody-state/pending-joins/v1";
const VAULT_STATE_AAD: &[u8] = b"lody-e2ee/custody-state/recovery-vault/v1";

static STATE_TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

mod zeroizing_string_serde {
    use serde::{Deserialize, Deserializer, Serializer};
    use zeroize::Zeroizing;

    pub fn serialize<S: Serializer>(val: &Zeroizing<String>, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(val.as_str())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Zeroizing<String>, D::Error> {
        String::deserialize(d).map(Zeroizing::new)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedStateEnvelope {
    v: u32,
    key_id: String,
    provider_id: String,
    wrapped_dek_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedLinkSecret {
    pub(super) workspace_id: String,
    pub(super) genesis_hash: String,
    #[serde(with = "zeroizing_string_serde")]
    pub(super) link_secret: Zeroizing<String>,
}

impl std::fmt::Debug for PersistedLinkSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistedLinkSecret")
            .field("workspace_id", &self.workspace_id)
            .field("genesis_hash", &self.genesis_hash)
            .field("link_secret", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedPendingJoin {
    pub(super) workspace_id: String,
    pub(super) genesis_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) genesis_record_hex: Option<String>,
    pub(super) token: String,
    pub(super) offer_json: Value,
    pub(super) request_id_hex: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) server_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) request_mac: Option<String>,
    pub(super) account_id: String,
    pub(super) device_id_hex: String,
    #[serde(with = "zeroizing_string_serde")]
    pub(super) signature_seed_b64: Zeroizing<String>,
    #[serde(with = "zeroizing_string_serde")]
    pub(super) encryption_seed_b64: Zeroizing<String>,
    #[serde(with = "zeroizing_string_serde")]
    pub(super) transport_seed_b64: Zeroizing<String>,
    #[serde(with = "zeroizing_string_serde")]
    pub(super) credential_b64: Zeroizing<String>,
    pub(super) key_package_json: String,
    pub(super) safety_number: String,
}

impl std::fmt::Debug for PersistedPendingJoin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistedPendingJoin")
            .field("workspace_id", &self.workspace_id)
            .field("genesis_hash", &self.genesis_hash)
            .field("request_id_hex", &self.request_id_hex)
            .field("server_request_id", &self.server_request_id)
            .field("device_id_hex", &self.device_id_hex)
            .field("signature_seed_b64", &"[REDACTED]")
            .field("encryption_seed_b64", &"[REDACTED]")
            .field("transport_seed_b64", &"[REDACTED]")
            .field("credential_b64", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedVaultEntry {
    pub(super) entry_id: String,
    pub(super) genesis_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedVaultState {
    pub(super) vault_id: String,
    pub(super) locator: String,
    #[serde(default)]
    pub(super) has_password: bool,
    #[serde(default)]
    pub(super) has_file: bool,
    #[serde(default)]
    pub(super) entries: BTreeMap<String, PersistedVaultEntry>,
}

fn fill_random<const N: usize>() -> PortResult<[u8; N]> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG failed: {e}")))?;
    Ok(buf)
}

fn write_atomic_0600(target: &Path, encoded: &[u8]) -> PortResult<()> {
    let parent = target.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid state path: {}", target.display()),
        )
    })?;
    fs::create_dir_all(parent).map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("create state dir {}: {e}", parent.display()),
        )
    })?;
    let nonce = STATE_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.tmp-{}-{nonce}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state"),
        std::process::id()
    );
    let tmp_path = parent.join(tmp_name);

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res: std::io::Result<()> = (|| {
        let mut file = options.open(&tmp_path)?;
        file.write_all(encoded)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("write temp state file {}: {err}", tmp_path.display()),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            drop(fs::remove_file(&tmp_path));
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("chmod temp state file {}: {err}", tmp_path.display()),
            ));
        }
    }
    fs::rename(&tmp_path, target).map_err(|err| {
        drop(fs::remove_file(&tmp_path));
        PortError::new(
            PortErrorKind::Unavailable,
            format!(
                "rename {} -> {}: {err}",
                tmp_path.display(),
                target.display()
            ),
        )
    })?;
    Ok(())
}

async fn save_sealed<T: Serialize>(
    engine: &LoroE2eeRuntimeEngine,
    file_name: &str,
    namespace: &str,
    aad: &[u8],
    value: &T,
) -> PortResult<()> {
    let Some(dir) = engine.scoped_dir() else {
        return Ok(());
    };
    let plaintext = Zeroizing::new(
        serde_json::to_vec(value)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode state: {e}")))?,
    );
    let dek = Zeroizing::new(fill_random::<32>()?);
    let nonce_bytes = fill_random::<12>()?;
    let cipher = Aes256Gcm::new(dek.as_ref().into());
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            aes_gcm::aead::Payload {
                msg: plaintext.as_slice(),
                aad,
            },
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "seal state AEAD failed"))?;
    let kek = engine.kek_adapter(&WorkspaceId(namespace.to_string()), "lody-host-kek");
    let wrapped = kek
        .wrap_kek(DEFAULT_KEK_ID, aad, &dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let envelope = SealedStateEnvelope {
        v: 1,
        key_id: DEFAULT_KEK_ID.to_string(),
        provider_id: wrapped.provider_id,
        wrapped_dek_b64: BASE64_STANDARD.encode(&wrapped.ciphertext),
        nonce_b64: BASE64_STANDARD.encode(nonce_bytes),
        ciphertext_b64: BASE64_STANDARD.encode(ct),
    };
    let encoded = serde_json::to_vec_pretty(&envelope)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode envelope: {e}")))?;
    write_atomic_0600(&dir.join(file_name), &encoded)
}

async fn load_sealed<T: DeserializeOwned>(
    engine: &LoroE2eeRuntimeEngine,
    file_name: &str,
    namespace: &str,
    aad: &[u8],
) -> PortResult<Option<T>> {
    let Some(dir) = engine.scoped_dir() else {
        return Ok(None);
    };
    let target = dir.join(file_name);
    let bytes = match fs::read(&target) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("read sealed state {}: {err}", target.display()),
            ));
        }
    };
    let envelope: SealedStateEnvelope = serde_json::from_slice(&bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::Forbidden,
            format!("corrupt sealed state {}: {e}", target.display()),
        )
    })?;
    if envelope.v != 1 {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("unsupported sealed state version {}", envelope.v),
        ));
    }
    let wrapped_dek = BASE64_STANDARD
        .decode(&envelope.wrapped_dek_b64)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "corrupt wrapped_dek_b64"))?;
    let nonce = BASE64_STANDARD
        .decode(&envelope.nonce_b64)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "corrupt nonce_b64"))?;
    let ct = BASE64_STANDARD
        .decode(&envelope.ciphertext_b64)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "corrupt ciphertext_b64"))?;
    if nonce.len() != 12 {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "corrupt sealed state nonce length",
        ));
    }
    let kek = engine.kek_adapter(&WorkspaceId(namespace.to_string()), "lody-host-kek");
    let dek = kek
        .unwrap_kek(
            &envelope.key_id,
            aad,
            &WrappedKekBlob {
                provider_id: envelope.provider_id,
                ciphertext: wrapped_dek,
            },
        )
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    let cipher = Aes256Gcm::new(dek.as_ref().into());
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                aes_gcm::aead::Payload { msg: &ct, aad },
            )
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "sealed state AEAD mismatch"))?,
    );
    let decoded = serde_json::from_slice(&plain).map_err(|e| {
        PortError::new(
            PortErrorKind::Forbidden,
            format!("decode sealed state payload: {e}"),
        )
    })?;
    Ok(Some(decoded))
}

pub(super) async fn load_link_secrets(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<BTreeMap<String, PersistedLinkSecret>> {
    Ok(
        load_sealed(engine, LINK_SECRETS_FILE, LINK_SECRETS_NS, LINK_SECRETS_AAD)
            .await?
            .unwrap_or_default(),
    )
}

pub(super) async fn save_link_secrets(
    engine: &LoroE2eeRuntimeEngine,
    map: &BTreeMap<String, PersistedLinkSecret>,
) -> PortResult<()> {
    save_sealed(
        engine,
        LINK_SECRETS_FILE,
        LINK_SECRETS_NS,
        LINK_SECRETS_AAD,
        map,
    )
    .await
}

pub(super) async fn load_pending_joins(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<BTreeMap<String, PersistedPendingJoin>> {
    Ok(load_sealed(
        engine,
        PENDING_JOINS_FILE,
        PENDING_JOINS_NS,
        PENDING_JOINS_AAD,
    )
    .await?
    .unwrap_or_default())
}

pub(super) async fn save_pending_joins(
    engine: &LoroE2eeRuntimeEngine,
    map: &BTreeMap<String, PersistedPendingJoin>,
) -> PortResult<()> {
    save_sealed(
        engine,
        PENDING_JOINS_FILE,
        PENDING_JOINS_NS,
        PENDING_JOINS_AAD,
        map,
    )
    .await
}

pub(super) async fn load_vault_state(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<Option<PersistedVaultState>> {
    load_sealed(engine, VAULT_STATE_FILE, VAULT_STATE_NS, VAULT_STATE_AAD).await
}

pub(super) async fn save_vault_state(
    engine: &LoroE2eeRuntimeEngine,
    state: &PersistedVaultState,
) -> PortResult<()> {
    save_sealed(
        engine,
        VAULT_STATE_FILE,
        VAULT_STATE_NS,
        VAULT_STATE_AAD,
        state,
    )
    .await
}
