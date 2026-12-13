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
    /// True only when the current active session bound a token retrieved from a connected
    /// `DesktopHost`; `false` in standalone mode where `DesktopHost` was never attached.
    bound_via_host: bool,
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
            bound_via_host: false,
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
    runtime_active: AtomicBool,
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
            runtime_active: AtomicBool::new(true),
            read_only_offline: AtomicBool::new(false),
            startup_depth: AtomicUsize::new(0),
            coordinator: Mutex::new(None),
            state: Mutex::new(HostSessionState::default()),
        }
    }

    pub(crate) fn set_runtime_active(&self, active: bool) {
        self.runtime_active.store(active, Ordering::Release);
    }

    pub(crate) fn is_network_blocked(&self) -> bool {
        self.read_only_offline.load(Ordering::Acquire)
            || !self.runtime_active.load(Ordering::Acquire)
    }

    pub(crate) fn attach_coordinator(&self, coordinator: &Arc<EncryptedRemoteCoordinator>) {
        *self.coordinator.lock() = Some(Arc::downgrade(coordinator));
    }

    /// Updates runtime server scope and offline flag during `start()` without issuing any
    /// reverse RPC on the transport loop, advancing session generation to fence pre-start work.
    pub(crate) fn observe_start(&self, server_id: &ServerId, read_only_offline: bool) {
        *self.server_id.write() = server_id.clone();
        self.runtime_active.store(true, Ordering::Release);
        self.read_only_offline
            .store(read_only_offline, Ordering::Release);
        let mut guard = self.state.lock();
        guard.generation = guard.generation.saturating_add(1);
    }

    pub(crate) fn current_generation(&self) -> u64 {
        self.state.lock().generation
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
        self.runtime_active.store(false, Ordering::Release);
        self.read_only_offline.store(false, Ordering::Release);
        {
            let mut guard = self.state.lock();
            guard.generation = guard.generation.saturating_add(1);
            if let Some(digest) = guard.bound_token_digest.take() {
                guard.last_session_token_digest = Some(digest);
            }
            if let Some(user_id) = guard.bound_user_id.take() {
                guard.last_session_user_id = Some(user_id);
            }
            guard.bound_via_host = false;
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

    pub(crate) fn is_ticket_current(&self, ticket: &SessionOpTicket) -> bool {
        self.state.lock().generation == ticket.generation
    }

    fn fence_for_generation(&self, reason: impl Into<String>, expected_gen: u64) -> PortError {
        let msg = {
            let mut guard = self.state.lock();
            if guard.generation != expected_gen {
                return PortError::new(PortErrorKind::Unauthorized, SESSION_FENCE_MSG);
            }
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
        let expected_gen = self.state.lock().generation;
        self.record_verified_user_for_generation(user_id, expected_gen)
    }

    fn record_verified_user_for_generation(
        &self,
        user_id: &str,
        expected_gen: u64,
    ) -> PortResult<()> {
        let trimmed = user_id.trim();
        let mismatch = {
            let mut guard = self.state.lock();
            if guard.generation != expected_gen {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    SESSION_FENCE_MSG,
                ));
            }
            if let Some(ref reason) = guard.fenced_reason {
                let msg = reason.clone();
                drop(guard);
                self.clear_remote_grants();
                return Err(PortError::new(PortErrorKind::Unauthorized, msg));
            }
            if trimmed.is_empty() {
                true
            } else if let Some(ref prev) = guard.bound_user_id {
                prev != trimmed
            } else {
                guard.bound_user_id = Some(trimmed.to_string());
                guard.last_session_user_id = Some(trimmed.to_string());
                false
            }
        };
        if mismatch {
            let msg = if trimmed.is_empty() {
                "authenticated account ID is empty"
            } else {
                "authenticated account identity changed; rebuild or reset E2EE runtime"
            };
            return Err(self.fence_for_generation(msg, expected_gen));
        }
        Ok(())
    }

    async fn verify_active_backend_user(
        &self,
        require_online_token: bool,
        expected_gen: u64,
    ) -> PortResult<()> {
        let auth = self.control_backend.auth_and_access();
        let res = auth.current_user_id().await;
        let (stale_or_fenced, had_user) = {
            let guard = self.state.lock();
            if guard.generation != expected_gen {
                (true, false)
            } else {
                (guard.fenced_reason.is_some(), guard.bound_user_id.is_some())
            }
        };
        if stale_or_fenced {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
        }
        match res {
            Ok(Some(uid)) => self.record_verified_user_for_generation(&uid.0, expected_gen),
            Ok(None) => {
                if had_user || require_online_token {
                    return Err(self.fence_for_generation(
                        "backend account session expired or signed out; rebuild or reset E2EE runtime",
                        expected_gen,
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
                Err(self.fence_for_generation(err.message, expected_gen))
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
        expected_gen: u64,
    ) -> PortResult<()> {
        let trimmed = raw_token.trim();
        let (bound_digest, bound_user, prior_digest, prior_user) = {
            let guard = self.state.lock();
            if guard.generation != expected_gen {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    SESSION_FENCE_MSG,
                ));
            }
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
                    self.verify_active_backend_user(require_online_token, expected_gen)
                        .await?;
                }
                Ok(())
            }
            Some(_) => {
                if offline && !require_online_token {
                    // Offline mode cannot verify whether a changed host token belongs to the
                    // same verified account, so reject instead of exposing cached E2EE state.
                    return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                }
                let Some(expected_user) = bound_user else {
                    // Prior session bound only a token digest (e.g. local unlock without online
                    // identity verification), so swapping to another token cannot prove same-owner
                    // continuity for unlocked group state and must fence.
                    return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                };
                let verified = auth.verify_bearer_user_id(trimmed).await;
                if self.state.lock().generation != expected_gen {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        SESSION_FENCE_MSG,
                    ));
                }
                match verified {
                    Ok(Some(uid)) if uid.0.trim() == expected_user => {
                        if auth.sync_bearer_token(Some(trimmed)) {
                            self.clear_remote_grants();
                            let mut guard = self.state.lock();
                            if guard.generation != expected_gen {
                                return Err(PortError::new(
                                    PortErrorKind::Unauthorized,
                                    SESSION_FENCE_MSG,
                                ));
                            }
                            guard.bound_token_digest = Some(host_digest);
                            guard.bound_via_host = true;
                            guard.last_session_token_digest = Some(host_digest);
                            Ok(())
                        } else {
                            Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen))
                        }
                    }
                    Ok(Some(_)) | Ok(None) => {
                        Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen))
                    }
                    Err(err)
                        if matches!(
                            err.kind,
                            PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                        ) =>
                    {
                        Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen))
                    }
                    Err(err) => {
                        // Never fall back to cached grants when host token already diverged.
                        self.clear_remote_grants();
                        Err(err)
                    }
                }
            }
            None => {
                if offline {
                    if let Some(prev_digest) = prior_digest
                        && prev_digest != host_digest
                    {
                        return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                    }
                    if prior_digest.is_none()
                        && matches!(
                            self.backend_digest_state(),
                            Some(Some(startup_digest)) if startup_digest != host_digest
                        )
                    {
                        return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                    }
                    if !require_online_token {
                        let mut guard = self.state.lock();
                        if guard.generation != expected_gen {
                            return Err(PortError::new(
                                PortErrorKind::Unauthorized,
                                SESSION_FENCE_MSG,
                            ));
                        }
                        if let Some(ref reason) = guard.fenced_reason {
                            let msg = reason.clone();
                            drop(guard);
                            self.clear_remote_grants();
                            return Err(PortError::new(PortErrorKind::Unauthorized, msg));
                        }
                        guard.bound_token_digest = Some(host_digest);
                        guard.bound_via_host = true;
                        guard.last_session_token_digest = Some(host_digest);
                        if prior_digest == Some(host_digest) && guard.bound_user_id.is_none() {
                            guard.bound_user_id = prior_user;
                        }
                        return Ok(());
                    }
                }

                if self.state.lock().generation != expected_gen {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        SESSION_FENCE_MSG,
                    ));
                }
                // Online first host token observation: align backend credential before verifying user.
                if let Some(backend_state) = self.backend_digest_state()
                    && backend_state != Some(host_digest)
                    && !auth.sync_bearer_token(Some(trimmed))
                {
                    return Err(self.fence_for_generation(
                        "host auth token does not match startup control backend credential; rebuild or switch profile",
                        expected_gen,
                    ));
                }
                let switched_from_prior = prior_digest.is_some_and(|prev| prev != host_digest);
                let same_digest_prior_user = if prior_digest == Some(host_digest) {
                    prior_user
                } else {
                    None
                };
                if check_verified_user
                    || require_online_token
                    || switched_from_prior
                    || (!offline && same_digest_prior_user.is_none())
                {
                    self.verify_active_backend_user(
                        require_online_token || switched_from_prior,
                        expected_gen,
                    )
                    .await?;
                }
                let mut guard = self.state.lock();
                if guard.generation != expected_gen {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        SESSION_FENCE_MSG,
                    ));
                }
                if let Some(ref reason) = guard.fenced_reason {
                    let msg = reason.clone();
                    drop(guard);
                    self.clear_remote_grants();
                    return Err(PortError::new(PortErrorKind::Unauthorized, msg));
                }
                guard.bound_token_digest = Some(host_digest);
                guard.bound_via_host = true;
                guard.last_session_token_digest = Some(host_digest);
                if guard.bound_user_id.is_none()
                    && let Some(uid) = same_digest_prior_user
                {
                    guard.bound_user_id = Some(uid.clone());
                    guard.last_session_user_id.get_or_insert(uid);
                }
                Ok(())
            }
        }
    }

    async fn handle_host_token_absent(
        &self,
        require_online_token: bool,
        expected_gen: u64,
    ) -> PortResult<()> {
        let had_session = {
            let guard = self.state.lock();
            if guard.generation != expected_gen {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    SESSION_FENCE_MSG,
                ));
            }
            guard.bound_token_digest.is_some()
                || guard.bound_user_id.is_some()
                || guard.last_session_token_digest.is_some()
                || guard.last_session_user_id.is_some()
        };
        let auth = self.control_backend.auth_and_access();
        if had_session {
            _ = auth.sync_bearer_token(None);
            return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
        }
        if !auth.sync_bearer_token(None)
            && self.has_e2ee_control()
            && matches!(self.backend_digest_state(), Some(Some(_)))
        {
            return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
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

    async fn ensure_disconnected_host_session(
        &self,
        expected_gen: u64,
        offline: bool,
        require_online_token: bool,
        check_verified_user: bool,
    ) -> PortResult<SessionOpTicket> {
        let (bound_via_host, bound_digest, bound_user, prior_digest, had_prior) = {
            let guard = self.state.lock();
            if guard.generation != expected_gen {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    SESSION_FENCE_MSG,
                ));
            }
            (
                guard.bound_via_host,
                guard.bound_token_digest,
                guard.bound_user_id.clone(),
                guard.last_session_token_digest,
                guard.last_session_token_digest.is_some() || guard.last_session_user_id.is_some(),
            )
        };
        if bound_via_host {
            if require_online_token {
                self.clear_remote_grants();
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "DesktopHost disconnected during active encrypted session",
                ));
            }
            return Ok(self.snapshot_ticket());
        }

        // Standalone mode (no connected DesktopHost in this lifecycle generation).
        let backend_state = self.backend_digest_state();
        if offline && !require_online_token {
            match backend_state {
                Some(Some(curr_digest)) => {
                    if let Some(prev) = bound_digest.or(prior_digest)
                        && prev != curr_digest
                    {
                        return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                    }
                    let mut guard = self.state.lock();
                    if guard.generation != expected_gen {
                        return Err(PortError::new(
                            PortErrorKind::Unauthorized,
                            SESSION_FENCE_MSG,
                        ));
                    }
                    guard.bound_token_digest.get_or_insert(curr_digest);
                    guard.last_session_token_digest.get_or_insert(curr_digest);
                }
                Some(None) if bound_digest.is_some() || had_prior => {
                    return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                }
                Some(None) | None => {}
            }
            return Ok(self.snapshot_ticket());
        }

        match backend_state {
            Some(Some(curr_digest)) if bound_digest.is_some_and(|prev| prev != curr_digest) => {
                if bound_user.is_none() {
                    return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                }
                self.verify_active_backend_user(require_online_token, expected_gen)
                    .await?;
            }
            Some(None) if require_online_token || bound_digest.is_some() => {
                if bound_digest.is_some() || had_prior {
                    return Err(self.fence_for_generation(SESSION_FENCE_MSG, expected_gen));
                }
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "no active auth token for encrypted session",
                ));
            }
            _ => {}
        }

        if !offline && (check_verified_user || (require_online_token && bound_user.is_none())) {
            self.verify_active_backend_user(require_online_token, expected_gen)
                .await?;
        }
        if let Some(Some(curr_digest)) = self.backend_digest_state() {
            let mut guard = self.state.lock();
            if guard.generation != expected_gen {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    SESSION_FENCE_MSG,
                ));
            }
            guard.bound_token_digest = Some(curr_digest);
            guard.last_session_token_digest = Some(curr_digest);
        }
        Ok(self.snapshot_ticket())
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
        let expected_gen = self.state.lock().generation;

        if !self.host_bridge.is_host_connected() {
            return self
                .ensure_disconnected_host_session(
                    expected_gen,
                    offline,
                    require_online_token,
                    check_verified_user,
                )
                .await;
        }

        let server_id = self.server_id.read().clone();
        let host_res = self.host_bridge.current_auth_token(&server_id).await;
        if self.state.lock().generation != expected_gen {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
        }

        match host_res {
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
                        expected_gen,
                    )
                    .await?;
                }
                None => {
                    self.handle_host_token_absent(require_online_token, expected_gen)
                        .await?;
                }
            },
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                ) =>
            {
                return Err(self.fence_for_generation(err.message, expected_gen));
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
                    self.verify_active_backend_user(require_online_token, expected_gen)
                        .await?;
                }
            }
        }
        if self.state.lock().generation != expected_gen {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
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
        if self.state.lock().generation != ticket.generation {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
        }
        let now = self
            .ensure_encrypted_session_consistent(require_online_token, false)
            .await?;
        if now.generation != ticket.generation {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                SESSION_FENCE_MSG,
            ));
        }
        if ticket.user_id.is_some() && now.user_id != ticket.user_id {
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

    fn record_verified_user_for_ticket(
        &self,
        ticket: &SessionOpTicket,
        user_id: &str,
    ) -> PortResult<()> {
        self.record_verified_user_for_generation(user_id, ticket.generation)
    }

    fn is_read_only_offline(&self) -> bool {
        self.read_only_offline.load(Ordering::Acquire)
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
