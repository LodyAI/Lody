//! Machine RPC over JSON Durable Streams. Repo's document transport cannot append
//! JSON messages. Use the same engine, scoped grants and custody as its RepoClient.
pub mod plain_reads;
use crate::rooms::{LODY_E2EE_STREAMS_BUCKET_ID, LODY_STREAMS_BUCKET_ID};
use crate::{ClientE2eeEngine, LoroE2eeRuntimeEngine, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use lody_core::e2ee::rpc_secret::{
    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES, E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES,
    E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES, e2ee_code_collab_v3_request_envelope_bytes,
    is_code_collab_v3_e2ee_method,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
    encode_uri_component,
};
use loro_e2ee::{
    CustodyContainer, KekCustody,
    custody::{open_device_secrets, open_installed_epoch},
    custody_kek_aad,
};
use loro_e2ee_core::{
    ProtocolProfile,
    content::{self, ContentPurpose},
    pq_sig::derive_device_p384_key,
    protocol::{epoch::custody::NodeDeviceKind, ledger::types::DeviceKind},
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use std::{
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use zeroize::Zeroizing;

/// The only methods this client can put on either Streams lane. The integration
/// test checks this admission boundary against the TypeScript method enum.
pub const FEATURE_METHODS: &[&str] = &[
    "machine/ping",
    "local-project/control",
    "local-project/git-state",
    "file/list-dir",
    "file/preview",
    "file/download-chunk",
    "code-collab/list-dir",
    "code-collab/open-diff-manifest",
    "code-collab/read-blob",
    "code-collab/v3-query",
    "code-collab/v3-read",
    "code-collab/v3-diff",
    "code-collab/v3-diff-read",
    "code-collab/open-turn-diff",
    "code-collab/open-current-diff",
    "code-collab/open-all-changes-diff",
    "session/cancel",
    "session/steer",
    "session/dispatch-turn",
    "session/fork",
    "session/generate-title",
    "session/edit-and-resend",
    "session/preview-status",
    "session/preview-revoke",
    "session/preview-create",
    "session/live-status",
    "session/automation-control",
    "machine/agent-config",
    "machine/acp-capabilities-refresh",
    "machine/acp-capabilities-refresh-cancel",
    "machine/acp-authenticate",
    "machine/acp-binary-status",
    "machine/acp-binary-install",
    "machine/provider-rate-limits-refresh",
    "machine/pi-extensions",
    "machine/git-host-control",
    "machine/preview-control",
    "machine/automation-control",
    "ios-simulator/control",
    "android-emulator/control",
    "local-project/list-branches",
    "project/probe-local-member",
];

/// Host-owned HTTP adapter. No request replay, including after an ambiguous POST.
#[async_trait]
pub trait RpcStreamsHttp: Send + Sync {
    /// Create an application/json stream if absent.
    async fn ensure(&self, url: &str, token: &str) -> PortResult<()>;
    /// Capture the current response tail before submitting to a shared channel.
    async fn tail(&self, url: &str, token: &str) -> PortResult<String>;
    /// Append exactly one pre-encoded application/json object without reserialization.
    async fn append(&self, url: &str, token: &str, body: Vec<u8>) -> PortResult<()>;
    /// Preserve the raw JSON batch so each response can be charged its actual wire size.
    async fn read(&self, url: &str, token: &str, offset: &str) -> PortResult<(String, Vec<u8>)>;
}

/// Weak ownership breaks the engine -> host -> RPC -> engine cycle at shutdown.
pub struct StreamsRemoteMachineRpc {
    engine: Weak<LoroE2eeRuntimeEngine>,
    http: Arc<dyn RpcStreamsHttp>,
    timeout: Duration,
}

fn rejected() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "remote_rpc_authority_invalid")
}
fn invalid() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "invalid_remote_rpc_response")
}

fn remote_error(code: Option<&str>) -> PortError {
    let code = code
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        })
        .unwrap_or("remote_rpc_failed");
    let kind = match code {
        "permission_denied" | "forbidden" | "e2ee_rpc_denied" => PortErrorKind::Forbidden,
        "invalid_params" | "invalid_request" => PortErrorKind::InvalidInput,
        "not_found" => PortErrorKind::NotFound,
        "unsupported_method" | "method_not_found" => PortErrorKind::CapabilityUnavailable,
        "timeout" | "rpc_timeout" | "rpc_pre_send_timeout" => PortErrorKind::Timeout,
        "conflict" => PortErrorKind::Conflict,
        _ => PortErrorKind::Unavailable,
    };
    PortError::new(kind, code)
}

fn map_post_send_transport_err(err: PortError) -> PortError {
    if matches!(
        err.kind,
        PortErrorKind::Timeout | PortErrorKind::Unavailable
    ) {
        remote_error(Some("rpc_timeout"))
    } else {
        err
    }
}

struct Call<'a> {
    ws: &'a WorkspaceId,
    mid: &'a MachineId,
    method: &'a str,
    id: &'a str,
    params: Value,
    owner: Option<String>,
}

fn request_owner(method: &str, params: &mut Value) -> PortResult<Option<String>> {
    if !method.starts_with("file/") && !method.starts_with("code-collab/") {
        return Ok(None);
    }
    let hint = params
        .as_object_mut()
        .and_then(|p| p.remove("ownerSessionId"));
    let valid = match method {
        "code-collab/v3-query" => lody_ports::CodeCollabV3QueryRequest::deserialize(&*params)
            .is_ok_and(|p| lody_ports::validate_v3_query_request_with_file(&p)),
        "code-collab/v3-read" => lody_ports::CodeCollabV3ReadRequest::deserialize(&*params)
            .is_ok_and(|p| lody_ports::validate_v3_read_request(&p)),
        "code-collab/v3-diff" => lody_ports::parse_v3_diff_request(params).is_ok(),
        "code-collab/v3-diff-read" => lody_ports::parse_v3_diff_read_request(params).is_ok(),
        _ => true,
    };
    if !valid {
        return Err(remote_error(Some("invalid_request")));
    }
    hint.as_ref()
        .unwrap_or(&params["sessionId"])
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| Some(s.to_owned()))
        .ok_or_else(rejected)
}

fn request_part_count(method: &str, input_bytes: usize) -> PortResult<usize> {
    let count = input_bytes.div_ceil(PAGE);
    if !(1..=128).contains(&count)
        || (is_code_collab_v3_e2ee_method(method)
            && (count != 1
                || e2ee_code_collab_v3_request_envelope_bytes(method.len(), input_bytes)
                    .is_none_or(|size| size > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)))
    {
        return Err(remote_error(Some("e2ee_feature_size")));
    }
    Ok(count)
}

fn encode_envelope(envelope: &Value, v3: bool) -> PortResult<Vec<u8>> {
    let body = serde_json::to_vec(envelope).map_err(|_| invalid())?;
    if v3 && body.len() > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES {
        return Err(remote_error(Some("e2ee_feature_size")));
    }
    Ok(body)
}

#[derive(Debug, Clone, PartialEq)]
enum ResponseBatchItem {
    Record(Value),
    BadMatchingV3,
}

// A device response stream multiplexes unrelated calls, including old large
// messages. Retain matching candidates and count malformed/oversized/non-hex
// matching entries toward `skipped_bad_frames` instead of aborting the batch
// (`REQ-SYNC-09`), allowing `open_classified` to cryptographically reject
// spoofed frames and accept the genuine machine reply.
struct SingleResponse<'a>(&'a str);

impl<'de> serde::de::Visitor<'de> for SingleResponse<'_> {
    type Value = Vec<ResponseBatchItem>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("an array of RPC responses")
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        #[derive(Deserialize)]
        struct Header<'a> {
            #[serde(borrow)]
            id: std::borrow::Cow<'a, str>,
        }

        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Envelope {
            id: String,
            frame: String,
        }

        let mut selected = Vec::new();
        let mut bad_matching = 0usize;
        let bad_cap = MAX_SKIPPED_BAD_FRAMES_PER_CALL.saturating_add(1);
        while let Some(item) = seq.next_element::<&RawValue>()? {
            let raw = item.get();
            // Shared device response stream multiplexes unrelated calls: skip any non-object,
            // missing-`id`, or malformed unrelated record without aborting the batch (`REQ-SYNC-09`).
            let Ok(header) = serde_json::from_str::<Header>(raw) else {
                continue;
            };
            if header.id != self.0 {
                continue;
            }
            if raw.len() > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES {
                bad_matching = bad_matching.saturating_add(1);
                if bad_matching <= bad_cap {
                    selected.push(ResponseBatchItem::BadMatchingV3);
                }
                continue;
            }
            let Ok(Envelope { id, frame }) = serde_json::from_str::<Envelope>(raw) else {
                bad_matching = bad_matching.saturating_add(1);
                if bad_matching <= bad_cap {
                    selected.push(ResponseBatchItem::BadMatchingV3);
                }
                continue;
            };
            if !frame
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            {
                bad_matching = bad_matching.saturating_add(1);
                if bad_matching <= bad_cap {
                    selected.push(ResponseBatchItem::BadMatchingV3);
                }
                continue;
            }
            selected.push(ResponseBatchItem::Record(json!({"id":id, "frame":frame})));
        }
        Ok(selected)
    }
}

