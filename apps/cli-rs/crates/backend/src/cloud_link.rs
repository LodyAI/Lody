use crate::convex_client::LoroStreamsAuthToken;
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS: u64 = 60_000;
pub const STREAM_BACKOFF_BASE_MS: u64 = 500;
pub const STREAM_BACKOFF_MAX_MS: u64 = 30_000;
pub const STREAM_STABLE_CONNECTION_MS: u64 = 30_000;
pub const AUTH_REFRESH_FAILURE_COOLDOWN_MS: u64 = 5_000;
pub const AUTH_PROPAGATION_RETRY_DELAY_MS: u64 = 250;

/// Redacted secret wrapper satisfying `I-10`: never exposes inner bytes in `Debug`/`Display`
/// and intentionally does not implement `serde::Serialize`.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into())
    }

    pub fn expose_secret(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("***")
    }
}

/// Shared mutable slot holding the active bearer token for synchronized control/E2EE backends.
pub type SharedBearerToken = Arc<RwLock<Option<SecretString>>>;

/// Constructs a [`SharedBearerToken`] initialized from an optional trimmed startup bearer token.
pub fn shared_bearer_token(initial: Option<String>) -> SharedBearerToken {
    let cleaned = initial
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(SecretString::new);
    Arc::new(RwLock::new(cleaned))
}

/// Snapshot of the current workspace Loro Streams token and its generation counter.
#[derive(Debug, Clone)]
pub struct TokenSnapshot {
    pub token: SecretString,
    pub gateway_base_url: String,
    pub generation: u64,
    pub exp_ms: u64,
}

#[derive(Debug, Clone)]
pub enum AuthState {
    Valid {
        token: SecretString,
        gateway_base_url: String,
        generation: u64,
        exp_ms: u64,
    },
    Revoked {
        reason: String,
    },
}

struct InnerAuthState {
    state: AuthState,
    /// Generation minted reactively after a 401; cleared once a stream confirms it succeeds.
    /// If the same `unverified_401_gen` fails with 401 again before any success, auth becomes `Revoked`.
    unverified_401_gen: Option<u64>,
    /// Bounded rolling-deploy propagation grace: allows one delayed gateway retry on a freshly
    /// minted token before revoking the workspace.
    propagation_retry_used: bool,
    /// Monotonic deadline before which transient refresh failures fast-fail without hitting
    /// the control plane again (`Y-06`).
    next_refresh_attempt_mono_ms: Option<u64>,
    last_refresh_error: Option<PortError>,
}

#[async_trait::async_trait]
pub trait WorkspaceTokenRefresher: Send + Sync {
    async fn fetch_workspace_token(&self, workspace_id: &str) -> PortResult<LoroStreamsAuthToken>;
}

/// Single-flight authentication cell shared across all streams for one workspace.
pub struct AuthCell {
    workspace_id: String,
    clock: Arc<dyn ClockPort>,
    inner: RwLock<InnerAuthState>,
    refresh_gate: AsyncMutex<()>,
    cancel: CancellationToken,
}

impl AuthCell {
    pub fn new(
        workspace_id: impl Into<String>,
        initial: TokenSnapshot,
        clock: Arc<dyn ClockPort>,
        cancel: CancellationToken,
    ) -> Arc<Self> {
        let initial_gen = initial.generation.max(1);
        Arc::new(Self {
            workspace_id: workspace_id.into(),
            clock,
            inner: RwLock::new(InnerAuthState {
                state: AuthState::Valid {
                    token: initial.token,
                    gateway_base_url: initial.gateway_base_url,
                    generation: initial_gen,
                    exp_ms: initial.exp_ms,
                },
                unverified_401_gen: None,
                propagation_retry_used: false,
                next_refresh_attempt_mono_ms: None,
                last_refresh_error: None,
            }),
            refresh_gate: AsyncMutex::new(()),
            cancel,
        })
    }

    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    pub fn current(&self) -> PortResult<TokenSnapshot> {
        let guard = self.inner.read();
        match &guard.state {
            AuthState::Valid {
                token,
                gateway_base_url,
                generation,
                exp_ms,
            } => Ok(TokenSnapshot {
                token: token.clone(),
                gateway_base_url: gateway_base_url.clone(),
                generation: *generation,
                exp_ms: *exp_ms,
            }),
            AuthState::Revoked { reason } => Err(PortError::auth_revoked(reason.clone())),
        }
    }

    pub fn state_snapshot(&self) -> AuthState {
        self.inner.read().state.clone()
    }

