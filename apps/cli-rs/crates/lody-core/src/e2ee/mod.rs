//! E2EE core security and wire-format primitives shared across Lody client and host layers:
//! - [`execution_intent`][] — `ExecutionIntentV2` (ECDSA-P384 + 170B / 227-char canonical encoding + ECMA canonical JSON)
//! - [`ledger_authority`][] — age limit on the verified ledger that admits remote requests (15 min; 4 h / 24 h outage windows)
//! - [`machine_custody`][] — lazy machine KEK custody (owner-only private file custody / non-release `dev-custody`)
//! - [`machine_pairing`][] — Local + Remote Machine Pairing v2 codecs, `possess/v3` evidence, claim MAC, and bootstrap verification
//! - [`machine_sharing`][] — `MachineSharingV4` state machine (generation isolation, monotonic pin, RAM `<15m` clock fence, inline head validation)
//! - [`retained_binding`][] — `binding.json` anti-downgrade classifier and atomic persistence
//! - [`rpc_secret`][] — `rpc-secret` v2 X-Wing HPKE Sealed Box + `E2EE_RPC_POLICIES` & `E2eeLocalOnlyMethod` exclusion from encrypted feature RPC
//! - [`account_id`][] — canonical Crockford Base32 `accountId` <-> packed ledger `userId` codec
//! - [`encrypted_attachment`][] — 4 MiB AES-GCM chunked attachment streaming codec

pub mod account_id;
pub mod encrypted_attachment;
pub mod execution_intent;
mod execution_intent_normalize;
pub mod ledger_authority;
pub mod machine_custody;
pub mod machine_pairing;
pub mod machine_sharing;
pub mod private_session;
pub mod retained_binding;
pub mod rpc_secret;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::protocol::epoch::envelope::EpochEnvelopeContext;
use loro_e2ee_core::{CborError, HpkeError, PqSigError};

