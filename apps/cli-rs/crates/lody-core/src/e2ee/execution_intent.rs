use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::pq_sig::{
    DEVICE_ID_LEN, P384_SCALAR_LEN, P384_SIG_LEN, SEED_LEN, device_sign, device_verify,
    p384_sign_raw_low_s,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

pub use super::execution_intent_normalize::{
    canonicalize_permission_response_prompt, has_unsafe_proto_key, is_js_whitespace,
    is_member_signable_input, js_trim, js_trim_start, permission_prompt_binding,
    permission_response_content, strip_mirror_metadata, turn_execution_content,
    turn_execution_input_value,
};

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
        let Ok(bytes): Result<&[u8; EXECUTION_INTENT_V2_BYTES], _> = raw.try_into() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "expected {EXECUTION_INTENT_V2_BYTES} bytes for ExecutionIntentV2, got {}",
                    raw.len()
                ),
            ));
        };
        let version = bytes[0];
        if version != EXECUTION_INTENT_V2_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported ExecutionIntentV2 version {version}, expected {EXECUTION_INTENT_V2_VERSION}",
                ),
            ));
        }
        let kind = IntentKind::try_from(bytes[1])?;
        let mut signer_device_id = [0u8; 32];
        signer_device_id.copy_from_slice(&bytes[2..34]);
        let mut pos_bytes = [0u8; 8];
        pos_bytes.copy_from_slice(&bytes[34..42]);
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
        ledger_head.copy_from_slice(&bytes[42..74]);
        let mut signature = [0u8; 96];
        signature.copy_from_slice(&bytes[74..170]);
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
    if key.len() > 1 && key.starts_with('0') {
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
            let trimmed_leading = frac_part.trim_start_matches('0');
            let leading_zeros = frac_part.len().saturating_sub(trimmed_leading.len());
            let trimmed = trimmed_leading.trim_end_matches('0').to_string();
            let exp = leading_zeros
                .checked_add(1)
                .and_then(|n| i32::try_from(n).ok())
                .and_then(i32::checked_neg)
                .ok_or_else(|| {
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
        } else if let Some((head, tail)) = digits.split_at_checked(1) {
            Ok(format!("{sign}{head}.{tail}e{exp_sign}{exp_abs}"))
        } else {
            Err(PortError::new(
                PortErrorKind::Internal,
                "invalid scientific digit split",
            ))
        };
    }

    if exp < 0 {
        let zero_count = exp
            .checked_neg()
            .and_then(|n| n.checked_sub(1))
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "invalid negative exponent"))?;
        let zeros = "0".repeat(zero_count);
        return Ok(format!("{sign}0.{zeros}{digits}"));
    }

    let dot_pos = exp
        .checked_add(1)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "invalid exponent"))?;
    if dot_pos >= digits.len() {
        let zeros = "0".repeat(dot_pos.saturating_sub(digits.len()));
        Ok(format!("{sign}{digits}{zeros}"))
    } else if let Some((head, tail)) = digits.split_at_checked(dot_pos) {
        Ok(format!("{sign}{head}.{tail}"))
    } else {
        Err(PortError::new(
            PortErrorKind::Internal,
            "invalid decimal split",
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