    pub fn is_revoked(&self) -> bool {
        matches!(self.inner.read().state, AuthState::Revoked { .. })
    }

    pub fn revoke(&self, reason: impl Into<String>) {
        let reason_str = reason.into();
        let mut guard = self.inner.write();
        guard.state = AuthState::Revoked { reason: reason_str };
        guard.unverified_401_gen = None;
        guard.propagation_retry_used = false;
        guard.next_refresh_attempt_mono_ms = None;
        guard.last_refresh_error = None;
        drop(guard);
        self.cancel.cancel();
    }

    pub fn mark_auth_healthy(&self, used_gen: u64) {
        let mut guard = self.inner.write();
        if guard.unverified_401_gen == Some(used_gen) {
            guard.unverified_401_gen = None;
            guard.propagation_retry_used = false;
        }
    }

    fn active_refresh_cooldown_error(&self) -> Option<PortError> {
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let guard = self.inner.read();
        let until = guard.next_refresh_attempt_mono_ms?;
        if now_mono < until {
            Some(guard.last_refresh_error.clone().unwrap_or_else(|| {
                PortError::retryable("token refresh cooling down after recent failure", None)
            }))
        } else {
            None
        }
    }

    fn apply_refreshed_token(
        &self,
        base_generation: u64,
        fresh: LoroStreamsAuthToken,
        mark_unverified: bool,
    ) -> PortResult<TokenSnapshot> {
        let issued_at = self.clock.now_epoch_ms().as_u64();
        let exp_ms = issued_at.saturating_add(fresh.expires_in_secs.saturating_mul(1_000));
        let next_gen = base_generation.saturating_add(1);
        let next_token = SecretString::new(fresh.token);
        let next_snap = TokenSnapshot {
            token: next_token.clone(),
            gateway_base_url: fresh.gateway_base_url.clone(),
            generation: next_gen,
            exp_ms,
        };
        let mut guard = self.inner.write();
        if let AuthState::Revoked { reason } = &guard.state {
            return Err(PortError::auth_revoked(reason.clone()));
        }
        guard.state = AuthState::Valid {
            token: next_token,
            gateway_base_url: fresh.gateway_base_url,
            generation: next_gen,
            exp_ms,
        };
        guard.unverified_401_gen = mark_unverified.then_some(next_gen);
        guard.propagation_retry_used = false;
        guard.next_refresh_attempt_mono_ms = None;
        guard.last_refresh_error = None;
        Ok(next_snap)
    }

    fn record_refresh_failure(&self, err: PortError) -> PortError {
        if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Unauthorized {
            self.revoke(err.message.clone());
            return PortError::auth_revoked(err.message);
        }
        let now_mono = self.clock.now_monotonic_ms().as_u64();
        let cooldown_ms = err
            .retry_after_ms()
            .unwrap_or(AUTH_REFRESH_FAILURE_COOLDOWN_MS)
            .clamp(1_000, crate::MAX_RETRY_AFTER_MS);
        let mut guard = self.inner.write();
        if !matches!(guard.state, AuthState::Revoked { .. }) {
            guard.next_refresh_attempt_mono_ms = Some(now_mono.saturating_add(cooldown_ms));
            guard.last_refresh_error = Some(err.clone());
        }
        err
    }

    /// Returns the active token, performing a single-flight proactive refresh if within
    /// [`CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS`] of `exp_ms`.
    pub async fn current_or_proactive_refresh(
        &self,
        refresher: &dyn WorkspaceTokenRefresher,
    ) -> PortResult<TokenSnapshot> {
        let snap = self.current()?;
        let now_ms = self.clock.now_epoch_ms().as_u64();
        if now_ms.saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS) < snap.exp_ms {
            return Ok(snap);
        }
        if let Some(cooldown_err) = self.active_refresh_cooldown_error() {
            return if now_ms < snap.exp_ms {
                Ok(snap)
            } else {
                Err(cooldown_err)
            };
        }

