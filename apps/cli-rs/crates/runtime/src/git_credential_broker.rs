//! Loopback GitHub credential broker matching TS `apps/cli/src/lib/git-credential-broker.ts`
//! and `apps/cli/src/lib/github-token-manager.ts`.
//!
//! Serves `/health`, `/github-token`, `/git-credential`, `/github-token/reject`,
//! `/git-credential/reject`, and `/pull-request/report` on `127.0.0.1:0` with
//! constant-time bearer authentication and host-authored context tokens.

use crate::gh_shim::{
    broker_state_file_path, broker_state_file_path_for_workspace, pinned_context_file_path,
    write_exclusive_context_file, write_private_credential_file,
};
use lody_ports::{
    BackendPort, ClockPort, GithubCredentialCandidate, MachineId, PortError, PortErrorKind, UserId,
    WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const CANDIDATE_CACHE_TTL_MS: u64 = 10 * 60_000;
pub const CANDIDATE_REPO_NOT_LINKED_TTL_MS: u64 = 5 * 60_000;
pub const CANDIDATE_FAILURE_BACKOFF_MAX_MS: u64 = 5_000;
pub const CANDIDATE_FAILURE_BACKOFF_BASE_MS: u64 = 1_000;
const CANDIDATE_EXPIRY_SAFETY_MS: u64 = 5_000;
const MAX_REQUEST_BYTES: usize = 64 * 1024;
const TOKEN_FETCH_TIMEOUT: Duration = Duration::from_secs(15);

fn random_hex_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitCredentialSessionContext {
    pub session_id: String,
    pub requester_user_id: String,
    pub machine_id: String,
    pub native_repositories: Vec<String>,
}

/// Callback interface for fetching per-command GitHub credentials (real backend or test fake).
#[async_trait::async_trait]
pub trait GithubCredentialProvider: Send + Sync {
    async fn fetch_candidate(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester_user_id: &str,
        machine_id: &str,
        source: &str,
        invalidated_personal_token: Option<&str>,
    ) -> Result<GithubCredentialCandidate, PortError>;
}

pub struct BackendCredentialProvider {
    backend: Arc<dyn BackendPort>,
}

impl BackendCredentialProvider {
    pub fn new(backend: Arc<dyn BackendPort>) -> Self {
        Self { backend }
    }
}

#[async_trait::async_trait]
impl GithubCredentialProvider for BackendCredentialProvider {
    async fn fetch_candidate(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester_user_id: &str,
        machine_id: &str,
        source: &str,
        invalidated_personal_token: Option<&str>,
    ) -> Result<GithubCredentialCandidate, PortError> {
        let backend = Arc::clone(&self.backend);
        let ws = workspace_id.clone();
        let repo = repo_full_name.to_string();
        let req = UserId(requester_user_id.to_string());
        let mid = MachineId(machine_id.to_string());
        let src = source.to_string();
        let invalidated = invalidated_personal_token.map(ToOwned::to_owned);
        tokio::time::timeout(
            TOKEN_FETCH_TIMEOUT,
            tokio::task::spawn_blocking(move || {
                backend.control_plane().issue_github_credential_candidate(
                    &ws,
                    &repo,
                    &req,
                    &mid,
                    &src,
                    invalidated.as_deref(),
                )
            }),
        )
        .await
        .map_err(|_| PortError::new(PortErrorKind::Timeout, "timeout"))?
        .map_err(|_| PortError::new(PortErrorKind::Internal, "credential_task_failed"))?
    }
}

/// Optional callback invoked when the managed `gh` shim reports a newly created PR URL.
pub type PullRequestReportCallback =
    Arc<dyn Fn(GitCredentialSessionContext, String) -> PullRequestReportResult + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestReportResult {
    pub linked: bool,
    pub reason: Option<String>,
    pub session_id: Option<String>,
    pub url: Option<String>,
}

#[derive(Clone)]
enum CachedCandidate {
    Available {
        token: String,
        token_source: String,
        expires_at_ms: u64,
    },
    RepoNotLinked {
        expires_at_ms: u64,
    },
    Unavailable {
        reason: Option<String>,
        expires_at_ms: u64,
    },
    Failed {
        code: String,
        failures: u32,
        expires_at_ms: u64,
    },
}

struct TokenCacheInner {
    generation: u64,
    entries: BTreeMap<(String, String, String, String), CachedCandidate>,
    /// Rejected personal token remembered per requester until a newer one is minted.
    invalidated_personal: BTreeMap<String, String>,
}

/// Generation-fenced per-command GitHub credential cache matching TS `GitHubTokenManager`.
pub struct GitHubTokenCache {
    clock: Arc<dyn ClockPort>,
    inner: Mutex<TokenCacheInner>,
}

impl GitHubTokenCache {
    pub fn new(clock: Arc<dyn ClockPort>) -> Self {
        Self {
            clock,
            inner: Mutex::new(TokenCacheInner {
                generation: 0,
                entries: BTreeMap::new(),
                invalidated_personal: BTreeMap::new(),
            }),
        }
    }

    fn cache_key(
        repo: &str,
        requester: &str,
        machine_id: &str,
        source: &str,
    ) -> (String, String, String, String) {
        (
            repo.to_ascii_lowercase(),
            requester.to_string(),
            machine_id.to_string(),
            source.to_string(),
        )
    }

    pub fn invalidate(
        &self,
        repo_full_name: &str,
        requester_user_id: Option<&str>,
        invalidated_token: Option<&str>,
    ) {
        let invalidated_token = invalidated_token.filter(|token| !token.is_empty());
        let repo_lower = repo_full_name.to_ascii_lowercase();
        let mut guard = self.inner.lock();
        let mut changed = false;
        let keys: Vec<(String, String, String, String)> = guard
            .entries
            .keys()
            .filter(|(repo, req, _, source)| {
                let repo_matches =
                    *repo == repo_lower && requester_user_id.is_none_or(|target| req == target);
                // A personal token is user-scoped: an explicit rejection also evicts
                // the exact same token cached under other repos for that requester.
                let cross_repo_personal = invalidated_token.is_some()
                    && source == "personal"
                    && requester_user_id.is_some_and(|target| req == target);
                repo_matches || cross_repo_personal
            })
            .cloned()
            .collect();
        for key in keys {
            let Some(entry) = guard.entries.get(&key) else {
                continue;
            };
            let matched_personal = match entry {
                CachedCandidate::Available { token, .. } => {
                    if invalidated_token.is_some_and(|rejected| token != rejected) {
                        continue;
                    }
                    (key.3 == "personal").then(|| token.clone())
                }
                _ if invalidated_token.is_some() => continue,
                _ => None,
            };
            guard.entries.remove(&key);
            changed = true;
            // Only tokens evicted from a cached `personal` entry are remembered, so
            // local machine PATs or App tokens from `git credential erase` are never sent to cloud.
            if let Some(token) = matched_personal {
                guard.invalidated_personal.insert(key.1, token);
            }
        }
        if changed {
            guard.generation = guard.generation.wrapping_add(1);
        }
    }

    pub async fn get_candidate(
        &self,
        provider: &dyn GithubCredentialProvider,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        ctx: &GitCredentialSessionContext,
        source: &str,
        invalidated_personal_token: Option<&str>,
    ) -> Result<Option<(String, String)>, (String, Option<String>)> {
        let key = Self::cache_key(
            repo_full_name,
            &ctx.requester_user_id,
            &ctx.machine_id,
            source,
        );
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (generation, previous_failures, rejected) = {
            let mut guard = self.inner.lock();
            let rejected: Option<String> = if source == "personal" {
                invalidated_personal_token
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        guard
                            .invalidated_personal
                            .get(&ctx.requester_user_id)
                            .cloned()
                    })
            } else {
                invalidated_personal_token.map(ToOwned::to_owned)
            };
            if let Some(entry) = guard.entries.get(&key) {
                match entry {
                    CachedCandidate::Available {
                        token,
                        token_source,
                        expires_at_ms,
                    } if now_ms < *expires_at_ms && rejected.as_deref() != Some(token.as_str()) => {
                        return Ok(Some((token.clone(), token_source.clone())));
                    }
                    CachedCandidate::RepoNotLinked { expires_at_ms } if now_ms < *expires_at_ms => {
                        return Ok(None);
                    }
                    CachedCandidate::Unavailable {
                        reason,
                        expires_at_ms,
                    } if now_ms < *expires_at_ms => {
                        return Err(("unavailable".to_string(), reason.clone()));
                    }
                    CachedCandidate::Failed {
                        code,
                        expires_at_ms,
                        ..
                    } if now_ms < *expires_at_ms => {
                        return Err((code.clone(), None));
                    }
                    _ => {}
                }
            }
            let prev = match guard.entries.get(&key) {
                Some(CachedCandidate::Failed { failures, .. }) => *failures,
                _ => 0,
            };
            guard.entries.remove(&key);
            (guard.generation, prev, rejected)
        };

        let fetched = provider
            .fetch_candidate(
                workspace_id,
                repo_full_name,
                &ctx.requester_user_id,
                &ctx.machine_id,
                source,
                rejected.as_deref(),
            )
            .await;

        let now_after = self.clock.now_epoch_ms().as_u64();
        let mut guard = self.inner.lock();
        let same_gen = guard.generation == generation;
        match fetched {
            Ok(GithubCredentialCandidate::Available {
                token,
                token_source,
                expires_at_ms,
            }) => {
                if source == "personal" && rejected.as_deref() == Some(token.as_str()) {
                    return Err(("token_generation_failed".to_string(), None));
                }
                let default_exp = now_after.saturating_add(CANDIDATE_CACHE_TTL_MS);
                let exp = expires_at_ms
                    .map(|e| {
                        e.saturating_sub(CANDIDATE_EXPIRY_SAFETY_MS)
                            .min(default_exp)
                    })
                    .unwrap_or(default_exp);
                if same_gen && exp > now_after {
                    guard.entries.insert(
                        key,
                        CachedCandidate::Available {
                            token: token.clone(),
                            token_source: token_source.clone(),
                            expires_at_ms: exp,
                        },
                    );
                    if source == "personal"
                        && rejected.is_some()
                        && guard.invalidated_personal.get(&ctx.requester_user_id)
                            == rejected.as_ref()
                    {
                        guard.invalidated_personal.remove(&ctx.requester_user_id);
                    }
                }
                Ok(Some((token, token_source)))
            }
            Ok(GithubCredentialCandidate::RepoNotLinked) => {
                if same_gen {
                    guard.entries.insert(
                        key,
                        CachedCandidate::RepoNotLinked {
                            expires_at_ms: now_after
                                .saturating_add(CANDIDATE_REPO_NOT_LINKED_TTL_MS),
                        },
                    );
                }
                Ok(None)
            }
            Ok(GithubCredentialCandidate::Unavailable { reason }) => {
                if same_gen {
                    guard.entries.insert(
                        key,
                        CachedCandidate::Unavailable {
                            reason: Some(reason.clone()),
                            expires_at_ms: now_after
                                .saturating_add(CANDIDATE_FAILURE_BACKOFF_MAX_MS),
                        },
                    );
                }
                Err(("unavailable".to_string(), Some(reason)))
            }
            Err(err) => {
                let code = match err.kind {
                    PortErrorKind::Unauthorized => "unauthorized",
                    PortErrorKind::Forbidden => "repo_not_authorized",
                    PortErrorKind::NotFound => "installation_not_found",
                    PortErrorKind::CapabilityUnavailable => "unavailable",
                    PortErrorKind::Timeout => "timeout",
                    _ => "token_generation_failed",
                }
                .to_string();
                if same_gen && err.kind != PortErrorKind::Unauthorized {
                    let backoff = if code == "token_generation_failed" || code == "timeout" {
                        let mult = 1u64
                            .checked_shl(previous_failures.min(10))
                            .unwrap_or(u64::MAX);
                        CANDIDATE_FAILURE_BACKOFF_BASE_MS
                            .saturating_mul(mult)
                            .min(CANDIDATE_FAILURE_BACKOFF_MAX_MS)
                    } else {
                        CANDIDATE_FAILURE_BACKOFF_MAX_MS
                    };
                    guard.entries.insert(
                        key,
                        CachedCandidate::Failed {
                            code: code.clone(),
                            failures: previous_failures.saturating_add(1),
                            expires_at_ms: now_after.saturating_add(backoff),
                        },
                    );
                }
                Err((code, None))
            }
        }
    }
}

