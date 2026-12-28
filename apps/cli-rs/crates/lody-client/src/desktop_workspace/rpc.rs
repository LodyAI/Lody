//! Desktop Machine RPC Streams transport (encrypted `e2ee-rpc` and plaintext `rpc`)
//! owned by `lody-app-server` so the renderer opens no Loro Streams connections.

use super::access::WorkspaceAccessMode;
use super::{DesktopChannel, DesktopWindow, params, unsupported, validate_id, validate_uuid};
use crate::port::{CatalogEvent, ClientEventKind, ClientReply, E2eeState};
use crate::rooms::{LODY_E2EE_STREAMS_BUCKET_ID, LODY_STREAMS_BUCKET_ID};
use crate::runtime::{CachedPlaintextRpcToken, LodyClientRuntime};
use crate::streams_remote_rpc::{ResponseBatchItem, response_batch};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_ports::{
    PortError, PortErrorKind, PortResult, RpcStreamHttpError, RpcStreamsHttp, WorkspaceId,
    WorkspaceSecurityMode, encode_uri_component,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const TOKEN_REFRESH_SKEW_MS: u64 = 30_000;
const DEFAULT_DISPATCH_TIMEOUT_MS: u64 = 2_500;
const DEFAULT_FEATURE_TIMEOUT_MS: u64 = 30_000;
const MAX_RPC_TIMEOUT_MS: u64 = 300_000;
const MAX_TRANSIENT_APPEND_ATTEMPTS: usize = 3;
const MAX_SKIPPED_BAD_FRAMES_PER_CALL: usize = 64;
const READER_BACKOFF_MIN_MS: u64 = 250;
const READER_BACKOFF_MAX_MS: u64 = 5_000;
const PENDING_CHANNEL_CAPACITY: usize = 256;

#[derive(Clone)]
struct CachedToken {
    token: Zeroizing<String>,
    gateway_base_url: String,
    bucket_id: String,
    expires_at_ms: u64,
}

impl std::fmt::Debug for CachedToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedToken")
            .field("gateway_base_url", &self.gateway_base_url)
            .field("bucket_id", &self.bucket_id)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish_non_exhaustive()
    }
}

type ChannelKey = (usize, String, String);

fn encrypted_channels() -> &'static Mutex<HashMap<ChannelKey, Arc<EncryptedRpcChannel>>> {
    static CHANNELS: OnceLock<Mutex<HashMap<ChannelKey, Arc<EncryptedRpcChannel>>>> =
        OnceLock::new();
    CHANNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WarmEncryptedRpcParams {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendEncryptedDispatchParams {
    workspace_id: String,
    target_machine_id: String,
    input: Value,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    prepared: Option<Value>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendEncryptedFeatureRpcParams {
    workspace_id: String,
    request_id: String,
    request: Value,
    #[serde(default)]
    expected_device: Option<String>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnsurePlaintextRpcStreamParams {
    workspace_id: String,
    stream_id: String,
    #[serde(default)]
    #[allow(dead_code)]
    retention_seconds: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppendPlaintextRpcRequestParams {
    workspace_id: String,
    stream_id: String,
    payload: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObservePlaintextRpcResponseParams {
    workspace_id: String,
    observation_id: String,
    stream_id: String,
    #[serde(default = "default_offset")]
    offset: String,
}

fn default_offset() -> String {
    "-1".to_owned()
}

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "warmEncryptedRpc" => warm_encrypted_rpc(window, payload).await,
        "sendEncryptedDispatch" => send_encrypted_dispatch(window, payload).await,
        "sendEncryptedFeatureRpc" => send_encrypted_feature_rpc(window, payload).await,
        "ensurePlaintextRpcStream" => ensure_plaintext_rpc_stream(window, payload).await,
        "appendPlaintextRpcRequest" => append_plaintext_rpc_request(window, payload).await,
        "observePlaintextRpcResponse" => observe_plaintext_rpc_response(window, payload).await,
        _ => Err(unsupported(action)),
    }
}

fn parse_encrypted_rpc_token(raw: &Value, now_ms: u64) -> PortResult<CachedToken> {
    let bucket_id = raw
        .get("bucketId")
        .and_then(Value::as_str)
        .filter(|s| *s == LODY_E2EE_STREAMS_BUCKET_ID)
        .ok_or_else(|| {
            PortError::new(PortErrorKind::Forbidden, "invalid encrypted content bucket")
        })?
        .to_owned();
    let token = Zeroizing::new(
        raw.get("token")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_content_configuration"))?
            .to_owned(),
    );
    let gateway_raw = raw
        .get("gatewayBaseUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_content_configuration"))?;
    let gateway_base_url = validate_stream_base_url(gateway_raw)?;
    let expires_in_secs = raw.get("expiresIn").and_then(Value::as_u64).unwrap_or(0);
    if expires_in_secs == 0 || expires_in_secs > 900 {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration",
        ));
    }
    Ok(CachedToken {
        token,
        gateway_base_url,
        bucket_id,
        expires_at_ms: now_ms.saturating_add(expires_in_secs.saturating_mul(1_000)),
    })
}

fn validate_stream_base_url(raw: &str) -> PortResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "e2ee_content_configuration"))?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration",
        ));
    }
    let ok_scheme = parsed.scheme() == "https"
        || (parsed.scheme() == "http"
            && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
    if !ok_scheme {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_content_configuration",
        ));
    }
    Ok(trimmed.to_owned())
}

fn stream_url(base_url: &str, bucket_id: &str, stream_id: &str) -> String {
    format!(
        "{}/ds/{}/{}",
        base_url.trim_end_matches('/'),
        encode_uri_component(bucket_id),
        encode_uri_component(stream_id),
    )
}

fn rpc_err_status(err: &PortError) -> Option<u16> {
    RpcStreamHttpError::status_from_port_error(err).or_else(|| is_not_found_err(err).then_some(404))
}

fn is_auth_err(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden
    ) || matches!(
        RpcStreamHttpError::status_from_port_error(err),
        Some(401 | 403)
    )
}

fn is_not_found_err(err: &PortError) -> bool {
    err.kind == PortErrorKind::NotFound
        || RpcStreamHttpError::status_from_port_error(err) == Some(404)
}

fn is_gone_err(err: &PortError) -> bool {
    RpcStreamHttpError::status_from_port_error(err) == Some(410)
}

fn is_transient_err(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Timeout | PortErrorKind::Unavailable
    )
}

fn is_access_loss_reason(reason: &str) -> bool {
    matches!(
        reason,
        "e2ee_device_revoked"
            | "e2ee_member_removed"
            | "revoked:device_revoked"
            | "revoked:member_removed"
            | "pending_wipe:device_revoked"
            | "pending_wipe:member_removed"
    )
}

fn is_access_loss_err(err: &PortError) -> bool {
    is_access_loss_reason(err.message.as_str())
}

fn is_terminal_reader_token_err(err: &PortError) -> bool {
    is_access_loss_err(err)
        || matches!(
            err.message.as_str(),
            "e2ee_not_open"
                | "e2ee_workspace_locked"
                | "e2ee_rpc_closed"
                | "e2ee_upgrade-required"
                | "upgrade_required:workspace upgrade required"
                | "e2ee_missing-binding"
                | "e2ee workspace is locked; unlock before accessing device credential"
                | "e2ee workspace is locked"
                | "e2ee workspace is not in encrypted mode"
                | "e2ee workspace is not pinned yet"
                | "e2ee workspace custody not initialized"
                | "e2ee workspace custody blob is empty"
        )
}

async fn e2ee_json(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match runtime
        .e2ee_engine()
        .execute_e2ee_command(ws, action, payload)
        .await?
    {
        ClientReply::Json { data, .. } => Ok(data),
        ClientReply::Accepted => Ok(Value::Null),
    }
}

async fn check_upgrade_halt(runtime: &Arc<LodyClientRuntime>, ws: &WorkspaceId) -> PortResult<()> {
    let halt = e2ee_json(runtime, ws, "desktop_upgrade_halt", json!({})).await?;
    if !halt.get("upgradeRequiredAt").is_none_or(Value::is_null) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_upgrade-required",
        ));
    }
    Ok(())
}

fn require_rpc_http(runtime: &Arc<LodyClientRuntime>) -> PortResult<Arc<dyn RpcStreamsHttp>> {
    runtime.host_bridge_ref().rpc_streams_http().ok_or_else(|| {
        PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "rpc_streams_http_unavailable",
        )
    })
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

struct PendingGuard {
    channel: Arc<EncryptedRpcChannel>,
    request_id: String,
    registration_id: u64,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        let mut pending = self.channel.pending.lock();
        if let Some((reg_id, _)) = pending.get(&self.request_id)
            && *reg_id == self.registration_id
        {
            pending.remove(&self.request_id);
        }
    }
}

struct EncryptedRpcChannel {
    key: ChannelKey,
    runtime: Weak<LodyClientRuntime>,
    workspace_id: WorkspaceId,
    requester_device_id: String,
    http: Arc<dyn RpcStreamsHttp>,
    token: AsyncMutex<Option<CachedToken>>,
    init: AsyncMutex<Option<String>>,
    pending: Mutex<HashMap<String, (u64, mpsc::Sender<String>)>>,
    next_pending_id: AtomicU64,
    cancel: CancellationToken,
    dead_reason: Mutex<Option<String>>,
}

impl EncryptedRpcChannel {
    fn kill(&self, reason: &str) {
        {
            let mut dead = self.dead_reason.lock();
            if dead.is_none() {
                *dead = Some(reason.to_owned());
            }
        }
        self.cancel.cancel();
        self.pending.lock().clear();
        let mut map = encrypted_channels().lock();
        if map
            .get(&self.key)
            .is_some_and(|ch| ch.cancel.is_cancelled())
        {
            map.remove(&self.key);
        }
    }

    fn dead_error(&self) -> Option<PortError> {
        self.dead_reason.lock().as_deref().map(|reason| {
            let kind = if is_access_loss_reason(reason)
                || matches!(
                    reason,
                    "e2ee_upgrade-required" | "upgrade_required:workspace upgrade required"
                ) {
                PortErrorKind::Forbidden
            } else {
                PortErrorKind::Unavailable
            };
            PortError::new(kind, reason)
        })
    }

    async fn get_token(&self, rejected_token: Option<&str>) -> PortResult<CachedToken> {
        let runtime = self
            .runtime
            .upgrade()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed"))?;
        let now_ms = runtime.clock_ref().now_epoch_ms().as_u64();
        let mut guard = self.token.lock().await;
        if let Some(ref cached) = *guard
            && rejected_token.is_none_or(|rej| rej != cached.token.as_str())
            && cached.expires_at_ms > now_ms.saturating_add(TOKEN_REFRESH_SKEW_MS)
        {
            return Ok(cached.clone());
        }
        let mut req = json!({ "rpcOnly": true });
        if let Some(rej) = rejected_token.filter(|s| !s.is_empty()) {
            req["rejectedToken"] = json!(rej);
        }
        let raw = match e2ee_json(
            &runtime,
            &self.workspace_id,
            "desktop_content_streams_token",
            req,
        )
        .await
        {
            Ok(v) => v,
            Err(err) => {
                if is_access_loss_err(&err) {
                    self.kill(&err.message);
                }
                return Err(err);
            }
        };
        let cached = parse_encrypted_rpc_token(&raw, now_ms)?;
        *guard = Some(cached.clone());
        Ok(cached)
    }

