use lody_ports::{
    LocalProjectId, MachineId, PortError, PortErrorKind, PortResult, SessionId, UserId, WorkspaceId,
};
use serde::{Deserialize, Serialize};

/// Wire format version for v2 execution intent records.
pub const EXECUTION_INTENT_V2_VERSION: u8 = 2;

/// Fixed binary length of a v2 execution intent record:
/// `version(1) + kind(1) + signer_device_id(32) + ledger_position(8) + ledger_head(32) + signature(96)`.
pub const EXECUTION_INTENT_V2_BYTES: usize = 170;

/// Canonical unpadded base64url character count of a 170-byte v2 execution intent record.
pub const EXECUTION_INTENT_V2_BASE64URL_LEN: usize = 227;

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
}

/// Wire format version for v4 machine-sharing authorization records.
pub const MACHINE_SHARING_V4_VERSION: u8 = 4;

/// Scope identifying a machine-sharing policy head in an encrypted workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingScope {
    pub workspace_id: WorkspaceId,
    pub genesis_hash: String,
    pub machine_id: MachineId,
    pub owner_membership_id: String,
    pub generation: String,
}

/// Target audience for a session sharing rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MachineSharingAudience {
    Team,
    Member { user_id: UserId },
}

/// Mutation applied to a v4 machine-sharing policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MachineSharingChange {
    Machine {
        shared_with_team: bool,
    },
    Project {
        local_project_id: LocalProjectId,
        shared_with_team: bool,
    },
    Session {
        session_id: SessionId,
        audience: Option<MachineSharingAudience>,
        shared: bool,
    },
}

/// Version-4 signed machine-sharing record skeleton.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingV4 {
    pub version: u8,
    pub scope: MachineSharingScope,
    pub revision: u64,
    pub digest: String,
    pub previous_digest: Option<String>,
    pub request_id: String,
    pub frame_hex: String,
}

/// Type discriminator for `rpc-secret` v2 public keys.
pub const RPC_SECRET_PUBLIC_KEY_V2_TYPE: &str = "rpc-secret-public-key-v2";

/// Type discriminator for `rpc-secret` v2 sealed envelopes.
pub const RPC_SECRET_ENVELOPE_V2_TYPE: &str = "rpc-secret-envelope-v2";

/// Post-quantum hybrid algorithm for `rpc-secret` v2 (X-Wing HPKE + ChaCha20-Poly1305).
pub const RPC_SECRET_V2_ALGORITHM: &str = "XWING-HPKE-CHACHA20POLY1305";

/// `rpc-secret` v2 recipient public key (X-Wing only; legacy v1 P-256 is excluded).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcSecretPublicKeyV2 {
    #[serde(rename = "type")]
    pub kind: String,
    pub algorithm: String,
    pub key_id: String,
    pub public_key: String,
}

/// `rpc-secret` v2 sealed secret envelope (X-Wing HPKE + ChaCha20-Poly1305).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcSecretEnvelopeV2 {
    #[serde(rename = "type")]
    pub kind: String,
    pub algorithm: String,
    pub key_id: String,
    pub sealed: String,
}

/// Namespace marker for v2-only RPC secret negotiation and envelope handling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RpcSecretV2 {
    PublicKey(RpcSecretPublicKeyV2),
    Envelope(RpcSecretEnvelopeV2),
}

/// Fixed 4 MiB chunk size for encrypted attachment relay uploads.
pub const ENCRYPTED_ATTACHMENT_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// Media category of an encrypted attachment manifest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EncryptedAttachmentKind {
    Image,
    File,
}

/// Secret manifest persisted only inside encrypted workspace documents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedAttachmentManifest {
    pub v: u8,
    pub key_hex: String,
    pub resource_id: String,
    pub kind: EncryptedAttachmentKind,
    pub size_bytes: u64,
    pub file_name: String,
    pub mime_type: String,
    pub parts: Vec<String>,
}

/// Single opaque encrypted attachment part uploaded to or downloaded from the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedAttachmentChunk {
    pub resource_id: String,
    pub part_index: u32,
    pub part_id: String,
    pub ciphertext: Vec<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
