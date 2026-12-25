//! Local and Remote Machine Pairing v2 wire codecs, cryptographic verification,
//! claim MAC, confirmation summary, and machine bootstrap validation aligned with
//! `packages/shared/src/e2ee-local-pairing.ts`, `packages/shared/src/e2ee-remote-pairing.ts`,
//! and `specs/e2ee/formats-v1.md` §15-§16.

use super::{decode_base64url_unpadded, decode_hex_array};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::cbor::MAX_SAFE_INTEGER;
use loro_e2ee_core::pq_sig::{
    P384_PK_LEN, P384_SIG_LEN, RND_LEN, SignatureSeed, validate_p384_public_key,
};
pub use loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, CHECKPOINT_INTERVAL, DEVICE_CREDENTIAL_BINDING_DOMAIN,
    DeviceCredentialBinding, DeviceEvidenceFields, KeyBundle,
    LocalActivateRequestV2 as CoreLocalActivateRequestV2,
    LocalPrepareRequestV2 as CoreLocalPrepareRequestV2, MACHINE_BOOTSTRAP_V2_DOMAIN,
    MACHINE_OFFER_V2_DOMAIN, MACHINE_SUMMARY_V2_DOMAIN,
    MachineBootstrapV2 as CoreMachineBootstrapV2, MachineProtection, MachineSummaryInputV2,
    MachineSummaryV2, PairingError, RemoteMachineOfferV2 as CoreRemoteMachineOfferV2,
    UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, compute_machine_summary_v2,
    decode_and_verify_device_evidence, encode_device_evidence, sign_device_credential_binding,
    sign_machine_bootstrap_v2, sign_remote_machine_offer_v2, verify_activate_matches_prepared,
    verify_device_credential_binding, verify_machine_bootstrap_v2, verify_remote_machine_offer_v2,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt;
use std::str::FromStr;
use url::Url;
use zeroize::Zeroizing;

/// Local OS-user control socket route for machine pairing v2.
pub const LOCAL_E2EE_PAIRING_PATH: &str = "/e2ee/pairing";

/// Local OS-user control socket route for explicit local identity reset.
pub const LOCAL_E2EE_RESET_PATH: &str = "/e2ee/reset-identity";

/// Maximum UTF-8 byte length for `machineId` in pairing v2 (`formats-v1 §16`).
pub const LOCAL_E2EE_MAX_MACHINE_ID_BYTES: usize = 256;

/// Maximum ASCII identifier length for `accountId` and `workspaceId` (`e2ee-local-pairing.ts`).
pub const LOCAL_E2EE_MAX_IDENTIFIER_BYTES: usize = 128;

/// Schema version for v2 local & remote machine pairing.
pub const REMOTE_MACHINE_OFFER_V2_VERSION: u8 = 2;

/// HMAC-SHA-256 domain string prefix for `remoteMachineClaimMacV1`.
pub const REMOTE_MACHINE_CLAIM_MAC_V1_DOMAIN: &str = "lody-e2ee/remote-machine-claim-mac/v1\0";

/// Maximum raw CBOR byte size of `possessionEvidenceHex` (`16 KiB` = `32,768` hex chars).
pub const REMOTE_MACHINE_MAX_EVIDENCE_BYTES: usize = 16_384;

const MAX_LOCATION_FIELD_UTF16: usize = 80;

fn map_pairing_err(err: PairingError) -> PortError {
    let kind = match err {
        PairingError::Unauthorized
        | PairingError::VerificationFailed
        | PairingError::HighSSignature
        | PairingError::Authentication
        | PairingError::BadProof => PortErrorKind::Unauthorized,
        PairingError::BindingMismatch | PairingError::VersionConflict => PortErrorKind::Conflict,
        PairingError::Expired => PortErrorKind::Timeout,
        PairingError::InvalidInput
        | PairingError::Canonical
        | PairingError::Oversize
        | PairingError::InvalidKey
        | PairingError::UnsupportedVersion
        | PairingError::CodeLength
        | PairingError::CodeCharacter
        | PairingError::CodeVersion
        | PairingError::CodeChecksum
        | PairingError::CryptoError => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, format!("machine pairing error: {}", err.code()))
}

fn serde_err<E: serde::de::Error>(err: PortError) -> E {
    E::custom(err.to_string())
}

/// Content-free local pairing & recovery error codes aligned 1:1 with
/// `packages/shared/src/e2ee-local-pairing.ts` (`LocalE2eePairingFailureSchema`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum LocalE2eeErrorCode {
    #[serde(rename = "e2ee_permissions")]
    Permissions,
    #[serde(rename = "e2ee_identity-lost")]
    IdentityLost,
    #[serde(rename = "e2ee_corrupt")]
    Corrupt,
    #[serde(rename = "e2ee_conflict")]
    Conflict,
    #[serde(rename = "e2ee_unavailable")]
    Unavailable,
    #[serde(rename = "e2ee_identity-busy")]
    IdentityBusyHyphen,
    #[serde(rename = "e2ee_binding_conflict")]
    BindingConflict,
    #[serde(rename = "e2ee_identity_busy")]
    IdentityBusy,
    #[serde(rename = "e2ee_account_unavailable")]
    AccountUnavailable,
    #[serde(rename = "e2ee_device_revoked")]
    DeviceRevoked,
    #[serde(rename = "e2ee_machine_mismatch")]
    MachineMismatch,
    #[serde(rename = "e2ee_invalid_input")]
    InvalidInput,
    #[serde(rename = "e2ee_invalid_response")]
    InvalidResponse,
    #[serde(rename = "e2ee_pairing_unavailable")]
    PairingUnavailable,
}

impl LocalE2eeErrorCode {
    /// Returns the exact wire error code string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Permissions => "e2ee_permissions",
            Self::IdentityLost => "e2ee_identity-lost",
            Self::Corrupt => "e2ee_corrupt",
            Self::Conflict => "e2ee_conflict",
            Self::Unavailable => "e2ee_unavailable",
            Self::IdentityBusyHyphen => "e2ee_identity-busy",
            Self::BindingConflict => "e2ee_binding_conflict",
            Self::IdentityBusy => "e2ee_identity_busy",
            Self::AccountUnavailable => "e2ee_account_unavailable",
            Self::DeviceRevoked => "e2ee_device_revoked",
            Self::MachineMismatch => "e2ee_machine_mismatch",
            Self::InvalidInput => "e2ee_invalid_input",
            Self::InvalidResponse => "e2ee_invalid_response",
            Self::PairingUnavailable => "e2ee_pairing_unavailable",
        }
    }
}

impl fmt::Display for LocalE2eeErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for LocalE2eeErrorCode {
    type Err = PortError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "e2ee_permissions" => Ok(Self::Permissions),
            "e2ee_identity-lost" => Ok(Self::IdentityLost),
            "e2ee_corrupt" => Ok(Self::Corrupt),
            "e2ee_conflict" => Ok(Self::Conflict),
            "e2ee_unavailable" => Ok(Self::Unavailable),
            "e2ee_identity-busy" => Ok(Self::IdentityBusyHyphen),
            "e2ee_binding_conflict" => Ok(Self::BindingConflict),
            "e2ee_identity_busy" => Ok(Self::IdentityBusy),
            "e2ee_account_unavailable" => Ok(Self::AccountUnavailable),
            "e2ee_device_revoked" => Ok(Self::DeviceRevoked),
            "e2ee_machine_mismatch" => Ok(Self::MachineMismatch),
            "e2ee_invalid_input" => Ok(Self::InvalidInput),
            "e2ee_invalid_response" => Ok(Self::InvalidResponse),
            "e2ee_pairing_unavailable" => Ok(Self::PairingUnavailable),
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unknown LocalE2eeErrorCode: {s}"),
            )),
        }
    }
}

/// Content-free local pairing error envelope (`{ ok: false, error: "..." }`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalE2eeFailureResponse {
    pub error: LocalE2eeErrorCode,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FailureResponseWire {
    ok: bool,
    error: LocalE2eeErrorCode,
}

impl Serialize for LocalE2eeFailureResponse {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        FailureResponseWire {
            ok: false,
            error: self.error,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eeFailureResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = FailureResponseWire::deserialize(deserializer)?;
        if wire.ok {
            return Err(serde::de::Error::custom(
                "failure response requires ok=false",
            ));
        }
        Ok(Self { error: wire.error })
    }
}

/// Normalize a configured deployment or ingress endpoint to a canonical HTTPS origin.
///
/// Mirrors `normalizeHttpsOrigin` in `packages/shared/src/e2ee-remote-pairing.ts`:
/// trims whitespace, requires `https:`, rejects userinfo credentials, and returns `origin`.
pub fn normalize_https_origin(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = match Url::parse(trimmed) {
        Ok(url) => url,
        Err(_) => return None,
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

/// Validates a canonical HTTPS root origin (`https://<host>[:<port>]`, no credentials, path, query, or hash).
pub fn validate_canonical_https_endpoint(raw: &str, field: &str) -> PortResult<String> {
    if raw != raw.trim() || raw.bytes().any(|b| b.is_ascii_control()) || raw.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be a non-empty canonical HTTPS origin"),
        ));
    }
    let parsed = Url::parse(raw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be a valid HTTPS origin"),
        )
    })?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str().is_none_or(str::is_empty)
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || raw.contains('?')
        || raw.contains('#')
        || raw.ends_with('/')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "{field} must be a canonical HTTPS origin with no path, query, hash, or credentials"
            ),
        ));
    }
    Ok(raw.to_string())
}

fn decode_lowercase_hex_bounded(
    raw: &str,
    min_bytes: usize,
    max_bytes: usize,
    field: &str,
) -> PortResult<Vec<u8>> {
    if !raw.len().is_multiple_of(2)
        || raw.len() < min_bytes * 2
        || raw.len() > max_bytes * 2
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be {min_bytes}..={max_bytes} bytes as lowercase hex"),
        ));
    }
    hex::decode(raw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} contains invalid lowercase hex"),
        )
    })
}