    async fn invalidate_token(&self, rejected: &str) {
        let mut guard = self.token.lock().await;
        if guard.as_ref().is_some_and(|c| c.token.as_str() == rejected) {
            *guard = None;
        }
    }

    fn response_stream_id(&self) -> String {
        format!(
            "{}:e2ee-rpc:res:{}",
            self.workspace_id.0, self.requester_device_id
        )
    }
}

struct StreamGrant {
    token: Zeroizing<String>,
    gateway_base_url: String,
    bucket_id: String,
}

impl From<CachedToken> for StreamGrant {
    fn from(value: CachedToken) -> Self {
        Self {
            token: value.token,
            gateway_base_url: value.gateway_base_url,
            bucket_id: value.bucket_id,
        }
    }
}

impl From<CachedPlaintextRpcToken> for StreamGrant {
    fn from(value: CachedPlaintextRpcToken) -> Self {
        Self {
            token: value.token,
            gateway_base_url: value.gateway_base_url,
            bucket_id: value.bucket_id,
        }
    }
}

#[async_trait::async_trait]
trait StreamGrantSource: Send + Sync {
    async fn before_attempt(&self) -> PortResult<()> {
        Ok(())
    }
    async fn get_grant(&self, rejected_token: Option<&str>) -> PortResult<StreamGrant>;
    async fn invalidate_grant(&self, rejected_token: &str);
}

struct EncryptedGrantSource<'a> {
    channel: &'a EncryptedRpcChannel,
    runtime_for_halt: Option<&'a Arc<LodyClientRuntime>>,
}

#[async_trait::async_trait]
impl StreamGrantSource for EncryptedGrantSource<'_> {
    async fn before_attempt(&self) -> PortResult<()> {
        if let Some(err) = self.channel.dead_error() {
            return Err(err);
        }
        if let Some(runtime) = self.runtime_for_halt {
            check_upgrade_halt(runtime, &self.channel.workspace_id).await?;
        }
        Ok(())
    }

    async fn get_grant(&self, rejected_token: Option<&str>) -> PortResult<StreamGrant> {
        self.channel
            .get_token(rejected_token)
            .await
            .map(StreamGrant::from)
    }

    async fn invalidate_grant(&self, rejected_token: &str) {
        self.channel.invalidate_token(rejected_token).await;
    }
}

struct PlaintextGrantSource<'a> {
    runtime: &'a Arc<LodyClientRuntime>,
    ws: &'a WorkspaceId,
}

#[async_trait::async_trait]
impl StreamGrantSource for PlaintextGrantSource<'_> {
    async fn get_grant(&self, rejected_token: Option<&str>) -> PortResult<StreamGrant> {
        get_plaintext_token(self.runtime, self.ws, rejected_token)
            .await
            .map(StreamGrant::from)
    }

    async fn invalidate_grant(&self, rejected_token: &str) {
        invalidate_plaintext_token(self.runtime, self.ws, rejected_token);
    }
}

async fn ensure_stream_with_auth(
    http: &dyn RpcStreamsHttp,
    source: &dyn StreamGrantSource,
    stream_id: &str,
    tail_after_ensure: bool,
) -> PortResult<Option<String>> {
    let mut rejected: Option<Zeroizing<String>> = None;
    let mut retried_auth = false;
    loop {
        source.before_attempt().await?;
        let grant = source
            .get_grant(rejected.take().as_deref().map(String::as_str))
            .await?;
        let url = stream_url(&grant.gateway_base_url, &grant.bucket_id, stream_id);
        match http.ensure(&url, &grant.token).await {
            Ok(()) if !tail_after_ensure => return Ok(None),
            Ok(()) => match http.tail(&url, &grant.token).await {
                Ok(tail) => return Ok(Some(tail)),
                Err(err) if !retried_auth && is_auth_err(&err) => {
                    retried_auth = true;
                    source.invalidate_grant(&grant.token).await;
                    rejected = Some(grant.token);
                }
                Err(err) => return Err(err),
            },
            Err(err) if !retried_auth && is_auth_err(&err) => {
                retried_auth = true;
                source.invalidate_grant(&grant.token).await;
                rejected = Some(grant.token);
            }
            Err(err) => return Err(err),
        }
    }
}

async fn append_stream_with_auth(
    http: &dyn RpcStreamsHttp,
    source: &dyn StreamGrantSource,
    stream_id: &str,
    body: Vec<u8>,
    max_transient_attempts: usize,
) -> PortResult<()> {
    let mut rejected: Option<Zeroizing<String>> = None;
    let mut retried_auth = false;
    let mut ensured = false;
    let mut attempt = 0usize;
    loop {
        source.before_attempt().await?;
        let grant = source
            .get_grant(rejected.take().as_deref().map(String::as_str))
            .await?;
        let url = stream_url(&grant.gateway_base_url, &grant.bucket_id, stream_id);
        match http.append(&url, &grant.token, body.clone()).await {
            Ok(()) => return Ok(()),
            Err(err) if !retried_auth && is_auth_err(&err) => {
                retried_auth = true;
                source.invalidate_grant(&grant.token).await;
                rejected = Some(grant.token);
            }
            Err(err) if !ensured && is_not_found_err(&err) => {
                ensured = true;
                http.ensure(&url, &grant.token).await?;
            }
            Err(err) if is_transient_err(&err) && attempt + 1 < max_transient_attempts => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(150 * (attempt as u64))).await;
            }
            Err(err) => return Err(err),
        }
    }
}

fn push_rpc_error_event(window: &DesktopWindow, obs_id: &str, err: &PortError) {
    let mut event = Map::new();
    event.insert(
        "event".to_owned(),
        json!({
            "kind": "error",
            "status": rpc_err_status(err),
            "message": err.message,
        }),
    );
    window.push(DesktopChannel::Rpc, obs_id, event);
}

impl EncryptedRpcChannel {
    async fn ensure_ready(self: &Arc<Self>) -> PortResult<()> {
        if let Some(err) = self.dead_error() {
            return Err(err);
        }
        let mut init_guard = self.init.lock().await;
        if init_guard.is_some() {
            return self.dead_error().map_or(Ok(()), Err);
        }
        let res_stream_id = self.response_stream_id();
        let source = EncryptedGrantSource {
            channel: self,
            runtime_for_halt: None,
        };
        let offset = ensure_stream_with_auth(&*self.http, &source, &res_stream_id, true)
            .await?
            .unwrap_or_else(default_offset);
        *init_guard = Some(offset.clone());
        self.spawn_lifecycle_watcher();
        self.spawn_reader(offset);
        Ok(())
    }

    fn spawn_lifecycle_watcher(self: &Arc<Self>) {
        let Some(runtime) = self.runtime.upgrade() else {
            self.kill("e2ee_rpc_closed");
            return;
        };
        let channel = Arc::clone(self);
        let mut rx = runtime.event_bus().subscribe();
        drop(tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = channel.cancel.cancelled() => return,
                    recv = rx.recv() => {
                        match recv {
                            Ok(event) => match event.kind {
                                ClientEventKind::E2ee(
                                    E2eeState::Locked { workspace_id }
                                    | E2eeState::PinRejected { workspace_id, .. },
                                ) if workspace_id == channel.workspace_id => {
                                    channel.kill("e2ee_rpc_closed");
                                    return;
                                }
                                ClientEventKind::Catalog(CatalogEvent::WorkspaceDetached {
                                    workspace_id,
                                }) if workspace_id == channel.workspace_id => {
                                    channel.kill("e2ee_rpc_closed");
                                    return;
                                }
                                _ => {}
                            },
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_))
                            | Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                channel.kill("e2ee_rpc_closed");
                                return;
                            }
                        }
                    }
                }
            }
        }));
    }

    fn spawn_reader(self: &Arc<Self>, initial_offset: String) {
        let channel = Arc::clone(self);
        drop(tokio::spawn(async move {
            let res_stream_id = channel.response_stream_id();
            let mut offset = initial_offset;
            let mut rejected: Option<Zeroizing<String>> = None;
            let mut backoff_ms = READER_BACKOFF_MIN_MS;
            let mut consecutive_auth_errs = 0u32;
            let mut consecutive_not_found = 0u32;
            let mut consecutive_gone = 0u32;
            while !channel.cancel.is_cancelled() {
                let grant = match channel
                    .get_token(rejected.take().as_deref().map(String::as_str))
                    .await
                {
                    Ok(g) => g,
                    Err(err) if is_terminal_reader_token_err(&err) => {
                        channel.kill(&err.message);
                        return;
                    }
                    Err(_) => {
                        tokio::select! {
                            () = channel.cancel.cancelled() => return,
                            () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        }
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                        continue;
                    }
                };
                let url = stream_url(&grant.gateway_base_url, &grant.bucket_id, &res_stream_id);
                let read = tokio::select! {
                    () = channel.cancel.cancelled() => return,
                    res = channel.http.read(&url, &grant.token, &offset) => res,
                };
                match read {
                    Ok((next, bytes)) => {
                        backoff_ms = READER_BACKOFF_MIN_MS;
                        consecutive_auth_errs = 0;
                        consecutive_not_found = 0;
                        consecutive_gone = 0;
                        if !next.is_empty() {
                            offset = next;
                        }
                        if let Ok(items) = parse_json_batch(&bytes) {
                            let pending = channel.pending.lock();
                            for item in items {
                                let Some(obj) = item.as_object() else {
                                    continue;
                                };
                                let (Some(id), Some(frame)) = (
                                    obj.get("id").and_then(Value::as_str),
                                    obj.get("frame").and_then(Value::as_str),
                                ) else {
                                    continue;
                                };
                                if let Some((_, tx)) = pending.get(id) {
                                    drop(tx.try_send(frame.to_owned()));
                                }
                            }
                        }
                    }
                    Err(err) if is_auth_err(&err) => {
                        channel.invalidate_token(&grant.token).await;
                        rejected = Some(grant.token);
                        consecutive_auth_errs = consecutive_auth_errs.saturating_add(1);
                        if consecutive_auth_errs > 1 {
                            tokio::select! {
                                () = channel.cancel.cancelled() => return,
                                () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            }
                            backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                        }
                    }
                    Err(err) if is_not_found_err(&err) => {
                        let ensure_res = tokio::select! {
                            () = channel.cancel.cancelled() => return,
                            res = channel.http.ensure(&url, &grant.token) => res,
                        };
                        offset = "-1".to_owned();
                        consecutive_not_found = consecutive_not_found.saturating_add(1);
                        let ensure_failed = match ensure_res {
                            Ok(()) => false,
                            Err(ensure_err) => {
                                if is_auth_err(&ensure_err) {
                                    channel.invalidate_token(&grant.token).await;
                                    rejected = Some(grant.token);
                                }
                                true
                            }
                        };
                        if ensure_failed || consecutive_not_found > 1 {
                            tokio::select! {
                                () = channel.cancel.cancelled() => return,
                                () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            }
                            backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                        }
                    }
                    Err(err) if is_gone_err(&err) => {
                        let tail_res = tokio::select! {
                            () = channel.cancel.cancelled() => return,
                            res = channel.http.tail(&url, &grant.token) => res,
                        };
                        consecutive_gone = consecutive_gone.saturating_add(1);
                        let tail_failed = match tail_res {
                            Ok(tail) => {
                                offset = tail;
                                false
                            }
                            Err(tail_err) => {
                                if is_auth_err(&tail_err) {
                                    channel.invalidate_token(&grant.token).await;
                                    rejected = Some(grant.token);
                                }
                                offset = "-1".to_owned();
                                true
                            }
                        };
                        if tail_failed || consecutive_gone > 1 {
                            tokio::select! {
                                () = channel.cancel.cancelled() => return,
                                () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                            }
                            backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                        }
                    }
                    Err(_) => {
                        tokio::select! {
                            () = channel.cancel.cancelled() => return,
                            () = tokio::time::sleep(Duration::from_millis(backoff_ms)) => {}
                        }
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                    }
                }
            }
        }));
    }

    async fn append_envelope(
        &self,
        runtime: &Arc<LodyClientRuntime>,
        req_stream_id: &str,
        body: Vec<u8>,
    ) -> PortResult<()> {
        let source = EncryptedGrantSource {
            channel: self,
            runtime_for_halt: Some(runtime),
        };
        append_stream_with_auth(
            &*self.http,
            &source,
            req_stream_id,
            body,
            MAX_TRANSIENT_APPEND_ATTEMPTS,
        )
        .await
    }

    fn register_pending(
        self: &Arc<Self>,
        request_id: &str,
    ) -> PortResult<(mpsc::Receiver<String>, PendingGuard)> {
        if let Some(err) = self.dead_error() {
            return Err(err);
        }
        let mut pending = self.pending.lock();
        if self.cancel.is_cancelled() {
            return Err(self
                .dead_error()
                .unwrap_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")));
        }
        if pending.contains_key(request_id) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_request_conflict",
            ));
        }
        let (tx, rx) = mpsc::channel(PENDING_CHANNEL_CAPACITY);
        let registration_id = self.next_pending_id.fetch_add(1, Ordering::Relaxed);
        pending.insert(request_id.to_owned(), (registration_id, tx));
        let guard = PendingGuard {
            channel: Arc::clone(self),
            request_id: request_id.to_owned(),
            registration_id,
        };
        Ok((rx, guard))
    }
}

