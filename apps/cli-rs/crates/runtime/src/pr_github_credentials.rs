#![forbid(unsafe_code)]

//! Per-repo GitHub credential resolution for background PR polling and branch discovery.
//!
//! Parity with TS `github-credential-resolver.ts` and `github-token-manager.ts`:
//! - Normal cloud repos resolve managed cloud tokens first (`github:getOperationAccessTokenByRepoNameForCli`),
//!   falling back to ambient `GITHUB_TOKEN`/`GH_TOKEN` or 60s-cached `gh auth token`.
//! - Local checkout Project Group members (`native_credentials = true`), pure-local workspaces,
//!   and encrypted/unknown-mode workspaces skip the managed tier and use ambient credentials only.
//! - Managed tokens are memory-only (`Zeroizing<String>`), never persisted or logged, scoped by
//!   `(workspace, repo, current_authenticated_user, machine_id)`, and purged immediately on
//!   logout, account switch, `unauthorized` rejection, workspace detach, or daemon shutdown.

use crate::DaemonRuntime;
use crate::cloud_mounts::is_cloud_workspace_id;
use crate::invocation_context::effective_workspace_security_mode;
use crate::pr_poller_runner::resolve_ambient_github_token;
use lody_ports::{
    MachineId, ManagedGithubTokenErrorCode, ManagedGithubTokenOutcome, PortErrorKind,
    ScmProviderKind, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Weak};
use tokio::sync::watch;
use zeroize::Zeroizing;

pub(crate) const REFRESH_SAFETY_WINDOW_MS: u64 = 10 * 60 * 1_000;
pub(crate) const IDLE_REPO_EVICT_MS: u64 = 30 * 60 * 1_000;
pub(crate) const DEFAULT_PERSONAL_TOKEN_CACHE_MS: u64 = 45 * 60 * 1_000;
pub(crate) const DEFAULT_APP_TOKEN_CACHE_MS: u64 = 15 * 60 * 1_000;
pub(crate) const FAILURE_BACKOFF_MAX_MS: u64 = 30_000;
pub(crate) const REPO_NOT_LINKED_BACKOFF_MS: u64 = 10 * 60 * 1_000;
pub(crate) const TRANSIENT_BACKOFF_BASE_MS: u64 = 1_000;

const AMBIENT_GITHUB_SCOPE: &str = "github:ambient:github.com";

/// Memory-only GitHub token wrapper with zeroized drop and redacted `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct RedactedGithubToken(Zeroizing<String>);

