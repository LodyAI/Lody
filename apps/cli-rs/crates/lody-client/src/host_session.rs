use crate::e2ee::ClientSessionGate;
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId};
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

const SESSION_FENCE_MSG: &str =
    "host session identity changed or signed out; rebuild control backend and E2EE runtime";

#[derive(Default)]
struct HostSessionState {
    bound_token_digest: Option<[u8; 32]>,
    bound_user_id: Option<String>,
    fenced_reason: Option<String>,
}

/// Guards a single runtime/control-backend lifecycle against same-process host account switches,
/// sign-outs, and mismatched startup credentials.
///
/// Connected `ConvexControlBackend` and `ConvexE2eeBackend` instances capture startup bearer
/// credentials once at assembly time (`lody-app-server/src/assembly.rs`) and cannot hot-swap
/// accounts in place. Any divergence in host auth token or verified account identity fences all
/// encrypted operations and clears cached stream grants until rebuilt.
pub(crate) struct HostSessionGuard {
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    server_id: RwLock<ServerId>,
    read_only_offline: AtomicBool,
    coordinator: Mutex<Option<Weak<EncryptedRemoteCoordinator>>>,
    state: Mutex<HostSessionState>,
}

impl HostSessionGuard {
    pub(crate) fn new(
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
    ) -> Self {
        let server_id = control_backend.profile().server_id.clone();
        Self {
            control_backend,
            host_bridge,
            server_id: RwLock::new(server_id),
            read_only_offline: AtomicBool::new(false),
            coordinator: Mutex::new(None),
            state: Mutex::new(HostSessionState::default()),
        }
    }

    pub(crate) fn attach_coordinator(&self, coordinator: &Arc<EncryptedRemoteCoordinator>) {
        *self.coordinator.lock() = Some(Arc::downgrade(coordinator));
    }

    fn clear_remote_grants(&self) {
        if let Some(coord) = self.coordinator.lock().as_ref().and_then(Weak::upgrade) {
            coord.clear_all();
        }
    }

    fn fence(&self, reason: impl Into<String>) -> PortError {
        let msg = {
            let mut guard = self.state.lock();
            guard
                .fenced_reason
                .get_or_insert_with(|| reason.into())
                .clone()
        };
        self.clear_remote_grants();
        PortError::new(PortErrorKind::Unauthorized, msg)
    }

    fn reject_if_fenced_inner(&self) -> PortResult<()> {
        let existing = self.state.lock().fenced_reason.clone();
        if let Some(msg) = existing {
            self.clear_remote_grants();
            return Err(PortError::new(PortErrorKind::Unauthorized, msg));
        }
        Ok(())
    }

    fn digest_non_empty(token: &str) -> Option<[u8; 32]> {
        let trimmed = token.trim();
        (!trimmed.is_empty()).then(|| Sha256::digest(trimmed.as_bytes()).into())
    }

    fn backend_has_startup_credential(&self) -> Option<bool> {
        self.control_backend
            .auth_and_access()
            .has_local_auth_credential()
    }

    fn has_e2ee_control(&self) -> bool {
        self.control_backend.e2ee_control().is_some()
    }

    /// Captures or validates host token consistency when [`LodyClientRuntime::start`] runs.
    pub(crate) async fn observe_start(&self, server_id: &ServerId, read_only_offline: bool) {
        *self.server_id.write() = server_id.clone();
        self.read_only_offline
            .store(read_only_offline, Ordering::Release);
        if read_only_offline {
            return;
        }
        if let Ok(maybe_token) = self.host_bridge.current_auth_token(server_id).await {
            let token_digest = maybe_token.as_deref().and_then(Self::digest_non_empty);
            drop(self.reconcile_token_digest(token_digest, false));
        }
    }

