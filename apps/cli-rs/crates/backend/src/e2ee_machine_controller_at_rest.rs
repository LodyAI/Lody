//! Legacy schema 2 migration keys for encrypted workspace namespace databases on the desktop daemon.
//!
//! The key is derived in memory from the device encryption seed held in the unsealed workspace
//! custody, bound to `(server_id, group_id, device_id)` with the same HKDF-SHA256 domain
//! separation as `lody-client`'s mobile runtime, so one device secret yields the same key on
//! every unlock without ever persisting it. The custody DEK is not used because `rewrap_kek`
//! rotates it. The key reaches the engine through [`super::E2eeKeyringBridgePort`] before the
//! runtime pushes keyring state, so sealed files can migrate before content access.

use super::E2eeMachineLifecycleController;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::loro_e2ee_core::DeviceId;
use loro_e2ee::loro_e2ee_core::kdf::hkdf_sha256;
use zeroize::Zeroizing;

const AT_REST_KEY_INFO: &[u8] = b"lody/namespace-at-rest-key/v1\0";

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

impl E2eeMachineLifecycleController {
    /// Supplies the legacy decryption key to the migration-only provider.
    /// Call it before `E2eeRuntime::unlock` can access the namespace.
    pub(super) async fn install_workspace_at_rest_key(
        &self,
        workspace_id: &str,
        genesis_hash: &[u8; 32],
        device_id: &DeviceId,
        encryption_seed: &[u8; 32],
    ) -> PortResult<()> {
        let key = derive_workspace_at_rest_key(
            self.cfg.profile.server_id.as_str(),
            genesis_hash,
            device_id,
            encryption_seed,
        )?;
        self.cfg
            .keyring_bridge
            .install_at_rest_key(workspace_id, key)
            .await
    }

    /// Forgets the workspace at-rest key after an unlock that did not mount the workspace.
    pub(super) fn forget_workspace_at_rest_key(&self, workspace_id: &str) {
        self.cfg.keyring_bridge.forget_at_rest_key(workspace_id);
    }
}

impl super::ManagedWorkspace {
    pub(super) fn clear_secrets(&mut self) {
        use zeroize::Zeroize as _;
        self.device_credential.zeroize();
        self.transport_seed.zeroize();
        self.encryption_seed.zeroize();
        self.signature_seed.zeroize();
        self.p384_private_scalar.zeroize();
        self.private_rooms.clear();
        self.epoch_keys.clear();
        self.cached_ledger_view = None;
        self.installed_epochs.clear();
    }
}

impl Drop for super::ManagedWorkspace {
    fn drop(&mut self) {
        self.clear_secrets();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Desktop and mobile must derive the same key from the same custody so a namespace sealed
    /// by one host build opens under the other; this vector is the HKDF-SHA256 output of the
    /// shared `lody/namespace-at-rest-key/v1` formula, computed independently with RFC 5869.
    #[test]
    fn at_rest_key_matches_shared_vector_and_is_bound_to_server_group_and_device() {
        let seed = [7u8; 32];
        let base = derive_workspace_at_rest_key("srv", &[1; 32], &[2; 32], &seed).unwrap();
        assert_eq!(hex::encode(*base), KNOWN_VECTOR_HEX);
        for other in [
            derive_workspace_at_rest_key("srv2", &[1; 32], &[2; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[3; 32], &[2; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[1; 32], &[4; 32], &seed).unwrap(),
            derive_workspace_at_rest_key("srv", &[1; 32], &[2; 32], &[8; 32]).unwrap(),
        ] {
            assert_ne!(*base, *other);
        }
    }

    const KNOWN_VECTOR_HEX: &str =
        "a77cad850e9cf8a922bb3ca86211aa5cc2b00477c95a261c000707c2aabd90dc";
}
