//! Legacy schema 2 namespace decryption for mobile and app-server upgrades.
//! Derive the original key from the stable device seed on unlock. The custody DEK
//! rotates during KEK rewrap and cannot identify the original storage key.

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

    /// Clears all cached namespace at-rest keys (e.g. on client teardown or stop).
    pub fn forget_all(&self) {
        self.keys.write().clear();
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
    /// Installs the workspace's legacy at-rest key before `rt.unlock()` can push keyring state
    /// and open a `schema_version = 2` namespace database, forgetting it again if the guard drops
    /// uncommitted (unlock failure, early return, or cancellation).
    pub(super) async fn prepare_at_rest_key_for_unlock(
        &self,
        workspace_id: &WorkspaceId,
        rt: &loro_e2ee::E2eeRuntime,
        allow_upgrade_halt: bool,
    ) -> PendingAtRestKeyGuard<'_> {
        let Some(ring) = self.at_rest_keys.as_deref() else {
            return PendingAtRestKeyGuard::noop();
        };
        if ring.key_for(&workspace_id.0).is_some() && self.is_workspace_unlocked(workspace_id) {
            return PendingAtRestKeyGuard::noop();
        }
        let scope = match rt.scope().await {
            Some(scope) => scope,
            None => match self.pinned_mode(workspace_id) {
                Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                    let Ok(group_id) = GenesisHash::parse_lowercase_hex(&genesis_hash)
                        .map(GenesisHash::into_bytes)
                    else {
                        return PendingAtRestKeyGuard::noop();
                    };
                    CustodyScope {
                        server_id: self
                            .control_backend()
                            .profile()
                            .server_id
                            .as_str()
                            .to_string(),
                        group_id,
                    }
                }
                _ => return PendingAtRestKeyGuard::noop(),
            },
        };
        let Ok(Some(loaded)) = self.store.load(&scope).await else {
            return PendingAtRestKeyGuard::noop();
        };
        if loaded.safety_flags.effective_wipe_reason().is_some()
            || (!allow_upgrade_halt
                && (loaded.upgrade_required || !loaded.safety_flags.upgrade_halts.is_empty()))
            || loaded.custody_blob.is_empty()
        {
            return PendingAtRestKeyGuard::noop();
        }
        let Ok(custody) = unseal_custody_blob(self, workspace_id, &scope, &loaded, true).await
        else {
            return PendingAtRestKeyGuard::noop();
        };
        let Ok(key) = derive_workspace_at_rest_key(
            &scope.server_id,
            &scope.group_id,
            &custody.device_id,
            &custody.secrets.encryption_seed,
        ) else {
            return PendingAtRestKeyGuard::noop();
        };
        ring.install(&workspace_id.0, key);
        PendingAtRestKeyGuard {
            engine: Some(self),
            ring: Some(ring),
            workspace_id: workspace_id.clone(),
            installed_by_guard: true,
            committed: false,
        }
    }

    /// Variant of [`Self::prepare_at_rest_key_for_unlock`] reusing already-unsealed custody.
    pub(super) fn prepare_at_rest_key_from_custody(
        &self,
        workspace_id: &WorkspaceId,
        custody: &super::custody::UnsealedWorkspaceCustody,
    ) -> PendingAtRestKeyGuard<'_> {
        let Some(ring) = self.at_rest_keys.as_deref() else {
            return PendingAtRestKeyGuard::noop();
        };
        if ring.key_for(&workspace_id.0).is_some() && self.is_workspace_unlocked(workspace_id) {
            return PendingAtRestKeyGuard::noop();
        }
        let Ok(key) = derive_workspace_at_rest_key(
            &custody.scope.server_id,
            &custody.scope.group_id,
            &custody.device_id,
            &custody.secrets.encryption_seed,
        ) else {
            return PendingAtRestKeyGuard::noop();
        };
        ring.install(&workspace_id.0, key);
        PendingAtRestKeyGuard {
            engine: Some(self),
            ring: Some(ring),
            workspace_id: workspace_id.clone(),
            installed_by_guard: true,
            committed: false,
        }
    }

    /// Installs the workspace's at-rest migration key (when custody unseals cleanly) and runs
    /// `rt.unlock()`, rolling back the provisional key if unlock fails.
    pub(super) async fn unlock_runtime_with_at_rest_key(
        &self,
        workspace_id: &WorkspaceId,
        rt: &loro_e2ee::E2eeRuntime,
    ) -> Result<PendingAtRestKeyGuard<'_>, loro_e2ee::RuntimeError> {
        let guard = self
            .prepare_at_rest_key_for_unlock(workspace_id, rt, false)
            .await;
        Box::pin(rt.unlock()).await?;
        Ok(guard)
    }

    /// Marks an encrypted workspace unlocked and ensures its namespace at-rest key is installed
    /// before any content access can open the namespace database.
    pub(super) async fn finish_workspace_unlock(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.finish_workspace_unlock_with_guard(workspace_id, PendingAtRestKeyGuard::noop())
            .await
    }

    /// Commits a pre-installed [`PendingAtRestKeyGuard`] on unlock completion, or derives and
    /// installs the key when no guard had installed one yet (e.g. `create_group` or pairing).
    pub(super) async fn finish_workspace_unlock_with_guard(
        &self,
        workspace_id: &WorkspaceId,
        guard: PendingAtRestKeyGuard<'_>,
    ) -> PortResult<()> {
        self.mark_workspace_unlocked(workspace_id, true);
        let Some(ring) = self.at_rest_keys.as_ref() else {
            guard.commit();
            return Ok(());
        };
        if guard.installed_by_guard {
            guard.commit();
            return Ok(());
        }
        let key = match self.derive_unlocked_at_rest_key(workspace_id).await {
            Ok(key) => key,
            Err(err) => {
                self.mark_workspace_unlocked(workspace_id, false);
                return Err(err);
            }
        };
        ring.install(&workspace_id.0, key);
        guard.commit();
        Ok(())
    }
}