fn acquire_encrypted_channel(
    runtime: &Arc<LodyClientRuntime>,
    workspace_id: &WorkspaceId,
    requester_device_id: &str,
) -> PortResult<Arc<EncryptedRpcChannel>> {
    let http = require_rpc_http(runtime)?;
    let weak_rt = Arc::downgrade(runtime);
    let key = (
        Arc::as_ptr(runtime) as usize,
        workspace_id.0.clone(),
        requester_device_id.to_owned(),
    );
    let mut map = encrypted_channels().lock();
    map.retain(|_, ch| ch.runtime.strong_count() > 0 && !ch.cancel.is_cancelled());
    if let Some(existing) = map.get(&key)
        && Weak::ptr_eq(&existing.runtime, &weak_rt)
    {
        return Ok(Arc::clone(existing));
    }
    let channel = Arc::new(EncryptedRpcChannel {
        key: key.clone(),
        runtime: weak_rt,
        workspace_id: workspace_id.clone(),
        requester_device_id: requester_device_id.to_owned(),
        http,
        token: AsyncMutex::new(None),
        init: AsyncMutex::new(None),
        pending: Mutex::new(HashMap::new()),
        next_pending_id: AtomicU64::new(1),
        cancel: CancellationToken::new(),
        dead_reason: Mutex::new(None),
    });
    map.insert(key, Arc::clone(&channel));
    Ok(channel)
}

fn parse_json_batch(bytes: &[u8]) -> PortResult<Vec<Value>> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    match response_batch(bytes, None) {
        Ok(items) => Ok(items
            .into_iter()
            .filter_map(|item| match item {
                ResponseBatchItem::Record(v) => Some(v),
                ResponseBatchItem::BadMatchingV3 => None,
            })
            .collect()),
        Err(batch_err) => {
            if let Ok(obj @ Value::Object(_)) = serde_json::from_slice::<Value>(bytes) {
                Ok(vec![obj])
            } else {
                Err(batch_err)
            }
        }
    }
}

async fn warm_encrypted_rpc(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: WarmEncryptedRpcParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let status = e2ee_json(window.runtime(), &ws, "desktop_status", json!({})).await?;
    let device_id = status
        .get("deviceId")
        .and_then(Value::as_str)
        .filter(|s| is_hex64(s))
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_unavailable"))?;
    let channel = acquire_encrypted_channel(window.runtime(), &ws, device_id)?;
    channel.ensure_ready().await?;
    Ok(json!(true))
}

fn extract_reusable_prepared_dispatch(
    prepared: Option<&Value>,
    expected_request_id: Option<&str>,
    expected_machine_id: &str,
) -> Option<(String, String, String)> {
    let obj = prepared?.as_object()?;
    let request_id = obj
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if expected_request_id.is_some_and(|expected| expected != request_id) {
        return None;
    }
    if obj.get("targetMachineId").and_then(Value::as_str) != Some(expected_machine_id) {
        return None;
    }
    let frame_hex = obj.get("frameHex").and_then(Value::as_str).filter(|s| {
        !s.is_empty() && s.len().is_multiple_of(2) && s.bytes().all(|b| b.is_ascii_hexdigit())
    })?;
    let requester_device_id = obj
        .get("requesterDeviceId")
        .and_then(Value::as_str)
        .filter(|s| is_hex64(s))?;
    Some((
        request_id.to_owned(),
        frame_hex.to_owned(),
        requester_device_id.to_owned(),
    ))
}

async fn send_encrypted_dispatch(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: SendEncryptedDispatchParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_id(&input.target_machine_id, "targetMachineId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let runtime = window.runtime();
    check_upgrade_halt(runtime, &ws).await?;

    let (request_id, frame_hex, requester_device_id) = if let Some(reused) =
        extract_reusable_prepared_dispatch(
            input.prepared.as_ref(),
            input.request_id.as_deref(),
            &input.target_machine_id,
        ) {
        reused
    } else {
        let prepared = e2ee_json(
            runtime,
            &ws,
            "desktop_prepare_dispatch",
            json!({
                "targetMachineId": input.target_machine_id,
                "input": input.input,
            }),
        )
        .await?;
        let request_id = prepared
            .get("requestId")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?
            .to_owned();
        if let Some(expected_id) = input.request_id.as_deref()
            && expected_id != request_id
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_rpc_request_binding",
            ));
        }
        let frame_hex = prepared
            .get("frameHex")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?
            .to_owned();
        let requester_device_id = prepared
            .get("requesterDeviceId")
            .and_then(Value::as_str)
            .filter(|s| is_hex64(s))
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?
            .to_owned();
        (request_id, frame_hex, requester_device_id)
    };

    let timeout_ms = input
        .timeout_ms
        .unwrap_or(DEFAULT_DISPATCH_TIMEOUT_MS)
        .clamp(1, MAX_RPC_TIMEOUT_MS);
    let channel = acquire_encrypted_channel(runtime, &ws, &requester_device_id)?;
    let req_stream = format!(
        "{}:e2ee-rpc:req:{}",
        ws.0,
        URL_SAFE_NO_PAD.encode(input.target_machine_id.as_bytes())
    );
    let body = serde_json::to_vec(&json!({ "id": request_id, "frame": frame_hex }))
        .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_rpc_append"))?;

    let mut bad_frames = 0usize;
    let wait = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
        channel.ensure_ready().await?;
        let (mut rx, _pending_guard) = channel.register_pending(&request_id)?;
        channel.append_envelope(runtime, &req_stream, body).await?;
        loop {
            let frame = tokio::select! {
                biased;
                () = channel.cancel.cancelled() => {
                    return Err(channel
                        .dead_error()
                        .unwrap_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")));
                }
                maybe = rx.recv() => match maybe {
                    Some(frame) => frame,
                    None => {
                        return match channel.dead_error() {
                            Some(err) => Err(err),
                            None => Ok(Value::Null),
                        };
                    }
                },
            };
            match e2ee_json(
                runtime,
                &ws,
                "desktop_accept_dispatch_response",
                json!({
                    "targetMachineId": input.target_machine_id,
                    "input": input.input,
                    "frameHex": frame,
                }),
            )
            .await
            {
                Ok(ack) if ack.is_object() => return Ok(ack),
                Ok(_) | Err(_) => {
                    bad_frames = bad_frames.saturating_add(1);
                    if bad_frames > MAX_SKIPPED_BAD_FRAMES_PER_CALL {
                        return Ok(Value::Null);
                    }
                }
            }
        }
    })
    .await;
    match wait {
        Ok(res) => res,
        Err(_) => Ok(Value::Null),
    }
}