    fn reconcile_token_digest(
        &self,
        current_digest: Option<[u8; 32]>,
        require_online_token: bool,
    ) -> PortResult<()> {
        self.reject_if_fenced_inner()?;
        let backend_cred = self.backend_has_startup_credential();
        let e2ee_ctrl = self.has_e2ee_control();

        let mut guard = self.state.lock();
        if let Some(ref msg) = guard.fenced_reason {
            let reason = msg.clone();
            drop(guard);
            self.clear_remote_grants();
            return Err(PortError::new(PortErrorKind::Unauthorized, reason));
        }

        match current_digest {
            Some(digest) => {
                if let Some(bound) = guard.bound_token_digest {
                    if bound != digest {
                        drop(guard);
                        return Err(self.fence(SESSION_FENCE_MSG));
                    }
                } else if e2ee_ctrl && backend_cred == Some(false) {
                    drop(guard);
                    return Err(self.fence(
                        "control backend lacks startup credential for active host session; rebuild control backend and E2EE runtime",
                    ));
                } else {
                    guard.bound_token_digest = Some(digest);
                }
                Ok(())
            }
            None => {
                let was_bound = guard.bound_token_digest.is_some();
                drop(guard);
                if was_bound || (e2ee_ctrl && backend_cred == Some(true)) {
                    return Err(self.fence(SESSION_FENCE_MSG));
                }
                self.clear_remote_grants();
                if require_online_token {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "no active host auth token for encrypted session",
                    ));
                }
                Ok(())
            }
        }
    }

    pub(crate) fn record_verified_user_inner(&self, user_id: &str) -> PortResult<()> {
        self.reject_if_fenced_inner()?;
        let trimmed = user_id.trim();
        if trimmed.is_empty() {
            return Err(self.fence("authenticated account ID is empty"));
        }
        let mut guard = self.state.lock();
        if let Some(ref prev) = guard.bound_user_id {
            if prev != trimmed {
                drop(guard);
                return Err(self.fence(
                    "authenticated account identity changed; rebuild control backend and E2EE runtime",
                ));
            }
        } else {
            guard.bound_user_id = Some(trimmed.to_string());
        }
        Ok(())
    }

    pub(crate) async fn ensure_encrypted_session_consistent(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<()> {
        self.reject_if_fenced_inner()?;
        let offline = self.read_only_offline.load(Ordering::Acquire);
        if offline && !require_online_token {
            return Ok(());
        }

        let server_id = self.server_id.read().clone();
        match self.host_bridge.current_auth_token(&server_id).await {
            Ok(maybe_token) => {
                let digest = maybe_token.as_deref().and_then(Self::digest_non_empty);
                self.reconcile_token_digest(digest, require_online_token)?;
            }
            Err(err) => {
                if require_online_token {
                    self.clear_remote_grants();
                    return Err(err);
                }
                return Ok(());
            }
        }

        if check_verified_user && !offline {
            match self
                .control_backend
                .auth_and_access()
                .current_user_id()
                .await
            {
                Ok(Some(uid)) => self.record_verified_user_inner(&uid.0)?,
                Ok(None) => {
                    let had_user = self.state.lock().bound_user_id.is_some();
                    if had_user || require_online_token {
                        return Err(self.fence(
                            "backend account session expired or signed out; rebuild control backend and E2EE runtime",
                        ));
                    }
                }
                Err(err)
                    if matches!(
                        err.kind,
                        PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                    ) =>
                {
                    return Err(self.fence(err.message));
                }
                Err(err) => {
                    if require_online_token {
                        return Err(err);
                    }
                }
            }
        }

        Ok(())
    }
}

#[async_trait]
impl ClientSessionGate for HostSessionGuard {
    fn reject_if_fenced(&self) -> PortResult<()> {
        self.reject_if_fenced_inner()
    }

    fn record_verified_user(&self, user_id: &str) -> PortResult<()> {
        self.record_verified_user_inner(user_id)
    }

    async fn ensure_encrypted_session(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<()> {
        self.ensure_encrypted_session_consistent(require_online_token, check_verified_user)
            .await
    }
}