impl RedactedGithubToken {
    pub(crate) fn new(token: String) -> Self {
        Self(Zeroizing::new(token))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for RedactedGithubToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GithubPollCredentialSource {
    Managed {
        user_id: UserId,
        token_source: String,
    },
    AmbientEnv,
    AmbientGh,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedGithubPollCredential {
    token: RedactedGithubToken,
    pub(crate) source: GithubPollCredentialSource,
    /// Stable non-secret scope for token-bucket throttling across token rotations.
    pub(crate) credential_scope: String,
}

impl ResolvedGithubPollCredential {
    pub(crate) fn token_str(&self) -> &str {
        self.token.as_str()
    }
}

/// Computes failure backoff duration matching TS `githubTokenFailureBackoffMs`.
/// Returns `None` for `Unauthorized` (caller purges credentials without backoff).
pub(crate) fn managed_failure_backoff_ms(
    code: ManagedGithubTokenErrorCode,
    previous_failures: u32,
) -> Option<u64> {
    match code {
        ManagedGithubTokenErrorCode::Unauthorized => None,
        ManagedGithubTokenErrorCode::RepoNotLinked => Some(REPO_NOT_LINKED_BACKOFF_MS),
        ManagedGithubTokenErrorCode::NotAMember
        | ManagedGithubTokenErrorCode::RepoNotAuthorized
        | ManagedGithubTokenErrorCode::InstallationNotFound
        | ManagedGithubTokenErrorCode::PersonalUnavailable => Some(FAILURE_BACKOFF_MAX_MS),
        ManagedGithubTokenErrorCode::TokenGenerationFailed
        | ManagedGithubTokenErrorCode::Transient => {
            let shift = previous_failures.min(16);
            let exp = TRANSIENT_BACKOFF_BASE_MS.saturating_mul(1u64 << shift);
            Some(FAILURE_BACKOFF_MAX_MS.min(exp))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RepoCacheKey {
    workspace_id: String,
    repo_lower: String,
    user_id: String,
    machine_id: String,
}

impl RepoCacheKey {
    fn new(
        workspace_id: &WorkspaceId,
        repo: &str,
        user_id: &UserId,
        machine_id: &MachineId,
    ) -> Self {
        Self {
            workspace_id: workspace_id.0.clone(),
            repo_lower: repo.trim().to_ascii_lowercase(),
            user_id: user_id.0.clone(),
            machine_id: machine_id.0.clone(),
        }
    }
}

#[derive(Debug, Clone)]
struct FailureBackoff {
    code: ManagedGithubTokenErrorCode,
    consecutive_failures: u32,
    retry_at_ms: u64,
}

#[derive(Debug)]
struct RepoTokenState {
    token: Option<RedactedGithubToken>,
    expires_at_ms: Option<u64>,
    token_source: Option<String>,
    rate_limit_scope: Option<String>,
    invalidated_personal_token: Option<RedactedGithubToken>,
    /// Incremented by invalidation so an older in-flight fetch cannot publish stale tokens.
    epoch: u64,
    failure: Option<FailureBackoff>,
    last_used_at_ms: u64,
}

impl RepoTokenState {
    fn new(now_ms: u64) -> Self {
        Self {
            token: None,
            expires_at_ms: None,
            token_source: None,
            rate_limit_scope: None,
            invalidated_personal_token: None,
            epoch: 0,
            failure: None,
            last_used_at_ms: now_ms,
        }
    }

    fn is_expired(&self, now_ms: u64) -> bool {
        self.expires_at_ms.is_none_or(|exp| now_ms >= exp)
    }

    fn should_refresh(&self, now_ms: u64) -> bool {
        if self.token.is_none() {
            return true;
        }
        match self.expires_at_ms {
            None => true,
            Some(exp) => now_ms.saturating_add(REFRESH_SAFETY_WINDOW_MS) >= exp,
        }
    }

    fn reset_token_and_bump_epoch(&mut self) {
        self.token = None;
        self.expires_at_ms = None;
        self.token_source = None;
        self.rate_limit_scope = None;
        self.failure = None;
        self.epoch = self.epoch.saturating_add(1);
    }
}

#[derive(Default)]
struct StoreInner {
    active_user_id: Option<String>,
    generation: u64,
    states: HashMap<RepoCacheKey, RepoTokenState>,
    in_flight: HashMap<RepoCacheKey, Arc<watch::Sender<bool>>>,
}

/// Panic- and cancellation-safe guard that releases a single-flight slot and wakes waiters
/// via a level-triggered `watch` channel (eliminating edge-triggered lost wakeups).
struct InFlightGuard {
    inner: Arc<Mutex<StoreInner>>,
    key: RepoCacheKey,
    done_tx: Arc<watch::Sender<bool>>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut guard = self.inner.lock();
        if guard
            .in_flight
            .get(&self.key)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.done_tx))
        {
            guard.in_flight.remove(&self.key);
        }
        drop(guard);
        self.done_tx.send_replace(true);
    }
}

/// In-memory managed GitHub token cache for background PR polling and branch discovery.
#[derive(Default)]
pub(crate) struct ManagedGithubTokenStore {
    inner: Arc<Mutex<StoreInner>>,
}

impl ManagedGithubTokenStore {
    /// Immediately purges and zeroizes all cached managed tokens (logout, account switch,
    /// `unauthorized` rejection, or daemon shutdown).
    pub(crate) fn purge_all(&self) {
        let waiters: Vec<Arc<watch::Sender<bool>>> = {
            let mut guard = self.inner.lock();
            guard.active_user_id = None;
            guard.generation = guard.generation.saturating_add(1);
            guard.states.clear();
            guard.in_flight.drain().map(|(_, tx)| tx).collect()
        };
        for tx in waiters {
            tx.send_replace(true);
        }
    }

    /// Immediately purges and zeroizes cached managed tokens for one workspace (on detach).
    pub(crate) fn purge_workspace(&self, workspace_id: &WorkspaceId) {
        let waiters: Vec<Arc<watch::Sender<bool>>> = {
            let mut guard = self.inner.lock();
            guard
                .states
                .retain(|key, _| key.workspace_id != workspace_id.0);
            let mut removed = Vec::new();
            guard.in_flight.retain(|key, tx| {
                if key.workspace_id == workspace_id.0 {
                    removed.push(Arc::clone(tx));
                    false
                } else {
                    true
                }
            });
            removed
        };
        for tx in waiters {
            tx.send_replace(true);
        }
    }

    /// Builds a weak-referenced purge callback for backend credential-change notifications.
    pub(crate) fn purge_hook(self: &Arc<Self>) -> Arc<dyn Fn() + Send + Sync> {
        let weak: Weak<Self> = Arc::downgrade(self);
        Arc::new(move || {
            if let Some(store) = weak.upgrade() {
                store.purge_all();
            }
        })
    }

    /// Synchronizes the store's active authenticated user; any user change immediately purges
    /// every cached token from the prior user and bumps `generation`.
    fn sync_active_user(&self, user_id: &UserId) {
        let waiters: Vec<Arc<watch::Sender<bool>>> = {
            let mut guard = self.inner.lock();
            if guard.active_user_id.as_deref() == Some(user_id.0.as_str()) {
                return;
            }
            guard.active_user_id = Some(user_id.0.clone());
            guard.generation = guard.generation.saturating_add(1);
            guard.states.clear();
            guard.in_flight.drain().map(|(_, tx)| tx).collect()
        };
        for tx in waiters {
            tx.send_replace(true);
        }
    }

    /// Invalidates a rejected managed token for `(workspace, repo, user, machine)` and, when the
    /// rejected token was a user-scoped `personal` token, evicts the exact same token across
    /// sibling repos for that user and remembers it as `invalidatedPersonalToken`.
    pub(crate) fn invalidate(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        user_id: &UserId,
        machine_id: &MachineId,
        rejected_token: &str,
    ) {
        let target_key = RepoCacheKey::new(workspace_id, repo_full_name, user_id, machine_id);
        let mut guard = self.inner.lock();
        let matching_keys: Vec<RepoCacheKey> = guard
            .states
            .iter()
            .filter_map(|(key, state)| {
                if *key == target_key {
                    return Some(key.clone());
                }
                let same_personal = key.workspace_id == target_key.workspace_id
                    && key.user_id == target_key.user_id
                    && state.token_source.as_deref() == Some("personal")
                    && state
                        .token
                        .as_ref()
                        .is_some_and(|tok| tok.as_str() == rejected_token);
                same_personal.then(|| key.clone())
            })
            .collect();

        for key in matching_keys {
            let Some(state) = guard.states.get_mut(&key) else {
                continue;
            };
            // Skip when already invalidated (`None`) or already rotated to a replacement token.
            let Some(current) = &state.token else {
                continue;
            };
            if current.as_str() != rejected_token {
                continue;
            }
            if state.token_source.as_deref() == Some("personal") {
                state.invalidated_personal_token =
                    Some(RedactedGithubToken::new(rejected_token.to_string()));
            }
            state.reset_token_and_bump_epoch();
        }
    }

    #[cfg(test)]
    pub(crate) fn cached_entry_count(&self) -> usize {
        self.inner.lock().states.len()
    }

    /// Resolves a managed GitHub token for `(workspace, repo, user, machine)` with caching,
    /// proactive safety-window refresh, single-flight dedup, failure backoff, and epoch fencing.
    async fn resolve(
        &self,
        runtime: &DaemonRuntime,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        user_id: &UserId,
    ) -> Option<ResolvedGithubPollCredential> {
        let trimmed_repo = repo_full_name.trim();
        if trimmed_repo.is_empty() {
            return None;
        }
        self.sync_active_user(user_id);

        let key = RepoCacheKey::new(
            workspace_id,
            trimmed_repo,
            user_id,
            &runtime.deps.machine_id,
        );

        // Retry at most twice if an in-flight refresh is superseded by invalidation.
        for _attempt in 0..2 {
            let now_ms = runtime.deps.clock.now_epoch_ms().as_u64();
            let action = self.inspect_or_claim_flight(&key, now_ms);
            match action {
                FlightAction::UseCached(cred) => return Some(cred),
                FlightAction::Backoff => return None,
                FlightAction::Wait(mut done_rx) => {
                    if done_rx.wait_for(|done| *done).await.is_err() {
                        lody_telemetry::tracing::debug!(
                            workspace_id = %key.workspace_id,
                            repository = %key.repo_lower,
                            "managed github token single-flight leader dropped"
                        );
                    }
                    // Re-check cached/backoff state after leader finishes.
                    let after_ms = runtime.deps.clock.now_epoch_ms().as_u64();
                    if let Some(cred) = self.read_valid_cached(&key, after_ms) {
                        return Some(cred);
                    }
                    if self.is_in_backoff(&key, after_ms) {
                        return None;
                    }
                }
                FlightAction::Fetch {
                    generation,
                    epoch,
                    invalidated_personal_token,
                    guard,
                } => {
                    let backend = runtime.deps.backend.clone()?;
                    let ws_c = workspace_id.clone();
                    let repo_c = trimmed_repo.to_string();
                    let user_c = user_id.clone();
                    let mid_c = runtime.deps.machine_id.clone();
                    let inv_c = invalidated_personal_token;
                    let fetch_res = tokio::task::spawn_blocking(move || {
                        let Some(scm) = backend.scm_provider() else {
                            return Err(lody_ports::PortError::capability_unavailable(
                                "scm_integration",
                            ));
                        };
                        scm.issue_managed_github_poll_token(
                            &ws_c,
                            &repo_c,
                            &user_c,
                            &mid_c,
                            inv_c.as_ref().map(RedactedGithubToken::as_str),
                        )
                    })
                    .await;

                    let done_ms = runtime.deps.clock.now_epoch_ms().as_u64();
                    let outcome = self
                        .commit_fetch_result(&key, generation, epoch, done_ms, fetch_res, guard);
                    match outcome {
                        CommitOutcome::Resolved(cred) => return Some(cred),
                        CommitOutcome::RetryNewEpoch => continue,
                        CommitOutcome::Unavailable => return None,
                    }
                }
            }
        }

        let final_ms = runtime.deps.clock.now_epoch_ms().as_u64();
        self.read_valid_cached(&key, final_ms)
    }

    fn inspect_or_claim_flight(&self, key: &RepoCacheKey, now_ms: u64) -> FlightAction {
        let mut guard = self.inner.lock();
        // Evict idle repos not currently in flight (matching TS IDLE_REPO_EVICT_MS = 30m).
        let in_flight_keys: std::collections::HashSet<RepoCacheKey> =
            guard.in_flight.keys().cloned().collect();
        guard.states.retain(|k, state| {
            k == key
                || in_flight_keys.contains(k)
                || now_ms.saturating_sub(state.last_used_at_ms) < IDLE_REPO_EVICT_MS
        });

        let generation = guard.generation;
        if let Some(state) = guard.states.get_mut(key) {
            state.last_used_at_ms = now_ms;
            if !state.should_refresh(now_ms)
                && !state.is_expired(now_ms)
                && let Some(cred) = build_credential_from_state(key, state)
            {
                return FlightAction::UseCached(cred);
            }
            if let Some(failure) = &state.failure
                && now_ms < failure.retry_at_ms
            {
                if !state.is_expired(now_ms)
                    && let Some(cred) = build_credential_from_state(key, state)
                {
                    return FlightAction::UseCached(cred);
                }
                return FlightAction::Backoff;
            }
        }

        if let Some(done_tx) = guard.in_flight.get(key) {
            return FlightAction::Wait(done_tx.subscribe());
        }

        let state = guard
            .states
            .entry(key.clone())
            .or_insert_with(|| RepoTokenState::new(now_ms));
        state.last_used_at_ms = now_ms;
        let epoch = state.epoch;
        let invalidated_personal_token = state.invalidated_personal_token.clone();

        let (tx, _rx) = watch::channel(false);
        let done_tx = Arc::new(tx);
        guard.in_flight.insert(key.clone(), Arc::clone(&done_tx));
        let in_flight_guard = InFlightGuard {
            inner: Arc::clone(&self.inner),
            key: key.clone(),
            done_tx,
        };
        FlightAction::Fetch {
            generation,
            epoch,
            invalidated_personal_token,
            guard: in_flight_guard,
        }
    }

    fn read_valid_cached(
        &self,
        key: &RepoCacheKey,
        now_ms: u64,
    ) -> Option<ResolvedGithubPollCredential> {
        let guard = self.inner.lock();
        let state = guard.states.get(key)?;
        if state.is_expired(now_ms) {
            return None;
        }
        build_credential_from_state(key, state)
    }

    fn is_in_backoff(&self, key: &RepoCacheKey, now_ms: u64) -> bool {
        let guard = self.inner.lock();
        guard
            .states
            .get(key)
            .and_then(|s| s.failure.as_ref())
            .is_some_and(|f| now_ms < f.retry_at_ms)
    }

    fn commit_fetch_result(
        &self,
        key: &RepoCacheKey,
        started_generation: u64,
        started_epoch: u64,
        now_ms: u64,
        fetch_res: Result<
            lody_ports::PortResult<ManagedGithubTokenOutcome>,
            tokio::task::JoinError,
        >,
        flight_guard: InFlightGuard,
    ) -> CommitOutcome {
        let outcome = match fetch_res {
            Ok(Ok(ManagedGithubTokenOutcome::Issued(issued))) => {
                let mut guard = self.inner.lock();
                if guard.generation != started_generation {
                    CommitOutcome::Unavailable
                } else if let Some(state) = guard.states.get_mut(key) {
                    if state.epoch != started_epoch {
                        CommitOutcome::RetryNewEpoch
                    } else if state
                        .invalidated_personal_token
                        .as_ref()
                        .is_some_and(|inv| {
                            issued.token_source == "personal" && issued.token() == inv.as_str()
                        })
                    {
                        record_state_failure(
                            state,
                            ManagedGithubTokenErrorCode::TokenGenerationFailed,
                            now_ms,
                        );
                        lody_telemetry::tracing::debug!(
                            workspace_id = %key.workspace_id,
                            repository = %key.repo_lower,
                            "managed github token backend returned previously invalidated personal token"
                        );
                        CommitOutcome::Unavailable
                    } else {
                        let token_source = if issued.token_source.trim().is_empty() {
                            "app".to_string()
                        } else {
                            issued.token_source.clone()
                        };
                        let expires_at_ms = issued.expires_at_ms.unwrap_or_else(|| {
                            let ttl = if token_source == "personal" {
                                DEFAULT_PERSONAL_TOKEN_CACHE_MS
                            } else {
                                DEFAULT_APP_TOKEN_CACHE_MS
                            };
                            now_ms.saturating_add(ttl)
                        });
                        state.token = Some(RedactedGithubToken::new(issued.token().to_string()));
                        state.expires_at_ms = Some(expires_at_ms);
                        state.token_source = Some(token_source);
                        state.rate_limit_scope = issued.rate_limit_scope.clone();
                        state.invalidated_personal_token = None;
                        state.failure = None;
                        state.last_used_at_ms = now_ms;
                        if state.is_expired(now_ms) {
                            CommitOutcome::Unavailable
                        } else if let Some(cred) = build_credential_from_state(key, state) {
                            CommitOutcome::Resolved(cred)
                        } else {
                            CommitOutcome::Unavailable
                        }
                    }
                } else {
                    CommitOutcome::Unavailable
                }
            }
            Ok(Ok(ManagedGithubTokenOutcome::Rejected { code, message })) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %key.workspace_id,
                    repository = %key.repo_lower,
                    error_code = ?code,
                    reason = %message,
                    "managed github poll token rejected"
                );
                if code == ManagedGithubTokenErrorCode::Unauthorized {
                    drop(flight_guard);
                    self.purge_all();
                    return CommitOutcome::Unavailable;
                }
                let mut guard = self.inner.lock();
                if guard.generation == started_generation
                    && let Some(state) = guard.states.get_mut(key)
                {
                    if state.epoch != started_epoch {
                        CommitOutcome::RetryNewEpoch
                    } else {
                        record_state_failure(state, code, now_ms);
                        // Keep returning an unexpired token during safety-window refresh failure
                        // (matching TS GitHubTokenManager).
                        if !state.is_expired(now_ms)
                            && let Some(cred) = build_credential_from_state(key, state)
                        {
                            CommitOutcome::Resolved(cred)
                        } else {
                            CommitOutcome::Unavailable
                        }
                    }
                } else {
                    CommitOutcome::Unavailable
                }
            }
            Ok(Err(err)) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %key.workspace_id,
                    repository = %key.repo_lower,
                    error_kind = ?err.kind,
                    "managed github poll token fetch failed"
                );
                if err.kind == PortErrorKind::Unauthorized || err.disposition.is_auth_revoked() {
                    drop(flight_guard);
                    self.purge_all();
                    return CommitOutcome::Unavailable;
                }
                let code = match err.kind {
                    PortErrorKind::Forbidden => ManagedGithubTokenErrorCode::RepoNotAuthorized,
                    PortErrorKind::NotFound => ManagedGithubTokenErrorCode::RepoNotLinked,
                    PortErrorKind::CapabilityUnavailable => {
                        ManagedGithubTokenErrorCode::PersonalUnavailable
                    }
                    _ => ManagedGithubTokenErrorCode::Transient,
                };
                let mut guard = self.inner.lock();
                if guard.generation == started_generation
                    && let Some(state) = guard.states.get_mut(key)
                {
                    if state.epoch != started_epoch {
                        CommitOutcome::RetryNewEpoch
                    } else {
                        record_state_failure(state, code, now_ms);
                        if !state.is_expired(now_ms)
                            && let Some(cred) = build_credential_from_state(key, state)
                        {
                            CommitOutcome::Resolved(cred)
                        } else {
                            CommitOutcome::Unavailable
                        }
                    }
                } else {
                    CommitOutcome::Unavailable
                }
            }
            Err(join_err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %key.workspace_id,
                    repository = %key.repo_lower,
                    error = %join_err,
                    "managed github poll token worker join failed"
                );
                let mut guard = self.inner.lock();
                if guard.generation == started_generation
                    && let Some(state) = guard.states.get_mut(key)
                    && state.epoch == started_epoch
                {
                    record_state_failure(state, ManagedGithubTokenErrorCode::Transient, now_ms);
                }
                CommitOutcome::Unavailable
            }
        };
        drop(flight_guard);
        outcome
    }
}

