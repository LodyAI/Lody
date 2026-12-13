//! Remote machine pairing v2 wire validation, command envelope, claim MAC,
//! confirmation summary, and machine bootstrap verification aligned with
//! `packages/shared/src/e2ee-remote-pairing.ts` and `specs/e2ee/formats-v1.md` §15-§16.
//!
//! Reuses `loro_e2ee_core::protocol::pairing` for signature verification, canonical
//! byte encodings, confirmation summaries, and credential bindings; adds Serde JSON
//! wire adapters, `normalizeHttpsOrigin`, `RemoteMachineCommandV2` base64url envelope,
//! `RemoteMachineStatusV2`, `remoteMachineClaimMacV1`, binding/expiry context checks,
//! and secret-redacted `Debug`/error formatting.

use super::{decode_base64url_unpadded, decode_hex_array};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::pq_sig::{P384_PK_LEN, P384_SIG_LEN};
pub use loro_e2ee_core::protocol::pairing::{
    CHECKPOINT_INTERVAL, DEVICE_CREDENTIAL_BINDING_DOMAIN, DeviceCredentialBinding,
    LocalActivateRequestV2, LocalPrepareRequestV2, MACHINE_BOOTSTRAP_V2_DOMAIN,
    MACHINE_OFFER_V2_DOMAIN, MACHINE_SUMMARY_V2_DOMAIN,
    MachineBootstrapV2 as CoreMachineBootstrapV2, MachineProtection, MachineSummaryInputV2,
    MachineSummaryV2, PairingError, RemoteMachineOfferV2 as CoreRemoteMachineOfferV2,
    UnsignedMachineBootstrapV2, UnsignedRemoteMachineOfferV2, compute_machine_summary_v2,
    decode_and_verify_device_evidence, verify_activate_matches_prepared,
    verify_device_credential_binding, verify_machine_bootstrap_v2, verify_remote_machine_offer_v2,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt;
use url::Url;
use zeroize::Zeroizing;

/// Schema version for v2 remote machine pairing offers and same-machine handoffs.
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
    PortError::new(kind, format!("remote pairing error: {}", err.code()))
}

fn serde_err<E: serde::de::Error>(err: PortError) -> E {
    E::custom(err.to_string())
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
    if raw.is_empty() || raw.len() > 256 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "machineId must be 1..=256 UTF-8 bytes",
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
    pub city: Option<String>,
}

impl RemoteMachineLocation {
    fn validate(&self) -> PortResult<()> {
        for (name, val) in [("country", &self.country), ("city", &self.city)] {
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
        let city = take_required_nullable_str(&mut obj, "city").map_err(serde_err)?;
        reject_unknown_keys(&obj, "location").map_err(serde_err)?;
        let loc = Self { country, city };
        loc.validate().map_err(serde_err)?;
        Ok(loc)
    }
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
    ///
    /// Proves only that `approverSigningPublicKey` signed these pins; callers must still verify via
    /// ledger replay that `approverDeviceId` is an active personal device holding that key before
    /// installing epoch keys or accepting workspace state.
    pub fn verify_from_json_value(value: serde_json::Value) -> PortResult<Self> {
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
        let value: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "remote machine offer payload is not valid JSON",
            )
        })?;
        Self::verify_from_json_value(value)
    }

    /// Verifies a parsed JSON command matching TS `verifyRemoteMachineCommandV2`.
    pub fn verify_from_json_value(value: serde_json::Value) -> PortResult<Self> {
        let mut obj = match value {
            serde_json::Value::Object(map) => map,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "remote machine command payload must be a JSON object",
                ));
            }
        };
        let claim_secret = match obj.remove("claimSecret") {
            None => None,
            Some(serde_json::Value::String(hex_str)) => Some(decode_hex_array(&hex_str)?),
            Some(_) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "claimSecret must be 64 lowercase hex characters when present",
                ));
            }
        };
        let offer = RemoteMachineOfferV2::verify_from_json_value(serde_json::Value::Object(obj))?;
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
                serde_json::Value::String(secret_hex.as_str().to_string()),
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
            .filter(|&ts| ts > 0 && ts <= (1u64 << 53) - 1)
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
pub struct MachineBootstrapV2Envelope {
    pub data: UnsignedMachineBootstrapV2,
    pub signature: [u8; P384_SIG_LEN],
}