pub use encrypted_attachment::{
    AttachmentAadContext, AttachmentContext, ENCRYPTED_ATTACHMENT_AAD_DOMAIN,
    ENCRYPTED_ATTACHMENT_CHUNK_BYTES, ENCRYPTED_ATTACHMENT_IMAGE_ALLOWED_MIME_TYPES,
    ENCRYPTED_ATTACHMENT_IMAGE_MAX_BYTES, ENCRYPTED_ATTACHMENT_MAX_BYTES,
    ENCRYPTED_ATTACHMENT_MAX_PARTS, ENCRYPTED_ATTACHMENT_TAG_BYTES, ENCRYPTED_ATTACHMENT_VERSION,
    EncryptedAttachmentChunk, EncryptedAttachmentDecryptor, EncryptedAttachmentEncryptor,
    EncryptedAttachmentKind, EncryptedAttachmentManifest, attachment_chunk_aad,
    attachment_chunk_aad_for, attachment_chunk_iv, strip_encrypted_attachment_metadata,
};
pub use execution_intent::{
    EXECUTION_INTENT_MAX_FIELD_BYTES, EXECUTION_INTENT_MAX_LEDGER_POSITION,
    EXECUTION_INTENT_V2_BASE64URL_LEN, EXECUTION_INTENT_V2_BYTES, EXECUTION_INTENT_V2_DOMAIN,
    EXECUTION_INTENT_V2_VERSION, ExecutionIntentSubject, ExecutionIntentV2, IntentKind,
    canonical_intent_digest, canonical_intent_json, canonicalize_permission_response_prompt,
    format_ecma_number, has_unsafe_proto_key, is_js_whitespace, is_member_signable_input, js_trim,
    js_trim_start, permission_prompt_binding, permission_response_content, strip_mirror_metadata,
    turn_execution_content, turn_execution_input_value,
};
#[cfg(any(test, feature = "dev-custody"))]
pub use machine_custody::DeterministicDevCustody;
pub use machine_custody::{
    CustodyProtection, MACHINE_CUSTODY_PROVIDER_ID, MachineCustody, MachineCustodyConfig,
    MachineKekCustody, MachineKekCustodyError, WrappedKekBlob,
};
pub use machine_pairing::{
    AdmissionDeviceKind, CHECKPOINT_INTERVAL, CoreLocalActivateRequestV2,
    CoreLocalPrepareRequestV2, CoreMachineBootstrapV2, CoreRemoteMachineOfferV2,
    DEVICE_CREDENTIAL_BINDING_DOMAIN, DeviceCredentialBinding, DeviceEvidenceFields,
    E2eeMachineBootstrapReply, E2eeMachineBootstrapWorkspace, E2eeMachinePairingClaimRequest,
    E2eeMachinePairingCompleteReply, E2eeMachinePairingDescribeRequest, KeyBundle,
    LOCAL_E2EE_MAX_IDENTIFIER_BYTES, LOCAL_E2EE_MAX_MACHINE_ID_BYTES, LOCAL_E2EE_PAIRING_PATH,
    LOCAL_E2EE_RESET_PATH, LocalE2eeActivateRequestV2, LocalE2eeActivateResponse,
    LocalE2eeErrorCode, LocalE2eeFailureResponse, LocalE2eePairingRequestV2,
    LocalE2eePrepareReplyV2, LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2,
    LocalE2eePrepareSupersededResponse, LocalE2eeResetRequest, LocalE2eeResetResponse,
    MACHINE_BOOTSTRAP_V2_DOMAIN, MACHINE_OFFER_V2_DOMAIN, MACHINE_SUMMARY_V2_DOMAIN,
    MachineBootstrapV2, MachineBootstrapV2Envelope, MachineKeyProtection, MachineProtection,
    MachineSummaryInputV2, MachineSummaryV2, PairingError, REMOTE_MACHINE_CLAIM_MAC_V1_DOMAIN,
    REMOTE_MACHINE_MAX_EVIDENCE_BYTES, REMOTE_MACHINE_OFFER_V2_VERSION, RemoteMachineCommandV2,
    RemoteMachineDescribeResponse, RemoteMachineLocation, RemoteMachineOfferContext,
    RemoteMachineOfferV2, RemoteMachinePairingState, RemoteMachineStatusV2,
    UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, compute_machine_summary_v2,
    decode_and_verify_device_evidence, encode_device_evidence, encode_machine_possession_evidence,
    encode_machine_possession_evidence_with_rnd, normalize_https_origin,
    remote_machine_claim_mac_v1, remote_machine_summary_v2, sign_device_credential_binding,
    sign_machine_bootstrap_v2, sign_remote_machine_offer_v2, validate_canonical_https_endpoint,
    verify_activate_matches_prepared, verify_device_credential_binding,
    verify_machine_bootstrap_v2, verify_remote_machine_claim_mac_v1,
    verify_remote_machine_offer_v2,
};
pub use machine_sharing::{
    MACHINE_SHARING_DENIAL_COOLDOWN_MS, MACHINE_SHARING_FRESHNESS_TTL_MS,
    MACHINE_SHARING_MAX_ID_BYTES, MACHINE_SHARING_MAX_SAFE_INT, MACHINE_SHARING_POLICY_PURPOSE,
    MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineExecutionAllowReason,
    MachineExecutionDecision, MachineExecutionDenialReason, MachineSharingAudience,
    MachineSharingCacheStats, MachineSharingChange, MachineSharingClockStamp, MachineSharingHead,
    MachineSharingHeadStatus, MachineSharingHostState, MachineSharingOuterEnvelope,
    MachineSharingPendingRequest, MachineSharingPin, MachineSharingPolicyBody,
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingSessionGrant,
    MachineSharingSessionLevel, MachineSharingState, MachineSharingV4, OriginalFetchPlan,
    PendingRequestState, ReadFence, VerifiedCachedPolicy, extract_head_without_inline,
    machine_sharing_resource, open_machine_sharing_frame_v1,
    seal_machine_sharing_frame_v1_with_nonce, select_original_source, update_machine_sharing_state,
};
pub use retained_binding::{
    RETAINED_BINDING_MAX_BYTES, RETAINED_BINDING_MAX_GENESIS_RECORD_BYTES, RetainedBinding,
    RetainedModeVerdict, assert_retained_e2ee_mode_allows_open, binding_path,
    classify_retained_e2ee_mode, delete_retained_binding, identity_directory,
    read_retained_binding, validate_workspace_id_component, write_retained_binding,
};
pub use rpc_secret::{
    CODE_COLLAB_V3_E2EE_METHODS, E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES,
    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES, E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES,
    E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES, E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES,
    E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES, E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES,
    E2EE_CODE_COLLAB_V3_STREAMS_ENVELOPE_OVERHEAD_BYTES, E2EE_LOCAL_ONLY_METHODS,
    E2EE_RPC_POLICIES, E2eeFeatureTarget, E2eeLocalOnlyMethod, E2eeRpcLane, E2eeRpcPolicy,
    E2eeRpcScope, RPC_SECRET_ENVELOPE_V2_TYPE, RPC_SECRET_KEY_ID_MAX_CHARS,
    RPC_SECRET_PUBLIC_KEY_V2_TYPE, RPC_SECRET_V2_ALGORITHM, RPC_SECRET_V2_INFO,
    RPC_SECRET_V2_MIN_SEALED_CHARS, RpcSecretEnvelopeV2, RpcSecretPublicKeyV2,
    RpcSecretRecipientV2, RpcSecretV2, XWING_PUBLIC_KEY_BASE64URL_LENGTH,
    XWING_SEALED_BOX_OVERHEAD_BYTES, agent_config_exchange_context,
    android_emulator_viewer_secret_context, authorize_remote_e2ee_rpc,
    automation_response_secret_context, build_rpc_secret_v2_aad,
    e2ee_acp_interaction_input_context, e2ee_acp_interaction_response_context,
    e2ee_code_collab_v3_request_envelope_bytes, e2ee_code_collab_v3_response_envelope_bytes,
    e2ee_code_collab_v3_sealed_envelope_bytes, e2ee_feature_target, e2ee_rpc_policy,
    encrypt_rpc_secret_v2, ios_simulator_viewer_secret_context, is_code_collab_v3_e2ee_method,
    is_e2ee_feature_method, is_e2ee_local_only_method, is_e2ee_project_scoped_method,
    is_e2ee_read_query, is_e2ee_remote_control_method,
    machine_acp_authentication_input_secret_context, machine_acp_authorization_code_secret_context,
    open_xwing_sealed_box, seal_xwing_sealed_box, seal_xwing_sealed_box_with_entropy,
};