fn validate_machine_id_len(raw: &str) -> PortResult<()> {
    if raw.is_empty() || raw.len() > LOCAL_E2EE_MAX_MACHINE_ID_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "machineId must be 1..=256 UTF-8 bytes",
        ));
    }
    Ok(())
}

fn validate_ascii_identifier(raw: &str, field: &str) -> PortResult<()> {
    if raw.is_empty()
        || raw.len() > LOCAL_E2EE_MAX_IDENTIFIER_BYTES
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must match ^[A-Za-z0-9_-]{{1,128}}$"),
        ));
    }
    Ok(())
}

fn validate_bounded_identifier(raw: &str, field: &str) -> PortResult<()> {
    if raw.is_empty() || raw.len() > LOCAL_E2EE_MAX_IDENTIFIER_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 1..=128 characters"),
        ));
    }
    Ok(())
}

fn validate_uuid_v4_or_standard(raw: &str, field: &str) -> PortResult<()> {
    let bytes = raw.as_bytes();
    let valid_layout = bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(idx, b)| matches!(idx, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
        && matches!(bytes[14], b'1'..=b'8')
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B');
    if !valid_layout {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be a valid UUID"),
        ));
    }
    Ok(())
}

fn validate_checkpoint_pin(
    checkpoint_position: u64,
    checkpoint_hash: &[u8; 32],
    genesis_hash: &[u8; 32],
) -> PortResult<()> {
    if checkpoint_position > MAX_SAFE_INTEGER
        || !checkpoint_position.is_multiple_of(CHECKPOINT_INTERVAL)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "checkpointPosition must be a safe integer multiple of 129",
        ));
    }
    if checkpoint_position == 0 && checkpoint_hash != genesis_hash {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "checkpointHash must equal genesisHash when checkpointPosition is 0",
        ));
    }
    Ok(())
}

fn take_required_key(map: &mut Map<String, Value>, key: &str) -> PortResult<Value> {
    map.remove(key).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("missing required field '{key}'"),
        )
    })
}

fn take_required_str(map: &mut Map<String, Value>, key: &str) -> PortResult<String> {
    match take_required_key(map, key)? {
        Value::String(s) => Ok(s),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("field '{key}' must be a string"),
        )),
    }
}

fn take_required_nullable_str(
    map: &mut Map<String, Value>,
    key: &str,
) -> PortResult<Option<String>> {
    match take_required_key(map, key)? {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s)),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("field '{key}' must be a string or null"),
        )),
    }
}

fn reject_unknown_keys(map: &Map<String, Value>, ctx: &str) -> PortResult<()> {
    if !map.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unexpected unknown field(s) in {ctx}"),
        ));
    }
    Ok(())
}

/// Serde wire representation matching `MachineProtection` (`"os-keystore" | "file"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MachineKeyProtection {
    #[serde(rename = "os-keystore")]
    OsKeystore,
    #[serde(rename = "file")]
    File,
}

impl From<MachineKeyProtection> for MachineProtection {
    fn from(value: MachineKeyProtection) -> Self {
        match value {
            MachineKeyProtection::OsKeystore => Self::OsKeystore,
            MachineKeyProtection::File => Self::File,
        }
    }
}

impl From<MachineProtection> for MachineKeyProtection {
    fn from(value: MachineProtection) -> Self {
        match value {
            MachineProtection::OsKeystore => Self::OsKeystore,
            MachineProtection::File => Self::File,
        }
    }
}

/// Same-machine handoff `prepare` request (`version: 2`, `e2ee-local-pairing.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalE2eePrepareRequestV2 {
    pub machine_id: String,
    pub account_id: String,
    pub workspace_id: String,
    pub genesis_hash: [u8; 32],
    pub approver_device_id: [u8; 32],
    pub approver_signing_public_key: [u8; P384_PK_LEN],
    pub checkpoint_position: u64,
    pub checkpoint_hash: [u8; 32],
    pub membership_id: [u8; 16],
    pub pairing_session_id: [u8; 16],
}

impl LocalE2eePrepareRequestV2 {
    /// Validates all v2 prepare request pins and cryptographic public-key constraints.
    pub fn validate(&self) -> PortResult<()> {
        validate_machine_id_len(&self.machine_id)?;
        validate_ascii_identifier(&self.account_id, "accountId")?;
        validate_ascii_identifier(&self.workspace_id, "workspaceId")?;
        validate_p384_public_key(&self.approver_signing_public_key).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid approverSigningPublicKey: {err}"),
            )
        })?;
        validate_checkpoint_pin(
            self.checkpoint_position,
            &self.checkpoint_hash,
            &self.genesis_hash,
        )?;
        Ok(())
    }

    /// Converts this request into the formal `loro-e2ee-core` representation.
    pub fn to_core(&self) -> CoreLocalPrepareRequestV2 {
        CoreLocalPrepareRequestV2 {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            machine_id: self.machine_id.clone(),
            account_id: self.account_id.clone(),
            workspace_id: self.workspace_id.clone(),
            genesis_hash: self.genesis_hash,
            approver_device_id: self.approver_device_id,
            approver_signing_public_key: self.approver_signing_public_key,
            checkpoint_position: self.checkpoint_position,
            checkpoint_hash: self.checkpoint_hash,
            membership_id: self.membership_id,
            pairing_session_id: self.pairing_session_id,
        }
    }

    /// Converts from the formal `loro-e2ee-core` representation after validating invariants.
    pub fn from_core(core: &CoreLocalPrepareRequestV2) -> PortResult<Self> {
        core.validate().map_err(map_pairing_err)?;
        Ok(Self {
            machine_id: core.machine_id.clone(),
            account_id: core.account_id.clone(),
            workspace_id: core.workspace_id.clone(),
            genesis_hash: core.genesis_hash,
            approver_device_id: core.approver_device_id,
            approver_signing_public_key: core.approver_signing_public_key,
            checkpoint_position: core.checkpoint_position,
            checkpoint_hash: core.checkpoint_hash,
            membership_id: core.membership_id,
            pairing_session_id: core.pairing_session_id,
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalPrepareRequestV2Wire {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    machine_id: String,
    account_id: String,
    workspace_id: String,
    genesis_hash: String,
    approver_device_id: String,
    approver_signing_public_key: String,
    checkpoint_position: u64,
    checkpoint_hash: String,
    membership_id: String,
    pairing_session_id: String,
}

impl TryFrom<LocalPrepareRequestV2Wire> for LocalE2eePrepareRequestV2 {
    type Error = PortError;

    fn try_from(wire: LocalPrepareRequestV2Wire) -> Result<Self, Self::Error> {
        if wire.version != REMOTE_MACHINE_OFFER_V2_VERSION || wire.kind != "prepare" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "prepare request requires version=2, type='prepare'",
            ));
        }
        let req = Self {
            machine_id: wire.machine_id,
            account_id: wire.account_id,
            workspace_id: wire.workspace_id,
            genesis_hash: decode_hex_array(&wire.genesis_hash)?,
            approver_device_id: decode_hex_array(&wire.approver_device_id)?,
            approver_signing_public_key: decode_hex_array(&wire.approver_signing_public_key)?,
            checkpoint_position: wire.checkpoint_position,
            checkpoint_hash: decode_hex_array(&wire.checkpoint_hash)?,
            membership_id: decode_hex_array(&wire.membership_id)?,
            pairing_session_id: decode_hex_array(&wire.pairing_session_id)?,
        };
        req.validate()?;
        Ok(req)
    }
}

impl From<&LocalE2eePrepareRequestV2> for LocalPrepareRequestV2Wire {
    fn from(value: &LocalE2eePrepareRequestV2) -> Self {
        Self {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            kind: "prepare".to_string(),
            machine_id: value.machine_id.clone(),
            account_id: value.account_id.clone(),
            workspace_id: value.workspace_id.clone(),
            genesis_hash: hex::encode(value.genesis_hash),
            approver_device_id: hex::encode(value.approver_device_id),
            approver_signing_public_key: hex::encode(value.approver_signing_public_key),
            checkpoint_position: value.checkpoint_position,
            checkpoint_hash: hex::encode(value.checkpoint_hash),
            membership_id: hex::encode(value.membership_id),
            pairing_session_id: hex::encode(value.pairing_session_id),
        }
    }
}

impl Serialize for LocalE2eePrepareRequestV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        LocalPrepareRequestV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eePrepareRequestV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = LocalPrepareRequestV2Wire::deserialize(deserializer)?;
        Self::try_from(wire).map_err(serde_err)
    }
}

/// Same-machine handoff `activate` request (`version: 2`, `e2ee-local-pairing.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalE2eeActivateRequestV2 {
    pub machine_id: String,
    pub account_id: String,
    pub workspace_id: String,
    pub genesis_hash: [u8; 32],
    pub approver_device_id: [u8; 32],
    pub approver_signing_public_key: [u8; P384_PK_LEN],
    pub checkpoint_position: u64,
    pub checkpoint_hash: [u8; 32],
    pub pairing_session_id: [u8; 16],
    pub machine_device_id: [u8; 32],
}

