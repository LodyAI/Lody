use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::pq_sig::{
    DEVICE_ID_LEN, P384_SCALAR_LEN, P384_SIG_LEN, SEED_LEN, device_sign, device_verify,
    p384_sign_raw_low_s,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashSet;

/// Wire format version for v2 execution intent records.
pub const EXECUTION_INTENT_V2_VERSION: u8 = 2;

/// Fixed binary length of a v2 execution intent record:
/// `version(1) + kind(1) + signer_device_id(32) + ledger_position(8) + ledger_head(32) + signature(96)`.
pub const EXECUTION_INTENT_V2_BYTES: usize = 170;

/// Canonical unpadded base64url character count of a 170-byte v2 execution intent record.
pub const EXECUTION_INTENT_V2_BASE64URL_LEN: usize = 227;

/// Domain separation prefix for v2 execution intent signatures (`formats-v1 §14.1`).
pub const EXECUTION_INTENT_V2_DOMAIN: &[u8] = b"lody-e2ee/execution-intent/v2\0";

/// Maximum UTF-8 byte length for each variable-length field in `ExecutionIntentSubject`.
pub const EXECUTION_INTENT_MAX_FIELD_BYTES: usize = 1024;

/// Maximum ledger position representable without precision loss in JS (`2^53 - 1`).
pub const EXECUTION_INTENT_MAX_LEDGER_POSITION: u64 = (1u64 << 53) - 1;

const MAX_ECMA_ARRAY_INDEX: u64 = (1u64 << 32) - 2;

/// Classification of an encrypted execution intent record (`formats-v1 §14.2`).
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentKind {
    /// Member-authored turn, queued item, or edit of either.
    MemberMessage = 1,
    /// Machine-derived work: derived task, scheduled run, or automation.
    MachineDerived = 2,
    /// Schedule definition or manual run declaration signed by its author.
    ScheduleDeclaration = 3,
    /// Member response to a pending tool permission or user-question prompt.
    PermissionResponse = 4,
}

impl TryFrom<u8> for IntentKind {
    type Error = PortError;

    fn try_from(value: u8) -> PortResult<Self> {
        match value {
            1 => Ok(Self::MemberMessage),
            2 => Ok(Self::MachineDerived),
            3 => Ok(Self::ScheduleDeclaration),
            4 => Ok(Self::PermissionResponse),
            other => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown execution intent kind byte: {other}"),
            )),
        }
    }
}

/// Everything a v2 execution-intent ECDSA-P384 signature binds (`formats-v1 §14.1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionIntentSubject {
    pub kind: IntentKind,
    /// Workspace genesis hash (32 bytes).
    pub genesis: [u8; 32],
    pub workspace_id: String,
    /// Only machine permitted to run this intent; must be non-empty for kinds 1, 2, and 4.
    pub target_machine_id: String,
    /// Session ID for inputs/permission responses, or schedule ID for declarations.
    pub scope: String,
    /// Turn ID, schedule declaration key (`definition` / `manual:<key>`), or request ID.
    pub message_id: String,
    /// SHA-256 of the canonical content payload.
    pub content_digest: [u8; 32],
    /// Zero-based verified ledger position (`0..=2^53 - 1`).
    pub ledger_position: u64,
    /// Verified record hash at `ledger_position` (32 bytes).
    pub ledger_head: [u8; 32],
}

impl ExecutionIntentSubject {
    /// Encodes the variable- and fixed-width subject fields after the domain separator.
    pub fn encoding(&self) -> PortResult<Vec<u8>> {
        if self.ledger_position > EXECUTION_INTENT_MAX_LEDGER_POSITION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "execution intent ledger_position {} exceeds JS safe integer bound {}",
                    self.ledger_position, EXECUTION_INTENT_MAX_LEDGER_POSITION
                ),
            ));
        }
        if matches!(
            self.kind,
            IntentKind::MemberMessage | IntentKind::MachineDerived | IntentKind::PermissionResponse
        ) && self.target_machine_id.is_empty()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "execution intent target_machine_id must be non-empty for input and permission kinds",
            ));
        }

        let fields = [
            self.workspace_id.as_str(),
            self.target_machine_id.as_str(),
            self.scope.as_str(),
            self.message_id.as_str(),
        ];
        let mut total_field_bytes = 0usize;
        for field in fields {
            let len = field.len();
            if len > EXECUTION_INTENT_MAX_FIELD_BYTES {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!(
                        "execution intent string field length {len} exceeds {EXECUTION_INTENT_MAX_FIELD_BYTES} bytes"
                    ),
                ));
            }
            total_field_bytes += 2 + len;
        }

        let mut out = Vec::with_capacity(1 + 32 + total_field_bytes + 32 + 8 + 32);
        out.push(self.kind as u8);
        out.extend_from_slice(&self.genesis);
        for field in fields {
            let len = u16::try_from(field.len()).map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "field length exceeds u16")
            })?;
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(field.as_bytes());
        }
        out.extend_from_slice(&self.content_digest);
        out.extend_from_slice(&self.ledger_position.to_be_bytes());
        out.extend_from_slice(&self.ledger_head);
        Ok(out)
    }

    /// Constructs the full domain-separated signing payload (`domain || encoding`).
    pub fn signing_bytes(&self) -> PortResult<Vec<u8>> {
        let encoding = self.encoding()?;
        let mut out = Vec::with_capacity(EXECUTION_INTENT_V2_DOMAIN.len() + encoding.len());
        out.extend_from_slice(EXECUTION_INTENT_V2_DOMAIN);
        out.extend_from_slice(&encoding);
        Ok(out)
    }

    /// Signs this subject using a device's master signature seed and protocol profile
    /// (`ECDSA-P384-SHA384` deterministic RFC 6979, normalized to strict low-S).
    pub fn sign_with_device_seed(
        &self,
        signature_seed: &[u8; SEED_LEN],
        profile: &ProtocolProfile,
    ) -> PortResult<[u8; P384_SIG_LEN]> {
        let encoding = self.encoding()?;
        device_sign(
            signature_seed,
            profile,
            EXECUTION_INTENT_V2_DOMAIN,
            &encoding,
        )
        .map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("execution intent signing failed: {err}"),
            )
        })
    }

    /// Signs this subject directly with a 48-byte P-384 private scalar (strict low-S).
    pub fn sign_with_p384_scalar(
        &self,
        private_scalar: &[u8; P384_SCALAR_LEN],
    ) -> PortResult<[u8; P384_SIG_LEN]> {
        let payload = self.signing_bytes()?;
        p384_sign_raw_low_s(private_scalar, &payload).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("execution intent signing failed: {err}"),
            )
        })
    }

    /// Signs this subject and wraps the result in a complete 170-byte [`ExecutionIntentV2`] record.
    pub fn sign_record_with_device_seed(
        &self,
        signature_seed: &[u8; SEED_LEN],
        signer_device_id: [u8; DEVICE_ID_LEN],
        profile: &ProtocolProfile,
    ) -> PortResult<ExecutionIntentV2> {
        let signature = self.sign_with_device_seed(signature_seed, profile)?;
        Ok(ExecutionIntentV2::new(
            self.kind,
            signer_device_id,
            self.ledger_position,
            self.ledger_head,
            signature,
        ))
    }

    /// Verifies a 96-byte raw low-S ECDSA-P384-SHA384 signature against a 97-byte SEC1
    /// uncompressed device signing public key. Rejects high-S signatures.
    pub fn verify_signature(&self, signing_public_key: &[u8], signature: &[u8]) -> PortResult<()> {
        let encoding = self.encoding()?;
        device_verify(
            signing_public_key,
            EXECUTION_INTENT_V2_DOMAIN,
            &encoding,
            signature,
        )
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Unauthorized,
                format!("execution intent verification failed: {err}"),
            )
        })
    }
}

/// Binary v2 ECDSA-P384 execution intent record (170 bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionIntentV2 {
    pub version: u8,
    pub kind: IntentKind,
    pub signer_device_id: [u8; 32],
    pub ledger_position: u64,
    pub ledger_head: [u8; 32],
    pub signature: [u8; 96],
}

impl ExecutionIntentV2 {
    /// Constructs a v2 execution intent record.
    pub fn new(
        kind: IntentKind,
        signer_device_id: [u8; 32],
        ledger_position: u64,
        ledger_head: [u8; 32],
        signature: [u8; 96],
    ) -> Self {
        Self {
            version: EXECUTION_INTENT_V2_VERSION,
            kind,
            signer_device_id,
            ledger_position,
            ledger_head,
            signature,
        }
    }

    /// Serializes the record into the canonical 170-byte layout.
    pub fn encode_bytes(&self) -> [u8; EXECUTION_INTENT_V2_BYTES] {
        let mut out = [0u8; EXECUTION_INTENT_V2_BYTES];
        out[0] = self.version;
        out[1] = self.kind as u8;
        out[2..34].copy_from_slice(&self.signer_device_id);
        out[34..42].copy_from_slice(&self.ledger_position.to_be_bytes());
        out[42..74].copy_from_slice(&self.ledger_head);
        out[74..170].copy_from_slice(&self.signature);
        out
    }