pub(crate) fn decode_hex_array<const N: usize>(value: &str) -> PortResult<[u8; N]> {
    if value.len() != N * 2
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("expected {} lowercase hex characters", N * 2),
        ));
    }
    let decoded = hex::decode(value).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid hex string: {err}"),
        )
    })?;
    decoded.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("decoded hex length mismatch for {N} bytes"),
        )
    })
}

/// Validated 32-byte E2EE workspace genesis hash (`R47`).
///
/// Boundaries reject uppercase hex, wrong lengths, whitespace, or non-hex
/// characters via [`GenesisHash::parse_lowercase_hex`] / [`TryFrom<&str>`].
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GenesisHash([u8; 32]);

impl GenesisHash {
    /// Wraps raw 32-byte genesis digest bytes.
    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Parses a strictly 64-character lowercase hexadecimal genesis hash.
    pub fn parse_lowercase_hex(raw: &str) -> PortResult<Self> {
        decode_hex_array::<32>(raw).map(Self)
    }

    /// Returns the underlying 32-byte array.
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Consumes `self` into its raw 32-byte array.
    pub const fn into_bytes(self) -> [u8; 32] {
        self.0
    }

    /// Encodes the 32-byte hash as 64 lowercase hexadecimal characters.
    pub fn to_hex(&self) -> String {
        hex::encode(self.0)
    }
}

impl std::fmt::Debug for GenesisHash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "GenesisHash({})", self.to_hex())
    }
}

impl std::fmt::Display for GenesisHash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl From<[u8; 32]> for GenesisHash {
    fn from(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }
}

impl From<GenesisHash> for [u8; 32] {
    fn from(hash: GenesisHash) -> Self {
        hash.0
    }
}