enum FlightAction {
    UseCached(ResolvedGithubPollCredential),
    Backoff,
    Wait(watch::Receiver<bool>),
    Fetch {
        generation: u64,
        epoch: u64,
        invalidated_personal_token: Option<RedactedGithubToken>,
        guard: InFlightGuard,
    },
}

enum CommitOutcome {
    Resolved(ResolvedGithubPollCredential),
    RetryNewEpoch,
    Unavailable,
}

fn record_state_failure(
    state: &mut RepoTokenState,
    code: ManagedGithubTokenErrorCode,
    now_ms: u64,
) {
    let previous_failures = state
        .failure
        .as_ref()
        .filter(|prev| prev.code == code)
        .map_or(0, |prev| prev.consecutive_failures);
    if let Some(backoff_ms) = managed_failure_backoff_ms(code, previous_failures) {
        state.failure = Some(FailureBackoff {
            code,
            consecutive_failures: previous_failures.saturating_add(1),
            retry_at_ms: now_ms.saturating_add(backoff_ms),
        });
    } else {
        state.failure = None;
    }
}

fn build_credential_from_state(
    key: &RepoCacheKey,
    state: &RepoTokenState,
) -> Option<ResolvedGithubPollCredential> {
    let token = state.token.clone()?;
    let token_source = state
        .token_source
        .clone()
        .unwrap_or_else(|| "app".to_string());
    let credential_scope = state.rate_limit_scope.clone().unwrap_or_else(|| {
        if token_source == "personal" {
            format!("github:managed-user:{}", key.user_id)
        } else {
            format!("github:managed-workspace:{}", key.workspace_id)
        }
    });
    Some(ResolvedGithubPollCredential {
        token,
        source: GithubPollCredentialSource::Managed {
            user_id: UserId(key.user_id.clone()),
            token_source,
        },
        credential_scope,
    })
}