/// Active broker lease owned by one agent runtime. Revoking or dropping removes the
/// context entry and deletes its pinned JSON file immediately.
pub struct GitCredentialLease {
    pub context: GitCredentialSessionContext,
    pub context_token: String,
    pub context_file_path: PathBuf,
    pub state_file_path: PathBuf,
    pub broker_url: String,
    pub broker_token: String,
    pub allow_local_auth: bool,
    contexts: Arc<Mutex<BTreeMap<String, GitCredentialSessionContext>>>,
    revoked: AtomicBool,
}

impl GitCredentialLease {
    pub fn is_active(&self) -> bool {
        !self.revoked.load(Ordering::SeqCst)
            && self.contexts.lock().contains_key(&self.context_token)
    }

    pub fn revoke(&self) {
        if self.revoked.swap(true, Ordering::SeqCst) {
            return;
        }
        self.contexts.lock().remove(&self.context_token);
        drop(fs::remove_file(&self.context_file_path));
    }
}

impl Drop for GitCredentialLease {
    fn drop(&mut self) {
        self.revoke();
    }
}

/// Reason a warm agent's bound GitHub/session credentials can no longer be reused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialValidationError {
    ContextInvalid,
    ContextReleased,
    OwnerChanged,
}

impl CredentialValidationError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ContextInvalid => "github_runtime_context_invalid",
            Self::ContextReleased => "github_runtime_context_released",
            Self::OwnerChanged => "github_owner_changed",
        }
    }
}