impl LocalE2eeActivateRequestV2 {
    /// Validates all v2 activate request pins and cryptographic public-key constraints.
    pub fn validate(&self) -> PortResult<()> {
        validate_machine_id_len(&self.machine_id)?;
        validate_ascii_identifier(&self.account_id, "accountId")?;
        validate_ascii_identifier(&self.workspace_id, "workspaceId")?;
        validate_p384_public_key(&self.approver_signing_public_key).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid approverSigningPublicKey: {err}"),
            )
        })?;
        validate_checkpoint_pin(
            self.checkpoint_position,
            &self.checkpoint_hash,
            &self.genesis_hash,
        )?;
        Ok(())
    }

    /// Converts this request into the formal `loro-e2ee-core` representation.
    pub fn to_core(&self) -> CoreLocalActivateRequestV2 {
        CoreLocalActivateRequestV2 {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            machine_id: self.machine_id.clone(),
            account_id: self.account_id.clone(),
            workspace_id: self.workspace_id.clone(),
            genesis_hash: self.genesis_hash,
            approver_device_id: self.approver_device_id,
            approver_signing_public_key: self.approver_signing_public_key,
            checkpoint_position: self.checkpoint_position,
            checkpoint_hash: self.checkpoint_hash,
            pairing_session_id: self.pairing_session_id,
            machine_device_id: self.machine_device_id,
        }
    }

    /// Enforces §16.2 anchor equality between `prepare` and `activate`.
    pub fn verify_matches_prepared(
        &self,
        prepared: &LocalE2eePrepareRequestV2,
        expected_machine_device_id: &[u8; 32],
    ) -> PortResult<()> {
        verify_activate_matches_prepared(
            &prepared.to_core(),
            &self.to_core(),
            expected_machine_device_id,
        )
        .map_err(map_pairing_err)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalActivateRequestV2Wire {
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    machine_id: String,
    account_id: String,
    workspace_id: String,
    genesis_hash: String,
    approver_device_id: String,
    approver_signing_public_key: String,
    checkpoint_position: u64,
    checkpoint_hash: String,
    pairing_session_id: String,
    machine_device_id: String,
}

impl TryFrom<LocalActivateRequestV2Wire> for LocalE2eeActivateRequestV2 {
    type Error = PortError;

    fn try_from(wire: LocalActivateRequestV2Wire) -> Result<Self, Self::Error> {
        if wire.version != REMOTE_MACHINE_OFFER_V2_VERSION || wire.kind != "activate" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "activate request requires version=2, type='activate'",
            ));
        }
        let req = Self {
            machine_id: wire.machine_id,
            account_id: wire.account_id,
            workspace_id: wire.workspace_id,
            genesis_hash: decode_hex_array(&wire.genesis_hash)?,
            approver_device_id: decode_hex_array(&wire.approver_device_id)?,
            approver_signing_public_key: decode_hex_array(&wire.approver_signing_public_key)?,
            checkpoint_position: wire.checkpoint_position,
            checkpoint_hash: decode_hex_array(&wire.checkpoint_hash)?,
            pairing_session_id: decode_hex_array(&wire.pairing_session_id)?,
            machine_device_id: decode_hex_array(&wire.machine_device_id)?,
        };
        req.validate()?;
        Ok(req)
    }
}

impl From<&LocalE2eeActivateRequestV2> for LocalActivateRequestV2Wire {
    fn from(value: &LocalE2eeActivateRequestV2) -> Self {
        Self {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            kind: "activate".to_string(),
            machine_id: value.machine_id.clone(),
            account_id: value.account_id.clone(),
            workspace_id: value.workspace_id.clone(),
            genesis_hash: hex::encode(value.genesis_hash),
            approver_device_id: hex::encode(value.approver_device_id),
            approver_signing_public_key: hex::encode(value.approver_signing_public_key),
            checkpoint_position: value.checkpoint_position,
            checkpoint_hash: hex::encode(value.checkpoint_hash),
            pairing_session_id: hex::encode(value.pairing_session_id),
            machine_device_id: hex::encode(value.machine_device_id),
        }
    }
}

impl Serialize for LocalE2eeActivateRequestV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        LocalActivateRequestV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eeActivateRequestV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = LocalActivateRequestV2Wire::deserialize(deserializer)?;
        Self::try_from(wire).map_err(serde_err)
    }
}

/// Union of local pairing v2 socket requests (`prepare` | `activate`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalE2eePairingRequestV2 {
    Prepare(LocalE2eePrepareRequestV2),
    Activate(LocalE2eeActivateRequestV2),
}

/// Joining machine's public material from local prepare / relay `status.material` (`formats-v1 §16.2`).
#[derive(Clone, PartialEq, Eq)]
pub struct LocalE2eePrepareResponseV2 {
    pub machine_id: String,
    pub pairing_session_id: [u8; 16],
    pub device_id: [u8; 32],
    pub possession_evidence: Vec<u8>,
    pub credential_hash: [u8; 32],
    pub binding_signature: [u8; P384_SIG_LEN],
    pub protection: MachineKeyProtection,
}

impl fmt::Debug for LocalE2eePrepareResponseV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalE2eePrepareResponseV2")
            .field("machine_id", &self.machine_id)
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("device_id", &hex::encode(self.device_id))
            .field(
                "possession_evidence",
                &format!("[REDACTED; {} bytes]", self.possession_evidence.len()),
            )
            .field("credential_hash", &hex::encode(self.credential_hash))
            .field("binding_signature", &"[REDACTED]")
            .field("protection", &self.protection)
            .finish()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareResponseV2Wire {
    ok: bool,
    version: u8,
    #[serde(rename = "type")]
    kind: String,
    machine_id: String,
    pairing_session_id: String,
    device_id: String,
    possession_evidence_hex: String,
    credential_hash: String,
    binding_signature: String,
    protection: MachineKeyProtection,
}

impl TryFrom<PrepareResponseV2Wire> for LocalE2eePrepareResponseV2 {
    type Error = PortError;

    fn try_from(wire: PrepareResponseV2Wire) -> Result<Self, Self::Error> {
        if !wire.ok || wire.version != REMOTE_MACHINE_OFFER_V2_VERSION || wire.kind != "prepare" {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "prepare response requires ok=true, version=2, type='prepare'",
            ));
        }
        validate_machine_id_len(&wire.machine_id)?;
        let pairing_session_id = decode_hex_array(&wire.pairing_session_id)?;
        let device_id = decode_hex_array(&wire.device_id)?;
        let possession_evidence = decode_lowercase_hex_bounded(
            &wire.possession_evidence_hex,
            1,
            REMOTE_MACHINE_MAX_EVIDENCE_BYTES,
            "possessionEvidenceHex",
        )?;
        let credential_hash = decode_hex_array(&wire.credential_hash)?;
        let binding_signature = decode_hex_array(&wire.binding_signature)?;
        Ok(Self {
            machine_id: wire.machine_id,
            pairing_session_id,
            device_id,
            possession_evidence,
            credential_hash,
            binding_signature,
            protection: wire.protection,
        })
    }
}

impl From<&LocalE2eePrepareResponseV2> for PrepareResponseV2Wire {
    fn from(value: &LocalE2eePrepareResponseV2) -> Self {
        Self {
            ok: true,
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            kind: "prepare".to_string(),
            machine_id: value.machine_id.clone(),
            pairing_session_id: hex::encode(value.pairing_session_id),
            device_id: hex::encode(value.device_id),
            possession_evidence_hex: hex::encode(&value.possession_evidence),
            credential_hash: hex::encode(value.credential_hash),
            binding_signature: hex::encode(value.binding_signature),
            protection: value.protection,
        }
    }
}

impl Serialize for LocalE2eePrepareResponseV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        validate_machine_id_len(&self.machine_id).map_err(serde::ser::Error::custom)?;
        if self.possession_evidence.is_empty()
            || self.possession_evidence.len() > REMOTE_MACHINE_MAX_EVIDENCE_BYTES
        {
            return Err(serde::ser::Error::custom(
                "possessionEvidence must be 1..=16384 bytes",
            ));
        }
        PrepareResponseV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eePrepareResponseV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = PrepareResponseV2Wire::deserialize(deserializer)?;
        Self::try_from(wire).map_err(serde_err)
    }
}

impl LocalE2eePrepareResponseV2 {
    /// Generates signed `possess/v3` CBOR evidence and P-384 `bindingSignature` for a machine
    /// pairing prepare response using OS CSPRNG entropy (`getrandom`).
    #[allow(clippy::too_many_arguments)]
    pub fn build_signed(
        machine_id: String,
        genesis: [u8; 32],
        membership_id: [u8; 16],
        pairing_session_id: [u8; 16],
        key_bundle: KeyBundle,
        credential_hash: [u8; 32],
        protection: MachineKeyProtection,
        seed: &SignatureSeed,
        profile: &ProtocolProfile,
    ) -> PortResult<Self> {
        let mut composite_rnd = Zeroizing::new([0u8; RND_LEN]);
        getrandom::fill(composite_rnd.as_mut()).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("CSPRNG failed while generating machine evidence: {err}"),
            )
        })?;
        Self::build_signed_with_rnd(
            machine_id,
            genesis,
            membership_id,
            pairing_session_id,
            key_bundle,
            credential_hash,
            protection,
            seed,
            profile,
            &composite_rnd,
        )
    }

    /// Deterministic variant of [`Self::build_signed`] using caller-supplied `composite_rnd`.
    #[allow(clippy::too_many_arguments)]
    pub fn build_signed_with_rnd(
        machine_id: String,
        genesis: [u8; 32],
        membership_id: [u8; 16],
        pairing_session_id: [u8; 16],
        key_bundle: KeyBundle,
        credential_hash: [u8; 32],
        protection: MachineKeyProtection,
        seed: &SignatureSeed,
        profile: &ProtocolProfile,
        composite_rnd: &[u8; RND_LEN],
    ) -> PortResult<Self> {
        validate_machine_id_len(&machine_id)?;
        key_bundle.validate().map_err(map_pairing_err)?;
        let device_id = key_bundle.device_id(profile);
        let (possession_evidence, _) = encode_machine_possession_evidence_with_rnd(
            genesis,
            membership_id,
            key_bundle,
            machine_id.clone(),
            seed,
            profile,
            composite_rnd,
        )?;
        let binding = DeviceCredentialBinding {
            genesis,
            pairing_session_id,
            device_id,
            credential_hash,
        };
        let binding_signature =
            sign_device_credential_binding(&binding, seed, profile).map_err(map_pairing_err)?;
        Ok(Self {
            machine_id,
            pairing_session_id,
            device_id,
            possession_evidence,
            credential_hash,
            binding_signature,
            protection,
        })
    }

    /// Verifies `possession_evidence` CBOR structure and signatures using `loro-e2ee-core`,
    /// binding `machineId` and derived `deviceId` (`formats-v1 §16.2`).
    pub fn verify_possession_evidence(&self, profile: &ProtocolProfile) -> PortResult<()> {
        let core = loro_e2ee_core::protocol::pairing::LocalPrepareResponseV2 {
            ok: true,
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            machine_id: self.machine_id.clone(),
            pairing_session_id: self.pairing_session_id,
            device_id: self.device_id,
            possession_evidence: self.possession_evidence.clone(),
            credential_hash: self.credential_hash,
            binding_signature: self.binding_signature,
            protection: self.protection.into(),
        };
        core.validate(profile).map_err(map_pairing_err)
    }

    /// Verifies `binding_signature` against the joining machine's P-384 signing key and `genesis`
    /// using `loro_e2ee_core::protocol::pairing::verify_device_credential_binding`.
    pub fn verify_binding_signature(
        &self,
        genesis: [u8; 32],
        machine_signing_public_key: &[u8],
    ) -> PortResult<()> {
        let binding = DeviceCredentialBinding {
            genesis,
            pairing_session_id: self.pairing_session_id,
            device_id: self.device_id,
            credential_hash: self.credential_hash,
        };
        verify_device_credential_binding(
            &binding,
            machine_signing_public_key,
            &self.binding_signature,
        )
        .map_err(map_pairing_err)
    }
}