impl fmt::Debug for MachineBootstrapV2Envelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MachineBootstrapV2Envelope")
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

impl From<&MachineBootstrapV2Envelope> for MachineBootstrapV2Wire {
    fn from(value: &MachineBootstrapV2Envelope) -> Self {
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

impl Serialize for MachineBootstrapV2Envelope {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        MachineBootstrapV2Wire::from(self).serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for MachineBootstrapV2Envelope {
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

impl MachineBootstrapV2Envelope {
    /// Converts this envelope into `loro_e2ee_core::protocol::pairing::MachineBootstrapV2`.
    pub fn to_core(&self) -> CoreMachineBootstrapV2 {
        CoreMachineBootstrapV2 {
            data: self.data.clone(),
            signature: self.signature,
        }
    }

    /// Parses a bootstrap record JSON value and verifies it under `signing_public_key`.
    pub fn verify_from_json_value(
        value: serde_json::Value,
        signing_public_key: &[u8],
    ) -> PortResult<Self> {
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

/// Authorized E2EE workspace entry returned inside `E2eeMachineBootstrapReply`
/// (`packages/cloud-api/src/e2ee-machine-pairing.ts#E2eeMachineBootstrapAuthorizedReply`).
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
        // Match TS `machineBootstrapWorkspaceSchema` (`z.object`, non-strict): ignore additive server fields.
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
                // Match TS `machineBootstrapReplySchema` (`z.object`, non-strict): ignore additive server fields.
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

/// Reply returned by `e2eeMachinePairing:complete`
/// (`packages/cloud-api/src/e2ee-machine-pairing.ts#E2eeMachinePairingCompleteReply`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct E2eeMachinePairingCompleteReply {
    pub status: RemoteMachineStatusV2,
    pub bootstrap: Option<E2eeMachineBootstrapReply>,
}

impl E2eeMachinePairingCompleteReply {
    /// Fail-closed check ensuring completion status (`Admitted` | `Ready`) and inline
    /// bootstrap both bind `(expected_account_id, expected_workspace_id, expected_genesis_hash)`.
    /// Callers must additionally verify ledger history from `expected_genesis_hash` before activation.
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

/// Wire body for `POST /api/e2ee/machine-pairing/claim`
/// (`packages/cloud-api/src/e2ee-machine-pairing.ts#E2eeMachinePairingRequests['claim']`).
#[derive(Clone, PartialEq, Eq)]
pub struct E2eeMachinePairingClaimRequest {
    pub workspace_id: String,
    pub pairing_session_id: [u8; 16],
    pub token: [u8; 32],
    pub material: LocalE2eePrepareResponseV2,
    pub claim_mac: Option<[u8; 32]>,
}

impl fmt::Debug for E2eeMachinePairingClaimRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachinePairingClaimRequest")
            .field("workspace_id", &self.workspace_id)
            .field("pairing_session_id", &hex::encode(self.pairing_session_id))
            .field("token", &"[REDACTED]")
            .field("material", &self.material)
            .field("claim_mac", &self.claim_mac.as_ref().map(|_| "[REDACTED]"))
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
}

impl Serialize for E2eeMachinePairingClaimRequest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        ClaimRequestWire {
            workspace_id: &self.workspace_id,
            pairing_session_id: hex::encode(self.pairing_session_id),
            token: hex::encode(self.token),
            material: &self.material,
            claim_mac: self.claim_mac.map(hex::encode),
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
        reject_unknown_keys(&obj, "E2eeMachinePairingClaimRequest").map_err(serde_err)?;
        Ok(Self {
            workspace_id,
            pairing_session_id,
            token,
            material,
            claim_mac,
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
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use loro_e2ee_core::pq_sig::device_verify;
    use serde_json::{Value, json};

    #[test]
    fn normalize_https_origin_matches_ts_shared_contract() {
        for (raw, expected) in [
            ("https://cloud.example", Some("https://cloud.example")),
            (
                "  https://cloud.example/api/v1?x=1#frag  ",
                Some("https://cloud.example"),
            ),
            (
                "https://cloud.example:8443/path",
                Some("https://cloud.example:8443"),
            ),
            (
                "https://cloud.example:443/path",
                Some("https://cloud.example"),
            ),
        ] {
            assert_eq!(
                normalize_https_origin(Some(raw)).as_deref(),
                expected,
                "{raw}"
            );
        }
        for bad in [
            None,
            Some(""),
            Some("   "),
            Some("not-a-url"),
            Some("http://cloud.example"),
            Some("ftp://cloud.example"),
            Some("https://user:pass@cloud.example"),
            Some("https://user@cloud.example"),
        ] {
            assert_eq!(normalize_https_origin(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn cross_verifies_official_python_and_ts_machine_pairing_v2_vectors() {
        let raw_json = include_str!(
            "../../../../../../packages/e2ee-core/test/machine-pairing-v2-vector.json"
        );
        let vector: Value =
            serde_json::from_str(raw_json).expect("parse machine-pairing-v2 vector");

        // 1. Device credential binding v2.
        let cb = &vector["credentialBinding"];
        assert_eq!(
            cb["domain"].as_str().expect("domain").as_bytes(),
            DEVICE_CREDENTIAL_BINDING_DOMAIN
        );
        let binding = DeviceCredentialBinding {
            genesis: decode_hex_array(cb["genesis"].as_str().expect("genesis")).expect("hex"),
            pairing_session_id: decode_hex_array(cb["pairingSessionId"].as_str().expect("session"))
                .expect("hex"),
            device_id: decode_hex_array(cb["deviceId"].as_str().expect("dev")).expect("hex"),
            credential_hash: decode_hex_array(cb["credentialHash"].as_str().expect("cred"))
                .expect("hex"),
        };
        assert_eq!(
            hex::encode(binding.to_bytes()),
            cb["payloadHex"].as_str().expect("payloadHex")
        );
        let machine_pk = hex::decode(cb["signerPublicKey"].as_str().expect("pk")).expect("pk hex");
        let cb_sig = hex::decode(cb["signature"].as_str().expect("sig")).expect("sig hex");
        verify_device_credential_binding(&binding, &machine_pk, &cb_sig)
            .expect("valid credential binding");

        for bad in cb["invalidCases"].as_array().expect("invalidCases") {
            let name = bad["name"].as_str().expect("name");
            let payload = hex::decode(bad["payloadHex"].as_str().expect("hex")).expect("hex");
            let sig = hex::decode(bad["signature"].as_str().expect("sig")).expect("sig");
            assert!(
                device_verify(
                    &machine_pk,
                    DEVICE_CREDENTIAL_BINDING_DOMAIN,
                    &payload,
                    &sig
                )
                .is_err(),
                "invalid credential binding {name} must fail"
            );
        }

        // 2. Remote machine offers v2.
        for valid in vector["machineOffers"]["validCases"]
            .as_array()
            .expect("valid offers")
        {
            let name = valid["name"].as_str().expect("name");
            let offer = RemoteMachineOfferV2::verify_from_json_value(valid["offer"].clone())
                .unwrap_or_else(|e| panic!("valid offer {name} failed: {e}"));
            assert_eq!(
                String::from_utf8(offer.signing_payload_bytes().expect("bytes")).expect("utf8"),
                valid["signingPayloadUtf8"].as_str().expect("utf8"),
                "{name}"
            );
            let mut input_bytes = MACHINE_OFFER_V2_DOMAIN.to_vec();
            input_bytes.extend_from_slice(&offer.signing_payload_bytes().expect("bytes"));
            assert_eq!(
                hex::encode(input_bytes),
                valid["signingInputHex"].as_str().expect("signingInputHex"),
                "{name}"
            );
            offer
                .verify_for_context(&RemoteMachineOfferContext {
                    expected_account_id: Some("acct_01JTEST"),
                    expected_workspace_id: Some("ws_01JTEST"),
                    pinned_genesis_hash: Some(offer.genesis_hash),
                    now_epoch_ms: offer.expires_at - 1,
                })
                .expect("offer valid in matching context");
            assert!(offer.is_expired_at(offer.expires_at));
        }

        for bad in vector["machineOffers"]["invalidCases"]
            .as_array()
            .expect("invalid offers")
        {
            let name = bad["name"].as_str().expect("name");
            assert!(
                RemoteMachineOfferV2::verify_from_json_value(bad["offer"].clone()).is_err(),
                "invalid offer {name} must fail"
            );
        }

        // 3. Machine confirmation summary v2 & real possession evidence verification.
        let ms = &vector["machineSummary"];
        let summary_arr: Vec<String> =
            serde_json::from_str(ms["inputJsonUtf8"].as_str().expect("inputJsonUtf8"))
                .expect("summary input array");
        let handoff = &vector["sameMachineHandoff"];
        let prepare_resp: LocalE2eePrepareResponseV2 =
            serde_json::from_value(handoff["prepareResponse"].clone()).expect("prepareResponse");
        prepare_resp
            .verify_possession_evidence(&ProtocolProfile::LODY_V1)
            .expect("real vector possession evidence verifies");
        let sample_offer: RemoteMachineOfferV2 =
            serde_json::from_value(vector["machineOffers"]["validCases"][0]["offer"].clone())
                .expect("sample offer");
        assert_eq!(summary_arr[9], ms["possessionDigest"].as_str().expect("pd"));
        let computed = sample_offer.summary(&prepare_resp).expect("summary");
        let expected_groups: Vec<String> =
            serde_json::from_value(ms["summaryGroups"].clone()).expect("summaryGroups");
        assert_eq!(computed, expected_groups.join(" "));

        // 4. Machine bootstrap v2 (with and without ingressUrl).
        let mb = &vector["machineBootstrap"];
        let boot_pk = hex::decode(mb["signerPublicKey"].as_str().expect("pk")).expect("pk hex");
        for valid in mb["validCases"].as_array().expect("valid bootstrap") {
            let tuple = valid["tuple"].as_array().expect("tuple");
            let mut obj = serde_json::Map::new();
            obj.insert("accountId".into(), tuple[0].clone());
            obj.insert("workspaceId".into(), tuple[1].clone());
            obj.insert("genesisHash".into(), tuple[2].clone());
            obj.insert("deviceId".into(), tuple[3].clone());
            obj.insert("machineId".into(), tuple[4].clone());
            obj.insert("deploymentUrl".into(), tuple[5].clone());
            if let Some(ingress) = tuple.get(6) {
                obj.insert("ingressUrl".into(), ingress.clone());
            }
            obj.insert("signature".into(), valid["signature"].clone());
            let record =
                MachineBootstrapV2Envelope::verify_from_json_value(Value::Object(obj), &boot_pk)
                    .expect("valid bootstrap record");
            assert_eq!(
                String::from_utf8(record.data.signing_payload_bytes().expect("bytes"))
                    .expect("utf8"),
                valid["signingPayloadUtf8"].as_str().expect("utf8")
            );
        }
        for bad in mb["invalidCases"].as_array().expect("invalid bootstrap") {
            let tuple = bad["tuple"].as_array().expect("tuple");
            let mut obj = serde_json::Map::new();
            obj.insert("accountId".into(), tuple[0].clone());
            obj.insert("workspaceId".into(), tuple[1].clone());
            obj.insert("genesisHash".into(), tuple[2].clone());
            obj.insert("deviceId".into(), tuple[3].clone());
            obj.insert("machineId".into(), tuple[4].clone());
            obj.insert("deploymentUrl".into(), tuple[5].clone());
            if let Some(ingress) = tuple.get(6) {
                obj.insert("ingressUrl".into(), ingress.clone());
            }
            obj.insert("signature".into(), bad["signature"].clone());
            assert!(
                MachineBootstrapV2Envelope::verify_from_json_value(Value::Object(obj), &boot_pk)
                    .is_err(),
                "invalid bootstrap {} must fail",
                bad["name"]
            );
        }

        // 5. Same-machine handoff schema contracts via loro-e2ee-core parsers.
        let prep_raw = serde_json::to_string(&handoff["prepareRequest"]).expect("prep json");
        let prep = LocalPrepareRequestV2::from_json(&prep_raw).expect("prepareRequest");
        let act_raw = serde_json::to_string(&handoff["activateRequest"]).expect("act json");
        let act = LocalActivateRequestV2::from_json(&act_raw).expect("activateRequest");
        verify_activate_matches_prepared(&prep, &act, &act.machine_device_id)
            .expect("activate matches prepared anchor");

        for bad in handoff["invalidCases"].as_array().expect("invalid handoff") {
            if let Some(pr) = bad.get("prepareResponse") {
                assert!(serde_json::from_value::<LocalE2eePrepareResponseV2>(pr.clone()).is_err());
            }
            if let Some(preq) = bad.get("prepareRequest") {
                let raw = serde_json::to_string(preq).expect("serialize bad req");
                assert!(LocalPrepareRequestV2::from_json(&raw).is_err());
            }
        }
    }

    #[test]
    fn cross_verifies_ts_command_claim_mac_status_and_policy_rejections() {
        let ts_vector: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/remote-pairing-v2-ts-vector.json"
        ))
        .expect("parse TS remote-pairing-v2 vector");

        let encoded_with_secret = ts_vector["encodedCommandWithSecret"]
            .as_str()
            .expect("encodedCommandWithSecret");
        let encoded_without_secret = ts_vector["encodedCommandWithoutSecret"]
            .as_str()
            .expect("encodedCommandWithoutSecret");
        let expected_secret_hex = ts_vector["claimSecret"].as_str().expect("claimSecret");
        let expected_claim_mac = ts_vector["claimMac"].as_str().expect("claimMac");
        let expected_summary = ts_vector["summary"].as_str().expect("summary");

        let cmd = RemoteMachineCommandV2::decode_payload(encoded_with_secret)
            .expect("decode and verify TS offer+secret");
        assert_eq!(cmd.offer.account_id, "acct_01TSVECT");
        assert_eq!(cmd.offer.workspace_id, "ws_01TSVECT");
        assert_eq!(cmd.offer.checkpoint_position, 258);
        let secret = cmd.claim_secret.expect("claimSecret");
        assert_eq!(hex::encode(secret), expected_secret_hex);
        assert_eq!(
            RemoteMachineCommandV2::decode_payload(encoded_without_secret)
                .expect("decode without secret")
                .claim_secret,
            None
        );

        // TS-verified negative command cases (including `"claimSecret": null`).
        for bad in ts_vector["invalidCommandCases"]
            .as_array()
            .expect("invalidCommandCases")
        {
            let name = bad["name"].as_str().expect("name");
            let encoded = bad["encodedPayload"].as_str().expect("encodedPayload");
            assert!(
                RemoteMachineCommandV2::decode_payload(encoded).is_err(),
                "invalid command case {name} must be rejected"
            );
        }

        let reencoded = cmd.encode_payload().expect("re-encode command");
        assert_eq!(
            RemoteMachineCommandV2::decode_payload(&reencoded).expect("round-trip"),
            cmd
        );

        // Reject padded base64url and redact pairing secrets in Debug output.
        assert!(
            RemoteMachineCommandV2::decode_payload(&format!("{encoded_with_secret}==")).is_err()
        );
        let debug_str = format!("{cmd:?}");
        assert!(!debug_str.contains(&"12".repeat(32)));
        assert!(!debug_str.contains(expected_secret_hex));
        assert!(!debug_str.contains(&hex::encode(cmd.offer.signature)));
        assert!(debug_str.contains("[REDACTED]"));

        // Reject expired offer, wrong account, wrong workspace, and wrong genesis pin.
        let ctx_ok = RemoteMachineOfferContext {
            expected_account_id: Some("acct_01TSVECT"),
            expected_workspace_id: Some("ws_01TSVECT"),
            pinned_genesis_hash: Some(cmd.offer.genesis_hash),
            now_epoch_ms: cmd.offer.expires_at - 1,
        };
        cmd.offer
            .verify_for_context(&ctx_ok)
            .expect("valid offer context");

        assert_eq!(
            cmd.offer
                .verify_for_context(&RemoteMachineOfferContext {
                    now_epoch_ms: cmd.offer.expires_at,
                    ..ctx_ok
                })
                .expect_err("expired offer must fail")
                .kind,
            PortErrorKind::Timeout
        );
        assert_eq!(
            cmd.offer
                .verify_for_context(&RemoteMachineOfferContext {
                    expected_account_id: Some("acct_OTHER"),
                    ..ctx_ok
                })
                .expect_err("wrong account must fail")
                .kind,
            PortErrorKind::Unauthorized
        );
        assert_eq!(
            cmd.offer
                .verify_for_context(&RemoteMachineOfferContext {
                    expected_workspace_id: Some("ws_OTHER"),
                    ..ctx_ok
                })
                .expect_err("wrong workspace must fail")
                .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            cmd.offer
                .verify_for_context(&RemoteMachineOfferContext {
                    pinned_genesis_hash: Some([0xefu8; 32]),
                    ..ctx_ok
                })
                .expect_err("genesis pin conflict must fail")
                .kind,
            PortErrorKind::Conflict
        );

        let material: LocalE2eePrepareResponseV2 =
            serde_json::from_value(ts_vector["material"].clone()).expect("material");
        let summary = cmd.offer.summary(&material).expect("summary");
        assert_eq!(summary, expected_summary);

        let computed_mac = remote_machine_claim_mac_v1(
            &secret,
            &cmd.offer.pairing_session_id,
            &cmd.offer.genesis_hash,
            &material,
        )
        .expect("compute claimMac");
        assert_eq!(hex::encode(computed_mac), expected_claim_mac);

        // Verify TS valid & invalid status cases (exact required/nullable/optional semantics).
        for valid in ts_vector["validStatusCases"]
            .as_array()
            .expect("validStatusCases")
        {
            let name = valid["name"].as_str().expect("name");
            let parsed: RemoteMachineStatusV2 = serde_json::from_value(valid["status"].clone())
                .unwrap_or_else(|e| panic!("valid status {name} failed: {e}"));
            if parsed.claim_mac.is_some() {
                parsed
                    .verify_claim_mac(&secret, &cmd.offer.genesis_hash)
                    .expect("status claimMac verifies");
                assert!(
                    parsed.verify_claim_mac(&secret, &[0x01u8; 32]).is_err(),
                    "claimMac must fail for wrong workspace genesis"
                );
                let mut tampered = parsed.clone();
                tampered.claim_mac = Some([0x00u8; 32]);
                assert!(
                    tampered
                        .verify_claim_mac(&secret, &cmd.offer.genesis_hash)
                        .is_err()
                );
            }
        }
        for bad in ts_vector["invalidStatusCases"]
            .as_array()
            .expect("invalidStatusCases")
        {
            let name = bad["name"].as_str().expect("name");
            assert!(
                serde_json::from_value::<RemoteMachineStatusV2>(bad["status"].clone()).is_err(),
                "invalid status case {name} must be rejected"
            );
        }

        // Verify TS machine bootstrap v2 with/without ingressUrl & reject null ingressUrl.
        let boot_pk = hex::decode(
            ts_vector["machineSigningPublicKey"]
                .as_str()
                .expect("boot pk"),
        )
        .expect("pk hex");
        let _boot_with = MachineBootstrapV2Envelope::verify_from_json_value(
            ts_vector["bootstrapWithIngress"].clone(),
            &boot_pk,
        )
        .expect("ts bootstrap with ingress");
        let _boot_without = MachineBootstrapV2Envelope::verify_from_json_value(
            ts_vector["bootstrapWithoutIngress"].clone(),
            &boot_pk,
        )
        .expect("ts bootstrap without ingress");
        let mut null_ingress = ts_vector["bootstrapWithoutIngress"].clone();
        null_ingress["ingressUrl"] = json!(null);
        assert!(
            MachineBootstrapV2Envelope::verify_from_json_value(null_ingress, &boot_pk).is_err(),
            "bootstrap with null ingressUrl must fail"
        );

        let mut bad_trailing_slash: Value = serde_json::to_value(&cmd.offer).expect("offer json");
        bad_trailing_slash["deploymentUrl"] = json!("https://api.lody.test/");
        assert!(RemoteMachineOfferV2::verify_from_json_value(bad_trailing_slash).is_err());
    }

    #[test]
    fn cloud_api_bootstrap_complete_and_claim_dto_strict_contracts() {
        let raw_ts_json = include_str!("../../../tests/fixtures/remote-pairing-v2-ts-vector.json");
        let ts_vector: Value = serde_json::from_str(raw_ts_json).expect("ts vector");
        let cmd = RemoteMachineCommandV2::decode_payload(
            ts_vector["encodedCommandWithSecret"]
                .as_str()
                .expect("encodedCommandWithSecret"),
        )
        .expect("decode ts command");
        let material: LocalE2eePrepareResponseV2 =
            serde_json::from_value(ts_vector["material"].clone()).expect("material");
        let claim_req = E2eeMachinePairingClaimRequest::from_command(&cmd, material.clone())
            .expect("claim req");
        let claim_debug = format!("{claim_req:?}");
        assert!(!claim_debug.contains(&hex::encode(cmd.offer.token)));
        assert!(claim_req.claim_mac.is_some());
        if let Some(mac) = claim_req.claim_mac {
            assert!(!claim_debug.contains(&hex::encode(mac)));
        }
        let claim_wire = serde_json::to_value(&claim_req).expect("serialize claim req");
        assert_eq!(
            claim_wire["claimMac"].as_str().expect("claimMac"),
            ts_vector["claimMac"].as_str().expect("expected claimMac")
        );
        let claim_rt: E2eeMachinePairingClaimRequest =
            serde_json::from_value(claim_wire.clone()).expect("roundtrip claim req");
        assert_eq!(claim_rt, claim_req);

        let mut null_mac = claim_wire;
        null_mac["claimMac"] = json!(null);
        assert!(
            serde_json::from_value::<E2eeMachinePairingClaimRequest>(null_mac).is_err(),
            "claimMac: null must be rejected"
        );

        let authorized_json = json!({
            "status": "authorized",
            "userId": "acct_01JTEST",
            "workspaces": [{
                "id": "ws_01JTEST",
                "name": "Encrypted Workspace",
                "slug": null,
                "role": "member",
                "contentMode": "e2ee",
                "genesisHash": "21".repeat(32),
            }]
        });
        let auth_reply: E2eeMachineBootstrapReply =
            serde_json::from_value(authorized_json).expect("authorized bootstrap");
        auth_reply
            .verify_workspace_scope(Some("acct_01JTEST"), "ws_01JTEST", Some([0x21u8; 32]))
            .expect("matching workspace scope");
        assert!(
            auth_reply
                .verify_workspace_scope(Some("acct_other"), "ws_01JTEST", Some([0x21u8; 32]))
                .is_err()
        );
        assert!(
            auth_reply
                .verify_workspace_scope(Some("acct_01JTEST"), "ws_other", Some([0x21u8; 32]))
                .is_err()
        );
        assert!(
            auth_reply
                .verify_workspace_scope(Some("acct_01JTEST"), "ws_01JTEST", Some([0x22u8; 32]))
                .is_err()
        );

        let authorized_with_ext = json!({
            "status": "authorized",
            "userId": "acct_01JTEST",
            "futureServerField": "ignored-like-ts-zod",
            "workspaces": [{
                "id": "ws_01JTEST",
                "name": "Encrypted Workspace",
                "slug": null,
                "role": "member",
                "contentMode": "e2ee",
                "genesisHash": "21".repeat(32),
                "futureWorkspaceExt": 42,
            }]
        });
        let auth_with_ext_reply: E2eeMachineBootstrapReply =
            serde_json::from_value(authorized_with_ext).expect("additive fields allowed");
        assert_eq!(auth_with_ext_reply, auth_reply);

        let unauth_with_ext: E2eeMachineBootstrapReply = serde_json::from_value(json!({
            "status": "unauthorized",
            "reason": "revoked",
            "extra": true
        }))
        .expect("unauthorized reply ignores additive server fields");
        assert_eq!(
            unauth_with_ext,
            E2eeMachineBootstrapReply::Unauthorized {
                reason: "revoked".to_string()
            }
        );

        let multi_ws_reply: E2eeMachineBootstrapReply = serde_json::from_value(json!({
            "status": "authorized",
            "userId": "acct_01JTEST",
            "workspaces": [
                {
                    "id": "ws_01JTEST",
                    "name": "W1",
                    "slug": null,
                    "role": "member",
                    "contentMode": "e2ee",
                    "genesisHash": "21".repeat(32),
                },
                {
                    "id": "ws_02EXTRA",
                    "name": "W2",
                    "slug": null,
                    "role": "member",
                    "contentMode": "e2ee",
                    "genesisHash": "22".repeat(32),
                }
            ]
        }))
        .expect("parse multi-workspace");
        assert_eq!(
            multi_ws_reply
                .verify_workspace_scope(Some("acct_01JTEST"), "ws_01JTEST", Some([0x21u8; 32]))
                .expect_err("machine scope requires exactly one workspace")
                .kind,
            PortErrorKind::Conflict
        );

        for bad_boot in [
            json!({
                "status": "authorized",
                "userId": "",
                "workspaces": []
            }),
            json!({
                "status": "authorized",
                "userId": "acct_01JTEST",
                "workspaces": [{
                    "id": "ws_01JTEST",
                    "name": "Missing slug key",
                    "role": "member",
                    "contentMode": "e2ee",
                    "genesisHash": "21".repeat(32),
                }]
            }),
            json!({
                "status": "authorized",
                "userId": "acct_01JTEST",
                "workspaces": [{
                    "id": "ws_01JTEST",
                    "name": "Wrong mode",
                    "slug": "enc",
                    "role": "member",
                    "contentMode": "plaintext",
                    "genesisHash": "21".repeat(32),
                }]
            }),
            json!({
                "status": "unauthorized"
            }),
        ] {
            assert!(
                serde_json::from_value::<E2eeMachineBootstrapReply>(bad_boot.clone()).is_err(),
                "bad bootstrap must fail: {bad_boot}"
            );
        }

        let mut complete_json = ts_vector["validStatusCases"][0]["status"].clone();
        complete_json["bootstrap"] = serde_json::to_value(&auth_reply).expect("boot json");
        let complete_reply: E2eeMachinePairingCompleteReply =
            serde_json::from_value(complete_json).expect("complete reply");
        assert_eq!(complete_reply.bootstrap.as_ref(), Some(&auth_reply));
        // Non-admitted status (`claimed`) must fail `verify_complete_authorized`.
        assert_eq!(
            complete_reply
                .verify_complete_authorized(
                    "acct_01JTEST",
                    "ws_01JTEST",
                    [0x21u8; 32],
                    cmd.offer.pairing_session_id,
                )
                .expect_err("claimed must not satisfy verify_complete_authorized")
                .kind,
            PortErrorKind::Unauthorized
        );
        let mut ready_complete = complete_reply.clone();
        ready_complete.status.status = RemoteMachinePairingState::Ready;
        ready_complete
            .verify_complete_authorized(
                "acct_01JTEST",
                "ws_01JTEST",
                [0x21u8; 32],
                cmd.offer.pairing_session_id,
            )
            .expect("ready + single-workspace authorized passes");
        let complete_rt: E2eeMachinePairingCompleteReply = serde_json::from_value(
            serde_json::to_value(&complete_reply).expect("serialize complete"),
        )
        .expect("complete roundtrip");
        assert_eq!(complete_rt, complete_reply);

        let mut null_boot = ts_vector["validStatusCases"][0]["status"].clone();
        null_boot["bootstrap"] = json!(null);
        assert!(
            serde_json::from_value::<E2eeMachinePairingCompleteReply>(null_boot).is_err(),
            "bootstrap: null must be rejected"
        );
    }
}
