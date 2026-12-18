//! Plain Loro Streams transport, encryption, PoP proof verification, replay protection,
//! capability-gated read dispatch, and budget enforcement for Code Collab v3
//! (`code-collab/v3-{query,read,diff,diff-read,save}`).
//!
//! Security & budget invariants (specs/code-collab-v3.md §2–§6):
//! - Uses `code-collab-v2-content-envelope` (AES-256-GCM, unpadded base64url).
//! - Because the `ownerSessionId`-derived bootstrap key is observable by any workspace
//!   participant who knows `ownerSessionId`, replayable bearer tokens are NEVER accepted.
//! - Every request carries `v3Proof` binding `(callerDeviceId, workspaceId, machineId,
//!   sessionId, ownerSessionId, authGeneration, requestId, method, replyTo, expiresAt,
//!   intentDigest)` with a fresh Ed25519 Proof-of-Possession signature (`popSignature`)
//!   verified against the `pop_public_key` attested by `CodeCollabV3StreamsAuthPort`.
//! - Enforces bounded replay protection on `(workspaceId, requestId)` up to `expiresAt`.
//! - Rejects `code-collab/v3-context` (local-only handshake) and bare `{ws}:rpc:res` broadcast
//!   `replyTo` on plain Streams.
//! - Fails closed on E2EE workspaces and when no `CodeCollabV3StreamsAuthPort` is wired.
//! - Unverified/forged requests NEVER purge other authorized principals' cursors; revocation
//!   purges ONLY the revoked principal's caches via `purge_v3_principal_caches`.
//! - Enforces capability-gated dispatch on `v3-query` (`kind: "file"` requires
//!   `codeCollabV3StreamsFiles: 1`), `v3-read` (requires `codeCollabV3StreamsFiles: 1`),
//!   `v3-diff` (`path`/`paths`/`focusPath`/`comparisonId`/inline/encoding fields require
//!   `codeCollabV3StreamsDiff: 1`), and `v3-diff-read` (requires `codeCollabV3StreamsDiff: 1`);
//!   always rejects `deltaFrom` and local-only `responseFormat`, and keeps `v3-save` disabled.