struct DefensiveObjectBatch;

impl<'de> serde::de::Visitor<'de> for DefensiveObjectBatch {
    type Value = Vec<ResponseBatchItem>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("an array of RPC response objects")
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut out = Vec::new();
        while let Some(item) = seq.next_element::<&RawValue>()? {
            if let Ok(val @ Value::Object(_)) = serde_json::from_str::<Value>(item.get()) {
                out.push(ResponseBatchItem::Record(val));
            }
        }
        Ok(out)
    }
}

fn response_batch(bytes: &[u8], v3_id: Option<&str>) -> PortResult<Vec<ResponseBatchItem>> {
    use serde::Deserializer;
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let bad_batch = |_| remote_error(Some("rpc_invalid_batch"));
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let records = match v3_id {
        Some(id) => decoder
            .deserialize_seq(SingleResponse(id))
            .map_err(bad_batch)?,
        None => decoder
            .deserialize_seq(DefensiveObjectBatch)
            .map_err(bad_batch)?,
    };
    decoder.end().map_err(bad_batch)?;
    Ok(records)
}

impl StreamsRemoteMachineRpc {
    /// Uses the production engine's authenticated control backend and clock.
    pub fn new(engine: &Arc<LoroE2eeRuntimeEngine>, http: Arc<dyn RpcStreamsHttp>) -> Self {
        Self {
            engine: Arc::downgrade(engine),
            http,
            timeout: Duration::from_secs(30),
        }
    }

    /// Configure the overall deadline, including grant acquisition and append.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Whole-call budget, including grant acquisition, append and the machine's work.
    /// Long machine operations get the budgets their senders use; everything else
    /// keeps the configured default.
    fn deadline(&self, method: &str) -> Duration {
        match method {
            "session/fork" | "session/edit-and-resend" | "local-project/control" => {
                Duration::from_secs(120)
            }
            "session/generate-title" => Duration::from_secs(70),
            // The sender's own budget for starting a preview tunnel (WebView `createPreview`).
            "session/preview-create" => Duration::from_secs(290),
            "session/dispatch-turn" => Duration::from_secs(3).min(self.timeout),
            _ => self.timeout,
        }
    }