    /// Validates record invariants (`version == 2`, `ledger_position <= 2^53 - 1`) and
    /// serializes into the 170-byte layout.
    pub fn try_encode_bytes(&self) -> PortResult<[u8; EXECUTION_INTENT_V2_BYTES]> {
        if self.version != EXECUTION_INTENT_V2_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported ExecutionIntentV2 version {}, expected {EXECUTION_INTENT_V2_VERSION}",
                    self.version
                ),
            ));
        }
        if self.ledger_position > EXECUTION_INTENT_MAX_LEDGER_POSITION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "execution intent ledger_position {} exceeds JS safe integer bound {}",
                    self.ledger_position, EXECUTION_INTENT_MAX_LEDGER_POSITION
                ),
            ));
        }
        Ok(self.encode_bytes())
    }

    /// Encodes the validated record as canonical 227-character unpadded base64url.
    pub fn encode_base64url(&self) -> PortResult<String> {
        let bytes = self.try_encode_bytes()?;
        Ok(URL_SAFE_NO_PAD.encode(bytes))
    }

    /// Parses and validates a 170-byte v2 execution intent record.
    pub fn decode_bytes(raw: &[u8]) -> PortResult<Self> {
        if raw.len() != EXECUTION_INTENT_V2_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "expected {EXECUTION_INTENT_V2_BYTES} bytes for ExecutionIntentV2, got {}",
                    raw.len()
                ),
            ));
        }
        if raw[0] != EXECUTION_INTENT_V2_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported ExecutionIntentV2 version {}, expected {EXECUTION_INTENT_V2_VERSION}",
                    raw[0]
                ),
            ));
        }
        let kind = IntentKind::try_from(raw[1])?;
        let mut signer_device_id = [0u8; 32];
        signer_device_id.copy_from_slice(&raw[2..34]);
        let mut pos_bytes = [0u8; 8];
        pos_bytes.copy_from_slice(&raw[34..42]);
        let ledger_position = u64::from_be_bytes(pos_bytes);
        if ledger_position > EXECUTION_INTENT_MAX_LEDGER_POSITION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "execution intent ledger_position {ledger_position} exceeds JS safe integer bound {EXECUTION_INTENT_MAX_LEDGER_POSITION}"
                ),
            ));
        }
        let mut ledger_head = [0u8; 32];
        ledger_head.copy_from_slice(&raw[42..74]);
        let mut signature = [0u8; 96];
        signature.copy_from_slice(&raw[74..170]);
        Ok(Self {
            version: EXECUTION_INTENT_V2_VERSION,
            kind,
            signer_device_id,
            ledger_position,
            ledger_head,
            signature,
        })
    }

    /// Strictly decodes a 227-character unpadded canonical base64url record.
    /// Rejects padding, wrong length, non-zero trailing bits, unsupported version/kind,
    /// and `ledger_position > 2^53 - 1`.
    pub fn decode_base64url(text: &str) -> PortResult<Self> {
        if text.len() != EXECUTION_INTENT_V2_BASE64URL_LEN
            || !text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "ExecutionIntentV2 must be exact 227-char unpadded base64url",
            ));
        }
        let mut buf = [0u8; EXECUTION_INTENT_V2_BYTES];
        let written = URL_SAFE_NO_PAD
            .decode_slice(text.as_bytes(), &mut buf)
            .map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid ExecutionIntentV2 base64url: {err}"),
                )
            })?;
        if written != EXECUTION_INTENT_V2_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "ExecutionIntentV2 decoded length mismatch",
            ));
        }
        // Re-encode check enforces zero trailing bits just like e2ee-execution-intent.ts.
        if URL_SAFE_NO_PAD.encode(buf) != text {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "non-canonical ExecutionIntentV2 base64url trailing bits",
            ));
        }
        Self::decode_bytes(&buf)
    }

    /// Verifies that this record matches `subject`'s metadata and carries a valid low-S
    /// ECDSA-P384 signature under `signing_public_key`.
    pub fn verify(
        &self,
        signing_public_key: &[u8],
        subject: &ExecutionIntentSubject,
    ) -> PortResult<()> {
        if self.version != EXECUTION_INTENT_V2_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported ExecutionIntentV2 version",
            ));
        }
        if self.kind != subject.kind
            || self.ledger_position != subject.ledger_position
            || self.ledger_head != subject.ledger_head
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "ExecutionIntentV2 record metadata does not match subject",
            ));
        }
        subject.verify_signature(signing_public_key, &self.signature)
    }
}

fn ecma_array_index(key: &str) -> Option<u64> {
    if key.is_empty() || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if key.len() > 1 && key.as_bytes()[0] == b'0' {
        return None;
    }
    let parsed = key.parse::<u64>().ok()?;
    (parsed <= MAX_ECMA_ARRAY_INDEX).then_some(parsed)
}

fn cmp_ecma_property_keys(left: &str, right: &str) -> Ordering {
    match (ecma_array_index(left), ecma_array_index(right)) {
        (Some(l), Some(r)) => l.cmp(&r),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => left.encode_utf16().cmp(right.encode_utf16()),
    }
}

/// Formats an IEEE-754 `f64` using ECMAScript `Number::toString` (RFC 8785 / JCS),
/// matching `JSON.stringify` in JavaScript.
pub fn format_ecma_number(x: f64) -> PortResult<String> {
    if !x.is_finite() {
        return Ok("null".to_string());
    }
    if x == 0.0 {
        return Ok("0".to_string());
    }
    let sign = if x.is_sign_negative() { "-" } else { "" };
    let abs_repr = serde_json::to_string(&x.abs()).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("number serialization failed: {err}"),
        )
    })?;

    let (digits, exp): (String, i32) = if let Some((mant, exp_str)) =
        abs_repr.split_once(['e', 'E'])
    {
        let exp = exp_str.parse::<i32>().map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("exponent parse failed: {err}"),
            )
        })?;
        let cleaned = mant.replace('.', "");
        let trimmed = cleaned.trim_end_matches('0').to_string();
        (trimmed, exp)
    } else if let Some((int_part, frac_part)) = abs_repr.split_once('.') {
        if int_part == "0" {
            let leading_zeros = frac_part.bytes().take_while(|&b| b == b'0').count();
            let trimmed = frac_part[leading_zeros..].trim_end_matches('0').to_string();
            let exp = -i32::try_from(leading_zeros + 1).map_err(|_| {
                PortError::new(PortErrorKind::Internal, "exponent out of i32 range")
            })?;
            (trimmed, exp)
        } else {
            let exp = i32::try_from(int_part.len().saturating_sub(1)).map_err(|_| {
                PortError::new(PortErrorKind::Internal, "exponent out of i32 range")
            })?;
            let mut combined = String::with_capacity(int_part.len() + frac_part.len());
            combined.push_str(int_part);
            combined.push_str(frac_part);
            let trimmed = combined.trim_end_matches('0').to_string();
            (trimmed, exp)
        }
    } else {
        let exp = i32::try_from(abs_repr.len().saturating_sub(1))
            .map_err(|_| PortError::new(PortErrorKind::Internal, "exponent out of i32 range"))?;
        let trimmed = abs_repr.trim_end_matches('0').to_string();
        (trimmed, exp)
    };

    if !(-6..21).contains(&exp) {
        let exp_sign = if exp >= 0 { '+' } else { '-' };
        let exp_abs = exp.unsigned_abs();
        return if digits.len() <= 1 {
            Ok(format!("{sign}{digits}e{exp_sign}{exp_abs}"))
        } else {
            Ok(format!(
                "{sign}{}.{}e{exp_sign}{exp_abs}",
                &digits[..1],
                &digits[1..]
            ))
        };
    }

    if exp < 0 {
        let zero_count = usize::try_from((-exp) - 1)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid negative exponent"))?;
        let zeros = "0".repeat(zero_count);
        return Ok(format!("{sign}0.{zeros}{digits}"));
    }

    let dot_pos = usize::try_from(exp + 1)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid exponent"))?;
    if dot_pos >= digits.len() {
        let zeros = "0".repeat(dot_pos - digits.len());
        Ok(format!("{sign}{digits}{zeros}"))
    } else {
        Ok(format!(
            "{sign}{}.{}",
            &digits[..dot_pos],
            &digits[dot_pos..]
        ))
    }
}

fn write_canonical_json(value: &serde_json::Value, out: &mut String) -> PortResult<()> {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(num) => {
            let f = num.as_f64().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "JSON number outside f64 range")
            })?;
            out.push_str(&format_ecma_number(f)?);
        }
        serde_json::Value::String(s) => {
            let encoded = serde_json::to_string(s).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("string serialization failed: {err}"),
                )
            })?;
            out.push_str(&encoded);
        }
        serde_json::Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&str, &serde_json::Value)> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            entries.sort_by(|(left, _), (right, _)| cmp_ecma_property_keys(left, right));
            out.push('{');
            for (idx, (key, val)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let encoded_key = serde_json::to_string(key).map_err(|err| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("object key serialization failed: {err}"),
                    )
                })?;
                out.push_str(&encoded_key);
                out.push(':');
                write_canonical_json(val, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

/// Produces canonical JSON identical to `canonicalIntentJson` in `e2ee-execution-intent.ts`
/// (`OrdinaryOwnPropertyKeys` key ordering + ECMAScript IEEE-754 `Number::toString`).
pub fn canonical_intent_json(value: &serde_json::Value) -> PortResult<String> {
    let mut out = String::new();
    write_canonical_json(value, &mut out)?;
    Ok(out)
}

/// Computes `SHA-256(utf8(canonical_intent_json(value)))`.
pub fn canonical_intent_digest(value: &serde_json::Value) -> PortResult<[u8; 32]> {
    let canon = canonical_intent_json(value)?;
    Ok(Sha256::digest(canon.as_bytes()).into())
}

// ============================================================================
// Unified E2EE Execution Intent Content Normalization (single source of truth)
// Mirrors `packages/shared/src/e2ee-execution-intent.ts`, `session-input.ts`,
// `message-schemas.ts`, `message-text-spans.ts`, and `workspace-mcp.ts`.
// ============================================================================

const SESSION_IMAGE_MAX_COUNT: usize = 8;
const SESSION_FILE_MAX_COUNT: usize = 8;
const SESSION_IMAGE_MAX_SIZE_BYTES: u64 = 5 * 1024 * 1024;
const SESSION_FILE_MAX_SIZE_BYTES: u64 = 100 * 1024 * 1024;
const ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64: u64 = 4 * 1024 * 1024;
const MAX_MESSAGE_TEXT_SPAN_MARK_LEN: usize = 16;
const MEMBER_FILE_KEY_PREFIX: &str = "\0lody-root:";
const MESSAGE_QUOTE_HEADER: &str = "<message-quote>\nQuoted message (context):\n";
const MESSAGE_QUOTE_FOOTER: &str = "\n</message-quote>";

const SESSION_IMAGE_ALLOWED_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/webp", "image/gif"];

const MESSAGE_TEXT_SPAN_KINDS: [&str; 11] = [
    "file",
    "dir",
    "issue",
    "pr",
    "skill",
    "session",
    "command",
    "agent_role",
    "pasted_text",
    "message_quote",
    "attachment",
];

fn invalid_intent(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.to_string())
}

/// Returns `true` when `value` contains an own `"__proto__"` object key at any depth
/// (matching `hasUnsafePrototypeOrProtoKey` in `e2ee-execution-intent.ts`).
pub fn has_unsafe_proto_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map
            .iter()
            .any(|(k, v)| k.as_str() == "__proto__" || has_unsafe_proto_key(v)),
        Value::Array(items) => items.iter().any(has_unsafe_proto_key),
        _ => false,
    }
}

/// Recursively strips only Loro Mirror `"$cid"` object keys while preserving all JSON `null`
/// values in objects and arrays (matching `stripMirrorMetadata` in `e2ee-execution-intent.ts`).
pub fn strip_mirror_metadata(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(strip_mirror_metadata).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, _)| k.as_str() != "$cid")
                .map(|(k, v)| (k.clone(), strip_mirror_metadata(v)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn is_js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{FEFF}'
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn js_trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_whitespace)
}

