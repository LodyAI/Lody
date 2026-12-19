//! Single authoritative workspace [`Namespace`] registry (`INV-7`).
//!
//! `loro-repo-client` keeps a single `Weak<NamespaceState>` per workspace in
//! `ClientInner::session.namespaces`. Creating and dropping a second temporary
//! `Namespace` for an already-attached workspace overwrites that slot with a
//! dead `Weak`, severing `KeyringHoldReceiving`, `KeyringReleaseReceiving`,
//! `DropNamespace`, and transport reconnect notifications from live coordinators.
//!
//! This module is the **single production choke point** permitted to call
//! `RepoClient::namespace(...)` in `lody-client`. Every runtime, E2EE device-note,
//! external doc-bridge, and Today caller routes through
//! [`WorkspaceNamespaceRegistry`] so at most one live [`Namespace`] exists per
//! workspace at any time.

use crate::e2ee::{ClientE2eeEngine, VerifiedNamespaceEncryption};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::{Namespace, RepoClient};
use parking_lot::{Mutex, RwLock};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard};

/// Live authoritative [`Namespace`] bound to a workspace in [`WorkspaceNamespaceRegistry`].
#[derive(Clone)]
pub(crate) struct RegisteredNamespace {
    pub(crate) ns: Namespace,
    pub(crate) encrypted: bool,
    pub(crate) remote_id: Option<String>,
}

/// Process-local registry enforcing the `INV-7` single-`Namespace`-per-workspace invariant
/// and serializing attach / degraded-remote promotion / detach lifecycles per workspace.
pub(crate) struct WorkspaceNamespaceRegistry {
    entries: RwLock<BTreeMap<WorkspaceId, RegisteredNamespace>>,
    global_gen: AtomicU64,
    ws_gens: Mutex<BTreeMap<WorkspaceId, u64>>,
    attach_locks: Mutex<BTreeMap<WorkspaceId, Arc<AsyncMutex<()>>>>,
}

impl WorkspaceNamespaceRegistry {
    pub(crate) fn new() -> Self {
        Self {
            entries: RwLock::new(BTreeMap::new()),
            global_gen: AtomicU64::new(0),
            ws_gens: Mutex::new(BTreeMap::new()),
            attach_locks: Mutex::new(BTreeMap::new()),
        }
    }