fn is_valid_cloud_user_id(user_id: &UserId) -> bool {
    let trimmed = user_id.0.trim();
    !trimmed.is_empty() && trimmed != "local-host" && !trimmed.starts_with("local:")
}

async fn resolve_current_authenticated_user(runtime: &DaemonRuntime) -> Option<UserId> {
    let backend = runtime.deps.backend.as_ref()?;
    if backend.control_plane().has_authenticated_session() == Some(false) {
        runtime.managed_github_tokens.purge_all();
        return None;
    }
    if let Some(uid) = backend.control_plane().cached_authenticated_user_id() {
        if is_valid_cloud_user_id(&uid) {
            return Some(uid);
        }
        runtime.managed_github_tokens.purge_all();
        return None;
    }
    let backend_c = Arc::clone(backend);
    match tokio::task::spawn_blocking(move || backend_c.control_plane().authenticated_user_id())
        .await
    {
        Ok(Ok(Some(uid))) if is_valid_cloud_user_id(&uid) => Some(uid),
        Ok(Ok(_)) => {
            runtime.managed_github_tokens.purge_all();
            None
        }
        Ok(Err(err))
            if err.kind == PortErrorKind::Unauthorized || err.disposition.is_auth_revoked() =>
        {
            runtime.managed_github_tokens.purge_all();
            None
        }
        Ok(Err(err)) => {
            lody_telemetry::tracing::debug!(
                error_kind = ?err.kind,
                "managed github token skipped: authenticated user lookup failed"
            );
            None
        }
        Err(join_err) => {
            lody_telemetry::tracing::warn!(
                error = %join_err,
                "managed github token authenticated user lookup join failed"
            );
            None
        }
    }
}