    async fn send(
        &self,
        call: Call<'_>,
        encrypted_only: bool,
        append_started: &AtomicBool,
    ) -> PortResult<RemoteFeatureRpcReply> {
        let engine = self.engine.upgrade().ok_or_else(rejected)?;
        let ws = call.ws;
        let mode = engine.workspace_security_mode(ws);
        let (grant, bucket) = match &mode {
            WorkspaceSecurityMode::Plaintext if !encrypted_only => (
                engine
                    .control_backend
                    .streams_tokens()
                    .mint_streams_sync_token(ws)
                    .await?,
                LODY_STREAMS_BUCKET_ID,
            ),
            WorkspaceSecurityMode::Encrypted { genesis_hash } => (
                engine.content_grant(ws, genesis_hash).await?,
                LODY_E2EE_STREAMS_BUCKET_ID,
            ),
            _ => return Err(rejected()),
        };
        let now = engine.clock.now_epoch_ms().as_u64();
        let base = url::Url::parse(&grant.sync_url).map_err(|_| rejected())?;
        if grant.token.trim().is_empty()
            || grant.expires_at_epoch_ms <= now
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || !(base.scheme() == "https"
                || (base.scheme() == "http"
                    && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        {
            return Err(rejected());
        }
        let stream = |id: &str| {
            format!(
                "{}/ds/{bucket}/{}",
                base.as_str().trim_end_matches('/'),
                encode_uri_component(id)
            )
        };
        let token = &grant.token;
        let mut crypto = None;
        let (req, res, frames) = if let WorkspaceSecurityMode::Encrypted { genesis_hash } = &mode {
            let sealed = EncryptedCall::prepare(&engine, &call, genesis_hash, now).await?;
            let req = format!("{}:e2ee-rpc:req:{}", ws.0, B64.encode(&call.mid.0));
            let res = format!("{}:e2ee-rpc:res:{}", ws.0, hex::encode(sealed.0.sender));
            crypto = Some(sealed.0);
            (req, res, sealed.1)
        } else {
            let res = format!(
                "{}:rpc:res:{}",
                ws.0,
                hex::encode(crate::util::random_bytes::<16>()?)
            );
            let params = if let Some(owner) = &call.owner {
                OwnerCipher::new(owner)?.seal(&call.params)?
            } else {
                call.params.clone()
            };
            let expires =
                now.saturating_add(self.deadline(call.method).as_millis().min(300_000) as u64);
            let frame = json!({"jsonrpc":"2.0","rpcVersion":"1","id":call.id,"method":call.method,
                "workspaceId":ws.0,"machineId":call.mid.0,"replyTo":res,"params":params,"sentAt":now,"expiresAt":expires});
            (
                format!("{}:rpc:req:{}", ws.0, call.mid.0),
                res,
                vec![encode_envelope(&frame, false)?],
            )
        };
        let (req, res) = (stream(&req), stream(&res));
        self.http.ensure(&res, token).await?;
        self.http.ensure(&req, token).await?;
        let mut offset = if crypto.is_some() {
            self.http.tail(&res, token).await?
        } else {
            "-1".to_owned()
        };
        for frame in frames {
            if engine.workspace_security_mode(ws) != mode {
                return Err(rejected());
            }
            if let Some(c) = &crypto {
                c.recheck(&engine, ws).await?;
            }
            append_started.store(true, Ordering::Release);
            self.http
                .append(&req, token, frame)
                .await
                .map_err(map_post_send_transport_err)?;
        }
        let mut skipped_bad_frames: usize = 0;
        loop {
            let (next, batch) = self
                .http
                .read(&res, token, &offset)
                .await
                .map_err(map_post_send_transport_err)?;
            if engine.workspace_security_mode(ws) != mode {
                return Err(rejected());
            }
            let v3_id = crypto.as_ref().filter(|c| c.v3).map(|c| c.id.as_str());
            for item in response_batch(&batch, v3_id)? {
                let reply = match item {
                    ResponseBatchItem::Record(val) => val,
                    ResponseBatchItem::BadMatchingV3 => {
                        skipped_bad_frames = skipped_bad_frames.saturating_add(1);
                        if skipped_bad_frames > MAX_SKIPPED_BAD_FRAMES_PER_CALL {
                            return Err(rejected());
                        }
                        continue;
                    }
                };
                let (responder, mut result) = if let Some(c) = crypto.as_mut() {
                    if reply["id"] != c.id {
                        continue;
                    }
                    let result = match c.open_classified(&reply) {
                        EncryptedOpenOutcome::Complete(val) => val,
                        EncryptedOpenOutcome::PendingPage => continue,
                        EncryptedOpenOutcome::AuthenticatedError(err) => return Err(err),
                        EncryptedOpenOutcome::UnauthenticatedOrMalformed => {
                            skipped_bad_frames = skipped_bad_frames.saturating_add(1);
                            if skipped_bad_frames > MAX_SKIPPED_BAD_FRAMES_PER_CALL {
                                return Err(rejected());
                            }
                            continue;
                        }
                    };
                    c.recheck(&engine, ws).await?;
                    (hex::encode(c.peer), result)
                } else {
                    if reply["id"] != call.id {
                        continue;
                    }
                    if reply["machineId"] != call.mid.0
                        || reply["rpcVersion"] != "1"
                        || reply["jsonrpc"] != "2.0"
                        || reply["method"] != call.method
                        || reply.get("error").is_some() == reply.get("result").is_some()
                    {
                        return Err(invalid());
                    }
                    if let Some(error) = reply.get("error") {
                        return Err(remote_error(error["code"].as_str()));
                    }
                    let result = if let Some(owner) = &call.owner {
                        OwnerCipher::new(owner)?.open(&reply["result"])?
                    } else {
                        reply["result"].clone()
                    };
                    (String::new(), result)
                };
                if call.method == "local-project/control" {
                    if result["ok"] != true {
                        return Err(remote_error(result["code"].as_str()));
                    }
                    if result["type"] != call.params["request"]["type"]
                        || result.get("result").is_none()
                    {
                        return Err(invalid());
                    }
                    result = result["result"].take();
                }
                return Ok(RemoteFeatureRpcReply {
                    responder_device_id: responder,
                    result,
                });
            }
            if next.is_empty() {
                return Err(invalid());
            }
            offset = next;
        }
    }
}

#[async_trait]
impl RemoteMachineRpcPort for StreamsRemoteMachineRpc {
    async fn send_feature_rpc(
        &self,
        ws: &WorkspaceId,
        mid: &MachineId,
        id: &str,
        method: &str,
        mut params: Value,
        intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        if !FEATURE_METHODS.contains(&method) {
            return Err(remote_error(Some("unsupported_method")));
        }
        if ws.0.is_empty()
            || ws.0.len() > 128
            || !ws
                .0
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || mid.0.trim().is_empty()
            || mid.0.len() > 256
            || mid.0.contains(['/', ':', '\0'])
            || mid.0.contains("..")
            || id.trim().is_empty()
            || !params.is_object()
        {
            return Err(remote_error(Some("invalid_request")));
        }
        // Turn control supplies a durable request id and the send queue calls
        // the assistant turn targetTurnId. Normalize only these known fields.
        if method == "session/cancel" {
            let cancel = params.as_object_mut().and_then(|p| p.remove("requestId"));
            if let Some(id) = cancel.filter(|v| v.is_string()) {
                params["cancelId"] = id;
            }
        }
        if method == "session/steer" && params.get("expectedTurnId").is_none() {
            let target = params
                .get("targetTurnId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| remote_error(Some("invalid_request")))?;
            let engine = self.engine.upgrade().ok_or_else(rejected)?;
            params = json!({"sessionId":params["sessionId"],"userTurnId":params["userTurnId"],
                "expectedTurnId":target,"userId":params["userId"],"inputConfig":params["inputConfig"],
                "timestamp":engine.clock.now_iso_utc()});
        }
        let owner = request_owner(method, &mut params)?;
        let call = Call {
            ws,
            mid,
            method,
            id,
            params,
            owner,
        };
        let timeout = self.deadline(method);
        // An ordinary Streams v3 call needs a verified grant and proof signer. A
        // missing intent or a stale capability hint cannot authorize that lane.
        let encrypted_only = intent.is_some() || is_code_collab_v3_e2ee_method(method);
        let append_started = AtomicBool::new(false);
        match tokio::time::timeout(
            timeout,
            Box::pin(self.send(call, encrypted_only, &append_started)),
        )
        .await
        {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(err)) => {
                if !append_started.load(Ordering::Acquire) {
                    match err.kind {
                        PortErrorKind::Timeout => Err(remote_error(Some("rpc_pre_send_timeout"))),
                        PortErrorKind::Unavailable => {
                            if let Some(engine) = self.engine.upgrade() {
                                match engine.workspace_security_mode(ws) {
                                    WorkspaceSecurityMode::Unknown => {
                                        return Err(PortError::new(
                                            PortErrorKind::Forbidden,
                                            "e2ee_workspace_locked",
                                        ));
                                    }
                                    WorkspaceSecurityMode::Encrypted { .. } => {
                                        match crate::rpc::roost_access::resolve_e2ee_custody_state(
                                            engine.as_ref(),
                                            ws,
                                        )
                                        .await
                                        {
                                            crate::rpc::roost_access::CustodyVerdict::Terminal {
                                                reason,
                                                ..
                                            } => {
                                                return Err(PortError::new(
                                                    PortErrorKind::Forbidden,
                                                    reason,
                                                ));
                                            }
                                            crate::rpc::roost_access::CustodyVerdict::Active(
                                                crate::e2ee::E2eeStateV2::AwaitingKeys { .. },
                                            ) => {
                                                return Err(PortError::new(
                                                    PortErrorKind::Forbidden,
                                                    "e2ee_workspace_locked",
                                                ));
                                            }
                                            crate::rpc::roost_access::CustodyVerdict::Active(
                                                crate::e2ee::E2eeStateV2::SealingHeld { .. }
                                                | crate::e2ee::E2eeStateV2::Unlocked {
                                                    can_seal_writes: false,
                                                    ..
                                                },
                                            ) if !method_allows_guest_read(method) => {
                                                return Err(PortError::new(
                                                    PortErrorKind::Forbidden,
                                                    "e2ee_sealing_held",
                                                ));
                                            }
                                            crate::rpc::roost_access::CustodyVerdict::Plaintext
                                            | crate::rpc::roost_access::CustodyVerdict::Active(
                                                _,
                                            ) => {}
                                        }
                                    }
                                    WorkspaceSecurityMode::Plaintext => {}
                                }
                            }
                            let msg = match err.message.as_str() {
                                "machine_unavailable"
                                | "machine_offline"
                                | "e2ee_peer_missing"
                                | "rpc_unavailable" => err.message,
                                _ => "rpc_unavailable".to_string(),
                            };
                            Err(PortError::new(PortErrorKind::Unavailable, msg))
                        }
                        _ => Err(err),
                    }
                } else {
                    Err(err)
                }
            }
            Err(_) => {
                if append_started.load(Ordering::Acquire) {
                    Err(remote_error(Some("rpc_timeout")))
                } else {
                    Err(remote_error(Some("rpc_pre_send_timeout")))
                }
            }
        }
    }
}

/// Ordinary file and diff RPCs still require the TS owner-session envelope.
struct OwnerCipher<'a> {
    owner: &'a str,
    key_id: String,
    aad: Vec<u8>,
    cipher: Aes256Gcm,
}
impl<'a> OwnerCipher<'a> {
    fn new(owner: &'a str) -> PortResult<Self> {
        let derive = |label: &str| {
            Sha256::digest(format!(
                "lody-code-collab-v2-bootstrap-content-{label}-v1\0lody-code-collab-v2-bootstrap-salt-v1\0{owner}"
            ))
        };
        let key_id = format!("ccv2:{}", &hex::encode(derive("key-id"))[..24]);
        let aad = format!("lody-code-collab-v2-machine-rpc-payload-v1\0{owner}\0{key_id}\x001")
            .into_bytes();
        Ok(Self {
            owner,
            key_id,
            aad,
            cipher: Aes256Gcm::new_from_slice(&derive("key")).map_err(|_| rejected())?,
        })
    }
    fn seal(&self, value: &Value) -> PortResult<Value> {
        let iv = crate::util::random_bytes::<12>()?;
        let bytes = Zeroizing::new(serde_json::to_vec(value).map_err(|_| invalid())?);
        let encrypted = self
            .cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: &bytes,
                    aad: &self.aad,
                },
            )
            .map_err(|_| rejected())?;
        Ok(
            json!({"type":"code-collab-v2-content-envelope","algorithm":"AES-256-GCM","keyVersion":1,
            "ownerSessionId":self.owner,"keyId":self.key_id,"iv":B64.encode(iv),"ciphertext":B64.encode(encrypted)}),
        )
    }
    fn open(&self, v: &Value) -> PortResult<Value> {
        if v["type"] != "code-collab-v2-content-envelope"
            || v["algorithm"] != "AES-256-GCM"
            || v["keyVersion"] != 1
            || v["keyId"] != self.key_id
            || v["ownerSessionId"] != self.owner
        {
            return Err(rejected());
        }
        let decode = |field: &str| {
            B64.decode(v[field].as_str().ok_or_else(invalid)?)
                .map_err(|_| invalid())
        };
        let iv: [u8; 12] = decode("iv")?.try_into().map_err(|_| invalid())?;
        let bytes = Zeroizing::new(
            self.cipher
                .decrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: &decode("ciphertext")?,
                        aad: &self.aad,
                    },
                )
                .map_err(|_| rejected())?,
        );
        serde_json::from_slice(&bytes).map_err(|_| invalid())
    }
}

// e2ee-feature-client.ts uses content-v1 purposes 8 and 9. rpc-secret v2
// protects individual secret fields upstream, never the outer Streams frame.
const PAGE: usize = 256 * 1024;
const MAX_SKIPPED_BAD_FRAMES_PER_CALL: usize = 64;

#[derive(Debug)]
enum EncryptedOpenOutcome {
    Complete(Value),
    PendingPage,
    AuthenticatedError(PortError),
    UnauthenticatedOrMalformed,
}

/// Returns `true` ONLY for non-owner-only `E2eeRpcScope::SessionRead` `Read` RPCs
/// (`REQ-SYNC-08`). `Project` reads, `Machine` reads, `owner_only`, `Write`, and direct
/// `session/dispatch-turn` MUST stay write-gated (denied for Guests).
fn method_allows_guest_read(method: &str) -> bool {
    use lody_core::e2ee::rpc_secret::{E2eeRpcLane, E2eeRpcScope, e2ee_rpc_policy};
    if method == "session/dispatch-turn" {
        return false;
    }
    e2ee_rpc_policy(method).is_some_and(|p| {
        p.lane == E2eeRpcLane::Read && p.scope == E2eeRpcScope::SessionRead && !p.owner_only
    })
}