use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId, WorkspaceStreamMode};
use crate::loro_streams::durable_stream_url;
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ed25519_dalek::{Signature, VerifyingKey};
use lody_ports::{
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CodeCollabRpcPort,
    CodeCollabV3Capabilities, CodeCollabV3DiffRequest, CodeCollabV3ErrorCode,
    CodeCollabV3ErrorResponse, CodeCollabV3MessageBudget, CodeCollabV3QueryRequest,
    CodeCollabV3ReadRequest, CodeCollabV3StreamsAuthKind, CodeCollabV3StreamsAuthPort,
    CodeCollabV3StreamsAuthRequest, CodeCollabV3StreamsContextSnapshot,
    CodeCollabV3StreamsVerifiedGrant, CodeCollabV3VerifiedStreamsCaller, UserId,
    parse_v3_diff_read_request, parse_v3_diff_request, validate_v3_query_request_with_file,
    validate_v3_read_request,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use zeroize::Zeroizing;

pub(super) const CODE_COLLAB_V3_REMOTE_METHODS: &[&str] = &[
    "code-collab/v3-query",
    "code-collab/v3-read",
    "code-collab/v3-diff",
    "code-collab/v3-diff-read",
    "code-collab/v3-save",
];

const AUTH_CACHE_MAX_ENTRIES: usize = 512;
const REPLAY_CACHE_MAX_ENTRIES: usize = 4_096;
const AUTH_MAX_TOKEN_BYTES: usize = 8_192;
const PROOF_MAX_WINDOW_MS: u64 = 120_000;

/// Body/detail/inline/encoding diff fields that require `codeCollabV3StreamsDiff: 1`.
const V3_DIFF_BODY_FIELDS: &[&str] = &[
    "path",
    "paths",
    "focusPath",
    "comparisonId",
    "inlineBudgetBytes",
    "knownKeys",
    "acceptEncodings",
];

pub(super) fn is_code_collab_v3_remote_method(method: &str) -> bool {
    CODE_COLLAB_V3_REMOTE_METHODS.contains(&method)
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct AuthCacheKey {
    workspace_id: String,
    machine_id: String,
    session_id: String,
    owner_session_id: String,
    caller_device_id: String,
    auth_generation: String,
    grant_sha256: String,
    kind: u8,
}

#[derive(Default)]
pub(super) struct CodeCollabV3StreamsAuthCache {
    entries: Mutex<BTreeMap<AuthCacheKey, CodeCollabV3StreamsVerifiedGrant>>,
    seen_proofs: Mutex<BTreeMap<(String, String), u64>>,
}

impl CodeCollabV3StreamsAuthCache {
    /// Atomically checks and records `(workspace_id, request_id)` to prevent replay of
    /// captured requests (even within `expiresAt`). Returns `false` on replay.
    fn claim_request_id(
        &self,
        workspace_id: &str,
        request_id: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> bool {
        let mut guard = self.seen_proofs.lock();
        guard.retain(|_, exp| *exp > now_ms);
        let key = (workspace_id.to_string(), request_id.to_string());
        if expires_at_ms <= now_ms
            || guard.len() >= REPLAY_CACHE_MAX_ENTRIES
            || guard.contains_key(&key)
        {
            return false;
        }
        guard.insert(key, expires_at_ms);
        true
    }

    fn get_valid(
        &self,
        key: &AuthCacheKey,
        now_ms: u64,
        auth_port: &dyn CodeCollabV3StreamsAuthPort,
    ) -> Option<CodeCollabV3StreamsVerifiedGrant> {
        let grant = self.entries.lock().get(key)?.clone();
        if now_ms >= grant.expires_at_ms
            || auth_port.is_revoked(
                &key.workspace_id,
                &key.session_id,
                &grant.subject_user_id,
                &grant.caller_device_id,
                &grant.auth_generation,
            )
        {
            self.entries.lock().remove(key);
            return None;
        }
        Some(grant)
    }

    fn insert(&self, key: AuthCacheKey, grant: CodeCollabV3StreamsVerifiedGrant, now_ms: u64) {
        let mut guard = self.entries.lock();
        guard.retain(|_, v| v.expires_at_ms > now_ms);
        while guard.len() >= AUTH_CACHE_MAX_ENTRIES {
            let Some(first_key) = guard.keys().next().cloned() else {
                break;
            };
            guard.remove(&first_key);
        }
        guard.insert(key, grant);
    }

    pub(super) fn purge_workspace(&self, workspace_id: &str) {
        self.entries
            .lock()
            .retain(|k, _| k.workspace_id != workspace_id);
        // Reconnecting does not invalidate signatures already accepted during this window.
    }

    fn purge_principal(
        &self,
        workspace_id: &str,
        session_id: &str,
        subject_user_id: &str,
        caller_device_id: &str,
        auth_generation: &str,
    ) {
        self.entries.lock().retain(|k, v| {
            !(k.workspace_id == workspace_id
                && k.session_id == session_id
                && v.subject_user_id == subject_user_id
                && v.caller_device_id == caller_device_id
                && v.auth_generation == auth_generation)
        });
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeCollabV2ContentEnvelope {
    #[serde(rename = "type")]
    pub envelope_type: String,
    pub key_version: u8,
    pub algorithm: String,
    pub owner_session_id: String,
    pub key_id: String,
    pub iv: String,
    pub ciphertext: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamsV3RequestProof {
    pub version: u8,
    pub kind: CodeCollabV3StreamsAuthKind,
    pub caller_device_id: String,
    pub auth_generation: String,
    pub request_id: String,
    pub reply_to: String,
    pub expires_at: u64,
    pub intent_digest: String,
    pub grant_token: String,
    pub pop_signature: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamsV3InnerRequest {
    v3_proof: StreamsV3RequestProof,
    params: Value,
}

/// Canonical JSON serialization with recursively sorted object keys so TS and Rust
/// compute byte-for-byte identical `intentDigest` values.
pub(crate) fn canonical_json_bytes(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    write_canonical_json(value, &mut out);
    out
}

fn write_canonical_json(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Object(map) => {
            out.push(b'{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for (idx, k) in keys.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                if let Ok(encoded_key) = serde_json::to_vec(k) {
                    out.extend_from_slice(&encoded_key);
                }
                out.push(b':');
                write_canonical_json(&map[*k], out);
            }
            out.push(b'}');
        }
        Value::Array(arr) => {
            out.push(b'[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                write_canonical_json(item, out);
            }
            out.push(b']');
        }
        other => {
            if let Ok(bytes) = serde_json::to_vec(other) {
                out.extend_from_slice(&bytes);
            }
        }
    }
}

pub(crate) fn compute_v3_intent_digest(params: &Value) -> String {
    let canonical = canonical_json_bytes(params);
    let mut hasher = Sha256::new();
    hasher.update(b"lody.code-collab-v3.intent.v1\0");
    hasher.update(&canonical);
    format!("sha256:{}", hex::encode(hasher.finalize()))
}

fn kind_wire_str(kind: CodeCollabV3StreamsAuthKind) -> &'static str {
    match kind {
        CodeCollabV3StreamsAuthKind::SessionRead => "session-read-pop-v1",
        CodeCollabV3StreamsAuthKind::MachineWrite => "machine-write-pop-v1",
    }
}

/// Canonical Proof-of-Possession signing input binding calling device, workspace, target machine,
/// session, owner, auth generation, requestId, method, replyTo, expiresAt, and intentDigest.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_pop_signing_input(
    kind: CodeCollabV3StreamsAuthKind,
    caller_device_id: &str,
    workspace_id: &str,
    machine_id: &str,
    session_id: &str,
    owner_session_id: &str,
    auth_generation: &str,
    request_id: &str,
    method: &str,
    reply_to: &str,
    expires_at: u64,
    intent_digest: &str,
) -> Vec<u8> {
    format!(
        "lody.code-collab-v3.pop.v1\0{}\0{}\0{}\0{}\0{}\0{}\0{}\0{}\0{}\0{}\0{}\0{}",
        kind_wire_str(kind),
        caller_device_id,
        workspace_id,
        machine_id,
        session_id,
        owner_session_id,
        auth_generation,
        request_id,
        method,
        reply_to,
        expires_at,
        intent_digest,
    )
    .into_bytes()
}

fn verify_ed25519_pop_signature(
    pop_public_key: &[u8; 32],
    signing_input: &[u8],
    pop_signature_b64url: &str,
) -> bool {
    let Ok(sig_bytes) = URL_SAFE_NO_PAD.decode(pop_signature_b64url) else {
        return false;
    };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(pop_public_key) else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    vk.verify_strict(signing_input, &sig).is_ok()
}

/// Derives the AES-256-GCM cipher and `keyId` for `code-collab-v2-content-envelope`.
pub(crate) struct OwnerEnvelopeCipher {
    owner_session_id: String,
    key_id: String,
    aad: Vec<u8>,
    cipher: Aes256Gcm,
}

impl OwnerEnvelopeCipher {
    pub(crate) fn new(owner_session_id: &str) -> Option<Self> {
        let owner = owner_session_id.trim();
        if owner.is_empty() || owner.len() > 256 || owner.bytes().any(|b| b.is_ascii_control()) {
            return None;
        }
        let derive = |label: &str| {
            Sha256::digest(format!(
                "lody-code-collab-v2-bootstrap-content-{label}-v1\0lody-code-collab-v2-bootstrap-salt-v1\0{owner}"
            ))
        };
        let key_id = format!("ccv2:{}", &hex::encode(derive("key-id"))[..24]);
        let aad = format!("lody-code-collab-v2-machine-rpc-payload-v1\0{owner}\0{key_id}\x001")
            .into_bytes();
        let cipher = Aes256Gcm::new_from_slice(&derive("key")).ok()?;
        Some(Self {
            owner_session_id: owner.to_string(),
            key_id,
            aad,
            cipher,
        })
    }

    pub(crate) fn owner_session_id(&self) -> &str {
        &self.owner_session_id
    }

    pub(crate) fn key_id(&self) -> &str {
        &self.key_id
    }

    pub(crate) fn seal_value<T: Serialize>(
        &self,
        value: &T,
    ) -> Option<CodeCollabV2ContentEnvelope> {
        let mut iv = [0u8; 12];
        getrandom::fill(&mut iv).ok()?;
        let plaintext = Zeroizing::new(serde_json::to_vec(value).ok()?);
        let encrypted = self
            .cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: &plaintext,
                    aad: &self.aad,
                },
            )
            .ok()?;
        Some(CodeCollabV2ContentEnvelope {
            envelope_type: "code-collab-v2-content-envelope".to_string(),
            key_version: 1,
            algorithm: "AES-256-GCM".to_string(),
            owner_session_id: self.owner_session_id.clone(),
            key_id: self.key_id.clone(),
            iv: URL_SAFE_NO_PAD.encode(iv),
            ciphertext: URL_SAFE_NO_PAD.encode(encrypted),
        })
    }

    pub(crate) fn open_envelope(&self, env: &CodeCollabV2ContentEnvelope) -> Option<Value> {
        if env.envelope_type != "code-collab-v2-content-envelope"
            || env.algorithm != "AES-256-GCM"
            || env.key_version != 1
            || env.owner_session_id != self.owner_session_id
            || env.key_id != self.key_id
        {
            return None;
        }
        let iv_bytes = URL_SAFE_NO_PAD.decode(&env.iv).ok()?;
        let iv: [u8; 12] = iv_bytes.try_into().ok()?;
        let ciphertext = URL_SAFE_NO_PAD.decode(&env.ciphertext).ok()?;
        let plaintext = Zeroizing::new(
            self.cipher
                .decrypt(
                    Nonce::from_slice(&iv),
                    Payload {
                        msg: &ciphertext,
                        aad: &self.aad,
                    },
                )
                .ok()?,
        );
        serde_json::from_slice(&plaintext).ok()
    }
}

/// Exact UTF-8 byte length `H` of the outer plain-Streams JSON-RPC response with
/// 16-char `iv` and empty `ciphertext` (specs/code-collab-v3.md §2).
pub(crate) fn plain_streams_response_fixed_overhead_bytes(
    id: &str,
    method: &str,
    machine_id: &str,
    owner_session_id: &str,
    key_id: &str,
) -> Option<usize> {
    let template = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "rpcVersion": "1",
        "machineId": machine_id,
        "result": {
            "type": "code-collab-v2-content-envelope",
            "keyVersion": 1,
            "algorithm": "AES-256-GCM",
            "ownerSessionId": owner_session_id,
            "keyId": key_id,
            "iv": "0000000000000000",
            "ciphertext": ""
        }
    });
    serde_json::to_vec(&template).ok().map(|v| v.len())
}

