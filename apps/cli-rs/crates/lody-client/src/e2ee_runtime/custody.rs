//! Single-unseal workspace custody primitive, KEK-sealed pending state persistence,
//! and device credential / epoch key unsealing.

use super::lifecycle::map_runtime_err;
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::ClientE2eeEngine;
use crate::util::random_bytes;
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::MembershipId;
use loro_e2ee::{
    CustodyContainer, CustodyScope, E2eeRuntime, KekCustody, RuntimeError, WrappedKekBlob,
    custody_kek_aad,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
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

/// Unsealed workspace custody loaded with a single SQLite read and single Keychain unwrap.
pub(super) struct UnsealedWorkspaceCustody {
    pub(super) scope: CustodyScope,
    pub(super) genesis_hash: String,
    pub(super) container: CustodyContainer,
    pub(super) dek: Zeroizing<[u8; 32]>,
    pub(super) credential_hex: Zeroizing<String>,
}

impl UnsealedWorkspaceCustody {
    pub(super) fn open_device_secrets(&self) -> PortResult<NodeDeviceSecrets> {
        let (secrets, _ident) = loro_e2ee::custody::open_device_secrets(
            &self.dek,
            &self.scope.group_id,
            NodeDeviceKind::Personal,
            &ProtocolProfile::LODY_V1,
            &self.container.encrypted_device_blob,
        )
        .map_err(|e| map_runtime_err(&e))?;
        Ok(secrets)
    }

    pub(super) fn open_installed_epoch(
        &self,
        epoch: u32,
        expected_commitment: Option<[u8; 32]>,
    ) -> PortResult<Zeroizing<[u8; 32]>> {
        let entry = self
            .container
            .installed_epochs
            .iter()
            .find(|e| {
                e.epoch == epoch && expected_commitment.is_none_or(|commit| e.commitment == commit)
            })
            .ok_or_else(|| {
                PortError::new(PortErrorKind::NotFound, "installed epoch key not found")
            })?;
        loro_e2ee::custody::open_installed_epoch(
            &self.dek,
            &self.scope.group_id,
            &self.container.device_id,
            entry,
        )
        .map_err(|e| map_runtime_err(&e))
    }
}

/// Complete active device custody & runtime handle unsealed in a single pass.
pub(super) struct ActiveDeviceMaterial {
    pub(super) custody: UnsealedWorkspaceCustody,
    pub(super) signature_seed: Zeroizing<[u8; 32]>,
    pub(super) device_id: [u8; 32],
    pub(super) membership_id: Option<MembershipId>,
    pub(super) runtime: Arc<E2eeRuntime>,
}

impl ActiveDeviceMaterial {
    pub(super) fn scope(&self) -> &CustodyScope {
        &self.custody.scope
    }

    pub(super) fn genesis_hash(&self) -> &str {
        &self.custody.genesis_hash
    }

    pub(super) fn credential_hex(&self) -> &Zeroizing<String> {
        &self.custody.credential_hex
    }
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn unseal_custody_container(
        &self,
        workspace_id: &WorkspaceId,
        scope: &CustodyScope,
        container: &CustodyContainer,
    ) -> PortResult<Zeroizing<[u8; 32]>> {
        let kek = self.kek_adapter(workspace_id, "lody-host-kek");
        let aad = custody_kek_aad(scope, &container.device_id).map_err(|e| map_runtime_err(&e))?;
        kek.unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
            .await
            .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))
    }

    /// Single canonical custody-unseal primitive: enforces pinned encrypted mode, unlocked slot,
    /// non-revoked/non-wiped state, loads SQLite custody once, and unwraps the Keychain DEK once.
    pub(super) async fn unseal_workspace_custody(
        &self,
        workspace_id: &WorkspaceId,
        expected_genesis_hex: Option<&str>,
    ) -> PortResult<UnsealedWorkspaceCustody> {
        let expected_gid = expected_genesis_hex
            .map(|raw| GenesisHash::parse_lowercase_hex(raw).map(GenesisHash::into_bytes))
            .transpose()?;

        let (genesis_hash, group_id) = match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                let pinned_gid = GenesisHash::parse_lowercase_hex(&genesis_hash)?.into_bytes();
                if let Some(exp) = expected_gid
                    && exp != pinned_gid
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee workspace genesis_hash mismatch against pinned mode",
                    ));
                }
                (genesis_hash, pinned_gid)
            }
            Some(WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Unknown) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee workspace is not in encrypted mode",
                ));
            }
            None => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee workspace is not pinned yet",
                ));
            }
        };

        let (revoked_reason, is_unlocked) = self.slot_custody_status(workspace_id)?;
        if let Some(reason) = revoked_reason {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("e2ee workspace revoked ({})", reason.as_str()),
            ));
        }

        let server_id = self
            .control_backend
            .profile()
            .server_id
            .as_str()
            .to_string();
        let scope = CustodyScope {
            server_id,
            group_id,
        };
        let loaded = self
            .store
            .load(&scope)
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee workspace custody not initialized",
                )
            })?;

        if let Some(wipe) = loaded.safety_flags.effective_wipe_reason() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("e2ee workspace wiped ({})", wipe.as_str()),
            ));
        }
        if loaded.upgrade_required || !loaded.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee workspace upgrade required",
            ));
        }
        if loaded.custody_blob.is_empty() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "e2ee workspace custody blob is empty",
            ));
        }
        if !is_unlocked {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "e2ee workspace is locked; unlock before accessing device credential",
            ));
        }

        let container = CustodyContainer::decode(&loaded.custody_blob)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if container.wiped {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee workspace custody container wiped",
            ));
        }
        let encrypted_blob = container
            .encrypted_credential_blob
            .as_deref()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee workspace custody missing encrypted_credential_blob",
                )
            })?;

        let dek = self
            .unseal_custody_container(workspace_id, &scope, &container)
            .await?;
        let raw_cred = loro_e2ee::custody::open_device_credential(
            &dek,
            &group_id,
            &container.device_id,
            encrypted_blob,
        )
        .map_err(|e| map_runtime_err(&e))?;
        let credential_hex = Zeroizing::new(hex::encode(*raw_cred));

        Ok(UnsealedWorkspaceCustody {
            scope,
            genesis_hash,
            container,
            dek,
            credential_hex,
        })
    }

    pub(super) async fn resolve_active_device_credential_hex_inner(
        &self,
        workspace_id: &WorkspaceId,
        expected_genesis_hex: Option<&str>,
    ) -> PortResult<Zeroizing<String>> {
        let custody = self
            .unseal_workspace_custody(workspace_id, expected_genesis_hex)
            .await?;
        Ok(custody.credential_hex)
    }

    pub(super) async fn unseal_active_device_material(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<ActiveDeviceMaterial> {
        let custody = self.unseal_workspace_custody(workspace_id, None).await?;
        let secrets = custody.open_device_secrets()?;
        let device_id = custody.container.device_id;
        let group_id = custody.scope.group_id;
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(group_id))
            .await?;
        let membership_id = rt.member_id().await;
        Ok(ActiveDeviceMaterial {
            custody,
            signature_seed: Zeroizing::new(secrets.signature_seed),
            device_id,
            membership_id,
            runtime: rt,
        })
    }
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
    let dek = Zeroizing::new(random_bytes::<32>()?);
    let nonce_bytes = random_bytes::<12>()?;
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