/// Encodes canonical CBOR `possess/v3` machine admission evidence using OS CSPRNG entropy.
pub fn encode_machine_possession_evidence(
    genesis: [u8; 32],
    target_membership_id: [u8; 16],
    key_bundle: KeyBundle,
    machine_id: String,
    seed: &SignatureSeed,
    profile: &ProtocolProfile,
) -> PortResult<(Vec<u8>, [u8; 32])> {
    let mut composite_rnd = Zeroizing::new([0u8; RND_LEN]);
    getrandom::fill(composite_rnd.as_mut()).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("CSPRNG failed while encoding possession evidence: {err}"),
        )
    })?;
    encode_machine_possession_evidence_with_rnd(
        genesis,
        target_membership_id,
        key_bundle,
        machine_id,
        seed,
        profile,
        &composite_rnd,
    )
}

/// Encodes canonical CBOR `possess/v3` machine admission evidence with explicit `composite_rnd`.
pub fn encode_machine_possession_evidence_with_rnd(
    genesis: [u8; 32],
    target_membership_id: [u8; 16],
    key_bundle: KeyBundle,
    machine_id: String,
    seed: &SignatureSeed,
    profile: &ProtocolProfile,
    composite_rnd: &[u8; RND_LEN],
) -> PortResult<(Vec<u8>, [u8; 32])> {
    validate_machine_id_len(&machine_id)?;
    let fields = DeviceEvidenceFields {
        genesis,
        target_membership_id,
        kind: AdmissionDeviceKind::Machine,
        key_bundle,
        machine_id: Some(machine_id),
    };
    let (evidence, digest) =
        encode_device_evidence(&fields, seed, profile, composite_rnd).map_err(map_pairing_err)?;
    if evidence.is_empty() || evidence.len() > REMOTE_MACHINE_MAX_EVIDENCE_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encoded possession evidence exceeds 16 KiB limit",
        ));
    }
    Ok((evidence, digest))
}

/// Exact same-user receipt indicating an unpublished prepare generation was superseded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalE2eePrepareSupersededResponse {
    pub machine_id: String,
    pub pairing_session_id: [u8; 16],
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareSupersededWire {
    ok: bool,
    #[serde(rename = "type")]
    kind: String,
    machine_id: String,
    pairing_session_id: String,
}

impl Serialize for LocalE2eePrepareSupersededResponse {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        validate_machine_id_len(&self.machine_id).map_err(serde::ser::Error::custom)?;
        PrepareSupersededWire {
            ok: true,
            kind: "prepare-superseded".to_string(),
            machine_id: self.machine_id.clone(),
            pairing_session_id: hex::encode(self.pairing_session_id),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eePrepareSupersededResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = PrepareSupersededWire::deserialize(deserializer)?;
        if !wire.ok || wire.kind != "prepare-superseded" {
            return Err(serde::de::Error::custom(
                "prepare-superseded response requires ok=true, type='prepare-superseded'",
            ));
        }
        validate_machine_id_len(&wire.machine_id).map_err(serde_err)?;
        let pairing_session_id = decode_hex_array(&wire.pairing_session_id).map_err(serde_err)?;
        Ok(Self {
            machine_id: wire.machine_id,
            pairing_session_id,
        })
    }
}

/// Reply returned by `/e2ee/pairing` for `prepare` requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalE2eePrepareReplyV2 {
    Prepare(LocalE2eePrepareResponseV2),
    Superseded(LocalE2eePrepareSupersededResponse),
}

/// Reply returned by `/e2ee/pairing` for `activate` requests (`{ ok: true, type: "activate" }`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LocalE2eeActivateResponse;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ActivateResponseWire {
    ok: bool,
    #[serde(rename = "type")]
    kind: String,
}

impl Serialize for LocalE2eeActivateResponse {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        ActivateResponseWire {
            ok: true,
            kind: "activate".to_string(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eeActivateResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = ActivateResponseWire::deserialize(deserializer)?;
        if !wire.ok || wire.kind != "activate" {
            return Err(serde::de::Error::custom(
                "activate response requires ok=true, type='activate'",
            ));
        }
        Ok(Self)
    }
}

/// Request sent to `LOCAL_E2EE_RESET_PATH` (`/e2ee/reset-identity`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalE2eeResetRequest {
    pub machine_id: String,
    pub account_id: String,
    pub workspace_id: String,
    pub reset_id: String,
}

impl LocalE2eeResetRequest {
    /// Validates `machineId`, `accountId`, `workspaceId`, and UUID `resetId`.
    pub fn validate(&self) -> PortResult<()> {
        validate_bounded_identifier(&self.machine_id, "machineId")?;
        validate_bounded_identifier(&self.account_id, "accountId")?;
        validate_ascii_identifier(&self.workspace_id, "workspaceId")?;
        validate_uuid_v4_or_standard(&self.reset_id, "resetId")?;
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalResetRequestWire {
    machine_id: String,
    account_id: String,
    workspace_id: String,
    reset_id: String,
}

impl Serialize for LocalE2eeResetRequest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        LocalResetRequestWire {
            machine_id: self.machine_id.clone(),
            account_id: self.account_id.clone(),
            workspace_id: self.workspace_id.clone(),
            reset_id: self.reset_id.clone(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eeResetRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = LocalResetRequestWire::deserialize(deserializer)?;
        let req = Self {
            machine_id: wire.machine_id,
            account_id: wire.account_id,
            workspace_id: wire.workspace_id,
            reset_id: wire.reset_id,
        };
        req.validate().map_err(serde_err)?;
        Ok(req)
    }
}

/// Response returned by `LOCAL_E2EE_RESET_PATH` (`/e2ee/reset-identity`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalE2eeResetResponse {
    pub reset_id: String,
    pub archive: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalResetResponseWire {
    ok: bool,
    reset_id: String,
    archive: Option<String>,
}

impl Serialize for LocalE2eeResetResponse {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        validate_uuid_v4_or_standard(&self.reset_id, "resetId")
            .map_err(serde::ser::Error::custom)?;
        LocalResetResponseWire {
            ok: true,
            reset_id: self.reset_id.clone(),
            archive: self.archive.clone(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for LocalE2eeResetResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = LocalResetResponseWire::deserialize(deserializer)?;
        if !wire.ok {
            return Err(serde::de::Error::custom("reset response requires ok=true"));
        }
        validate_uuid_v4_or_standard(&wire.reset_id, "resetId").map_err(serde_err)?;
        Ok(Self {
            reset_id: wire.reset_id,
            archive: wire.archive,
        })
    }
}

/// Relay status values for `RemoteMachineStatusV2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteMachinePairingState {
    Pending,
    Claimed,
    Admitting,
    Admitted,
    Conflict,
    Cancelled,
    Expired,
    Ready,
}

/// Optional coarse location reported by the relay in `RemoteMachineStatusV2`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RemoteMachineLocation {
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    pub city: Option<String>,
}

impl RemoteMachineLocation {
    fn validate(&self) -> PortResult<()> {
        for (name, val) in [
            ("country", &self.country),
            ("region", &self.region),
            ("city", &self.city),
        ] {
            if let Some(s) = val
                && s.encode_utf16().count() > MAX_LOCATION_FIELD_UTF16
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("location.{name} exceeds {MAX_LOCATION_FIELD_UTF16} characters"),
                ));
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for RemoteMachineLocation {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("location must be a JSON object")),
        };
        let country = take_required_nullable_str(&mut obj, "country").map_err(serde_err)?;
        let region = match obj.remove("region") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s),
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "location.region must be a string or null",
                ));
            }
        };
        let city = take_required_nullable_str(&mut obj, "city").map_err(serde_err)?;
        reject_unknown_keys(&obj, "location").map_err(serde_err)?;
        let loc = Self {
            country,
            region,
            city,
        };
        loc.validate().map_err(serde_err)?;
        Ok(loc)
    }
}

/// Signed v2 remote machine pairing offer (`formats-v1 §16.1`, `version: 2`).
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteMachineOfferV2 {
    pub account_id: String,
    pub workspace_id: String,
    pub genesis_hash: [u8; 32],
    pub membership_id: [u8; 16],
    pub approver_device_id: [u8; 32],
    pub approver_signing_public_key: [u8; P384_PK_LEN],
    pub checkpoint_position: u64,
    pub checkpoint_hash: [u8; 32],
    pub pairing_session_id: [u8; 16],
    pub deployment_url: String,
    pub ingress_url: String,
    pub expires_at: u64,
    pub token: [u8; 32],
    pub signature: [u8; P384_SIG_LEN],
}