/// Seals `inner_result` into `code-collab-v2-content-envelope`, serializes the complete
/// JSON-RPC response once, and enforces `<= CODE_COLLAB_V3_MAX_MESSAGE_BYTES`.
pub(crate) fn seal_plain_streams_v3_response_bytes<T: Serialize>(
    cipher: &OwnerEnvelopeCipher,
    id: &str,
    method: &str,
    machine_id: &str,
    inner_result: &T,
) -> Option<Vec<u8>> {
    let envelope = cipher.seal_value(inner_result)?;
    let response = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "rpcVersion": "1",
        "machineId": machine_id,
        "result": envelope,
    });
    let bytes = serde_json::to_vec(&response).ok()?;
    (bytes.len() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES).then_some(bytes)
}

fn bounded_unencrypted_error_bytes(
    id: &str,
    method: &str,
    machine_id: &str,
    code: &str,
    message: &str,
) -> Option<Vec<u8>> {
    let response = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "rpcVersion": "1",
        "machineId": machine_id,
        "error": {
            "code": code,
            "message": message,
        }
    });
    let bytes = serde_json::to_vec(&response).ok()?;
    (bytes.len() <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES).then_some(bytes)
}

/// Splits a raw Loro Streams HTTP response body (JSON array, single JSON object,
/// or concatenated JSON values) into `(parsed_value, raw_utf8_byte_len)` pairs.
/// Measures each element's raw UTF-8 byte length BEFORE parsing.
pub(super) fn parse_rpc_request_batch_with_raw_sizes(body: &[u8]) -> Option<Vec<(Value, usize)>> {
    let slices = split_top_level_json_item_slices(body)?;
    let mut out = Vec::with_capacity(slices.len());
    for slice in slices {
        let raw_len = slice.len();
        let val: Value = serde_json::from_slice(slice).ok()?;
        if !val.is_object() {
            return None;
        }
        out.push((val, raw_len));
    }
    Some(out)
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

fn scan_json_value_end(bytes: &[u8], start: usize) -> Option<usize> {
    let first = *bytes.get(start)?;
    match first {
        b'{' | b'[' => {
            let mut depth: usize = 0;
            let mut i = start;
            let mut in_string = false;
            let mut escaped = false;
            while i < bytes.len() {
                let b = bytes[i];
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == b'"' {
                        in_string = false;
                    }
                } else {
                    match b {
                        b'"' => in_string = true,
                        b'{' | b'[' => {
                            depth = depth.checked_add(1)?;
                        }
                        b'}' | b']' => {
                            depth = depth.checked_sub(1)?;
                            if depth == 0 {
                                return Some(i + 1);
                            }
                        }
                        _ => {}
                    }
                }
                i += 1;
            }
            None
        }
        b'"' => {
            let mut i = start + 1;
            let mut escaped = false;
            while i < bytes.len() {
                let b = bytes[i];
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    return Some(i + 1);
                }
                i += 1;
            }
            None
        }
        _ => {
            let mut i = start;
            while i < bytes.len()
                && !matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n' | b',' | b']' | b'}')
            {
                i += 1;
            }
            (i > start).then_some(i)
        }
    }
}

