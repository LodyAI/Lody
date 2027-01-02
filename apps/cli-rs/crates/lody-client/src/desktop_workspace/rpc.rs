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

fn is_access_loss_code(code: lody_ports::ErrorCode) -> bool {
    matches!(
        code,
        lody_ports::ErrorCode::E2eeDeviceRevoked | lody_ports::ErrorCode::E2eeMemberRemoved
    )
}

fn is_access_loss_err(err: &PortError) -> bool {
    is_access_loss_code(err.code())
}

fn is_terminal_reader_token_err(err: &PortError) -> bool {
    matches!(
        err.code(),
        lody_ports::ErrorCode::E2eeDeviceRevoked
            | lody_ports::ErrorCode::E2eeMemberRemoved
            | lody_ports::ErrorCode::E2eeNotOpen
            | lody_ports::ErrorCode::E2eeWorkspaceLocked
            | lody_ports::ErrorCode::E2eeRpcClosed
            | lody_ports::ErrorCode::E2eeUpgradeRequired
            | lody_ports::ErrorCode::E2eeMissingBinding
            | lody_ports::ErrorCode::E2eeNotEncrypted
            | lody_ports::ErrorCode::E2eeNotPinned
            | lody_ports::ErrorCode::E2eeCustodyNotInitialized
            | lody_ports::ErrorCode::E2eeCustodyEmpty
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
        return Err(PortError::with_code(
            lody_ports::ErrorCode::E2eeUpgradeRequired,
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
    dead_reason: Mutex<Option<(lody_ports::ErrorCode, String)>>,
}

impl EncryptedRpcChannel {
    fn kill(&self, code: lody_ports::ErrorCode, reason: &str) {
        {
            let mut dead = self.dead_reason.lock();
            if dead.is_none() {
                *dead = Some((code, reason.to_owned()));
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
        self.dead_reason
            .lock()
            .as_ref()
            .map(|(code, reason)| PortError::with_code(*code, reason.clone()))
    }

    async fn get_token(&self, rejected_token: Option<&str>) -> PortResult<CachedToken> {
        let runtime = self.runtime.upgrade().ok_or_else(|| {
            PortError::with_code(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed")
        })?;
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
            req.as_object_mut()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "streams token request must be a JSON object",
                    )
                })?
                .insert("rejectedToken".to_owned(), json!(rej));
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
                    self.kill(err.code(), &err.message);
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
    fn cancel_token(&self) -> Option<&CancellationToken> {
        None
    }
    fn closed_error(&self) -> PortError {
        PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")
    }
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

    fn cancel_token(&self) -> Option<&CancellationToken> {
        Some(&self.channel.cancel)
    }

    fn closed_error(&self) -> PortError {
        self.channel
            .dead_error()
            .unwrap_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed"))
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
                let delay = Duration::from_millis(150 * (attempt as u64));
                if let Some(cancel) = source.cancel_token() {
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Err(source.closed_error()),
                        () = tokio::time::sleep(delay) => {}
                    }
                } else {
                    tokio::time::sleep(delay).await;
                }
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
        if let Some(err) = self.dead_error() {
            return Err(err);
        }
        if init_guard.is_some() {
            return Ok(());
        }
        // Subscribe before HTTP setup so a close event during ensure/tail cannot be missed.
        let (event_rx, readers_closed_rx) = {
            let Some(runtime) = self.runtime.upgrade() else {
                self.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                return Err(self.dead_error().unwrap_or_else(|| {
                    PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")
                }));
            };
            (
                runtime.event_bus().subscribe(),
                runtime.e2ee_engine().subscribe_desktop_readers_closed(),
            )
        };
        let res_stream_id = self.response_stream_id();
        let source = EncryptedGrantSource {
            channel: self,
            runtime_for_halt: None,
        };
        let offset = ensure_stream_with_auth(&*self.http, &source, &res_stream_id, true)
            .await?
            .unwrap_or_else(default_offset);
        if self.cancel.is_cancelled() || !self.is_runtime_live() {
            self.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
            return Err(self
                .dead_error()
                .unwrap_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_rpc_closed")));
        }
        *init_guard = Some(offset.clone());
        self.spawn_lifecycle_watcher(event_rx, readers_closed_rx);
        self.spawn_reader(offset);
        Ok(())
    }

    fn is_runtime_live(&self) -> bool {
        let Some(runtime) = self.runtime.upgrade() else {
            return false;
        };
        runtime.is_workspace_connected(&self.workspace_id)
            && runtime
                .e2ee_engine()
                .is_workspace_unlocked(&self.workspace_id)
            && runtime
                .e2ee_engine()
                .has_open_desktop_reader(&self.workspace_id)
    }

    fn spawn_lifecycle_watcher(
        self: &Arc<Self>,
        mut rx: tokio::sync::broadcast::Receiver<crate::port::ClientEvent>,
        mut readers_closed_rx: Option<tokio::sync::broadcast::Receiver<WorkspaceId>>,
    ) {
        let channel = Arc::clone(self);
        lody_task_scope::spawn_named("desktop_workspace.e2ee_rpc_lifecycle", async move {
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
                                    channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                    return;
                                }
                                ClientEventKind::Catalog(CatalogEvent::WorkspaceDetached {
                                    workspace_id,
                                }) if workspace_id == channel.workspace_id => {
                                    channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                    return;
                                }
                                _ => {}
                            },
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                if !channel.is_runtime_live() {
                                    channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                    return;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                return;
                            }
                        }
                    }
                    closed = async {
                        match readers_closed_rx.as_mut() {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        match closed {
                            Ok(ws) if ws == channel.workspace_id => {
                                let still_open = channel.runtime.upgrade().is_some_and(|rt| {
                                    rt.e2ee_engine()
                                        .has_open_desktop_reader(&channel.workspace_id)
                                });
                                if !still_open {
                                    channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                    return;
                                }
                            }
                            Ok(_) => {}
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                let still_open = channel.runtime.upgrade().is_some_and(|rt| {
                                    rt.e2ee_engine()
                                        .has_open_desktop_reader(&channel.workspace_id)
                                });
                                if !still_open {
                                    channel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                                    return;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                readers_closed_rx = None;
                            }
                        }
                    }
                }
            }
        });
    }

    fn spawn_reader(self: &Arc<Self>, initial_offset: String) {
        let channel = Arc::clone(self);
        lody_task_scope::spawn_named("desktop_workspace.e2ee_rpc_reader", async move {
            struct ReaderExitGuard(Arc<EncryptedRpcChannel>);
            impl Drop for ReaderExitGuard {
                fn drop(&mut self) {
                    if !self.0.cancel.is_cancelled() {
                        self.0
                            .kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
                    }
                }
            }
            let _exit_guard = ReaderExitGuard(Arc::clone(&channel));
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
                        channel.kill(err.code(), &err.message);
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
        });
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
    backend.observe_streams_grant(&format!("rpc:{}", ws.0), &grant);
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
            && runtime.is_workspace_connected(ws)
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
#[path = "rpc_tests.rs"]
mod tests;