/// Validates a warm agent's lease and/or bound owner identity against the current
/// session owner, session ID, and machine ID.
pub fn validate_warm_credentials(
    bound_owner_user_id: Option<&str>,
    lease: Option<&GitCredentialLease>,
    expected_session_id: &str,
    expected_machine_id: &str,
    current_owner_user_id: Option<&str>,
) -> Result<(), CredentialValidationError> {
    if let Some(l) = lease {
        if !l.is_active() {
            return Err(CredentialValidationError::ContextReleased);
        }
        if l.context.session_id != expected_session_id
            || l.context.machine_id != expected_machine_id
        {
            return Err(CredentialValidationError::ContextInvalid);
        }
        if current_owner_user_id.map(str::trim) != Some(l.context.requester_user_id.trim()) {
            return Err(CredentialValidationError::OwnerChanged);
        }
        return Ok(());
    }
    if let Some(bound) = bound_owner_user_id
        && current_owner_user_id.map(str::trim) != Some(bound.trim())
    {
        return Err(CredentialValidationError::OwnerChanged);
    }
    Ok(())
}

struct BrokerServerState {
    bearer_token: String,
    workspace_id: WorkspaceId,
    provider: Arc<dyn GithubCredentialProvider>,
    cache: Arc<GitHubTokenCache>,
    contexts: Arc<Mutex<BTreeMap<String, GitCredentialSessionContext>>>,
    report_pr: Option<PullRequestReportCallback>,
}

/// Per-workspace loopback GitHub credential broker.
pub struct GitCredentialBroker {
    pub url: String,
    pub port: u16,
    pub token: String,
    pub state_file_path: PathBuf,
    legacy_state_file_path: PathBuf,
    owner_user_id: Option<String>,
    contexts: Arc<Mutex<BTreeMap<String, GitCredentialSessionContext>>>,
    cancel: CancellationToken,
}

impl GitCredentialBroker {
    pub async fn start(
        data_dir: &Path,
        workspace_id: WorkspaceId,
        owner_user_id: Option<String>,
        provider: Arc<dyn GithubCredentialProvider>,
        clock: Arc<dyn ClockPort>,
        report_pr: Option<PullRequestReportCallback>,
    ) -> Result<Self, std::io::Error> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let url = format!("http://127.0.0.1:{port}");
        let token = random_hex_token();
        let state_file_path = broker_state_file_path_for_workspace(data_dir, &workspace_id.0);
        let legacy_state_file_path = broker_state_file_path(data_dir);
        let body = json!({
            "url": url,
            "port": port,
            "token": token,
        })
        .to_string();
        write_private_credential_file(&legacy_state_file_path, &body)?;
        write_private_credential_file(&state_file_path, &body)?;

        let contexts = Arc::new(Mutex::new(BTreeMap::new()));
        let cancel = CancellationToken::new();
        let state = Arc::new(BrokerServerState {
            bearer_token: token.clone(),
            workspace_id,
            provider,
            cache: Arc::new(GitHubTokenCache::new(clock)),
            contexts: Arc::clone(&contexts),
            report_pr,
        });

        let task_cancel = cancel.clone();
        lody_task_scope::spawn_named("runtime.git_credential_broker", async move {
            loop {
                tokio::select! {
                    _ = task_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else {
                            continue;
                        };
                        let st = Arc::clone(&state);
                        lody_task_scope::spawn_named("runtime.git_credential_conn", async move {
                            drop(handle_connection(stream, st).await);
                        });
                    }
                }
            }
        });

        Ok(Self {
            url,
            port,
            token,
            state_file_path,
            legacy_state_file_path,
            owner_user_id,
            contexts,
            cancel,
        })
    }

    /// Acquires a pinned per-runtime lease. Never grants `allow_local_auth` unless
    /// `requester_user_id` is explicitly known and equals the broker's `owner_user_id`.
    pub fn acquire_context(
        &self,
        context: GitCredentialSessionContext,
    ) -> Result<GitCredentialLease, std::io::Error> {
        let context_token = random_hex_token();
        let allow_local_auth = self
            .owner_user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|owner| owner == context.requester_user_id.trim());
        let file = pinned_context_file_path(&self.state_file_path, &context_token);
        let payload = json!({
            "version": 1,
            "contextToken": context_token,
            "allowLocalAuth": allow_local_auth,
            "nativeRepositories": context.native_repositories,
        })
        .to_string();
        write_exclusive_context_file(&file, &payload)?;
        self.contexts
            .lock()
            .insert(context_token.clone(), context.clone());
        Ok(GitCredentialLease {
            context,
            context_token,
            context_file_path: file,
            state_file_path: self.state_file_path.clone(),
            broker_url: self.url.clone(),
            broker_token: self.token.clone(),
            allow_local_auth,
            contexts: Arc::clone(&self.contexts),
            revoked: AtomicBool::new(false),
        })
    }

    pub fn shutdown(&self) {
        self.cancel.cancel();
        let tokens: Vec<String> = self.contexts.lock().keys().cloned().collect();
        self.contexts.lock().clear();
        for tok in tokens {
            drop(fs::remove_file(pinned_context_file_path(
                &self.state_file_path,
                &tok,
            )));
        }
        drop(fs::remove_file(&self.state_file_path));
        // Only remove the shared legacy broker.json when it still points to this broker.
        if let Ok(raw) = fs::read_to_string(&self.legacy_state_file_path)
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            && parsed.get("token").and_then(Value::as_str) == Some(self.token.as_str())
        {
            drop(fs::remove_file(&self.legacy_state_file_path));
        }
    }
}

/// Manages one lazily started loopback credential broker per workspace.
/// Starts are serialized per workspace so concurrent sessions never create
/// competing brokers or delete the winning broker's state file.
#[derive(Default)]
pub struct WorkspaceBrokerRegistry {
    brokers: Mutex<BTreeMap<String, Arc<GitCredentialBroker>>>,
    start_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    #[cfg(test)]
    start_count: std::sync::atomic::AtomicUsize,
}

impl WorkspaceBrokerRegistry {
    pub async fn get_or_start(
        &self,
        data_dir: &Path,
        workspace_id: &WorkspaceId,
        owner_user_id: Option<String>,
        provider: Arc<dyn GithubCredentialProvider>,
        clock: Arc<dyn ClockPort>,
        report_pr: Option<PullRequestReportCallback>,
    ) -> Result<Arc<GitCredentialBroker>, std::io::Error> {
        let start_lock = {
            let mut locks = self.start_locks.lock();
            Arc::clone(
                locks
                    .entry(workspace_id.0.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
            )
        };
        let _guard = start_lock.lock().await;
        let existing = self.brokers.lock().get(&workspace_id.0).cloned();
        if let Some(existing) = existing {
            if existing.owner_user_id == owner_user_id {
                return Ok(existing);
            }
            self.brokers.lock().remove(&workspace_id.0);
            existing.shutdown();
        }
        #[cfg(test)]
        self.start_count.fetch_add(1, Ordering::SeqCst);
        let started = Arc::new(
            GitCredentialBroker::start(
                data_dir,
                workspace_id.clone(),
                owner_user_id,
                provider,
                clock,
                report_pr,
            )
            .await?,
        );
        self.brokers
            .lock()
            .insert(workspace_id.0.clone(), Arc::clone(&started));
        Ok(started)
    }

    /// Tears down the cached broker for `workspace_id` when the daemon's active
    /// account no longer matches the broker's fixed `owner_user_id` (e.g. logout
    /// or in-process account switch).
    pub fn evict_if_owner_mismatch(&self, workspace_id: &WorkspaceId, current_owner: Option<&str>) {
        let stale = {
            let mut brokers = self.brokers.lock();
            let mismatch = brokers
                .get(&workspace_id.0)
                .is_some_and(|b| b.owner_user_id.as_deref() != current_owner);
            if mismatch {
                brokers.remove(&workspace_id.0)
            } else {
                None
            }
        };
        if let Some(broker) = stale {
            broker.shutdown();
        }
    }

    pub fn shutdown_all(&self) {
        let brokers: Vec<Arc<GitCredentialBroker>> =
            self.brokers.lock().values().cloned().collect();
        self.brokers.lock().clear();
        self.start_locks.lock().clear();
        for broker in brokers {
            broker.shutdown();
        }
    }
}

async fn write_json_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &Value,
) -> std::io::Result<()> {
    let payload = body.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(payload.as_bytes()).await?;
    stream.flush().await
}