fn trim_non_empty(value: Option<&Value>) -> Option<String> {
    let raw = value?.as_str()?;
    let trimmed = js_trim(raw);
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn slice_utf16(s: &str, start: usize, end: usize) -> Option<String> {
    let units: Vec<u16> = s.encode_utf16().collect();
    if start > end || end > units.len() {
        return None;
    }
    String::from_utf16(&units[start..end]).ok()
}

fn parse_safe_nonneg_int(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return (u <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(u);
    }
    if let Some(i) = v.as_i64() {
        return (i >= 0 && (i as u64) <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(i as u64);
    }
    let f = v.as_f64()?;
    if f.is_finite()
        && f >= 0.0
        && f <= EXECUTION_INTENT_MAX_LEDGER_POSITION as f64
        && f.fract() == 0.0
    {
        Some(f as u64)
    } else {
        None
    }
}

fn parse_safe_pos_int(v: &Value) -> Option<u64> {
    parse_safe_nonneg_int(v).filter(|&n| n >= 1)
}

fn parse_safe_int(v: &Value) -> Option<i64> {
    let max_i64 = EXECUTION_INTENT_MAX_LEDGER_POSITION as i64;
    if let Some(i) = v.as_i64() {
        return (i.unsigned_abs() <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(i);
    }
    if let Some(u) = v.as_u64() {
        return (u <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(u as i64);
    }
    let f = v.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f >= -(max_i64 as f64) && f <= (max_i64 as f64) {
        Some(f as i64)
    } else {
        None
    }
}

fn is_finite_json_number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_ascii_hex_range(s: &str, min: usize, max: usize) -> bool {
    s.len() >= min && s.len() <= max && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_uuid_string(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    if s == "00000000-0000-0000-0000-000000000000" || s == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    let b = s.as_bytes();
    if b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return false;
    }
    let is_hex = |slice: &[u8]| slice.iter().all(|c| c.is_ascii_hexdigit());
    if !is_hex(&b[0..8])
        || !is_hex(&b[9..13])
        || !is_hex(&b[14..18])
        || !is_hex(&b[19..23])
        || !is_hex(&b[24..36])
    {
        return false;
    }
    matches!(b[14], b'1'..=b'8') && matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

fn is_agent_config_cli_type(s: &str) -> bool {
    matches!(s, "builtin" | "registry" | "custom")
}

/// Legacy builtin CLI type set matching `LEGACY_BUILTIN_CLI_TYPES` in
/// `packages/shared/src/message-schemas.ts:4481`.
fn is_legacy_builtin_cli_type(s: &str) -> bool {
    matches!(s, "claude" | "codex")
}

/// Normalizes legacy ACP session config shapes (`normalizeLegacyAcpSessionConfig` in
/// `packages/shared/src/message-schemas.ts:4657-4696`).
fn normalize_legacy_acp_session_config(value: &Value) -> Value {
    let Some(obj) = value.as_object() else {
        return value.clone();
    };
    let mut normalized = obj.clone();
    normalized.remove("chatMode");
    let cli_type = trim_non_empty(normalized.get("cliType"));
    let agent_type = trim_non_empty(normalized.get("agentType"));

    if let (Some(ct), Some(at)) = (cli_type.as_deref(), agent_type.as_deref())
        && is_agent_config_cli_type(ct)
    {
        normalized.insert("cliType".to_string(), Value::String(ct.to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    if let Some(ct) = cli_type.as_deref()
        && !is_legacy_builtin_cli_type(ct)
    {
        return Value::Object(normalized);
    }

    if cli_type.is_none()
        && let Some(at) = agent_type.as_deref()
        && is_legacy_builtin_cli_type(at)
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    if let Some(ct) = cli_type.as_deref()
        && is_legacy_builtin_cli_type(ct)
        && agent_type.is_none()
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(ct.to_string()));
        return Value::Object(normalized);
    }

    if let (Some(ct), Some(at)) = (cli_type.as_deref(), agent_type.as_deref())
        && is_legacy_builtin_cli_type(ct)
        && is_legacy_builtin_cli_type(at)
    {
        normalized.insert("cliType".to_string(), Value::String("builtin".to_string()));
        normalized.insert("agentType".to_string(), Value::String(at.to_string()));
        return Value::Object(normalized);
    }

    Value::Object(normalized)
}

fn is_valid_project_member_id(id: &str) -> bool {
    if id.is_empty() || matches!(id, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    let bytes = id.as_bytes();
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn is_relative_file_path(value: &str) -> bool {
    !value.is_empty()
        && !value.contains('\0')
        && !value.starts_with('/')
        && !has_windows_drive_prefix(value)
        && value
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn is_session_file_source_path(value: &str) -> bool {
    if let Some(suffix) = value.strip_prefix(MEMBER_FILE_KEY_PREFIX) {
        let Some((root_id, rel)) = suffix.split_once('/') else {
            return false;
        };
        let Some(member_id) = root_id.strip_prefix("member:") else {
            return false;
        };
        if !is_valid_project_member_id(member_id) || !is_relative_file_path(rel) {
            return false;
        }
        return is_session_file_source_path(rel);
    }
    if value.is_empty() || value.contains('\0') {
        return false;
    }
    let normalized = value.replace('\\', "/");
    if normalized == "." || normalized.starts_with('/') || has_windows_drive_prefix(&normalized) {
        return false;
    }
    !normalized.split('/').any(|seg| seg == "..")
}

fn parse_encrypted_attachment(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 8] = [
        "v",
        "key",
        "resourceId",
        "kind",
        "sizeBytes",
        "fileName",
        "mimeType",
        "parts",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if parse_safe_nonneg_int(obj.get("v")?) != Some(1) {
        return None;
    }
    let key = obj.get("key")?.as_str()?;
    if !is_lower_hex(key, 64) {
        return None;
    }
    let resource_id = obj.get("resourceId")?.as_str()?;
    if !is_lower_hex(resource_id, 32) {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    if !matches!(kind, "image" | "file") {
        return None;
    }
    let size_bytes = parse_safe_pos_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return None;
    }
    let file_name = obj.get("fileName")?.as_str()?;
    if utf16_len(file_name) > 4096 {
        return None;
    }
    let mime_type = obj.get("mimeType")?.as_str()?;
    if utf16_len(mime_type) > 256 {
        return None;
    }
    let parts_arr = obj.get("parts")?.as_array()?;
    if parts_arr.is_empty() || parts_arr.len() > 25 {
        return None;
    }
    let mut seen_parts = HashSet::with_capacity(parts_arr.len());
    for part in parts_arr {
        let p = part.as_str()?;
        if p.is_empty()
            || p.len() > 128
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return None;
        }
        if !seen_parts.insert(p) {
            return None;
        }
    }
    if kind == "image"
        && (size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES
            || !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type))
    {
        return None;
    }
    let expected_parts = size_bytes.div_ceil(ENCRYPTED_ATTACHMENT_CHUNK_BYTES_U64) as usize;
    if parts_arr.len() != expected_parts {
        return None;
    }
    Some(value.clone())
}

fn parse_message_text_span(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 7] = [
        "start",
        "end",
        "kind",
        "label",
        "target",
        "quoteVersion",
        "mark",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    let start = parse_safe_nonneg_int(obj.get("start")?)?;
    let end = parse_safe_nonneg_int(obj.get("end")?)?;
    let kind = obj.get("kind")?.as_str()?;
    if !MESSAGE_TEXT_SPAN_KINDS.contains(&kind) {
        return None;
    }
    let label = obj.get("label")?.as_str()?;
    if label.is_empty() {
        return None;
    }
    let mut out = Map::new();
    out.insert("start".to_string(), json!(start));
    out.insert("end".to_string(), json!(end));
    out.insert("kind".to_string(), Value::String(kind.to_string()));
    out.insert("label".to_string(), Value::String(label.to_string()));
    if let Some(target) = obj.get("target") {
        let t = target.as_str()?;
        out.insert("target".to_string(), Value::String(t.to_string()));
    }
    if let Some(qv) = obj.get("quoteVersion") {
        if parse_safe_nonneg_int(qv) != Some(1) {
            return None;
        }
        out.insert("quoteVersion".to_string(), json!(1));
    }
    if let Some(mark) = obj.get("mark") {
        let m = mark.as_str()?;
        let len = utf16_len(m);
        if len == 0 || len > MAX_MESSAGE_TEXT_SPAN_MARK_LEN {
            return None;
        }
        out.insert("mark".to_string(), Value::String(m.to_string()));
    }
    Some(Value::Object(out))
}

fn read_message_quote(text: &str, version: Option<u64>) -> bool {
    if version != Some(1)
        || !text.starts_with(MESSAGE_QUOTE_HEADER)
        || !text.ends_with(MESSAGE_QUOTE_FOOTER)
    {
        return false;
    }
    let inner = &text[MESSAGE_QUOTE_HEADER.len()..text.len() - MESSAGE_QUOTE_FOOTER.len()];
    inner.split('\n').all(|line| line.starts_with("> "))
}

fn parse_inline_attachment_span_index(target: Option<&str>) -> Option<u64> {
    let t = target?;
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if t.len() > 1 && t.as_bytes()[0] == b'0' {
        return None;
    }
    let idx = t.parse::<u64>().ok()?;
    (idx <= EXECUTION_INTENT_MAX_LEDGER_POSITION).then_some(idx)
}

fn sanitize_message_text_spans(text: &str, spans: &[Value]) -> Option<Vec<Value>> {
    if spans.is_empty() {
        return None;
    }
    let text_utf16_len = utf16_len(text);
    let mut candidates: Vec<(u64, u64, Value)> = Vec::new();
    for span in spans {
        let Some(obj) = span.as_object() else {
            continue;
        };
        let (Some(start), Some(end)) = (
            obj.get("start").and_then(parse_safe_nonneg_int),
            obj.get("end").and_then(parse_safe_nonneg_int),
        ) else {
            continue;
        };
        let Ok(start_usize) = usize::try_from(start) else {
            continue;
        };
        let Ok(end_usize) = usize::try_from(end) else {
            continue;
        };
        if end <= start || end_usize > text_utf16_len {
            continue;
        }
        let Some(kind) = obj
            .get("kind")
            .and_then(Value::as_str)
            .filter(|k| MESSAGE_TEXT_SPAN_KINDS.contains(k))
        else {
            continue;
        };
        let Some(label) = obj
            .get("label")
            .and_then(Value::as_str)
            .filter(|l| !l.is_empty())
        else {
            continue;
        };
        let target = match obj.get("target") {
            None => None,
            Some(v) => match v.as_str() {
                Some(s) => Some(s),
                None => continue,
            },
        };
        let quote_version = obj.get("quoteVersion").and_then(parse_safe_nonneg_int);
        if kind == "message_quote" {
            let Some(sliced) = slice_utf16(text, start_usize, end_usize) else {
                continue;
            };
            if !read_message_quote(&sliced, quote_version) {
                continue;
            }
        }
        if kind == "attachment" && parse_inline_attachment_span_index(target).is_none() {
            continue;
        }
        let kept_mark = obj.get("mark").and_then(Value::as_str).filter(|m| {
            let len = utf16_len(m);
            len > 0 && len <= MAX_MESSAGE_TEXT_SPAN_MARK_LEN
        });

        let mut clean = Map::new();
        clean.insert("start".to_string(), json!(start));
        clean.insert("end".to_string(), json!(end));
        clean.insert("kind".to_string(), Value::String(kind.to_string()));
        clean.insert("label".to_string(), Value::String(label.to_string()));
        if let Some(t) = target {
            clean.insert("target".to_string(), Value::String(t.to_string()));
        }
        if let Some(m) = kept_mark {
            clean.insert("mark".to_string(), Value::String(m.to_string()));
        }
        if kind == "message_quote" {
            clean.insert("quoteVersion".to_string(), json!(1));
        }
        candidates.push((start, end, Value::Object(clean)));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut kept = Vec::new();
    let mut last_end = 0u64;
    for (start, end, val) in candidates {
        if start < last_end {
            continue;
        }
        kept.push(val);
        last_end = end;
    }
    (!kept.is_empty()).then_some(kept)
}

fn reanchor_message_text_spans_for_trim(
    original_text: &str,
    trimmed_text: &str,
    spans: Option<&[Value]>,
) -> Option<Vec<Value>> {
    let spans = spans.filter(|s| !s.is_empty())?;
    let leading = utf16_len(original_text).saturating_sub(utf16_len(js_trim_start(original_text)));
    if leading == 0 {
        return sanitize_message_text_spans(trimmed_text, spans);
    }
    let leading_i64 = i64::try_from(leading).ok()?;
    let shifted: Vec<Value> = spans
        .iter()
        .map(|span| {
            let Some(obj) = span.as_object() else {
                return span.clone();
            };
            let (Some(start), Some(end)) = (
                obj.get("start").and_then(parse_safe_nonneg_int),
                obj.get("end").and_then(parse_safe_nonneg_int),
            ) else {
                return span.clone();
            };
            let mut copy = obj.clone();
            copy.insert("start".to_string(), json!(start as i64 - leading_i64));
            copy.insert("end".to_string(), json!(end as i64 - leading_i64));
            Value::Object(copy)
        })
        .collect();
    sanitize_message_text_spans(trimmed_text, &shifted)
}

fn parse_session_image_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 12] = [
        "type",
        "imageId",
        "transport",
        "machineId",
        "localImageId",
        "encryption",
        "mimeType",
        "fileName",
        "sizeBytes",
        "width",
        "height",
        "storageSessionId",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "image" {
        return None;
    }
    let image_id = obj.get("imageId")?.as_str()?;
    let mime_type = obj.get("mimeType")?.as_str()?;
    if !SESSION_IMAGE_ALLOWED_MIME_TYPES.contains(&mime_type) {
        return None;
    }
    let size_bytes = parse_safe_pos_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
        return None;
    }
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("image".to_string()));
    out.insert("imageId".to_string(), Value::String(image_id.to_string()));
    out.insert("mimeType".to_string(), Value::String(mime_type.to_string()));
    out.insert("sizeBytes".to_string(), json!(size_bytes));

    let transport = match obj.get("transport") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !matches!(s, "local" | "r2") {
                return None;
            }
            out.insert("transport".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let machine_id = match obj.get("machineId") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("machineId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let local_image_id = match obj.get("localImageId") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if !is_uuid_string(s) {
                return None;
            }
            out.insert("localImageId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            let parsed = parse_encrypted_attachment(v)?;
            out.insert("encryption".to_string(), parsed.clone());
            Some(parsed)
        }
    };
    let file_name = match obj.get("fileName") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("fileName".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    match obj.get("width") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let w = parse_safe_pos_int(v)?;
            out.insert("width".to_string(), json!(w));
        }
    }
    match obj.get("height") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let h = parse_safe_pos_int(v)?;
            out.insert("height".to_string(), json!(h));
        }
    }
    if let Some(storage_sid) = obj.get("storageSessionId") {
        let s = storage_sid.as_str()?;
        out.insert("storageSessionId".to_string(), Value::String(s.to_string()));
    }

    if transport == Some("local")
        && (machine_id.is_none_or(str::is_empty)
            || local_image_id.is_none_or(|lid| lid != image_id)
            || encryption.is_some())
    {
        return None;
    }
    if local_image_id.is_some() && machine_id.is_none_or(str::is_empty) {
        return None;
    }
    if let Some(ref enc) = encryption {
        let enc_obj = enc.as_object()?;
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)?;
        if enc_obj.get("kind").and_then(Value::as_str) != Some("image")
            || first_part != image_id
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name.unwrap_or(""))
        {
            return None;
        }
    }
    Some(Value::Object(out))
}

