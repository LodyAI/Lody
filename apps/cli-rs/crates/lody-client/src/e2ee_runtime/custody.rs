//! Unified E2EE custody unsealing and KEK-sealed local state persistence.
//!
//! All workspace custody unsealing flows through [`LoroE2eeRuntimeEngine::unseal_workspace_custody`]
//! (one SQLite load + one Keychain `unwrap_kek` call, zero `E2eeRuntime` locks awaited across
//! `DeviceCredentialResolver` callbacks).

use super::lifecycle::{WorkspaceE2eeSlot, map_runtime_err};
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{
    ClientE2eeEngine, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, E2EE_REASON_UPGRADE_REQUIRED,
};
use crate::util::{is_lowercase_hex_64, random_bytes};
use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::cbor::{CborLimits, CborValue, encode_bounded};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, MembershipId};
use loro_e2ee::{
    CustodyContainer, CustodyScope, E2eeStore, GroupLocalState, KekCustody,
    LedgerCheckpointPayload, RuntimeError, WrappedKekBlob, custody_kek_aad,
};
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
const PENDING_ROLE_CHANGES_FILE: &str = "e2ee_pending_role_changes.json";
const VAULT_STATE_FILE: &str = "e2ee_vault_state.json";
const MEMBER_KEY_DELIVERIES_FILE: &str = "e2ee_member_key_deliveries.json";

const LINK_SECRETS_NS: &str = "__lody_account_link_secrets__";
const PENDING_JOINS_NS: &str = "__lody_account_pending_joins__";
const PENDING_ROLE_CHANGES_NS: &str = "__lody_account_pending_role_changes__";
const VAULT_STATE_NS: &str = "__lody_account_recovery_vault__";
const MEMBER_KEY_DELIVERIES_NS: &str = "__lody_account_member_key_deliveries__";

const LINK_SECRETS_AAD: &[u8] = b"lody-e2ee/custody-state/link-secrets/v1";
const PENDING_JOINS_AAD: &[u8] = b"lody-e2ee/custody-state/pending-joins/v1";
const PENDING_ROLE_CHANGES_AAD: &[u8] = b"lody-e2ee/custody-state/pending-role-changes/v1";
const VAULT_STATE_AAD: &[u8] = b"lody-e2ee/custody-state/recovery-vault/v1";
const MEMBER_KEY_DELIVERIES_AAD: &[u8] = b"lody-e2ee/custody-state/member-key-deliveries/v1";

static STATE_TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Unsealed workspace custody material obtained from a single SQLite load + single KEK unwrap.
pub(super) struct UnsealedWorkspaceCustody {
    pub(super) scope: CustodyScope,
    pub(super) genesis_hash: String,
    pub(super) device_id: [u8; 32],
    pub(super) member_id: MembershipId,
    pub(super) credential_hex: Zeroizing<String>,
    pub(super) secrets: NodeDeviceSecrets,
    pub(super) checkpoint: Option<([u8; 32], u64)>,
    pub(super) container: CustodyContainer,
    pub(super) dek: Zeroizing<[u8; 32]>,
}

impl UnsealedWorkspaceCustody {
    pub(super) fn signature_seed(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.secrets.signature_seed)
    }

    pub(super) fn open_installed_epoch(
        &self,
        epoch: u32,
        commitment: &[u8; 32],
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let Some(entry) = self
            .container
            .installed_epochs
            .iter()
            .find(|e| e.epoch == epoch && &e.commitment == commitment)
        else {
            return Ok(None);
        };
        let key = loro_e2ee::custody::open_installed_epoch(
            &self.dek,
            &self.scope.group_id,
            &self.device_id,
            entry,
        )
        .map_err(|e| map_runtime_err(&e))?;
        Ok(Some(key))
    }

    pub(super) fn open_epoch_by_number(
        &self,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let Some(entry) = self
            .container
            .installed_epochs
            .iter()
            .find(|e| e.epoch == epoch)
        else {
            return Ok(None);
        };
        let key = loro_e2ee::custody::open_installed_epoch(
            &self.dek,
            &self.scope.group_id,
            &self.device_id,
            entry,
        )
        .map_err(|e| map_runtime_err(&e))?;
        Ok(Some(key))
    }

    /// Refreshes cached container & checkpoint metadata from `store` using the already-unsealed DEK.
    pub(super) async fn refresh_from_store(&mut self, store: &dyn E2eeStore) -> PortResult<()> {
        if let Some(state) = store
            .load(&self.scope)
            .await
            .map_err(|e| map_runtime_err(&RuntimeError::Store(e)))?
        {
            self.container = CustodyContainer::decode(&state.custody_blob)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            self.checkpoint = LedgerCheckpointPayload::decode(&state.ledger_checkpoint_cbor)
                .ok()
                .map(|c| (c.head, c.length));
        }
        Ok(())
    }
}