async fn resolve_managed_github_poll_credential(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    repo_full_name: &str,
) -> Option<ResolvedGithubPollCredential> {
    if !is_cloud_workspace_id(workspace_id) {
        return None;
    }
    if !matches!(
        effective_workspace_security_mode(runtime, workspace_id),
        WorkspaceSecurityMode::Plaintext
    ) {
        return None;
    }
    let backend = runtime.deps.backend.as_ref()?;
    let scm = backend.scm_provider()?;
    if matches!(
        scm.provider_kind(),
        ScmProviderKind::GitLab { .. } | ScmProviderKind::Gitea { .. }
    ) {
        return None;
    }
    let user_id = resolve_current_authenticated_user(runtime).await?;
    runtime
        .managed_github_tokens
        .resolve(runtime, workspace_id, repo_full_name, &user_id)
        .await
}

async fn resolve_ambient_github_poll_credential(
    runtime: &DaemonRuntime,
) -> Option<ResolvedGithubPollCredential> {
    if let Some(resolver) = runtime.ambient_github_token_override.read().clone() {
        let tok = resolver()?;
        return Some(ResolvedGithubPollCredential {
            token: RedactedGithubToken::new(tok),
            source: GithubPollCredentialSource::AmbientGh,
            credential_scope: AMBIENT_GITHUB_SCOPE.to_string(),
        });
    }
    if let Some(tok) = lody_env::github_env_token() {
        return Some(ResolvedGithubPollCredential {
            token: RedactedGithubToken::new(tok),
            source: GithubPollCredentialSource::AmbientEnv,
            credential_scope: AMBIENT_GITHUB_SCOPE.to_string(),
        });
    }
    let tok = resolve_ambient_github_token(runtime).await?;
    Some(ResolvedGithubPollCredential {
        token: RedactedGithubToken::new(tok),
        source: GithubPollCredentialSource::AmbientGh,
        credential_scope: AMBIENT_GITHUB_SCOPE.to_string(),
    })
}

/// Resolves a GitHub credential for background PR status, workflow runs, and branch discovery.
///
/// Priority matches TS `GitHubCredentialResolver`:
/// 1. If `native_credentials` is true (local Project Group member), use ambient tier only.
/// 2. Otherwise try cloud-managed token first (plain cloud workspaces only), then ambient fallback.
pub(crate) async fn resolve_github_poll_credential(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    repo_full_name: &str,
    native_credentials: bool,
) -> Option<ResolvedGithubPollCredential> {
    if !native_credentials
        && let Some(managed) =
            resolve_managed_github_poll_credential(runtime, workspace_id, repo_full_name).await
    {
        return Some(managed);
    }
    resolve_ambient_github_poll_credential(runtime).await
}

