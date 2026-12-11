use crate::convex_client::LoroStreamsAuthToken;
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::RwLock;
use std::fmt;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS: u64 = 60_000;
pub const STREAM_BACKOFF_BASE_MS: u64 = 500;
pub const STREAM_BACKOFF_MAX_MS: u64 = 30_000;
pub const STREAM_STABLE_CONNECTION_MS: u64 = 30_000;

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
        drop(guard);
        self.cancel.cancel();
    }

    pub fn mark_auth_healthy(&self, used_gen: u64) {
        let mut guard = self.inner.write();
        if guard.unverified_401_gen == Some(used_gen) {
            guard.unverified_401_gen = None;
        }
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

        let _gate = self.refresh_gate.lock().await;
        let current = self.current()?;
        let now_after = self.clock.now_epoch_ms().as_u64();
        if now_after.saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS) < current.exp_ms {
            return Ok(current);
        }

        match refresher.fetch_workspace_token(&self.workspace_id).await {
            Ok(fresh) => {
                let issued_at = self.clock.now_epoch_ms().as_u64();
                let exp_ms = issued_at.saturating_add(fresh.expires_in_secs.saturating_mul(1_000));
                let next_gen = current.generation.saturating_add(1);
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
                guard.unverified_401_gen = None;
                Ok(next_snap)
            }
            Err(err) => {
                if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Unauthorized {
                    self.revoke(err.message.clone());
                    return Err(PortError::auth_revoked(err.message));
                }
                if now_after < current.exp_ms {
                    Ok(current)
                } else {
                    Err(err)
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
        let initial = self.current()?;
        if initial.generation != failed_gen {
            return Ok(initial);
        }

        let _gate = self.refresh_gate.lock().await;
        let (current, is_unverified_same_gen) = {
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
                ),
            }
        };

        if current.generation != failed_gen {
            return Ok(current);
        }

        if is_unverified_same_gen {
            let revoke_reason = format!("unauthorized after token refresh: {reason}");
            self.revoke(revoke_reason.clone());
            return Err(PortError::auth_revoked(revoke_reason));
        }

        match refresher.fetch_workspace_token(&self.workspace_id).await {
            Ok(fresh) => {
                let issued_at = self.clock.now_epoch_ms().as_u64();
                let exp_ms = issued_at.saturating_add(fresh.expires_in_secs.saturating_mul(1_000));
                let next_gen = current.generation.saturating_add(1);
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
                guard.unverified_401_gen = Some(next_gen);
                Ok(next_snap)
            }
            Err(err) => {
                if err.disposition.is_auth_revoked() || err.kind == PortErrorKind::Unauthorized {
                    self.revoke(err.message.clone());
                    Err(PortError::auth_revoked(err.message))
                } else {
                    Err(err)
                }
            }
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
        if let Some(started) = established_at_mono_ms
            && closed_at_mono_ms.saturating_sub(started) >= STREAM_STABLE_CONNECTION_MS
        {
            self.attempt = 0;
            let delay = retry_after_ms.map(|ms| ms.max(100)).unwrap_or(self.base_ms);
            return Duration::from_millis(delay);
        }

        let cap = self.current_cap_ms();
        self.attempt = self.attempt.saturating_add(1);
        let jittered = if cap == 0 {
            0
        } else {
            self.next_rand_u64() % (cap.saturating_add(1))
        };
        let chosen = match retry_after_ms {
            Some(ra) => ra.max(100).max(jittered),
            None => jittered,
        };
        Duration::from_millis(chosen)
    }
}

/// Per-workspace cloud link owning one shared [`AuthCell`] and a child [`CancellationToken`]
/// plus [`TaskTracker`] for all workspace background loops (CRDT, presence, monitor).
pub struct WorkspaceCloudLink {
    pub workspace_id: String,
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
        let cancel = parent_cancel.child_token();
        let auth = AuthCell::new(ws.clone(), initial, clock, cancel.clone());
        Arc::new(Self {
            workspace_id: ws,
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