fn split_top_level_json_item_slices(body: &[u8]) -> Option<Vec<&[u8]>> {
    let mut items = Vec::new();
    let mut i = skip_ws(body, 0);
    while i < body.len() {
        match body[i] {
            b'{' => {
                let end = scan_json_value_end(body, i)?;
                items.push(&body[i..end]);
                i = skip_ws(body, end);
            }
            b'[' => {
                i = skip_ws(body, i + 1);
                if body.get(i) == Some(&b']') {
                    i = skip_ws(body, i + 1);
                    continue;
                }
                loop {
                    let elem_start = skip_ws(body, i);
                    let elem_end = scan_json_value_end(body, elem_start)?;
                    items.push(&body[elem_start..elem_end]);
                    i = skip_ws(body, elem_end);
                    match body.get(i)? {
                        b',' => i += 1,
                        b']' => {
                            i = skip_ws(body, i + 1);
                            break;
                        }
                        _ => return None,
                    }
                }
            }
            _ => return None,
        }
    }
    Some(items)
}

fn is_valid_host_instance(raw: &str) -> bool {
    raw.len() == 32 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_common_routing_fields(params: &Value) -> Option<(String, String, String, u64)> {
    const MAX_SAFE_JS_INT: u64 = (1_u64 << 53) - 1;
    let session_id = params.get("sessionId")?.as_str()?;
    let root_id = params.get("rootId")?.as_str()?;
    let host_instance = params.get("hostInstance")?.as_str()?;
    let capability_generation = params.get("capabilityGeneration")?.as_u64()?;
    if !lody_ports::code_collab::is_valid_v3_id(session_id)
        || !lody_ports::is_valid_v3_root_id(root_id)
        || !is_valid_host_instance(host_instance)
        || capability_generation == 0
        || capability_generation > MAX_SAFE_JS_INT
    {
        return None;
    }
    Some((
        session_id.to_string(),
        root_id.to_string(),
        host_instance.to_string(),
        capability_generation,
    ))
}

impl CloudCoordinator {
    /// Returns the trusted plain-Streams v3 context snapshot ONLY when both
    /// `code_collab_rpc` (with a valid 32-hex `hostInstance`) and `code_collab_streams_auth`
    /// are wired. Fail-closed: returns `None` when not end-to-end ready.
    #[allow(dead_code)]
    pub fn code_collab_v3_streams_context(&self) -> Option<CodeCollabV3StreamsContextSnapshot> {
        let rpc = self.ctx.code_collab_rpc.as_ref()?;
        self.ctx.code_collab_streams_auth.as_ref()?;
        let host_instance = rpc.v3_host_instance()?;
        if !is_valid_host_instance(&host_instance) {
            return None;
        }
        let capabilities = rpc.v3_streams_capabilities().sanitize_plain_streams_read();
        if !capabilities.has_any_plain_streams_read() {
            return None;
        }
        Some(CodeCollabV3StreamsContextSnapshot {
            host_instance,
            capability_generation: CODE_COLLAB_V3_CAPABILITY_GENERATION,
            capabilities,
        })
    }

    async fn send_raw_rpc_bytes(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        reply_to: &str,
        bytes: Vec<u8>,
    ) {
        self.send_raw_rpc_bytes_if(link, reply_to, bytes, || true)
            .await;
    }

    async fn send_raw_rpc_bytes_if(
        self: &Arc<Self>,
        link: &WorkspaceCloudLink,
        reply_to: &str,
        bytes: Vec<u8>,
        authorize: impl Fn() -> bool,
    ) {
        let allowed = || !link.cancel.is_cancelled() && !link.auth.is_revoked() && authorize();
        if bytes.len() > CODE_COLLAB_V3_MAX_MESSAGE_BYTES || !allowed() {
            return;
        }
        let Ok(snap) = link.auth.current_or_proactive_refresh(self.as_ref()).await else {
            return;
        };
        if !allowed() {
            return;
        }
        let url = durable_stream_url(&snap.gateway_base_url, reply_to);
        let client = self.current_convex().http_client().clone();
        let send = |token: String, body: Vec<u8>| {
            client
                .post(&url)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .timeout(Duration::from_secs(15))
                .body(body)
                .send()
        };
        let token = snap.token.expose_secret().to_owned();
        if let Ok(res) = send(token, bytes.clone()).await {
            if res.status() == reqwest::StatusCode::UNAUTHORIZED
                && let Ok(fresh) = link
                    .auth
                    .on_gateway_unauthorized(
                        snap.generation,
                        "code-collab v3 reply 401",
                        self.as_ref(),
                    )
                    .await
            {
                if allowed()
                    && let Ok(retry) = send(fresh.token.expose_secret().to_owned(), bytes).await
                    && retry.status().is_success()
                {
                    link.auth.mark_auth_healthy(fresh.generation);
                }
            } else if res.status().is_success() {
                link.auth.mark_auth_healthy(snap.generation);
            }
        }
    }

    pub(super) async fn handle_code_collab_v3_streams_request(
        self: &Arc<Self>,
        link: &Arc<WorkspaceCloudLink>,
        auth_cache: &Arc<CodeCollabV3StreamsAuthCache>,
        req: Value,
        raw_request_bytes: usize,
        reply_to: String,
    ) {
        let ws = WorkspaceId(link.workspace_id.clone());
        let mid = self.ctx.machine_id.clone();
        let Some(id) = req["id"].as_str().map(ToOwned::to_owned) else {
            return;
        };
        if !lody_ports::code_collab::is_valid_v3_id(&id) {
            return;
        }
        let Some(method) = req["method"].as_str().map(ToOwned::to_owned) else {
            return;
        };
        let Some(outer_expires_at) = req["expiresAt"].as_u64() else {
            return;
        };

        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            auth_cache.purge_workspace(&ws.0);
            return;
        }

        // 1. Enforce raw incoming wire byte limit BEFORE decrypting or executing.
        if raw_request_bytes > CODE_COLLAB_V3_MAX_MESSAGE_BYTES {
            if let Some(bytes) = bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "invalid_request",
                "Request exceeds 262144 byte limit.",
            ) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 2. Fail closed on non-plaintext (E2EE) workspaces: never downgrade E2EE to plain Streams.
        if self.workspace_stream_mode(&ws.0) != WorkspaceStreamMode::Plaintext {
            if let Some(bytes) = bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "permission_denied",
                "Plain Streams Code Collab v3 is disabled for this workspace.",
            ) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 3. Decrypt `code-collab-v2-content-envelope`.
        let Ok(envelope) = CodeCollabV2ContentEnvelope::deserialize(&req["params"]) else {
            if let Some(bytes) = bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "invalid_request",
                "Code Collab v3 requires an encrypted content envelope.",
            ) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let Some(cipher) = OwnerEnvelopeCipher::new(&envelope.owner_session_id) else {
            if let Some(bytes) = bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "invalid_request",
                "Invalid encrypted content envelope owner.",
            ) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let Some(inner_json) = cipher.open_envelope(&envelope) else {
            if let Some(bytes) = bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "invalid_request",
                "Failed to decrypt Code Collab v3 content envelope.",
            ) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };

        // 4. Compute exact response envelope overhead `H` and verify minimal error fits before doing any work.
        let Some(fixed_overhead) = plain_streams_response_fixed_overhead_bytes(
            &id,
            &method,
            &mid,
            cipher.owner_session_id(),
            cipher.key_id(),
        ) else {
            return;
        };
        let budget = CodeCollabV3MessageBudget::plain_streams(fixed_overhead);
        let min_err = CodeCollabV3ErrorResponse::new(CodeCollabV3ErrorCode::BudgetTooSmall);
        if !budget.fits(&min_err) {
            return;
        }

        let send_encrypted = |resp: &Value| {
            seal_plain_streams_v3_response_bytes(&cipher, &id, &method, &mid, resp).or_else(|| {
                seal_plain_streams_v3_response_bytes(&cipher, &id, &method, &mid, &min_err)
            })
        };

        // 5. Parse strict inner `{ v3Proof, params }` wrapper.
        let Ok(inner) = StreamsV3InnerRequest::deserialize(inner_json) else {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::InvalidRequest
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let proof = inner.v3_proof;
        if proof.version != 1
            || !inner.params.is_object()
            || !lody_ports::code_collab::is_valid_v3_id(&proof.caller_device_id)
            || !lody_ports::code_collab::is_valid_v3_id(&proof.auth_generation)
            || proof.grant_token.is_empty()
            || proof.grant_token.len() > AUTH_MAX_TOKEN_BYTES
            || proof.grant_token.bytes().any(|b| b.is_ascii_control())
            || proof.pop_signature.is_empty()
            || proof.pop_signature.len() > 256
        {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::InvalidRequest
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        let Some(session_id) = inner
            .params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| lody_ports::code_collab::is_valid_v3_id(s))
            .map(ToOwned::to_owned)
        else {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::InvalidRequest
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };

        // 6. Verify exact proof bindings against outer envelope & canonical params intent BEFORE auth.
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let expected_intent_digest = compute_v3_intent_digest(&inner.params);
        if proof.request_id != id
            || proof.reply_to != reply_to
            || proof.expires_at != outer_expires_at
            || now_ms >= proof.expires_at
            || proof.expires_at > now_ms.saturating_add(PROOF_MAX_WINDOW_MS)
            || proof.intent_digest != expected_intent_digest
        {
            // Never purge other principals' cursors on invalid/forged proof.
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 7. Fail closed when no trusted PoP grant verifier is configured (never purge caches).
        let Some(auth_port) = self.ctx.code_collab_streams_auth.clone() else {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let Some(rpc) = self.ctx.code_collab_rpc.clone() else {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::Unavailable
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };

        let is_write = method == "code-collab/v3-save";
        if is_write && proof.kind != CodeCollabV3StreamsAuthKind::MachineWrite {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 8. Verify short-lived grant (local cache for reads; per-intent for writes).
        let grant_sha256 = hex::encode(Sha256::digest(proof.grant_token.as_bytes()));
        let cache_key = AuthCacheKey {
            workspace_id: ws.0.clone(),
            machine_id: mid.clone(),
            session_id: session_id.clone(),
            owner_session_id: cipher.owner_session_id().to_owned(),
            caller_device_id: proof.caller_device_id.clone(),
            auth_generation: proof.auth_generation.clone(),
            grant_sha256,
            kind: match proof.kind {
                CodeCollabV3StreamsAuthKind::SessionRead => 0,
                CodeCollabV3StreamsAuthKind::MachineWrite => 1,
            },
        };

        let cached_grant = if is_write {
            None
        } else {
            auth_cache.get_valid(&cache_key, now_ms, auth_port.as_ref())
        };

        let grant = if let Some(g) = cached_grant {
            g
        } else {
            let auth_req = CodeCollabV3StreamsAuthRequest {
                workspace_id: ws.0.clone(),
                machine_id: mid.clone(),
                session_id: session_id.clone(),
                owner_session_id: cipher.owner_session_id().to_string(),
                caller_device_id: proof.caller_device_id.clone(),
                auth_generation: proof.auth_generation.clone(),
                request_id: id.clone(),
                reply_to: reply_to.clone(),
                expires_at_ms: proof.expires_at,
                method: method.clone(),
                kind: proof.kind,
                grant_token: proof.grant_token,
                intent_digest: expected_intent_digest.clone(),
            };
            let verify_port = Arc::clone(&auth_port);
            let verified = tokio::task::spawn_blocking(move || verify_port.verify(&auth_req))
                .await
                .ok()
                .and_then(Result::ok)
                .flatten();
            let Some(g) = verified else {
                // Unverified caller: NEVER purge other principals' cursors!
                if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::PermissionDenied
                ))) {
                    self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
                }
                return;
            };
            let now_after = self.ctx.clock.now_epoch_ms().as_u64();
            let valid_access =
                !is_write || g.granted_access == CodeCollabV3StreamsAuthKind::MachineWrite;
            if !valid_access
                || !lody_ports::code_collab::is_valid_v3_id(&g.subject_user_id)
                || g.caller_device_id != proof.caller_device_id
                || g.auth_generation != proof.auth_generation
                || now_after >= g.expires_at_ms
            {
                if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::PermissionDenied
                ))) {
                    self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
                }
                return;
            }
            if auth_port.is_revoked(
                &ws.0,
                &session_id,
                &g.subject_user_id,
                &g.caller_device_id,
                &g.auth_generation,
            ) {
                let revoked_caller = CodeCollabV3VerifiedStreamsCaller {
                    workspace_id: ws.clone(),
                    machine_id: mid.clone(),
                    session_id: session_id.clone(),
                    owner_session_id: cipher.owner_session_id().to_string(),
                    subject_user_id: UserId(g.subject_user_id.clone()),
                    caller_device_id: g.caller_device_id.clone(),
                    auth_generation: g.auth_generation.clone(),
                    scope: g.granted_access,
                    expires_at_ms: g.expires_at_ms,
                };
                auth_cache.purge_principal(
                    &ws.0,
                    &session_id,
                    &g.subject_user_id,
                    &g.caller_device_id,
                    &g.auth_generation,
                );
                rpc.purge_v3_principal_caches(&ws, &session_id, &revoked_caller.principal_key());
                if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::PermissionDenied
                ))) {
                    self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
                }
                return;
            }
            if !is_write {
                auth_cache.insert(cache_key, g.clone(), now_after);
            }
            g
        };

        // 9. Verify per-request Ed25519 Proof-of-Possession signature against the grant's pop_public_key.
        let signing_input = build_pop_signing_input(
            proof.kind,
            &proof.caller_device_id,
            &ws.0,
            &mid,
            &session_id,
            cipher.owner_session_id(),
            &proof.auth_generation,
            &id,
            &method,
            &reply_to,
            proof.expires_at,
            &expected_intent_digest,
        );
        if !verify_ed25519_pop_signature(
            &grant.pop_public_key,
            &signing_input,
            &proof.pop_signature,
        ) {
            // Invalid PoP signature (e.g., attacker observed grantToken under bootstrap key):
            // NEVER purge the legitimate principal's cursors!
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 10. Replay protection: claim `(workspaceId, requestId)` after PoP succeeds.
        let now_claim = self.ctx.clock.now_epoch_ms().as_u64();
        if now_claim >= grant.expires_at_ms
            || !auth_cache.claim_request_id(&ws.0, &id, proof.expires_at, now_claim)
        {
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 11. Construct unforgeable `CodeCollabV3VerifiedStreamsCaller` and dispatch with negotiated read capabilities.
        let verified_caller = CodeCollabV3VerifiedStreamsCaller {
            workspace_id: ws.clone(),
            machine_id: mid.clone(),
            session_id: session_id.clone(),
            owner_session_id: cipher.owner_session_id().to_string(),
            subject_user_id: UserId(grant.subject_user_id.clone()),
            caller_device_id: grant.caller_device_id.clone(),
            auth_generation: grant.auth_generation.clone(),
            scope: grant.granted_access,
            expires_at_ms: grant.expires_at_ms,
        };
        let principal_key = verified_caller.principal_key();
        let method_for_rpc = method.clone();
        let params_for_rpc = inner.params;
        let rpc_for_task = Arc::clone(&rpc);

        let response_value: Value = match tokio::task::spawn_blocking(move || {
            dispatch_verified_v3_streams_rpc(
                rpc_for_task.as_ref(),
                &verified_caller,
                &method_for_rpc,
                &params_for_rpc,
                budget,
            )
        })
        .await
        {
            Ok(val) => val,
            Err(_) => json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::Unavailable
            )),
        };

        // 12. Re-check revocation and cancellation BEFORE delivering response.
        let now_deliver = self.ctx.clock.now_epoch_ms().as_u64();
        if link.cancel.is_cancelled() || link.auth.is_revoked() {
            auth_cache.purge_workspace(&ws.0);
            rpc.purge_v3_principal_caches(&ws, &session_id, &principal_key);
            return;
        }
        if now_deliver >= grant.expires_at_ms
            || auth_port.is_revoked(
                &ws.0,
                &session_id,
                &grant.subject_user_id,
                &grant.caller_device_id,
                &grant.auth_generation,
            )
        {
            auth_cache.purge_principal(
                &ws.0,
                &session_id,
                &grant.subject_user_id,
                &grant.caller_device_id,
                &grant.auth_generation,
            );
            rpc.purge_v3_principal_caches(&ws, &session_id, &principal_key);
            if let Some(bytes) = send_encrypted(&json!(CodeCollabV3ErrorResponse::new(
                CodeCollabV3ErrorCode::PermissionDenied
            ))) {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 13. Seal response and verify final serialized bytes <= 262,144 before sending.
        if let Some(bytes) = send_encrypted(&response_value) {
            self.send_raw_rpc_bytes_if(link, &reply_to, bytes, || {
                self.ctx.clock.now_epoch_ms().as_u64() < proof.expires_at.min(grant.expires_at_ms)
                    && self.workspace_stream_mode(&ws.0) == WorkspaceStreamMode::Plaintext
                    && !auth_port.is_revoked(
                        &ws.0,
                        &session_id,
                        &grant.subject_user_id,
                        &grant.caller_device_id,
                        &grant.auth_generation,
                    )
            })
            .await;
        }
    }
}