fn parse_session_file_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 13] = [
        "type",
        "fileId",
        "encryption",
        "fileName",
        "mimeType",
        "sizeBytes",
        "sha256",
        "textPreview",
        "sourcePath",
        "transport",
        "machineId",
        "uploadedAt",
        "storageSessionId",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "file" {
        return None;
    }
    let file_id = obj.get("fileId")?.as_str()?;
    let file_name = obj.get("fileName")?.as_str()?;
    let mime_type = obj.get("mimeType")?.as_str()?;
    let size_bytes = parse_safe_nonneg_int(obj.get("sizeBytes")?)?;
    if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
        return None;
    }
    let sha256 = obj.get("sha256")?.as_str()?;
    let text_preview = obj.get("textPreview")?.as_bool()?;
    let transport = obj.get("transport")?.as_str()?;
    if !matches!(transport, "r2" | "local") {
        return None;
    }
    let uploaded_at = obj.get("uploadedAt")?;
    if !is_finite_json_number(uploaded_at) {
        return None;
    }

    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("file".to_string()));
    out.insert("fileId".to_string(), Value::String(file_id.to_string()));
    out.insert("fileName".to_string(), Value::String(file_name.to_string()));
    out.insert("mimeType".to_string(), Value::String(mime_type.to_string()));
    out.insert("sizeBytes".to_string(), json!(size_bytes));
    out.insert("sha256".to_string(), Value::String(sha256.to_string()));
    out.insert("textPreview".to_string(), Value::Bool(text_preview));
    out.insert(
        "transport".to_string(),
        Value::String(transport.to_string()),
    );
    out.insert("uploadedAt".to_string(), uploaded_at.clone());

    let encryption = match obj.get("encryption") {
        None => None,
        Some(v) => {
            let parsed = parse_encrypted_attachment(v)?;
            out.insert("encryption".to_string(), parsed.clone());
            Some(parsed)
        }
    };
    if let Some(sp) = obj.get("sourcePath") {
        let s = sp.as_str()?;
        if !is_session_file_source_path(s) {
            return None;
        }
        out.insert("sourcePath".to_string(), Value::String(s.to_string()));
    }
    let machine_id = match obj.get("machineId") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let s = v.as_str()?;
            out.insert("machineId".to_string(), Value::String(s.to_string()));
            Some(s)
        }
    };
    if let Some(storage_sid) = obj.get("storageSessionId") {
        let s = storage_sid.as_str()?;
        out.insert("storageSessionId".to_string(), Value::String(s.to_string()));
    }

    if let Some(ref enc) = encryption {
        let enc_obj = enc.as_object()?;
        let first_part = enc_obj
            .get("parts")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(Value::as_str)?;
        if enc_obj.get("kind").and_then(Value::as_str) != Some("file")
            || file_id != first_part
            || enc_obj.get("sizeBytes").and_then(parse_safe_nonneg_int) != Some(size_bytes)
            || enc_obj.get("fileName").and_then(Value::as_str) != Some(file_name)
            || enc_obj.get("mimeType").and_then(Value::as_str) != Some(mime_type)
            || transport != "r2"
        {
            return None;
        }
    }
    if transport == "local" && machine_id.is_none_or(str::is_empty) {
        return None;
    }
    Some(Value::Object(out))
}

fn parse_local_attachment_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 7] = [
        "type",
        "machineId",
        "path",
        "kind",
        "fileName",
        "mimeType",
        "sizeBytes",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "local_attachment" {
        return None;
    }
    let machine_id = obj.get("machineId")?.as_str()?;
    let path = trim_non_empty(obj.get("path"))?;
    let kind = obj.get("kind")?.as_str()?;
    if !matches!(kind, "file" | "image") {
        return None;
    }
    let file_name = trim_non_empty(obj.get("fileName"))?;
    let mime_type = trim_non_empty(obj.get("mimeType"))?;
    let size_bytes = parse_safe_nonneg_int(obj.get("sizeBytes")?)?;

    Some(json!({
        "type": "local_attachment",
        "machineId": machine_id,
        "path": path,
        "kind": kind,
        "fileName": file_name,
        "mimeType": mime_type,
        "sizeBytes": size_bytes,
    }))
}

