use crate::queue::OutboundQueue;
use lody_app_protocol::{
    ClientRole, HostPreemptedNotification, InitializeParams, JsonRpcRequest, JsonRpcResponse,
    RequestId, RunnerInvocationScope, WirePriority,
};
use lody_ports::{ClockPort, ErrorCode, IdGeneratorPort, PortError, PortErrorKind, PortResult};
use lody_telemetry::Redacted;
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// Constant-time SHA-256 token equality check resistant to timing side channels.
pub fn timing_safe_token_equal(provided: &str, expected: &str) -> bool {
    let a = Sha256::digest(provided.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    bool::from(a.ct_eq(&b))
}

fn sha256_bytes(input: &str) -> [u8; 32] {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

#[derive(Debug, Clone)]
struct MintedUiToken {
    raw_token: Redacted<String>,
    window_label: Option<String>,
    expires_at_epoch_ms: Option<u64>,
}

#[derive(Debug, Clone)]
struct MintedRunnerToken {
    raw_token: Redacted<String>,
    bound_scope: Option<RunnerInvocationScope>,
    expires_at_epoch_ms: Option<u64>,
}

#[derive(Debug, Clone)]
struct MintedInvocationToken {
    raw_token: Redacted<String>,
    scope: RunnerInvocationScope,
    expires_at_epoch_ms: Option<u64>,
}

/// Authenticated peer identity resolved during step 1 (`initialize`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedPeer {
    pub role: ClientRole,
    pub runner_scope: Option<RunnerInvocationScope>,
}

/// In-memory credential & minted-token registry for the three client roles.
///
/// `host_secret` is kept solely in memory (never written to `daemon.json` or logs).
pub struct TokenRegistry {
    host_secret: Redacted<String>,
    startup_runner_token: Option<Redacted<String>>,
    ui_tokens: Mutex<HashMap<[u8; 32], MintedUiToken>>,
    runner_tokens: Mutex<HashMap<[u8; 32], MintedRunnerToken>>,
    invocation_tokens: Mutex<HashMap<[u8; 32], MintedInvocationToken>>,
}

impl TokenRegistry {
    /// Creates a registry backed by an in-memory `host_secret` and optional startup `runner_token`.
    pub fn new(host_secret: String, startup_runner_token: Option<String>) -> PortResult<Self> {
        let trimmed_host = host_secret.trim().to_string();
        if trimmed_host.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "host_secret must not be empty",
            ));
        }
        let startup_runner = startup_runner_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .map(Redacted::new);
        Ok(Self {
            host_secret: Redacted::new(trimmed_host),
            startup_runner_token: startup_runner,
            ui_tokens: Mutex::new(HashMap::new()),
            runner_tokens: Mutex::new(HashMap::new()),
            invocation_tokens: Mutex::new(HashMap::new()),
        })
    }

    /// Mints an opaque `ui_token` for an Electron Renderer `UiClient`.
    pub fn mint_ui_token(
        &self,
        ids: &dyn IdGeneratorPort,
        clock: &dyn ClockPort,
        window_label: Option<String>,
        ttl_ms: Option<u64>,
    ) -> (String, Option<u64>) {
        let raw = format!("ui_{}", ids.next_secret_hex());
        let key = sha256_bytes(&raw);
        let expires_at_epoch_ms = ttl_ms.map(|ttl| clock.now_epoch_ms().0.saturating_add(ttl));
        self.ui_tokens.lock().insert(
            key,
            MintedUiToken {
                raw_token: Redacted::new(raw.clone()),
                window_label,
                expires_at_epoch_ms,
            },
        );
        (raw, expires_at_epoch_ms)
    }

    /// Mints an opaque `runner_token` and optional session/turn-bound `invocation_token`.
    pub fn mint_runner_token(
        &self,
        ids: &dyn IdGeneratorPort,
        clock: &dyn ClockPort,
        scope: Option<RunnerInvocationScope>,
        ttl_ms: Option<u64>,
    ) -> (String, Option<String>, Option<u64>) {
        let runner_raw = format!("run_{}", ids.next_secret_hex());
        let runner_key = sha256_bytes(&runner_raw);
        let expires_at_epoch_ms = ttl_ms.map(|ttl| clock.now_epoch_ms().0.saturating_add(ttl));
        self.runner_tokens.lock().insert(
            runner_key,
            MintedRunnerToken {
                raw_token: Redacted::new(runner_raw.clone()),
                bound_scope: scope.clone(),
                expires_at_epoch_ms,
            },
        );

        let inv_raw = scope.map(|sc| {
            let token = format!("inv_{}", ids.next_secret_hex());
            let key = sha256_bytes(&token);
            self.invocation_tokens.lock().insert(
                key,
                MintedInvocationToken {
                    raw_token: Redacted::new(token.clone()),
                    scope: sc,
                    expires_at_epoch_ms,
                },
            );
            token
        });

        (runner_raw, inv_raw, expires_at_epoch_ms)
    }

    /// Returns the count of active (non-expired) minted `ui_token`s (diagnostic helper).
    pub fn ui_token_count(&self) -> usize {
        self.ui_tokens.lock().len()
    }

    /// Returns window label for a minted `ui_token` if present.
    pub fn ui_token_window_label(&self, token: &str) -> Option<String> {
        let key = sha256_bytes(token);
        self.ui_tokens
            .lock()
            .get(&key)
            .and_then(|rec| rec.window_label.clone())
    }

    /// Authenticates `initialize` credentials strictly without returning any role/token hint on failure.
    pub fn authenticate_initialize(
        &self,
        req: &InitializeParams,
        clock: &dyn ClockPort,
    ) -> Option<AuthenticatedPeer> {
        let now_ms = clock.now_epoch_ms().0;
        let presented = req.token.trim();
        if presented.is_empty() {
            return None;
        }

        match req.role {
            ClientRole::DesktopHost => {
                if req.invocation_token.is_some() {
                    return None;
                }
                if timing_safe_token_equal(presented, self.host_secret.expose()) {
                    Some(AuthenticatedPeer {
                        role: ClientRole::DesktopHost,
                        runner_scope: None,
                    })
                } else {
                    None
                }
            }
            ClientRole::UiClient => {
                if req.invocation_token.is_some() {
                    return None;
                }
                let key = sha256_bytes(presented);
                let mut guard = self.ui_tokens.lock();
                let record = guard.get(&key)?;
                if !timing_safe_token_equal(presented, record.raw_token.expose()) {
                    return None;
                }
                if let Some(exp) = record.expires_at_epoch_ms
                    && now_ms >= exp
                {
                    guard.remove(&key);
                    return None;
                }
                Some(AuthenticatedPeer {
                    role: ClientRole::UiClient,
                    runner_scope: None,
                })
            }
            ClientRole::AgentRunner => {
                let mut token_scope: Option<RunnerInvocationScope> = None;
                let mut token_valid = false;

                if let Some(startup) = &self.startup_runner_token
                    && timing_safe_token_equal(presented, startup.expose())
                {
                    token_valid = true;
                }

                if !token_valid {
                    let key = sha256_bytes(presented);
                    let mut guard = self.runner_tokens.lock();
                    if let Some(record) = guard.get(&key)
                        && timing_safe_token_equal(presented, record.raw_token.expose())
                    {
                        if let Some(exp) = record.expires_at_epoch_ms
                            && now_ms >= exp
                        {
                            guard.remove(&key);
                            return None;
                        }
                        token_scope = record.bound_scope.clone();
                        token_valid = true;
                    }
                }

                if !token_valid {
                    return None;
                }

                let inv_scope = if let Some(inv_token) = req.invocation_token.as_deref() {
                    let inv_trimmed = inv_token.trim();
                    if inv_trimmed.is_empty() {
                        return None;
                    }
                    let key = sha256_bytes(inv_trimmed);
                    let mut guard = self.invocation_tokens.lock();
                    let record = guard.get(&key)?;
                    if !timing_safe_token_equal(inv_trimmed, record.raw_token.expose()) {
                        return None;
                    }
                    if let Some(exp) = record.expires_at_epoch_ms
                        && now_ms >= exp
                    {
                        guard.remove(&key);
                        return None;
                    }
                    Some(record.scope.clone())
                } else {
                    None
                };

                let resolved_scope = match (token_scope, inv_scope) {
                    (Some(ts), Some(is)) => {
                        if ts != is {
                            return None;
                        }
                        Some(ts)
                    }
                    (Some(ts), None) => Some(ts),
                    (None, Some(is)) => Some(is),
                    (None, None) => None,
                };

                Some(AuthenticatedPeer {
                    role: ClientRole::AgentRunner,
                    runner_scope: resolved_scope,
                })
            }
        }
    }
}