        let _gate = self.refresh_gate.lock().await;
        let current = self.current()?;
        let now_after = self.clock.now_epoch_ms().as_u64();
        if now_after.saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS) < current.exp_ms {
            return Ok(current);
        }
        if let Some(cooldown_err) = self.active_refresh_cooldown_error() {
            return if now_after < current.exp_ms {
                Ok(current)
            } else {
                Err(cooldown_err)
            };
        }

        match refresher.fetch_workspace_token(&self.workspace_id).await {
            Ok(fresh) => self.apply_refreshed_token(current.generation, fresh, false),
            Err(err) => {
                let recorded = self.record_refresh_failure(err);
                if recorded.disposition.is_auth_revoked() {
                    return Err(recorded);
                }
                if now_after < current.exp_ms {
                    Ok(current)
                } else {
                    Err(recorded)
                }
            }
        }
    }

    /// Handles a `401 Unauthorized` response on a stream that used `failed_gen`.
    ///
    /// Concurrent `401` calls sharing the same `failed_gen` coalesce onto a single refresh.
    /// A second `401` on the newly minted unverified generation transitions the workspace
    /// to [`AuthState::Revoked`] and cancels all workspace streams.
    pub async fn on_unauthorized(
        &self,
        failed_gen: u64,
        reason: &str,
        refresher: &dyn WorkspaceTokenRefresher,
    ) -> PortResult<TokenSnapshot> {
        self.on_unauthorized_inner(failed_gen, reason, refresher, false)
            .await
    }

    /// Handles a data-plane gateway `401` response with one bounded rolling-deploy propagation
    /// grace retry for a freshly minted unverified generation before revoking the workspace (`Y-03`).
    pub async fn on_gateway_unauthorized(
        &self,
        failed_gen: u64,
        reason: &str,
        refresher: &dyn WorkspaceTokenRefresher,
    ) -> PortResult<TokenSnapshot> {
        self.on_unauthorized_inner(failed_gen, reason, refresher, true)
            .await
    }

    async fn on_unauthorized_inner(
        &self,
        failed_gen: u64,
        reason: &str,
        refresher: &dyn WorkspaceTokenRefresher,
        allow_propagation_grace: bool,
    ) -> PortResult<TokenSnapshot> {
        let initial = self.current()?;
        if initial.generation != failed_gen {
            return Ok(initial);
        }

        let _gate = self.refresh_gate.lock().await;
        let (current, is_unverified_same_gen, propagation_retry_used) = {
            let guard = self.inner.read();
            match &guard.state {
                AuthState::Revoked { reason } => {
                    return Err(PortError::auth_revoked(reason.clone()));
                }
                AuthState::Valid {
                    token,
                    gateway_base_url,
                    generation,
                    exp_ms,
                } => (
                    TokenSnapshot {
                        token: token.clone(),
                        gateway_base_url: gateway_base_url.clone(),
                        generation: *generation,
                        exp_ms: *exp_ms,
                    },
                    guard.unverified_401_gen == Some(*generation),
                    guard.propagation_retry_used,
                ),
            }
        };

        if current.generation != failed_gen {
            return Ok(current);
        }

        if is_unverified_same_gen {
            if allow_propagation_grace && !propagation_retry_used {
                tokio::select! {
                    _ = self.cancel.cancelled() => {
                        return self.current().and_then(|_| Err(PortError::new(PortErrorKind::Unavailable, "workspace cloud link cancelled during auth propagation retry")));
                    }
                    _ = tokio::time::sleep(Duration::from_millis(AUTH_PROPAGATION_RETRY_DELAY_MS)) => {}
                }
                let mut guard = self.inner.write();
                match &guard.state {
                    AuthState::Revoked { reason } => {
                        return Err(PortError::auth_revoked(reason.clone()));
                    }
                    AuthState::Valid {
                        token,
                        gateway_base_url,
                        generation,
                        exp_ms,
                    } => {
                        let next_gen = generation.saturating_add(1);
                        let token_clone = token.clone();
                        let gw_clone = gateway_base_url.clone();
                        let exp = *exp_ms;
                        guard.state = AuthState::Valid {
                            token: token_clone.clone(),
                            gateway_base_url: gw_clone.clone(),
                            generation: next_gen,
                            exp_ms: exp,
                        };
                        guard.unverified_401_gen = Some(next_gen);
                        guard.propagation_retry_used = true;
                        return Ok(TokenSnapshot {
                            token: token_clone,
                            gateway_base_url: gw_clone,
                            generation: next_gen,
                            exp_ms: exp,
                        });
                    }
                }
            }
            let revoke_reason = format!("unauthorized after token refresh: {reason}");
            self.revoke(revoke_reason.clone());
            return Err(PortError::auth_revoked(revoke_reason));
        }

        if let Some(cooldown_err) = self.active_refresh_cooldown_error() {
            return Err(cooldown_err);
        }

        match refresher.fetch_workspace_token(&self.workspace_id).await {
            Ok(fresh) => self.apply_refreshed_token(current.generation, fresh, true),
            Err(err) => Err(self.record_refresh_failure(err)),
        }
    }
}