impl fmt::Debug for RemoteMachineOfferV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteMachineOfferV2")
            .field("account_id", &self.account_id)
            .field("workspace_id", &self.workspace_id)
            .field("genesis_hash", &hex::encode(self.genesis_hash))
            .field("membership_id", &hex::encode(self.membership_id))
            .field("approver_device_id", &hex::encode(self.approver_device_id))
            .field("checkpoint_position", &self.checkpoint_position)
            .field("checkpoint_hash", &hex::encode(self.checkpoint_hash))
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("deployment_url", &self.deployment_url)
            .field("ingress_url", &self.ingress_url)
            .field("expires_at", &self.expires_at)
            .field("token", &"[REDACTED]")
            .field("signature", &"[REDACTED]")
            .finish()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteMachineOfferV2Wire {
    version: u8,
    account_id: String,
    workspace_id: String,
    genesis_hash: String,
    membership_id: String,
    approver_device_id: String,
    approver_signing_public_key: String,
    checkpoint_position: u64,
    checkpoint_hash: String,
    pairing_session_id: String,
    deployment_url: String,
    ingress_url: String,
    expires_at: u64,
    token: String,
    signature: String,
}

impl TryFrom<RemoteMachineOfferV2Wire> for RemoteMachineOfferV2 {
    type Error = PortError;

    fn try_from(wire: RemoteMachineOfferV2Wire) -> Result<Self, Self::Error> {
        let offer = Self {
            account_id: wire.account_id,
            workspace_id: wire.workspace_id,
            genesis_hash: decode_hex_array(&wire.genesis_hash)?,
            membership_id: decode_hex_array(&wire.membership_id)?,
            approver_device_id: decode_hex_array(&wire.approver_device_id)?,
            approver_signing_public_key: decode_hex_array(&wire.approver_signing_public_key)?,
            checkpoint_position: wire.checkpoint_position,
            checkpoint_hash: decode_hex_array(&wire.checkpoint_hash)?,
            pairing_session_id: decode_hex_array(&wire.pairing_session_id)?,
            deployment_url: validate_canonical_https_endpoint(
                &wire.deployment_url,
                "deploymentUrl",
            )?,
            ingress_url: validate_canonical_https_endpoint(&wire.ingress_url, "ingressUrl")?,
            expires_at: wire.expires_at,
            token: decode_hex_array(&wire.token)?,
            signature: decode_hex_array(&wire.signature)?,
        };
        if wire.version != REMOTE_MACHINE_OFFER_V2_VERSION {
            return Err(map_pairing_err(PairingError::UnsupportedVersion));
        }
        offer.to_core().offer.validate().map_err(map_pairing_err)?;
        Ok(offer)
    }
}

impl From<&RemoteMachineOfferV2> for RemoteMachineOfferV2Wire {
    fn from(value: &RemoteMachineOfferV2) -> Self {
        Self {
            version: REMOTE_MACHINE_OFFER_V2_VERSION,
            account_id: value.account_id.clone(),
            workspace_id: value.workspace_id.clone(),
            genesis_hash: hex::encode(value.genesis_hash),
            membership_id: hex::encode(value.membership_id),
            approver_device_id: hex::encode(value.approver_device_id),
            approver_signing_public_key: hex::encode(value.approver_signing_public_key),
            checkpoint_position: value.checkpoint_position,
            checkpoint_hash: hex::encode(value.checkpoint_hash),
            pairing_session_id: hex::encode(value.pairing_session_id),
            deployment_url: value.deployment_url.clone(),
            ingress_url: value.ingress_url.clone(),
            expires_at: value.expires_at,
            token: hex::encode(value.token),
            signature: hex::encode(value.signature),
        }
    }
}

impl Serialize for RemoteMachineOfferV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        RemoteMachineOfferV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for RemoteMachineOfferV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = RemoteMachineOfferV2Wire::deserialize(deserializer)?;
        Self::try_from(wire).map_err(serde_err)
    }
}

/// Machine-side binding and freshness expectations verified before accepting an offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoteMachineOfferContext<'a> {
    pub expected_account_id: Option<&'a str>,
    pub expected_workspace_id: Option<&'a str>,
    pub pinned_genesis_hash: Option<[u8; 32]>,
    pub now_epoch_ms: u64,
}

impl RemoteMachineOfferV2 {
    /// Signs an unsigned remote machine offer v2 with the approving personal device's P-384 seed.
    pub fn sign(
        unsigned: UnsignedRemoteMachineOfferV2,
        seed: &SignatureSeed,
        profile: &ProtocolProfile,
    ) -> PortResult<Self> {
        let signed =
            sign_remote_machine_offer_v2(unsigned, seed, profile).map_err(map_pairing_err)?;
        Ok(Self::from_core(signed))
    }

    /// Converts from the formal `loro-e2ee-core` representation.
    #[must_use]
    pub fn from_core(core: CoreRemoteMachineOfferV2) -> Self {
        Self {
            account_id: core.offer.account_id,
            workspace_id: core.offer.workspace_id,
            genesis_hash: core.offer.genesis_hash,
            membership_id: core.offer.membership_id,
            approver_device_id: core.offer.approver_device_id,
            approver_signing_public_key: core.offer.approver_signing_public_key,
            checkpoint_position: core.offer.checkpoint_position,
            checkpoint_hash: core.offer.checkpoint_hash,
            pairing_session_id: core.offer.pairing_session_id,
            deployment_url: core.offer.deployment_url,
            ingress_url: core.offer.ingress_url,
            expires_at: core.offer.expires_at,
            token: core.offer.token,
            signature: core.signature,
        }
    }

    /// Converts this offer into the formal `loro-e2ee-core` representation.
    pub fn to_core(&self) -> CoreRemoteMachineOfferV2 {
        CoreRemoteMachineOfferV2 {
            offer: UnsignedRemoteMachineOfferV2 {
                version: REMOTE_MACHINE_OFFER_V2_VERSION,
                account_id: self.account_id.clone(),
                workspace_id: self.workspace_id.clone(),
                genesis_hash: self.genesis_hash,
                membership_id: self.membership_id,
                approver_device_id: self.approver_device_id,
                approver_signing_public_key: self.approver_signing_public_key,
                checkpoint_position: self.checkpoint_position,
                checkpoint_hash: self.checkpoint_hash,
                pairing_session_id: self.pairing_session_id,
                deployment_url: self.deployment_url.clone(),
                ingress_url: self.ingress_url.clone(),
                expires_at: self.expires_at,
                token: self.token,
            },
            signature: self.signature,
        }
    }

    /// Ordered UTF-8 JSON encoding signed after `lody-e2ee/machine-offer/v2\0`.
    pub fn signing_payload_bytes(&self) -> PortResult<Vec<u8>> {
        self.to_core()
            .offer
            .signing_payload_bytes()
            .map_err(map_pairing_err)
    }

    /// Parses and cryptographically verifies a `RemoteMachineOfferV2` JSON value using `loro-e2ee-core`.
    pub fn verify_from_json_value(value: Value) -> PortResult<Self> {
        let offer: Self = serde_json::from_value(value).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "malformed remote machine offer v2 payload",
            )
        })?;
        offer.verify_signature()?;
        Ok(offer)
    }

    /// Verifies structure, SEC1 P-384 key validity, and strict low-S ECDSA signature via `loro-e2ee-core`.
    pub fn verify_signature(&self) -> PortResult<()> {
        verify_remote_machine_offer_v2(&self.to_core()).map_err(map_pairing_err)
    }

    /// Returns true once `now_epoch_ms` has reached or passed `expires_at`.
    pub const fn is_expired_at(&self, now_epoch_ms: u64) -> bool {
        now_epoch_ms >= self.expires_at
    }

    /// Verifies signature, expiry, account/workspace bindings, and optional local genesis pin.
    pub fn verify_for_context(&self, ctx: &RemoteMachineOfferContext<'_>) -> PortResult<()> {
        self.verify_signature()?;
        if self.is_expired_at(ctx.now_epoch_ms) {
            return Err(PortError::new(
                PortErrorKind::Timeout,
                "remote machine pairing offer has expired",
            ));
        }
        if let Some(expected_account) = ctx.expected_account_id
            && self.account_id != expected_account
        {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "remote machine pairing offer account mismatch",
            ));
        }
        if let Some(expected_workspace) = ctx.expected_workspace_id
            && self.workspace_id != expected_workspace
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "remote machine pairing offer workspace mismatch",
            ));
        }
        if let Some(pinned_genesis) = ctx.pinned_genesis_hash
            && self.genesis_hash != pinned_genesis
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "remote machine pairing offer contradicts locally pinned genesis",
            ));
        }
        Ok(())
    }

    /// Computes the display-only confirmation summary matching TS `remoteMachineSummaryV2`.
    pub fn summary(&self, material: &LocalE2eePrepareResponseV2) -> PortResult<String> {
        remote_machine_summary_v2(self, material)
    }
}

/// CLI `--offer` payload combining a verified `RemoteMachineOfferV2` and optional out-of-band `claimSecret`.
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteMachineCommandV2 {
    pub offer: RemoteMachineOfferV2,
    pub claim_secret: Option<[u8; 32]>,
}