/// Active `DesktopHost` connection slot supporting reverse Server->Client RPCs.
pub struct ActiveDesktopHost {
    pub epoch: u64,
    pub connection_id: String,
    pub outbound_queue: Arc<OutboundQueue>,
    pub pending_reverse_rpcs: Arc<Mutex<HashMap<RequestId, oneshot::Sender<JsonRpcResponse>>>>,
    pub next_reverse_seq: Arc<AtomicU64>,
    /// Cancelled immediately when this host epoch is preempted or deactivated so
    /// in-flight request tasks for the superseded epoch stop without waiting for socket EOF.
    pub preempted: CancellationToken,
}

struct PendingReverseRpcGuard {
    pending: Arc<Mutex<HashMap<RequestId, oneshot::Sender<JsonRpcResponse>>>>,
    req_id: Option<RequestId>,
}

impl PendingReverseRpcGuard {
    fn disarm(&mut self) {
        self.req_id = None;
    }
}

impl Drop for PendingReverseRpcGuard {
    fn drop(&mut self) {
        if let Some(id) = self.req_id.take() {
            self.pending.lock().remove(&id);
        }
    }
}

/// Coordinates monotonic connection epochs, single-owner `DesktopHost` preemption,
/// and bidirectional Server->Client reverse RPC correlation.
pub struct DesktopHostCoordinator {
    next_epoch: AtomicU64,
    active_host: Mutex<Option<Arc<ActiveDesktopHost>>>,
    reverse_rpc_timeout: Duration,
}

