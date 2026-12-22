#![forbid(unsafe_code)]

use crate::code_collab::{CodeCollabAllChangesScope, CodeCollabDirEntryKind};
use crate::code_collab_v3_diff::{CodeCollabV3DiffDetail, CodeCollabV3DiffDetailsOk};
use crate::code_collab_v3_files::{
    CodeCollabV3BlockEncoding, CodeCollabV3FileOk, CodeCollabV3FileUnchanged,
    CodeCollabV3InlineRange, CodeCollabV3LocateLineFound, CodeCollabV3LocateLineSeeking,
    CodeCollabV3QueryFileParams,
};
use serde::{Deserialize, Serialize};

/// Maximum serialized UTF-8 byte length of any single v3 application message (256 KiB).
pub const CODE_COLLAB_V3_MAX_MESSAGE_BYTES: usize = 256 * 1024;
/// Maximum UTF-8 byte length of a relative path in v3 requests.
pub const CODE_COLLAB_V3_MAX_PATH_BYTES: usize = 4_096;
/// Maximum UTF-8 byte length of a search query `q` in v3 requests.
pub const CODE_COLLAB_V3_MAX_QUERY_BYTES: usize = 512;
/// Maximum ASCII byte length of an opaque token (`cursor`, `ifRevision`, `revision`, `itemId`, `comparisonId`).
pub const CODE_COLLAB_V3_MAX_TOKEN_LEN: usize = 256;
/// Default page entry limit for v3 list requests.
pub const CODE_COLLAB_V3_DEFAULT_LIMIT: usize = 64;
/// Maximum page entry limit for v3 list requests.
pub const CODE_COLLAB_V3_MAX_LIMIT: usize = 128;
/// Maximum number of paths in a `check` batch.
pub const CODE_COLLAB_V3_MAX_CHECK_PATHS: usize = 128;
/// Maximum number of raw directory/walk candidates inspected per page step.
pub const CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP: usize = 1_024;
/// Initial capability generation advertised by a freshly started host instance.
pub const CODE_COLLAB_V3_CAPABILITY_GENERATION: u64 = 1;
/// Exact UTF-8 byte overhead of `{"ok":true,"result":}` around a local machine RPC `result`.
pub const CODE_COLLAB_V3_LOCAL_ENVELOPE_OVERHEAD_BYTES: usize = 21;
/// Maximum `LocalMachineRpcResponse` JSON UTF-8 bytes fitting in one E2EE Feature RPC
/// `{id,frame}` hex envelope (`52 + 2 * (175 + 58 + 8 + outcome_bytes) <= 262_144`).
pub const CODE_COLLAB_V3_E2EE_MAX_OUTCOME_BYTES: usize = 130_805;