impl AsRef<[u8; 32]> for GenesisHash {
    fn as_ref(&self) -> &[u8; 32] {
        &self.0
    }
}

impl AsRef<[u8]> for GenesisHash {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

impl TryFrom<&str> for GenesisHash {
    type Error = PortError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::parse_lowercase_hex(value)
    }
}

impl std::str::FromStr for GenesisHash {
    type Err = PortError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_lowercase_hex(s)
    }
}

impl serde::Serialize for GenesisHash {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> serde::Deserialize<'de> for GenesisHash {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse_lowercase_hex(&raw).map_err(serde::de::Error::custom)
    }
}

pub(crate) fn decode_base64url_unpadded(text: &str, field: &str) -> PortResult<Vec<u8>> {
    if text.is_empty()
        || !text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be non-empty unpadded base64url"),
        ));
    }
    let bytes = URL_SAFE_NO_PAD.decode(text.as_bytes()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {field} base64url: {err}"),
        )
    })?;
    if URL_SAFE_NO_PAD.encode(&bytes) != text {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("non-canonical trailing bits in {field} base64url"),
        ));
    }
    Ok(bytes)
}

pub(crate) fn map_pq_sig_err(err: PqSigError) -> PortError {
    let kind = match err {
        PqSigError::VerificationFailed | PqSigError::HighSSignature => PortErrorKind::Unauthorized,
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, err.to_string())
}

pub(crate) fn map_hpke_err(err: HpkeError) -> PortError {
    let kind = match err {
        HpkeError::DecryptionFailed => PortErrorKind::Unauthorized,
        HpkeError::RngFailed => PortErrorKind::Unavailable,
        _ => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, err.to_string())
}

/// Sender mailbox slot for both pairing and epoch distribution. Matches
/// `epochDeliveryId` in packages/e2ee-core/src/internal/keys/delivery.ts.
pub fn epoch_delivery_id(context: &EpochEnvelopeContext) -> Result<String, CborError> {
    use loro_e2ee_core::cbor::{CborValue, encode_cbor};
    use sha2::{Digest, Sha256};

    let cbor = encode_cbor(&CborValue::Array(vec![
        CborValue::Bytes(b"lody-e2ee/local-epoch-delivery/v0".to_vec()),
        CborValue::Bytes(context.genesis.to_vec()),
        CborValue::Unsigned(u64::from(context.epoch)),
        CborValue::Bytes(context.sender_device_id.to_vec()),
        CborValue::Bytes(context.recipient_device_id.to_vec()),
    ]))?;
    Ok(hex::encode(&Sha256::digest(cbor)[..16]))
}

pub(crate) fn map_cbor_err(err: CborError) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, err.to_string())
}

/// Returns `true` for E2EE domain/ledger authorization refusal codes that are
/// policy rejections rather than revoked or expired user credentials.
pub fn is_e2ee_domain_authorization_refusal(code: &str) -> bool {
    matches!(
        code,
        "e2ee_staging_unauthorized" | "e2ee_unauthorized_transition"
    )
}

/// Returns `true` for server-emitted epoch-staging payload rejection codes that
/// definitively reject an unstaged candidate rather than indicating a local decode
/// or transport error.
pub fn is_e2ee_staging_protocol_refusal(code: &str) -> bool {
    matches!(code, "e2ee_staging_invalid" | "e2ee_staging_corrupt")
}

#[cfg(test)]
mod tests {
    use super::GenesisHash;

    #[test]
    fn genesis_hash_enforces_strict_lowercase_64_hex() {
        let lower = "ab".repeat(32);
        let parsed = GenesisHash::try_from(lower.as_str()).expect("valid 64 lowercase hex");
        assert_eq!(parsed.to_hex(), lower);

        for invalid in [
            "AB".repeat(32),
            "ab".repeat(31),
            format!(" {} ", "ab".repeat(32)),
            "zz".repeat(32),
        ] {
            assert!(
                GenesisHash::parse_lowercase_hex(&invalid).is_err(),
                "must reject {invalid:?}"
            );
        }
    }
}