impl Default for DesktopHostCoordinator {
    fn default() -> Self {
        Self::new(Duration::from_secs(10))
    }
}

impl DesktopHostCoordinator {
    /// Creates a new coordinator with the given reverse-RPC timeout.
    pub fn new(reverse_rpc_timeout: Duration) -> Self {
        Self {
            next_epoch: AtomicU64::new(1),
            active_host: Mutex::new(None),
            reverse_rpc_timeout,
        }
    }

    /// Allocates a strictly monotonically increasing connection epoch.
    pub fn allocate_epoch(&self) -> u64 {
        self.next_epoch.fetch_add(1, Ordering::SeqCst)
    }

    /// Returns the currently active `DesktopHost` epoch, if any.
    pub fn active_epoch(&self) -> Option<u64> {
        self.active_host.lock().as_ref().map(|h| h.epoch)
    }

    /// Installs a newly `Ready` `DesktopHost` and gracefully preempts any older connection.
    pub fn activate_host(
        &self,
        epoch: u64,
        connection_id: String,
        outbound_queue: Arc<OutboundQueue>,
    ) -> Arc<ActiveDesktopHost> {
        let (handle, _) = self.activate_host_with_report(epoch, connection_id, outbound_queue);
        handle
    }

    /// Installs a newly `Ready` `DesktopHost`, returning any preemption notice emitted.
    pub fn activate_host_with_report(
        &self,
        epoch: u64,
        connection_id: String,
        outbound_queue: Arc<OutboundQueue>,
    ) -> (Arc<ActiveDesktopHost>, Option<HostPreemptedNotification>) {
        let handle = Arc::new(ActiveDesktopHost {
            epoch,
            connection_id: connection_id.clone(),
            outbound_queue,
            pending_reverse_rpcs: Arc::new(Mutex::new(HashMap::new())),
            next_reverse_seq: Arc::new(AtomicU64::new(1)),
            preempted: CancellationToken::new(),
        });

        let previous = {
            let mut guard = self.active_host.lock();
            if let Some(current) = guard.as_ref()
                && current.epoch > epoch
            {
                handle.preempted.cancel();
                let notice = HostPreemptedNotification {
                    old_epoch: epoch,
                    new_epoch: current.epoch,
                    reason: "superseded by newer DesktopHost epoch".to_string(),
                };
                lody_telemetry::tracing::warn!(
                    conn_id = %connection_id,
                    role = ClientRole::DesktopHost.as_str(),
                    error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
                    error_code = lody_app_protocol::error_codes::CONFLICT,
                    old_epoch = epoch,
                    new_epoch = current.epoch,
                    "stale DesktopHost preempted on activate"
                );
                // A newer epoch already took ownership; preempt this stale slot immediately.
                if !handle
                    .outbound_queue
                    .enqueue_graceful_preempt(notice.clone())
                {
                    lody_telemetry::tracing::debug!(
                        conn_id = %connection_id,
                        epoch,
                        "stale DesktopHost disconnected before receiving preemption notice"
                    );
                }
                return (handle, Some(notice));
            }
            guard.replace(Arc::clone(&handle))
        };

        let mut emitted_notice = None;
        if let Some(old) = previous {
            old.preempted.cancel();
            let mut pending = old.pending_reverse_rpcs.lock();
            pending.clear();
            let notice = HostPreemptedNotification {
                old_epoch: old.epoch,
                new_epoch: epoch,
                reason: "preempted by newer DesktopHost connection".to_string(),
            };
            lody_telemetry::tracing::warn!(
                conn_id = %old.connection_id,
                role = ClientRole::DesktopHost.as_str(),
                error_class = lody_telemetry::ErrorClass::Actionable.as_str(),
                error_code = lody_app_protocol::error_codes::CONFLICT,
                old_epoch = old.epoch,
                new_epoch = epoch,
                new_conn_id = %connection_id,
                "previous DesktopHost preempted by newer epoch"
            );
            emitted_notice = Some(notice.clone());
            if !old.outbound_queue.enqueue_graceful_preempt(notice) {
                lody_telemetry::tracing::debug!(
                    old_epoch = old.epoch,
                    new_epoch = epoch,
                    "previous DesktopHost already disconnected before preemption notice"
                );
            }
        }

        (handle, emitted_notice)
    }

