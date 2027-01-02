use crate::convex_client::LoroStreamsAuthToken;
use lody_core::{EngineRooms, WorkspaceRooms, WorkspaceToken, WorkspaceTokens};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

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

/// Explicitly separates plaintext (`lody` bucket) and E2EE (`lody-ec` bucket) workspace streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceStreamMode {
    Plaintext,
    Encrypted,
}

impl WorkspaceStreamMode {
    #[must_use]
    pub const fn bucket_id(self) -> &'static str {
        match self {
            Self::Plaintext => crate::loro_streams::LORO_STREAMS_BUCKET_ID,
            Self::Encrypted => crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID,
        }
    }
}

/// Coordinates E2EE bucket routing, `e2eeContent:contentStreamsToken` minting, and mount-state pull/write gating
/// for [`crate::cloud_bridge::CloudSyncBridge`] and [`crate::roost_watchers::RoostWatchers`].
#[async_trait::async_trait]
pub trait E2eeWorkspaceAccessProvider: Send + Sync {
    fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode;

    /// Returns `Ok(true)` only when remote stream pulls are allowed under the current mount state.
    /// Returns `Ok(false)` (or a fail-closed error) for `receiving_held`, `upgrade_required`,
    /// `downgrade_blocked`, `revoked_wiping`, `Removed`, or `LocalDataIncompatible`.
    fn allows_remote_pulls(&self, workspace_id: &str) -> PortResult<bool>;

