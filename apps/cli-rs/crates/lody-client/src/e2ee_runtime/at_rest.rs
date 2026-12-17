//! R19 local at-rest keys for encrypted workspace namespace databases.
//!
//! An encrypted workspace's `ns_<hex>.sqlite3` is sealed by `loro-repo-storage` with a 32-byte
//! key the host supplies per namespace. The key is never persisted: it is derived on unlock from
//! the device secrets inside the workspace custody container, which only opens through the host
//! `KekCustody` (OS keystore). The custody DEK is not used because `rewrap_kek` rotates it, while
//! the device secrets stay fixed for the device's lifetime in the workspace.
//!
//! Plaintext and locked workspaces have no key, so their namespaces open unchanged (or, once
//! sealed, fail closed with `at_rest` `key_required`).

use super::LoroE2eeRuntimeEngine;
use super::custody::unseal_custody_blob;
use crate::e2ee::ClientE2eeEngine;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::CustodyScope;
use loro_e2ee::loro_e2ee_core::kdf::hkdf_sha256;
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

const AT_REST_KEY_INFO: &[u8] = b"lody/namespace-at-rest-key/v1\0";

/// Per-namespace at-rest keys of unlocked encrypted workspaces.
///
/// The composition root that opens `RepoEngine` reads keys from this ring in its
/// `AtRestKeyProvider`; `LoroE2eeRuntimeEngine` installs a key when a workspace unlocks and
/// forgets it when the workspace locks.
#[derive(Default)]
pub struct AtRestKeyRing {
    keys: RwLock<BTreeMap<String, Zeroizing<[u8; 32]>>>,
}

impl AtRestKeyRing {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Returns the at-rest key of `namespace`, or `None` for plaintext and locked workspaces.
    #[must_use]
    pub fn key_for(&self, namespace: &str) -> Option<Zeroizing<[u8; 32]>> {
        self.keys.read().get(namespace).cloned()
    }

    pub(super) fn install(&self, namespace: &str, key: Zeroizing<[u8; 32]>) {
        self.keys.write().insert(namespace.to_string(), key);
    }

    pub(super) fn forget(&self, namespace: &str) {
        self.keys.write().remove(namespace);
    }
}

impl std::fmt::Debug for AtRestKeyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AtRestKeyRing")
            .field("namespaces", &self.keys.read().len())
            .finish()
    }
}

/// Derives the namespace at-rest key bound to `(server_id, group_id, device_id)`.
pub(super) fn derive_workspace_at_rest_key(
    server_id: &str,
    group_id: &[u8; 32],
    device_id: &[u8; 32],
    device_encryption_seed: &[u8; 32],
) -> PortResult<Zeroizing<[u8; 32]>> {
    let mut info = Vec::with_capacity(AT_REST_KEY_INFO.len() + server_id.len() + 1 + 32);
    info.extend_from_slice(AT_REST_KEY_INFO);
    info.extend_from_slice(server_id.as_bytes());
    info.push(0);
    info.extend_from_slice(device_id);
    hkdf_sha256::<32>(device_encryption_seed, Some(group_id), &info)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("at-rest key: {e}")))
}

impl LoroE2eeRuntimeEngine {
    /// Marks an encrypted workspace unlocked and installs its namespace at-rest key before any
    /// content access can open the namespace database.
    pub(super) async fn finish_workspace_unlock(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.mark_workspace_unlocked(workspace_id, true);
        let Some(ring) = self.at_rest_keys.as_ref() else {
            return Ok(());
        };
        let key = match self.derive_unlocked_at_rest_key(workspace_id).await {
            Ok(key) => key,
            Err(err) => {
                self.mark_workspace_unlocked(workspace_id, false);
                return Err(err);
            }
        };
        ring.install(&workspace_id.0, key);
        Ok(())
    }
}

impl LoroE2eeRuntimeEngine {
    async fn derive_unlocked_at_rest_key(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Zeroizing<[u8; 32]>> {
        let Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) =
            self.pinned_mode(workspace_id)
        else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "at-rest key requires an encrypted workspace pin",
            ));
        };
        let scope = CustodyScope {
            server_id: self
                .control_backend
                .profile()
                .server_id
                .as_str()
                .to_string(),
            group_id: GenesisHash::parse_lowercase_hex(&genesis_hash)?.into_bytes(),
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
        let custody = unseal_custody_blob(self, workspace_id, &scope, &loaded, true).await?;
        derive_workspace_at_rest_key(
            &scope.server_id,
            &scope.group_id,
            &custody.device_id,
            &custody.secrets.encryption_seed,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The key must survive restarts (same custody → same key) and must differ per device and
    /// per workspace so one device's key never opens another's namespace file.
    #[test]
    fn at_rest_key_is_stable_and_bound_to_server_group_and_device() {
        let seed = [7u8; 32];
        let base = derive_workspace_at_rest_key("srv", &[1; 32], &[2; 32], &seed).unwrap();
        let again = derive_workspace_at_rest_key("srv", &[1; 32], &[2; 32], &seed).unwrap();
        assert_eq!(*base, *again);
        for other in [
            derive_workspace_at_rest_key("srv2", &[1; 32], &[2; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[3; 32], &[2; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[1; 32], &[4; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[1; 32], &[2; 32], &[8; 32]).unwrap(),
        ] {
            assert_ne!(*base, *other);
        }
        assert_ne!(*base, seed);
    }
}