/// Closed set of v3 response error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3ErrorCode {
    Stale,
    ContextMismatch,
    InvalidRequest,
    PermissionDenied,
    Busy,
    BudgetTooSmall,
    Unavailable,
    TurnUnavailable,
    HandleExpired,
    FileNotFound,
    TooLarge,
    UnsupportedBinary,
    InvalidEncoding,
    PathConflict,
    DigestMismatch,
    UploadExpired,
    MissingBlocks,
    IntentMismatch,
    QuotaExceeded,
    LineOutOfRange,
    RangeOutOfBounds,
    UnsupportedBeforeDispatch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3OkStatus {
    Ok,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3UnchangedStatus {
    Unchanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3ErrorStatus {
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3Coverage {
    Partial,
    Complete,
    Limited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3Consistency {
    Live,
    Snapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3SearchOrder {
    Discovery,
    Ranked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3CheckEntryKind {
    File,
    Dir,
    Missing,
    Unavailable,
}

/// Wire encoding model used to calculate the exact outer message byte length.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CodeCollabV3MessageEncoding {
    /// Unencrypted JSON wrapped in a fixed-size outer JSON envelope (Local IPC).
    PlainJson,
    /// `code-collab-v2-content-envelope` (AES-256-GCM with 16-byte tag, unpadded base64url).
    /// Total bytes = `envelope_overhead_bytes + ceil(4 * (inner_json_bytes + 16) / 3)`.
    ContentEnvelopeAesGcmBase64Url,
}

/// Transport message budget for one v3 response, accounting for the outer envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CodeCollabV3MessageBudget {
    pub max_message_bytes: usize,
    pub envelope_overhead_bytes: usize,
    pub encoding: CodeCollabV3MessageEncoding,
}

impl CodeCollabV3MessageBudget {
    pub const LOCAL_IPC: Self = Self {
        max_message_bytes: CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
        envelope_overhead_bytes: CODE_COLLAB_V3_LOCAL_ENVELOPE_OVERHEAD_BYTES,
        encoding: CodeCollabV3MessageEncoding::PlainJson,
    };

    /// Creates a plain Loro Streams response budget from the exact outer JSON length `H`
    /// (with `ciphertext` empty and 16-char `iv`).
    pub const fn plain_streams(fixed_envelope_bytes: usize) -> Self {
        Self {
            max_message_bytes: CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
            envelope_overhead_bytes: fixed_envelope_bytes,
            encoding: CodeCollabV3MessageEncoding::ContentEnvelopeAesGcmBase64Url,
        }
    }

    /// Computes exact encoded outer message bytes for an inner JSON payload of `inner_bytes`.
    pub fn encoded_bytes(&self, inner_bytes: usize) -> Option<usize> {
        let payload_bytes = match self.encoding {
            CodeCollabV3MessageEncoding::PlainJson => inner_bytes,
            CodeCollabV3MessageEncoding::ContentEnvelopeAesGcmBase64Url => {
                // AES-256-GCM adds a 16-byte auth tag; unpadded base64url length is
                // floor((n * 4 + 2) / 3).
                let cipher_bytes = inner_bytes.checked_add(16)?;
                cipher_bytes.checked_mul(4)?.checked_add(2)? / 3
            }
        };
        payload_bytes.checked_add(self.envelope_overhead_bytes)
    }

    /// Exact single-terminal-frame E2EE Feature RPC response budget:
    /// `52 + 2 * (175 + 58 + 8 + 21 + result_json_bytes) <= 262_144`
    /// iff `result_json_bytes + 21 <= 130_805`.
    pub const E2EE_FEATURE_RPC: Self = Self {
        max_message_bytes: CODE_COLLAB_V3_E2EE_MAX_OUTCOME_BYTES,
        envelope_overhead_bytes: CODE_COLLAB_V3_LOCAL_ENVELOPE_OVERHEAD_BYTES,
        encoding: CodeCollabV3MessageEncoding::PlainJson,
    };

    /// Returns the total encoded message bytes when `result` fits within `max_message_bytes`.
    pub fn total_bytes_if_fits<T: Serialize>(&self, result: &T) -> Option<usize> {
        let encoded = serde_json::to_vec(result).ok()?;
        let total = self.encoded_bytes(encoded.len())?;
        (total <= self.max_message_bytes).then_some(total)
    }

    pub fn fits<T: Serialize>(&self, result: &T) -> bool {
        self.total_bytes_if_fits(result).is_some()
    }
}

/// Optional request fields may be omitted but not sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3ErrorResponse {
    pub status: CodeCollabV3ErrorStatus,
    pub code: CodeCollabV3ErrorCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<CodeCollabV3Capabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

impl CodeCollabV3ErrorResponse {
    pub fn new(code: CodeCollabV3ErrorCode) -> Self {
        Self {
            status: CodeCollabV3ErrorStatus::Error,
            code,
            host_instance: None,
            capability_generation: None,
            capabilities: None,
            retryable: None,
            retry_after_ms: None,
            index: None,
        }
    }

    pub fn retryable(code: CodeCollabV3ErrorCode, retryable: bool) -> Self {
        let mut resp = Self::new(code);
        resp.retryable = Some(retryable);
        resp
    }

    pub fn context_mismatch(
        host_instance: impl Into<String>,
        capability_generation: u64,
        capabilities: CodeCollabV3Capabilities,
    ) -> Self {
        let mut resp = Self::new(CodeCollabV3ErrorCode::ContextMismatch);
        resp.host_instance = Some(host_instance.into());
        resp.capability_generation = Some(capability_generation);
        resp.capabilities = Some(capabilities);
        resp
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = Some(retryable);
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3UnchangedResponse {
    pub status: CodeCollabV3UnchangedStatus,
    pub revision: String,
}

impl CodeCollabV3UnchangedResponse {
    pub fn new(revision: impl Into<String>) -> Self {
        Self {
            status: CodeCollabV3UnchangedStatus::Unchanged,
            revision: revision.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3ItemTooLarge {
    pub error: String,
    pub item_id: String,
}

impl CodeCollabV3ItemTooLarge {
    pub fn new(item_id: impl Into<String>) -> Self {
        Self {
            error: "item_too_large".to_string(),
            item_id: item_id.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3EntryOrTooLarge<T> {
    Entry(T),
    TooLarge(CodeCollabV3ItemTooLarge),
}

// --- v3-context ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3ContextRequest {
    pub session_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3Capabilities {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_local_browse: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_local_diff_list: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_e2ee_browse: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_e2ee_diff_list: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_e2ee_files: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_e2ee_diff: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_e2ee_save: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_local_files: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_local_save: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_local_diff: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_streams_browse: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_streams_diff_list: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_streams_files: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_streams_diff: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_collab_v3_streams_save: Option<u32>,
}

impl CodeCollabV3Capabilities {
    pub fn e2ee_list_plane() -> Self {
        Self {
            code_collab_v3_e2ee_browse: Some(1),
            code_collab_v3_e2ee_diff_list: Some(1),
            ..Self::default()
        }
    }

    /// Opt-in E2EE body-read plane capabilities (Browse + DiffList + Files + Diff; never Save).
    pub fn e2ee_body_read_plane() -> Self {
        Self {
            code_collab_v3_e2ee_browse: Some(1),
            code_collab_v3_e2ee_diff_list: Some(1),
            code_collab_v3_e2ee_files: Some(1),
            code_collab_v3_e2ee_diff: Some(1),
            ..Self::default()
        }
    }

    /// Signed owner writes require the full encrypted read plane.
    pub fn e2ee_save_plane() -> Self {
        Self {
            code_collab_v3_e2ee_save: Some(1),
            ..Self::e2ee_body_read_plane()
        }
    }

    pub fn local_phase1() -> Self {
        Self {
            code_collab_v3_local_browse: Some(1),
            code_collab_v3_local_diff_list: Some(1),
            ..Self::default()
        }
    }

    pub fn streams_list() -> Self {
        Self {
            code_collab_v3_streams_browse: Some(1),
            code_collab_v3_streams_diff_list: Some(1),
            ..Self::default()
        }
    }

    pub fn streams_read_only() -> Self {
        Self {
            code_collab_v3_streams_browse: Some(1),
            code_collab_v3_streams_diff_list: Some(1),
            code_collab_v3_streams_files: Some(1),
            code_collab_v3_streams_diff: Some(1),
            ..Self::default()
        }
    }

    /// Sanitizes capabilities for the plain-Streams read-only plane:
    /// strips non-Streams and Save capabilities, enforces v1 exact match,
    /// and applies spec §6 implications (`files => browse`, `diff => diffList`).
    pub fn sanitize_plain_streams_read(&self) -> Self {
        let has_files = self.code_collab_v3_streams_files == Some(1);
        let has_diff = self.code_collab_v3_streams_diff == Some(1);
        let has_browse = has_files || self.code_collab_v3_streams_browse == Some(1);
        let has_diff_list = has_diff || self.code_collab_v3_streams_diff_list == Some(1);
        Self {
            code_collab_v3_streams_browse: has_browse.then_some(1),
            code_collab_v3_streams_diff_list: has_diff_list.then_some(1),
            code_collab_v3_streams_files: has_files.then_some(1),
            code_collab_v3_streams_diff: has_diff.then_some(1),
            ..Self::default()
        }
    }

    pub fn has_any_plain_streams_read(&self) -> bool {
        self.code_collab_v3_streams_browse == Some(1)
            || self.code_collab_v3_streams_diff_list == Some(1)
            || self.code_collab_v3_streams_files == Some(1)
            || self.code_collab_v3_streams_diff == Some(1)
    }
}

/// Trusted remote context snapshot for plain Loro Streams Code Collab v3.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3StreamsContextSnapshot {
    pub host_instance: String,
    pub capability_generation: u64,
    pub capabilities: CodeCollabV3Capabilities,
}

/// Access level requested/verified for a plain Loro Streams Code Collab v3 PoP proof.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CodeCollabV3StreamsAuthKind {
    #[serde(rename = "session-read-pop-v1")]
    SessionRead,
    #[serde(rename = "machine-write-pop-v1")]
    MachineWrite,
}

/// Unforgeable (non-`Deserialize`) verified plain-Streams caller grant constructed
/// exclusively after Ed25519 PoP signature, replay-guard, and `CodeCollabV3StreamsAuthPort`
/// verification at the plain-Streams boundary.
///
/// Intentionally omits `Deserialize` and carries explicit typed fields so authorization
/// can never be spoofed via `ProfileId` or `UserId` string prefixes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3VerifiedStreamsCaller {
    pub workspace_id: crate::WorkspaceId,
    pub machine_id: String,
    pub session_id: String,
    pub owner_session_id: String,
    pub subject_user_id: crate::UserId,
    pub caller_device_id: String,
    pub auth_generation: String,
    pub scope: CodeCollabV3StreamsAuthKind,
    pub expires_at_ms: u64,
}

impl CodeCollabV3VerifiedStreamsCaller {
    /// Stable, plane-scoped principal key binding subject, calling device, and auth generation.
    pub fn principal_key(&self) -> String {
        let escape = |value: &str| value.replace('%', "%25").replace(':', "%3A");
        format!(
            "streams-pop:{}:{}:{}",
            escape(&self.subject_user_id.0),
            escape(&self.caller_device_id),
            escape(&self.auth_generation)
        )
    }
}

/// Grant verification request passed to `CodeCollabV3StreamsAuthPort` after validating
/// outer routing, `replyTo`, and `intentDigest`.
#[derive(Clone, PartialEq, Eq)]
pub struct CodeCollabV3StreamsAuthRequest {
    /// Resolved on the Host from the actual root Session, never supplied by a caller.
    pub session_owner_user_id: Option<String>,
    pub local_project_id: Option<String>,
    pub workspace_id: String,
    pub machine_id: String,
    pub session_id: String,
    pub owner_session_id: String,
    pub caller_device_id: String,
    pub auth_generation: String,
    pub request_id: String,
    pub reply_to: String,
    pub expires_at_ms: u64,
    pub method: String,
    pub kind: CodeCollabV3StreamsAuthKind,
    /// Short-lived backend-signed grant token attesting `pop_public_key` + scope + expiry.
    /// Never usable as a standalone bearer token because every request also requires a fresh
    /// Ed25519 Proof-of-Possession signature over the canonical request binding.
    pub grant_token: String,
    /// `"sha256:<64 lower hex>"` digest of the canonical request intent.
    pub intent_digest: String,
}

/// Verified caller grant returned by `CodeCollabV3StreamsAuthPort`.
#[derive(Clone, PartialEq, Eq)]
pub struct CodeCollabV3StreamsVerifiedGrant {
    /// Secret shared with the calling device via the trusted broker for this
    /// target only. Never serialize it, derive it from the grant token or log it.
    pub reply_key: std::sync::Arc<zeroize::Zeroizing<[u8; 32]>>,
    pub subject_user_id: String,
    pub caller_device_id: String,
    pub auth_generation: String,
    /// Raw 32-byte Ed25519 verifying key bound to `caller_device_id` for per-request PoP verification.
    pub pop_public_key: [u8; 32],
    pub granted_access: CodeCollabV3StreamsAuthKind,
    pub expires_at_ms: u64,
}

/// Authorization I/O is asynchronous and bounded by the transport.
pub type StreamsGrantFuture<'a> = std::pin::Pin<
    Box<
        dyn std::future::Future<
                Output = crate::PortResult<Option<CodeCollabV3StreamsVerifiedGrant>>,
            > + Send
            + 'a,
    >,
>;

/// Port for verifying short-lived PoP-bound caller grants on plain Loro Streams Code Collab v3.
///
/// Plain Loro Streams uses an `ownerSessionId`-derived bootstrap content envelope that any
/// workspace participant who knows `ownerSessionId` can decrypt. Therefore, a replayable bearer
/// token MUST NEVER be trusted on this plane. Instead, `verify` validates a short-lived grant
/// attesting the caller device's Ed25519 `pop_public_key`, and the Host verifies a fresh
/// per-request Ed25519 PoP signature binding `(callerDeviceId, workspaceId, machineId, sessionId,
/// ownerSessionId, authGeneration, requestId, method, replyTo, expiresAt, intentDigest)` plus
/// replay protection and live revocation.
pub trait CodeCollabV3StreamsAuthPort: Send + Sync {
    /// Read-only verifiers must never announce or admit saves.
    fn supports_machine_write(&self) -> bool {
        false
    }

    /// Untrusted key hint used only to reject bogus signatures before network I/O.
    /// The verified grant must independently attest the same key.
    fn proof_key_hint(&self, token: &str) -> Option<[u8; 32]>;

    fn verify<'a>(&'a self, req: &'a CodeCollabV3StreamsAuthRequest) -> StreamsGrantFuture<'a>;

    /// Fast local revocation check called before reusing a cached grant and before
    /// delivering any response.
    fn is_revoked(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _subject_user_id: &str,
        _caller_device_id: &str,
        _auth_generation: &str,
    ) -> bool;
}

/// Validates a parsed `CodeCollabV3QueryRequest` against wire length, identifier, and path rules.
pub fn validate_v3_query_request(req: &CodeCollabV3QueryRequest) -> bool {
    const MAX_SAFE_JS_INT: u64 = (1_u64 << 53) - 1;
    let common = &req.common;
    if !crate::code_collab::is_valid_v3_id(&common.session_id)
        || !crate::code_collab::is_valid_v3_root_id(&common.root_id)
        || common.host_instance.len() != 32
        || !common
            .host_instance
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || common.capability_generation == 0
        || common.capability_generation > MAX_SAFE_JS_INT
    {
        return false;
    }
    if let Some(limit) = common.limit
        && (limit == 0 || limit > CODE_COLLAB_V3_MAX_LIMIT)
    {
        return false;
    }
    if let Some(cursor) = &common.cursor
        && !crate::code_collab::is_valid_v3_opaque_token(cursor)
    {
        return false;
    }
    if let Some(if_rev) = &common.if_revision
        && !crate::code_collab::is_valid_v3_opaque_token(if_rev)
    {
        return false;
    }
    if common.cursor.is_some() && common.if_revision.is_some() {
        return false;
    }
    match &req.kind {
        CodeCollabV3QueryKind::File(_) => false,
        CodeCollabV3QueryKind::Dir { path } => is_valid_v3_rel_path(path, true),
        CodeCollabV3QueryKind::Search { q } => {
            q.len() <= CODE_COLLAB_V3_MAX_QUERY_BYTES && !q.contains('\0')
        }
        CodeCollabV3QueryKind::Check { paths } => {
            !paths.is_empty()
                && paths.len() <= CODE_COLLAB_V3_MAX_CHECK_PATHS
                && paths.iter().all(|p| is_valid_v3_rel_path(p, false))
        }
    }
}

/// Validates list or file queries when the transport has negotiated the corresponding read capability.
pub fn validate_v3_query_request_with_file(req: &CodeCollabV3QueryRequest) -> bool {
    const MAX_SAFE_JS_INT: u64 = (1_u64 << 53) - 1;
    let common = &req.common;
    if !crate::code_collab::is_valid_v3_id(&common.session_id)
        || !crate::code_collab::is_valid_v3_root_id(&common.root_id)
        || common.host_instance.len() != 32
        || !common
            .host_instance
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || common.capability_generation == 0
        || common.capability_generation > MAX_SAFE_JS_INT
    {
        return false;
    }
    match &req.kind {
        CodeCollabV3QueryKind::File(params) => {
            common.limit.is_none()
                && common.cursor.is_none()
                && common.if_revision.is_none()
                && crate::code_collab_v3_files::validate_v3_query_file_params(params)
        }
        _ => validate_v3_query_request(req),
    }
}

fn is_valid_v3_rel_path(path: &str, allow_empty: bool) -> bool {
    if path.is_empty() {
        return allow_empty;
    }
    if path.len() > CODE_COLLAB_V3_MAX_PATH_BYTES || path.starts_with('/') {
        return false;
    }
    if path.bytes().any(|b| b.is_ascii_control() || b == b'\\') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3ContextOk {
    pub status: CodeCollabV3OkStatus,
    pub host_instance: String,
    pub capability_generation: u64,
    pub capabilities: CodeCollabV3Capabilities,
}

/// Trusted E2EE Feature RPC target context snapshot published into encrypted
/// Workspace Meta once the host's E2EE Streams RPC handler is active (spec §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct E2eeCodeCollabV3ContextSnapshot {
    pub host_instance: String,
    pub capability_generation: u64,
    pub capabilities: CodeCollabV3Capabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3ContextResponse {
    Ok(CodeCollabV3ContextOk),
    Error(CodeCollabV3ErrorResponse),
}

impl CodeCollabV3ContextResponse {
    pub fn ok(
        host_instance: impl Into<String>,
        capability_generation: u64,
        capabilities: CodeCollabV3Capabilities,
    ) -> Self {
        Self::Ok(CodeCollabV3ContextOk {
            status: CodeCollabV3OkStatus::Ok,
            host_instance: host_instance.into(),
            capability_generation,
            capabilities,
        })
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::new(code))
    }
}

// --- v3-query ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3CommonParams {
    pub session_id: String,
    pub root_id: String,
    pub host_instance: String,
    pub capability_generation: u64,
    #[serde(default, deserialize_with = "present_non_null")]
    pub limit: Option<usize>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub cursor: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub if_revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum RawV3QueryRequest {
    #[serde(rename_all = "camelCase")]
    Dir {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
        path: String,
    },
    #[serde(rename_all = "camelCase")]
    Search {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
        q: String,
    },
    #[serde(rename_all = "camelCase")]
    Check {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
        paths: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    File {
        session_id: String,
        root_id: String,
        host_instance: String,
        capability_generation: u64,
        path: String,
        #[serde(default, deserialize_with = "present_non_null")]
        known_digest: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        require_digest: Option<bool>,
        #[serde(default, deserialize_with = "present_non_null")]
        locate_line: Option<u64>,
        #[serde(default, deserialize_with = "present_non_null")]
        seek_cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        accept_encodings: Option<Vec<CodeCollabV3BlockEncoding>>,
        #[serde(default, deserialize_with = "present_non_null")]
        inline_budget_bytes: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        inline_range: Option<CodeCollabV3InlineRange>,
        #[serde(default, deserialize_with = "present_non_null")]
        known_keys: Option<Vec<String>>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeCollabV3QueryKind {
    Dir { path: String },
    Search { q: String },
    Check { paths: Vec<String> },
    File(Box<CodeCollabV3QueryFileParams>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3QueryRequest {
    pub common: CodeCollabV3CommonParams,
    pub kind: CodeCollabV3QueryKind,
}

impl<'de> Deserialize<'de> for CodeCollabV3QueryRequest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = RawV3QueryRequest::deserialize(deserializer)?;
        Ok(match raw {
            RawV3QueryRequest::Dir {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                limit,
                cursor,
                if_revision,
                path,
            } => Self {
                common: CodeCollabV3CommonParams {
                    session_id,
                    root_id,
                    host_instance,
                    capability_generation,
                    limit,
                    cursor,
                    if_revision,
                },
                kind: CodeCollabV3QueryKind::Dir { path },
            },
            RawV3QueryRequest::Search {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                limit,
                cursor,
                if_revision,
                q,
            } => Self {
                common: CodeCollabV3CommonParams {
                    session_id,
                    root_id,
                    host_instance,
                    capability_generation,
                    limit,
                    cursor,
                    if_revision,
                },
                kind: CodeCollabV3QueryKind::Search { q },
            },
            RawV3QueryRequest::Check {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                limit,
                cursor,
                if_revision,
                paths,
            } => Self {
                common: CodeCollabV3CommonParams {
                    session_id,
                    root_id,
                    host_instance,
                    capability_generation,
                    limit,
                    cursor,
                    if_revision,
                },
                kind: CodeCollabV3QueryKind::Check { paths },
            },
            RawV3QueryRequest::File {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                path,
                known_digest,
                require_digest,
                locate_line,
                seek_cursor,
                accept_encodings,
                inline_budget_bytes,
                inline_range,
                known_keys,
            } => Self {
                common: CodeCollabV3CommonParams {
                    session_id,
                    root_id,
                    host_instance,
                    capability_generation,
                    limit: None,
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::File(Box::new(CodeCollabV3QueryFileParams {
                    path,
                    known_digest,
                    require_digest,
                    locate_line,
                    seek_cursor,
                    accept_encodings,
                    inline_budget_bytes,
                    inline_range,
                    known_keys,
                })),
            },
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DirEntry {
    pub name: String,
    pub kind: CodeCollabDirEntryKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SearchEntry {
    pub path: String,
    pub score: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3CheckEntry {
    pub index: usize,
    pub kind: CodeCollabV3CheckEntryKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DirPage {
    pub status: CodeCollabV3OkStatus,
    pub revision: String,
    pub entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3DirEntry>>,
    pub next_cursor: Option<String>,
    pub coverage: CodeCollabV3Coverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limited_reason: Option<String>,
    pub consistency: CodeCollabV3Consistency,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3SearchPage {
    pub status: CodeCollabV3OkStatus,
    pub revision: String,
    pub order: CodeCollabV3SearchOrder,
    pub rank_profile: String,
    pub entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3SearchEntry>>,
    pub next_cursor: Option<String>,
    pub coverage: CodeCollabV3Coverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limited_reason: Option<String>,
    pub consistency: CodeCollabV3Consistency,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3CheckPage {
    pub status: CodeCollabV3OkStatus,
    pub revision: String,
    pub entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3CheckEntry>>,
    pub next_cursor: Option<String>,
    pub coverage: CodeCollabV3Coverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limited_reason: Option<String>,
    pub consistency: CodeCollabV3Consistency,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum CodeCollabV3QueryResponse {
    Dir(CodeCollabV3DirPage),
    Search(CodeCollabV3SearchPage),
    Check(CodeCollabV3CheckPage),
    FileOk(CodeCollabV3FileOk),
    FileUnchanged(CodeCollabV3FileUnchanged),
    LocateLineFound(CodeCollabV3LocateLineFound),
    LocateLineSeeking(CodeCollabV3LocateLineSeeking),
    Unchanged(CodeCollabV3UnchangedResponse),
    Error(CodeCollabV3ErrorResponse),
}

impl CodeCollabV3QueryResponse {
    pub fn unchanged(revision: impl Into<String>) -> Self {
        Self::Unchanged(CodeCollabV3UnchangedResponse::new(revision))
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::new(code))
    }

    pub fn context_mismatch(
        host_instance: impl Into<String>,
        capability_generation: u64,
        capabilities: CodeCollabV3Capabilities,
    ) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::context_mismatch(
            host_instance,
            capability_generation,
            capabilities,
        ))
    }
}

// --- v3-diff (interface for independent `diff_list_v3` implementation) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CodeCollabV3DiffSource {
    #[serde(rename_all = "camelCase")]
    Current {
        #[serde(default, deserialize_with = "present_non_null")]
        scope: Option<CodeCollabAllChangesScope>,
    },
    #[serde(rename_all = "camelCase")]
    Turn { turn_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeCollabV3DiffRequest {
    pub session_id: String,
    pub root_id: String,
    pub host_instance: String,
    pub capability_generation: u64,
    #[serde(default, deserialize_with = "present_non_null")]
    pub limit: Option<usize>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub cursor: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub if_revision: Option<String>,
    pub source: CodeCollabV3DiffSource,
    #[serde(default, deserialize_with = "present_non_null")]
    pub comparison_id: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub focus_path: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub path: Option<String>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub paths: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub inline_budget_bytes: Option<usize>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub known_keys: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present_non_null")]
    pub accept_encodings: Option<Vec<CodeCollabV3BlockEncoding>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CodeCollabV3DiffEntryStatus {
    Ok,
    Binary,
    Missing,
    TooLarge,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub status: CodeCollabV3DiffEntryStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub add: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub del: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCollabV3DiffPage {
    pub status: CodeCollabV3OkStatus,
    pub revision: String,
    pub comparison_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    pub entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3DiffEntry>>,
    pub next_cursor: Option<String>,
    pub coverage: CodeCollabV3Coverage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limited_reason: Option<String>,
    pub consistency: CodeCollabV3Consistency,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_detail: Option<Box<CodeCollabV3DiffDetail>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeCollabV3DiffResponse {
    Ok(CodeCollabV3DiffPage),
    Details(CodeCollabV3DiffDetailsOk),
    Unchanged(CodeCollabV3UnchangedResponse),
    Error(CodeCollabV3ErrorResponse),
}

impl CodeCollabV3DiffResponse {
    pub fn unchanged(revision: impl Into<String>) -> Self {
        Self::Unchanged(CodeCollabV3UnchangedResponse::new(revision))
    }

    pub fn error(code: CodeCollabV3ErrorCode) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::new(code))
    }

    pub fn context_mismatch(
        host_instance: impl Into<String>,
        capability_generation: u64,
        capabilities: CodeCollabV3Capabilities,
    ) -> Self {
        Self::Error(CodeCollabV3ErrorResponse::context_mismatch(
            host_instance,
            capability_generation,
            capabilities,
        ))
    }
}

// --- Filesystem scanner ports for pausable v3 browse ---

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeCollabV3ScanError {
    InvalidRequest,
    PermissionDenied,
    Unavailable,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3DirScanBatch {
    pub entries: Vec<CodeCollabV3DirEntry>,
    pub exhausted: bool,
    pub limited_reason: Option<&'static str>,
}

/// Pausable single-directory iterator bound to a directory identity marker.
pub trait CodeCollabV3DirScanner: Send {
    fn next_batch(
        &mut self,
        max_entries: usize,
        max_candidates: usize,
    ) -> Result<CodeCollabV3DirScanBatch, CodeCollabV3ScanError>;

    /// Pushes back unconsumed entries from the tail of a batch when byte budget trimmed the page.
    fn push_front(&mut self, entries: Vec<CodeCollabV3DirEntry>);

    /// Re-verifies that the directory identity and change marker still match.
    fn verify_unchanged(&self) -> Result<(), CodeCollabV3ScanError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeCollabV3SearchScanBatch {
    pub matches: Vec<CodeCollabV3SearchEntry>,
    pub exhausted: bool,
    pub limited_reason: Option<&'static str>,
}

/// Pausable tree scanner for v3 search queries.
pub trait CodeCollabV3SearchScanner: Send {
    fn next_batch(
        &mut self,
        max_candidates: usize,
    ) -> Result<CodeCollabV3SearchScanBatch, CodeCollabV3ScanError>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v3_request_schemas_reject_unknown_and_null_optional_fields() {
        let base = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": ""
        });
        assert!(CodeCollabV3QueryRequest::deserialize(&base).is_ok());

        let mut with_null_limit = base.clone();
        with_null_limit["limit"] = serde_json::Value::Null;
        assert!(CodeCollabV3QueryRequest::deserialize(&with_null_limit).is_err());

        let mut with_wrong_variant_field = base.clone();
        with_wrong_variant_field["q"] = json!("abc");
        assert!(CodeCollabV3QueryRequest::deserialize(&with_wrong_variant_field).is_err());

        let ctx_extra = json!({ "sessionId": "s1", "extra": 1 });
        assert!(CodeCollabV3ContextRequest::deserialize(&ctx_extra).is_err());

        let diff_null_scope = json!({
            "sessionId": "s1",
            "rootId": "main",
            "hostInstance": "0123456789abcdef0123456789abcdef",
            "capabilityGeneration": 1,
            "source": { "kind": "current", "scope": null }
        });
        assert!(CodeCollabV3DiffRequest::deserialize(&diff_null_scope).is_err());
    }

    #[test]
    fn v3_dir_page_always_serializes_next_cursor_even_when_null() {
        let resp = CodeCollabV3QueryResponse::Dir(CodeCollabV3DirPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: "rev-1".to_string(),
            entries: vec![],
            next_cursor: None,
            coverage: CodeCollabV3Coverage::Complete,
            limited_reason: None,
            consistency: CodeCollabV3Consistency::Live,
        });
        let val = serde_json::to_value(&resp).unwrap();
        assert!(
            val.get("nextCursor")
                .is_some_and(serde_json::Value::is_null)
        );
        assert!(val.get("limitedReason").is_none());
    }
}