impl fmt::Debug for RemoteMachineCommandV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteMachineCommandV2")
            .field("offer", &self.offer)
            .field(
                "claim_secret",
                &self.claim_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl RemoteMachineCommandV2 {
    /// Decodes an unpadded base64url `--offer` token and verifies its signature and `claimSecret`.
    pub fn decode_payload(encoded: &str) -> PortResult<Self> {
        let raw = decode_base64url_unpadded(encoded, "remote machine offer payload")?;
        let value: Value = serde_json::from_slice(&raw).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "remote machine offer payload is not valid JSON",
            )
        })?;
        Self::verify_from_json_value(value)
    }

    /// Verifies a parsed JSON command matching TS `verifyRemoteMachineCommandV2`.
    pub fn verify_from_json_value(value: Value) -> PortResult<Self> {
        let mut obj = match value {
            Value::Object(map) => map,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "remote machine command payload must be a JSON object",
                ));
            }
        };
        let claim_secret = match obj.remove("claimSecret") {
            None => None,
            Some(Value::String(hex_str)) => Some(decode_hex_array(&hex_str)?),
            Some(_) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "claimSecret must be 64 lowercase hex characters when present",
                ));
            }
        };
        let offer = RemoteMachineOfferV2::verify_from_json_value(Value::Object(obj))?;
        Ok(Self {
            offer,
            claim_secret,
        })
    }

    /// Encodes this command into canonical unpadded base64url matching `encodeRemoteMachineCommandPayload`.
    pub fn encode_payload(&self) -> PortResult<String> {
        let mut value = serde_json::to_value(&self.offer).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "failed to encode remote machine offer",
            )
        })?;
        if let Some(secret) = &self.claim_secret
            && let Some(obj) = value.as_object_mut()
        {
            let secret_hex = Zeroizing::new(hex::encode(secret));
            obj.insert(
                "claimSecret".to_string(),
                Value::String(secret_hex.as_str().to_string()),
            );
        }
        let bytes = Zeroizing::new(serde_json::to_vec(&value).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "failed to serialize remote machine command payload",
            )
        })?);
        Ok(URL_SAFE_NO_PAD.encode(&*bytes))
    }
}

/// Relay status payload v2 matching TS `RemoteMachineStatusV2Schema`.
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteMachineStatusV2 {
    pub pairing_session_id: [u8; 16],
    pub status: RemoteMachinePairingState,
    pub expires_at: u64,
    pub material: Option<LocalE2eePrepareResponseV2>,
    pub no_admission_reserved: Option<bool>,
    pub location: Option<RemoteMachineLocation>,
    pub claim_mac: Option<[u8; 32]>,
}

impl fmt::Debug for RemoteMachineStatusV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RemoteMachineStatusV2")
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("status", &self.status)
            .field("expires_at", &self.expires_at)
            .field("material", &self.material)
            .field("no_admission_reserved", &self.no_admission_reserved)
            .field("location", &self.location)
            .field("claim_mac", &self.claim_mac.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMachineStatusV2Wire {
    pairing_session_id: String,
    status: RemoteMachinePairingState,
    expires_at: u64,
    material: Option<LocalE2eePrepareResponseV2>,
    #[serde(skip_serializing_if = "Option::is_none")]
    no_admission_reserved: Option<bool>,
    location: Option<RemoteMachineLocation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    claim_mac: Option<String>,
}

impl From<&RemoteMachineStatusV2> for RemoteMachineStatusV2Wire {
    fn from(value: &RemoteMachineStatusV2) -> Self {
        Self {
            pairing_session_id: hex::encode(value.pairing_session_id),
            status: value.status,
            expires_at: value.expires_at,
            material: value.material.clone(),
            no_admission_reserved: value.no_admission_reserved,
            location: value.location.clone(),
            claim_mac: value.claim_mac.map(hex::encode),
        }
    }
}

impl Serialize for RemoteMachineStatusV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        RemoteMachineStatusV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for RemoteMachineStatusV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "remote machine status must be a JSON object",
                ));
            }
        };

        let psid_raw = take_required_str(&mut obj, "pairingSessionId").map_err(serde_err)?;
        let pairing_session_id = decode_hex_array(&psid_raw).map_err(serde_err)?;

        let status_val = take_required_key(&mut obj, "status").map_err(serde_err)?;
        let status: RemoteMachinePairingState =
            serde_json::from_value(status_val).map_err(serde::de::Error::custom)?;

        let expires_val = take_required_key(&mut obj, "expiresAt").map_err(serde_err)?;
        let expires_at = expires_val
            .as_u64()
            .filter(|&ts| ts > 0 && ts <= MAX_SAFE_INTEGER)
            .ok_or_else(|| {
                serde::de::Error::custom(
                    "expiresAt must be a positive safe integer millisecond timestamp",
                )
            })?;

        let material = match take_required_key(&mut obj, "material").map_err(serde_err)? {
            Value::Null => None,
            val => Some(serde_json::from_value(val).map_err(serde::de::Error::custom)?),
        };

        let no_admission_reserved = match obj.remove("noAdmissionReserved") {
            None => None,
            Some(Value::Bool(flag)) => Some(flag),
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "noAdmissionReserved must be a boolean when present",
                ));
            }
        };

        let location = match take_required_key(&mut obj, "location").map_err(serde_err)? {
            Value::Null => None,
            val => Some(serde_json::from_value(val).map_err(serde::de::Error::custom)?),
        };

        let claim_mac = match obj.remove("claimMac") {
            None | Some(Value::Null) => None,
            Some(Value::String(hex_str)) => Some(decode_hex_array(&hex_str).map_err(serde_err)?),
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "claimMac must be 64 lowercase hex characters or null",
                ));
            }
        };

        // Optional `reported` display object returned when `includeDetails: true` is sent.
        if let Some(reported) = obj.remove("reported")
            && !reported.is_null()
        {
            let Value::Object(mut rep_obj) = reported else {
                return Err(serde::de::Error::custom(
                    "reported must be a JSON object or null",
                ));
            };
            let _hostname =
                take_required_nullable_str(&mut rep_obj, "hostname").map_err(serde_err)?;
            let _os = take_required_nullable_str(&mut rep_obj, "os").map_err(serde_err)?;
            reject_unknown_keys(&rep_obj, "reported").map_err(serde_err)?;
        }

        reject_unknown_keys(&obj, "RemoteMachineStatusV2").map_err(serde_err)?;

        Ok(Self {
            pairing_session_id,
            status,
            expires_at,
            material,
            no_admission_reserved,
            location,
            claim_mac,
        })
    }
}

impl RemoteMachineStatusV2 {
    /// Verifies `status.claim_mac` against `status.material` and the out-of-band `claim_secret`.
    pub fn verify_claim_mac(
        &self,
        claim_secret: &[u8; 32],
        genesis_hash: &[u8; 32],
    ) -> PortResult<()> {
        let (Some(material), Some(mac)) = (&self.material, &self.claim_mac) else {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "remote machine status is missing material or claimMac",
            ));
        };
        if verify_remote_machine_claim_mac_v1(
            claim_secret,
            &self.pairing_session_id,
            genesis_hash,
            material,
            mac,
        )? {
            Ok(())
        } else {
            Err(PortError::new(
                PortErrorKind::Unauthorized,
                "remote machine claimMac verification failed",
            ))
        }
    }
}

fn new_claim_mac(
    claim_secret: &[u8; 32],
    pairing_session_id: &[u8; 16],
    genesis_hash: &[u8; 32],
    material: &LocalE2eePrepareResponseV2,
) -> PortResult<Hmac<Sha256>> {
    let mat_session_hex = hex::encode(material.pairing_session_id);
    let mat_device_hex = hex::encode(material.device_id);
    let mat_evidence_hex = hex::encode(&material.possession_evidence);
    let mat_cred_hex = hex::encode(material.credential_hash);
    let mat_sig_hex = hex::encode(material.binding_signature);
    let mat_protection = MachineProtection::from(material.protection);
    let material_json = serde_json::to_vec(&(
        REMOTE_MACHINE_OFFER_V2_VERSION,
        &mat_session_hex,
        &material.machine_id,
        &mat_device_hex,
        &mat_evidence_hex,
        &mat_cred_hex,
        &mat_sig_hex,
        mat_protection.as_str(),
    ))
    .map_err(|_| {
        PortError::new(
            PortErrorKind::Internal,
            "failed to serialize machine material digest payload",
        )
    })?;
    let material_digest_hex = hex::encode(Sha256::digest(&material_json));
    let psid_hex = hex::encode(pairing_session_id);
    let genesis_hex = hex::encode(genesis_hash);
    let mac_input = format!(
        "{REMOTE_MACHINE_CLAIM_MAC_V1_DOMAIN}{psid_hex}\0{genesis_hex}\0{material_digest_hex}"
    );
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(claim_secret)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid claimSecret length"))?;
    mac.update(mac_input.as_bytes());
    Ok(mac)
}

/// Computes `remoteMachineClaimMacV1` binding staged `material` to `(pairingSessionId, genesisHash)` via `claimSecret`.
pub fn remote_machine_claim_mac_v1(
    claim_secret: &[u8; 32],
    pairing_session_id: &[u8; 16],
    genesis_hash: &[u8; 32],
    material: &LocalE2eePrepareResponseV2,
) -> PortResult<[u8; 32]> {
    let mac = new_claim_mac(claim_secret, pairing_session_id, genesis_hash, material)?;
    Ok(mac.finalize().into_bytes().into())
}

/// Verifies a `remoteMachineClaimMacV1` tag in constant time using `hmac 0.13` (`Mac::verify_slice`).
pub fn verify_remote_machine_claim_mac_v1(
    claim_secret: &[u8; 32],
    pairing_session_id: &[u8; 16],
    genesis_hash: &[u8; 32],
    material: &LocalE2eePrepareResponseV2,
    claim_mac: &[u8; 32],
) -> PortResult<bool> {
    let mac = new_claim_mac(claim_secret, pairing_session_id, genesis_hash, material)?;
    Ok(mac.verify_slice(claim_mac).is_ok())
}