struct EncryptedCall {
    v3: bool,
    allow_guest_read: bool,
    id: String,
    genesis: [u8; 32],
    sender: [u8; 32],
    peer: [u8; 32],
    pk: [u8; content::P384_PUBLIC_KEY_BYTES],
    resource: String,
    epoch: u32,
    response_key: Zeroizing<[u8; 32]>,
    digest: [u8; 32],
    direct_unpaged: bool,
    expected_dispatch_target: Option<(String, String)>,
    total: Option<usize>,
    pages: std::collections::BTreeMap<usize, Zeroizing<Vec<u8>>>,
}
impl EncryptedCall {
    async fn prepare(
        engine: &LoroE2eeRuntimeEngine,
        call: &Call<'_>,
        genesis: &str,
        now: u64,
    ) -> PortResult<(Self, Vec<Vec<u8>>)> {
        use lody_core::e2ee::rpc_secret::{
            E2eeFeatureTarget, E2eeRpcLane, e2ee_feature_target, e2ee_rpc_policy,
        };
        let is_direct_dispatch = call.method == "session/dispatch-turn";
        let policy = if is_direct_dispatch {
            None
        } else {
            Some(e2ee_rpc_policy(call.method).ok_or_else(rejected)?)
        };
        // Guests may call non-owner-only `Read` RPCs outside `E2eeRpcScope::Project` (`SessionRead`);
        // `Project` reads, `owner_only`, `Write`, and `session/dispatch-turn` keep write-sealing gate
        // (`REQ-SYNC-08`).
        let allow_guest_read = method_allows_guest_read(call.method);
        let _policy_checked = policy;
        // This is an admission gate only. Never append its returned bytes.
        if allow_guest_read {
            drop(engine.open_inbound_bytes(call.ws, &[]).await?);
        } else {
            drop(engine.seal_outbound_bytes(call.ws, &[]).await?);
        }
        let genesis: [u8; 32] = hex::decode(genesis)
            .map_err(|_| rejected())?
            .try_into()
            .map_err(|_| rejected())?;
        let rt = engine
            .resolve_runtime_for_command(call.ws, Some(genesis))
            .await?;
        let ledger = rt.inspect_verified_ledger().await.map_err(|_| rejected())?;
        let epoch = ledger.epoch;
        let snapshot = rt.status_snapshot().await.map_err(|_| rejected())?;
        let scope = snapshot.scope.ok_or_else(rejected)?;
        let custody_ok = if allow_guest_read {
            !snapshot.locked
                && snapshot.pending_wipe.is_none()
                && snapshot.wiped_reason.is_none()
                && snapshot.upgrade_required.is_none()
        } else {
            snapshot.can_seal_writes
        };
        if !custody_ok
            || snapshot.active_epoch != Some(epoch)
            || ledger.rotation_required
            || scope.group_id != genesis
            || ledger.genesis != genesis
        {
            return Err(rejected());
        }
        let sender = rt.device_id().await.ok_or_else(rejected)?;
        let local = ledger
            .devices
            .get(&sender)
            .filter(|d| d.kind == DeviceKind::Personal)
            .ok_or_else(rejected)?;
        let mut peers = ledger.devices.values().filter(|d| {
            d.kind == DeviceKind::Machine && d.machine_id.as_deref() == Some(&call.mid.0)
        });
        let target = peers.next().ok_or_else(rejected)?;
        if peers.next().is_some()
            || (target.membership_id != local.membership_id
                && policy.is_some_and(|p| {
                    p.owner_only
                        || matches!(
                            e2ee_feature_target(call.method, &call.params),
                            E2eeFeatureTarget::Machine
                        )
                }))
        {
            return Err(rejected());
        }
        let stored = engine
            .store
            .load(&scope)
            .await
            .map_err(|_| rejected())?
            .ok_or_else(rejected)?;
        let container = CustodyContainer::decode(&stored.custody_blob).map_err(|_| rejected())?;
        if container.wiped
            || container.device_id != sender
            || container.member_id != local.membership_id
        {
            return Err(rejected());
        }
        let aad = custody_kek_aad(&scope, &sender).map_err(|_| rejected())?;
        let dek = engine
            .kek_adapter(call.ws, "lody-host-kek")
            .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
            .await
            .map_err(|_| rejected())?;
        let entry = container
            .installed_epochs
            .iter()
            .find(|e| e.epoch == epoch && e.commitment == ledger.epoch_commitment)
            .ok_or_else(rejected)?;
        let key = open_installed_epoch(&dek, &genesis, &sender, entry).map_err(|_| rejected())?;
        let profile = &ProtocolProfile::LODY_V1;
        let (secrets, _) = open_device_secrets(
            &dek,
            &genesis,
            NodeDeviceKind::Personal,
            profile,
            &container.encrypted_device_blob,
        )
        .map_err(|_| rejected())?;
        let p384 = derive_device_p384_key(&secrets.signature_seed, profile);
        let (signer, pk) =
            content::parse_p384_signing_key(p384.private_scalar()).map_err(|_| rejected())?;
        if local.key_bundle.signing_public_key() != pk {
            return Err(rejected());
        }
        let resource = format!("rpc:{}", B64.encode(&call.mid.0));
        let derive = |purpose| {
            content::derive_content_key_v1(&key, &genesis, epoch, &resource, purpose)
                .map_err(|_| rejected())
        };
        let request_key = derive(ContentPurpose::RpcRequest)?;
        let response_key = derive(ContentPurpose::RpcResponse)?;
        let id_bytes = crate::util::random_bytes::<16>()?;
        let id = hex::encode(id_bytes);

        if is_direct_dispatch {
            let sid = call
                .params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?
                .to_string();
            let turn_id = call
                .params
                .get("userTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?
                .to_string();
            let user_id = call
                .params
                .get("userId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?
                .to_string();
            let timestamp = call
                .params
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?
                .to_string();
            let input_config = call
                .params
                .get("inputConfig")
                .filter(|v| v.is_object())
                .ok_or_else(invalid)?
                .clone();
            // Match `e2ee-client.ts:301-325` and `e2ee_gateway.rs:1335-1346`:
            // direct `session/dispatch-turn` uses unpaged framing with `expiresAt = 0`
            // and a `MemberMessage` intent over `turn_execution_content(inputConfig)` bound
            // to `userTurnId`.
            let intent_reply = engine
                .execute_s5_rpc(
                    crate::e2ee_runtime::SIGN_MEMBER_TURN,
                    json!({
                        "workspaceId": call.ws.0,
                        "targetMachineId": call.mid.0,
                        "sessionId": sid,
                        "messageId": turn_id,
                        "inputConfig": input_config,
                    }),
                )
                .await?;
            let e2ee_intent = intent_reply
                .get("e2eeIntent")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(rejected)?;
            let params_bytes = Zeroizing::new(
                serde_json::to_vec(&json!({
                    "sessionId": sid,
                    "userTurnId": turn_id,
                    "userId": user_id,
                    "timestamp": timestamp,
                    "inputConfig": input_config,
                    "e2eeIntent": e2ee_intent,
                }))
                .map_err(|_| invalid())?,
            );
            let mut body = Zeroizing::new(vec![0]);
            body.extend(id_bytes);
            body.extend(0u64.to_be_bytes());
            body.extend((call.method.len() as u16).to_be_bytes());
            body.extend(call.method.as_bytes());
            body.extend((params_bytes.len() as u32).to_be_bytes());
            body.extend(&*params_bytes);
            let frame = content::seal_content_v1_with_nonce(
                &request_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
                None,
                &sender,
                &signer,
                &[],
                &body,
                &crate::util::random_bytes()?,
            )
            .map_err(|_| rejected())?;
            let digest: [u8; 32] = Sha256::digest(&frame).into();
            let frames = vec![encode_envelope(
                &json!({"id": id, "frame": hex::encode(&frame)}),
                false,
            )?];
            return Ok((
                Self {
                    v3: false,
                    allow_guest_read: false,
                    id,
                    genesis,
                    sender,
                    peer: target.device_id,
                    pk: target
                        .key_bundle
                        .signing_public_key()
                        .try_into()
                        .map_err(|_| rejected())?,
                    resource,
                    epoch,
                    response_key,
                    digest,
                    direct_unpaged: true,
                    expected_dispatch_target: Some((sid, turn_id)),
                    total: None,
                    pages: Default::default(),
                },
                frames,
            ));
        }

        // Only `sorbet/*` feature writes admit/require `params.e2eeIntent`; non-sorbet feature
        // RPCs (e.g. `session/steer`) validate against TS `.strict()` schemas that forbid it,
        // and Rust `e2ee_gateway.rs:1289` does not require it for non-sorbet `JournaledFeature`.
        let mut params = call.params.clone();
        if call.method.starts_with("sorbet/")
            && let Some(intent) = engine
                .sign_rpc_intent(call.ws, &call.mid.0, &id, call.method, &params)
                .await?
        {
            params["e2eeIntent"] = json!(intent);
        }
        let mut request = json!({"workspaceId":call.ws.0,"machineId":call.mid.0,"method":call.method,"params":params});
        if let Some(owner) = &call.owner {
            request["ownerSessionId"] = json!(owner);
        }
        let bytes = Zeroizing::new(
            serde_json::to_vec(&json!({"requestId":id,"request":request}))
                .map_err(|_| invalid())?,
        );
        let v3 = is_code_collab_v3_e2ee_method(call.method);
        let count = request_part_count(call.method, bytes.len())?;
        let expires = now.saturating_add(if policy.is_some_and(|p| p.lane == E2eeRpcLane::Read) {
            660_000
        } else {
            1_500_000
        });
        let mut frames = Vec::with_capacity(count);
        let mut digest = Sha256::new();
        for (i, chunk) in bytes.chunks(PAGE).enumerate() {
            let mut body = Zeroizing::new(vec![0]);
            body.extend(id_bytes);
            body.extend(expires.to_be_bytes());
            body.extend((call.method.len() as u16).to_be_bytes());
            body.extend(call.method.as_bytes());
            body.extend(((8 + chunk.len()) as u32).to_be_bytes());
            body.extend((i as u32).to_be_bytes());
            body.extend((count as u32).to_be_bytes());
            body.extend(chunk);
            let frame = content::seal_content_v1_with_nonce(
                &request_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::RpcRequest,
                None,
                &sender,
                &signer,
                &[],
                &body,
                &crate::util::random_bytes()?,
            )
            .map_err(|_| rejected())?;
            digest.update((frame.len() as u32).to_be_bytes());
            digest.update(&frame);
            frames.push(encode_envelope(
                &json!({"id":id,"frame":hex::encode(frame)}),
                v3,
            )?);
        }
        Ok((
            Self {
                v3,
                allow_guest_read,
                id,
                genesis,
                sender,
                peer: target.device_id,
                pk: target
                    .key_bundle
                    .signing_public_key()
                    .try_into()
                    .map_err(|_| rejected())?,
                resource,
                epoch,
                response_key,
                digest: digest.finalize().into(),
                direct_unpaged: false,
                expected_dispatch_target: None,
                total: None,
                pages: Default::default(),
            },
            frames,
        ))
    }

    async fn recheck(&self, engine: &LoroE2eeRuntimeEngine, ws: &WorkspaceId) -> PortResult<()> {
        if self.allow_guest_read {
            drop(engine.open_inbound_bytes(ws, &[]).await?);
        } else {
            drop(engine.seal_outbound_bytes(ws, &[]).await?);
        }
        let rt = engine
            .resolve_runtime_for_command(ws, Some(self.genesis))
            .await?;
        let ledger = rt.inspect_verified_ledger().await.map_err(|_| rejected())?;
        if self.allow_guest_read {
            let snapshot = rt.status_snapshot().await.map_err(|_| rejected())?;
            if snapshot.locked
                || snapshot.pending_wipe.is_some()
                || snapshot.wiped_reason.is_some()
                || snapshot.upgrade_required.is_some()
                || snapshot.active_epoch != Some(self.epoch)
            {
                return Err(rejected());
            }
        }
        if ledger.epoch != self.epoch
            || ledger.rotation_required
            || rt.device_id().await != Some(self.sender)
            || !ledger.devices.contains_key(&self.sender)
            || !ledger.devices.contains_key(&self.peer)
        {
            return Err(rejected());
        }
        Ok(())
    }

    #[cfg(test)]
    fn open(&mut self, envelope: &Value) -> PortResult<Option<Value>> {
        match self.open_classified(envelope) {
            EncryptedOpenOutcome::Complete(val) => Ok(Some(val)),
            EncryptedOpenOutcome::PendingPage => Ok(None),
            EncryptedOpenOutcome::AuthenticatedError(err) => Err(err),
            EncryptedOpenOutcome::UnauthenticatedOrMalformed => Err(rejected()),
        }
    }

    fn open_classified(&mut self, envelope: &Value) -> EncryptedOpenOutcome {
        let limit = if self.v3 {
            E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES
        } else {
            1024 * 1024
        };
        let Some(raw) = envelope
            .get("frame")
            .and_then(Value::as_str)
            .filter(|v| v.len() <= limit.saturating_mul(2) && v.len() >= 286)
        else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        let Ok(frame) = hex::decode(raw) else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        let Ok((plain, _)) = content::open_content_v1(
            &frame,
            &self.genesis,
            &self.resource,
            ContentPurpose::RpcResponse,
            None,
            &[],
            |epoch, signer| {
                if epoch == self.epoch && *signer == self.peer {
                    Ok(self.pk)
                } else {
                    Err(content::ContentError {
                        kind: content::ContentErrorKind::Unauthorized,
                        message: "wrong RPC signer".into(),
                    })
                }
            },
            |_| Ok(self.response_key.clone()),
        ) else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        let bytes = Zeroizing::new(plain);
        if self.direct_unpaged {
            let Some(id_slice) = bytes.get(1..17) else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            let Some(digest_slice) = bytes.get(17..49) else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            if bytes.len() < 58
                || bytes.first().copied() != Some(0)
                || hex::encode(id_slice) != self.id
                || digest_slice != self.digest
            {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            }
            let Some(&kind) = bytes.get(49) else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            let Ok(seq_arr) = bytes
                .get(50..54)
                .unwrap_or_default()
                .try_into()
                .map(u32::from_be_bytes)
            else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            let Ok(payload_len) = bytes
                .get(54..58)
                .unwrap_or_default()
                .try_into()
                .map(|b| u32::from_be_bytes(b) as usize)
            else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            if payload_len != bytes.len().saturating_sub(58) {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            }
            let payload = bytes.get(58..).unwrap_or_default();
            if kind == 2 {
                let (Some(&b0), Some(&b1)) = (payload.first(), payload.get(1)) else {
                    return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
                };
                let code_len = u16::from_be_bytes([b0, b1]) as usize;
                let end = 2usize.saturating_add(code_len);
                let Some(code_bytes) = payload.get(2..end) else {
                    return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
                };
                if code_len == 0 {
                    return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
                }
                let Ok(code) = std::str::from_utf8(code_bytes) else {
                    return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
                };
                return EncryptedOpenOutcome::AuthenticatedError(remote_error(Some(code)));
            }
            if !matches!(kind, 0 | 1) || seq_arr != 0 {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            }
            let Ok(value) = serde_json::from_slice::<Value>(payload) else {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            };
            if let Some((ref exp_sid, ref exp_tid)) = self.expected_dispatch_target
                && (value["type"] != "session/dispatch-turn_response"
                    || value["sessionId"].as_str() != Some(exp_sid.as_str())
                    || value["userTurnId"].as_str() != Some(exp_tid.as_str()))
            {
                return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
            }
            return EncryptedOpenOutcome::Complete(value);
        }
        let Some(id_slice) = bytes.get(1..17) else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        let Some(digest_slice) = bytes.get(17..49) else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        if bytes.len() < 67
            || bytes.first().copied() != Some(0)
            || hex::encode(id_slice) != self.id
            || digest_slice != self.digest
        {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        }
        let field = |start: usize| -> Option<usize> {
            let end = start.checked_add(4)?;
            let arr: [u8; 4] = bytes.get(start..end)?.try_into().ok()?;
            Some(u32::from_be_bytes(arr) as usize)
        };
        let (Some(seq), Some(body_len), Some(count), Some(total)) =
            (field(50), field(54), field(58), field(62))
        else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        let expected_page_len = total
            .checked_sub(seq.saturating_mul(PAGE))
            .map(|rem| PAGE.min(rem));
        if self.v3
            && (seq != 0 || count != 1 || total > E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES)
            || !(1..=16 * 1024 * 1024).contains(&total)
            || total.div_ceil(PAGE) != count
            || seq >= count
            || body_len != bytes.len().saturating_sub(58)
            || bytes.get(49).copied() != Some(u8::from(seq.saturating_add(1) == count))
            || expected_page_len != Some(bytes.len().saturating_sub(66))
            || self.total.is_some_and(|t| t != total)
        {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        }
        let page_slice = bytes.get(66..).unwrap_or_default();
        self.total = Some(total);
        if self
            .pages
            .get(&seq)
            .is_some_and(|page| page.as_slice() != page_slice)
        {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        }
        self.pages.insert(seq, Zeroizing::new(page_slice.to_vec()));
        if self.pages.len() != count {
            return EncryptedOpenOutcome::PendingPage;
        }
        let mut all = Zeroizing::new(Vec::with_capacity(total));
        for page in self.pages.values() {
            all.extend_from_slice(page);
        }
        let Ok(mut value) = serde_json::from_slice::<Value>(&all) else {
            return EncryptedOpenOutcome::UnauthenticatedOrMalformed;
        };
        if value["ok"] != true {
            return EncryptedOpenOutcome::AuthenticatedError(remote_error(value["code"].as_str()));
        }
        match value.get_mut("result") {
            Some(res) => EncryptedOpenOutcome::Complete(res.take()),
            None => EncryptedOpenOutcome::UnauthenticatedOrMalformed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_session_preserves_its_target_but_encrypts_for_the_parent() {
        let mut manifest = json!({"ownerSessionId":"parent","sessionId":"child","limit":32});
        let owner = request_owner("code-collab/open-diff-manifest", &mut manifest)
            .unwrap()
            .unwrap();
        let cipher = OwnerCipher::new(&owner).unwrap();
        let envelope = cipher.seal(&manifest).unwrap();
        assert_eq!(envelope["ownerSessionId"], "parent");
        assert_eq!(
            cipher.open(&envelope).unwrap(),
            json!({"sessionId":"child","limit":32})
        );
        assert!(OwnerCipher::new("child").unwrap().open(&envelope).is_err());

        let mut diff = json!({"ownerSessionId":"parent","sessionId":"child","rootId":"main",
            "hostInstance":"abcdef0123456789abcdef0123456789","capabilityGeneration":1,
            "source":{"kind":"current"},"path":"src/lib.rs"});
        assert_eq!(
            request_owner("code-collab/v3-diff", &mut diff)
                .unwrap()
                .as_deref(),
            Some("parent")
        );
        assert_eq!(diff["sessionId"], "child");
        assert!(diff.get("ownerSessionId").is_none());
        diff["deltaFrom"] = json!("unexpected");
        assert!(request_owner("code-collab/v3-diff", &mut diff).is_err());
    }

    #[test]
    fn mobile_v3_uses_one_bounded_envelope_on_a_shared_device_stream() {
        let method = "code-collab/v3-diff-read";
        let base = e2ee_code_collab_v3_request_envelope_bytes(method.len(), 0).unwrap();
        let max_json = (E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES - base) / 2;
        assert_eq!(request_part_count(method, max_json).unwrap(), 1);
        assert!(request_part_count(method, max_json + 1).is_err());
        assert!(request_part_count(method, PAGE + 1).is_err());
        assert_eq!(
            request_part_count("code-collab/read-blob", PAGE + 1).unwrap(),
            2
        );

        let id = hex::encode([1; 16]);
        let other = hex::encode([2; 16]);
        let max = E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES;
        let fitting_frame = "00".repeat(E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES);
        let envelope = json!({"id": id, "frame": fitting_frame});
        let raw = String::from_utf8(encode_envelope(&envelope, true).unwrap()).unwrap();
        assert_eq!(raw.len(), max);
        let oversized = json!({"id": id, "frame": format!("{fitting_frame}01")});
        assert!(encode_envelope(&oversized, true).is_err());
        assert!(encode_envelope(&oversized, false).is_ok());

        let unrelated = json!({"id":other, "frame":"ff".repeat(max)});
        let stream = format!("[{unrelated},{raw}]");
        assert_eq!(
            response_batch(stream.as_bytes(), Some(&id)).unwrap(),
            vec![ResponseBatchItem::Record(envelope.clone())]
        );
        let padded = raw.replacen('{', "{ ", 1);
        let batch = format!("[{padded}]");
        assert_eq!(
            response_batch(batch.as_bytes(), Some(&id)).unwrap(),
            vec![ResponseBatchItem::BadMatchingV3]
        );
        assert!(response_batch(batch.as_bytes(), None).is_ok());
        assert_eq!(
            response_batch(format!("[{raw},{raw}]").as_bytes(), Some(&id)).unwrap(),
            vec![
                ResponseBatchItem::Record(envelope.clone()),
                ResponseBatchItem::Record(envelope),
            ]
        );
    }

    #[test]
    fn signed_response_must_bind_the_selected_machine_and_request() {
        let (signer, pk) = content::parse_p384_signing_key(&[7; 48]).unwrap();
        let mut call = EncryptedCall {
            v3: true,
            allow_guest_read: false,
            id: hex::encode([5; 16]),
            genesis: [1; 32],
            sender: [2; 32],
            peer: [3; 32],
            pk,
            resource: "rpc:bQ".into(),
            epoch: 7,
            response_key: Zeroizing::new([4; 32]),
            digest: [6; 32],
            direct_unpaged: false,
            expected_dispatch_target: None,
            total: None,
            pages: Default::default(),
        };
        let response = |digest: [u8; 32], peer: [u8; 32], nonce: u8| {
            let json = br#"{"ok":true,"result":{"accepted":true}}"#;
            let mut body = vec![0u8];
            body.extend([5u8; 16]);
            body.extend(digest);
            body.push(1);
            body.extend(0u32.to_be_bytes());
            body.extend(((json.len() + 8) as u32).to_be_bytes());
            body.extend(1u32.to_be_bytes());
            body.extend((json.len() as u32).to_be_bytes());
            body.extend(json);
            let frame = content::seal_content_v1_with_nonce(
                &[4; 32],
                &[1; 32],
                7,
                "rpc:bQ",
                ContentPurpose::RpcResponse,
                None,
                &peer,
                &signer,
                &[],
                &body,
                &[nonce; content::CONTENT_NONCE_BYTES],
            )
            .unwrap();
            json!({"id":hex::encode([5; 16]),"frame":hex::encode(frame)})
        };
        assert!(call.open(&response([9; 32], call.peer, 1)).is_err());
        assert!(call.open(&response(call.digest, [9; 32], 2)).is_err());
        assert_eq!(
            call.open(&response(call.digest, call.peer, 3)).unwrap(),
            Some(json!({"accepted":true}))
        );
    }

    #[test]
    fn direct_unpaged_dispatch_response_binds_session_turn_and_error_body() {
        let (signer, pk) = content::parse_p384_signing_key(&[8; 48]).unwrap();
        let mut call = EncryptedCall {
            v3: false,
            allow_guest_read: false,
            id: hex::encode([9; 16]),
            genesis: [1; 32],
            sender: [2; 32],
            peer: [3; 32],
            pk,
            resource: "rpc:bQ".into(),
            epoch: 3,
            response_key: Zeroizing::new([4; 32]),
            digest: [7; 32],
            direct_unpaged: true,
            expected_dispatch_target: Some(("s-1".to_string(), "u-1".to_string())),
            total: None,
            pages: Default::default(),
        };
        let seal_unpaged = |kind: u8, payload: &[u8], nonce: u8| {
            let mut body = vec![0u8];
            body.extend([9u8; 16]);
            body.extend([7u8; 32]);
            body.push(kind);
            body.extend(0u32.to_be_bytes());
            body.extend((payload.len() as u32).to_be_bytes());
            body.extend(payload);
            let frame = content::seal_content_v1_with_nonce(
                &[4; 32],
                &[1; 32],
                3,
                "rpc:bQ",
                ContentPurpose::RpcResponse,
                None,
                &[3; 32],
                &signer,
                &[],
                &body,
                &[nonce; content::CONTENT_NONCE_BYTES],
            )
            .unwrap();
            json!({"id":hex::encode([9; 16]),"frame":hex::encode(frame)})
        };

        // Wrong sessionId/userTurnId binding must be rejected.
        let wrong_ack = br#"{"type":"session/dispatch-turn_response","sessionId":"s-other","userTurnId":"u-1","accepted":true,"disposition":"accepted"}"#;
        assert!(call.open(&seal_unpaged(0, wrong_ack, 1)).is_err());

        // Matching progress (kind=0) dispatch ACK succeeds.
        let ok_ack = br#"{"type":"session/dispatch-turn_response","sessionId":"s-1","userTurnId":"u-1","accepted":true,"disposition":"accepted"}"#;
        assert_eq!(
            call.open(&seal_unpaged(0, ok_ack, 2)).unwrap(),
            Some(json!({
                "type": "session/dispatch-turn_response",
                "sessionId": "s-1",
                "userTurnId": "u-1",
                "accepted": true,
                "disposition": "accepted",
            }))
        );

        // Purpose-9 error body (kind=2) surfaces its bounded ASCII error code.
        let mut err_payload = Vec::new();
        err_payload.extend((15u16).to_be_bytes());
        err_payload.extend(b"e2ee_rpc_denied");
        err_payload.extend(0u32.to_be_bytes());
        let err = call.open(&seal_unpaged(2, &err_payload, 3)).unwrap_err();
        assert_eq!(err.message, "e2ee_rpc_denied");
    }

    #[test]
    fn guest_read_policy_allows_session_read_and_denies_project_machine_and_writes() {
        // Allowed for Guests (`SessionRead`, lane == Read, !owner_only):
        for method in [
            "session/live-status",
            "code-collab/open-diff-manifest",
            "code-collab/read-blob",
            "code-collab/v3-diff",
            "code-collab/v3-diff-read",
        ] {
            assert!(
                method_allows_guest_read(method),
                "Guest SessionRead '{method}' must be allowed"
            );
        }

        // Denied for Guests (`Project` reads, `Machine`/`owner_only`, `Write`, direct dispatch):
        for method in [
            "local-project/list-branches",
            "local-project/git-state",
            "project/probe-local-member",
            "file/list-dir",
            "machine/ping",
            "session/dispatch-turn",
            "session/steer",
            "session/cancel",
            "session/edit-and-resend",
        ] {
            assert!(
                !method_allows_guest_read(method),
                "Guest must remain denied for '{method}'"
            );
        }
    }

    #[test]
    fn shared_response_stream_skips_malformed_and_unauthenticated_frames_without_dos() {
        use lody_ports::code_collab::is_valid_v3_id;
        let id = "a".repeat(32);
        assert!(is_valid_v3_id(&id));

        // 1. v3 SingleResponse skips non-object, missing-id, and unrelated malformed entries while
        // still delivering the valid matching envelope.
        let matching = json!({"id": id, "frame": "abcd"});
        let v3_batch = format!(
            "[123, null, \"junk\", {{}}, {{\"id\": 999}}, {{\"id\": \"other\", \"frame\": [1,2,3]}}, {matching}]"
        );
        let parsed =
            response_batch(v3_batch.as_bytes(), Some(&id)).expect("v3 skips unrelated junk");
        assert_eq!(parsed, vec![ResponseBatchItem::Record(matching.clone())]);

        // 2. Non-v3 response_batch also skips non-object / malformed entries in the shared stream.
        let non_v3_batch = format!("[null, 42, \"bad\", {matching}, {{\"id\": \"x\"}}]");
        let parsed_non_v3 =
            response_batch(non_v3_batch.as_bytes(), None).expect("non-v3 skips non-object junk");
        assert_eq!(parsed_non_v3.len(), 2);
        assert_eq!(parsed_non_v3[0], ResponseBatchItem::Record(matching));

        // 3. EncryptedCall::open_classified classifies bad/unauthenticated/wrong-sender frames as
        // UnauthenticatedOrMalformed (skippable up to 64), while cryptographically verified kind=2
        // errors return AuthenticatedError immediately.
        let (signer, pk) = content::parse_p384_signing_key(&[11; 48]).unwrap();
        let (wrong_signer, _) = content::parse_p384_signing_key(&[22; 48]).unwrap();
        let mut call = EncryptedCall {
            v3: false,
            allow_guest_read: true,
            id: hex::encode([5; 16]),
            genesis: [1; 32],
            sender: [2; 32],
            peer: [3; 32],
            pk,
            resource: "rpc:bQ".into(),
            epoch: 3,
            response_key: Zeroizing::new([4; 32]),
            digest: [7; 32],
            direct_unpaged: true,
            expected_dispatch_target: None,
            total: None,
            pages: Default::default(),
        };

        // Bad hex / garbage frame -> UnauthenticatedOrMalformed (not fatal).
        assert!(matches!(
            call.open_classified(&json!({"id": hex::encode([5; 16]), "frame": "zzzz-not-hex"})),
            EncryptedOpenOutcome::UnauthenticatedOrMalformed
        ));

        // Frame signed by wrong sender key -> UnauthenticatedOrMalformed (not fatal).
        let forged_frame = content::seal_content_v1_with_nonce(
            &[4; 32],
            &[1; 32],
            3,
            "rpc:bQ",
            ContentPurpose::RpcResponse,
            None,
            &[3; 32],
            &wrong_signer,
            &[],
            b"forged",
            &[1; content::CONTENT_NONCE_BYTES],
        )
        .unwrap();
        assert!(matches!(
            call.open_classified(
                &json!({"id": hex::encode([5; 16]), "frame": hex::encode(forged_frame)})
            ),
            EncryptedOpenOutcome::UnauthenticatedOrMalformed
        ));

        // Cryptographically authenticated kind=2 error -> AuthenticatedError immediately.
        let mut body = vec![0u8];
        body.extend([5u8; 16]);
        body.extend([7u8; 32]);
        body.push(2u8);
        body.extend(0u32.to_be_bytes());
        let mut err_payload = Vec::new();
        err_payload.extend((11u16).to_be_bytes());
        err_payload.extend(b"peer_denied");
        err_payload.extend(0u32.to_be_bytes());
        body.extend((err_payload.len() as u32).to_be_bytes());
        body.extend(&err_payload);
        let auth_err_frame = content::seal_content_v1_with_nonce(
            &[4; 32],
            &[1; 32],
            3,
            "rpc:bQ",
            ContentPurpose::RpcResponse,
            None,
            &[3; 32],
            &signer,
            &[],
            &body,
            &[2; content::CONTENT_NONCE_BYTES],
        )
        .unwrap();
        assert!(matches!(
            call.open_classified(&json!({"id": hex::encode([5; 16]), "frame": hex::encode(auth_err_frame)})),
            EncryptedOpenOutcome::AuthenticatedError(err) if err.message == "peer_denied"
        ));
    }

    #[test]
    fn v3_shared_response_stream_survives_malformed_and_spoofed_duplicate_matching_id() {
        let (signer, pk) = content::parse_p384_signing_key(&[9; 48]).unwrap();
        let (attacker_signer, _) = content::parse_p384_signing_key(&[19; 48]).unwrap();
        let id = hex::encode([0x42u8; 16]);
        let mut call = EncryptedCall {
            v3: true,
            allow_guest_read: true,
            id: id.clone(),
            genesis: [1; 32],
            sender: [2; 32],
            peer: [3; 32],
            pk,
            resource: "rpc:bQ".into(),
            epoch: 7,
            response_key: Zeroizing::new([4; 32]),
            digest: [6; 32],
            direct_unpaged: false,
            expected_dispatch_target: None,
            total: None,
            pages: Default::default(),
        };

        let build_sealed = |use_signer: &_, nonce: u8, payload: &[u8]| {
            let mut body = vec![0u8];
            body.extend([0x42u8; 16]);
            body.extend(call.digest);
            body.push(1);
            body.extend(0u32.to_be_bytes());
            body.extend(((payload.len() + 8) as u32).to_be_bytes());
            body.extend(1u32.to_be_bytes());
            body.extend((payload.len() as u32).to_be_bytes());
            body.extend(payload);
            let frame = content::seal_content_v1_with_nonce(
                &[4; 32],
                &[1; 32],
                7,
                "rpc:bQ",
                ContentPurpose::RpcResponse,
                None,
                &call.peer,
                use_signer,
                &[],
                &body,
                &[nonce; content::CONTENT_NONCE_BYTES],
            )
            .unwrap();
            json!({"id": id, "frame": hex::encode(frame)})
        };

        let spoofed_env =
            build_sealed(&attacker_signer, 1, br#"{"ok":true,"result":{"pwn":true}}"#);
        let genuine_env = build_sealed(&signer, 2, br#"{"ok":true,"result":{"accepted":true}}"#);
        let oversized_matching = json!({
            "id": id,
            "frame": "aa".repeat(E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES + 16),
        });
        let non_hex_matching = json!({"id": id, "frame": "zzzz-not-hex"});
        let extra_field_matching = json!({"id": id, "frame": "abcd", "extra": 1});

        // 1. Batch containing oversized, non-hex, extra-field, AND spoofed valid-hex duplicate
        //    matching `v3_id` BEFORE the genuine peer reply MUST NOT abort with rpc_invalid_batch!
        let batch = format!(
            "[{oversized_matching},{non_hex_matching},{extra_field_matching},{spoofed_env},{genuine_env}]"
        );
        let items = response_batch(batch.as_bytes(), Some(&id))
            .expect("malformed & duplicate matching v3_id entries must not abort batch");
        assert_eq!(items.len(), 5);
        assert_eq!(items[0], ResponseBatchItem::BadMatchingV3);
        assert_eq!(items[1], ResponseBatchItem::BadMatchingV3);
        assert_eq!(items[2], ResponseBatchItem::BadMatchingV3);

        // Simulate `send()` loop: bad/spoofed items count against the 64-frame cap while genuine succeeds.
        let mut skipped = 0usize;
        let mut accepted = None;
        for item in items {
            let reply = match item {
                ResponseBatchItem::Record(val) => val,
                ResponseBatchItem::BadMatchingV3 => {
                    skipped += 1;
                    assert!(skipped <= MAX_SKIPPED_BAD_FRAMES_PER_CALL);
                    continue;
                }
            };
            match call.open_classified(&reply) {
                EncryptedOpenOutcome::Complete(val) => {
                    accepted = Some(val);
                    break;
                }
                EncryptedOpenOutcome::UnauthenticatedOrMalformed => {
                    skipped += 1;
                    assert!(skipped <= MAX_SKIPPED_BAD_FRAMES_PER_CALL);
                }
                other => panic!("unexpected open outcome: {other:?}"),
            }
        }
        assert_eq!(skipped, 4, "3 malformed + 1 spoofed frames skipped");
        assert_eq!(accepted, Some(json!({"accepted": true})));

        // 2. Flood exceeding MAX_SKIPPED_BAD_FRAMES_PER_CALL (64) produces 65 BadMatchingV3 items.
        let flood: Vec<Value> = (0..=MAX_SKIPPED_BAD_FRAMES_PER_CALL)
            .map(|_| json!({"id": id, "frame": "zzzz"}))
            .collect();
        let flood_bytes = serde_json::to_vec(&flood).unwrap();
        let flood_items = response_batch(&flood_bytes, Some(&id)).expect("flood parses");
        let bad_count = flood_items
            .iter()
            .filter(|it| matches!(it, ResponseBatchItem::BadMatchingV3))
            .count();
        assert_eq!(bad_count, MAX_SKIPPED_BAD_FRAMES_PER_CALL + 1);
    }

    #[tokio::test]
    async fn send_feature_rpc_distinguishes_pre_send_vs_post_send_timeouts_and_errors() {
        use crate::e2ee::ClientE2eeEngine;
        use crate::host_bridge::ClientHostBridge;
        use lody_core::{
            AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
            ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
        };
        use lody_ports::{
            MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
        };
        use loro_e2ee::MemE2eeStore;
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};

        struct StubBackend;
        #[async_trait]
        impl AuthAndAccessPort for StubBackend {
            async fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn verify_delegated_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
                Ok(())
            }
            async fn current_user_id(&self) -> PortResult<Option<UserId>> {
                Ok(Some(UserId("u-1".to_string())))
            }
        }
        #[async_trait]
        impl StreamsTokenPort for StubBackend {
            async fn mint_streams_sync_token(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<StreamsSyncToken> {
                Ok(StreamsSyncToken {
                    token: "tok-1".to_string(),
                    sync_url: "http://127.0.0.1:9999".to_string(),
                    expires_at_epoch_ms: 9_999_999_999_999,
                })
            }
            async fn mint_streams_sync_token_with_host_auth(
                &self,
                ws: &WorkspaceId,
                _: &str,
            ) -> PortResult<StreamsSyncToken> {
                self.mint_streams_sync_token(ws).await
            }
        }
        impl LodyControlBackend for StubBackend {
            fn profile(&self) -> &ServerProfile {
                static PROFILE: std::sync::OnceLock<ServerProfile> = std::sync::OnceLock::new();
                PROFILE.get_or_init(|| ServerProfile {
                    server_id: ServerId::official_cloud(),
                    server_origin: "https://api.lody.ai".to_string(),
                    discovery: WellKnownDiscoveryDoc {
                        schema_version: 1,
                        instance_id: "inst-test".to_string(),
                        control_api_url: "https://api.lody.ai/api".to_string(),
                        auth_issuer_url: "https://api.lody.ai".to_string(),
                        site_origin: None,
                        auth_methods: Vec::new(),
                        streams_sync_url: Some("http://127.0.0.1:9999".to_string()),
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: BackendCapabilities::local_only(),
                    },
                    network: BackendNetworkPolicy::default(),
                })
            }
            fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
                self
            }
            fn streams_tokens(&self) -> &dyn StreamsTokenPort {
                self
            }
        }
        #[derive(Default)]
        struct StubKek(std::sync::Mutex<std::collections::BTreeMap<(String, String), Vec<u8>>>);
        #[async_trait]
        impl crate::host_bridge::KekCustodyPort for StubKek {
            async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
                Ok(self
                    .0
                    .lock()
                    .expect("lock")
                    .get(&(ns.to_string(), key_id.to_string()))
                    .cloned())
            }
            async fn store_kek(&self, ns: &str, key_id: &str, kek: &[u8]) -> PortResult<()> {
                self.0
                    .lock()
                    .expect("lock")
                    .insert((ns.to_string(), key_id.to_string()), kek.to_vec());
                Ok(())
            }
            async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
                self.0
                    .lock()
                    .expect("lock")
                    .remove(&(ns.to_string(), key_id.to_string()));
                Ok(())
            }
            async fn wrap_kek(
                &self,
                ns: &str,
                key_id: &str,
                plain: &[u8],
            ) -> PortResult<Option<Vec<u8>>> {
                let mut out = vec![0x5Au8];
                out.extend_from_slice(plain);
                self.0
                    .lock()
                    .expect("lock")
                    .insert((ns.to_string(), key_id.to_string()), out.clone());
                Ok(Some(out))
            }
            async fn unwrap_kek(
                &self,
                _: &str,
                _: &str,
                wrapped: &[u8],
            ) -> PortResult<Option<Vec<u8>>> {
                Ok(wrapped.strip_prefix(&[0x5Au8]).map(ToOwned::to_owned))
            }
        }
        #[derive(Default)]
        struct StubBridge {
            kek: StubKek,
        }
        #[async_trait]
        impl ClientHostBridge for StubBridge {
            async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
                Ok(Some("tok-auth".to_string()))
            }
            fn kek_custody(&self) -> Option<&dyn crate::host_bridge::KekCustodyPort> {
                Some(&self.kek)
            }
        }

        #[derive(Clone, Copy)]
        enum FaultMode {
            PreSendHang,
            PreSend503,
            PostSendAppendFail,
            PostSendReadHang,
        }
        struct FaultHttp(FaultMode);
        #[async_trait]
        impl RpcStreamsHttp for FaultHttp {
            async fn ensure(&self, _: &str, _: &str) -> PortResult<()> {
                match self.0 {
                    FaultMode::PreSendHang => {
                        std::future::pending::<()>().await;
                        Ok(())
                    }
                    FaultMode::PreSend503 => {
                        Err(PortError::new(PortErrorKind::Unavailable, "http_503"))
                    }
                    _ => Ok(()),
                }
            }
            async fn tail(&self, _: &str, _: &str) -> PortResult<String> {
                Ok("-1".to_string())
            }
            async fn append(&self, _: &str, _: &str, _: Vec<u8>) -> PortResult<()> {
                match self.0 {
                    FaultMode::PostSendAppendFail => Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "connection_reset_mid_post",
                    )),
                    _ => Ok(()),
                }
            }
            async fn read(&self, _: &str, _: &str, _: &str) -> PortResult<(String, Vec<u8>)> {
                match self.0 {
                    FaultMode::PostSendReadHang => {
                        std::future::pending::<()>().await;
                        Ok((String::new(), Vec::new()))
                    }
                    _ => Ok((String::new(), Vec::new())),
                }
            }
        }