async fn send_encrypted_feature_rpc(
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> PortResult<Value> {
    let input: SendEncryptedFeatureRpcParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_id(&input.request_id, "requestId")?;
    let target_machine_id = input
        .request
        .get("machineId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "e2ee_feature_invalid"))?
        .to_owned();
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let runtime = window.runtime();
    check_upgrade_halt(runtime, &ws).await?;

    let feature_input = json!({
        "requestId": input.request_id,
        "request": input.request,
    });
    let prepared = e2ee_json(
        runtime,
        &ws,
        "desktop_prepare_feature_rpc",
        json!({ "input": feature_input }),
    )
    .await?;
    let prepared_req_id = prepared.get("requestId").and_then(Value::as_str);
    let prepared_machine_id = prepared.get("targetMachineId").and_then(Value::as_str);
    if prepared_req_id != Some(input.request_id.as_str())
        || prepared_machine_id != Some(target_machine_id.as_str())
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_rpc_request_binding",
        ));
    }
    let requester_device = prepared
        .get("requesterDevice")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?
        .to_owned();
    if let Some(expected) = input.expected_device.as_deref()
        && expected != requester_device
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_rpc_signer_mismatch",
        ));
    }
    let requester_device_id = prepared
        .get("requesterDeviceId")
        .and_then(Value::as_str)
        .filter(|s| is_hex64(s))
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?;
    let frames: Vec<String> = prepared
        .get("frames")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .or_else(|| {
            prepared
                .get("frameHex")
                .and_then(Value::as_str)
                .map(|s| vec![s.to_owned()])
        })
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "e2ee_rpc_prepare"))?;

    let timeout_ms = input
        .timeout_ms
        .unwrap_or(DEFAULT_FEATURE_TIMEOUT_MS)
        .clamp(1, MAX_RPC_TIMEOUT_MS);
    let channel = acquire_encrypted_channel(runtime, &ws, requester_device_id)?;
    let req_stream = format!(
        "{}:e2ee-rpc:req:{}",
        ws.0,
        URL_SAFE_NO_PAD.encode(target_machine_id.as_bytes())
    );
    let mut bad_frames = 0usize;
    let wait = tokio::time::timeout(Duration::from_millis(timeout_ms), async {
        channel.ensure_ready().await?;
        let (mut rx, _pending_guard) = channel.register_pending(&input.request_id)?;
        for frame_hex in frames {
            let body = serde_json::to_vec(&json!({ "id": input.request_id, "frame": frame_hex }))
                .map_err(|_| PortError::new(PortErrorKind::Internal, "e2ee_rpc_append"))?;
            channel.append_envelope(runtime, &req_stream, body).await?;
        }
        loop {
            let frame = tokio::select! {
                biased;
                () = channel.cancel.cancelled() => {
                    return Err(channel
                        .dead_error()
                        .unwrap_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")));
                }
                maybe = rx.recv() => match maybe {
                    Some(frame) => frame,
                    None => {
                        if let Some(err) = channel.dead_error() {
                            return Err(err);
                        }
                        return Ok(json!({
                            "requesterDevice": requester_device,
                            "response": {
                                "ok": false,
                                "error": "Encrypted machine request timed out."
                            }
                        }));
                    }
                },
            };
            match e2ee_json(
                runtime,
                &ws,
                "desktop_accept_feature_rpc_response",
                json!({
                    "input": feature_input,
                    "frameHex": frame,
                }),
            )
            .await
            {
                Ok(res) => {
                    if let Some(response) = res.get("response").filter(|v| !v.is_null()) {
                        return Ok(json!({
                            "requesterDevice": requester_device,
                            "response": response,
                        }));
                    }
                }
                Err(_) => {
                    bad_frames = bad_frames.saturating_add(1);
                    if bad_frames > MAX_SKIPPED_BAD_FRAMES_PER_CALL {
                        return Ok(json!({
                            "requesterDevice": requester_device,
                            "response": {
                                "ok": false,
                                "error": "Encrypted machine request timed out."
                            }
                        }));
                    }
                }
            }
        }
    })
    .await;
    match wait {
        Ok(res) => res,
        Err(_) => Ok(json!({
            "requesterDevice": requester_device,
            "response": {
                "ok": false,
                "error": "Encrypted machine request timed out."
            }
        })),
    }
}

fn ensure_plaintext_mode(runtime: &Arc<LodyClientRuntime>, ws: &WorkspaceId) -> PortResult<()> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => Ok(()),
        _ => Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_forbidden",
        )),
    }
}

fn validate_plaintext_req_stream(ws: &WorkspaceId, stream_id: &str) -> PortResult<()> {
    let prefix = format!("{}:rpc:req:", ws.0);
    let Some(rest) = stream_id.strip_prefix(&prefix) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_stream_forbidden",
        ));
    };
    if rest.is_empty() || rest.len() > 256 || rest.contains(['/', ':', '\0']) || rest.contains("..")
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "plaintext_rpc_stream_invalid",
        ));
    }
    Ok(())
}

fn validate_plaintext_res_stream(ws: &WorkspaceId, stream_id: &str) -> PortResult<()> {
    let prefix = format!("{}:rpc:res:", ws.0);
    let Some(rest) = stream_id.strip_prefix(&prefix) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_stream_forbidden",
        ));
    };
    if rest.is_empty()
        || rest.len() > 256
        || rest.contains("..")
        || !rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "plaintext_rpc_stream_invalid",
        ));
    }
    Ok(())
}

fn validate_plaintext_stream_any(ws: &WorkspaceId, stream_id: &str) -> PortResult<()> {
    if validate_plaintext_req_stream(ws, stream_id).is_ok()
        || validate_plaintext_res_stream(ws, stream_id).is_ok()
    {
        Ok(())
    } else {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_stream_forbidden",
        ))
    }
}

async fn get_plaintext_token(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    rejected_token: Option<&str>,
) -> PortResult<CachedPlaintextRpcToken> {
    let now_ms = runtime.clock_ref().now_epoch_ms().as_u64();
    let (cached_hit, gen_before) = {
        let map = runtime.plaintext_rpc_tokens.lock();
        let hit = map
            .get(ws)
            .filter(|cached| {
                rejected_token.is_none_or(|rej| rej != cached.token.as_str())
                    && cached.expires_at_ms > now_ms.saturating_add(TOKEN_REFRESH_SKEW_MS)
            })
            .cloned();
        let generation = runtime.plaintext_rpc_token_gen.load(Ordering::Acquire);
        (hit, generation)
    };
    if let Some(cached) = cached_hit {
        return Ok(cached);
    }
    let server_id = runtime.control_backend().profile().server_id.clone();
    let host_token = runtime
        .host_bridge_ref()
        .current_auth_token(&server_id)
        .await?
        .map(|s| Zeroizing::new(s.trim().to_owned()))
        .filter(|s| !s.is_empty());
    let grant = match host_token.as_deref() {
        Some(ht) => {
            runtime
                .control_backend()
                .streams_tokens()
                .mint_streams_sync_token_with_host_auth(ws, ht)
                .await?
        }
        None => {
            runtime
                .control_backend()
                .streams_tokens()
                .mint_streams_sync_token(ws)
                .await?
        }
    };
    let trimmed_token = Zeroizing::new(grant.token.trim().to_owned());
    if trimmed_token.is_empty()
        || host_token.as_deref().map(String::as_str) == Some(trimmed_token.as_str())
    {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "plaintext_rpc_token_unavailable",
        ));
    }
    let backend = runtime.control_backend();
    let raw_sync_url = if grant.sync_url.trim().is_empty() {
        backend.profile().streams_sync_url().unwrap_or("")
    } else {
        grant.sync_url.as_str()
    };
    let gateway_base_url = validate_stream_base_url(raw_sync_url)?;
    let cached = CachedPlaintextRpcToken {
        token: trimmed_token,
        gateway_base_url,
        bucket_id: LODY_STREAMS_BUCKET_ID.to_owned(),
        expires_at_ms: grant.expires_at_epoch_ms,
    };
    {
        let mut map = runtime.plaintext_rpc_tokens.lock();
        if runtime.plaintext_rpc_token_gen.load(Ordering::Acquire) == gen_before
            && runtime.is_workspace_attached(ws)
        {
            map.insert(ws.clone(), cached.clone());
        }
    }
    Ok(cached)
}

fn invalidate_plaintext_token(runtime: &Arc<LodyClientRuntime>, ws: &WorkspaceId, rejected: &str) {
    let mut map = runtime.plaintext_rpc_tokens.lock();
    if map
        .get(ws)
        .is_some_and(|cached| cached.token.as_str() == rejected)
    {
        map.remove(ws);
    }
}

async fn ensure_plaintext_rpc_stream(
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> PortResult<Value> {
    let input: EnsurePlaintextRpcStreamParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    ensure_plaintext_mode(window.runtime(), &ws)?;
    validate_plaintext_stream_any(&ws, &input.stream_id)?;
    let http = require_rpc_http(window.runtime())?;
    let source = PlaintextGrantSource {
        runtime: window.runtime(),
        ws: &ws,
    };
    drop(ensure_stream_with_auth(&*http, &source, &input.stream_id, false).await?);
    Ok(Value::Null)
}

async fn append_plaintext_rpc_request(
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> PortResult<Value> {
    let input: AppendPlaintextRpcRequestParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    ensure_plaintext_mode(window.runtime(), &ws)?;
    validate_plaintext_req_stream(&ws, &input.stream_id)?;
    let Some(obj) = input.payload.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "plaintext_rpc_payload_invalid",
        ));
    };
    if obj.get("workspaceId").and_then(Value::as_str) != Some(ws.0.as_str()) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_workspace_mismatch",
        ));
    }
    let body = serde_json::to_vec(&input.payload).map_err(|_| {
        PortError::new(PortErrorKind::InvalidInput, "plaintext_rpc_payload_invalid")
    })?;
    let http = require_rpc_http(window.runtime())?;
    let source = PlaintextGrantSource {
        runtime: window.runtime(),
        ws: &ws,
    };
    append_stream_with_auth(&*http, &source, &input.stream_id, body, 1).await?;
    Ok(Value::Null)
}

async fn authorize_plaintext_rpc(window: &Arc<DesktopWindow>, ws: &WorkspaceId) -> PortResult<()> {
    #[cfg(test)]
    if window.test_access.is_some() {
        return Ok(());
    }
    match window.resolve_workspace_access_mode(ws).await? {
        WorkspaceAccessMode::PlaintextCloud { .. } | WorkspaceAccessMode::LocalOnly => Ok(()),
        WorkspaceAccessMode::Encrypted { .. } => Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext_rpc_forbidden",
        )),
    }
}