    /// Clears the active host slot only if it still matches `epoch`.
    pub fn deactivate_host_if_epoch(&self, epoch: u64) {
        let mut guard = self.active_host.lock();
        if let Some(current) = guard.as_ref()
            && current.epoch == epoch
        {
            let old = guard.take();
            if let Some(host) = old {
                host.preempted.cancel();
                host.pending_reverse_rpcs.lock().clear();
            }
        }
    }

    /// Ensures the caller `(epoch, connection_id)` is still the active `DesktopHost`.
    pub fn require_active_host(&self, epoch: u64, connection_id: &str) -> PortResult<()> {
        let guard = self.active_host.lock();
        let Some(current) = guard.as_ref() else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "no active DesktopHost lease for host control command",
            ));
        };
        if current.epoch != epoch || current.connection_id != connection_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "stale DesktopHost lease: caller epoch={epoch} conn={connection_id}, active epoch={} conn={}",
                    current.epoch, current.connection_id
                ),
            ));
        }
        Ok(())
    }

    /// Delivers a `JsonRpcResponse` received from `DesktopHost` to its waiting reverse-RPC caller.
    pub fn resolve_reverse_response(&self, host_epoch: u64, resp: JsonRpcResponse) -> bool {
        let active = {
            let guard = self.active_host.lock();
            guard
                .as_ref()
                .filter(|h| h.epoch == host_epoch)
                .map(Arc::clone)
        };
        let Some(host) = active else {
            return false;
        };
        let waiter = host.pending_reverse_rpcs.lock().remove(&resp.id);
        match waiter {
            Some(tx) => tx.send(resp).is_ok(),
            None => false,
        }
    }

    /// Dispatches a Server->Client request to the currently active `DesktopHost` and awaits its correlated response
    /// with the coordinator's default `reverse_rpc_timeout`.
    pub async fn send_reverse_request(&self, method: &str, params: Value) -> PortResult<Value> {
        self.send_reverse_request_with_timeout(method, params, Some(self.reverse_rpc_timeout))
            .await
    }

    /// Dispatches a Server->Client request to the currently active `DesktopHost` and awaits its correlated response.
    ///
    /// Pass `timeout = None` for human-paced host interactions (such as native file dialogs) so the call waits
    /// until the host replies, disconnects, or is preempted.
    pub async fn send_reverse_request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> PortResult<Value> {
        self.send_reverse_request_bound(method, params, timeout, None)
            .await
    }

    /// Check the original host under the same lock which reserves its
    /// waiter. A replacement host cannot receive an old pairing secret.
    pub(crate) async fn send_reverse_request_bound(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
        expected_epoch: Option<u64>,
    ) -> PortResult<Value> {
        let (tx, rx) = oneshot::channel();
        let (host, req_id, req) = {
            let guard = self.active_host.lock();
            let host = guard.as_ref().map(Arc::clone).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "no active DesktopHost connected to handle host reverse request",
                )
            })?;
            if expected_epoch.is_some_and(|epoch| epoch != host.epoch) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "original desktop host retired",
                ));
            }
            let seq = host.next_reverse_seq.fetch_add(1, Ordering::SeqCst);
            let req_id = RequestId::String(format!("srv-{}-{seq}", host.epoch));
            let req = JsonRpcRequest::new(req_id.clone(), method, Some(params));
            // Insert waiter while still holding active_host lock (same lock order as
            // deactivate_host_if_epoch) so host preemption/deactivation cannot clear old
            // waiters before this entry is inserted.
            host.pending_reverse_rpcs.lock().insert(req_id.clone(), tx);
            (host, req_id, req)
        };

        let mut pending_guard = PendingReverseRpcGuard {
            pending: Arc::clone(&host.pending_reverse_rpcs),
            req_id: Some(req_id.clone()),
        };

        if expected_epoch.is_some() {
            // A pairing prompt belongs to one live host. It must never
            // survive a reconnect in the replay buffer.
            let current = self.active_host.lock();
            if !current
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, &host))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "original desktop host retired",
                ));
            }
            host.outbound_queue
                .try_enqueue_json_request(WirePriority::P1, &req, false)?;
        } else {
            host.outbound_queue
                .try_enqueue_json_request(WirePriority::P1, &req, true)?;
        }

        let response = match timeout {
            Some(limit) => match tokio::time::timeout(limit, rx).await {
                Ok(Ok(resp)) => {
                    pending_guard.disarm();
                    resp
                }
                Ok(Err(_)) => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "active DesktopHost disconnected before replying to reverse request",
                    ));
                }
                Err(_) => {
                    return Err(PortError::new(
                        PortErrorKind::Timeout,
                        format!("DesktopHost reverse request '{method}' timed out"),
                    ));
                }
            },
            None => match rx.await {
                Ok(resp) => {
                    pending_guard.disarm();
                    resp
                }
                Err(_) => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "active DesktopHost disconnected before replying to reverse request",
                    ));
                }
            },
        };

        if let Some(err) = response.error {
            let data_not_found = err
                .data
                .as_ref()
                .and_then(|d| d.get("code"))
                .and_then(Value::as_str)
                == Some("not_found");
            let kind = match err.code {
                lody_app_protocol::error_codes::INVALID_PARAMS => PortErrorKind::InvalidInput,
                lody_app_protocol::error_codes::METHOD_NOT_FOUND => PortErrorKind::NotFound,
                _ if data_not_found => PortErrorKind::NotFound,
                lody_app_protocol::error_codes::UNAUTHORIZED => PortErrorKind::Unauthorized,
                lody_app_protocol::error_codes::FORBIDDEN => PortErrorKind::Forbidden,
                lody_app_protocol::error_codes::TIMEOUT => PortErrorKind::Timeout,
                lody_app_protocol::error_codes::CONFLICT => PortErrorKind::Conflict,
                lody_app_protocol::error_codes::UNAVAILABLE => PortErrorKind::Unavailable,
                lody_app_protocol::error_codes::BUSY => PortErrorKind::Unavailable,
                _ => PortErrorKind::Internal,
            };
            return Err(PortError::with_code(ErrorCode::from(kind), err.message));
        }

        Ok(response.result.unwrap_or(Value::Null))
    }
}