fn parse_comment_reference_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj.get("type")?.as_str()? != "comment_reference" {
        return None;
    }
    let source = obj.get("source")?.as_str()?;
    if !matches!(source, "lody" | "github") {
        return None;
    }
    let path = obj.get("path")?.as_str()?;
    let line_number = parse_safe_int(obj.get("lineNumber")?)?;
    let side = obj.get("side")?.as_str()?;
    if !matches!(side, "additions" | "deletions") {
        return None;
    }
    let comment_body = obj.get("commentBody")?.as_str()?;
    let author_name = obj.get("authorName")?.as_str()?;

    let mut out = Map::new();
    out.insert(
        "type".to_string(),
        Value::String("comment_reference".to_string()),
    );
    out.insert("source".to_string(), Value::String(source.to_string()));
    out.insert("path".to_string(), Value::String(path.to_string()));
    out.insert("lineNumber".to_string(), json!(line_number));
    out.insert("side".to_string(), Value::String(side.to_string()));
    out.insert(
        "commentBody".to_string(),
        Value::String(comment_body.to_string()),
    );
    out.insert(
        "authorName".to_string(),
        Value::String(author_name.to_string()),
    );

    if let Some(img) = obj.get("authorImage") {
        out.insert(
            "authorImage".to_string(),
            Value::String(img.as_str()?.to_string()),
        );
    }
    if let Some(replies) = obj.get("replies") {
        let arr = replies.as_array()?;
        let mut parsed_replies = Vec::with_capacity(arr.len());
        for rep in arr {
            let r_obj = rep.as_object()?;
            let r_author = r_obj.get("authorName")?.as_str()?;
            let r_body = r_obj.get("body")?.as_str()?;
            parsed_replies.push(json!({ "authorName": r_author, "body": r_body }));
        }
        out.insert("replies".to_string(), Value::Array(parsed_replies));
    }
    if let Some(tid) = obj.get("turnId") {
        out.insert(
            "turnId".to_string(),
            Value::String(tid.as_str()?.to_string()),
        );
    }
    if let Some(mode) = obj.get("mode") {
        let m = mode.as_str()?;
        if !matches!(m, "conversation" | "base") {
            return None;
        }
        out.insert("mode".to_string(), Value::String(m.to_string()));
    }
    if let Some(thid) = obj.get("threadId") {
        out.insert(
            "threadId".to_string(),
            Value::String(thid.as_str()?.to_string()),
        );
    }
    if let Some(gh_id) = obj.get("githubThreadId") {
        out.insert("githubThreadId".to_string(), json!(parse_safe_int(gh_id)?));
    }
    Some(Value::Object(out))
}

fn check_strict_number_fields(obj: &Map<String, Value>, keys: &[&str]) -> bool {
    obj.len() == keys.len()
        && keys
            .iter()
            .all(|k| obj.get(*k).is_some_and(is_finite_json_number))
}

fn parse_visual_annotation_reference_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 8] = [
        "type",
        "source",
        "commentId",
        "turnId",
        "body",
        "authorName",
        "status",
        "anchor",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    if obj.get("type")?.as_str()? != "visual_annotation_reference"
        || obj.get("source")?.as_str()? != "visual_annotation"
    {
        return None;
    }
    let _comment_id = obj.get("commentId")?.as_str()?;
    let _body = obj.get("body")?.as_str()?;
    if let Some(v) = obj.get("turnId") {
        v.as_str()?;
    }
    if let Some(v) = obj.get("authorName") {
        v.as_str()?;
    }
    if let Some(v) = obj.get("status")
        && !matches!(v.as_str()?, "completed" | "submitted" | "cancelled")
    {
        return None;
    }

    let anchor = obj.get("anchor")?.as_object()?;
    const ANCHOR_KEYS: [&str; 5] = ["version", "page", "click", "target", "context"];
    if anchor.len() != ANCHOR_KEYS.len()
        || anchor.keys().any(|k| !ANCHOR_KEYS.contains(&k.as_str()))
    {
        return None;
    }
    if parse_safe_nonneg_int(anchor.get("version")?) != Some(1) {
        return None;
    }
    let page = anchor.get("page")?.as_object()?;
    if page.len() != 3 {
        return None;
    }
    page.get("url")?.as_str()?;
    page.get("pathname")?.as_str()?;
    let viewport = page.get("viewport")?.as_object()?;
    if !check_strict_number_fields(
        viewport,
        &["width", "height", "scrollX", "scrollY", "devicePixelRatio"],
    ) {
        return None;
    }
    let click = anchor.get("click")?.as_object()?;
    if !check_strict_number_fields(
        click,
        &[
            "clientX",
            "clientY",
            "pageX",
            "pageY",
            "viewportXRatio",
            "viewportYRatio",
        ],
    ) {
        return None;
    }
    let target = anchor.get("target")?.as_object()?;
    const TARGET_KEYS: [&str; 9] = [
        "tag",
        "id",
        "role",
        "attributes",
        "text",
        "rect",
        "rectRatio",
        "selector",
        "xpath",
    ];
    if target.keys().any(|k| !TARGET_KEYS.contains(&k.as_str())) {
        return None;
    }
    target.get("tag")?.as_str()?;
    target.get("selector")?.as_str()?;
    for opt_str in ["id", "role", "text", "xpath"] {
        if let Some(v) = target.get(opt_str) {
            v.as_str()?;
        }
    }
    let attrs = target.get("attributes")?.as_object()?;
    if !attrs.values().all(Value::is_string) {
        return None;
    }
    if !check_strict_number_fields(
        target.get("rect")?.as_object()?,
        &["x", "y", "width", "height"],
    ) || !check_strict_number_fields(
        target.get("rectRatio")?.as_object()?,
        &["x", "y", "width", "height"],
    ) {
        return None;
    }
    let context = anchor.get("context")?.as_object()?;
    if context
        .keys()
        .any(|k| !matches!(k.as_str(), "ancestors" | "nearbyText"))
    {
        return None;
    }
    let ancestors = context.get("ancestors")?.as_array()?;
    for anc in ancestors {
        let a_obj = anc.as_object()?;
        if a_obj
            .keys()
            .any(|k| !matches!(k.as_str(), "tag" | "id" | "role" | "selector" | "text"))
        {
            return None;
        }
        a_obj.get("tag")?.as_str()?;
        for opt_str in ["id", "role", "selector", "text"] {
            if let Some(v) = a_obj.get(opt_str) {
                v.as_str()?;
            }
        }
    }
    if let Some(nearby) = context.get("nearbyText")
        && !nearby.as_array()?.iter().all(Value::is_string)
    {
        return None;
    }
    Some(value.clone())
}

fn parse_session_text_block(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "type" | "text" | "spans"))
    {
        return None;
    }
    if obj.get("type")?.as_str()? != "text" {
        return None;
    }
    let text = obj.get("text")?.as_str()?;
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("text".to_string()));
    out.insert("text".to_string(), Value::String(text.to_string()));
    if let Some(spans_val) = obj.get("spans") {
        let arr = spans_val.as_array()?;
        let mut parsed_spans = Vec::with_capacity(arr.len());
        for span in arr {
            parsed_spans.push(parse_message_text_span(span)?);
        }
        out.insert("spans".to_string(), Value::Array(parsed_spans));
    }
    Some(Value::Object(out))
}

fn parse_session_input_blocks(value: &Value) -> Option<Vec<Value>> {
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    let mut image_count = 0usize;
    let mut file_count = 0usize;
    for block in arr {
        let kind = block.as_object()?.get("type")?.as_str()?;
        let parsed = match kind {
            "text" => parse_session_text_block(block)?,
            "image" => {
                image_count += 1;
                parse_session_image_block(block)?
            }
            "file" => {
                file_count += 1;
                parse_session_file_block(block)?
            }
            "local_attachment" => {
                let b = parse_local_attachment_block(block)?;
                match b.get("kind").and_then(Value::as_str) {
                    Some("image") => image_count += 1,
                    Some("file") => file_count += 1,
                    _ => return None,
                }
                b
            }
            "comment_reference" => parse_comment_reference_block(block)?,
            "visual_annotation_reference" => parse_visual_annotation_reference_block(block)?,
            _ => return None,
        };
        out.push(parsed);
    }
    if image_count > SESSION_IMAGE_MAX_COUNT || file_count > SESSION_FILE_MAX_COUNT {
        return None;
    }
    Some(out)
}

fn has_local_attachment_candidate(value: Option<&Value>) -> bool {
    value.and_then(Value::as_array).is_some_and(|arr| {
        arr.iter().any(|b| {
            let Some(obj) = b.as_object() else {
                return false;
            };
            let ty = obj.get("type").and_then(Value::as_str);
            ty == Some("local_attachment")
                || (ty == Some("image")
                    && obj.get("transport").and_then(Value::as_str) == Some("local"))
        })
    })
}

fn normalize_text_input_block(block: &Value) -> Option<Value> {
    let obj = block.as_object()?;
    let raw_text = obj.get("text")?.as_str()?;
    let trimmed = js_trim(raw_text);
    if trimmed.is_empty() {
        return None;
    }
    let spans_slice = obj
        .get("spans")
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    let spans = reanchor_message_text_spans_for_trim(raw_text, trimmed, spans_slice);
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("text".to_string()));
    out.insert("text".to_string(), Value::String(trimmed.to_string()));
    if let Some(reanchored) = spans {
        out.insert("spans".to_string(), Value::Array(reanchored));
    }
    Some(Value::Object(out))
}

fn normalize_session_input_blocks(
    input_blocks: Option<&Value>,
    fallback_prompt: &str,
) -> PortResult<Vec<Value>> {
    let parsed = input_blocks.and_then(parse_session_input_blocks);
    if parsed.is_none() && has_local_attachment_candidate(input_blocks) {
        return Err(invalid_intent("e2ee_intent_invalid_local_attachment"));
    }
    if let Some(blocks) = parsed
        && !blocks.is_empty()
    {
        let mut normalized = Vec::with_capacity(blocks.len());
        for block in blocks {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(norm_text) = normalize_text_input_block(&block) {
                    normalized.push(norm_text);
                }
                continue;
            }
            normalized.push(block);
        }
        if !normalized.is_empty() {
            return Ok(normalized);
        }
    }
    let trimmed_fallback = js_trim(fallback_prompt);
    if trimmed_fallback.is_empty() {
        return Ok(Vec::new());
    }
    Ok(vec![json!({ "type": "text", "text": trimmed_fallback })])
}

fn extract_prompt_preview_from_input_blocks(blocks: &[Value]) -> String {
    let mut parts = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("text")
            && let Some(text) = block.get("text").and_then(Value::as_str)
        {
            let trimmed = js_trim(text);
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join("\n\n")
}

fn parse_config_option_values(value: &Value) -> Option<Map<String, Value>> {
    let obj = value.as_object()?;
    let mut out = Map::new();
    for (k, v) in obj {
        if !v.is_string() && !v.is_boolean() {
            return None;
        }
        if k != "$cid" {
            out.insert(k.clone(), v.clone());
        }
    }
    Some(out)
}

fn parse_memory_binding(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let provider_id = trim_non_empty(obj.get("providerId"))?;
    let memory_id = trim_non_empty(obj.get("memoryId"))?;
    if utf16_len(&provider_id) > 100 || utf16_len(&memory_id) > 200 {
        return None;
    }
    Some(json!({
        "providerId": provider_id,
        "memoryId": memory_id,
    }))
}

fn is_automation_id(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        let len = utf16_len(s);
        (1..=512).contains(&len)
    })
}