pub(super) struct RawUnsealedCustody {
    pub(super) device_id: [u8; 32],
    pub(super) member_id: MembershipId,
    pub(super) credential_hex: Option<Zeroizing<String>>,
    pub(super) secrets: NodeDeviceSecrets,
    pub(super) container: CustodyContainer,
    pub(super) dek: Zeroizing<[u8; 32]>,
}

/// Unwraps and decrypts a persisted [`GroupLocalState`] custody container in a single KEK call.
pub(super) async fn unseal_custody_blob(
    engine: &LoroE2eeRuntimeEngine,
    kek_ws: &WorkspaceId,
    scope: &CustodyScope,
    loaded: &GroupLocalState,
    open_secrets: bool,
) -> PortResult<RawUnsealedCustody> {
    unseal_custody_blob_with_bridge(&engine.host_bridge, kek_ws, scope, loaded, open_secrets).await
}

pub(super) async fn unseal_custody_blob_with_bridge(
    host_bridge: &std::sync::Arc<dyn crate::host_bridge::ClientHostBridge>,
    kek_ws: &WorkspaceId,
    scope: &CustodyScope,
    loaded: &GroupLocalState,
    open_secrets: bool,
) -> PortResult<RawUnsealedCustody> {
    let container = CustodyContainer::decode(&loaded.custody_blob)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if container.wiped {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("{E2EE_REASON_REVOKED}workspace custody container wiped"),
        ));
    }
    let aad = custody_kek_aad(scope, &container.device_id).map_err(|e| map_runtime_err(&e))?;
    let dek = crate::e2ee_adapter::HostBridgeKekAdapter::new(
        std::sync::Arc::clone(host_bridge),
        kek_ws.0.clone(),
        "lody-host-kek",
    )
    .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
    .await
    .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;

    let credential_hex = container
        .encrypted_credential_blob
        .as_deref()
        .map(|blob| {
            loro_e2ee::custody::open_device_credential(
                &dek,
                &scope.group_id,
                &container.device_id,
                blob,
            )
            .map(|raw| Zeroizing::new(hex::encode(*raw)))
            .map_err(|e| map_runtime_err(&e))
        })
        .transpose()?;

    let secrets = if open_secrets {
        let (s, ident) = loro_e2ee::custody::open_device_secrets(
            &dek,
            &scope.group_id,
            NodeDeviceKind::Personal,
            &ProtocolProfile::LODY_V1,
            &container.encrypted_device_blob,
        )
        .map_err(|e| map_runtime_err(&e))?;
        if ident.device_id != container.device_id {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "custody device_id mismatch after decrypt",
            ));
        }
        s
    } else {
        NodeDeviceSecrets {
            transport_seed: [0u8; 32],
            encryption_seed: [0u8; 32],
            signature_seed: [0u8; 32],
        }
    };

    Ok(RawUnsealedCustody {
        device_id: container.device_id,
        member_id: container.member_id,
        credential_hex,
        secrets,
        container,
        dek,
    })
}

impl LoroE2eeRuntimeEngine {
    /// Single primitive loading SQLite custody and unwrapping the host KEK once for an active,
    /// unlocked, unrevoked workspace.
    pub(super) async fn unseal_workspace_custody(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<UnsealedWorkspaceCustody> {
        self.unseal_workspace_custody_checked(ws, None, true).await
    }

    pub(super) async fn unseal_workspace_custody_checked(
        &self,
        ws: &WorkspaceId,
        expected_genesis_hex: Option<&str>,
        open_secrets: bool,
    ) -> PortResult<UnsealedWorkspaceCustody> {
        let expected_gid = expected_genesis_hex
            .map(|raw| GenesisHash::parse_lowercase_hex(raw).map(GenesisHash::into_bytes))
            .transpose()?;

        let (genesis_hash, group_id) = match self.pinned_mode(ws) {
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

        // Read slot state synchronously and release before any `.await` (Invariant 6).
        let (revoked_reason, is_unlocked) = {
            let guard = self.workspaces.read();
            match guard.get(ws) {
                Some(WorkspaceE2eeSlot::Encrypted(slot)) => (slot.revoked_reason, slot.unlocked),
                _ => (None, false),
            }
        };
        if let Some(reason) = revoked_reason {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{E2EE_REASON_REVOKED}{}", reason.as_str()),
            ));
        }

        let scope = CustodyScope {
            server_id: self
                .control_backend
                .profile()
                .server_id
                .as_str()
                .to_string(),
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
                format!("{E2EE_REASON_PENDING_WIPE}{}", wipe.as_str()),
            ));
        }
        if loaded.upgrade_required || !loaded.safety_flags.upgrade_halts.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("{E2EE_REASON_UPGRADE_REQUIRED}workspace upgrade required"),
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

        let checkpoint = (!loaded.ledger_checkpoint_cbor.is_empty())
            .then(|| LedgerCheckpointPayload::decode(&loaded.ledger_checkpoint_cbor).ok())
            .flatten()
            .map(|c| (c.head, c.length));

        let raw = unseal_custody_blob(self, ws, &scope, &loaded, open_secrets).await?;
        let credential_hex = raw.credential_hex.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee workspace custody missing encrypted_credential_blob",
            )
        })?;

        Ok(UnsealedWorkspaceCustody {
            scope,
            genesis_hash,
            device_id: raw.device_id,
            member_id: raw.member_id,
            credential_hex,
            secrets: raw.secrets,
            checkpoint,
            container: raw.container,
            dek: raw.dek,
        })
    }
}