/// Computes the 64-hex / 8-group confirmation summary matching TS `remoteMachineSummaryV2`,
/// delegating directly to `loro_e2ee_core::protocol::pairing::compute_machine_summary_v2`.
pub fn remote_machine_summary_v2(
    offer: &RemoteMachineOfferV2,
    material: &LocalE2eePrepareResponseV2,
) -> PortResult<String> {
    let summary = compute_machine_summary_v2(&MachineSummaryInputV2 {
        account_id: offer.account_id.clone(),
        workspace_id: offer.workspace_id.clone(),
        genesis_hash: offer.genesis_hash,
        membership_id: offer.membership_id,
        approver_device_id: offer.approver_device_id,
        pairing_session_id: offer.pairing_session_id,
        machine_id: material.machine_id.clone(),
        device_id: material.device_id,
        possession_evidence: material.possession_evidence.clone(),
        credential_hash: material.credential_hash,
        binding_signature: material.binding_signature,
        protection: material.protection.into(),
    })
    .map_err(map_pairing_err)?;
    Ok(summary.formatted)
}

/// Signed machine bootstrap record v2 JSON adapter (`formats-v1 §15`) backed by `loro-e2ee-core`.
#[derive(Clone, PartialEq, Eq)]
pub struct MachineBootstrapV2 {
    pub data: UnsignedMachineBootstrapV2,
    pub signature: [u8; P384_SIG_LEN],
}

/// Backwards-compatible alias for [`MachineBootstrapV2`].
pub type MachineBootstrapV2Envelope = MachineBootstrapV2;

impl fmt::Debug for MachineBootstrapV2 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineBootstrapV2")
            .field("data", &self.data)
            .field("signature", &"[REDACTED]")
            .finish()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineBootstrapV2Wire {
    account_id: String,
    workspace_id: String,
    genesis_hash: String,
    device_id: String,
    machine_id: String,
    deployment_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ingress_url: Option<String>,
    signature: String,
}

impl From<&MachineBootstrapV2> for MachineBootstrapV2Wire {
    fn from(value: &MachineBootstrapV2) -> Self {
        Self {
            account_id: value.data.account_id.clone(),
            workspace_id: value.data.workspace_id.clone(),
            genesis_hash: hex::encode(value.data.genesis_hash),
            device_id: hex::encode(value.data.device_id),
            machine_id: value.data.machine_id.clone(),
            deployment_url: value.data.deployment_url.clone(),
            ingress_url: value.data.ingress_url.clone(),
            signature: hex::encode(value.signature),
        }
    }
}

impl Serialize for MachineBootstrapV2 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        MachineBootstrapV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for MachineBootstrapV2 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "machine bootstrap record must be a JSON object",
                ));
            }
        };
        let account_id = take_required_str(&mut obj, "accountId").map_err(serde_err)?;
        let workspace_id = take_required_str(&mut obj, "workspaceId").map_err(serde_err)?;
        let genesis_hash =
            decode_hex_array(&take_required_str(&mut obj, "genesisHash").map_err(serde_err)?)
                .map_err(serde_err)?;
        let device_id =
            decode_hex_array(&take_required_str(&mut obj, "deviceId").map_err(serde_err)?)
                .map_err(serde_err)?;
        let machine_id = take_required_str(&mut obj, "machineId").map_err(serde_err)?;
        let deployment_url = validate_canonical_https_endpoint(
            &take_required_str(&mut obj, "deploymentUrl").map_err(serde_err)?,
            "deploymentUrl",
        )
        .map_err(serde_err)?;
        let ingress_url = match obj.remove("ingressUrl") {
            None => None,
            Some(Value::String(u)) => {
                Some(validate_canonical_https_endpoint(&u, "ingressUrl").map_err(serde_err)?)
            }
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "ingressUrl must be a canonical HTTPS origin string when present",
                ));
            }
        };
        let signature =
            decode_hex_array(&take_required_str(&mut obj, "signature").map_err(serde_err)?)
                .map_err(serde_err)?;
        reject_unknown_keys(&obj, "MachineBootstrapV2").map_err(serde_err)?;

        let data = UnsignedMachineBootstrapV2 {
            account_id,
            workspace_id,
            genesis_hash,
            device_id,
            machine_id,
            deployment_url,
            ingress_url,
        };
        data.validate()
            .map_err(|err| serde_err::<D::Error>(map_pairing_err(err)))?;
        Ok(Self { data, signature })
    }
}

impl MachineBootstrapV2 {
    /// Signs an [`UnsignedMachineBootstrapV2`] with the machine's P-384 signing seed.
    pub fn sign(
        data: UnsignedMachineBootstrapV2,
        seed: &SignatureSeed,
        profile: &ProtocolProfile,
    ) -> PortResult<Self> {
        let signed = sign_machine_bootstrap_v2(data, seed, profile).map_err(map_pairing_err)?;
        Ok(Self {
            data: signed.data,
            signature: signed.signature,
        })
    }

    /// Converts this envelope into `loro_e2ee_core::protocol::pairing::MachineBootstrapV2`.
    pub fn to_core(&self) -> CoreMachineBootstrapV2 {
        CoreMachineBootstrapV2 {
            data: self.data.clone(),
            signature: self.signature,
        }
    }

    /// Parses a bootstrap record JSON value and verifies it under `signing_public_key`.
    pub fn verify_from_json_value(value: Value, signing_public_key: &[u8]) -> PortResult<Self> {
        let record: Self = serde_json::from_value(value).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "malformed machine bootstrap v2 record",
            )
        })?;
        record.verify_signature(signing_public_key)?;
        Ok(record)
    }

    /// Verifies the ECDSA-P384 low-S signature via `loro-e2ee-core`.
    pub fn verify_signature(&self, signing_public_key: &[u8]) -> PortResult<()> {
        verify_machine_bootstrap_v2(&self.to_core(), signing_public_key).map_err(map_pairing_err)
    }
}

/// Authorized E2EE workspace entry returned inside `E2eeMachineBootstrapReply`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E2eeMachineBootstrapWorkspace {
    pub id: String,
    pub name: String,
    pub slug: Option<String>,
    pub role: String,
    pub genesis_hash: [u8; 32],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMachineBootstrapWorkspaceWire<'a> {
    id: &'a str,
    name: &'a str,
    slug: Option<&'a str>,
    role: &'a str,
    content_mode: &'static str,
    genesis_hash: String,
}

impl Serialize for E2eeMachineBootstrapWorkspace {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        E2eeMachineBootstrapWorkspaceWire {
            id: &self.id,
            name: &self.name,
            slug: self.slug.as_deref(),
            role: &self.role,
            content_mode: "e2ee",
            genesis_hash: hex::encode(self.genesis_hash),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for E2eeMachineBootstrapWorkspace {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "bootstrap workspace must be a JSON object",
                ));
            }
        };
        let id = take_required_str(&mut obj, "id").map_err(serde_err)?;
        if id.is_empty() {
            return Err(serde::de::Error::custom(
                "bootstrap workspace id must not be empty",
            ));
        }
        let name = take_required_str(&mut obj, "name").map_err(serde_err)?;
        let slug = take_required_nullable_str(&mut obj, "slug").map_err(serde_err)?;
        let role = take_required_str(&mut obj, "role").map_err(serde_err)?;
        let content_mode = take_required_str(&mut obj, "contentMode").map_err(serde_err)?;
        if content_mode != "e2ee" {
            return Err(serde::de::Error::custom(
                "bootstrap workspace contentMode must equal 'e2ee'",
            ));
        }
        let genesis_hash =
            decode_hex_array(&take_required_str(&mut obj, "genesisHash").map_err(serde_err)?)
                .map_err(serde_err)?;
        Ok(Self {
            id,
            name,
            slug,
            role,
            genesis_hash,
        })
    }
}

/// Machine authorization bootstrap snapshot returned by `e2eeMachinePairing:bootstrap`
/// and optionally inlined in `e2eeMachinePairing:complete`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eeMachineBootstrapReply {
    Authorized {
        user_id: String,
        workspaces: Vec<E2eeMachineBootstrapWorkspace>,
    },
    Unauthorized {
        reason: String,
    },
}

impl Serialize for E2eeMachineBootstrapReply {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Authorized {
                user_id,
                workspaces,
            } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct AuthWire<'a> {
                    status: &'static str,
                    user_id: &'a str,
                    workspaces: &'a [E2eeMachineBootstrapWorkspace],
                }
                AuthWire {
                    status: "authorized",
                    user_id,
                    workspaces,
                }
                .serialize(serializer)
            }
            Self::Unauthorized { reason } => {
                #[derive(Serialize)]
                struct UnauthWire<'a> {
                    status: &'static str,
                    reason: &'a str,
                }
                UnauthWire {
                    status: "unauthorized",
                    reason,
                }
                .serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for E2eeMachineBootstrapReply {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "machine bootstrap reply must be a JSON object",
                ));
            }
        };
        let status = take_required_str(&mut obj, "status").map_err(serde_err)?;
        match status.as_str() {
            "authorized" => {
                let user_id = take_required_str(&mut obj, "userId").map_err(serde_err)?;
                if user_id.is_empty() {
                    return Err(serde::de::Error::custom(
                        "authorized bootstrap reply userId must not be empty",
                    ));
                }
                let workspaces_val =
                    take_required_key(&mut obj, "workspaces").map_err(serde_err)?;
                let workspaces: Vec<E2eeMachineBootstrapWorkspace> =
                    serde_json::from_value(workspaces_val).map_err(serde::de::Error::custom)?;
                Ok(Self::Authorized {
                    user_id,
                    workspaces,
                })
            }
            "unauthorized" => {
                let reason = take_required_str(&mut obj, "reason").map_err(serde_err)?;
                Ok(Self::Unauthorized { reason })
            }
            other => Err(serde::de::Error::custom(format!(
                "invalid bootstrap reply status '{other}'"
            ))),
        }
    }
}