fn check_host_context_before_unsupported(
    rpc: &dyn CodeCollabRpcPort,
    params: &Value,
    caps: &CodeCollabV3Capabilities,
) -> Value {
    let Some((_, _, req_host_instance, req_cap_gen)) = validate_common_routing_fields(params)
    else {
        return json!(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::InvalidRequest
        ));
    };
    if let Some(current_host) = rpc.v3_host_instance()
        && (req_host_instance != current_host
            || req_cap_gen != CODE_COLLAB_V3_CAPABILITY_GENERATION)
    {
        return json!(CodeCollabV3ErrorResponse::context_mismatch(
            current_host,
            CODE_COLLAB_V3_CAPABILITY_GENERATION,
            caps.clone(),
        ));
    }
    json!(CodeCollabV3ErrorResponse::new(
        CodeCollabV3ErrorCode::UnsupportedBeforeDispatch
    ))
}

fn dispatch_verified_v3_streams_rpc(
    rpc: &dyn CodeCollabRpcPort,
    caller: &CodeCollabV3VerifiedStreamsCaller,
    method: &str,
    params: &Value,
    budget: CodeCollabV3MessageBudget,
) -> Value {
    // Spec §4: strictly reject `deltaFrom` everywhere in v1.
    // Spec §2: `responseFormat` (binary framing) is local IPC only.
    if params.get("deltaFrom").is_some() || params.get("responseFormat").is_some() {
        return json!(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::InvalidRequest
        ));
    }

    let caps = rpc.v3_streams_capabilities().sanitize_plain_streams_read();

    match method {
        "code-collab/v3-query" => {
            let is_file_query = params.get("kind").and_then(Value::as_str) == Some("file");
            if is_file_query {
                if caps.code_collab_v3_streams_files != Some(1) {
                    return check_host_context_before_unsupported(rpc, params, &caps);
                }
            } else if caps.code_collab_v3_streams_browse != Some(1) {
                return check_host_context_before_unsupported(rpc, params, &caps);
            }
            let Ok(req) = CodeCollabV3QueryRequest::deserialize(params) else {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            };
            if !validate_v3_query_request_with_file(&req) {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            }
            match rpc.v3_streams_query(caller, &req, budget) {
                Ok(resp) => serde_json::to_value(resp).unwrap_or_else(|_| {
                    json!(CodeCollabV3ErrorResponse::new(
                        CodeCollabV3ErrorCode::Unavailable
                    ))
                }),
                Err(_) => json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                )),
            }
        }
        "code-collab/v3-read" => {
            if caps.code_collab_v3_streams_files != Some(1) {
                return check_host_context_before_unsupported(rpc, params, &caps);
            }
            let Ok(req) = CodeCollabV3ReadRequest::deserialize(params) else {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            };
            if !validate_v3_read_request(&req) {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            }
            match rpc.v3_streams_read(caller, &req, budget) {
                Ok(resp) => serde_json::to_value(resp).unwrap_or_else(|_| {
                    json!(CodeCollabV3ErrorResponse::new(
                        CodeCollabV3ErrorCode::Unavailable
                    ))
                }),
                Err(_) => json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                )),
            }
        }
        "code-collab/v3-diff" => {
            let uses_diff_body_fields = params
                .as_object()
                .is_some_and(|obj| V3_DIFF_BODY_FIELDS.iter().any(|key| obj.contains_key(*key)));
            if uses_diff_body_fields {
                if caps.code_collab_v3_streams_diff != Some(1) {
                    return check_host_context_before_unsupported(rpc, params, &caps);
                }
            } else if caps.code_collab_v3_streams_diff_list != Some(1) {
                return check_host_context_before_unsupported(rpc, params, &caps);
            }
            let req: CodeCollabV3DiffRequest = match parse_v3_diff_request(params) {
                Ok(req) => req,
                Err(err_resp) => {
                    return serde_json::to_value(*err_resp).unwrap_or_else(|_| {
                        json!(CodeCollabV3ErrorResponse::new(
                            CodeCollabV3ErrorCode::InvalidRequest
                        ))
                    });
                }
            };
            match rpc.v3_streams_diff(caller, &req, budget) {
                Ok(resp) => serde_json::to_value(resp).unwrap_or_else(|_| {
                    json!(CodeCollabV3ErrorResponse::new(
                        CodeCollabV3ErrorCode::Unavailable
                    ))
                }),
                Err(_) => json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                )),
            }
        }
        "code-collab/v3-diff-read" => {
            if caps.code_collab_v3_streams_diff != Some(1) {
                return check_host_context_before_unsupported(rpc, params, &caps);
            }
            let req = match parse_v3_diff_read_request(params) {
                Ok(req) => req,
                Err(err_resp) => {
                    return serde_json::to_value(*err_resp).unwrap_or_else(|_| {
                        json!(CodeCollabV3ErrorResponse::new(
                            CodeCollabV3ErrorCode::InvalidRequest
                        ))
                    });
                }
            };
            match rpc.v3_streams_diff_read(caller, &req, budget) {
                Ok(resp) => serde_json::to_value(resp).unwrap_or_else(|_| {
                    json!(CodeCollabV3ErrorResponse::new(
                        CodeCollabV3ErrorCode::Unavailable
                    ))
                }),
                Err(_) => json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                )),
            }
        }
        // Save remains strictly disabled on plain Streams until end-to-end write auth & staging land.
        "code-collab/v3-save" => check_host_context_before_unsupported(rpc, params, &caps),
        _ => json!(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::InvalidRequest
        )),
    }
}

#[cfg(test)]
#[path = "code_collab_v3_streams/tests.rs"]
mod tests;