fn parse_automation_origin(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    const ALLOWED: [&str; 9] = [
        "invocationId",
        "ruleId",
        "ruleRevision",
        "eventRef",
        "authorizationUserId",
        "expectedHeads",
        "workIntentId",
        "nativeSessionId",
        "maintenance",
    ];
    if obj.keys().any(|k| !ALLOWED.contains(&k.as_str())) {
        return None;
    }
    for req in ["invocationId", "ruleId", "eventRef", "authorizationUserId"] {
        if !is_automation_id(obj.get(req)?) {
            return None;
        }
    }
    parse_safe_pos_int(obj.get("ruleRevision")?)?;
    if let Some(heads) = obj.get("expectedHeads") {
        for head in heads.as_array()? {
            let h_obj = head.as_object()?;
            if h_obj.len() != 2 {
                return None;
            }
            if !is_automation_id(h_obj.get("repository")?) {
                return None;
            }
            let sha = h_obj.get("headSha")?.as_str()?;
            if !is_ascii_hex_range(sha, 40, 64) {
                return None;
            }
        }
    }
    for opt_id in ["workIntentId", "nativeSessionId"] {
        if let Some(v) = obj.get(opt_id)
            && !is_automation_id(v)
        {
            return None;
        }
    }
    if let Some(maint) = obj.get("maintenance") {
        let m_obj = maint.as_object()?;
        if m_obj.len() != 3 {
            return None;
        }
        if m_obj.get("kind")?.as_str()? != "compact" {
            return None;
        }
        if !is_automation_id(m_obj.get("idleTurnId")?) {
            return None;
        }
        parse_safe_nonneg_int(m_obj.get("expiresAt")?)?;
    }
    Some(value.clone())
}

fn parse_agent_role_snapshot(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let id = trim_non_empty(obj.get("id"))?;
    let name = trim_non_empty(obj.get("name"))?;
    let revision = parse_safe_nonneg_int(obj.get("revision")?)?;
    let emoji = obj.get("emoji")?.as_str()?;
    if utf16_len(&id) > 256 || utf16_len(&name) > 256 || utf16_len(emoji) > 64 {
        return None;
    }
    Some(json!({
        "id": id,
        "revision": revision,
        "name": name,
        "emoji": emoji,
    }))
}

fn parse_issue_pr_mentions(value: &Value) -> Option<Vec<Value>> {
    let arr = value.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object()?;
        if obj.len() != 4 {
            return None;
        }
        let kind = obj.get("type")?.as_str()?;
        if !matches!(kind, "issue" | "pr") {
            return None;
        }
        obj.get("title")?.as_str()?;
        obj.get("url")?.as_str()?;
        if !is_finite_json_number(obj.get("number")?) {
            return None;
        }
        out.push(item.clone());
    }
    Some(out)
}

fn normalize_mcp_server_ids(value: &Value) -> Option<Vec<String>> {
    let arr = value.as_array()?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for item in arr {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let trimmed = js_trim(raw);
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        ids.push(trimmed.to_string());
    }
    Some(ids)
}

/// Equivalent of `SessionHistoryInputConfigSchema.safeParse(value)` (`message-schemas.ts:474-480`).
fn parse_session_history_input_config(value: &Value) -> Option<Map<String, Value>> {
    let obj = value.as_object()?;
    let mut out = Map::new();
    if let Some(v) = obj.get("prompt") {
        out.insert("prompt".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("inputBlocks") {
        out.insert(
            "inputBlocks".to_string(),
            Value::Array(parse_session_input_blocks(v)?),
        );
    }
    if let Some(v) = obj.get("agentConfigId") {
        out.insert(
            "agentConfigId".to_string(),
            Value::String(trim_non_empty(Some(v))?),
        );
    }
    if let Some(v) = obj.get("cliType") {
        let s = v.as_str()?;
        if !is_agent_config_cli_type(s) {
            return None;
        }
        out.insert("cliType".to_string(), Value::String(s.to_string()));
    }
    if let Some(v) = obj.get("agentType") {
        out.insert(
            "agentType".to_string(),
            Value::String(trim_non_empty(Some(v))?),
        );
    }
    if let Some(v) = obj.get("modeId") {
        out.insert("modeId".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("modelId") {
        out.insert(
            "modelId".to_string(),
            Value::String(v.as_str()?.to_string()),
        );
    }
    if let Some(v) = obj.get("configOptionValues") {
        out.insert(
            "configOptionValues".to_string(),
            Value::Object(parse_config_option_values(v)?),
        );
    }
    if let Some(v) = obj.get("memory") {
        out.insert("memory".to_string(), parse_memory_binding(v)?);
    }
    if let Some(v) = obj.get("mcpServerIds") {
        let arr = v.as_array()?;
        if !arr.iter().all(Value::is_string) {
            return None;
        }
        out.insert("mcpServerIds".to_string(), Value::Array(arr.clone()));
    }
    if let Some(v) = obj.get("agentRoleId") {
        if v.is_null() {
            out.insert("agentRoleId".to_string(), Value::Null);
        } else {
            out.insert(
                "agentRoleId".to_string(),
                Value::String(trim_non_empty(Some(v))?),
            );
        }
    }
    if let Some(v) = obj.get("agentRoleRevision") {
        out.insert(
            "agentRoleRevision".to_string(),
            json!(parse_safe_nonneg_int(v)?),
        );
    }
    if let Some(v) = obj.get("agentRoleSnapshot") {
        out.insert(
            "agentRoleSnapshot".to_string(),
            parse_agent_role_snapshot(v)?,
        );
    }
    if let Some(v) = obj.get("issuePRMentions") {
        out.insert(
            "issuePRMentions".to_string(),
            Value::Array(parse_issue_pr_mentions(v)?),
        );
    }
    if let Some(v) = obj.get("resume") {
        out.insert("resume".to_string(), Value::String(v.as_str()?.to_string()));
    }
    if let Some(v) = obj.get("chainDepth") {
        out.insert("chainDepth".to_string(), json!(parse_safe_nonneg_int(v)?));
    }
    if let Some(v) = obj.get("_lodyDeliveryKind") {
        if v.as_str()? != "steer" {
            return None;
        }
        out.insert(
            "_lodyDeliveryKind".to_string(),
            Value::String("steer".to_string()),
        );
    }
    if let Some(v) = obj.get("_lodyAutomation") {
        out.insert("_lodyAutomation".to_string(), parse_automation_origin(v)?);
    }
    if let Some(v) = obj.get("_lodyStandaloneCreate") {
        if v.as_bool() != Some(true) {
            return None;
        }
        out.insert("_lodyStandaloneCreate".to_string(), Value::Bool(true));
    }
    Some(out)
}

/// Equivalent of `queuedInputEvidence(config)` (`session-input.ts:784-800` +
/// `normalizeSessionTurnInputConfig` in `message-schemas.ts:507-637`).
///
/// Returns:
/// - `Ok(Some(chosen_obj))` when the input is a complete member-signable composer input;
/// - `Ok(None)` when the input is incomplete (machine-authored / missing agent or empty content);
/// - `Err(_)` when `_lodyAutomation`, `memory`, or local attachment fields are explicitly present
///   and invalid (matching TS throwing in `normalizeSessionTurnInputConfig` / `normalizeSessionInputBlocks`).
fn build_complete_queued_input_value(config: &Value) -> PortResult<Option<Value>> {
    let Some(record) = config.as_object() else {
        return Ok(None);
    };

    // Strict throwing checks matching `normalizeSessionTurnInputConfig` order.
    let automation = match record.get("_lodyAutomation") {
        None => None,
        Some(v) => Some(
            parse_automation_origin(v)
                .ok_or_else(|| invalid_intent("e2ee_intent_invalid_automation_origin"))?,
        ),
    };

    let prompt = trim_non_empty(record.get("prompt"));

    let raw_input_blocks = record.get("inputBlocks");
    let parsed_input_blocks = raw_input_blocks.and_then(parse_session_input_blocks);
    if parsed_input_blocks.is_none() && has_local_attachment_candidate(raw_input_blocks) {
        return Err(invalid_intent("e2ee_intent_invalid_local_attachment"));
    }

    let agent_config_id = trim_non_empty(record.get("agentConfigId"));
    let cli_type = record
        .get("cliType")
        .and_then(Value::as_str)
        .filter(|s| is_agent_config_cli_type(s))
        .map(ToOwned::to_owned);
    let agent_type = trim_non_empty(record.get("agentType"));
    let mode_id = trim_non_empty(record.get("modeId"));
    let model_id = trim_non_empty(record.get("modelId"));
    let config_option_values = record
        .get("configOptionValues")
        .and_then(parse_config_option_values);

    let memory = match record.get("memory") {
        None => None,
        Some(v) => Some(
            parse_memory_binding(v)
                .ok_or_else(|| invalid_intent("e2ee_intent_invalid_memory_binding"))?,
        ),
    };

    let mcp_server_ids = record
        .get("mcpServerIds")
        .and_then(normalize_mcp_server_ids);

    let agent_role_id: Option<Value> = match record.get("agentRoleId") {
        Some(Value::Null) => Some(Value::Null),
        other => trim_non_empty(other).map(Value::String),
    };
    let agent_role_revision = record
        .get("agentRoleRevision")
        .and_then(parse_safe_nonneg_int);
    let agent_role_snapshot = record
        .get("agentRoleSnapshot")
        .and_then(parse_agent_role_snapshot)
        .filter(|snap| {
            let snap_id = snap.get("id").and_then(Value::as_str);
            let snap_rev = snap.get("revision").and_then(parse_safe_nonneg_int);
            let role_id_str = agent_role_id.as_ref().and_then(Value::as_str);
            snap_id.is_some()
                && snap_id == role_id_str
                && snap_rev.is_some()
                && snap_rev == agent_role_revision
        });

    let issue_pr_mentions = record
        .get("issuePRMentions")
        .and_then(parse_issue_pr_mentions);

    let (Some(cli_type), Some(agent_type)) = (cli_type, agent_type) else {
        return Ok(None);
    };

    let input_blocks_val = parsed_input_blocks.map(Value::Array);
    let normalized_blocks =
        normalize_session_input_blocks(input_blocks_val.as_ref(), prompt.as_deref().unwrap_or(""))?;
    if normalized_blocks.is_empty() {
        return Ok(None);
    }

    let effective_prompt =
        prompt.unwrap_or_else(|| extract_prompt_preview_from_input_blocks(&normalized_blocks));

    let mut chosen = Map::new();
    chosen.insert("prompt".to_string(), Value::String(effective_prompt));
    chosen.insert("inputBlocks".to_string(), Value::Array(normalized_blocks));
    if let Some(cid) = agent_config_id {
        chosen.insert("agentConfigId".to_string(), Value::String(cid));
    }
    chosen.insert("cliType".to_string(), Value::String(cli_type));
    chosen.insert("agentType".to_string(), Value::String(agent_type));
    if let Some(mode) = mode_id {
        chosen.insert("modeId".to_string(), Value::String(mode));
    }
    if let Some(model) = model_id {
        chosen.insert("modelId".to_string(), Value::String(model));
    }
    if let Some(cov) = config_option_values
        && !cov.is_empty()
    {
        chosen.insert("configOptionValues".to_string(), Value::Object(cov));
    }
    if let Some(mem) = memory {
        chosen.insert("memory".to_string(), mem);
    }
    if let Some(mcp) = mcp_server_ids
        && !mcp.is_empty()
    {
        chosen.insert(
            "mcpServerIds".to_string(),
            Value::Array(mcp.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(ref role_id) = agent_role_id {
        chosen.insert("agentRoleId".to_string(), role_id.clone());
        if role_id.is_string()
            && let Some(rev) = agent_role_revision
        {
            chosen.insert("agentRoleRevision".to_string(), json!(rev));
            if let Some(snap) = agent_role_snapshot {
                chosen.insert("agentRoleSnapshot".to_string(), snap);
            }
        }
    }
    if let Some(mentions) = issue_pr_mentions {
        chosen.insert("issuePRMentions".to_string(), Value::Array(mentions));
    }
    if let Some(auto) = automation {
        chosen.insert("_lodyAutomation".to_string(), auto);
    }
    Ok(Some(Value::Object(chosen)))
}

/// Returns `true` when `input_config` is a complete composer turn that a member signs
/// directly (`isMemberSignableInput` in `packages/shared/src/e2ee-execution-intent.ts:200-201`).
pub fn is_member_signable_input(input_config: &Value) -> bool {
    matches!(build_complete_queued_input_value(input_config), Ok(Some(_)))
}

/// Canonical JSON string binding what a turn runs (`turnExecutionContent` in
/// `packages/shared/src/e2ee-execution-intent.ts:169-194`).
///
/// Supports optional top-level `derived_from` (`derivedFrom`) and `schedule_run`
/// (`scheduleRun`) metadata for machine-authored turns.
pub fn turn_execution_content(
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
) -> PortResult<String> {
    if !input_config.is_object() {
        return Err(invalid_intent("e2ee_intent_input_invalid"));
    }
    let legacy_normalized = normalize_legacy_acp_session_config(input_config);
    let config = match parse_session_history_input_config(&legacy_normalized) {
        Some(parsed) => Value::Object(parsed),
        None => legacy_normalized,
    };
    let Some(config_obj) = config.as_object() else {
        return Err(invalid_intent("e2ee_intent_input_invalid"));
    };

    let input_val = match build_complete_queued_input_value(&config)? {
        Some(complete) => complete,
        None => {
            let mut chosen = config_obj.clone();
            chosen.remove("resume");
            Value::Object(chosen)
        }
    };

    let mut payload = Map::new();
    payload.insert("v".to_string(), json!(1));
    payload.insert("input".to_string(), input_val);
    if let Some(df) = derived_from {
        payload.insert("derivedFrom".to_string(), df.clone());
    }
    if let Some(sr) = schedule_run {
        payload.insert("scheduleRun".to_string(), sr.clone());
    }
    canonical_intent_json(&Value::Object(payload))
}

/// Validates and canonicalizes a `PermissionResponsePromptBinding` object
/// (`canonicalizePermissionResponsePrompt` in `packages/shared/src/e2ee-execution-intent.ts:279-371`).
pub fn canonicalize_permission_response_prompt(input: &Value) -> PortResult<Value> {
    let Some(obj) = input.as_object() else {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    };
    if has_unsafe_proto_key(input) {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    }
    let tool_call_id = obj
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !js_trim(s).is_empty())
        .ok_or_else(|| invalid_intent("e2ee_permission_prompt_missing"))?;
    let raw_options = obj
        .get("options")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_intent("e2ee_permission_prompt_missing"))?;

    let opt_string_or_null = |key: &str| -> PortResult<Option<&str>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };
    let opt_array_or_null = |key: &str| -> PortResult<Option<&Vec<Value>>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Array(arr)) => Ok(Some(arr)),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };
    let opt_object_or_null = |key: &str| -> PortResult<Option<&Value>> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) if v.is_object() => Ok(Some(v)),
            Some(_) => Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
    };

    let title = opt_string_or_null("title")?;
    let kind = opt_string_or_null("kind")?;
    let content = opt_array_or_null("content")?;
    let locations = opt_array_or_null("locations")?;
    let raw_input = opt_object_or_null("rawInput")?;
    let meta = opt_object_or_null("_meta")?;

    let mut options = Vec::with_capacity(raw_options.len());
    for raw_opt in raw_options {
        let Some(opt_obj) = raw_opt.as_object() else {
            return Err(invalid_intent("e2ee_permission_prompt_invalid"));
        };
        let (Some(option_id), Some(name)) = (
            opt_obj.get("optionId").and_then(Value::as_str),
            opt_obj.get("name").and_then(Value::as_str),
        ) else {
            return Err(invalid_intent("e2ee_permission_prompt_invalid"));
        };
        let mut opt_out = Map::new();
        opt_out.insert("optionId".to_string(), Value::String(option_id.to_string()));
        opt_out.insert("name".to_string(), Value::String(name.to_string()));
        for key in ["kind", "description"] {
            match opt_obj.get(key) {
                None | Some(Value::Null) => {}
                Some(Value::String(s)) => {
                    opt_out.insert(key.to_string(), Value::String(s.clone()));
                }
                Some(_) => return Err(invalid_intent("e2ee_permission_prompt_invalid")),
            }
        }
        match opt_obj.get("_meta") {
            None | Some(Value::Null) => {}
            Some(v) if v.is_object() => {
                opt_out.insert("_meta".to_string(), strip_mirror_metadata(v));
            }
            Some(_) => return Err(invalid_intent("e2ee_permission_prompt_invalid")),
        }
        options.push(Value::Object(opt_out));
    }

    let mut binding = Map::new();
    binding.insert(
        "toolCallId".to_string(),
        Value::String(tool_call_id.to_string()),
    );
    if let Some(t) = title {
        binding.insert("title".to_string(), Value::String(t.to_string()));
    }
    if let Some(k) = kind {
        binding.insert("kind".to_string(), Value::String(k.to_string()));
    }
    if let Some(c) = content
        && !c.is_empty()
    {
        binding.insert(
            "content".to_string(),
            strip_mirror_metadata(&Value::Array(c.clone())),
        );
    }
    if let Some(locs) = locations
        && !locs.is_empty()
    {
        binding.insert(
            "locations".to_string(),
            strip_mirror_metadata(&Value::Array(locs.clone())),
        );
    }
    if let Some(ri) = raw_input {
        binding.insert("rawInput".to_string(), strip_mirror_metadata(ri));
    }
    binding.insert("options".to_string(), Value::Array(options));
    if let Some(m) = meta {
        binding.insert("_meta".to_string(), strip_mirror_metadata(m));
    }
    Ok(Value::Object(binding))
}