impl E2eeMachineBootstrapReply {
    /// Verifies that an authorized bootstrap reply binds the expected single `(workspace_id, genesis_hash)`
    /// (and optional `account_id`), rejecting unauthorized, missing, multi-workspace, or mismatched replies.
    pub fn verify_workspace_scope(
        &self,
        expected_account_id: Option<&str>,
        expected_workspace_id: &str,
        expected_genesis_hash: Option<[u8; 32]>,
    ) -> PortResult<&E2eeMachineBootstrapWorkspace> {
        match self {
            Self::Unauthorized { .. } => Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_machine_service_revoked_pair_again",
            )),
            Self::Authorized {
                user_id,
                workspaces,
            } => {
                if let Some(expected_acct) = expected_account_id
                    && user_id != expected_acct
                {
                    return Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "e2ee_account_mismatch",
                    ));
                }
                if workspaces.len() != 1 || workspaces[0].id != expected_workspace_id {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_binding_conflict",
                    ));
                }
                if let Some(expected_genesis) = expected_genesis_hash
                    && workspaces[0].genesis_hash != expected_genesis
                {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_binding_conflict",
                    ));
                }
                Ok(&workspaces[0])
            }
        }
    }
}

/// Reply returned by `e2eeMachinePairing:complete`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E2eeMachinePairingCompleteReply {
    pub status: RemoteMachineStatusV2,
    pub bootstrap: Option<E2eeMachineBootstrapReply>,
}

impl E2eeMachinePairingCompleteReply {
    /// Fail-closed check ensuring completion status (`Admitted` | `Ready`) and inline
    /// bootstrap both bind `(expected_account_id, expected_workspace_id, expected_genesis_hash)`.
    pub fn verify_complete_authorized(
        &self,
        expected_account_id: &str,
        expected_workspace_id: &str,
        expected_genesis_hash: [u8; 32],
        expected_pairing_session_id: [u8; 16],
    ) -> PortResult<&E2eeMachineBootstrapWorkspace> {
        if self.status.pairing_session_id != expected_pairing_session_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_pairing_conflict",
            ));
        }
        if !matches!(
            self.status.status,
            RemoteMachinePairingState::Admitted | RemoteMachinePairingState::Ready
        ) {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_unconfirmed",
            ));
        }
        let Some(ref bootstrap) = self.bootstrap else {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_bootstrap_required",
            ));
        };
        bootstrap.verify_workspace_scope(
            Some(expected_account_id),
            expected_workspace_id,
            Some(expected_genesis_hash),
        )
    }
}

impl Serialize for E2eeMachinePairingCompleteReply {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut obj = match serde_json::to_value(&self.status) {
            Ok(Value::Object(map)) => map,
            _ => {
                return Err(serde::ser::Error::custom(
                    "failed to encode RemoteMachineStatusV2 as JSON object",
                ));
            }
        };
        if let Some(ref bootstrap) = self.bootstrap {
            let boot_val = serde_json::to_value(bootstrap).map_err(serde::ser::Error::custom)?;
            obj.insert("bootstrap".to_string(), boot_val);
        }
        Value::Object(obj).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for E2eeMachinePairingCompleteReply {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "machine pairing complete reply must be a JSON object",
                ));
            }
        };
        let bootstrap = match obj.remove("bootstrap") {
            None => None,
            Some(Value::Null) => {
                return Err(serde::de::Error::custom(
                    "bootstrap must be a bootstrap reply object when present, not null",
                ));
            }
            Some(val) => Some(serde_json::from_value(val).map_err(serde::de::Error::custom)?),
        };
        let status: RemoteMachineStatusV2 =
            serde_json::from_value(Value::Object(obj)).map_err(serde::de::Error::custom)?;
        Ok(Self { status, bootstrap })
    }
}

/// Wire body for `POST /api/e2ee/machine-pairing/claim`.
#[derive(Clone, PartialEq, Eq)]
pub struct E2eeMachinePairingClaimRequest {
    pub workspace_id: String,
    pub pairing_session_id: [u8; 16],
    pub token: [u8; 32],
    pub material: LocalE2eePrepareResponseV2,
    pub claim_mac: Option<[u8; 32]>,
    pub include_details: Option<bool>,
}

impl fmt::Debug for E2eeMachinePairingClaimRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachinePairingClaimRequest")
            .field("workspace_id", &self.workspace_id)
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("token", &"[REDACTED]")
            .field("material", &self.material)
            .field("claim_mac", &self.claim_mac.as_ref().map(|_| "[REDACTED]"))
            .field("include_details", &self.include_details)
            .finish()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaimRequestWire<'a> {
    workspace_id: &'a str,
    pairing_session_id: String,
    token: String,
    material: &'a LocalE2eePrepareResponseV2,
    #[serde(skip_serializing_if = "Option::is_none")]
    claim_mac: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_details: Option<bool>,
}

impl Serialize for E2eeMachinePairingClaimRequest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        ClaimRequestWire {
            workspace_id: &self.workspace_id,
            pairing_session_id: hex::encode(self.pairing_session_id),
            token: hex::encode(self.token),
            material: &self.material,
            claim_mac: self.claim_mac.map(hex::encode),
            include_details: self.include_details,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for E2eeMachinePairingClaimRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "machine pairing claim request must be a JSON object",
                ));
            }
        };
        let workspace_id = take_required_str(&mut obj, "workspaceId").map_err(serde_err)?;
        if workspace_id.is_empty() {
            return Err(serde::de::Error::custom("workspaceId must not be empty"));
        }
        let pairing_session_id =
            decode_hex_array(&take_required_str(&mut obj, "pairingSessionId").map_err(serde_err)?)
                .map_err(serde_err)?;
        let token = decode_hex_array(&take_required_str(&mut obj, "token").map_err(serde_err)?)
            .map_err(serde_err)?;
        let material: LocalE2eePrepareResponseV2 =
            serde_json::from_value(take_required_key(&mut obj, "material").map_err(serde_err)?)
                .map_err(serde::de::Error::custom)?;
        if material.pairing_session_id != pairing_session_id {
            return Err(serde::de::Error::custom(
                "claim material pairingSessionId must match request pairingSessionId",
            ));
        }
        let claim_mac = match obj.remove("claimMac") {
            None => None,
            Some(Value::String(hex_str)) => Some(decode_hex_array(&hex_str).map_err(serde_err)?),
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "claimMac must be 64 lowercase hex characters when present",
                ));
            }
        };
        let include_details = match obj.remove("includeDetails") {
            None => None,
            Some(Value::Bool(flag)) => Some(flag),
            Some(_) => {
                return Err(serde::de::Error::custom(
                    "includeDetails must be a boolean when present",
                ));
            }
        };
        reject_unknown_keys(&obj, "E2eeMachinePairingClaimRequest").map_err(serde_err)?;
        Ok(Self {
            workspace_id,
            pairing_session_id,
            token,
            material,
            claim_mac,
            include_details,
        })
    }
}

impl E2eeMachinePairingClaimRequest {
    /// Builds a claim request directly from a verified [`RemoteMachineCommandV2`] and prepared
    /// joining machine material, computing `claimMac` whenever `claimSecret` is present.
    pub fn from_command(
        command: &RemoteMachineCommandV2,
        material: LocalE2eePrepareResponseV2,
    ) -> PortResult<Self> {
        if material.pairing_session_id != command.offer.pairing_session_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_pairing_conflict",
            ));
        }
        let claim_mac = match &command.claim_secret {
            Some(secret) => Some(remote_machine_claim_mac_v1(
                secret,
                &command.offer.pairing_session_id,
                &command.offer.genesis_hash,
                &material,
            )?),
            None => None,
        };
        Ok(Self {
            workspace_id: command.offer.workspace_id.clone(),
            pairing_session_id: command.offer.pairing_session_id,
            token: command.offer.token,
            material,
            claim_mac,
            include_details: None,
        })
    }

    /// Requests extended location details (`region`) from relays that support `includeDetails: true`.
    #[must_use]
    pub fn with_details(mut self) -> Self {
        self.include_details = Some(true);
        self
    }
}

/// Wire body for `POST /api/e2ee/machine-pairing/describe`.
#[derive(Clone, PartialEq, Eq)]
pub struct E2eeMachinePairingDescribeRequest {
    pub workspace_id: String,
    pub pairing_session_id: [u8; 16],
    pub token: [u8; 32],
}

impl fmt::Debug for E2eeMachinePairingDescribeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachinePairingDescribeRequest")
            .field("workspace_id", &self.workspace_id)
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DescribeRequestWire<'a> {
    workspace_id: &'a str,
    pairing_session_id: String,
    token: String,
}

impl Serialize for E2eeMachinePairingDescribeRequest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        DescribeRequestWire {
            workspace_id: &self.workspace_id,
            pairing_session_id: hex::encode(self.pairing_session_id),
            token: hex::encode(self.token),
        }
        .serialize(serializer)
    }
}

/// Best-effort display summary returned by `POST /api/e2ee/machine-pairing/describe`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteMachineDescribeResponse {
    pub pairing_session_id: [u8; 16],
    pub account_email: Option<String>,
    pub workspace_name: Option<String>,
}

impl<'de> Deserialize<'de> for RemoteMachineDescribeResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => {
                return Err(serde::de::Error::custom(
                    "machine pairing describe response must be a JSON object",
                ));
            }
        };
        let pairing_session_id =
            decode_hex_array(&take_required_str(&mut obj, "pairingSessionId").map_err(serde_err)?)
                .map_err(serde_err)?;
        let account_email =
            take_required_nullable_str(&mut obj, "accountEmail").map_err(serde_err)?;
        let workspace_name =
            take_required_nullable_str(&mut obj, "workspaceName").map_err(serde_err)?;
        reject_unknown_keys(&obj, "RemoteMachineDescribeResponse").map_err(serde_err)?;
        if account_email.as_ref().is_some_and(|s| s.len() > 320) {
            return Err(serde::de::Error::custom("accountEmail exceeds 320 bytes"));
        }
        if workspace_name.as_ref().is_some_and(|s| s.len() > 200) {
            return Err(serde::de::Error::custom("workspaceName exceeds 200 bytes"));
        }
        Ok(Self {
            pairing_session_id,
            account_email,
            workspace_name,
        })
    }
}