        let (client_io, _server_io) = tokio::io::duplex(4096);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let engine = Arc::new(LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(StubBackend),
            Arc::new(StubBridge::default()),
            Arc::new(MemE2eeStore::default()),
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        let ws = WorkspaceId("ws-rpc-cls".to_string());
        engine
            .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
            .expect("pin plaintext");
        let mid = MachineId("m-1".to_string());
        let steer_params = json!({
            "sessionId": "s-1",
            "expectedTurnId": "asst-1",
            "userTurnId": "u-1",
            "userId": "u-1",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "inputConfig": { "prompt": "go" }
        });

        let cases = [
            (
                FaultMode::PreSendHang,
                PortErrorKind::Timeout,
                "rpc_pre_send_timeout",
            ),
            (
                FaultMode::PreSend503,
                PortErrorKind::Unavailable,
                "rpc_unavailable",
            ),
            (
                FaultMode::PostSendAppendFail,
                PortErrorKind::Timeout,
                "rpc_timeout",
            ),
            (
                FaultMode::PostSendReadHang,
                PortErrorKind::Timeout,
                "rpc_timeout",
            ),
        ];
        for (mode, expected_kind, expected_msg) in cases {
            let rpc = StreamsRemoteMachineRpc::new(&engine, Arc::new(FaultHttp(mode)))
                .with_timeout(Duration::from_millis(25));
            let err = rpc
                .send_feature_rpc(
                    &ws,
                    &mid,
                    "req-1",
                    "session/steer",
                    steer_params.clone(),
                    None,
                )
                .await
                .expect_err("expected fault error");
            assert_eq!(err.kind, expected_kind);
            assert_eq!(err.message, expected_msg);
        }

        // `#498` P1-1(a): Mid-call locked encrypted workspace MUST NOT collapse pre-send
        // `Unavailable` (from `content_grant` / `seal_outbound_bytes`) into `PreSend("rpc_unavailable")`;
        // it MUST return `Forbidden("e2ee_workspace_locked")` (and `Unknown` mode fails closed too).
        let enc_ws = WorkspaceId("ws-rpc-e2ee-locked".to_string());
        let store = Arc::new(MemE2eeStore::default());
        let sim_cloud = Arc::new(loro_e2ee::SimControlCloud::new(ProtocolProfile::LODY_V1));
        let (enc_io, enc_srv) = tokio::io::duplex(64 * 1024);
        let wire_srv = tokio::spawn(async move {
            use loro_repo_client::loro_repo_types::{
                ClientEnvelope, KEYRING_SECRET_FRAME_TAG, RpcResult, ServerMessage, TxId,
                decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
            };
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let (mut reader, mut writer) = tokio::io::split(enc_srv);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut payload = vec![0u8; len];
                if reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                let req_id = if payload.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                    decode_keyring_secret_frame(&payload)
                        .ok()
                        .map(|(env, _)| env.req_id)
                } else {
                    decode_json_body::<ClientEnvelope>(&payload)
                        .ok()
                        .map(|env| env.req_id)
                };
                if let Some(req_id) = req_id {
                    let reply = ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                        },
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            }
        });
        let enc_repo = RepoClient::new(
            Box::new(FramedStreamTransport::new(enc_io)),
            ClientOptions::default(),
        );
        let enc_engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                enc_repo,
                Arc::new(StubBackend),
                Arc::new(StubBridge::default()),
                store,
                Arc::new(VirtualClock::new(1_700_000_000_000)),
            )
            .with_blind_backend(sim_cloud),
        );
        let _ = enc_engine
            .execute_e2ee_command(
                &enc_ws,
                "create_group",
                json!({ "userId": "u-1", "membershipId": hex::encode([0x41u8; 16]) }),
            )
            .await
            .expect("create encrypted group");
        let _ = enc_engine
            .execute_e2ee_command(&enc_ws, "lock", json!({}))
            .await
            .expect("lock encrypted workspace");
        let locked_rpc =
            StreamsRemoteMachineRpc::new(&enc_engine, Arc::new(FaultHttp(FaultMode::PreSend503)))
                .with_timeout(Duration::from_millis(250));
        let locked_err = locked_rpc
            .send_feature_rpc(
                &enc_ws,
                &mid,
                "req-locked",
                "session/steer",
                steer_params.clone(),
                None,
            )
            .await
            .expect_err("locked encrypted workspace must fail closed");
        assert_eq!(locked_err.kind, PortErrorKind::Forbidden);
        assert_eq!(locked_err.message, "e2ee_workspace_locked");
        wire_srv.abort();
    }
}