/// Extracts and canonicalizes the prompt binding from either:
/// - a `tool_call` item (or untyped tool call) carrying a `permissionRequest` object
///   (`options` and `_meta` read strictly from `permissionRequest`), OR
/// - a standalone `type == "permission_request"` item (reading prompt fields directly from `item`).
pub fn permission_prompt_binding(item: &Value) -> PortResult<Value> {
    let Some(obj) = item.as_object() else {
        return Err(invalid_intent("e2ee_permission_prompt_missing"));
    };
    if has_unsafe_proto_key(item) {
        return Err(invalid_intent("e2ee_permission_prompt_invalid"));
    }
    let item_type = match obj.get("type") {
        None => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err(invalid_intent("e2ee_permission_prompt_missing")),
    };

    let mut prompt_input = Map::new();
    match item_type {
        None | Some("tool_call") => {
            let Some(request) = obj.get("permissionRequest").and_then(Value::as_object) else {
                return Err(invalid_intent("e2ee_permission_prompt_missing"));
            };
            for key in [
                "toolCallId",
                "title",
                "kind",
                "content",
                "locations",
                "rawInput",
            ] {
                if let Some(v) = obj.get(key) {
                    prompt_input.insert(key.to_string(), v.clone());
                }
            }
            if let Some(opts) = request.get("options") {
                prompt_input.insert("options".to_string(), opts.clone());
            }
            if let Some(meta) = request.get("_meta") {
                prompt_input.insert("_meta".to_string(), meta.clone());
            }
        }
        Some("permission_request") => {
            for key in [
                "toolCallId",
                "title",
                "kind",
                "content",
                "locations",
                "rawInput",
                "options",
                "_meta",
            ] {
                if let Some(v) = obj.get(key) {
                    prompt_input.insert(key.to_string(), v.clone());
                }
            }
        }
        Some(_) => return Err(invalid_intent("e2ee_permission_prompt_missing")),
    }
    canonicalize_permission_response_prompt(&Value::Object(prompt_input))
}

fn validate_permission_outcome(outcome: &Value) -> PortResult<()> {
    let Some(obj) = outcome.as_object() else {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    };
    if has_unsafe_proto_key(outcome) {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    }
    if let Some(meta) = obj.get("_meta")
        && !meta.is_null()
        && !meta.is_object()
    {
        return Err(invalid_intent("e2ee_permission_outcome_invalid"));
    }
    match obj.get("outcome").and_then(Value::as_str) {
        Some("cancelled") => Ok(()),
        Some("selected") => {
            if obj.get("optionId").is_some_and(Value::is_string) {
                Ok(())
            } else {
                Err(invalid_intent("e2ee_permission_outcome_invalid"))
            }
        }
        _ => Err(invalid_intent("e2ee_permission_outcome_invalid")),
    }
}