/// Independent per-stream Full Jitter backoff that only resets after a connection
/// remains healthy for at least [`STREAM_STABLE_CONNECTION_MS`] (`30s`).
pub struct StreamBackoff {
    base_ms: u64,
    max_ms: u64,
    attempt: u32,
    rng_state: u64,
}

impl StreamBackoff {
    pub fn seed_for(tag: u64, parts: &[&str]) -> u64 {
        let mut hasher = Sha256::new();
        hasher.update(tag.to_le_bytes());
        for part in parts {
            hasher.update(b"\0");
            hasher.update(part.as_bytes());
        }
        let digest = hasher.finalize();
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&digest[..8]);
        u64::from_le_bytes(bytes)
    }

    pub fn new(seed: u64) -> Self {
        Self::with_bounds(STREAM_BACKOFF_BASE_MS, STREAM_BACKOFF_MAX_MS, seed)
    }

    pub fn with_bounds(base_ms: u64, max_ms: u64, seed: u64) -> Self {
        Self {
            base_ms: base_ms.max(1),
            max_ms: max_ms.max(base_ms.max(1)),
            attempt: 0,
            rng_state: seed ^ 0x9E37_79B9_7F4A_7C15,
        }
    }

    pub fn attempt(&self) -> u32 {
        self.attempt
    }

    pub fn current_cap_ms(&self) -> u64 {
        let factor = 1u64.checked_shl(self.attempt.min(16)).unwrap_or(u64::MAX);
        self.base_ms.saturating_mul(factor).min(self.max_ms)
    }

    fn next_rand_u64(&mut self) -> u64 {
        self.rng_state = self.rng_state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.rng_state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Records the end of a stream attempt or connection and returns the next Full Jitter sleep delay.
    ///
    /// Resets `attempt` to `0` if and only if `established_at_mono_ms` is `Some(t)` and the live
    /// connection lasted at least [`STREAM_STABLE_CONNECTION_MS`].
    pub fn on_connection_closed(
        &mut self,
        established_at_mono_ms: Option<u64>,
        closed_at_mono_ms: u64,
        retry_after_ms: Option<u64>,
    ) -> Duration {
        let capped_retry_after = retry_after_ms.map(|ms| ms.clamp(100, crate::MAX_RETRY_AFTER_MS));
        if let Some(started) = established_at_mono_ms
            && closed_at_mono_ms.saturating_sub(started) >= STREAM_STABLE_CONNECTION_MS
        {
            self.attempt = 0;
            let jittered = if self.base_ms == 0 {
                0
            } else {
                self.next_rand_u64() % (self.base_ms.saturating_add(1))
            };
            let delay = match capped_retry_after {
                Some(ra) => ra.max(jittered),
                None => jittered,
            };
            return Duration::from_millis(delay);
        }

        let cap = self.current_cap_ms();
        self.attempt = self.attempt.saturating_add(1);
        let jittered = if cap == 0 {
            0
        } else {
            self.next_rand_u64() % (cap.saturating_add(1))
        };
        let chosen = match capped_retry_after {
            Some(ra) => ra.max(jittered),
            None => jittered,
        };
        Duration::from_millis(chosen)
    }
}

static NEXT_WORKSPACE_LINK_ID: AtomicU64 = AtomicU64::new(1);

/// Per-workspace cloud link owning one shared [`AuthCell`] and a child [`CancellationToken`]
/// plus [`TaskTracker`] for all workspace background loops (CRDT, presence, monitor).
pub struct WorkspaceCloudLink {
    pub workspace_id: String,
    pub link_id: u64,
    pub auth: Arc<AuthCell>,
    pub cancel: CancellationToken,
    tasks: TaskTracker,
}

impl WorkspaceCloudLink {
    pub fn new(
        workspace_id: impl Into<String>,
        initial: TokenSnapshot,
        clock: Arc<dyn ClockPort>,
        parent_cancel: &CancellationToken,
    ) -> Arc<Self> {
        let ws = workspace_id.into();
        let link_id = NEXT_WORKSPACE_LINK_ID.fetch_add(1, Ordering::Relaxed);
        let cancel = parent_cancel.child_token();
        let auth = AuthCell::new(ws.clone(), initial, clock, cancel.clone());
        Arc::new(Self {
            workspace_id: ws,
            link_id,
            auth,
            cancel,
            tasks: TaskTracker::new(),
        })
    }

    pub fn spawn<F>(&self, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = self.cancel.clone();
        drop(self.tasks.spawn(async move {
            token.run_until_cancelled(f).await;
        }));
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
        self.tasks.close();
    }

    pub async fn wait_closed(&self) {
        self.tasks.close();
        self.tasks.wait().await;
    }
}