    /// Returns the per-workspace async mutex serializing `attach_workspace`,
    /// `try_promote_degraded_remote`, encryption upgrades, and async `detach_workspace`.
    pub(crate) fn attach_lock_for(&self, workspace_id: &WorkspaceId) -> Arc<AsyncMutex<()>> {
        let mut locks = self.attach_locks.lock();
        Arc::clone(
            locks
                .entry(workspace_id.clone())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    /// Returns a monotonic `(global_gen, workspace_gen)` fence token bumped on every
    /// eviction (`detach_workspace`, `Revoked`, `drop_namespace`, `start`, `stop`).
    pub(crate) fn generation_of(&self, workspace_id: &WorkspaceId) -> (u64, u64) {
        let global = self.global_gen.load(Ordering::Acquire);
        let ws = self.ws_gens.lock().get(workspace_id).copied().unwrap_or(0);
        (global, ws)
    }

    /// Returns the currently registered live [`RegisteredNamespace`] for `workspace_id`, if any.
    pub(crate) fn get(&self, workspace_id: &WorkspaceId) -> Option<RegisteredNamespace> {
        self.entries.read().get(workspace_id).cloned()
    }

    /// Evicts `workspace_id` from the registry and bumps its fence generation, dropping any
    /// removed [`Namespace`] strictly outside every lock.
    pub(crate) fn evict(&self, workspace_id: &WorkspaceId) {
        {
            let mut gens = self.ws_gens.lock();
            let entry = gens.entry(workspace_id.clone()).or_insert(0);
            *entry = entry.saturating_add(1);
        }
        let removed = self.entries.write().remove(workspace_id);
        drop(removed);
    }

    /// Clears all registered namespaces (e.g. on runtime `start` / `stop`), bumping the global
    /// fence generation and dropping removed [`Namespace`] handles outside the registry lock.
    pub(crate) fn clear_all(&self) {
        self.global_gen.fetch_add(1, Ordering::AcqRel);
        let removed = std::mem::take(&mut *self.entries.write());
        drop(removed);
    }

    /// Reuses the live registered [`Namespace`] for `workspace_id` or opens and registers one
    /// via `open_guarded_namespace` if unattached.
    ///
    /// - Re-reads live [`WorkspaceSecurityMode`] from `e2ee_engine` under the registry lock
    ///   (anti-downgrade and `Plaintext -> Encrypted` TOCTOU protection: fails closed with
    ///   `Forbidden("e2ee_workspace_locked")` on any live-mode or encryption mismatch).
    /// - Always returns `live.ns.clone()` without calling `repo_client.namespace(...)` even when
    ///   `requested_remote_id` differs, so transient callers (E2EE device notes, Today, doc_bridge)
    ///   never downgrade an attached `Some("default")` handle.
    pub(crate) fn reuse_or_open_namespace_sync(
        &self,
        repo_client: &RepoClient,
        e2ee_engine: &dyn ClientE2eeEngine,
        workspace_id: &WorkspaceId,
        requested_remote_id: Option<String>,
        halted: bool,
    ) -> PortResult<Namespace> {
        let mode = e2ee_engine.workspace_security_mode(workspace_id);
        self.reuse_or_open_namespace_with_mode_sync(
            repo_client,
            e2ee_engine,
            workspace_id,
            &mode,
            requested_remote_id,
            halted,
        )
    }

    /// Mode-explicit counterpart to [`Self::reuse_or_open_namespace_sync`].
    ///
    /// Re-verifies `e2ee_engine.workspace_security_mode(workspace_id)` under the registry lock so
    /// a concurrent `Plaintext -> Encrypted` pin upgrade cannot open an unencrypted [`Namespace`].
    pub(crate) fn reuse_or_open_namespace_with_mode_sync(
        &self,
        repo_client: &RepoClient,
        e2ee_engine: &dyn ClientE2eeEngine,
        workspace_id: &WorkspaceId,
        security_mode: &WorkspaceSecurityMode,
        requested_remote_id: Option<String>,
        halted: bool,
    ) -> PortResult<Namespace> {
        let verified =
            VerifiedNamespaceEncryption::from_security_mode(workspace_id, security_mode)?;
        let expected_encrypted = matches!(verified, VerifiedNamespaceEncryption::Encrypted { .. });

        {
            let entries = self.entries.read();
            verify_live_security_mode(e2ee_engine, workspace_id, security_mode)?;
            if let Some(live) = entries.get(workspace_id).cloned() {
                drop(entries);
                return validate_reused_namespace(live, expected_encrypted, halted);
            }
        }

        let mut entries = self.entries.write();
        verify_live_security_mode(e2ee_engine, workspace_id, security_mode)?;
        if let Some(live) = entries.get(workspace_id).cloned() {
            drop(entries);
            return validate_reused_namespace(live, expected_encrypted, halted);
        }

        let ns = open_guarded_namespace_verified(
            repo_client,
            workspace_id,
            verified,
            requested_remote_id.clone(),
        );
        if halted {
            ns.set_receive_halted(true);
        }
        entries.insert(
            workspace_id.clone(),
            RegisteredNamespace {
                ns: ns.clone(),
                encrypted: expected_encrypted,
                remote_id: requested_remote_id,
            },
        );
        Ok(ns)
    }

    /// Standalone fallback for isolated Today stores/managers running without an attached
    /// [`crate::runtime::LodyClientRuntime`] (e.g. unit tests). Fails closed on missing E2EE
    /// engine unless `allow_unattached_plaintext` is explicitly `true`.
    pub(crate) fn reuse_or_open_namespace_for_engine_sync(
        &self,
        repo_client: &RepoClient,
        e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
        workspace_id: &WorkspaceId,
        requested_remote_id: Option<String>,
        allow_unattached_plaintext: bool,
    ) -> PortResult<Namespace> {
        match e2ee_engine {
            Some(engine) => self.reuse_or_open_namespace_sync(
                repo_client,
                engine.as_ref(),
                workspace_id,
                requested_remote_id,
                false,
            ),
            None if allow_unattached_plaintext => self.reuse_or_open_unattached_plaintext_sync(
                repo_client,
                workspace_id,
                requested_remote_id,
            ),
            None => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified (no E2EE engine); access blocked",
                    workspace_id.0
                ),
            )),
        }
    }

    fn reuse_or_open_unattached_plaintext_sync(
        &self,
        repo_client: &RepoClient,
        workspace_id: &WorkspaceId,
        requested_remote_id: Option<String>,
    ) -> PortResult<Namespace> {
        if let Some(live) = self.entries.read().get(workspace_id).cloned() {
            return validate_reused_namespace(live, false, false);
        }
        let mut entries = self.entries.write();
        if let Some(live) = entries.get(workspace_id).cloned() {
            drop(entries);
            return validate_reused_namespace(live, false, false);
        }
        let ns = open_guarded_namespace_verified(
            repo_client,
            workspace_id,
            VerifiedNamespaceEncryption::Plaintext,
            requested_remote_id.clone(),
        );
        entries.insert(
            workspace_id.clone(),
            RegisteredNamespace {
                ns: ns.clone(),
                encrypted: false,
                remote_id: requested_remote_id,
            },
        );
        Ok(ns)
    }

    /// Ensures an authoritative [`Namespace`] under the caller's held per-workspace attach mutex.
    ///
    /// - Re-reads live [`WorkspaceSecurityMode`] from `e2ee_engine` under `self.entries.write()`
    ///   and fails closed with `Forbidden("e2ee_workspace_locked")` on any mismatch vs
    ///   `security_mode` (preventing `Plaintext -> Encrypted` TOCTOU downgrades).
    /// - Reuses `live.ns` directly whenever `live.encrypted == expected_encrypted` AND
    ///   `live.remote_id == requested_remote_id`.
    /// - Atomically replaces `live.ns` on legitimate `Plaintext -> Encrypted` upgrades OR
    ///   `remote_id` transitions (`None <-> Some("default")`), carrying `live.ns.is_receive_halted()`,
    ///   dropping the old handle outside locks, and returning `(new_ns, true)` so the caller
    ///   immediately rebinds `catalog_sync` and `session_sync`.
    /// - Fails closed with `Forbidden("e2ee_workspace_locked")` on any `Encrypted -> Plaintext`
    ///   downgrade.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn ensure_or_upgrade_namespace_locked(
        &self,
        _attach_guard: &AsyncMutexGuard<'_, ()>,
        repo_client: &RepoClient,
        e2ee_engine: &dyn ClientE2eeEngine,
        workspace_id: &WorkspaceId,
        security_mode: &WorkspaceSecurityMode,
        requested_remote_id: Option<String>,
        halted: bool,
    ) -> PortResult<(Namespace, bool)> {
        let verified =
            VerifiedNamespaceEncryption::from_security_mode(workspace_id, security_mode)?;
        let expected_encrypted = matches!(verified, VerifiedNamespaceEncryption::Encrypted { .. });

        let mut entries = self.entries.write();
        verify_live_security_mode(e2ee_engine, workspace_id, security_mode)?;
        if let Some(live) = entries.get(workspace_id).cloned() {
            if live.encrypted == expected_encrypted && live.remote_id == requested_remote_id {
                drop(entries);
                if halted && !live.ns.is_receive_halted() {
                    live.ns.set_receive_halted(true);
                }
                return Ok((live.ns, false));
            }
            if live.encrypted && !expected_encrypted {
                drop(entries);
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_locked",
                ));
            }
            // Legitimate Plaintext -> Encrypted upgrade or `remote_id` transition under
            // per-workspace attach lock. Open the new Namespace first so `RepoClient`'s
            // workspace slot atomically points at `ns` before sampling `live.ns.is_receive_halted()`.
            let ns = open_guarded_namespace_verified(
                repo_client,
                workspace_id,
                verified,
                requested_remote_id.clone(),
            );
            if halted || live.ns.is_receive_halted() {
                ns.set_receive_halted(true);
            }
            let prev = entries.insert(
                workspace_id.clone(),
                RegisteredNamespace {
                    ns: ns.clone(),
                    encrypted: expected_encrypted,
                    remote_id: requested_remote_id,
                },
            );
            drop(entries);
            drop(prev);
            return Ok((ns, true));
        }

        let ns = open_guarded_namespace_verified(
            repo_client,
            workspace_id,
            verified,
            requested_remote_id.clone(),
        );
        if halted {
            ns.set_receive_halted(true);
        }
        entries.insert(
            workspace_id.clone(),
            RegisteredNamespace {
                ns: ns.clone(),
                encrypted: expected_encrypted,
                remote_id: requested_remote_id,
            },
        );
        Ok((ns, false))
    }
}

fn verify_live_security_mode(
    e2ee_engine: &dyn ClientE2eeEngine,
    workspace_id: &WorkspaceId,
    expected_mode: &WorkspaceSecurityMode,
) -> PortResult<()> {
    if &e2ee_engine.workspace_security_mode(workspace_id) != expected_mode {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        ));
    }
    Ok(())
}

fn validate_reused_namespace(
    live: RegisteredNamespace,
    expected_encrypted: bool,
    halted: bool,
) -> PortResult<Namespace> {
    if live.encrypted != expected_encrypted {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        ));
    }
    if halted && !live.ns.is_receive_halted() {
        live.ns.set_receive_halted(true);
    }
    Ok(live.ns)
}

fn open_guarded_namespace_verified(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    verified: VerifiedNamespaceEncryption,
    remote_id: Option<String>,
) -> Namespace {
    let config = verified.into_namespace_config(remote_id);
    repo_client.namespace(&workspace_id.0, config)
}