pub(super) async fn resolve_active_device_credential_hex(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: Option<&str>,
) -> PortResult<Zeroizing<String>> {
    engine
        .unseal_workspace_custody_checked(workspace_id, expected_genesis_hex, false)
        .await
        .map(|c| c.credential_hex)
}

/// Encodes a [`KeyBundle`] into its canonical 4-element CBOR array for `admit_member`.
pub fn encode_key_bundle_cbor(kb: &KeyBundle) -> PortResult<Vec<u8>> {
    encode_bounded(
        &CborValue::Array(vec![
            CborValue::Bytes(kb.control_public_key().to_vec()),
            CborValue::Bytes(kb.signing_public_key().to_vec()),
            CborValue::Bytes(kb.encryption_public_key().to_vec()),
            CborValue::Bytes(kb.transport_public_key().to_vec()),
        ]),
        &CborLimits::RECORD,
    )
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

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

/// Durable intent for a post-admission `SetRole` record so a transient failure
/// after `AdmitMember` never silently leaves an intended Guest as Member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct PersistedPendingRoleChange {
    pub(super) workspace_id: String,
    pub(super) membership_id_hex: String,
    /// Admitted user bound to this intent; a resume must present the same user.
    pub(super) user_id_hex: String,
    /// Original admission request bound to this intent; a resume must present the same request.
    pub(super) request_id_hex: String,
    pub(super) role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) admit_record_hash_hex: Option<String>,
}

pub(super) fn write_atomic_0600(target: &Path, encoded: &[u8]) -> PortResult<()> {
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

/// An admission this device approved and still owes (or has sent) the current epoch key.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedKeyDelivery {
    pub(super) account_id: String,
    pub(super) workspace_id: String,
    pub(super) request_id: String,
    pub(super) delivered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) code: Option<String>,
}

pub(super) async fn load_key_deliveries(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<BTreeMap<String, PersistedKeyDelivery>> {
    Ok(load_sealed(
        engine,
        MEMBER_KEY_DELIVERIES_FILE,
        MEMBER_KEY_DELIVERIES_NS,
        MEMBER_KEY_DELIVERIES_AAD,
    )
    .await?
    .unwrap_or_default())
}

pub(super) async fn save_key_deliveries(
    engine: &LoroE2eeRuntimeEngine,
    map: &BTreeMap<String, PersistedKeyDelivery>,
) -> PortResult<()> {
    save_sealed(
        engine,
        MEMBER_KEY_DELIVERIES_FILE,
        MEMBER_KEY_DELIVERIES_NS,
        MEMBER_KEY_DELIVERIES_AAD,
        map,
    )
    .await
}

pub(super) async fn load_pending_role_changes(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<BTreeMap<String, PersistedPendingRoleChange>> {
    Ok(load_sealed(
        engine,
        PENDING_ROLE_CHANGES_FILE,
        PENDING_ROLE_CHANGES_NS,
        PENDING_ROLE_CHANGES_AAD,
    )
    .await?
    .unwrap_or_default())
}

pub(super) async fn save_pending_role_changes(
    engine: &LoroE2eeRuntimeEngine,
    map: &BTreeMap<String, PersistedPendingRoleChange>,
) -> PortResult<()> {
    save_sealed(
        engine,
        PENDING_ROLE_CHANGES_FILE,
        PENDING_ROLE_CHANGES_NS,
        PENDING_ROLE_CHANGES_AAD,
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

pub(super) fn has_valid_account_hash(name: &[u8]) -> bool {
    std::str::from_utf8(name).is_ok_and(is_lowercase_hex_64)
}
