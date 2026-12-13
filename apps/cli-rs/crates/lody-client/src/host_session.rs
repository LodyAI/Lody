use crate::e2ee::{ClientSessionGate, SessionOpTicket};
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId};
use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::{Mutex, RwLock};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};

const SESSION_FENCE_MSG: &str =
    "host session identity changed or signed out; rebuild or reset E2EE runtime";

struct HostSessionState {
    generation: u64,
    bound_token_digest: Option<[u8; 32]>,
    bound_user_id: Option<String>,
    /// Preserved across `reset_for_stop()` so an offline restart (`readOnlyOffline = true`) can
    /// confirm the host stayed on the same account without contacting remote auth servers.
    last_session_token_digest: Option<[u8; 32]>,
    last_session_user_id: Option<String>,
    fenced_reason: Option<String>,
}

impl Default for HostSessionState {
    fn default() -> Self {
        Self {
            generation: 1,
            bound_token_digest: None,
            bound_user_id: None,
            last_session_token_digest: None,
            last_session_user_id: None,
            fenced_reason: None,
        }
    }
}

pub(crate) struct StartupGateGuard<'a> {
    depth: &'a AtomicUsize,
}

impl Drop for StartupGateGuard<'_> {
    fn drop(&mut self) {
        self.depth.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Guards a runtime lifecycle against same-process host account switches, sign-outs,
/// mismatched startup credentials, and mid-flight account swaps while preserving
/// same-account token refresh and host lifecycle stop/restart recovery.
pub(crate) struct HostSessionGuard {
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    server_id: RwLock<ServerId>,
    read_only_offline: AtomicBool,
    startup_depth: AtomicUsize,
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
            startup_depth: AtomicUsize::new(0),
            coordinator: Mutex::new(None),
            state: Mutex::new(HostSessionState::default()),
        }
    }

    pub(crate) fn attach_coordinator(&self, coordinator: &Arc<EncryptedRemoteCoordinator>) {
        *self.coordinator.lock() = Some(Arc::downgrade(coordinator));
    }

    /// Updates runtime server scope and offline flag during `start()` without issuing any
    /// reverse RPC on the transport loop.
    pub(crate) fn observe_start(&self, server_id: &ServerId, read_only_offline: bool) {
        *self.server_id.write() = server_id.clone();
        self.read_only_offline
            .store(read_only_offline, Ordering::Release);
    }

    /// Defers reverse `host/auth-token` RPCs while `LodyClientRuntime::start` runs on the
    /// serial transport loop; local fence and lock gates remain enforced.
    pub(crate) fn enter_startup(&self) -> StartupGateGuard<'_> {
        self.startup_depth.fetch_add(1, Ordering::AcqRel);
        StartupGateGuard {
            depth: &self.startup_depth,
        }
    }

    /// Resets session bindings and increments session generation when `stop()` runs via
    /// host lifecycle (`daemon/stop`, `profile/switch`), allowing a new account to bind cleanly.
    pub(crate) fn reset_for_stop(&self) {
        {
            let mut guard = self.state.lock();
            guard.generation = guard.generation.saturating_add(1);
            if let Some(digest) = guard.bound_token_digest.take() {
                guard.last_session_token_digest = Some(digest);
            }
            if let Some(user_id) = guard.bound_user_id.take() {
                guard.last_session_user_id = Some(user_id);
            }
            guard.fenced_reason = None;
        }
        self.clear_remote_grants();
        self.control_backend
            .auth_and_access()
            .restore_startup_bearer_token();
    }

    fn clear_remote_grants(&self) {
        if let Some(coord) = self.coordinator.lock().as_ref().and_then(Weak::upgrade) {
            coord.clear_all();
        }
    }

    fn fence(&self, reason: impl Into<String>) -> PortError {
        let msg = {
            let mut guard = self.state.lock();
            guard.generation = guard.generation.saturating_add(1);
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

    fn snapshot_ticket(&self) -> SessionOpTicket {
        let guard = self.state.lock();
        SessionOpTicket {
            generation: guard.generation,
            user_id: guard.bound_user_id.clone(),
            token_digest: guard.bound_token_digest,
        }
    }

    fn digest_non_empty(token: &str) -> Option<[u8; 32]> {
        let trimmed = token.trim();
        (!trimmed.is_empty()).then(|| Sha256::digest(trimmed.as_bytes()).into())
    }

    fn has_e2ee_control(&self) -> bool {
        self.control_backend.e2ee_control().is_some()
    }

    fn backend_digest_state(&self) -> Option<Option<[u8; 32]>> {
        self.control_backend
            .auth_and_access()
            .local_auth_credential_digest()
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
                    "authenticated account identity changed; rebuild or reset E2EE runtime",
                ));
            }
        } else {
            guard.bound_user_id = Some(trimmed.to_string());
            guard.last_session_user_id = Some(trimmed.to_string());
        }
        Ok(())
    }

    async fn verify_active_backend_user(&self, require_online_token: bool) -> PortResult<()> {
        let auth = self.control_backend.auth_and_access();
        match auth.current_user_id().await {
            Ok(Some(uid)) => self.record_verified_user_inner(&uid.0),
            Ok(None) => {
                let had_user = self.state.lock().bound_user_id.is_some();
                if had_user || require_online_token {
                    return Err(self.fence(
                        "backend account session expired or signed out; rebuild or reset E2EE runtime",
                    ));
                }
                Ok(())
            }
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                ) =>
            {
                Err(self.fence(err.message))
            }
            Err(err) => {
                if require_online_token {
                    Err(err)
                } else {
                    Ok(())
                }
            }
        }
    }

    async fn handle_host_token_present(
        &self,
        raw_token: &str,
        host_digest: [u8; 32],
        require_online_token: bool,
        check_verified_user: bool,
        offline: bool,
    ) -> PortResult<()> {
        let trimmed = raw_token.trim();
        let (bound_digest, bound_user, prior_digest, prior_user) = {
            let guard = self.state.lock();
            (
                guard.bound_token_digest,
                guard.bound_user_id.clone(),
                guard.last_session_token_digest,
                guard.last_session_user_id.clone(),
            )
        };
        let auth = self.control_backend.auth_and_access();

        match bound_digest {
            Some(prev) if prev == host_digest => {
                if !offline && check_verified_user {
                    self.verify_active_backend_user(require_online_token)
                        .await?;
                }
                Ok(())
            }
            Some(_) => {
                if offline && !require_online_token {
                    // Offline mode cannot verify whether a changed host token belongs to the
                    // same verified account, so reject instead of exposing cached E2EE state.
                    return Err(self.fence(SESSION_FENCE_MSG));
                }
                // Host token changed during an active session: verify before mutating backend.
                let Some(expected_user) = bound_user else {
                    if !auth.sync_bearer_token(Some(trimmed)) {
                        return Err(self.fence(SESSION_FENCE_MSG));
                    }
                    self.clear_remote_grants();
                    {
                        let mut guard = self.state.lock();
                        guard.bound_token_digest = Some(host_digest);
                        guard.last_session_token_digest = Some(host_digest);
                    }
                    return self.verify_active_backend_user(require_online_token).await;
                };
                match auth.verify_bearer_user_id(trimmed).await {
                    Ok(Some(uid)) if uid.0.trim() == expected_user => {
                        if auth.sync_bearer_token(Some(trimmed)) {
                            self.clear_remote_grants();
                            let mut guard = self.state.lock();
                            guard.bound_token_digest = Some(host_digest);
                            guard.last_session_token_digest = Some(host_digest);
                            Ok(())
                        } else {
                            Err(self.fence(SESSION_FENCE_MSG))
                        }
                    }
                    Ok(Some(_other_user)) | Ok(None) => Err(self.fence(SESSION_FENCE_MSG)),
                    Err(err)
                        if matches!(
                            err.kind,
                            PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                        ) =>
                    {
                        Err(self.fence(SESSION_FENCE_MSG))
                    }
                    Err(err) => {
                        // Never fall back to cached grants when host token already diverged.
                        self.clear_remote_grants();
                        Err(err)
                    }
                }
            }
            None => {
                if offline && !require_online_token {
                    if let Some(prev_digest) = prior_digest
                        && prev_digest != host_digest
                    {
                        return Err(self.fence(SESSION_FENCE_MSG));
                    }
                    if prior_digest.is_none()
                        && matches!(
                            self.backend_digest_state(),
                            Some(Some(startup_digest)) if startup_digest != host_digest
                        )
                    {
                        return Err(self.fence(SESSION_FENCE_MSG));
                    }
                    let mut guard = self.state.lock();
                    if let Some(ref reason) = guard.fenced_reason {
                        let msg = reason.clone();
                        drop(guard);
                        self.clear_remote_grants();
                        return Err(PortError::new(PortErrorKind::Unauthorized, msg));
                    }
                    guard.bound_token_digest = Some(host_digest);
                    guard.last_session_token_digest = Some(host_digest);
                    if prior_digest == Some(host_digest) && guard.bound_user_id.is_none() {
                        guard.bound_user_id = prior_user;
                    }
                    return Ok(());
                }

                // Online first host token observation: align backend credential before verifying user.
                if let Some(backend_state) = self.backend_digest_state()
                    && backend_state != Some(host_digest)
                    && !auth.sync_bearer_token(Some(trimmed))
                {
                    return Err(self.fence(
                        "host auth token does not match startup control backend credential; rebuild or switch profile",
                    ));
                }
                let switched_from_prior = prior_digest.is_some_and(|prev| prev != host_digest);
                if check_verified_user || require_online_token || switched_from_prior {
                    self.verify_active_backend_user(require_online_token || switched_from_prior)
                        .await?;
                }
                let mut guard = self.state.lock();
                if let Some(ref reason) = guard.fenced_reason {
                    let msg = reason.clone();
                    drop(guard);
                    self.clear_remote_grants();
                    return Err(PortError::new(PortErrorKind::Unauthorized, msg));
                }
                guard.bound_token_digest = Some(host_digest);
                guard.last_session_token_digest = Some(host_digest);
                Ok(())
            }
        }
    }

    async fn handle_host_token_absent(&self, require_online_token: bool) -> PortResult<()> {
        let had_session = {
            let guard = self.state.lock();
            guard.bound_token_digest.is_some()
                || guard.bound_user_id.is_some()
                || guard.last_session_token_digest.is_some()
                || guard.last_session_user_id.is_some()
        };
        let auth = self.control_backend.auth_and_access();
        if had_session {
            drop(auth.sync_bearer_token(None));
            return Err(self.fence(SESSION_FENCE_MSG));
        }
        if !auth.sync_bearer_token(None)
            && self.has_e2ee_control()
            && matches!(self.backend_digest_state(), Some(Some(_)))
        {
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

    pub(crate) async fn ensure_encrypted_session_consistent(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<SessionOpTicket> {
        self.reject_if_fenced_inner()?;
        if self.startup_depth.load(Ordering::Acquire) > 0 {
            return Ok(self.snapshot_ticket());
        }
        let offline = self.read_only_offline.load(Ordering::Acquire);

        let server_id = self.server_id.read().clone();
        if !self.host_bridge.is_host_connected() {
            let (bound, had_prior) = {
                let guard = self.state.lock();
                (
                    guard.bound_token_digest.is_some(),
                    guard.last_session_token_digest.is_some()
                        || guard.last_session_user_id.is_some(),
                )
            };
            if bound || (offline && !require_online_token && !had_prior) {
                if require_online_token {
                    self.clear_remote_grants();
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "DesktopHost disconnected during active encrypted session",
                    ));
                }
                return Ok(self.snapshot_ticket());
            }
            if require_online_token && matches!(self.backend_digest_state(), Some(None)) {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "no active auth token for encrypted session",
                ));
            }
            if !offline && check_verified_user {
                self.verify_active_backend_user(require_online_token)
                    .await?;
            }
            if let Some(Some(startup_digest)) = self.backend_digest_state() {
                let mut guard = self.state.lock();
                guard.bound_token_digest.get_or_insert(startup_digest);
                guard
                    .last_session_token_digest
                    .get_or_insert(startup_digest);
            }
            return Ok(self.snapshot_ticket());
        }

        match self.host_bridge.current_auth_token(&server_id).await {
            Ok(maybe_token) => match maybe_token
                .as_deref()
                .and_then(|raw| Self::digest_non_empty(raw).map(|digest| (raw, digest)))
            {
                Some((raw, digest)) => {
                    self.handle_host_token_present(
                        raw,
                        digest,
                        require_online_token,
                        check_verified_user,
                        offline,
                    )
                    .await?;
                }
                None => {
                    self.handle_host_token_absent(require_online_token).await?;
                }
            },
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                ) =>
            {
                return Err(self.fence(err.message));
            }
            Err(err) => {
                let bound = {
                    let guard = self.state.lock();
                    guard.bound_token_digest.is_some() || guard.bound_user_id.is_some()
                };
                if require_online_token {
                    if !bound || err.kind != PortErrorKind::CapabilityUnavailable {
                        self.clear_remote_grants();
                        return Err(err);
                    }
                } else if offline && err.kind != PortErrorKind::CapabilityUnavailable {
                    return Err(err);
                }
                if !offline
                    && !bound
                    && check_verified_user
                    && err.kind == PortErrorKind::CapabilityUnavailable
                {
                    self.verify_active_backend_user(require_online_token)
                        .await?;
                }
            }
        }
        Ok(self.snapshot_ticket())
    }

    pub(crate) async fn begin_op(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<SessionOpTicket> {
        self.ensure_encrypted_session_consistent(require_online_token, check_verified_user)
            .await
    }

    pub(crate) async fn finish_op(
        &self,
        ticket: &SessionOpTicket,
        require_online_token: bool,
    ) -> PortResult<()> {
        let now = self
            .ensure_encrypted_session_consistent(require_online_token, false)
            .await?;
        if now.generation != ticket.generation
            || (ticket.user_id.is_some() && now.user_id != ticket.user_id)
        {
            self.clear_remote_grants();
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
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
        drop(
            self.ensure_encrypted_session_consistent(require_online_token, check_verified_user)
                .await?,
        );
        Ok(())
    }

    async fn begin_encrypted_op(
        &self,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<SessionOpTicket> {
        self.begin_op(require_online_token, check_verified_user)
            .await
    }

    async fn finish_encrypted_op(
        &self,
        ticket: &SessionOpTicket,
        require_online_token: bool,
    ) -> PortResult<()> {
        self.finish_op(ticket, require_online_token).await
    }
}