    /// Check the admitted machine before publishing its encrypted workspace presence.
    async fn verify_machine_registration(
        &self,
        _workspace_id: &str,
        _machine_id: &str,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable(
            "encrypted machine authorization unavailable",
        ))
    }

    /// Monotonic timestamp (ms) of the last confirmed encrypted ledger/authority check for
    /// `workspace_id`, if tracked by the provider. Used during a prolonged control-plane
    /// outage to enforce the 24-hour encrypted authority limit.
    fn last_authority_confirmed_monotonic_ms(&self, _workspace_id: &str) -> Option<u64> {
        None
    }

    /// Mints an E2EE `lody-ec` streams token via `e2eeContent:contentStreamsToken`.
    async fn fetch_e2ee_content_streams_token(
        &self,
        workspace_id: &str,
    ) -> PortResult<LoroStreamsAuthToken>;

    /// Optional reactive watch notified whenever any workspace's mount state or pull gate changes.
    fn subscribe_state_changes(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        None
    }

    /// Returns all currently unlocked E2EE workspace IDs so CloudCoordinator mounts their streams.
    fn list_unlocked_e2ee_workspace_ids(&self) -> Vec<String> {
        Vec::new()
    }

    /// Returns the currently admitted local device ID for an unlocked E2EE workspace, if any.
    fn workspace_device_id(&self, _workspace_id: &str) -> Option<[u8; 32]> {
        None
    }

    /// Returns true if an E2EE workspace has reached terminal `Removed` / wiped state.
    fn is_e2ee_workspace_removed(&self, _workspace_id: &str) -> bool {
        false
    }

    /// Records workspace IDs rejected by catalog discovery due to `binding.json` downgrade conflicts.
    fn record_catalog_downgrade_conflicts(&self, _workspace_ids: &[String]) {}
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
        let matches_current = matches!(
            &guard.state,
            AuthState::Valid { generation, .. } if *generation == used_gen
        );
        if matches_current && guard.unverified_401_gen == Some(used_gen) {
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
        let trimmed_token = fresh.token.trim().to_string();
        if trimmed_token.is_empty() || fresh.expires_in_secs == 0 {
            return Err(self.record_refresh_failure(PortError::retryable(
                "refreshed workspace token is empty or already expired",
                None,
            )));
        }
        let issued_at = self.clock.now_server_epoch_ms().as_u64();
        let exp_ms = issued_at.saturating_add(fresh.expires_in_secs.saturating_mul(1_000));
        let next_token = SecretString::new(trimmed_token);
        let mut guard = self.inner.write();
        let current_gen = match &guard.state {
            AuthState::Revoked { reason } => {
                return Err(PortError::auth_revoked(reason.clone()));
            }
            AuthState::Valid {
                token,
                gateway_base_url,
                generation,
                exp_ms: current_exp_ms,
            } if *generation > base_generation => {
                return Ok(TokenSnapshot {
                    token: token.clone(),
                    gateway_base_url: gateway_base_url.clone(),
                    generation: *generation,
                    exp_ms: *current_exp_ms,
                });
            }
            AuthState::Valid { generation, .. } => *generation,
        };
        let next_gen = current_gen.saturating_add(1);
        let next_snap = TokenSnapshot {
            token: next_token.clone(),
            gateway_base_url: fresh.gateway_base_url.clone(),
            generation: next_gen,
            exp_ms,
        };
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
        if err.disposition.is_auth_revoked() {
            self.revoke(err.message.clone());
            return PortError::auth_revoked(err.message);
        }
        if err.kind == PortErrorKind::Forbidden {
            // Never cache 403 as a transient cooldown error that degrades to a stale token.
            return err;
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
        let now_ms = self.clock.now_server_epoch_ms().as_u64();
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
        let now_after = self.clock.now_server_epoch_ms().as_u64();
        if (current.generation != snap.generation && now_after < current.exp_ms)
            || now_after.saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS) < current.exp_ms
        {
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
                if recorded.disposition.is_auth_revoked()
                    || recorded.kind == PortErrorKind::Forbidden
                {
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
                        let current_snap = TokenSnapshot {
                            token: token.clone(),
                            gateway_base_url: gateway_base_url.clone(),
                            generation: *generation,
                            exp_ms: *exp_ms,
                        };
                        if *generation != failed_gen
                            || guard.unverified_401_gen != Some(*generation)
                        {
                            return Ok(current_snap);
                        }
                        let next_gen = generation.saturating_add(1);
                        let token_clone = current_snap.token.clone();
                        let gw_clone = current_snap.gateway_base_url.clone();
                        let exp = current_snap.exp_ms;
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

    pub fn reset(&mut self) {
        self.attempt = 0;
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

/// Lets the engine use the same token, refresh and revocation rules as this link's own requests.
struct LinkTokens {
    auth: Arc<AuthCell>,
    refresher: Weak<dyn WorkspaceTokenRefresher>,
}

#[async_trait::async_trait]
impl WorkspaceTokens for LinkTokens {
    async fn token(&self, replaces: Option<&str>) -> PortResult<WorkspaceToken> {
        let refresher = self
            .refresher
            .upgrade()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "cloud sync stopped"))?;
        let mut snap = self
            .auth
            .current_or_proactive_refresh(refresher.as_ref())
            .await?;
        // Checked after the refresh: the engine also replaces tokens that merely expire soon,
        // and counting those as refused would revoke the workspace.
        if replaces == Some(snap.token.expose_secret()) {
            snap = self
                .auth
                .on_gateway_unauthorized(
                    snap.generation,
                    "workspace sync token refused",
                    refresher.as_ref(),
                )
                .await?;
        }
        let now_ms = self.auth.clock.now_server_epoch_ms().as_u64();
        Ok(WorkspaceToken {
            token: Zeroizing::new(snap.token.expose_secret().to_string()),
            gateway_base_url: snap.gateway_base_url,
            expires_in_ms: snap.exp_ms.saturating_sub(now_ms),
        })
    }
}

static NEXT_WORKSPACE_LINK_ID: AtomicU64 = AtomicU64::new(1);

/// Per-workspace cloud link owning one shared [`AuthCell`] and a child [`CancellationToken`]
/// plus [`TaskTracker`] for all workspace background loops (rooms, presence, monitor).
pub struct WorkspaceCloudLink {
    pub workspace_id: String,
    pub link_id: u64,
    pub auth: Arc<AuthCell>,
    pub cancel: CancellationToken,
    /// Open exactly as long as `cancel` is not cancelled.
    pub rooms: Arc<dyn WorkspaceRooms>,
    tasks: TaskTracker,
    reconnect_tx: tokio::sync::watch::Sender<u64>,
    // A queue marker covers one successful control-document pull on this link.
    pub(crate) queue_bootstraps: RwLock<std::collections::BTreeMap<String, u64>>,
    pub(crate) queue_pulls: tokio::sync::Semaphore,
}

impl WorkspaceCloudLink {
    pub fn new(
        workspace_id: impl Into<String>,
        initial: TokenSnapshot,
        clock: Arc<dyn ClockPort>,
        parent_cancel: &CancellationToken,
        engine: &dyn EngineRooms,
        refresher: Weak<dyn WorkspaceTokenRefresher>,
    ) -> Arc<Self> {
        let ws = workspace_id.into();
        let link_id = NEXT_WORKSPACE_LINK_ID.fetch_add(1, Ordering::Relaxed);
        let cancel = parent_cancel.child_token();
        let auth = AuthCell::new(ws.clone(), initial, clock, cancel.clone());
        let rooms = engine.open(
            &WorkspaceId(ws.clone()),
            Arc::new(LinkTokens {
                auth: Arc::clone(&auth),
                refresher,
            }),
        );
        // Shutdown, a revoked login and daemon exit all cancel the link; each must end the sync.
        let (ended, open_rooms) = (cancel.clone(), Arc::clone(&rooms));
        lody_task_scope::spawn_named("backend.cloud_link_close_watch", async move {
            ended.cancelled().await;
            open_rooms.close();
        });
        let (reconnect_tx, _) = tokio::sync::watch::channel(0u64);
        Arc::new(Self {
            workspace_id: ws,
            link_id,
            auth,
            cancel,
            rooms,
            tasks: TaskTracker::new(),
            reconnect_tx,
            queue_bootstraps: RwLock::default(),
            queue_pulls: tokio::sync::Semaphore::new(4),
        })
    }

    /// Signals active workspace sync/SSE/RPC streams to break stale connections, reset retry
    /// backoffs, and reconnect immediately. Ignored once cancelled or auth-revoked.
    pub fn notify_reconnect(&self) {
        if self.cancel.is_cancelled() || self.auth.is_revoked() {
            return;
        }
        self.reconnect_tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    pub fn subscribe_reconnect(&self) -> tokio::sync::watch::Receiver<u64> {
        self.reconnect_tx.subscribe()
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

/// For links whose tokens never need replacing.
#[cfg(test)]
pub(crate) fn no_refresher() -> Weak<dyn WorkspaceTokenRefresher> {
    struct Never;
    #[async_trait::async_trait]
    impl WorkspaceTokenRefresher for Never {
        async fn fetch_workspace_token(&self, _: &str) -> PortResult<LoroStreamsAuthToken> {
            Err(PortError::capability_unavailable(
                "no refresher in this test",
            ))
        }
    }
    Weak::<Never>::new()
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use std::sync::atomic::AtomicU32;
    use tokio::sync::watch;

    struct BarrierRefresher {
        calls: AtomicU32,
        ttl_secs: u64,
        entered_tx: watch::Sender<bool>,
        release_rx: watch::Receiver<bool>,
    }

    #[async_trait::async_trait]
    impl WorkspaceTokenRefresher for BarrierRefresher {
        async fn fetch_workspace_token(
            &self,
            _workspace_id: &str,
        ) -> PortResult<LoroStreamsAuthToken> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            let _entered = self.entered_tx.send(true);
            let mut rx = self.release_rx.clone();
            drop(rx.wait_for(|released| *released).await);
            Ok(LoroStreamsAuthToken {
                token: format!("tok_short_ttl_{n}"),
                gateway_base_url: "https://streams.test".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_in_secs: self.ttl_secs,
            })
        }
    }

    struct ScriptedRefresher {
        calls: AtomicU32,
        next: parking_lot::Mutex<std::collections::VecDeque<PortResult<LoroStreamsAuthToken>>>,
    }

    #[async_trait::async_trait]
    impl WorkspaceTokenRefresher for ScriptedRefresher {
        async fn fetch_workspace_token(
            &self,
            _workspace_id: &str,
        ) -> PortResult<LoroStreamsAuthToken> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.next
                .lock()
                .pop_front()
                .expect("unexpected extra refresh call")
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn concurrent_proactive_refreshes_coalesce_even_with_short_ttl_and_never_clobber() {
        let now = 1_000_000;
        let clock = Arc::new(VirtualClock::new(now));
        let cancel = CancellationToken::new();
        let cell = AuthCell::new(
            "ws_race",
            TokenSnapshot {
                token: SecretString::new("tok_gen_1"),
                gateway_base_url: "https://streams.test".to_string(),
                generation: 1,
                exp_ms: now + 10_000, // within 60s refresh lead
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            cancel,
        );

        // Short-TTL token (30s < 60s refresh lead): N=8 concurrent proactive refreshes must still
        // coalesce onto a single mint without second callers overwriting or double-minting.
        let (entered_tx, mut entered_rx) = watch::channel(false);
        let (release_tx, release_rx) = watch::channel(false);
        let refresher = Arc::new(BarrierRefresher {
            calls: AtomicU32::new(0),
            ttl_secs: 30,
            entered_tx,
            release_rx,
        });

        let mut handles = Vec::new();
        for _ in 0..8 {
            let c = Arc::clone(&cell);
            let r = Arc::clone(&refresher);
            handles.push(tokio::spawn(async move {
                c.current_or_proactive_refresh(r.as_ref()).await
            }));
        }
        entered_rx.wait_for(|entered| *entered).await.unwrap();
        // Let all sibling tasks queue on refresh_gate before releasing.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        release_tx.send(true).unwrap();

        for h in handles {
            let snap = h.await.unwrap().expect("coalesced proactive refresh");
            assert_eq!(snap.generation, 2);
            assert_eq!(snap.token.expose_secret(), "tok_short_ttl_1");
        }
        assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);

        // CAS guard: stale base_generation must never overwrite a newer generation.
        let preserved = cell
            .apply_refreshed_token(
                1,
                LoroStreamsAuthToken {
                    token: "stale_tok".to_string(),
                    gateway_base_url: "https://streams.test".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_in_secs: 3_600,
                },
                false,
            )
            .expect("returns newer snapshot");
        assert_eq!(preserved.generation, 2);
        assert_eq!(preserved.token.expose_secret(), "tok_short_ttl_1");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn mark_auth_healthy_during_propagation_grace_is_not_clobbered() {
        tokio::time::pause();
        let clock = Arc::new(VirtualClock::new(2_000_000));
        let cancel = CancellationToken::new();
        let cell = AuthCell::new(
            "ws_grace_race",
            TokenSnapshot {
                token: SecretString::new("tok_gen_1"),
                gateway_base_url: "https://streams.test".to_string(),
                generation: 1,
                exp_ms: 2_000_000 + 3_600_000,
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            cancel,
        );
        let refresher = Arc::new(ScriptedRefresher {
            calls: AtomicU32::new(0),
            next: parking_lot::Mutex::new(
                vec![Ok(LoroStreamsAuthToken {
                    token: "tok_gen_2".to_string(),
                    gateway_base_url: "https://streams.test".to_string(),
                    shard_host_suffix: None,
                    route_candidates: Vec::new(),
                    expires_in_secs: 3_600,
                })]
                .into(),
            ),
        });

        let g2 = cell
            .on_gateway_unauthorized(1, "401", refresher.as_ref())
            .await
            .expect("gen 2 minted");
        assert_eq!(g2.generation, 2);

        // Start propagation grace sleep on gen 2, then have a sibling confirm gen 2 healthy.
        let grace_task = tokio::spawn({
            let c = Arc::clone(&cell);
            let r = Arc::clone(&refresher);
            async move { c.on_gateway_unauthorized(2, "401 lag", r.as_ref()).await }
        });
        tokio::task::yield_now().await;
        cell.mark_auth_healthy(2);
        tokio::time::advance(Duration::from_millis(AUTH_PROPAGATION_RETRY_DELAY_MS + 10)).await;

        let res = grace_task.await.unwrap().expect("grace completes cleanly");
        assert_eq!(res.generation, 2);
        assert!(!cell.is_revoked());
        // Generation 2 remains verified healthy: unverified_401_gen must NOT be re-armed.
        assert_eq!(cell.inner.read().unverified_401_gen, None);
        assert!(!cell.inner.read().propagation_retry_used);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn proactive_refresh_fails_closed_on_403_and_does_not_revoke_on_auth_expired() {
        let now = 3_000_000;
        let clock = Arc::new(VirtualClock::new(now));
        let cancel = CancellationToken::new();
        let cell = AuthCell::new(
            "ws_403_and_expired",
            TokenSnapshot {
                token: SecretString::new("tok_gen_1"),
                gateway_base_url: "https://streams.test".to_string(),
                generation: 1,
                exp_ms: now + 30_000, // still before exp_ms, but inside proactive refresh lead
            },
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            cancel,
        );

        let refresher = Arc::new(ScriptedRefresher {
            calls: AtomicU32::new(0),
            next: parking_lot::Mutex::new(
                vec![
                    Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "403 workspace forbidden",
                    )),
                    Err(PortError::auth_expired("transient token expired")),
                    Ok(LoroStreamsAuthToken {
                        token: "tok_gen_2".to_string(),
                        gateway_base_url: "https://streams.test".to_string(),
                        shard_host_suffix: None,
                        route_candidates: Vec::new(),
                        expires_in_secs: 3_600,
                    }),
                ]
                .into(),
            ),
        });

        // 403 MUST fail closed immediately — never degrade to returning Ok(stale_token)!
        let forbidden = cell
            .current_or_proactive_refresh(refresher.as_ref())
            .await
            .expect_err("403 must never degrade to Ok(current)");
        assert_eq!(forbidden.kind, PortErrorKind::Forbidden);
        assert!(!cell.is_revoked());

        // AuthExpired (not AuthRevoked) must NOT permanently revoke the workspace; once cooldown
        // passes, refresh recovers cleanly.
        let expired_still_usable = cell
            .current_or_proactive_refresh(refresher.as_ref())
            .await
            .expect("before exp_ms, transient AuthExpired keeps existing token without revoking");
        assert_eq!(expired_still_usable.generation, 1);
        assert!(!cell.is_revoked());

        clock.advance_ms(AUTH_REFRESH_FAILURE_COOLDOWN_MS + 1);
        let recovered = cell
            .current_or_proactive_refresh(refresher.as_ref())
            .await
            .expect("recovers after cooldown");
        assert_eq!(recovered.generation, 2);
        assert_eq!(recovered.token.expose_secret(), "tok_gen_2");
        assert!(!cell.is_revoked());
    }
}
