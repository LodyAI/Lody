//! Plain Loro Streams transport, encryption, PoP proof verification, replay protection,
//! capability-gated dispatch, and budget enforcement for Code Collab v3
//! (`code-collab/v3-{query,read,diff,diff-read,save}`).
//!
//! Security & budget invariants (specs/code-collab-v3.md §2–§6):
//! - Uses `code-collab-v2-content-envelope` (AES-256-GCM, unpadded base64url).
//! - Because the `ownerSessionId`-derived bootstrap key is observable by any workspace
//!   participant who knows `ownerSessionId`, replayable bearer tokens are NEVER accepted.
//! - Only the authenticated broker supplies the device/target reply key. Bind
//!   results to the exact signed request. Never seal replies with the bootstrap key.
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
//!   rejects `deltaFrom` and local-only `responseFormat`. Every opt-in `v3-save` requires
//!   a separate machine write grant, encrypted parameters and an execution claim.

mod cloud_auth;
pub(super) use cloud_auth::cloud_verifier;

use super::{CloudCoordinator, WorkspaceCloudLink, WorkspaceId, WorkspaceStreamMode};
use crate::loro_streams::durable_stream_url;
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ed25519_dalek::{Signature, VerifyingKey};
use hmac::{Hmac, Mac};
use lody_ports::{
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CodeCollabRpcPort,
    CodeCollabV3Capabilities, CodeCollabV3DiffRequest, CodeCollabV3ErrorCode,
    CodeCollabV3ErrorResponse, CodeCollabV3MessageBudget, CodeCollabV3QueryRequest,
    CodeCollabV3ReadRequest, CodeCollabV3SaveRequest, CodeCollabV3StreamsAuthKind,
    CodeCollabV3StreamsAuthPort, CodeCollabV3StreamsAuthRequest,
    CodeCollabV3StreamsContextSnapshot, CodeCollabV3StreamsVerifiedGrant,
    CodeCollabV3VerifiedStreamsCaller, UserId, parse_v3_diff_read_request, parse_v3_diff_request,
    validate_v3_query_request_with_file, validate_v3_read_request, validate_v3_save_request,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::OnceCell;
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
const GRANT_CLOCK_SKEW_MS: u64 = 5_000;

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
struct SessionReadScope {
    owner_user_id: Option<String>,
    local_project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct AuthCacheKey {
    workspace_id: String,
    machine_id: String,
    session_id: String,
    owner_session_id: String,
    caller_device_id: String,
    auth_generation: String,
    scope: SessionReadScope,
    grant_sha256: String,
    kind: u8,
}

type GrantAttempt = OnceCell<Option<CodeCollabV3StreamsVerifiedGrant>>;

#[derive(Default)]
pub(super) struct CodeCollabV3StreamsAuthCache {
    pending: Mutex<BTreeMap<AuthCacheKey, Weak<GrantAttempt>>>,
    recent_misses: Mutex<VecDeque<u64>>,
    entries: Mutex<BTreeMap<AuthCacheKey, CodeCollabV3StreamsVerifiedGrant>>,
    seen_proofs: StreamsReplayWindow,
}

impl CodeCollabV3StreamsAuthCache {
    /// Share only the in-flight decision, including denials. A failed call leaves
    /// no retained decision. The receiver already caps concurrent reads at eight.
    fn attempt(&self, key: &AuthCacheKey) -> Arc<GrantAttempt> {
        let mut pending = self.pending.lock();
        if let Some(attempt) = pending.get(key).and_then(Weak::upgrade) {
            return attempt;
        }
        pending.retain(|_, weak| weak.strong_count() > 0);
        let attempt = Arc::new(OnceCell::new());
        pending.insert(key.clone(), Arc::downgrade(&attempt));
        attempt
    }

    // A self-signed, invented token can pass the cheap local signature check.
    // Bound misses per workspace even if every request rotates its token/key.
    fn allow_miss(&self, now_mono_ms: u64) -> bool {
        let mut misses = self.recent_misses.lock();
        while misses
            .front()
            .is_some_and(|t| now_mono_ms.saturating_sub(*t) >= 10_000)
        {
            misses.pop_front();
        }
        if misses.len() >= 32 {
            return false;
        }
        misses.push_back(now_mono_ms);
        true
    }
}

#[derive(Default)]
pub(super) struct StreamsReplayWindow(Mutex<BTreeMap<(String, String), u64>>);

impl StreamsReplayWindow {
    /// Atomically checks and records `(workspace_id, request_id)` to prevent replay of
    /// captured requests (even within `expiresAt`). Returns `false` on replay.
    fn claim_request_id(
        &self,
        workspace_id: &str,
        request_id: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> bool {
        let mut guard = self.0.lock();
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
}

impl CodeCollabV3StreamsAuthCache {
    fn get_valid(
        &self,
        key: &AuthCacheKey,
        now_ms: u64,
        auth_port: &dyn CodeCollabV3StreamsAuthPort,
    ) -> Option<CodeCollabV3StreamsVerifiedGrant> {
        let mut entries = self.entries.lock();
        let grant = entries.get(key)?.clone();
        if now_ms >= grant.expires_at_ms
            || auth_port.is_revoked(
                &key.workspace_id,
                &key.session_id,
                &grant.subject_user_id,
                &grant.caller_device_id,
                &grant.auth_generation,
            )
        {
            entries.remove(key);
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

/// The bootstrap envelope is readable by workspace participants who know
/// the owner Session ID. Keep draft bytes under a device/target-only key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealedSave {
    session_id: String,
    nonce: String,
    ciphertext: String,
}

fn save_cipher(reply_key: &[u8; 32], request_id: &str) -> Option<Aes256Gcm> {
    let mut mac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(reply_key).ok()?;
    mac.update(b"lody.rpc.machine.save.v1\0");
    mac.update(request_id.as_bytes());
    let key = Zeroizing::new(<[u8; 32]>::from(mac.finalize().into_bytes()));
    Aes256Gcm::new_from_slice(&*key).ok()
}

fn open_sealed_save(params: Value, reply_key: &[u8; 32], request_id: &str) -> Option<Value> {
    let sealed = SealedSave::deserialize(params).ok()?;
    let nonce: [u8; 12] = URL_SAFE_NO_PAD.decode(sealed.nonce).ok()?.try_into().ok()?;
    let ciphertext = URL_SAFE_NO_PAD.decode(sealed.ciphertext).ok()?;
    let raw = Zeroizing::new(
        save_cipher(reply_key, request_id)?
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: b"code-collab/v3-save",
                },
            )
            .ok()?,
    );
    let params: Value = serde_json::from_slice(&raw).ok()?;
    (params.get("sessionId")?.as_str()? == sealed.session_id).then_some(params)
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

    /// The v2 key ID remains a public routing label. Only the broker's
    /// device/target secret and the exact signed RPC may open a response.
    fn for_reply(&self, reply_key: &[u8; 32], pop_signature: &str) -> Self {
        Self {
            owner_session_id: self.owner_session_id.clone(),
            key_id: self.key_id.clone(),
            aad: format!("lody.rpc.reply.v1\0{pop_signature}").into_bytes(),
            cipher: Aes256Gcm::new(reply_key.into()),
        }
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
    pub(super) fn code_collab_v3_streams_context(
        &self,
        workspace_id: &str,
    ) -> Option<CodeCollabV3StreamsContextSnapshot> {
        let mut ctx = self.current_streams_context(workspace_id)?;
        if ctx.capabilities.code_collab_v3_streams_save == Some(1)
            && !self.ctx.code_collab_rpc.as_ref()?.v3_streams_save_ready()
        {
            ctx.capabilities.code_collab_v3_streams_save = None;
        }
        Some(ctx)
    }

    // Request and publication guards must not open the SQLite save ledger.
    fn current_streams_context(
        &self,
        workspace_id: &str,
    ) -> Option<CodeCollabV3StreamsContextSnapshot> {
        if self.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Plaintext
            || self.auth_revoked.load(std::sync::atomic::Ordering::SeqCst)
        {
            return None;
        }
        let rpc = self.ctx.code_collab_rpc.as_ref()?;
        let auth = self.ctx.code_collab_streams_auth.as_ref()?;
        let host_instance = rpc.v3_host_instance()?;
        if !is_valid_host_instance(&host_instance) {
            return None;
        }
        let mut capabilities = rpc.v3_streams_capabilities().sanitize_plain_streams_read();
        if capabilities.code_collab_v3_streams_files == Some(1) && auth.supports_machine_write() {
            capabilities.code_collab_v3_streams_save = Some(1);
        }
        if !capabilities.has_any_plain_streams_read() {
            return None;
        }
        Some(CodeCollabV3StreamsContextSnapshot {
            host_instance,
            capability_generation: CODE_COLLAB_V3_CAPABILITY_GENERATION,
            capabilities,
        })
    }

    fn registered_streams_context(
        &self,
        workspace_id: &str,
    ) -> Option<CodeCollabV3StreamsContextSnapshot> {
        let mut current = self.current_streams_context(workspace_id)?;
        let mut registered = self
            .registration
            .streams_read_contexts
            .lock()
            .get(workspace_id)?
            .clone();
        // A failed save ledger probe must not disable independent file reads.
        let writable = current.capabilities.code_collab_v3_streams_save.take() == Some(1)
            && registered.capabilities.code_collab_v3_streams_save == Some(1);
        registered.capabilities.code_collab_v3_streams_save = None;
        if current != registered {
            return None;
        }
        current.capabilities.code_collab_v3_streams_save = writable.then_some(1);
        Some(current)
    }

    /// Resolve the caller's target and its actual owner separately. No caller
    /// supplied project or user field enters authorization or the cache key.
    fn session_read_scope(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        expected_owner: &str,
    ) -> Option<SessionReadScope> {
        let read = |id: &str| {
            let meta = self.ctx.sync_port.read_session_meta_entry(ws, id).ok()??;
            (meta.session_id == id
                && meta.machine_id == self.ctx.machine_id
                && !meta.is_deleted
                && !meta.is_archived)
                .then_some(meta)
        };
        let target = read(session_id)?;
        let owner = match &target.parent_session_id {
            Some(parent) if parent != session_id && parent == expected_owner => read(parent)?,
            None if session_id == expected_owner => target,
            _ => return None,
        };
        if owner.parent_session_id.is_some() {
            return None;
        }
        Some(SessionReadScope {
            owner_user_id: owner.owner_user_id,
            local_project_id: owner.local_project_id,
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
        // Reserve enough room for a full commit receipt including a 256-byte
        // version with maximum JSON escaping, before claiming any operation.
        if !budget.fits(&min_err)
            || (method == "code-collab/v3-save"
                && budget
                    .encoded_bytes(2048)
                    .is_none_or(|len| len > budget.max_message_bytes))
        {
            return;
        }

        // No trusted reply key yet. Never disclose content, scope, or context
        // in an unauthenticated response, including on later loss of access.
        let deny = || {
            bounded_unencrypted_error_bytes(
                &id,
                &method,
                &mid,
                "permission_denied",
                "Request denied.",
            )
        };

        // 5. Parse strict inner `{ v3Proof, params }` wrapper.
        let Ok(inner) = StreamsV3InnerRequest::deserialize(inner_json) else {
            if let Some(bytes) = deny() {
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
            if let Some(bytes) = deny() {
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
            if let Some(bytes) = deny() {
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
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 7. Fail closed when no trusted PoP grant verifier is configured (never purge caches).
        let Some(auth_port) = self.ctx.code_collab_streams_auth.clone() else {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let Some(rpc) = self.ctx.code_collab_rpc.clone() else {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };

        let is_write = method == "code-collab/v3-save";
        let registered = || {
            self.registered_streams_context(&ws.0)
                .filter(|ctx| !is_write || ctx.capabilities.code_collab_v3_streams_save == Some(1))
        };
        if is_write && proof.kind != CodeCollabV3StreamsAuthKind::MachineWrite {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 8. Reject forged proofs locally, before touching Session metadata or the network.
        // The key in the token is only a hint until the backend attests it.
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
        let Some(proof_key) = auth_port.proof_key_hint(&proof.grant_token).filter(|key| {
            registered().is_some()
                && (is_write || proof.kind == CodeCollabV3StreamsAuthKind::SessionRead)
                && verify_ed25519_pop_signature(key, &signing_input, &proof.pop_signature)
        }) else {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };

        let scope = || self.session_read_scope(&ws, &session_id, cipher.owner_session_id());
        let Some(target) = scope() else {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let active = || {
            !link.cancel.is_cancelled()
                && !link.auth.is_revoked()
                && registered().is_some()
                && scope().as_ref() == Some(&target)
        };
        let cache_key = AuthCacheKey {
            workspace_id: ws.0.clone(),
            machine_id: mid.clone(),
            session_id: session_id.clone(),
            owner_session_id: cipher.owner_session_id().to_owned(),
            caller_device_id: proof.caller_device_id.clone(),
            auth_generation: proof.auth_generation.clone(),
            scope: target.clone(),
            grant_sha256: hex::encode(Sha256::digest(proof.grant_token.as_bytes())),
            kind: u8::from(is_write),
        };

        // 9. Coalesce and cache grants separately by access kind. Each
        // operation still needs its own fresh signature and request ID.
        let attempt = auth_cache.attempt(&cache_key);
        let grant = attempt
            .get_or_init(|| async {
                let now = self.ctx.clock.now_epoch_ms().as_u64();
                if let Some(grant) = auth_cache.get_valid(&cache_key, now, auth_port.as_ref()) {
                    return Some(grant);
                }
                if now >= proof.expires_at
                    || !auth_cache.allow_miss(self.ctx.clock.now_monotonic_ms().as_u64())
                {
                    return None;
                }
                let auth_req = CodeCollabV3StreamsAuthRequest {
                    workspace_id: ws.0.clone(),
                    machine_id: mid.clone(),
                    session_id: session_id.clone(),
                    owner_session_id: cache_key.owner_session_id.clone(),
                    session_owner_user_id: target.owner_user_id.clone(),
                    local_project_id: target.local_project_id.clone(),
                    caller_device_id: proof.caller_device_id.clone(),
                    auth_generation: proof.auth_generation.clone(),
                    request_id: id.clone(),
                    reply_to: reply_to.clone(),
                    expires_at_ms: proof.expires_at,
                    method: method.clone(),
                    kind: proof.kind,
                    grant_token: proof.grant_token,
                    intent_digest: expected_intent_digest,
                };
                let mut grant = tokio::select! {
                    _ = link.cancel.cancelled() => return None,
                    result = auth_port.verify(&auth_req) => result.ok()??,
                };
                let checked_at = self.ctx.clock.now_epoch_ms().as_u64();
                // Accommodate a slightly faster server clock without allowing
                // skew or round-trip time to extend the local two-minute lease.
                if grant.expires_at_ms
                    > checked_at.saturating_add(PROOF_MAX_WINDOW_MS + GRANT_CLOCK_SKEW_MS)
                {
                    return None;
                }
                grant.expires_at_ms = grant
                    .expires_at_ms
                    .min(now.saturating_add(PROOF_MAX_WINDOW_MS));
                if grant.granted_access != proof.kind
                    || grant.pop_public_key != proof_key
                    || !lody_ports::code_collab::is_valid_v3_id(&grant.subject_user_id)
                    || grant.caller_device_id != proof.caller_device_id
                    || grant.auth_generation != proof.auth_generation
                    || (is_write && self.cloud_user_id.lock().as_str() != grant.subject_user_id)
                    || checked_at >= grant.expires_at_ms
                    || !active()
                {
                    return None;
                }
                if !auth_port.is_revoked(
                    &ws.0,
                    &session_id,
                    &grant.subject_user_id,
                    &grant.caller_device_id,
                    &grant.auth_generation,
                ) {
                    auth_cache.insert(cache_key.clone(), grant.clone(), checked_at);
                }
                Some(grant)
            })
            .await
            .clone();
        // Do not let slow response publication extend a completed attempt.
        drop(attempt);
        let Some(grant) =
            grant.filter(|g| g.pop_public_key == proof_key && g.granted_access == proof.kind)
        else {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        };
        let verified_caller = CodeCollabV3VerifiedStreamsCaller {
            workspace_id: ws.clone(),
            machine_id: mid.clone(),
            session_id: session_id.clone(),
            owner_session_id: cipher.owner_session_id().to_string(),
            subject_user_id: UserId(grant.subject_user_id.clone()),
            caller_device_id: grant.caller_device_id.clone(),
            auth_generation: grant.auth_generation.clone(),
            scope: grant.granted_access,
            expires_at_ms: grant.expires_at_ms.min(proof.expires_at),
        };
        let principal_key = verified_caller.principal_key();
        let admitted = || {
            active()
                && (!is_write || self.cloud_user_id.lock().as_str() == grant.subject_user_id)
                && !auth_port.is_revoked(
                    &ws.0,
                    &session_id,
                    &grant.subject_user_id,
                    &grant.caller_device_id,
                    &grant.auth_generation,
                )
        };
        let purge = || {
            auth_cache.purge_principal(
                &ws.0,
                &session_id,
                &grant.subject_user_id,
                &grant.caller_device_id,
                &grant.auth_generation,
            );
            rpc.purge_v3_principal_caches(&ws, &session_id, &principal_key);
        };
        if !admitted() {
            purge();
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        let params_for_rpc = if is_write {
            let Some(params) = open_sealed_save(inner.params, &grant.reply_key, &id) else {
                if let Some(bytes) = deny() {
                    self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
                }
                return;
            };
            params
        } else {
            inner.params
        };
        // 10. Claim every operation once after authenticating its complete intent.
        // Writes survive link replacement. A daemon restart changes hostInstance
        // and a fresh status request can reconcile the durable save ledger.
        let claims = if is_write {
            &self.registration.streams_write_claims
        } else {
            &auth_cache.seen_proofs
        };
        let now_claim = self.ctx.clock.now_epoch_ms().as_u64();
        if now_claim >= grant.expires_at_ms
            || !claims.claim_request_id(&ws.0, &id, proof.expires_at, now_claim)
        {
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        // 11. Blocking writes can outlive cancellation of this async task.
        // Pass a live check through to the last physical replacement boundary.
        let method_for_rpc = method.clone();
        let rpc_for_task = Arc::clone(&rpc);
        let coordinator = Arc::clone(self);
        let worker_link = Arc::clone(link);
        let worker_auth = Arc::clone(&auth_port);
        let worker_target = target.clone();
        let mut response_value: Value = match tokio::task::spawn_blocking(move || {
            let caller = &verified_caller;
            let guard = || {
                !worker_link.cancel.is_cancelled()
                    && !worker_link.auth.is_revoked()
                    && coordinator.ctx.clock.now_epoch_ms().as_u64() < caller.expires_at_ms
                    && coordinator.cloud_user_id.lock().as_str() == caller.subject_user_id.0
                    && coordinator
                        .registered_streams_context(&caller.workspace_id.0)
                        .is_some_and(|ctx| ctx.capabilities.code_collab_v3_streams_save == Some(1))
                    && !worker_auth.is_revoked(
                        &caller.workspace_id.0,
                        &caller.session_id,
                        &caller.subject_user_id.0,
                        &caller.caller_device_id,
                        &caller.auth_generation,
                    )
                    && coordinator
                        .session_read_scope(
                            &caller.workspace_id,
                            &caller.session_id,
                            &caller.owner_session_id,
                        )
                        .as_ref()
                        == Some(&worker_target)
            };
            dispatch_verified_v3_streams_rpc(
                rpc_for_task.as_ref(),
                caller,
                &method_for_rpc,
                &params_for_rpc,
                budget,
                &guard,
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
        if !admitted() || now_deliver >= grant.expires_at_ms {
            purge();
            if let Some(bytes) = deny() {
                self.send_raw_rpc_bytes(link, &reply_to, bytes).await;
            }
            return;
        }

        if response_value["code"] == "context_mismatch"
            && let Some(ctx) = registered()
        {
            response_value = json!(CodeCollabV3ErrorResponse::context_mismatch(
                ctx.host_instance,
                ctx.capability_generation,
                ctx.capabilities,
            ));
        }
        // 13. Seal response and verify final serialized bytes <= 262,144 before sending.
        let reply_cipher = cipher.for_reply(&grant.reply_key, &proof.pop_signature);
        if let Some(bytes) =
            seal_plain_streams_v3_response_bytes(&reply_cipher, &id, &method, &mid, &response_value)
                .or_else(|| {
                    seal_plain_streams_v3_response_bytes(
                        &reply_cipher,
                        &id,
                        &method,
                        &mid,
                        &min_err,
                    )
                })
        {
            self.send_raw_rpc_bytes_if(link, &reply_to, bytes, || {
                self.ctx.clock.now_epoch_ms().as_u64() < proof.expires_at.min(grant.expires_at_ms)
                    && admitted()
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
    write_guard: &(dyn Fn() -> bool + Sync),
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
        "code-collab/v3-save" => {
            if caller.scope != CodeCollabV3StreamsAuthKind::MachineWrite || !write_guard() {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::PermissionDenied
                ));
            }
            let Ok(req) = CodeCollabV3SaveRequest::deserialize(params) else {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            };
            let (session, _, instance, generation, _) = req.routing();
            if session != caller.session_id || !validate_v3_save_request(&req) {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::InvalidRequest
                ));
            }
            if !rpc.v3_streams_save_ready() {
                return json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                ));
            }
            if rpc.v3_host_instance().as_deref() != Some(instance)
                || generation != CODE_COLLAB_V3_CAPABILITY_GENERATION
            {
                return check_host_context_before_unsupported(rpc, params, &caps);
            }
            match rpc.v3_streams_save(caller, &req, budget, write_guard) {
                Ok(resp) => json!(resp),
                Err(_) => json!(CodeCollabV3ErrorResponse::new(
                    CodeCollabV3ErrorCode::Unavailable
                )),
            }
        }
        _ => json!(CodeCollabV3ErrorResponse::new(
            CodeCollabV3ErrorCode::InvalidRequest
        )),
    }
}

#[cfg(test)]
#[path = "code_collab_v3_streams/tests.rs"]
mod tests;