/// RAII rollback guard for a namespace at-rest key installed before `E2eeRuntime::unlock()`.
/// Holds only a shared reference to [`AtRestKeyRing`] (never a lock guard) so it is safe across
/// `.await`.
pub(super) struct PendingAtRestKeyGuard<'a> {
    engine: Option<&'a LoroE2eeRuntimeEngine>,
    ring: Option<&'a AtRestKeyRing>,
    workspace_id: WorkspaceId,
    installed_by_guard: bool,
    committed: bool,
}

impl PendingAtRestKeyGuard<'_> {
    pub(super) fn noop() -> Self {
        Self {
            engine: None,
            ring: None,
            workspace_id: WorkspaceId(String::new()),
            installed_by_guard: false,
            committed: false,
        }
    }

    pub(super) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingAtRestKeyGuard<'_> {
    fn drop(&mut self) {
        if self.installed_by_guard
            && !self.committed
            && let Some(ring) = self.ring
            && !self
                .engine
                .is_some_and(|engine| engine.is_workspace_unlocked(&self.workspace_id))
        {
            ring.forget(&self.workspace_id.0);
        }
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
        let backend = self.control_backend();
        let scope = CustodyScope {
            server_id: backend.profile().server_id.as_str().to_string(),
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

    #[tokio::test]
    async fn pending_at_rest_key_guard_drop_preserves_already_unlocked_workspace() {
        use crate::host_bridge::ClientHostBridge;
        use async_trait::async_trait;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
            ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken, UserId,
            VirtualClock,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};

        struct DummyBackend(ServerProfile);
        #[async_trait]
        impl AuthAndAccessPort for DummyBackend {
            async fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
                Ok(())
            }
            async fn current_user_id(&self) -> PortResult<Option<UserId>> {
                Ok(None)
            }
        }
        #[async_trait]
        impl StreamsTokenPort for DummyBackend {
            async fn mint_streams_sync_token(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Err(PortError::capability_unavailable("offline"))
            }
        }
        impl LodyControlBackend for DummyBackend {
            fn profile(&self) -> &ServerProfile {
                &self.0
            }
            fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
                self
            }
            fn streams_tokens(&self) -> &dyn StreamsTokenPort {
                self
            }
        }
        struct DummyBridge;
        #[async_trait]
        impl ClientHostBridge for DummyBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(None)
            }
        }

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-at-rest".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let (client_io, _server_io) = tokio::io::duplex(4096);
        let repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let ring = AtRestKeyRing::new();
        let engine = LoroE2eeRuntimeEngine::new(
            repo,
            Arc::new(DummyBackend(profile)),
            Arc::new(DummyBridge),
            Arc::new(loro_e2ee::MemE2eeStore::default()),
            Arc::new(VirtualClock::new(1_000)),
        )
        .with_at_rest_key_ring(Arc::clone(&ring));
        let ws = WorkspaceId("ws-at-rest-guard".to_string());
        engine
            .verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "ab".repeat(32),
                },
            )
            .expect("pin");
        let _ = engine
            .resolve_runtime_for_command(&ws, None)
            .await
            .expect("mount");

        // Concurrent unlock succeeded elsewhere: uncommitted guard drop must keep the key.
        engine.mark_workspace_unlocked(&ws, true);
        ring.install(&ws.0, Zeroizing::new([0x42u8; 32]));
        let guard_online = PendingAtRestKeyGuard {
            engine: Some(&engine),
            ring: Some(ring.as_ref()),
            workspace_id: ws.clone(),
            installed_by_guard: true,
            committed: false,
        };
        drop(guard_online);
        assert!(
            ring.key_for(&ws.0).is_some(),
            "dropping failed guard while workspace is unlocked must preserve at-rest key"
        );

        // Workspace still locked: uncommitted guard drop must roll back the provisional key.
        engine.mark_workspace_unlocked(&ws, false);
        ring.install(&ws.0, Zeroizing::new([0x42u8; 32]));
        let guard_locked = PendingAtRestKeyGuard {
            engine: Some(&engine),
            ring: Some(ring.as_ref()),
            workspace_id: ws.clone(),
            installed_by_guard: true,
            committed: false,
        };
        drop(guard_locked);
        assert!(
            ring.key_for(&ws.0).is_none(),
            "dropping failed guard while workspace is locked must forget provisional key"
        );
    }
}
