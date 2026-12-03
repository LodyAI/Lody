use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use lody_ports::{MachineSignTurnRequest, PortError, PortErrorKind, PortResult};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;

pub const EXECUTION_INTENT_DOMAIN: &[u8] = b"lody-e2ee/execution-intent/v1\0";
pub const E2EE_INTENT_KIND_MEMBER_INPUT: u8 = 1;
pub const E2EE_INTENT_KIND_MACHINE_INPUT: u8 = 2;
pub const E2EE_INTENT_KIND_SCHEDULE_DECLARATION: u8 = 3;
const MAX_FIELD_BYTES: usize = 1024;

#[derive(Debug, Clone, Copy)]
pub struct ExecutionIntentInput<'a> {
    pub kind: u8,
    pub genesis: &'a [u8; 32],
    pub workspace_id: &'a str,
    pub target_machine_id: &'a str,
    pub scope: &'a str,
    pub message_id: &'a str,
    pub content_digest: &'a [u8; 32],
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hex_decode_exact<const N: usize>(raw: &str) -> PortResult<[u8; N]> {
    let trimmed = raw.trim();
    if trimmed.len() != N * 2 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("expected {} hex characters, got {}", N * 2, trimmed.len()),
        ));
    }
    let mut out = [0u8; N];
    let (chunks, _) = trimmed.as_bytes().as_chunks::<2>();
    for (idx, chunk) in chunks.iter().enumerate() {
        let pair = std::str::from_utf8(chunk)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid utf-8 in hex"))?;
        out[idx] = u8::from_str_radix(pair, 16)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid hex digit"))?;
    }
    Ok(out)
}

pub fn execution_intent_bytes(input: &ExecutionIntentInput<'_>) -> PortResult<Vec<u8>> {
    if !matches!(
        input.kind,
        E2EE_INTENT_KIND_MEMBER_INPUT
            | E2EE_INTENT_KIND_MACHINE_INPUT
            | E2EE_INTENT_KIND_SCHEDULE_DECLARATION
    ) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid execution intent kind",
        ));
    }
    let fields = [
        input.workspace_id,
        input.target_machine_id,
        input.scope,
        input.message_id,
    ];
    let mut total = EXECUTION_INTENT_DOMAIN.len() + 1 + 32 + 32;
    for value in fields {
        let len = value.len();
        if len > MAX_FIELD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "execution intent field exceeds 1024 bytes",
            ));
        }
        total += 2 + len;
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(EXECUTION_INTENT_DOMAIN);
    out.push(input.kind);
    out.extend_from_slice(input.genesis);
    for value in fields {
        let len = u16::try_from(value.len())
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "field too large"))?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(value.as_bytes());
    }
    out.extend_from_slice(input.content_digest);
    Ok(out)
}

pub fn canonical_turn_content_digest(request: &MachineSignTurnRequest) -> [u8; 32] {
    let payload = serde_json::json!({
        "adapterId": request.adapter_id,
        "promptText": request.prompt_text,
        "sessionId": request.session_id.0,
        "targetMachineId": request.target_machine_id.0,
        "turnId": request.turn_id.0,
        "workspaceId": request.workspace_id.0,
    });
    let mut hasher = Sha256::new();
    hasher.update(b"lody-e2ee/turn-content/v1\0");
    hasher.update(payload.to_string().as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn canonical_schedule_digest(definition_fingerprint: &str) -> [u8; 32] {
    if let Ok(exact) = hex_decode_exact::<32>(definition_fingerprint) {
        return exact;
    }
    let mut hasher = Sha256::new();
    hasher.update(b"lody-e2ee/schedule-fingerprint/v1\0");
    hasher.update(definition_fingerprint.as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn sign_execution_intent(
    signing_key: &SigningKey,
    input: &ExecutionIntentInput<'_>,
) -> PortResult<[u8; 64]> {
    let message = execution_intent_bytes(input)?;
    let sig = signing_key.sign(&message);
    signing_key
        .verifying_key()
        .verify_strict(&message, &sig)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("intent self-verify: {e}")))?;
    Ok(sig.to_bytes())
}

pub fn verify_execution_intent(
    public_key: &[u8; 32],
    signature_bytes: &[u8; 64],
    input: &ExecutionIntentInput<'_>,
) -> PortResult<bool> {
    let message = execution_intent_bytes(input)?;
    let Ok(vk) = VerifyingKey::from_bytes(public_key) else {
        return Ok(false);
    };
    let sig = Signature::from_bytes(signature_bytes);
    Ok(vk.verify_strict(&message, &sig).is_ok())
}