async fn observe_plaintext_rpc_response(
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> PortResult<Value> {
    let input: ObservePlaintextRpcResponseParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_uuid(&input.observation_id)?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    ensure_plaintext_mode(window.runtime(), &ws)?;
    validate_plaintext_res_stream(&ws, &input.stream_id)?;
    authorize_plaintext_rpc(window, &ws).await?;
    let http = require_rpc_http(window.runtime())?;
    let runtime = Arc::clone(window.runtime());
    let stream_id = input.stream_id;
    let initial_offset = input.offset;
    let window_for_task = Arc::clone(window);
    let obs_id = input.observation_id.clone();
    let ws_for_allowed = ws.clone();
    let ws_for_task = ws.clone();

    window.observe_while_allowed(
        DesktopChannel::Rpc,
        &input.observation_id,
        move |win| {
            let ws = ws_for_allowed.clone();
            async move { authorize_plaintext_rpc(&win, &ws).await }
        },
        async move {
            let mut offset = initial_offset;
            let mut rejected: Option<Zeroizing<String>> = None;
            let mut retried_auth = false;
            let mut backoff_ms = READER_BACKOFF_MIN_MS;
            let source = PlaintextGrantSource {
                runtime: &runtime,
                ws: &ws_for_task,
            };
            if offset == "-1"
                && let Err(err) = ensure_stream_with_auth(&*http, &source, &stream_id, false).await
            {
                push_rpc_error_event(&window_for_task, &obs_id, &err);
                return;
            }
            loop {
                let grant = match get_plaintext_token(
                    &runtime,
                    &ws_for_task,
                    rejected.take().as_deref().map(String::as_str),
                )
                .await
                {
                    Ok(g) => g,
                    Err(err) => {
                        push_rpc_error_event(&window_for_task, &obs_id, &err);
                        return;
                    }
                };
                let url = stream_url(&grant.gateway_base_url, &grant.bucket_id, &stream_id);
                match http.read(&url, &grant.token, &offset).await {
                    Ok((next, bytes)) => {
                        backoff_ms = READER_BACKOFF_MIN_MS;
                        retried_auth = false;
                        if !next.is_empty() {
                            offset = next;
                        }
                        if let Ok(messages) = parse_json_batch(&bytes) {
                            let mut event = Map::new();
                            event.insert(
                                "event".to_owned(),
                                json!({
                                    "kind": "batch",
                                    "messages": messages,
                                    "nextOffset": offset,
                                }),
                            );
                            window_for_task.push(DesktopChannel::Rpc, &obs_id, event);
                        }
                    }
                    Err(err) if is_auth_err(&err) && !retried_auth => {
                        retried_auth = true;
                        invalidate_plaintext_token(&runtime, &ws_for_task, &grant.token);
                        rejected = Some(grant.token);
                    }
                    Err(err)
                        if is_auth_err(&err) || is_not_found_err(&err) || is_gone_err(&err) =>
                    {
                        push_rpc_error_event(&window_for_task, &obs_id, &err);
                        return;
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        backoff_ms = (backoff_ms.saturating_mul(2)).min(READER_BACKOFF_MAX_MS);
                    }
                }
            }
        },
    )?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_workspace::DesktopEvent;
    use crate::desktop_workspace::test_support::TestAccess;
    use crate::e2ee::ClientE2eeEngine;
    use crate::host_bridge::ClientHostBridge;
    use crate::port::{ClientStartConfig, LodyClientPort};
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, EngineIdentity, RpcResult, ServerMessage, TxId,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::collections::{HashSet, VecDeque};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::Notify;
    use tokio::task::JoinHandle;

    const OBS_1: &str = "11111111-1111-4111-8111-111111111111";

    fn dev_id() -> String {
        "b".repeat(64)
    }

    #[derive(Default)]
    struct FakeHttpState {
        calls: Vec<String>,
        ensure_results: VecDeque<PortResult<()>>,
        tail_results: VecDeque<PortResult<String>>,
        append_results: VecDeque<PortResult<()>>,
        read_results: VecDeque<PortResult<(String, Vec<u8>)>>,
        default_ensure_err: Option<PortError>,
        default_append_err: Option<PortError>,
        default_read_err: Option<PortError>,
    }

    struct FakeHttp {
        state: Mutex<FakeHttpState>,
        read_wait: Notify,
        read_calls_tx: tokio::sync::watch::Sender<usize>,
        append_calls_tx: tokio::sync::watch::Sender<usize>,
        stall_ensure: AtomicBool,
        stall_append: AtomicBool,
        stall_wait: Notify,
        appended: Mutex<Vec<(String, String, Value)>>,
    }

    impl FakeHttp {
        fn new() -> Self {
            Self {
                state: Mutex::new(FakeHttpState::default()),
                read_wait: Notify::new(),
                read_calls_tx: tokio::sync::watch::channel(0).0,
                append_calls_tx: tokio::sync::watch::channel(0).0,
                stall_ensure: AtomicBool::new(false),
                stall_append: AtomicBool::new(false),
                stall_wait: Notify::new(),
                appended: Mutex::new(Vec::new()),
            }
        }
    }

    async fn wait_for_count(tx: &tokio::sync::watch::Sender<usize>, target: usize) {
        let mut rx = tx.subscribe();
        drop(rx.wait_for(|&count| count >= target).await);
    }

    impl RpcStreamsHttp for FakeHttp {
        fn ensure<'a>(
            &'a self,
            url: &'a str,
            token: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
            Box::pin(async move {
                if self.stall_ensure.load(Ordering::Relaxed) {
                    self.stall_wait.notified().await;
                    return Err(PortError::new(PortErrorKind::Timeout, "stalled"));
                }
                let mut st = self.state.lock();
                st.calls.push(format!("ensure:{token}:{url}"));
                st.ensure_results
                    .pop_front()
                    .unwrap_or_else(|| st.default_ensure_err.clone().map_or(Ok(()), Err))
            })
        }
        fn tail<'a>(
            &'a self,
            url: &'a str,
            token: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, String> {
            Box::pin(async move {
                let mut st = self.state.lock();
                st.calls.push(format!("tail:{token}:{url}"));
                st.tail_results
                    .pop_front()
                    .unwrap_or_else(|| Ok("0".to_owned()))
            })
        }
        fn append<'a>(
            &'a self,
            url: &'a str,
            token: &'a str,
            body: Vec<u8>,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
            Box::pin(async move {
                if self.stall_append.load(Ordering::Relaxed) {
                    self.stall_wait.notified().await;
                    return Err(PortError::new(PortErrorKind::Timeout, "stalled"));
                }
                let res = {
                    let mut st = self.state.lock();
                    st.calls.push(format!("append:{token}:{url}"));
                    st.append_results
                        .pop_front()
                        .unwrap_or_else(|| st.default_append_err.clone().map_or(Ok(()), Err))
                };
                if res.is_ok()
                    && let Ok(val) = serde_json::from_slice::<Value>(&body)
                {
                    self.appended
                        .lock()
                        .push((url.to_owned(), token.to_owned(), val));
                }
                self.append_calls_tx.send_modify(|n| *n += 1);
                res
            })
        }
        fn read<'a>(
            &'a self,
            url: &'a str,
            token: &'a str,
            offset: &'a str,
        ) -> lody_ports::RpcStreamsHttpFuture<'a, (String, Vec<u8>)> {
            Box::pin(async move {
                let queued = {
                    let mut st = self.state.lock();
                    st.calls.push(format!("read:{token}:{offset}:{url}"));
                    st.read_results
                        .pop_front()
                        .or_else(|| st.default_read_err.clone().map(Err))
                };
                self.read_calls_tx.send_modify(|n| *n += 1);
                match queued {
                    Some(res) => res,
                    None => {
                        self.read_wait.notified().await;
                        Err(PortError::new(PortErrorKind::Unavailable, "parked"))
                    }
                }
            })
        }
    }

    struct FakeBridge {
        http: Arc<FakeHttp>,
        host_token: Mutex<Option<String>>,
        auth_token_gate_once: AtomicBool,
        auth_token_entered: Arc<Notify>,
        auth_token_release: Arc<Notify>,
    }

    #[async_trait]
    impl ClientHostBridge for FakeBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            let token = self.host_token.lock().clone();
            if self.auth_token_gate_once.swap(false, Ordering::AcqRel) {
                self.auth_token_entered.notify_one();
                self.auth_token_release.notified().await;
            }
            Ok(token)
        }
        fn rpc_streams_http(&self) -> Option<Arc<dyn RpcStreamsHttp>> {
            Some(Arc::clone(&self.http) as Arc<dyn RpcStreamsHttp>)
        }
    }

    struct FakeBackend {
        profile: ServerProfile,
        plain_token: Mutex<String>,
        plain_host_calls: Mutex<Vec<String>>,
        plain_direct_calls: AtomicU64,
    }

    #[async_trait]
    impl AuthAndAccessPort for FakeBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(
            &self,
            _ws: &WorkspaceId,
            _m: &lody_ports::MachineId,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("user-1".to_owned())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for FakeBackend {
        async fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            self.plain_direct_calls.fetch_add(1, Ordering::Relaxed);
            Ok(StreamsSyncToken {
                token: self.plain_token.lock().clone(),
                sync_url: "https://streams.example".to_owned(),
                expires_at_epoch_ms: 1_760_000_600_000,
            })
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _ws: &WorkspaceId,
            host_auth_token: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.plain_host_calls
                .lock()
                .push(host_auth_token.to_owned());
            let token = if host_auth_token == "acct-1-bearer" {
                "acct-1-stale-token".to_owned()
            } else {
                self.plain_token.lock().clone()
            };
            Ok(StreamsSyncToken {
                token,
                sync_url: String::new(),
                expires_at_epoch_ms: 1_760_000_600_000,
            })
        }
    }

    impl LodyControlBackend for FakeBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct FakeE2ee {
        mode: Mutex<WorkspaceSecurityMode>,
        token_seq: AtomicU64,
        rejected_tokens: Mutex<Vec<Option<String>>>,
        upgrade_halted: AtomicBool,
        halt_after_first_check: AtomicBool,
        halt_checks: AtomicU64,
        feature_pages: Mutex<Vec<String>>,
        accepted_pages: Mutex<Vec<String>>,
        access_lost: AtomicBool,
        content_token_err: Mutex<Option<PortError>>,
        content_token_override: Mutex<Option<Value>>,
        prepare_dispatch_calls: AtomicU64,
    }

    impl FakeE2ee {
        fn new(mode: WorkspaceSecurityMode) -> Self {
            Self {
                mode: Mutex::new(mode),
                token_seq: AtomicU64::new(0),
                rejected_tokens: Mutex::new(Vec::new()),
                upgrade_halted: AtomicBool::new(false),
                halt_after_first_check: AtomicBool::new(false),
                halt_checks: AtomicU64::new(0),
                feature_pages: Mutex::new(vec!["aa".to_owned()]),
                accepted_pages: Mutex::new(Vec::new()),
                access_lost: AtomicBool::new(false),
                content_token_err: Mutex::new(None),
                content_token_override: Mutex::new(None),
                prepare_dispatch_calls: AtomicU64::new(0),
            }
        }
    }

    #[async_trait]
    impl ClientE2eeEngine for FakeE2ee {
        fn pinned_mode(&self, _ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(self.mode.lock().clone())
        }
        fn verify_and_pin_mode(
            &self,
            _ws: &WorkspaceId,
            next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            *self.mode.lock() = next_mode.clone();
            Ok(())
        }
        async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
            Ok(p.to_vec())
        }
        async fn open_inbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
            Ok(p.to_vec())
        }
        async fn execute_e2ee_command(
            &self,
            _ws: &WorkspaceId,
            action: &str,
            payload: Value,
        ) -> PortResult<ClientReply> {
            let data = match action {
                "desktop_status" => json!({ "deviceId": dev_id() }),
                "desktop_upgrade_halt" => {
                    let count = self.halt_checks.fetch_add(1, Ordering::Relaxed);
                    let halted = self.upgrade_halted.load(Ordering::Relaxed)
                        || (self.halt_after_first_check.load(Ordering::Relaxed) && count >= 1);
                    json!({ "upgradeRequiredAt": if halted { json!(1234) } else { Value::Null } })
                }
                "desktop_content_streams_token" => {
                    if self.access_lost.load(Ordering::Relaxed) {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "e2ee_device_revoked",
                        ));
                    }
                    if let Some(err) = self.content_token_err.lock().clone() {
                        return Err(err);
                    }
                    let rejected = payload
                        .get("rejectedToken")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    self.rejected_tokens.lock().push(rejected);
                    if let Some(val) = self.content_token_override.lock().clone() {
                        val
                    } else {
                        let n = self.token_seq.fetch_add(1, Ordering::Relaxed) + 1;
                        json!({
                            "token": format!("rpc-tok-{n}"),
                            "bucketId": LODY_E2EE_STREAMS_BUCKET_ID,
                            "gatewayBaseUrl": "https://streams.example",
                            "expiresIn": 300
                        })
                    }
                }
                "desktop_prepare_dispatch" => {
                    self.prepare_dispatch_calls.fetch_add(1, Ordering::Relaxed);
                    json!({
                        "requestId": "req-disp-1",
                        "frameHex": "deadbeef",
                        "requesterDeviceId": dev_id(),
                    })
                }
                "desktop_accept_dispatch_response" => {
                    let frame = payload["frameHex"].as_str().unwrap_or("");
                    if frame == "ack-frame" {
                        json!({ "type": "session/dispatch-turn_response", "accepted": true, "disposition": "accepted" })
                    } else {
                        Value::Null
                    }
                }
                "desktop_prepare_feature_rpc" => {
                    let frames = self.feature_pages.lock().clone();
                    let req_id = payload["input"]["requestId"].as_str().unwrap_or("");
                    let machine_id = payload["input"]["request"]["machineId"]
                        .as_str()
                        .unwrap_or("");
                    json!({
                        "requestId": req_id,
                        "targetMachineId": machine_id,
                        "requesterDevice": "c".repeat(64),
                        "requesterDeviceId": dev_id(),
                        "frames": frames,
                    })
                }
                "desktop_accept_feature_rpc_response" => {
                    let frame = payload["frameHex"].as_str().unwrap_or("").to_owned();
                    let mut seen = self.accepted_pages.lock();
                    seen.push(frame);
                    if seen.len() >= 2 && seen[0] == "page-1" && seen[1] == "page-2" {
                        json!({ "response": { "ok": true, "result": { "pong": true } } })
                    } else {
                        json!({ "response": Value::Null })
                    }
                }
                other => return Err(PortError::capability_unavailable(other)),
            };
            Ok(ClientReply::Json {
                schema_version: 1,
                data,
            })
        }
    }

    struct RpcHarness {
        http: Arc<FakeHttp>,
        bridge: Arc<FakeBridge>,
        backend: Arc<FakeBackend>,
        e2ee: Arc<FakeE2ee>,
        runtime: Arc<LodyClientRuntime>,
        profile: ServerProfile,
        dir: std::path::PathBuf,
        ws: WorkspaceId,
        _server: JoinHandle<()>,
    }

    impl RpcHarness {
        async fn start(ws_id: &str, mode: WorkspaceSecurityMode) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(1);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("lody-rpc-test-{}-{id}", std::process::id()));
            drop(std::fs::create_dir_all(&dir));

            let (client_io, server_io) = duplex(128 * 1024);
            let server = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                loop {
                    if reader.read_exact(&mut len_buf).await.is_err() {
                        break;
                    }
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    let data = match env.request {
                        ClientRequest::EngineInfo => RpcResult::EngineInfo {
                            identity: EngineIdentity {
                                protocol_version: 1,
                                version: "0.1.0-test".to_owned(),
                                build: "test".to_owned(),
                                capabilities: Vec::new(),
                            },
                        },
                        _ => RpcResult::ack(TxId::ZERO, TxId::ZERO),
                    };
                    let reply = ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply) {
                        drop(writer.write_all(&frame).await);
                    }
                }
            });

            let http = Arc::new(FakeHttp::new());
            let bridge = Arc::new(FakeBridge {
                http: Arc::clone(&http),
                host_token: Mutex::new(Some("host-bearer".to_owned())),
                auth_token_gate_once: AtomicBool::new(false),
                auth_token_entered: Arc::new(Notify::new()),
                auth_token_release: Arc::new(Notify::new()),
            });
            let profile = ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_owned(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-rpc-tests".to_owned(),
                    control_api_url: "https://api.lody.ai/api".to_owned(),
                    auth_issuer_url: "https://api.lody.ai".to_owned(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: Some("https://profile-streams.example".to_owned()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: BackendCapabilities::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            };
            let backend = Arc::new(FakeBackend {
                profile: profile.clone(),
                plain_token: Mutex::new("plain-tok-1".to_owned()),
                plain_host_calls: Mutex::new(Vec::new()),
                plain_direct_calls: AtomicU64::new(0),
            });
            let e2ee = Arc::new(FakeE2ee::new(mode.clone()));
            let ws = WorkspaceId(ws_id.to_owned());
            let runtime = Arc::new(LodyClientRuntime::new(
                RepoClient::new(
                    Box::new(FramedStreamTransport::new(client_io)),
                    ClientOptions::default(),
                ),
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            ));
            runtime
                .start(ClientStartConfig {
                    server_profile: profile.clone(),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("start runtime");
            runtime
                .attach_workspace(&ws, Some(mode))
                .await
                .expect("attach workspace");
            Self {
                http,
                bridge,
                backend,
                e2ee,
                runtime,
                profile,
                dir,
                ws,
                _server: server,
            }
        }

        fn window(&self) -> (Arc<DesktopWindow>, mpsc::UnboundedReceiver<DesktopEvent>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let win = Arc::new(DesktopWindow::with_test_access(
                Arc::clone(&self.runtime),
                Arc::new(move |ev| {
                    drop(tx.send(ev));
                }),
                Arc::new(TestAccess::allowing("user-1", HashSet::new(), true)),
            ));
            (win, rx)
        }
    }

    fn encrypted_mode() -> WorkspaceSecurityMode {
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        }
    }

    #[tokio::test]
    async fn encrypted_dispatch_ensures_tail_before_append_retries_404_and_401_and_correlates() {
        let h = RpcHarness::start("ws-rpc-disp", encrypted_mode()).await;
        {
            let mut st = h.http.state.lock();
            st.ensure_results.push_back(Ok(()));
            st.tail_results.push_back(Ok("7".to_owned()));
            st.append_results
                .push_back(Err(RpcStreamHttpError::new(404).into_port_error()));
            st.ensure_results.push_back(Ok(()));
            st.append_results
                .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
            st.append_results.push_back(Ok(()));
            let batch = serde_json::to_vec(&json!([
                { "id": "other", "frame": "ack-frame" },
                { "id": "req-disp-1", "frame": "ack-frame" }
            ]))
            .expect("batch");
            st.read_results.push_back(Ok(("8".to_owned(), batch)));
        }
        let (win, _rx) = h.window();
        let ack = win
            .execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": h.ws.0,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1", "userTurnId": "t1" },
                    "requestId": "req-disp-1",
                    "timeoutMs": 5000
                }),
            )
            .await
            .expect("dispatch ack");
        assert_eq!(ack["accepted"], json!(true));
        let calls = h.http.state.lock().calls.clone();
        assert!(calls[0].starts_with("ensure:rpc-tok-1:"));
        assert!(calls[1].starts_with("tail:rpc-tok-1:"));
        assert!(calls.iter().any(|c| c.starts_with("append:rpc-tok-2:")));
        assert_eq!(
            h.e2ee.rejected_tokens.lock().as_slice(),
            &[None, Some("rpc-tok-1".to_owned())]
        );
    }

    #[tokio::test]
    async fn encrypted_feature_rpc_reassembles_pages_and_halts_on_upgrade_required() {
        let h = RpcHarness::start("ws-rpc-feat", encrypted_mode()).await;
        {
            let mut st = h.http.state.lock();
            let batch = serde_json::to_vec(&json!([
                { "id": "feat-1", "frame": "page-1" },
                { "id": "feat-1", "frame": "page-2" }
            ]))
            .expect("batch");
            st.read_results.push_back(Ok(("2".to_owned(), batch)));
        }
        let (win, _rx) = h.window();
        let res = win
            .execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": h.ws.0,
                    "requestId": "feat-1",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 5000
                }),
            )
            .await
            .expect("feature rpc");
        assert_eq!(
            res["response"],
            json!({ "ok": true, "result": { "pong": true } })
        );

        // Upgrade halt between request chunks stops before appending any frame.
        let h2 = RpcHarness::start("ws-rpc-halt", encrypted_mode()).await;
        *h2.e2ee.feature_pages.lock() = vec!["chunk-1".to_owned(), "chunk-2".to_owned()];
        h2.e2ee
            .halt_after_first_check
            .store(true, Ordering::Relaxed);
        let (win2, _rx2) = h2.window();
        let err = win2
            .execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": h2.ws.0,
                    "requestId": "feat-halt",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 5000
                }),
            )
            .await
            .expect_err("halted");
        assert_eq!(err.message, "e2ee_upgrade-required");
        assert!(h2.http.appended.lock().is_empty());
    }

    #[tokio::test]
    async fn encrypted_rpc_timeouts_and_lifecycle_cancellation() {
        let h = RpcHarness::start("ws-rpc-timeout", encrypted_mode()).await;
        tokio::time::pause();
        let (win, _rx) = h.window();
        let dispatch_timeout = win
            .execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": h.ws.0,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1" },
                    "timeoutMs": 30
                }),
            )
            .await
            .expect("dispatch timeout returns null");
        assert_eq!(dispatch_timeout, Value::Null);

        let feat_timeout = win
            .execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": h.ws.0,
                    "requestId": "feat-to",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 30
                }),
            )
            .await
            .expect("feature timeout returns ok:false");
        assert_eq!(feat_timeout["response"]["ok"], json!(false));

        // Locking the workspace cancels the active channel and unblocks pending callers.
        let appends_before = *h.http.append_calls_tx.borrow();
        let win_clone = Arc::clone(&win);
        let ws_id = h.ws.0.clone();
        let inflight = tokio::spawn(async move {
            win_clone
                .execute(
                    "sendEncryptedFeatureRpc",
                    json!({
                        "workspaceId": ws_id,
                        "requestId": "feat-cancel",
                        "request": { "machineId": "m-1", "method": "machine/ping" },
                        "timeoutMs": 30000
                    }),
                )
                .await
        });
        wait_for_count(&h.http.append_calls_tx, appends_before + 1).await;
        tokio::task::yield_now().await;
        h.runtime
            .event_bus()
            .emit(ClientEventKind::E2ee(E2eeState::Locked {
                workspace_id: h.ws.clone(),
            }));
        let cancelled = tokio::time::timeout(Duration::from_secs(2), inflight)
            .await
            .expect("join")
            .expect("task")
            .expect_err("cancelled by lock");
        assert_eq!(cancelled.message, "e2ee_rpc_closed");
    }

    #[tokio::test]
    async fn plaintext_rpc_enforces_mode_stream_ids_host_auth_ensure_retry_and_errors() {
        let h_enc = RpcHarness::start("ws-plain-deny", encrypted_mode()).await;
        let (win_enc, _rx_enc) = h_enc.window();
        let err = win_enc
            .execute(
                "ensurePlaintextRpcStream",
                json!({ "workspaceId": h_enc.ws.0, "streamId": "ws-plain-deny:rpc:req:m1" }),
            )
            .await
            .expect_err("encrypted workspace rejected");
        assert_eq!(err.message, "plaintext_rpc_forbidden");

        let h = RpcHarness::start("ws-plain-ok", WorkspaceSecurityMode::Plaintext).await;
        let (win, mut rx) = h.window();

        // Stream validation rejects cross-workspace / malformed IDs.
        for bad in [
            "other:rpc:req:m1",
            "ws-plain-ok:rpc:req:m1:extra",
            "ws-plain-ok:rpc:res:..bad",
        ] {
            assert!(
                win.execute(
                    "ensurePlaintextRpcStream",
                    json!({ "workspaceId": h.ws.0, "streamId": bad }),
                )
                .await
                .is_err()
            );
        }
        // Rejects echoed host auth token.
        let host_calls_before = h.backend.plain_host_calls.lock().len();
        *h.backend.plain_token.lock() = "host-bearer".to_owned();
        let echo_err = win
            .execute(
                "ensurePlaintextRpcStream",
                json!({ "workspaceId": h.ws.0, "streamId": "ws-plain-ok:rpc:req:m1" }),
            )
            .await
            .expect_err("echoed host token rejected");
        assert_eq!(echo_err.message, "plaintext_rpc_token_unavailable");
        assert_eq!(
            h.backend.plain_host_calls.lock().len(),
            host_calls_before + 1
        );
        assert_eq!(h.backend.plain_direct_calls.load(Ordering::Relaxed), 0);

        // Restores distinct token and falls back to profile streams_sync_url.
        *h.backend.plain_token.lock() = "plain-tok-2".to_owned();
        let ws_mismatch = win
            .execute(
                "appendPlaintextRpcRequest",
                json!({
                    "workspaceId": h.ws.0,
                    "streamId": "ws-plain-ok:rpc:req:m1",
                    "payload": { "workspaceId": "other" }
                }),
            )
            .await
            .expect_err("workspace mismatch");
        assert_eq!(ws_mismatch.message, "plaintext_rpc_workspace_mismatch");

        win.execute(
            "appendPlaintextRpcRequest",
            json!({
                "workspaceId": h.ws.0,
                "streamId": "ws-plain-ok:rpc:req:m1",
                "payload": { "workspaceId": h.ws.0, "id": "1" }
            }),
        )
        .await
        .expect("append succeeds");
        assert_eq!(
            h.http.appended.lock()[0].0,
            "https://profile-streams.example/ds/lody/ws-plain-ok%3Arpc%3Areq%3Am1"
        );

        // observePlaintextRpcResponse with offset="-1" retries ensure once on 401, streams batch,
        // and emits terminal error on 410.
        {
            let mut st = h.http.state.lock();
            st.ensure_results
                .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
            st.ensure_results.push_back(Ok(()));
            let batch = serde_json::to_vec(&json!([{ "id": "r1", "ok": true }])).expect("batch");
            st.read_results.push_back(Ok(("42".to_owned(), batch)));
            st.read_results
                .push_back(Err(RpcStreamHttpError::new(410).into_port_error()));
        }
        *h.bridge.host_token.lock() = Some("host-bearer".to_owned());
        win.execute(
            "observePlaintextRpcResponse",
            json!({
                "workspaceId": h.ws.0,
                "observationId": OBS_1,
                "streamId": "ws-plain-ok:rpc:res:m1.client-1",
                "offset": "-1"
            }),
        )
        .await
        .expect("observe started");

        let batch_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("batch timeout")
            .expect("batch ev");
        assert_eq!(batch_ev.channel, DesktopChannel::Rpc);
        assert_eq!(batch_ev.payload["event"]["kind"], json!("batch"));
        assert_eq!(batch_ev.payload["event"]["nextOffset"], json!("42"));
        assert_eq!(batch_ev.payload["event"]["messages"][0]["id"], json!("r1"));

        let err_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("err timeout")
            .expect("err ev");
        assert_eq!(err_ev.payload["event"]["kind"], json!("error"));
        assert_eq!(err_ev.payload["event"]["status"], json!(410));
    }

    #[tokio::test]
    async fn encrypted_append_persistent_403_fails_after_single_auth_retry() {
        let h = RpcHarness::start("ws-rpc-403", encrypted_mode()).await;
        h.http.state.lock().default_append_err =
            Some(RpcStreamHttpError::new(403).into_port_error());
        let (win, _rx) = h.window();
        let err = win
            .execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": h.ws.0,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1", "userTurnId": "t1" },
                    "requestId": "req-disp-1",
                    "timeoutMs": 5000
                }),
            )
            .await
            .expect_err("persistent 403 must fail");
        assert_eq!(err.message, "rpc_stream_http_403");
        let append_calls = h
            .http
            .state
            .lock()
            .calls
            .iter()
            .filter(|c| c.starts_with("append:"))
            .count();
        assert_eq!(append_calls, 2);
        assert_eq!(
            h.e2ee.rejected_tokens.lock().as_slice(),
            &[None, Some("rpc-tok-1".to_owned())]
        );
    }

    #[tokio::test]
    async fn encrypted_rpc_timeout_covers_ensure_and_append() {
        let h_append = RpcHarness::start("ws-rpc-to-append", encrypted_mode()).await;
        h_append.http.stall_append.store(true, Ordering::Relaxed);
        let (win_append, _rx_append) = h_append.window();
        let dispatch_res = tokio::time::timeout(
            Duration::from_secs(2),
            win_append.execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": h_append.ws.0,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1", "userTurnId": "t1" },
                    "requestId": "req-disp-1",
                    "timeoutMs": 40
                }),
            ),
        )
        .await
        .expect("dispatch must respect timeoutMs during stalled append")
        .expect("timeout returns null");
        assert_eq!(dispatch_res, Value::Null);

        let h_ensure = RpcHarness::start("ws-rpc-to-ensure", encrypted_mode()).await;
        h_ensure.http.stall_ensure.store(true, Ordering::Relaxed);
        let (win_ensure, _rx_ensure) = h_ensure.window();
        let feat_res = tokio::time::timeout(
            Duration::from_secs(2),
            win_ensure.execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": h_ensure.ws.0,
                    "requestId": "feat-to-ensure",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 40
                }),
            ),
        )
        .await
        .expect("feature rpc must respect timeoutMs during stalled ensure")
        .expect("timeout returns ok:false");
        assert_eq!(feat_res["response"]["ok"], json!(false));
    }

    #[tokio::test]
    async fn encrypted_reader_backs_off_on_persistent_403_and_404_and_stops_on_lock() {
        for (ws_id, is_404) in [("ws-rpc-rd-403", false), ("ws-rpc-rd-404", true)] {
            let h = RpcHarness::start(ws_id, encrypted_mode()).await;
            if !is_404 {
                tokio::time::pause();
            }
            {
                let mut st = h.http.state.lock();
                if is_404 {
                    st.ensure_results.push_back(Ok(()));
                    st.default_read_err = Some(RpcStreamHttpError::new(404).into_port_error());
                    st.default_ensure_err = Some(RpcStreamHttpError::new(503).into_port_error());
                } else {
                    st.default_read_err = Some(RpcStreamHttpError::new(403).into_port_error());
                }
            }
            let (win, _rx) = h.window();
            win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
                .await
                .expect("warm");
            let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");
            let expected_initial = if is_404 { 1 } else { 2 };
            wait_for_count(&h.http.read_calls_tx, expected_initial).await;
            // Advance inside the 250ms first backoff window: must not tight-loop.
            tokio::time::advance(Duration::from_millis(120)).await;
            let reads_before_backoff = h
                .http
                .state
                .lock()
                .calls
                .iter()
                .filter(|c| c.starts_with("read:"))
                .count();
            assert_eq!(reads_before_backoff, expected_initial, "ws={ws_id}");

            // Advance past 250ms and inside the 500ms second backoff window -> exactly +1 read.
            tokio::time::advance(Duration::from_millis(130)).await;
            wait_for_count(&h.http.read_calls_tx, expected_initial + 1).await;
            tokio::time::advance(Duration::from_millis(150)).await;
            let reads_after_first_backoff = h
                .http
                .state
                .lock()
                .calls
                .iter()
                .filter(|c| c.starts_with("read:"))
                .count();
            assert_eq!(
                reads_after_first_backoff,
                expected_initial + 1,
                "ws={ws_id}"
            );

            // Locking the workspace stops the reader from making any further reads.
            h.runtime
                .event_bus()
                .emit(ClientEventKind::E2ee(E2eeState::Locked {
                    workspace_id: h.ws.clone(),
                }));
            channel.cancel.cancelled().await;
            let reads_at_lock = h
                .http
                .state
                .lock()
                .calls
                .iter()
                .filter(|c| c.starts_with("read:"))
                .count();
            tokio::time::advance(Duration::from_millis(600)).await;
            let reads_after_lock = h
                .http
                .state
                .lock()
                .calls
                .iter()
                .filter(|c| c.starts_with("read:"))
                .count();
            assert_eq!(reads_after_lock, reads_at_lock, "ws={ws_id}");
        }
    }

    #[tokio::test]
    async fn encrypted_rpc_content_token_enforces_lody_ec_bucket() {
        let base_ok = json!({
            "token": "rpc-tok-1",
            "bucketId": LODY_E2EE_STREAMS_BUCKET_ID,
            "gatewayBaseUrl": "https://streams.example",
            "expiresIn": 300
        });
        let ok =
            parse_encrypted_rpc_token(&base_ok, 1_760_000_000_000).expect("lody-ec must succeed");
        assert_eq!(ok.bucket_id, LODY_E2EE_STREAMS_BUCKET_ID);

        let invalid_cases = vec![
            ("legacy", json!("lody-e2ee-content")),
            ("plaintext", json!("lody")),
            ("empty", json!("")),
            ("null", Value::Null),
            ("number", json!(123)),
        ];
        for (case, bad_bucket) in invalid_cases {
            let mut bad = base_ok.clone();
            bad["bucketId"] = bad_bucket;
            let err = parse_encrypted_rpc_token(&bad, 1_760_000_000_000)
                .expect_err("invalid bucketId must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{case}");
            assert_eq!(err.message, "invalid encrypted content bucket", "{case}");
        }

        let mut missing = base_ok.clone();
        missing.as_object_mut().unwrap().remove("bucketId");
        let err = parse_encrypted_rpc_token(&missing, 1_760_000_000_000)
            .expect_err("missing bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "missing");
        assert_eq!(err.message, "invalid encrypted content bucket", "missing");

        let h = RpcHarness::start("ws-rpc-bad-bucket", encrypted_mode()).await;
        let mut legacy = base_ok;
        legacy["bucketId"] = json!("lody-e2ee-content");
        *h.e2ee.content_token_override.lock() = Some(legacy);
        let (win, _rx) = h.window();
        let err = win
            .execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
            .await
            .expect_err("legacy bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "invalid encrypted content bucket");
        assert!(h.http.state.lock().calls.is_empty());
    }

    #[tokio::test]
    async fn plaintext_rpc_token_cache_is_runtime_scoped_and_cleared_on_evict_and_stop() {
        let h1 = RpcHarness::start("ws-plain-scope", WorkspaceSecurityMode::Plaintext).await;
        let h2 = RpcHarness::start("ws-plain-scope", WorkspaceSecurityMode::Plaintext).await;
        *h1.backend.plain_token.lock() = "acct1-tok-1".to_owned();
        *h2.backend.plain_token.lock() = "acct2-tok-1".to_owned();

        let (win1, _rx1) = h1.window();
        let (win2, _rx2) = h2.window();
        win1.execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
        )
        .await
        .expect("win1 ensure");
        win2.execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h2.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
        )
        .await
        .expect("win2 ensure");
        assert!(
            h1.http
                .state
                .lock()
                .calls
                .iter()
                .any(|c| c.starts_with("ensure:acct1-tok-1:"))
        );
        assert!(
            h2.http
                .state
                .lock()
                .calls
                .iter()
                .any(|c| c.starts_with("ensure:acct2-tok-1:"))
        );

        // Changing backend token while still attached reuses cached token within TTL,
        // whereas detach (evict_workspace) clears it.
        *h1.backend.plain_token.lock() = "acct1-tok-2".to_owned();
        win1.execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
        )
        .await
        .expect("cached ensure");
        assert!(
            !h1.http
                .state
                .lock()
                .calls
                .iter()
                .any(|c| c.starts_with("ensure:acct1-tok-2:"))
        );

        h1.runtime.detach_workspace(&h1.ws).expect("detach");
        assert!(h1.runtime.plaintext_rpc_tokens.lock().is_empty());
        h1.runtime
            .attach_workspace(&h1.ws, Some(WorkspaceSecurityMode::Plaintext))
            .await
            .expect("reattach");
        win1.execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
        )
        .await
        .expect("post-detach ensure");
        assert!(
            h1.http
                .state
                .lock()
                .calls
                .iter()
                .any(|c| c.starts_with("ensure:acct1-tok-2:"))
        );

        // Runtime stop() also clears cached plaintext RPC tokens.
        *h1.backend.plain_token.lock() = "acct1-tok-3".to_owned();
        h1.runtime.stop().await.expect("stop");
        assert!(h1.runtime.plaintext_rpc_tokens.lock().is_empty());
        h1.runtime
            .start(ClientStartConfig {
                server_profile: h1.backend.profile.clone(),
                base_data_dir: std::env::temp_dir().join(format!(
                    "lody-rpc-restart-{}-{}",
                    std::process::id(),
                    h1.ws.0
                )),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("restart");
        h1.runtime
            .attach_workspace(&h1.ws, Some(WorkspaceSecurityMode::Plaintext))
            .await
            .expect("reattach after stop");
        win1.execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
        )
        .await
        .expect("post-stop ensure");
        assert!(
            h1.http
                .state
                .lock()
                .calls
                .iter()
                .any(|c| c.starts_with("ensure:acct1-tok-3:"))
        );
    }

    #[tokio::test]
    async fn encrypted_rpc_channel_terminates_on_watcher_lag() {
        let h = RpcHarness::start("ws-rpc-lag", encrypted_mode()).await;
        let (win, _rx) = h.window();
        win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
            .await
            .expect("warm");
        let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

        // Overflow the broadcast channel capacity (256) so the watcher receives Lagged(_).
        for i in 0..300 {
            drop(h.runtime.event_bus().emit(ClientEventKind::Status(
                crate::port::ClientStatus::Ready {
                    active_workspace: Some(WorkspaceId(format!("ws-other-{i}"))),
                },
            )));
        }
        tokio::time::timeout(Duration::from_secs(2), channel.cancel.cancelled())
            .await
            .expect("lagged lifecycle watcher must terminate channel");
        assert_eq!(
            channel.dead_error().map(|e| e.message),
            Some("e2ee_rpc_closed".to_owned())
        );
    }

    #[tokio::test]
    async fn register_pending_rejects_duplicate_and_drop_only_clears_owned_slot() {
        let h = RpcHarness::start("ws-rpc-dup", encrypted_mode()).await;
        let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

        let (mut rx1, guard1) = channel
            .register_pending("req-dup")
            .expect("first registration");
        let dup_err = channel
            .register_pending("req-dup")
            .err()
            .expect("duplicate in-flight request_id must return Conflict");
        assert_eq!(dup_err.kind, PortErrorKind::Conflict);

        // Existing waiter still owns the slot and receives frames.
        {
            let pending = channel.pending.lock();
            let (_, tx) = pending.get("req-dup").expect("slot present");
            tx.try_send("frame-1".to_owned()).expect("send");
        }
        assert_eq!(rx1.recv().await.as_deref(), Some("frame-1"));

        // Dropping an older guard after the slot has been replaced by a newer registration
        // must not remove the newer registration.
        let (tx_new, mut rx_new) = mpsc::channel(4);
        channel
            .pending
            .lock()
            .insert("req-dup".to_owned(), (u64::MAX, tx_new));
        drop(guard1);
        assert!(
            channel.pending.lock().contains_key("req-dup"),
            "stale guard drop must not remove newer registration"
        );
        {
            let pending = channel.pending.lock();
            let (_, tx) = pending.get("req-dup").expect("new slot intact");
            tx.try_send("frame-2".to_owned()).expect("send new");
        }
        assert_eq!(rx_new.recv().await.as_deref(), Some("frame-2"));
    }

    #[tokio::test]
    async fn spawn_reader_exits_on_terminal_locked_and_upgrade_required_token_errors() {
        for (ws_id, err_kind, err_msg) in [
            (
                "ws-rpc-term-lock",
                PortErrorKind::Forbidden,
                "e2ee_not_open",
            ),
            (
                "ws-rpc-term-upg",
                PortErrorKind::Forbidden,
                "e2ee_upgrade-required",
            ),
        ] {
            let h = RpcHarness::start(ws_id, encrypted_mode()).await;
            if ws_id == "ws-rpc-term-lock" {
                tokio::time::pause();
            }
            {
                let mut st = h.http.state.lock();
                st.read_results
                    .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
            }
            let (win, _rx) = h.window();
            win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
                .await
                .expect("warm");
            let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

            // Initial warm succeeds; the 401 read invalidates the cached token, causing
            // spawn_reader's next get_token() call to hit the terminal error.
            *h.e2ee.content_token_err.lock() = Some(PortError::new(err_kind, err_msg));
            tokio::time::timeout(Duration::from_secs(2), channel.cancel.cancelled())
                .await
                .expect("spawn_reader must terminate channel on terminal get_token error");
            let calls_at_exit = h.e2ee.rejected_tokens.lock().len();
            tokio::time::advance(Duration::from_secs(12)).await;
            assert_eq!(
                h.e2ee.rejected_tokens.lock().len(),
                calls_at_exit,
                "spawn_reader must not retry get_token after terminal error ({err_msg})"
            );
            assert_eq!(
                channel.dead_error().map(|e| e.message),
                Some(err_msg.to_owned())
            );
        }
    }

    #[tokio::test]
    async fn send_encrypted_dispatch_reuses_valid_prepared_and_falls_back_when_absent_or_mismatched()
     {
        let h = RpcHarness::start("ws-rpc-prep-reuse", encrypted_mode()).await;
        let (win, _rx) = h.window();

        // 1. Valid prepared matching requestId + targetMachineId avoids calling desktop_prepare_dispatch.
        {
            let mut st = h.http.state.lock();
            let batch = serde_json::to_vec(&json!([
                { "id": "req-reused-1", "frame": "ack-frame" }
            ]))
            .expect("batch");
            st.read_results.push_back(Ok(("1".to_owned(), batch)));
        }
        let ack = win
            .execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": h.ws.0,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1", "userTurnId": "t1" },
                    "requestId": "req-reused-1",
                    "prepared": {
                        "requestId": "req-reused-1",
                        "targetMachineId": "m-1",
                        "frameHex": "cafebabe",
                        "requesterDevice": "c".repeat(64),
                        "requesterDeviceId": dev_id(),
                        "expiresAt": 0,
                    },
                    "timeoutMs": 5000
                }),
            )
            .await
            .expect("reused prepared dispatch must succeed");
        assert_eq!(ack["accepted"], json!(true));
        assert_eq!(
            h.e2ee.prepare_dispatch_calls.load(Ordering::Relaxed),
            0,
            "desktop_prepare_dispatch must not run when matching prepared envelope is provided"
        );
        assert_eq!(h.http.appended.lock()[0].2["frame"], json!("cafebabe"));

        // 2. Missing or mismatched prepared falls back cleanly to desktop_prepare_dispatch.
        wait_for_count(&h.http.read_calls_tx, 2).await;
        {
            let mut st = h.http.state.lock();
            let batch = serde_json::to_vec(&json!([
                { "id": "req-disp-1", "frame": "ack-frame" }
            ]))
            .expect("batch");
            st.read_results.push_back(Ok(("2".to_owned(), batch)));
        }
        let win_fallback = Arc::clone(&win);
        let fallback_payload = json!({
            "workspaceId": h.ws.0,
            "targetMachineId": "m-1",
            "input": { "sessionId": "s1", "userTurnId": "t2" },
            "requestId": "req-disp-1",
            "prepared": {
                "requestId": "req-other",
                "targetMachineId": "m-1",
                "frameHex": "bad0",
                "requesterDeviceId": dev_id(),
            },
            "timeoutMs": 5000
        });
        let fallback_fut = tokio::spawn(async move {
            win_fallback
                .execute("sendEncryptedDispatch", fallback_payload)
                .await
        });
        wait_for_count(&h.http.append_calls_tx, 2).await;
        h.http.read_wait.notify_one();
        let ack_fallback = fallback_fut
            .await
            .expect("join")
            .expect("mismatched prepared must fall back to desktop_prepare_dispatch");
        assert_eq!(ack_fallback["accepted"], json!(true));
        assert_eq!(h.e2ee.prepare_dispatch_calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn plaintext_rpc_token_inflight_generation_fence_drops_stale_writeback() {
        let h = RpcHarness::start("ws-plain-gen-fence", WorkspaceSecurityMode::Plaintext).await;
        *h.bridge.host_token.lock() = Some("acct-1-bearer".to_owned());
        *h.backend.plain_token.lock() = "acct-1-stale-token".to_owned();
        h.bridge.auth_token_gate_once.store(true, Ordering::Release);

        // Start an in-flight get_plaintext_token() for account 1 and pause inside host_bridge.
        let rt_inflight = Arc::clone(&h.runtime);
        let ws_inflight = h.ws.clone();
        let inflight =
            tokio::spawn(
                async move { get_plaintext_token(&rt_inflight, &ws_inflight, None).await },
            );
        h.bridge.auth_token_entered.notified().await;

        // Account switches rapidly via stop() + start() + attach_workspace() while inflight is pending.
        h.runtime.stop().await.expect("stop");
        *h.bridge.host_token.lock() = Some("acct-2-bearer".to_owned());
        *h.backend.plain_token.lock() = "acct-2-fresh-token".to_owned();
        h.runtime
            .start(ClientStartConfig {
                server_profile: h.profile.clone(),
                base_data_dir: h.dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("restart");
        h.runtime
            .attach_workspace(&h.ws, Some(WorkspaceSecurityMode::Plaintext))
            .await
            .expect("reattach");

        // Unblock the stale account-1 request. Its returned token MUST NOT populate the cache.
        h.bridge.auth_token_release.notify_one();
        let stale_res = inflight.await.expect("join").expect("stale request ok");
        assert_eq!(stale_res.token.as_str(), "acct-1-stale-token");
        assert!(
            h.runtime.plaintext_rpc_tokens.lock().is_empty(),
            "stale in-flight plaintext token must not be written back after stop/start generation bump"
        );

        // Next call fetches and caches account 2's fresh token.
        let fresh = get_plaintext_token(&h.runtime, &h.ws, None)
            .await
            .expect("fresh token");
        assert_eq!(fresh.token.as_str(), "acct-2-fresh-token");
    }
}