async fn read_http_request(
    stream: &mut TcpStream,
) -> Option<(String, String, Option<String>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > MAX_REQUEST_BYTES {
            return None;
        }
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };
    let head = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = head.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut auth = None;
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            if key.eq_ignore_ascii_case("authorization") {
                auth = Some(v.trim().to_string());
            } else if key.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok()?;
                if content_length > MAX_REQUEST_BYTES {
                    return None;
                }
            }
        }
    }
    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
        if body.len() > MAX_REQUEST_BYTES {
            return None;
        }
    }
    body.truncate(content_length);
    Some((method, path, auth, body))
}

fn is_context_current(
    state: &BrokerServerState,
    token: &str,
    expected: &GitCredentialSessionContext,
) -> bool {
    state.contexts.lock().get(token).is_some_and(|cur| {
        cur.session_id == expected.session_id
            && cur.requester_user_id == expected.requester_user_id
            && cur.machine_id == expected.machine_id
    })
}

async fn handle_connection(
    mut stream: TcpStream,
    state: Arc<BrokerServerState>,
) -> std::io::Result<()> {
    let Some((method, path, auth, raw_body)) = read_http_request(&mut stream).await else {
        return write_json_response(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "error": "bad_request" }),
        )
        .await;
    };

    let is_health = method == "GET" && path == "/health";
    let is_valid_post = method == "POST"
        && matches!(
            path.as_str(),
            "/git-credential"
                | "/github-token"
                | "/git-credential/reject"
                | "/github-token/reject"
                | "/pull-request/report"
        );
    if !is_health && !is_valid_post {
        return write_json_response(
            &mut stream,
            404,
            "Not Found",
            &json!({ "error": "not_found" }),
        )
        .await;
    }

    let expected_auth = format!("Bearer {}", state.bearer_token);
    let supplied_auth = auth.unwrap_or_default();
    if !constant_time_eq(supplied_auth.as_bytes(), expected_auth.as_bytes()) {
        return write_json_response(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "unauthorized", "message": "Invalid or missing authorization token." }),
        )
        .await;
    }

    if is_health {
        return write_json_response(&mut stream, 200, "OK", &json!({ "status": "ok" })).await;
    }

    let obj: Value = serde_json::from_slice(&raw_body).unwrap_or(Value::Null);
    if path == "/pull-request/report" {
        let ctx_token = obj.get("contextToken").and_then(Value::as_str);
        let ctx = ctx_token.and_then(|t| state.contexts.lock().get(t).cloned());
        let url = obj
            .get("url")
            .and_then(Value::as_str)
            .map(|u| u.chars().take(2048).collect::<String>());
        let resp = match (&state.report_pr, ctx, url) {
            (None, _, _) => json!({ "linked": false, "reason": "unavailable" }),
            (Some(_), None, _) => json!({ "linked": false, "reason": "invalid_context" }),
            (Some(_), Some(_), None) => json!({ "linked": false, "reason": "bad_request" }),
            (Some(cb), Some(c), Some(u)) => {
                let res = cb(c, u);
                if res.linked {
                    json!({ "linked": true, "sessionId": res.session_id, "url": res.url })
                } else {
                    json!({ "linked": false, "reason": res.reason })
                }
            }
        };
        return write_json_response(&mut stream, 200, "OK", &resp).await;
    }

    let Some(repo_full_name) = obj.get("repoFullName").and_then(Value::as_str) else {
        return write_json_response(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "error": "bad_request", "message": "Missing required field: repoFullName." }),
        )
        .await;
    };
    let Some(ctx_token) = obj.get("contextToken").and_then(Value::as_str) else {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "invalid_context", "message": "Invalid or expired GitHub credential context." }),
        )
        .await;
    };
    let Some(ctx) = state.contexts.lock().get(ctx_token).cloned() else {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "invalid_context", "message": "Invalid or expired GitHub credential context." }),
        )
        .await;
    };

    if path == "/git-credential/reject" || path == "/github-token/reject" {
        let invalidated_token = obj
            .get("invalidatedToken")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .or_else(|| {
                obj.get("invalidatedPersonalToken")
                    .and_then(Value::as_str)
                    .filter(|token| !token.is_empty())
            });
        state.cache.invalidate(
            repo_full_name,
            Some(&ctx.requester_user_id),
            invalidated_token,
        );
        return write_json_response(&mut stream, 200, "OK", &json!({ "ok": true })).await;
    }

    let source = obj.get("source").and_then(Value::as_str);
    if let Some(src) = source
        && src != "personal"
        && src != "app"
    {
        return write_json_response(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "error": "invalid_source" }),
        )
        .await;
    }

    let target_source = source.unwrap_or("app");
    let invalidated = obj.get("invalidatedPersonalToken").and_then(Value::as_str);
    let res = state
        .cache
        .get_candidate(
            state.provider.as_ref(),
            &state.workspace_id,
            repo_full_name,
            &ctx,
            target_source,
            invalidated,
        )
        .await;

    if !is_context_current(&state, ctx_token, &ctx) {
        return write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "invalid_context", "message": "GitHub requester changed during credential resolution." }),
        )
        .await;
    }

    match (source, res) {
        (Some(_), Ok(Some((token, token_source)))) => {
            write_json_response(
                &mut stream,
                200,
                "OK",
                &json!({ "available": true, "token": token, "tokenSource": token_source }),
            )
            .await
        }
        (Some(_), Ok(None)) => {
            write_json_response(&mut stream, 200, "OK", &json!({ "available": false })).await
        }
        (Some(_), Err((code, reason))) if code == "unavailable" => {
            let mut body = json!({ "available": false });
            if let Some(r) = reason
                && let Some(m) = body.as_object_mut()
            {
                m.insert("reason".to_string(), Value::String(r));
            }
            write_json_response(&mut stream, 200, "OK", &body).await
        }
        (Some(_), Err((code, _))) => {
            let status = if code == "timeout" { 502 } else { 403 };
            let reason = if status == 502 {
                "Bad Gateway"
            } else {
                "Forbidden"
            };
            write_json_response(&mut stream, status, reason, &json!({ "error": code })).await
        }
        (None, Ok(Some((token, _)))) => {
            let body = if path == "/github-token" {
                json!({ "token": token })
            } else {
                json!({ "username": "x-access-token", "password": token })
            };
            write_json_response(&mut stream, 200, "OK", &body).await
        }
        (None, Ok(None)) => {
            write_json_response(
                &mut stream,
                404,
                "Not Found",
                &json!({ "error": "no_token" }),
            )
            .await
        }
        (None, Err((code, _))) => {
            let status = if code == "timeout" { 502 } else { 403 };
            let reason = if status == 502 {
                "Bad Gateway"
            } else {
                "Forbidden"
            };
            write_json_response(&mut stream, status, reason, &json!({ "error": code })).await
        }
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::gh_shim::{ensure_gh_shim_and_git_transport, resolve_executable_in_path};
    use lody_ports::VirtualClock;
    use std::sync::atomic::AtomicUsize;

    struct FakeProvider {
        calls: AtomicUsize,
        token: Mutex<String>,
        mode: Mutex<String>,
    }

    #[async_trait::async_trait]
    impl GithubCredentialProvider for FakeProvider {
        async fn fetch_candidate(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &str,
            _: &str,
            source: &str,
            _: Option<&str>,
        ) -> Result<GithubCredentialCandidate, PortError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let mode = self.mode.lock().clone();
            match mode.as_str() {
                "unlinked" => Ok(GithubCredentialCandidate::RepoNotLinked),
                "unavailable" => Ok(GithubCredentialCandidate::Unavailable {
                    reason: "personal_auth_missing".to_string(),
                }),
                _ => Ok(GithubCredentialCandidate::Available {
                    token: self.token.lock().clone(),
                    token_source: source.to_string(),
                    expires_at_ms: None,
                }),
            }
        }
    }

    struct RecordingProvider {
        calls: AtomicUsize,
        token: Mutex<String>,
        invalidated: Mutex<Vec<Option<String>>>,
    }

    #[async_trait::async_trait]
    impl GithubCredentialProvider for RecordingProvider {
        async fn fetch_candidate(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &str,
            _: &str,
            source: &str,
            invalidated_personal_token: Option<&str>,
        ) -> Result<GithubCredentialCandidate, PortError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.invalidated
                .lock()
                .push(invalidated_personal_token.map(ToOwned::to_owned));
            Ok(GithubCredentialCandidate::Available {
                token: self.token.lock().clone(),
                token_source: source.to_string(),
                expires_at_ms: None,
            })
        }
    }

    #[tokio::test]
    async fn broker_enforces_bearer_context_permissions_and_pr_report() {
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_000));
        let provider = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_ghp_tok_1".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let reported = Arc::new(Mutex::new(Vec::new()));
        let reported_cb = Arc::clone(&reported);
        let broker = GitCredentialBroker::start(
            tmp.path(),
            WorkspaceId("ws_test".to_string()),
            Some("user_owner".to_string()),
            provider.clone(),
            clock,
            Some(Arc::new(move |ctx, url| {
                reported_cb
                    .lock()
                    .push((ctx.session_id.clone(), url.clone()));
                PullRequestReportResult {
                    linked: true,
                    reason: None,
                    session_id: Some(ctx.session_id),
                    url: Some(url),
                }
            })),
        )
        .await
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&broker.state_file_path)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        let lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_1".to_string(),
                requester_user_id: "user_owner".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        assert!(lease.allow_local_auth);
        assert!(lease.context_file_path.exists());

        let non_owner_lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_2".to_string(),
                requester_user_id: "user_other".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        assert!(!non_owner_lease.allow_local_auth);

        let client = reqwest::Client::new();
        // Wrong bearer token -> 401.
        let r_unauth = client
            .get(format!("{}/health", broker.url))
            .bearer_auth("wrong")
            .send()
            .await
            .unwrap();
        assert_eq!(r_unauth.status().as_u16(), 401);

        // Missing/unknown context -> 403 invalid_context.
        let r_no_ctx = client
            .post(format!("{}/github-token", broker.url))
            .bearer_auth(&broker.token)
            .json(&json!({ "repoFullName": "org/repo", "contextToken": "bad", "source": "app" }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_no_ctx.status().as_u16(), 403);

        // Valid owner context -> 200 with synthetic token.
        let r_ok = client
            .post(format!("{}/github-token", broker.url))
            .bearer_auth(&broker.token)
            .json(&json!({
                "repoFullName": "org/repo",
                "contextToken": lease.context_token,
                "source": "app"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_ok.status().as_u16(), 200);
        let body: Value = r_ok.json().await.unwrap();
        assert_eq!(body["available"], true);
        assert_eq!(body["token"], "synth_ghp_tok_1");
        assert_eq!(body["tokenSource"], "app");

        // PR report links URL to context's session.
        let r_pr = client
            .post(format!("{}/pull-request/report", broker.url))
            .bearer_auth(&broker.token)
            .json(&json!({
                "contextToken": lease.context_token,
                "url": "https://github.com/org/repo/pull/7"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_pr.status().as_u16(), 200);
        assert_eq!(
            reported.lock().as_slice(),
            &[(
                "sess_1".to_string(),
                "https://github.com/org/repo/pull/7".to_string()
            )]
        );

        // Revoking removes context file and subsequent calls fail 403.
        let ctx_path = lease.context_file_path.clone();
        lease.revoke();
        assert!(!ctx_path.exists());
        let r_revoked = client
            .post(format!("{}/github-token", broker.url))
            .bearer_auth(&broker.token)
            .json(&json!({
                "repoFullName": "org/repo",
                "contextToken": lease.context_token,
                "source": "app"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_revoked.status().as_u16(), 403);

        let state_path = broker.state_file_path.clone();
        broker.shutdown();
        assert!(!state_path.exists());
    }

    #[tokio::test]
    async fn token_cache_respects_ttl_invalidation_and_repo_not_linked() {
        let clock = Arc::new(VirtualClock::new(10_000));
        let cache = GitHubTokenCache::new(Arc::clone(&clock) as _);
        let provider = FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("tok_v1".to_string()),
            mode: Mutex::new("ok".to_string()),
        };
        let ws = WorkspaceId("ws1".to_string());
        let ctx = GitCredentialSessionContext {
            session_id: "s1".to_string(),
            requester_user_id: "u1".to_string(),
            machine_id: "m1".to_string(),
            native_repositories: vec![],
        };

        let first = cache
            .get_candidate(&provider, &ws, "Org/Repo", &ctx, "app", None)
            .await
            .unwrap();
        assert_eq!(first, Some(("tok_v1".to_string(), "app".to_string())));
        let second = cache
            .get_candidate(&provider, &ws, "org/repo", &ctx, "app", None)
            .await
            .unwrap();
        assert_eq!(second, Some(("tok_v1".to_string(), "app".to_string())));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 1);

        // Invalidation clears cached entry immediately.
        *provider.token.lock() = "tok_v2".to_string();
        cache.invalidate("org/repo", Some("u1"), None);
        let third = cache
            .get_candidate(&provider, &ws, "org/repo", &ctx, "app", None)
            .await
            .unwrap();
        assert_eq!(third, Some(("tok_v2".to_string(), "app".to_string())));
        assert_eq!(provider.calls.load(Ordering::SeqCst), 2);

        // Unlinked repo is cached for 5 minutes.
        cache.invalidate("other/repo", None, None);
        *provider.mode.lock() = "unlinked".to_string();
        assert_eq!(
            cache
                .get_candidate(&provider, &ws, "other/repo", &ctx, "app", None)
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            cache
                .get_candidate(&provider, &ws, "other/repo", &ctx, "app", None)
                .await
                .unwrap(),
            None
        );
        assert_eq!(provider.calls.load(Ordering::SeqCst), 3);
        clock.advance_ms(CANDIDATE_REPO_NOT_LINKED_TTL_MS);
        *provider.mode.lock() = "ok".to_string();
        assert_eq!(
            cache
                .get_candidate(&provider, &ws, "other/repo", &ctx, "app", None)
                .await
                .unwrap(),
            Some(("tok_v2".to_string(), "app".to_string()))
        );
    }

    #[tokio::test]
    async fn rejected_personal_candidate_is_evicted_and_forwarded_on_next_fetch() {
        let clock = Arc::new(VirtualClock::new(10_000));
        let cache = GitHubTokenCache::new(Arc::clone(&clock) as _);
        let provider = RecordingProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("personal_old".to_string()),
            invalidated: Mutex::new(Vec::new()),
        };
        let ws = WorkspaceId("ws_reject_token".to_string());
        let ctx = GitCredentialSessionContext {
            session_id: "s1".to_string(),
            requester_user_id: "u1".to_string(),
            machine_id: "m1".to_string(),
            native_repositories: vec![],
        };
        let other_ctx = GitCredentialSessionContext {
            requester_user_id: "u2".to_string(),
            ..ctx.clone()
        };
        macro_rules! check {
            ($repo:expr, $ctx:expr, $source:expr, $token:expr) => {
                assert_eq!(
                    cache
                        .get_candidate(&provider, &ws, $repo, &$ctx, $source, None)
                        .await
                        .unwrap(),
                    Some(($token.to_string(), $source.to_string()))
                );
            };
        }
        check!("org/repo", ctx, "personal", "personal_old");
        check!("org/other", ctx, "personal", "personal_old");
        check!("org/repo", other_ctx, "personal", "personal_old");
        *provider.token.lock() = "app_token".to_string();
        check!("org/repo", ctx, "app", "app_token");
        *provider.token.lock() = "personal_new".to_string();
        check!("org/newer", ctx, "personal", "personal_new");
        *provider.token.lock() = "personal_fresh".to_string();
        cache.invalidate("org/repo", Some("u1"), Some("personal_old"));
        for repo in ["org/repo", "org/other"] {
            check!(repo, ctx, "personal", "personal_fresh");
        }
        // A newer token, another user, and an app token stay cached.
        check!("org/newer", ctx, "personal", "personal_new");
        check!("org/repo", other_ctx, "personal", "personal_old");
        check!("org/repo", ctx, "app", "app_token");
        // The fresh token clears the remembered rejection and is reused from cache.
        check!("org/repo", ctx, "personal", "personal_fresh");
        assert_eq!(provider.calls.load(Ordering::SeqCst), 7);
        assert_eq!(
            provider.invalidated.lock().as_slice(),
            &[
                None,
                None,
                None,
                None,
                None,
                Some("personal_old".to_string()),
                None,
            ]
        );
        // Rejecting an uncached local PAT, App token, or empty string must never forward to cloud.
        cache.invalidate("org/repo", Some("u1"), Some("app_token"));
        cache.invalidate("org/unseen", Some("u1"), Some("synth_local_pat_secret"));
        cache.invalidate("org/unseen", Some("u1"), Some(""));
        check!("org/unseen", ctx, "personal", "personal_fresh");
        assert_eq!(provider.invalidated.lock().last(), Some(&None));
    }

    #[tokio::test]
    async fn broker_reject_route_forwards_invalidated_personal_token() {
        let tmp = tempfile::tempdir().unwrap();
        let provider = Arc::new(RecordingProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_old".to_string()),
            invalidated: Mutex::new(Vec::new()),
        });
        let broker = GitCredentialBroker::start(
            tmp.path(),
            WorkspaceId("ws_reject_route".to_string()),
            Some("user_owner".to_string()),
            provider.clone(),
            Arc::new(VirtualClock::new(1_000)),
            None,
        )
        .await
        .unwrap();
        let lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_reject_route".to_string(),
                requester_user_id: "user_owner".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        let client = reqwest::Client::new();
        let url = |path: &str| format!("{}{path}", broker.url);
        let body = json!({
            "repoFullName": "org/repo",
            "contextToken": lease.context_token,
            "source": "personal"
        });
        let first = client
            .post(url("/github-token"))
            .bearer_auth(&broker.token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(first.json::<Value>().await.unwrap()["token"], "synth_old");
        *provider.token.lock() = "synth_new".to_string();
        let rejected = client
            .post(url("/github-token/reject"))
            .bearer_auth(&broker.token)
            .json(&json!({
                "repoFullName": "org/repo",
                "contextToken": lease.context_token,
                "source": "personal",
                "invalidatedToken": "synth_old"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status().as_u16(), 200);
        let second = client
            .post(url("/github-token"))
            .bearer_auth(&broker.token)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(second.json::<Value>().await.unwrap()["token"], "synth_new");
        // An uncached local PAT rejected via /git-credential/reject must never reach cloud.
        let local_reject = client
            .post(url("/git-credential/reject"))
            .bearer_auth(&broker.token)
            .json(&json!({
                "repoFullName": "org/other",
                "contextToken": lease.context_token,
                "invalidatedToken": "synth_local_pat_secret"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(local_reject.status().as_u16(), 200);
        let other = client
            .post(url("/github-token"))
            .bearer_auth(&broker.token)
            .json(&json!({
                "repoFullName": "org/other",
                "contextToken": lease.context_token,
                "source": "personal"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(other.json::<Value>().await.unwrap()["token"], "synth_new");
        assert_eq!(
            provider.invalidated.lock().as_slice(),
            &[None, Some("synth_old".to_string()), None]
        );
        lease.revoke();
        broker.shutdown();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn node_credential_helper_and_gh_shim_talk_to_rust_broker() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let clock = Arc::new(VirtualClock::new(1_000));
        let provider = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_shim_tok_99".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let reported = Arc::new(Mutex::new(Vec::new()));
        let reported_cb = Arc::clone(&reported);
        let broker = GitCredentialBroker::start(
            tmp.path(),
            WorkspaceId("ws_shim".to_string()),
            Some("user_owner".to_string()),
            provider,
            clock,
            Some(Arc::new(move |ctx, url| {
                reported_cb
                    .lock()
                    .push((ctx.session_id.clone(), url.clone()));
                PullRequestReportResult {
                    linked: true,
                    reason: None,
                    session_id: Some(ctx.session_id),
                    url: Some(url),
                }
            })),
        )
        .await
        .unwrap();
        let lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_shim".to_string(),
                requester_user_id: "user_owner".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();

        // Fake `gh` executable that prints a PR URL and confirms GH_TOKEN arrived.
        let fake_gh = tmp.path().join("fake-gh");
        fs::write(
            &fake_gh,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo \"gh fake\"; exit 0; fi\nif [ \"$1\" = \"pr\" ] && [ \"$2\" = \"create\" ] && [ \"$GH_TOKEN\" = \"synth_shim_tok_99\" ]; then echo \"https://github.com/org/repo/pull/42\"; exit 0; fi\nexit 1\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_gh, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let Some(real_git) =
            resolve_executable_in_path("git", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let shim_dir = ensure_gh_shim_and_git_transport(
            tmp.path(),
            &broker.state_file_path,
            &node_exe,
            Some(&fake_gh),
            Some(&real_git),
        )
        .unwrap();

        // 1. git-credential-lody.cjs get returns synthetic token.
        let helper = shim_dir.join("git-credential-lody.cjs");
        let mut child = tokio::process::Command::new(&node_exe)
            .arg(&helper)
            .arg("get")
            .env("LODY_GIT_CRED_BROKER_STATE_FILE", &broker.state_file_path)
            .env("LODY_GIT_CRED_CONTEXT_FILE", &lease.context_file_path)
            .env("LODY_GIT_CRED_CONTEXT_TOKEN", &lease.context_token)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(b"protocol=https\nhost=github.com\npath=org/repo.git\n\n")
                .await
                .unwrap();
        }
        let out = child.wait_with_output().await.unwrap();
        assert!(
            out.status.success(),
            "helper stderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("username=x-access-token"));
        assert!(stdout.contains("password=synth_shim_tok_99"));

        // 2. gh shim passes token to fake gh and reports created PR URL back to broker.
        let gh_out = tokio::process::Command::new(shim_dir.join("gh"))
            .args(["pr", "create", "-R", "org/repo"])
            .env("LODY_GIT_CRED_BROKER_STATE_FILE", &broker.state_file_path)
            .env("LODY_GIT_CRED_CONTEXT_FILE", &lease.context_file_path)
            .env("LODY_GIT_CRED_CONTEXT_TOKEN", &lease.context_token)
            .output()
            .await
            .unwrap();
        assert!(
            gh_out.status.success(),
            "gh stderr: {}",
            String::from_utf8_lossy(&gh_out.stderr)
        );
        assert!(String::from_utf8_lossy(&gh_out.stdout).contains("/pull/42"));
        assert_eq!(
            reported.lock().as_slice(),
            &[(
                "sess_shim".to_string(),
                "https://github.com/org/repo/pull/42".to_string()
            )]
        );

        lease.revoke();
        broker.shutdown();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn helper_reject_invalidates_cache_store_is_noop_and_local_http_never_leaks_token() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let real_git = resolve_executable_in_path("git", path_env.as_deref(), tmp.path(), None);
        let clock = Arc::new(VirtualClock::new(1_000));
        let provider = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_tok_old".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let broker = GitCredentialBroker::start(
            tmp.path(),
            WorkspaceId("ws_reject".to_string()),
            Some("user_owner".to_string()),
            Arc::clone(&provider) as _,
            clock,
            None,
        )
        .await
        .unwrap();
        let lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_reject".to_string(),
                requester_user_id: "user_owner".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        let shim_dir = ensure_gh_shim_and_git_transport(
            tmp.path(),
            &broker.state_file_path,
            &node_exe,
            None,
            real_git.as_deref(),
        )
        .unwrap();
        let helper = shim_dir.join("git-credential-lody.cjs");

        let run_helper = |action: &str, stdin_payload: &str| {
            let node_exe = node_exe.clone();
            let helper = helper.clone();
            let state_file = broker.state_file_path.clone();
            let ctx_file = lease.context_file_path.clone();
            let ctx_tok = lease.context_token.clone();
            let action = action.to_string();
            let payload = stdin_payload.to_string();
            async move {
                let mut child = tokio::process::Command::new(&node_exe)
                    .arg(&helper)
                    .arg(&action)
                    .env("LODY_GIT_CRED_BROKER_STATE_FILE", state_file)
                    .env("LODY_GIT_CRED_CONTEXT_FILE", ctx_file)
                    .env("LODY_GIT_CRED_CONTEXT_TOKEN", ctx_tok)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap();
                {
                    let mut stdin = child.stdin.take().unwrap();
                    stdin.write_all(payload.as_bytes()).await.unwrap();
                }
                child.wait_with_output().await.unwrap()
            }
        };

        // 1. Seed cache with old token.
        let get1 = run_helper(
            "get",
            "protocol=https\nhost=github.com\npath=org/repo.git\n\n",
        )
        .await;
        assert!(get1.status.success());
        assert!(String::from_utf8_lossy(&get1.stdout).contains("password=synth_tok_old"));

        // 2. `store` is a no-op (does not write or fail).
        let store_out = run_helper(
            "store",
            "protocol=https\nhost=github.com\npath=org/repo.git\nusername=u\npassword=synth_tok_old\n\n",
        )
        .await;
        assert!(store_out.status.success());
        assert!(store_out.stdout.is_empty());

        // 3. `reject` invalidates the cache so the next `get` fetches the new token.
        *provider.token.lock() = "synth_tok_new".to_string();
        let reject_out = run_helper(
            "reject",
            "protocol=https\nhost=github.com\npath=org/repo.git\npassword=synth_tok_old\n\n",
        )
        .await;
        assert!(reject_out.status.success());
        let get2 = run_helper(
            "get",
            "protocol=https\nhost=github.com\npath=org/repo.git\n\n",
        )
        .await;
        assert!(get2.status.success());
        let get2_stdout = String::from_utf8_lossy(&get2.stdout);
        assert!(get2_stdout.contains("password=synth_tok_new"));
        assert!(!String::from_utf8_lossy(&get2.stderr).contains("synth_tok_new"));

        // 4. Non-GitHub local HTTP remote delegates without asking broker or leaking token.
        if real_git.is_some() {
            let calls_before = provider.calls.load(Ordering::SeqCst);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                if let Ok((mut s, _)) = listener.accept().await {
                    let mut buf = [0u8; 1024];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    drop(
                        s.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await,
                    );
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    assert!(!req.contains("synth_tok_new"));
                    assert!(!req.to_ascii_lowercase().contains("authorization:"));
                }
            });
            drop(
                tokio::process::Command::new(shim_dir.join("git"))
                    .args([
                        "ls-remote",
                        &format!("http://127.0.0.1:{port}/public/repo.git"),
                    ])
                    .env("GIT_EXEC_PATH", &shim_dir)
                    .env("LODY_GIT_CRED_BROKER_STATE_FILE", &broker.state_file_path)
                    .env("LODY_GIT_CRED_CONTEXT_FILE", &lease.context_file_path)
                    .env("LODY_GIT_CRED_CONTEXT_TOKEN", &lease.context_token)
                    .output()
                    .await
                    .unwrap(),
            );
            assert_eq!(provider.calls.load(Ordering::SeqCst), calls_before);
            tokio::time::timeout(Duration::from_secs(2), server)
                .await
                .expect("fake http server finished")
                .expect("no authorization header leaked");
        }

        // 5. Non-owner context file keeps mode 0o600 and allowLocalAuth=false.
        let non_owner = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_other".to_string(),
                requester_user_id: "user_other".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        let raw_ctx = fs::read_to_string(&non_owner.context_file_path).unwrap();
        let parsed_ctx: Value = serde_json::from_str(&raw_ctx).unwrap();
        assert_eq!(parsed_ctx["allowLocalAuth"], false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&non_owner.context_file_path)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        non_owner.revoke();
        lease.revoke();
        broker.shutdown();
    }

    #[tokio::test]
    async fn validate_warm_credentials_detects_owner_change_and_revoked_leases() {
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_000));
        let provider = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_tok".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let broker = GitCredentialBroker::start(
            tmp.path(),
            WorkspaceId("ws_val".to_string()),
            Some("owner_a".to_string()),
            provider,
            clock,
            None,
        )
        .await
        .unwrap();

        let lease = broker
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_1".to_string(),
                requester_user_id: "owner_a".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();

        assert!(
            validate_warm_credentials(
                Some("owner_a"),
                Some(&lease),
                "sess_1",
                "m1",
                Some("owner_a")
            )
            .is_ok()
        );
        assert_eq!(
            validate_warm_credentials(
                Some("owner_a"),
                Some(&lease),
                "sess_1",
                "m1",
                Some("owner_b")
            ),
            Err(CredentialValidationError::OwnerChanged)
        );
        assert_eq!(
            validate_warm_credentials(
                Some("owner_a"),
                Some(&lease),
                "sess_2",
                "m1",
                Some("owner_a")
            ),
            Err(CredentialValidationError::ContextInvalid)
        );
        assert_eq!(
            validate_warm_credentials(
                Some("owner_a"),
                Some(&lease),
                "sess_1",
                "m2",
                Some("owner_a")
            ),
            Err(CredentialValidationError::ContextInvalid)
        );
        // Native-bound owner session still detects ownership change.
        assert_eq!(
            validate_warm_credentials(Some("owner_a"), None, "sess_1", "m1", Some("owner_b")),
            Err(CredentialValidationError::OwnerChanged)
        );
        assert!(
            validate_warm_credentials(Some("owner_a"), None, "sess_1", "m1", Some("owner_a"))
                .is_ok()
        );
        // Revoked lease fails immediately.
        lease.revoke();
        assert_eq!(
            validate_warm_credentials(
                Some("owner_a"),
                Some(&lease),
                "sess_1",
                "m1",
                Some("owner_a")
            ),
            Err(CredentialValidationError::ContextReleased)
        );
        assert_eq!(
            CredentialValidationError::OwnerChanged.code(),
            "github_owner_changed"
        );
        broker.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_get_or_start_is_single_flight_and_keeps_state_file_intact() {
        let tmp = tempfile::tempdir().unwrap();
        let registry = Arc::new(WorkspaceBrokerRegistry::default());
        let ws = WorkspaceId("ws_single_flight".to_string());
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let provider: Arc<dyn GithubCredentialProvider> = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_sf_tok".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let barrier = Arc::new(tokio::sync::Barrier::new(8));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let reg = Arc::clone(&registry);
            let dir = tmp.path().to_path_buf();
            let ws_c = ws.clone();
            let prov = Arc::clone(&provider);
            let clk = Arc::clone(&clock);
            let bar = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                bar.wait().await;
                reg.get_or_start(&dir, &ws_c, Some("user_owner".to_string()), prov, clk, None)
                    .await
                    .unwrap()
            }));
        }
        let mut results = Vec::new();
        for task in tasks {
            results.push(task.await.unwrap());
        }
        let first = &results[0];
        for b in &results[1..] {
            assert_eq!(b.url, first.url, "all callers must receive the same broker");
            assert_eq!(b.token, first.token);
            assert_eq!(b.port, first.port);
        }
        assert_eq!(
            registry.start_count.load(Ordering::SeqCst),
            1,
            "single-flight lock must start at most one broker per workspace"
        );
        assert!(
            first.state_file_path.exists(),
            "winning broker state file must not be deleted by a racing loser"
        );
        let on_disk: Value =
            serde_json::from_str(&fs::read_to_string(&first.state_file_path).unwrap()).unwrap();
        assert_eq!(on_disk["url"].as_str(), Some(first.url.as_str()));
        assert_eq!(on_disk["token"].as_str(), Some(first.token.as_str()));
        let health = reqwest::Client::new()
            .get(format!("{}/health", first.url))
            .bearer_auth(&first.token)
            .send()
            .await
            .unwrap();
        assert_eq!(health.status().as_u16(), 200);
        registry.shutdown_all();
    }

    #[tokio::test]
    async fn get_or_start_replaces_broker_when_owner_account_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let registry = WorkspaceBrokerRegistry::default();
        let ws = WorkspaceId("ws_account_switch".to_string());
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let provider: Arc<dyn GithubCredentialProvider> = Arc::new(FakeProvider {
            calls: AtomicUsize::new(0),
            token: Mutex::new("synth_sw_tok".to_string()),
            mode: Mutex::new("ok".to_string()),
        });
        let broker_a = registry
            .get_or_start(
                tmp.path(),
                &ws,
                Some("owner_a".to_string()),
                Arc::clone(&provider),
                Arc::clone(&clock),
                None,
            )
            .await
            .unwrap();
        let lease_a = broker_a
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_a".to_string(),
                requester_user_id: "owner_a".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        assert!(lease_a.allow_local_auth);
        assert!(lease_a.is_active());

        let broker_b = registry
            .get_or_start(
                tmp.path(),
                &ws,
                Some("owner_b".to_string()),
                provider,
                clock,
                None,
            )
            .await
            .unwrap();
        assert_ne!(
            broker_a.token, broker_b.token,
            "account switch must replace the old broker"
        );
        assert!(
            !lease_a.is_active(),
            "old account lease must be revoked on switch"
        );
        assert!(
            !lease_a.context_file_path.exists(),
            "old account context file must be deleted on switch"
        );
        let lease_b = broker_b
            .acquire_context(GitCredentialSessionContext {
                session_id: "sess_b".to_string(),
                requester_user_id: "owner_a".to_string(),
                machine_id: "m1".to_string(),
                native_repositories: vec![],
            })
            .unwrap();
        assert!(
            !lease_b.allow_local_auth,
            "previous owner must not get allow_local_auth after switch"
        );
        // Logout (current_owner = None) evicts the cached broker and revokes leases.
        registry.evict_if_owner_mismatch(&ws, None);
        assert!(!lease_b.is_active());
        assert!(!broker_b.state_file_path.exists());
        registry.shutdown_all();
    }
}