/// Canonical content signed for a permission response (`permissionResponseContent` in
/// `packages/shared/src/e2ee-execution-intent.ts:463-480`).
pub fn permission_response_content(outcome: &Value, prompt: &Value) -> PortResult<String> {
    validate_permission_outcome(outcome)?;
    let canonical_prompt = canonicalize_permission_response_prompt(prompt)?;
    let mut stripped_outcome = outcome.clone();
    if let Some(map) = stripped_outcome.as_object_mut() {
        map.remove("e2eeIntent");
    }
    let clean_outcome = strip_mirror_metadata(&stripped_outcome);
    canonical_intent_json(&json!({
        "v": 1,
        "outcome": clean_outcome,
        "prompt": canonical_prompt,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee::decode_hex_array;
    use loro_e2ee_core::pq_sig::{
        derive_control_public_key, derive_device_id, derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct IntentVectors {
        domain: String,
        genesis: String,
        canonical_json_cases: Vec<CanonicalJsonCase>,
        valid_cases: Vec<ValidIntentCase>,
        invalid_cases: Vec<InvalidIntentCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CanonicalJsonCase {
        name: String,
        input: serde_json::Value,
        canonical_json: String,
        sha256: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ValidIntentCase {
        name: String,
        kind: u8,
        signer_device_id: String,
        signer_signing_public_key: String,
        workspace_id: String,
        target_machine_id: String,
        scope: String,
        message_id: String,
        normalized_content: serde_json::Value,
        canonical_json: String,
        content_digest: String,
        ledger_position: u64,
        ledger_head: String,
        signing_bytes_hex: String,
        signature: String,
        record_hex: String,
        record_base64url: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct InvalidIntentCase {
        name: String,
        kind: Option<u8>,
        scope: Option<String>,
        expected_message_id: Option<String>,
        record_hex: Option<String>,
        record_base64url: Option<String>,
    }

    #[test]
    fn execution_intent_v2_roundtrips_170_bytes() {
        let intent = ExecutionIntentV2::new(
            IntentKind::PermissionResponse,
            [0x11; 32],
            42,
            [0x22; 32],
            [0x33; 96],
        );
        let encoded = intent.encode_bytes();
        assert_eq!(encoded.len(), EXECUTION_INTENT_V2_BYTES);
        assert_eq!(encoded[0], EXECUTION_INTENT_V2_VERSION);
        assert_eq!(encoded[1], IntentKind::PermissionResponse as u8);
        let decoded = ExecutionIntentV2::decode_bytes(&encoded).expect("decode valid intent");
        assert_eq!(decoded, intent);
        let b64 = intent.encode_base64url().expect("encode b64");
        assert_eq!(b64.len(), EXECUTION_INTENT_V2_BASE64URL_LEN);
        assert_eq!(
            ExecutionIntentV2::decode_base64url(&b64).expect("decode b64"),
            intent
        );
    }

    #[test]
    fn execution_intent_v2_rejects_wrong_length_or_version() {
        let mut short = [0u8; 169];
        short[0] = EXECUTION_INTENT_V2_VERSION;
        assert!(ExecutionIntentV2::decode_bytes(&short).is_err());

        let mut wrong_ver = [0u8; EXECUTION_INTENT_V2_BYTES];
        wrong_ver[0] = 1;
        wrong_ver[1] = IntentKind::MemberMessage as u8;
        assert!(ExecutionIntentV2::decode_bytes(&wrong_ver).is_err());
    }

    #[test]
    fn execution_intent_v2_matches_python_and_ts_golden_vectors() {
        let raw_json = include_str!(
            "../../../../../../packages/e2ee-core/test/execution-intent-v2-vector.json"
        );
        let vectors: IntentVectors = serde_json::from_str(raw_json).expect("parse golden vectors");
        assert_eq!(vectors.domain.as_bytes(), EXECUTION_INTENT_V2_DOMAIN);
        let genesis: [u8; 32] = decode_hex_array(&vectors.genesis).expect("genesis hex");

        for case in &vectors.canonical_json_cases {
            let canon = canonical_intent_json(&case.input).expect("canonical json");
            assert_eq!(canon, case.canonical_json, "canonicalJson: {}", case.name);
            let digest = canonical_intent_digest(&case.input).expect("digest");
            assert_eq!(hex::encode(digest), case.sha256, "sha256: {}", case.name);
        }

        for case in &vectors.valid_cases {
            let canon = canonical_intent_json(&case.normalized_content).expect("canonical content");
            assert_eq!(canon, case.canonical_json, "{}", case.name);
            let digest = canonical_intent_digest(&case.normalized_content).expect("content digest");
            assert_eq!(hex::encode(digest), case.content_digest, "{}", case.name);

            let kind = IntentKind::try_from(case.kind).expect("valid kind");
            let ledger_head: [u8; 32] =
                decode_hex_array(&case.ledger_head).expect("ledger_head hex");
            let subject = ExecutionIntentSubject {
                kind,
                genesis,
                workspace_id: case.workspace_id.clone(),
                target_machine_id: case.target_machine_id.clone(),
                scope: case.scope.clone(),
                message_id: case.message_id.clone(),
                content_digest: digest,
                ledger_position: case.ledger_position,
                ledger_head,
            };

            let signing_bytes = subject.signing_bytes().expect("signing bytes");
            assert_eq!(
                hex::encode(&signing_bytes),
                case.signing_bytes_hex,
                "signingBytesHex: {}",
                case.name
            );

            let pk = hex::decode(&case.signer_signing_public_key).expect("pk hex");
            let sig: [u8; 96] = decode_hex_array(&case.signature).expect("sig hex");
            subject
                .verify_signature(&pk, &sig)
                .unwrap_or_else(|e| panic!("{} failed signature verify: {e}", case.name));

            let signer_device_id: [u8; 32] =
                decode_hex_array(&case.signer_device_id).expect("device id hex");
            let record = ExecutionIntentV2::new(
                kind,
                signer_device_id,
                case.ledger_position,
                ledger_head,
                sig,
            );
            assert_eq!(
                hex::encode(record.encode_bytes()),
                case.record_hex,
                "recordHex: {}",
                case.name
            );
            assert_eq!(
                record.encode_base64url().expect("b64"),
                case.record_base64url,
                "recordBase64url: {}",
                case.name
            );

            let decoded = ExecutionIntentV2::decode_base64url(&case.record_base64url)
                .expect("decode base64url");
            assert_eq!(decoded, record, "{}", case.name);
            decoded
                .verify(&pk, &subject)
                .expect("decoded record verifies");
        }

        // Cross-verify deterministic signing matches Python reference keys for owner & machine.
        let owner_sig_seed = [0x01u8; 32];
        let owner_enc_seed = [0x42u8; 32];
        let owner_tr_seed = [0x11u8; 32];
        let profile = ProtocolProfile::lody_v1();
        let owner_device_id = derive_device_id(
            &profile,
            &derive_control_public_key(&owner_sig_seed, &profile),
            derive_device_p384_key(&owner_sig_seed, &profile).public_key(),
            &xwing_derive_pk(&owner_enc_seed).expect("xwing pk"),
            &ed25519_public_key(&owner_tr_seed),
        );
        let first = &vectors.valid_cases[0];
        assert_eq!(hex::encode(owner_device_id), first.signer_device_id);
        let first_subject = ExecutionIntentSubject {
            kind: IntentKind::try_from(first.kind).expect("kind"),
            genesis,
            workspace_id: first.workspace_id.clone(),
            target_machine_id: first.target_machine_id.clone(),
            scope: first.scope.clone(),
            message_id: first.message_id.clone(),
            content_digest: decode_hex_array(&first.content_digest).expect("digest"),
            ledger_position: first.ledger_position,
            ledger_head: decode_hex_array(&first.ledger_head).expect("head"),
        };
        let signed = first_subject
            .sign_record_with_device_seed(&owner_sig_seed, owner_device_id, &profile)
            .expect("sign record");
        assert_eq!(
            signed.encode_base64url().expect("b64"),
            first.record_base64url
        );

        // Verify all negative vectors fail closed.
        for case in &vectors.invalid_cases {
            if let Some(b64) = &case.record_base64url {
                assert!(
                    ExecutionIntentV2::decode_base64url(b64).is_err(),
                    "expected base64url decode rejection for {}",
                    case.name
                );
                continue;
            }
            let raw = hex::decode(case.record_hex.as_ref().expect("recordHex")).expect("hex");
            match case.name.as_str() {
                "wrong-record-version-1"
                | "out-of-bounds-kind-0"
                | "out-of-bounds-kind-5"
                | "out-of-bounds-ledger-position-2-pow-53"
                | "truncated-record-169b" => {
                    assert!(
                        ExecutionIntentV2::decode_bytes(&raw).is_err(),
                        "expected binary decode rejection for {}",
                        case.name
                    );
                }
                _ => {
                    let parsed = ExecutionIntentV2::decode_bytes(&raw)
                        .expect("structurally decodable invalid crypto case");
                    let target_kind = case.kind.expect("kind");
                    let base = if case.name == "kind-3-mismatched-message-id" {
                        vectors
                            .valid_cases
                            .iter()
                            .find(|v| v.name == "schedule-declaration-kind-3-definition")
                            .expect("schedule def base")
                    } else {
                        vectors
                            .valid_cases
                            .iter()
                            .find(|v| v.kind == target_kind)
                            .expect("valid base")
                    };
                    let subject = ExecutionIntentSubject {
                        kind: IntentKind::try_from(target_kind).expect("kind"),
                        genesis,
                        workspace_id: base.workspace_id.clone(),
                        target_machine_id: base.target_machine_id.clone(),
                        scope: case.scope.clone().unwrap_or_else(|| base.scope.clone()),
                        message_id: case
                            .expected_message_id
                            .clone()
                            .unwrap_or_else(|| base.message_id.clone()),
                        content_digest: decode_hex_array(&base.content_digest).expect("digest"),
                        ledger_position: parsed.ledger_position,
                        ledger_head: parsed.ledger_head,
                    };
                    let pk = hex::decode(&base.signer_signing_public_key).expect("pk");
                    assert!(
                        parsed.verify(&pk, &subject).is_err(),
                        "expected cryptographic rejection for {}",
                        case.name
                    );
                }
            }
        }
    }

    #[test]
    fn execution_intent_subject_rejects_empty_target_for_inputs_and_permissions() {
        let mut subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: [0x11; 32],
            workspace_id: "ws".to_string(),
            target_machine_id: String::new(),
            scope: "sess".to_string(),
            message_id: "turn".to_string(),
            content_digest: [0x22; 32],
            ledger_position: 0,
            ledger_head: [0x33; 32],
        };
        for kind in [
            IntentKind::MemberMessage,
            IntentKind::MachineDerived,
            IntentKind::PermissionResponse,
        ] {
            subject.kind = kind;
            assert!(subject.signing_bytes().is_err());
        }
        subject.kind = IntentKind::ScheduleDeclaration;
        assert!(subject.signing_bytes().is_ok());
    }
}