/// Invalidates a rejected GitHub poll credential (called on HTTP 401 / GraphQL `BAD_CREDENTIALS`).
pub(crate) fn invalidate_github_poll_credential(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    repo_full_name: &str,
    cred: &ResolvedGithubPollCredential,
) {
    match &cred.source {
        GithubPollCredentialSource::Managed { user_id, .. } => {
            runtime.managed_github_tokens.invalidate(
                workspace_id,
                repo_full_name,
                user_id,
                &runtime.deps.machine_id,
                cred.token_str(),
            );
        }
        GithubPollCredentialSource::AmbientGh => {
            let mut guard = runtime.gh_token_cache.lock();
            if let Some((_, Some(cached))) = guard.as_ref()
                && cached == cred.token_str()
            {
                *guard = None;
            }
        }
        GithubPollCredentialSource::AmbientEnv => {}
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::DaemonDependencies;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ClockPort, ControlPlanePort, MachineAccessCheck, MachineAccessDecision, ManagedGithubToken,
        PlatformCapability, PortError, PortResult, ProfileId, PullRequestAssociation,
        ScmProviderPort, ScmRepoCredential, SessionId, StreamsSyncToken, VirtualClock,
        WellKnownDiscoveryDocument,
    };
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    /// Workspace, repo, requester, machine and invalidated personal token.
    type ManagedTokenCall = (String, String, String, String, Option<String>);

    struct TestScmBackend {
        profile: BackendProfile,
        user_id: Mutex<Option<UserId>>,
        responses: Mutex<VecDeque<PortResult<ManagedGithubTokenOutcome>>>,
        calls: Mutex<Vec<ManagedTokenCall>>,
        call_count: AtomicUsize,
        entered: Mutex<Option<Arc<Notify>>>,
        gate: Mutex<Option<Arc<Notify>>>,
    }

    impl TestScmBackend {
        fn new(user: Option<&str>) -> Self {
            Self {
                profile: BackendProfile {
                    profile_id: ProfileId("lody-cloud".to_string()),
                    server_origin: "https://lody.ai".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "lody-cloud".to_string(),
                        control_api_url: "https://convex.test".to_string(),
                        auth_issuer_url: "https://auth.test".to_string(),
                        site_origin: None,
                        auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::new([
                            PlatformCapability::CloudSync,
                            PlatformCapability::ScmIntegration,
                        ]),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                user_id: Mutex::new(user.map(|u| UserId(u.to_string()))),
                responses: Mutex::new(VecDeque::new()),
                calls: Mutex::new(Vec::new()),
                call_count: AtomicUsize::new(0),
                entered: Mutex::new(None),
                gate: Mutex::new(None),
            }
        }

        fn push_outcome(&self, outcome: PortResult<ManagedGithubTokenOutcome>) {
            self.responses.lock().push_back(outcome);
        }
    }

    impl ControlPlanePort for TestScmBackend {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _ws: &WorkspaceId, _mid: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }
        fn verify_session_history_read(
            &self,
            _ws: &WorkspaceId,
            _mid: &MachineId,
            _sid: &SessionId,
            _tok: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn has_authenticated_session(&self) -> Option<bool> {
            Some(self.user_id.lock().is_some())
        }
        fn cached_authenticated_user_id(&self) -> Option<UserId> {
            self.user_id.lock().clone()
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.user_id.lock().clone())
        }
    }

    impl ScmProviderPort for TestScmBackend {
        fn provider_kind(&self) -> &ScmProviderKind {
            &ScmProviderKind::GitHubCloud
        }
        fn issue_repo_write_token(
            &self,
            _ws: &WorkspaceId,
            _repo: &str,
            _requester: &UserId,
            _mid: &MachineId,
        ) -> PortResult<ScmRepoCredential> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn issue_managed_github_poll_token(
            &self,
            workspace_id: &WorkspaceId,
            repo_full_name: &str,
            requester: &UserId,
            machine_id: &MachineId,
            invalidated_personal_token: Option<&str>,
        ) -> PortResult<ManagedGithubTokenOutcome> {
            self.call_count.fetch_add(1, Ordering::SeqCst);
            self.calls.lock().push((
                workspace_id.0.clone(),
                repo_full_name.to_string(),
                requester.0.clone(),
                machine_id.0.clone(),
                invalidated_personal_token.map(ToOwned::to_owned),
            ));
            if let Some(entered) = self.entered.lock().clone() {
                entered.notify_one();
            }
            if let Some(gate) = self.gate.lock().clone() {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                rt.block_on(gate.notified());
            }
            self.responses.lock().pop_front().unwrap_or_else(|| {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::Transient,
                    message: "no queued stub response".to_string(),
                })
            })
        }
        fn associate_pull_request(&self, _assoc: &PullRequestAssociation) -> PortResult<bool> {
            Ok(true)
        }
    }

    impl BackendPort for TestScmBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
            Some(self)
        }
    }

    fn make_test_runtime(
        backend: Option<Arc<TestScmBackend>>,
        ambient_gh: Option<&str>,
    ) -> (DaemonRuntime, Arc<VirtualClock>) {
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let deps = DaemonDependencies {
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            backend: backend.map(|b| b as Arc<dyn BackendPort>),
            ..crate::test_support::noop_deps(MachineId("mach-cred".to_string()))
        };
        let ambient_owned = ambient_gh.map(ToOwned::to_owned);
        let rt = DaemonRuntime::new(deps)
            .with_ambient_github_token_resolver(Arc::new(move || ambient_owned.clone()));
        (rt, clock)
    }

    #[test]
    fn redacted_token_and_managed_token_debug_never_expose_secret() {
        let secret = "ghs_super_secret_never_log_12345";
        let redacted = RedactedGithubToken::new(secret.to_string());
        assert!(!format!("{redacted:?}").contains(secret));
        let managed = ManagedGithubToken::new(
            secret.to_string(),
            Some(1_700_000_900_000),
            "app".to_string(),
            Some("github:installation:77".to_string()),
        );
        let dbg = format!("{managed:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains(secret));
    }

    #[tokio::test]
    async fn managed_priority_case_insensitive_cache_ttl_safety_window_and_native_override() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        let base_now = 1_700_000_000_000u64;
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_app_1".to_string(),
                Some(base_now + 60 * 60 * 1_000),
                "app".to_string(),
                Some("github:installation:101".to_string()),
            ),
        )));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_app_2".to_string(),
                Some(base_now + 120 * 60 * 1_000),
                "app".to_string(),
                Some("github:installation:101".to_string()),
            ),
        )));

        let (rt, clock) =
            make_test_runtime(Some(Arc::clone(&backend)), Some("gho_ambient_fallback"));
        let ws = WorkspaceId("ws_cloud".to_string());
        rt.attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        // 1. Managed wins over ambient gh token.
        let c1 = resolve_github_poll_credential(&rt, &ws, "Acme/Private", false)
            .await
            .expect("managed cred");
        assert_eq!(c1.token_str(), "ghs_app_1");
        assert_eq!(c1.credential_scope, "github:installation:101");
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 1);

        // 2. Case-insensitive repo name hits cache (zero extra backend calls).
        let c2 = resolve_github_poll_credential(&rt, &ws, "acme/private", false)
            .await
            .expect("cached cred");
        assert_eq!(c2.token_str(), "ghs_app_1");
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 1);

        // 3. native_credentials=true bypasses managed tier and uses ambient gh token.
        let native = resolve_github_poll_credential(&rt, &ws, "acme/private", true)
            .await
            .expect("native ambient cred");
        assert_eq!(native.token_str(), "gho_ambient_fallback");
        assert_eq!(native.source, GithubPollCredentialSource::AmbientGh);

        // 4. Advancing into 10-minute safety window triggers proactive refresh.
        clock.advance_ms(50 * 60 * 1_000);
        let c3 = resolve_github_poll_credential(&rt, &ws, "acme/private", false)
            .await
            .expect("refreshed cred");
        assert_eq!(c3.token_str(), "ghs_app_2");
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn logout_and_account_switch_purge_immediately_and_isolate_users() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_user_a_tok".to_string(),
                None,
                "personal".to_string(),
                Some("github:user:1".to_string()),
            ),
        )));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_user_b_tok".to_string(),
                None,
                "personal".to_string(),
                Some("github:user:2".to_string()),
            ),
        )));

        let (rt, _clock) = make_test_runtime(Some(Arc::clone(&backend)), None);
        let ws = WorkspaceId("ws_cloud".to_string());
        rt.attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        let ca = resolve_github_poll_credential(&rt, &ws, "acme/priv", false)
            .await
            .expect("user a token");
        assert_eq!(ca.token_str(), "ghs_user_a_tok");
        assert_eq!(rt.managed_github_tokens.cached_entry_count(), 1);

        // Switch account A -> B: purges A immediately and fetches B under requester user_b.
        *backend.user_id.lock() = Some(UserId("user_b".to_string()));
        let cb = resolve_github_poll_credential(&rt, &ws, "acme/priv", false)
            .await
            .expect("user b token");
        assert_eq!(cb.token_str(), "ghs_user_b_tok");
        assert_eq!(backend.calls.lock()[1].2, "user_b");
        assert_eq!(rt.managed_github_tokens.cached_entry_count(), 1);

        // Logout -> immediately purges cache and returns None (no ambient token).
        *backend.user_id.lock() = None;
        let logged_out = resolve_github_poll_credential(&rt, &ws, "acme/priv", false).await;
        assert!(logged_out.is_none());
        assert_eq!(rt.managed_github_tokens.cached_entry_count(), 0);
    }

    #[tokio::test]
    async fn failure_backoff_matches_stable_and_unauthorized_purges_without_backoff() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::RepoNotLinked,
            message: "not linked".to_string(),
        }));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new("ghs_after_10m".to_string(), None, "app".to_string(), None),
        )));

        let (rt, clock) = make_test_runtime(Some(Arc::clone(&backend)), None);
        let ws = WorkspaceId("ws_cloud".to_string());
        rt.attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        // repo_not_linked backs off 10 minutes.
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/unlinked")
                .await
                .is_none()
        );
        clock.advance_ms(9 * 60 * 1_000);
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/unlinked")
                .await
                .is_none()
        );
        assert_eq!(
            backend.call_count.load(Ordering::SeqCst),
            1,
            "repo_not_linked must hold backoff for full 10 minutes"
        );
        clock.advance_ms(60 * 1_000);
        let ok = resolve_managed_github_poll_credential(&rt, &ws, "acme/unlinked")
            .await
            .expect("retries after 10m backoff");
        assert_eq!(ok.token_str(), "ghs_after_10m");
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 2);

        // Exponential transient backoff: 1s -> 2s -> 4s.
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::Transient,
            message: "boom 1".to_string(),
        }));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::Transient,
            message: "boom 2".to_string(),
        }));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new("ghs_recovered".to_string(), None, "app".to_string(), None),
        )));
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/flaky")
                .await
                .is_none()
        );
        clock.advance_ms(999);
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/flaky")
                .await
                .is_none()
        );
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 3);
        clock.advance_ms(1);
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/flaky")
                .await
                .is_none()
        );
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 4);
        clock.advance_ms(1_999);
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/flaky")
                .await
                .is_none()
        );
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 4);
        clock.advance_ms(1);
        let rec = resolve_managed_github_poll_credential(&rt, &ws, "acme/flaky")
            .await
            .expect("recovers after 2s second backoff");
        assert_eq!(rec.token_str(), "ghs_recovered");
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 5);

        // Unauthorized purges entire store with ZERO backoff.
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Rejected {
            code: ManagedGithubTokenErrorCode::Unauthorized,
            message: "expired cli token".to_string(),
        }));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new("ghs_reauthed".to_string(), None, "app".to_string(), None),
        )));
        assert!(
            resolve_managed_github_poll_credential(&rt, &ws, "acme/unauth")
                .await
                .is_none()
        );
        assert_eq!(rt.managed_github_tokens.cached_entry_count(), 0);
        let immediate = resolve_managed_github_poll_credential(&rt, &ws, "acme/unauth")
            .await
            .expect("unauthorized has no backoff");
        assert_eq!(immediate.token_str(), "ghs_reauthed");
    }

    #[tokio::test]
    async fn personal_invalidation_propagates_across_repos_and_rejects_echoed_dead_token() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "gho_personal_dead".to_string(),
                None,
                "personal".to_string(),
                None,
            ),
        )));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "gho_personal_dead".to_string(),
                None,
                "personal".to_string(),
                None,
            ),
        )));
        // Repo A re-fetches with invalidatedPersonalToken and gets App fallback.
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_app_fallback".to_string(),
                None,
                "app".to_string(),
                Some("github:installation:55".to_string()),
            ),
        )));
        // Repo B re-fetches and backend erroneously echoes the dead personal token -> rejected!
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "gho_personal_dead".to_string(),
                None,
                "personal".to_string(),
                None,
            ),
        )));

        let (rt, _clock) = make_test_runtime(Some(Arc::clone(&backend)), None);
        let ws = WorkspaceId("ws_cloud".to_string());
        rt.attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        let ca = resolve_github_poll_credential(&rt, &ws, "acme/repo-a", false)
            .await
            .unwrap();
        let _cb = resolve_github_poll_credential(&rt, &ws, "acme/repo-b", false)
            .await
            .unwrap();

        invalidate_github_poll_credential(&rt, &ws, "acme/repo-a", &ca);

        let ca2 = resolve_github_poll_credential(&rt, &ws, "acme/repo-a", false)
            .await
            .expect("app fallback after personal invalidation");
        assert_eq!(ca2.token_str(), "ghs_app_fallback");
        assert_eq!(
            backend.calls.lock()[2].4.as_deref(),
            Some("gho_personal_dead"),
            "must send invalidatedPersonalToken to backend"
        );

        // Repo B was also evicted because it shared the dead personal token; echoed dead token is refused.
        let cb2 = resolve_github_poll_credential(&rt, &ws, "acme/repo-b", false).await;
        assert!(cb2.is_none());
        assert_eq!(
            backend.calls.lock()[3].4.as_deref(),
            Some("gho_personal_dead")
        );
    }

    #[tokio::test]
    async fn duplicate_invalidate_during_inflight_refresh_does_not_discard_replacement() {
        let ws = WorkspaceId("ws_cloud".to_string());
        let user = UserId("user_a".to_string());
        let mid = MachineId("mach_1".to_string());
        let key = RepoCacheKey::new(&ws, "acme/rot", &user, &mid);
        let cache = ManagedGithubTokenStore::default();

        // Seed cached token v2.
        let (gen0, epoch0, guard0) = match cache.inspect_or_claim_flight(&key, 1_000) {
            FlightAction::Fetch {
                generation,
                epoch,
                guard,
                ..
            } => (generation, epoch, guard),
            _ => panic!("expected initial Fetch"),
        };
        let v2 = ManagedGithubToken::new(
            "ghs_app_v2".to_string(),
            None,
            "app".to_string(),
            Some("github:installation:2".to_string()),
        );
        assert!(matches!(
            cache.commit_fetch_result(
                &key,
                gen0,
                epoch0,
                1_000,
                Ok(Ok(ManagedGithubTokenOutcome::Issued(v2))),
                guard0,
            ),
            CommitOutcome::Resolved(_)
        ));

        // First 401 invalidates v2 and starts fetching v3.
        cache.invalidate(&ws, "acme/rot", &user, &mid, "ghs_app_v2");
        let (gen1, epoch1, guard1) = match cache.inspect_or_claim_flight(&key, 1_001) {
            FlightAction::Fetch {
                generation,
                epoch,
                guard,
                ..
            } => (generation, epoch, guard),
            _ => panic!("expected replacement Fetch"),
        };

        // Concurrent 401 with the same stale v2 arrives while v3 is still in flight.
        cache.invalidate(&ws, "acme/rot", &user, &mid, "ghs_app_v2");

        // Fresh v3 must commit cleanly instead of returning RetryNewEpoch and refetching.
        let v3 = ManagedGithubToken::new(
            "ghs_app_v3".to_string(),
            None,
            "app".to_string(),
            Some("github:installation:2".to_string()),
        );
        match cache.commit_fetch_result(
            &key,
            gen1,
            epoch1,
            1_002,
            Ok(Ok(ManagedGithubTokenOutcome::Issued(v3))),
            guard1,
        ) {
            CommitOutcome::Resolved(cred) => assert_eq!(cred.token_str(), "ghs_app_v3"),
            CommitOutcome::RetryNewEpoch => {
                panic!("duplicate stale invalidate must not discard replacement token")
            }
            CommitOutcome::Unavailable => panic!("expected Resolved(ghs_app_v3), got Unavailable"),
        }
    }

    #[tokio::test]
    async fn skips_managed_tier_for_local_and_encrypted_workspaces() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new("ghs_never".to_string(), None, "app".to_string(), None),
        )));

        let (rt, _clock) = make_test_runtime(Some(Arc::clone(&backend)), None);
        let ws_local = WorkspaceId("lw_local_1".to_string());
        let ws_enc = WorkspaceId("ws_e2ee_1".to_string());
        rt.attach_workspace(&ws_local, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();
        rt.attach_workspace(
            &ws_enc,
            Some(WorkspaceSecurityMode::Encrypted {
                genesis_hash: "00".repeat(32),
            }),
        )
        .unwrap();

        assert!(
            resolve_github_poll_credential(&rt, &ws_local, "acme/priv", false)
                .await
                .is_none()
        );
        assert!(
            resolve_github_poll_credential(&rt, &ws_enc, "acme/priv", false)
                .await
                .is_none()
        );
        assert_eq!(backend.call_count.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn in_flight_fetch_is_fenced_against_concurrent_logout() {
        let backend = Arc::new(TestScmBackend::new(Some("user_a")));
        let entered = Arc::new(Notify::new());
        let gate = Arc::new(Notify::new());
        *backend.entered.lock() = Some(Arc::clone(&entered));
        *backend.gate.lock() = Some(Arc::clone(&gate));
        backend.push_outcome(Ok(ManagedGithubTokenOutcome::Issued(
            ManagedGithubToken::new(
                "ghs_stale_user_a".to_string(),
                None,
                "app".to_string(),
                None,
            ),
        )));

        let (rt, _clock) = make_test_runtime(Some(Arc::clone(&backend)), None);
        let ws = WorkspaceId("ws_cloud".to_string());
        rt.attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
            .unwrap();

        let rt_c = rt.clone();
        let ws_c = ws.clone();
        let handle = tokio::spawn(async move {
            resolve_github_poll_credential(&rt_c, &ws_c, "acme/priv", false).await
        });

        // Wait via explicit signal until the backend call is parked on `gate`.
        tokio::time::timeout(std::time::Duration::from_secs(5), entered.notified())
            .await
            .expect("backend fetch entered");
        // User logs out while fetch is in flight -> purge bumps generation.
        *backend.user_id.lock() = None;
        rt.purge_managed_github_tokens();
        gate.notify_one();

        let res = handle.await.unwrap();
        assert!(
            res.is_none(),
            "stale in-flight fetch must never publish after logout"
        );
        assert_eq!(rt.managed_github_tokens.cached_entry_count(), 0);
    }
}
