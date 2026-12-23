use crate::e2ee::{decode_hex_array, map_cbor_err, map_pq_sig_err};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_ports::{
    ClockPort, EpochMs, LocalProjectId, MachineId, MonotonicMs, PortError, PortErrorKind,
    PortResult, SessionId, UserId, WorkspaceId,
};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::cbor::{CborLimits, CborValue, decode_bounded, encode_bounded};
use loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, ContentError, ContentErrorKind, ContentPurpose, P384_PUBLIC_KEY_BYTES,
    derive_content_key_v1, open_content_v1, parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee_core::pq_sig::{
    COMPOSITE_SIG_LEN, CONTROL_PK_LEN, ED25519_PK_LEN, P384_PK_LEN, composite_verify,
    derive_device_id, validate_key_bundle,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use zeroize::Zeroizing;

/// Wire format version for v4 machine-sharing authorization records.
pub const MACHINE_SHARING_V4_VERSION: u8 = 4;

/// CBOR purpose identifier for v4 machine-sharing policy bodies (`formats-v1 §18.2`).
pub const MACHINE_SHARING_POLICY_PURPOSE: u64 = 1;

/// Domain separator for v4 machine-sharing policy signatures and content AAD.
pub const MACHINE_SHARING_V4_DOMAIN: &[u8] = b"lody-e2ee/machine-sharing/v4\0";

/// Maximum RAM freshness lifetime for a read-start stamp (strictly `< 15 minutes`).
pub const MACHINE_SHARING_FRESHNESS_TTL_MS: u64 = 900_000;

/// Cooldown between forced policy refreshes on cached denial decisions (5 seconds).
pub const MACHINE_SHARING_DENIAL_COOLDOWN_MS: u64 = 5_000;

/// Maximum encoded CBOR byte length of an inner `MachineSharingPolicyBody` (256 KiB).
pub const MACHINE_SHARING_POLICY_CBOR_MAX_BYTES: usize = 256 * 1024;

/// Maximum encoded CBOR byte length of an outer `MachineSharingOuterEnvelope` (`formats-v1 §18.2`).
pub const MACHINE_SHARING_OUTER_CBOR_MAX_BYTES: usize = 269_312;

/// Maximum number of projects or session grants in one policy.
pub const MACHINE_SHARING_MAX_LIST_LEN: usize = 4096;

/// Maximum UTF-8 byte length for string identifiers inside machine-sharing policies.
pub const MACHINE_SHARING_MAX_ID_BYTES: usize = 256;

/// Maximum JS safe integer (`2^53 - 1`) for revision and issuedAt bounds.
pub const MACHINE_SHARING_MAX_SAFE_INT: u64 = (1u64 << 53) - 1;

const POLICY_CBOR_LIMITS: CborLimits = CborLimits {
    max_bytes: MACHINE_SHARING_POLICY_CBOR_MAX_BYTES,
    max_depth: 8,
    max_array_len: MACHINE_SHARING_MAX_LIST_LEN,
    max_bstr_len: MACHINE_SHARING_MAX_ID_BYTES,
};

const OUTER_CBOR_LIMITS: CborLimits = CborLimits {
    max_bytes: MACHINE_SHARING_OUTER_CBOR_MAX_BYTES,
    max_depth: 8,
    max_array_len: 32,
    max_bstr_len: MACHINE_SHARING_POLICY_CBOR_MAX_BYTES,
};

fn validate_non_empty_id(value: &str, field: &str) -> PortResult<()> {
    if value.is_empty() || value.len() > MACHINE_SHARING_MAX_ID_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 1..={MACHINE_SHARING_MAX_ID_BYTES} UTF-8 bytes"),
        ));
    }
    Ok(())
}

/// Scope identifying a machine-sharing policy head in an encrypted workspace.
///
/// Generation is derived strictly from verified ledger state (`generationId`), never
/// inferred from server hints or migrated across readmissions.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingScope {
    pub workspace_id: WorkspaceId,
    pub genesis_hash: String,
    pub machine_id: MachineId,
    pub owner_membership_id: String,
    pub generation: String,
}

impl MachineSharingScope {
    /// Validates every binding identifier and fixed-length hex field.
    pub fn validate(&self) -> PortResult<()> {
        validate_non_empty_id(&self.workspace_id.0, "workspaceId")?;
        let _genesis: [u8; 32] = decode_hex_array(&self.genesis_hash)?;
        validate_non_empty_id(&self.machine_id.0, "machineId")?;
        let _owner: [u8; 16] = decode_hex_array(&self.owner_membership_id)?;
        let _generation: [u8; 32] = decode_hex_array(&self.generation)?;
        Ok(())
    }

    /// Canonical generation-isolated resource key matching `e2ee-machine-sharing`'s JSON array key.
    pub fn resource_key(&self) -> PortResult<String> {
        self.validate()?;
        serde_json::to_string(&(
            &self.workspace_id.0,
            &self.genesis_hash,
            &self.machine_id.0,
            &self.owner_membership_id,
            &self.generation,
        ))
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("failed to serialize machine sharing resource key: {err}"),
            )
        })
    }
}

/// Target audience for a session sharing rule.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MachineSharingAudience {
    Team,
    Member { user_id: UserId },
}

/// Access level for a v4 session sharing grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MachineSharingSessionLevel {
    Read,
}

/// Single read-only session grant stored inside a v4 policy body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingSessionGrant {
    pub session_id: SessionId,
    pub audience: MachineSharingAudience,
    pub level: MachineSharingSessionLevel,
}

/// Complete sharing state inside a v4 policy body.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingState {
    pub shared_with_team: bool,
    pub projects: Vec<String>,
    pub sessions: Vec<MachineSharingSessionGrant>,
}

fn session_sort_key(grant: &MachineSharingSessionGrant) -> PortResult<String> {
    validate_non_empty_id(&grant.session_id.0, "sessionId")?;
    let sess_hex = hex::encode(grant.session_id.0.as_bytes());
    let aud_key = match &grant.audience {
        MachineSharingAudience::Team => "0".to_string(),
        MachineSharingAudience::Member { user_id } => {
            validate_non_empty_id(&user_id.0, "userId")?;
            format!("1{}", hex::encode(user_id.0.as_bytes()))
        }
    };
    Ok(format!("{sess_hex}:{aud_key}"))
}

fn canonicalize_projects(projects: &[String]) -> PortResult<Vec<String>> {
    if projects.len() > MACHINE_SHARING_MAX_LIST_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "machine sharing project list exceeds maximum bound",
        ));
    }
    let mut rows: Vec<String> = Vec::with_capacity(projects.len());
    for project in projects {
        validate_non_empty_id(project, "localProjectId")?;
        rows.push(project.clone());
    }
    rows.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    for pair in rows.windows(2) {
        if pair[0].as_bytes() == pair[1].as_bytes() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "duplicate localProjectId in machine sharing policy",
            ));
        }
    }
    Ok(rows)
}

fn canonicalize_sessions(
    sessions: &[MachineSharingSessionGrant],
) -> PortResult<Vec<MachineSharingSessionGrant>> {
    if sessions.len() > MACHINE_SHARING_MAX_LIST_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "machine sharing session list exceeds maximum bound",
        ));
    }
    let mut keyed: Vec<(String, MachineSharingSessionGrant)> = Vec::with_capacity(sessions.len());
    for grant in sessions {
        let key = session_sort_key(grant)?;
        keyed.push((key, grant.clone()));
    }
    keyed.sort_by(|(a, _), (b, _)| a.cmp(b));
    for pair in keyed.windows(2) {
        if pair[0].0 == pair[1].0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "duplicate session grant in machine sharing policy",
            ));
        }
    }
    Ok(keyed.into_iter().map(|(_, grant)| grant).collect())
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

/// Applies a single owner intent to `state` without mutating it.
///
/// Matches `updateMachineSharingState`: turning the machine off preserves listed
/// projects; enabling a project atomically enables `shared_with_team`.
pub fn update_machine_sharing_state(
    state: &MachineSharingState,
    change: &MachineSharingChange,
) -> PortResult<MachineSharingState> {
    let mut projects = canonicalize_projects(&state.projects)?;
    let mut sessions = canonicalize_sessions(&state.sessions)?;
    let mut shared_with_team = state.shared_with_team;

    match change {
        MachineSharingChange::Machine {
            shared_with_team: next,
        } => {
            shared_with_team = *next;
        }
        MachineSharingChange::Project {
            local_project_id,
            shared_with_team: enable,
        } => {
            validate_non_empty_id(&local_project_id.0, "localProjectId")?;
            projects.retain(|p| p != &local_project_id.0);
            if *enable {
                projects.push(local_project_id.0.clone());
                shared_with_team = true;
            }
        }
        MachineSharingChange::Session {
            session_id,
            audience,
            shared,
        } => {
            validate_non_empty_id(&session_id.0, "sessionId")?;
            let target_audience = audience.clone().unwrap_or(MachineSharingAudience::Team);
            if let MachineSharingAudience::Member { user_id } = &target_audience {
                validate_non_empty_id(&user_id.0, "userId")?;
            }
            sessions.retain(|row| row.session_id != *session_id || row.audience != target_audience);
            if *shared {
                sessions.push(MachineSharingSessionGrant {
                    session_id: session_id.clone(),
                    audience: target_audience,
                    level: MachineSharingSessionLevel::Read,
                });
            }
        }
    }

    Ok(MachineSharingState {
        shared_with_team,
        projects: canonicalize_projects(&projects)?,
        sessions: canonicalize_sessions(&sessions)?,
    })
}

/// Canonical v4 policy body (`formats-v1 §18.2`), encoded as bounded canonical CBOR.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingPolicyBody {
    pub scope: MachineSharingScope,
    pub revision: u64,
    pub previous_digest: Option<String>,
    pub shared_with_team: bool,
    pub projects: Vec<String>,
    pub signer: String,
    /// Unix milliseconds, descriptive only; never establishes freshness or authorization.
    pub issued_at: u64,
    pub request_id: String,
    pub sessions: Vec<MachineSharingSessionGrant>,
}

impl MachineSharingPolicyBody {
    /// Extracts the sharing state projection from this policy body.
    pub fn state(&self) -> MachineSharingState {
        MachineSharingState {
            shared_with_team: self.shared_with_team,
            projects: self.projects.clone(),
            sessions: self.sessions.clone(),
        }
    }

    /// Encodes the policy body as bounded canonical CBOR (`formats-v1 §18.2`).
    pub fn encode_cbor(&self) -> PortResult<Vec<u8>> {
        self.scope.validate()?;
        if self.revision < 1 || self.revision > MACHINE_SHARING_MAX_SAFE_INT {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing policy revision out of valid range",
            ));
        }
        if self.issued_at > MACHINE_SHARING_MAX_SAFE_INT {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing policy issued_at exceeds JS safe integer bound",
            ));
        }
        if (self.revision == 1) != self.previous_digest.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "previous_digest must be None iff revision == 1",
            ));
        }
        let genesis: [u8; 32] = decode_hex_array(&self.scope.genesis_hash)?;
        let owner: [u8; 16] = decode_hex_array(&self.scope.owner_membership_id)?;
        let signer: [u8; 32] = decode_hex_array(&self.signer)?;
        let request: [u8; 16] = decode_hex_array(&self.request_id)?;
        let generation: [u8; 32] = decode_hex_array(&self.scope.generation)?;
        let prev_val = match &self.previous_digest {
            None => CborValue::Null,
            Some(prev) => {
                let bytes: [u8; 32] = decode_hex_array(prev)?;
                CborValue::Bytes(bytes.to_vec())
            }
        };

        let projects = canonicalize_projects(&self.projects)?;
        let sessions = canonicalize_sessions(&self.sessions)?;

        let cbor_projects: Vec<CborValue> = projects
            .into_iter()
            .map(|p| CborValue::Bytes(p.into_bytes()))
            .collect();
        let cbor_sessions: Vec<CborValue> = sessions
            .into_iter()
            .map(|s| {
                let aud = match s.audience {
                    MachineSharingAudience::Team => CborValue::Unsigned(0),
                    MachineSharingAudience::Member { user_id } => {
                        CborValue::Bytes(user_id.0.into_bytes())
                    }
                };
                CborValue::Array(vec![
                    CborValue::Bytes(s.session_id.0.into_bytes()),
                    aud,
                    CborValue::Unsigned(1),
                ])
            })
            .collect();

        let root = CborValue::Array(vec![
            CborValue::Unsigned(u64::from(MACHINE_SHARING_V4_VERSION)),
            CborValue::Unsigned(MACHINE_SHARING_POLICY_PURPOSE),
            CborValue::Bytes(self.scope.workspace_id.0.as_bytes().to_vec()),
            CborValue::Bytes(genesis.to_vec()),
            CborValue::Bytes(self.scope.machine_id.0.as_bytes().to_vec()),
            CborValue::Bytes(owner.to_vec()),
            CborValue::Unsigned(self.revision),
            prev_val,
            CborValue::Bool(self.shared_with_team),
            CborValue::Array(cbor_projects),
            CborValue::Bytes(signer.to_vec()),
            CborValue::Unsigned(self.issued_at),
            CborValue::Bytes(request.to_vec()),
            CborValue::Bytes(generation.to_vec()),
            CborValue::Array(cbor_sessions),
        ]);

        encode_bounded(&root, &POLICY_CBOR_LIMITS).map_err(map_cbor_err)
    }

    /// Decodes canonical CBOR bytes and verifies round-trip canonical byte equality.
    pub fn decode_cbor(bytes: &[u8]) -> PortResult<Self> {
        let value = decode_bounded(bytes, &POLICY_CBOR_LIMITS).map_err(map_cbor_err)?;
        let CborValue::Array(items) = value else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing policy must be a CBOR array",
            ));
        };
        if items.len() != 15 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing policy array must have 15 fields",
            ));
        }
        let mut iter = items.into_iter();
        let next = |it: &mut std::vec::IntoIter<CborValue>| {
            it.next()
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing policy field"))
        };

        let CborValue::Unsigned(version) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "policy version must be unsigned",
            ));
        };
        if version != u64::from(MACHINE_SHARING_V4_VERSION) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported policy version {version}"),
            ));
        }

        let CborValue::Unsigned(purpose) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "policy purpose must be unsigned",
            ));
        };
        if purpose != MACHINE_SHARING_POLICY_PURPOSE {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid policy purpose {purpose}"),
            ));
        }

        let workspace_id = WorkspaceId(decode_utf8_id(next(&mut iter)?, "workspaceId")?);
        let genesis_hash = hex::encode(decode_fixed_bytes::<32>(next(&mut iter)?, "genesisHash")?);
        let machine_id = MachineId(decode_utf8_id(next(&mut iter)?, "machineId")?);
        let owner_membership_id = hex::encode(decode_fixed_bytes::<16>(
            next(&mut iter)?,
            "ownerMembershipId",
        )?);
        let CborValue::Unsigned(revision) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "policy revision must be unsigned",
            ));
        };
        let previous_digest = match next(&mut iter)? {
            CborValue::Null => None,
            other => Some(hex::encode(decode_fixed_bytes::<32>(
                other,
                "previousDigest",
            )?)),
        };
        let CborValue::Bool(shared_with_team) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "sharedWithTeam must be boolean",
            ));
        };
        let CborValue::Array(raw_projects) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "projects must be CBOR array",
            ));
        };
        let mut projects = Vec::with_capacity(raw_projects.len());
        for raw_proj in raw_projects {
            projects.push(decode_utf8_id(raw_proj, "localProjectId")?);
        }
        let signer = hex::encode(decode_fixed_bytes::<32>(next(&mut iter)?, "signer")?);
        let CborValue::Unsigned(issued_at) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "issuedAt must be unsigned",
            ));
        };
        let request_id = hex::encode(decode_fixed_bytes::<16>(next(&mut iter)?, "requestId")?);
        let generation = hex::encode(decode_fixed_bytes::<32>(next(&mut iter)?, "generation")?);
        let CborValue::Array(raw_sessions) = next(&mut iter)? else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "sessions must be CBOR array",
            ));
        };
        let mut sessions = Vec::with_capacity(raw_sessions.len());
        for row in raw_sessions {
            let CborValue::Array(parts) = row else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "session entry must be CBOR array",
                ));
            };
            if parts.len() != 3 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "session entry must have 3 elements",
                ));
            }
            let mut sit = parts.into_iter();
            let sess_val = next(&mut sit)?;
            let aud_val = next(&mut sit)?;
            let lvl_val = next(&mut sit)?;
            if lvl_val != CborValue::Unsigned(1) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "unsupported session grant level",
                ));
            }
            let session_id = SessionId(decode_utf8_id(sess_val, "sessionId")?);
            let audience = match aud_val {
                CborValue::Unsigned(0) => MachineSharingAudience::Team,
                other => MachineSharingAudience::Member {
                    user_id: UserId(decode_utf8_id(other, "userId")?),
                },
            };
            sessions.push(MachineSharingSessionGrant {
                session_id,
                audience,
                level: MachineSharingSessionLevel::Read,
            });
        }

        let policy = Self {
            scope: MachineSharingScope {
                workspace_id,
                genesis_hash,
                machine_id,
                owner_membership_id,
                generation,
            },
            revision,
            previous_digest,
            shared_with_team,
            projects,
            signer,
            issued_at,
            request_id,
            sessions,
        };
        let reencoded = policy.encode_cbor()?;
        if reencoded != bytes {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "non-canonical machine sharing CBOR encoding",
            ));
        }
        Ok(policy)
    }
}

fn decode_utf8_id(val: CborValue, field: &str) -> PortResult<String> {
    let CborValue::Bytes(raw) = val else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be CBOR byte string"),
        ));
    };
    let text = String::from_utf8(raw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be valid UTF-8"),
        )
    })?;
    validate_non_empty_id(&text, field)?;
    Ok(text)
}

fn decode_fixed_bytes<const N: usize>(val: CborValue, field: &str) -> PortResult<[u8; N]> {
    let CborValue::Bytes(raw) = val else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be CBOR byte string"),
        ));
    };
    let arr: [u8; N] = raw.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be exactly {N} bytes"),
        )
    })?;
    Ok(arr)
}

/// Inner composite-signed outer plaintext envelope (`formats-v1 §18.2`):
/// `[policyBytes, [controlPk, deviceSigningPk, encryptionPk, transportPk], compositeSignature]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineSharingOuterEnvelope {
    pub policy_bytes: Vec<u8>,
    pub control_public_key: Vec<u8>,
    pub device_signing_public_key: Vec<u8>,
    pub encryption_public_key: Vec<u8>,
    pub transport_public_key: Vec<u8>,
    pub composite_signature: Vec<u8>,
}

impl MachineSharingOuterEnvelope {
    /// Encodes the outer envelope into bounded canonical CBOR.
    pub fn encode_cbor(&self) -> PortResult<Vec<u8>> {
        validate_key_bundle(
            &self.control_public_key,
            &self.device_signing_public_key,
            &self.encryption_public_key,
            &self.transport_public_key,
        )
        .map_err(map_pq_sig_err)?;
        if self.composite_signature.len() != COMPOSITE_SIG_LEN {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "expected {COMPOSITE_SIG_LEN}-byte composite signature, got {}",
                    self.composite_signature.len()
                ),
            ));
        }
        let root = CborValue::Array(vec![
            CborValue::Bytes(self.policy_bytes.clone()),
            CborValue::Array(vec![
                CborValue::Bytes(self.control_public_key.clone()),
                CborValue::Bytes(self.device_signing_public_key.clone()),
                CborValue::Bytes(self.encryption_public_key.clone()),
                CborValue::Bytes(self.transport_public_key.clone()),
            ]),
            CborValue::Bytes(self.composite_signature.clone()),
        ]);
        encode_bounded(&root, &OUTER_CBOR_LIMITS).map_err(map_cbor_err)
    }

    /// Decodes the outer envelope and verifies both the key bundle and composite ML-DSA-65 +
    /// ECDSA-P384 signature against `MACHINE_SHARING_V4_DOMAIN`, plus signer device ID binding.
    pub fn decode_and_verify(
        bytes: &[u8],
        profile: &ProtocolProfile,
    ) -> PortResult<(Self, MachineSharingPolicyBody)> {
        let value = decode_bounded(bytes, &OUTER_CBOR_LIMITS).map_err(map_cbor_err)?;
        let CborValue::Array(items) = value else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "outer policy envelope must be CBOR array",
            ));
        };
        if items.len() != 3 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "outer policy envelope must have 3 elements",
            ));
        }
        let mut it = items.into_iter();
        let CborValue::Bytes(policy_bytes) = it
            .next()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing policy bytes"))?
        else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "outer[0] must be policy byte string",
            ));
        };
        let CborValue::Array(bundle_items) = it
            .next()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing key bundle"))?
        else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "outer[1] must be key bundle array",
            ));
        };
        if bundle_items.len() != 4 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "key bundle must contain 4 keys",
            ));
        }
        let mut bit = bundle_items.into_iter();
        let extract_bstr = |val: Option<CborValue>, label: &str| -> PortResult<Vec<u8>> {
            match val {
                Some(CborValue::Bytes(b)) => Ok(b),
                _ => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("{label} must be CBOR byte string"),
                )),
            }
        };
        let control_pk = extract_bstr(bit.next(), "controlPublicKey")?;
        let device_pk = extract_bstr(bit.next(), "deviceSigningPublicKey")?;
        let encryption_pk = extract_bstr(bit.next(), "encryptionPublicKey")?;
        let transport_pk = extract_bstr(bit.next(), "transportPublicKey")?;
        let sig = extract_bstr(it.next(), "compositeSignature")?;

        validate_key_bundle(&control_pk, &device_pk, &encryption_pk, &transport_pk)
            .map_err(map_pq_sig_err)?;

        let ctrl_arr: &[u8; CONTROL_PK_LEN] = control_pk.as_slice().try_into().map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "invalid control key length")
        })?;
        let dev_arr: &[u8; P384_PK_LEN] = device_pk.as_slice().try_into().map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "invalid device key length")
        })?;
        let enc_arr: &[u8; loro_e2ee_core::xwing_hpke::PK_LEN] =
            encryption_pk.as_slice().try_into().map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "invalid encryption key length")
            })?;
        let tr_arr: &[u8; ED25519_PK_LEN] = transport_pk.as_slice().try_into().map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "invalid transport key length")
        })?;

        let derived_device_id = derive_device_id(profile, ctrl_arr, dev_arr, enc_arr, tr_arr);
        let policy = MachineSharingPolicyBody::decode_cbor(&policy_bytes)?;
        if hex::encode(derived_device_id) != policy.signer {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "policy signer deviceId does not match embedded key bundle",
            ));
        }

        composite_verify(&control_pk, MACHINE_SHARING_V4_DOMAIN, &policy_bytes, &sig)
            .map_err(map_pq_sig_err)?;

        let env = Self {
            policy_bytes,
            control_public_key: control_pk,
            device_signing_public_key: device_pk,
            encryption_public_key: encryption_pk,
            transport_public_key: transport_pk,
            composite_signature: sig,
        };
        Ok((env, policy))
    }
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

impl MachineSharingV4 {
    /// Computes the SHA-256 hex digest of `frame_hex` and validates version, scope,
    /// revision, request ID, and frame digest consistency.
    pub fn validate(&self) -> PortResult<[u8; 32]> {
        if self.version != MACHINE_SHARING_V4_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported MachineSharingV4 version {}", self.version),
            ));
        }
        self.scope.validate()?;
        if self.revision < 1 || self.revision > MACHINE_SHARING_MAX_SAFE_INT {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "MachineSharingV4 revision out of bounds",
            ));
        }
        if (self.revision == 1) != self.previous_digest.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "MachineSharingV4 previous_digest inconsistent with revision",
            ));
        }
        if let Some(prev) = &self.previous_digest {
            let _prev_bytes: [u8; 32] = decode_hex_array(prev)?;
        }
        let _req: [u8; 16] = decode_hex_array(&self.request_id)?;
        let expected_digest: [u8; 32] = decode_hex_array(&self.digest)?;
        let frame_bytes = hex::decode(&self.frame_hex).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid frame_hex: {err}"),
            )
        })?;
        if frame_bytes.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "MachineSharingV4 frame_hex must not be empty",
            ));
        }
        let actual_digest: [u8; 32] = Sha256::digest(&frame_bytes).into();
        if actual_digest != expected_digest {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "MachineSharingV4 frame SHA-256 digest mismatch",
            ));
        }
        Ok(actual_digest)
    }
}

/// Lifecycle state of a machine-sharing policy head.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MachineSharingHeadStatus {
    Active,
    Removed,
}

/// Persisted high-water head (never stores inline originals or freshness timestamps).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingHead {
    pub scope: MachineSharingScope,
    pub status: MachineSharingHeadStatus,
    pub revision: u64,
    pub digest: Option<String>,
}

impl MachineSharingHead {
    /// Validates active vs removed head invariants (`active` requires `revision >= 1` and
    /// 64-hex digest; `removed` allows `revision == 0, digest == None` or `revision >= 1, Some(digest)`).
    pub fn validate(&self) -> PortResult<()> {
        self.scope.validate()?;
        if self.revision > MACHINE_SHARING_MAX_SAFE_INT {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "head revision exceeds safe integer limit",
            ));
        }
        match (self.status, self.revision, &self.digest) {
            (MachineSharingHeadStatus::Active, rev, Some(d)) if rev >= 1 => {
                let _d: [u8; 32] = decode_hex_array(d)?;
                Ok(())
            }
            (MachineSharingHeadStatus::Removed, 0, None) => Ok(()),
            (MachineSharingHeadStatus::Removed, rev, Some(d)) if rev >= 1 => {
                let _d: [u8; 32] = decode_hex_array(d)?;
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid MachineSharingHead status/revision/digest combination",
            )),
        }
    }

    pub fn is_removed(&self) -> bool {
        self.status == MachineSharingHeadStatus::Removed
    }
}

/// Reply returned by `readHead`, optionally carrying a single-use inline original.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "replyStatus", rename_all = "snake_case")]
pub enum MachineSharingReadHeadReply {
    Absent,
    Removed {
        scope: MachineSharingScope,
        revision: u64,
        digest: Option<String>,
    },
    Active {
        scope: MachineSharingScope,
        revision: u64,
        digest: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        inline_version: Option<Box<MachineSharingV4>>,
    },
}

/// Source chosen for verifying the latest active policy original.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OriginalFetchPlan {
    /// Reuse the locally retained original matching `head.revision`.
    UsePinnedOriginal(MachineSharingV4),
    /// Use the verified inline version from `readHead` (never persisted as part of head).
    UseInlineOriginal(MachineSharingV4),
    /// Fetch `readVersion(revision)` from the remote backend.
    FetchVersion { revision: u64 },
}

/// Strips any inlined original from a `readHead` reply so only the head is ever pinned.
pub fn extract_head_without_inline(
    reply: &MachineSharingReadHeadReply,
) -> PortResult<Option<MachineSharingHead>> {
    match reply {
        MachineSharingReadHeadReply::Absent => Ok(None),
        MachineSharingReadHeadReply::Removed {
            scope,
            revision,
            digest,
        } => {
            let head = MachineSharingHead {
                scope: scope.clone(),
                status: MachineSharingHeadStatus::Removed,
                revision: *revision,
                digest: digest.clone(),
            };
            head.validate()?;
            Ok(Some(head))
        }
        MachineSharingReadHeadReply::Active {
            scope,
            revision,
            digest,
            ..
        } => {
            let head = MachineSharingHead {
                scope: scope.clone(),
                status: MachineSharingHeadStatus::Active,
                revision: *revision,
                digest: Some(digest.clone()),
            };
            head.validate()?;
            Ok(Some(head))
        }
    }
}

/// Validates inline head eligibility: an inlined original is used ONLY when its scope,
/// revision, digest, and frame hash match the returned active head; otherwise falls back to
/// `FetchVersion`.
pub fn select_original_source(
    binding: &MachineSharingScope,
    reply: &MachineSharingReadHeadReply,
    saved_pin: Option<&MachineSharingPin>,
) -> PortResult<Option<OriginalFetchPlan>> {
    let head = extract_head_without_inline(reply)?;
    let Some(head) = head else {
        return Ok(None);
    };
    if &head.scope != binding {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "readHead binding mismatch",
        ));
    }
    if head.is_removed() {
        return Ok(None);
    }
    let head_digest = head
        .digest
        .as_deref()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "active head missing digest"))?;
    if let Some(pin) = saved_pin
        && let Some(orig) = &pin.original
        && orig.scope == *binding
        && orig.revision == head.revision
        && orig.digest == head_digest
    {
        return Ok(Some(OriginalFetchPlan::UsePinnedOriginal(orig.clone())));
    }
    if let MachineSharingReadHeadReply::Active {
        inline_version: Some(inline),
        ..
    } = reply
        && inline.scope == *binding
        && inline.revision == head.revision
        && inline.digest == head_digest
        && inline.validate().is_ok()
    {
        return Ok(Some(OriginalFetchPlan::UseInlineOriginal(
            inline.as_ref().clone(),
        )));
    }
    Ok(Some(OriginalFetchPlan::FetchVersion {
        revision: head.revision,
    }))
}

/// Durable per-resource high-water pin (never retains credentials or freshness).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingPin {
    pub head: MachineSharingHead,
    pub original: Option<MachineSharingV4>,
}

/// Lifecycle state of a retained outbound write request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingRequestState {
    Pending,
    Saved,
    Conflict,
    Removed,
}

/// Retained original request before commit (no credentials persisted).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingPendingRequest {
    pub scope: MachineSharingScope,
    pub request_id: String,
    pub intent_json: String,
    pub revision: u64,
    pub previous_digest: Option<String>,
    pub frame_hex: String,
    pub state: PendingRequestState,
}

/// RAM-only wall + monotonic clock stamp (`ClockPort`-sourced, never persisted).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MachineSharingClockStamp {
    pub wall_ms: EpochMs,
    pub mono_ms: MonotonicMs,
}

impl MachineSharingClockStamp {
    /// Captures the current wall and monotonic timestamps from an injected `ClockPort`.
    pub fn capture(clock: &dyn ClockPort) -> Self {
        Self {
            wall_ms: clock.now_epoch_ms(),
            mono_ms: clock.now_monotonic_ms(),
        }
    }

    /// Returns `true` iff both wall and monotonic clocks have not moved backward and
    /// elapsed time is strictly `< ttl_ms`.
    pub fn is_within(self, now: Self, ttl_ms: u64) -> bool {
        now.wall_ms >= self.wall_ms
            && now.wall_ms.saturating_sub_ms(self.wall_ms) < ttl_ms
            && now.mono_ms >= self.mono_ms
            && now.mono_ms.elapsed_since(self.mono_ms) < ttl_ms
    }
}

/// RAM-only cached policy entry (never serialized; guarded by `invalidation_epoch` and `<15m` TTL).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedCachedPolicy {
    pub head: MachineSharingHead,
    pub policy: MachineSharingPolicyBody,
    pub stamp: MachineSharingClockStamp,
}

/// Opaque read-start fence ensuring late in-flight reads never refill an invalidated cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadFence {
    pub invalidation_epoch: u64,
    pub started: MachineSharingClockStamp,
}

/// Passive RAM cache observation returned by `inspect_cache` (no clock read, no I/O).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MachineSharingCacheStats {
    pub cached_policies: usize,
    pub cached_execution_grants: usize,
}

/// Reasons an execution admission check was denied (`machine-sharing.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MachineExecutionDenialReason {
    LedgerUnverified,
    RequesterIneligible,
    TargetIneligible,
    TargetGenerationMismatch,
    PolicyUnavailable,
    PolicyUnverified,
    PolicyLedgerConflict,
    PolicyBindingMismatch,
    PolicySignerIneligible,
    MachineNotShared,
    ProjectNotShared,
    InvalidProject,
}

/// Reasons an execution admission check succeeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MachineExecutionAllowReason {
    Owner,
    Team,
}

/// Result of evaluating machine/project sharing authorization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "allowed", rename_all = "snake_case")]
pub enum MachineExecutionDecision {
    Allowed {
        reason: MachineExecutionAllowReason,
    },
    Denied {
        reason: MachineExecutionDenialReason,
    },
}

impl MachineExecutionDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }
}

/// Pure, `ClockPort`-driven `MachineSharingV4` state machine enforcing:
/// - Generation isolation (resources keyed by `(workspace, genesis, machine, owner, generation)`),
/// - Monotonic high-water pin persistence (refusing rollback, same-revision digest conflict, or
///   resurrection after terminal removal; permitting revision gaps),
/// - Inline head verification without persisting the inline body as part of the head,
/// - RAM-only `<15m` wall & monotonic freshness window + invalidation fence,
/// - 5s denial refresh cooldown and retained request identity before commit.
#[derive(Debug, Default)]
pub struct MachineSharingHostState {
    pins: BTreeMap<String, MachineSharingPin>,
    pending_requests: BTreeMap<String, BTreeMap<String, MachineSharingPendingRequest>>,
    cache: BTreeMap<String, VerifiedCachedPolicy>,
    denial_cooldowns: BTreeMap<String, MachineSharingClockStamp>,
    invalidation_epoch: u64,
    closed: bool,
}

impl MachineSharingHostState {
    /// Creates an empty `MachineSharingV4` host state machine.
    pub fn new() -> Self {
        Self::default()
    }

    /// Seeds a persisted pin (e.g. loaded from SQLite on restart) after validating its invariants.
    pub fn load_persisted_pin(&mut self, pin: MachineSharingPin) -> PortResult<()> {
        pin.head.validate()?;
        if let Some(orig) = &pin.original {
            let _digest = orig.validate()?;
            if orig.scope != pin.head.scope
                || pin.head.status != MachineSharingHeadStatus::Active
                || pin.head.revision != orig.revision
                || pin.head.digest.as_deref() != Some(orig.digest.as_str())
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "persisted pin original does not match pin head",
                ));
            }
        }
        let key = pin.head.scope.resource_key()?;
        self.pins.insert(key, pin);
        Ok(())
    }

    /// Returns the retained pin for `scope`, if any.
    pub fn pin(&self, scope: &MachineSharingScope) -> PortResult<Option<&MachineSharingPin>> {
        let key = scope.resource_key()?;
        Ok(self.pins.get(&key))
    }

    /// Updates the high-water pin monotonically, retiring any stale RAM cache entry for `scope`.
    ///
    /// Rejects rollback (`next.revision < prev.revision` unless `allow_superseded`), rejects
    /// same-revision digest mismatches, and rejects resurrection after `Removed`.
    pub fn update_pin(
        &mut self,
        next_head: MachineSharingHead,
        next_original: Option<MachineSharingV4>,
        allow_superseded: bool,
    ) -> PortResult<()> {
        if self.closed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine sharing host is closed",
            ));
        }
        next_head.validate()?;
        if let Some(orig) = &next_original {
            let _digest = orig.validate()?;
            if orig.scope != next_head.scope
                || next_head.status != MachineSharingHeadStatus::Active
                || orig.revision != next_head.revision
                || next_head.digest.as_deref() != Some(orig.digest.as_str())
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "original does not match active pin head",
                ));
            }
        }

        let key = next_head.scope.resource_key()?;
        if let Some(prev) = self.pins.get(&key) {
            if next_head.revision < prev.head.revision {
                if allow_superseded {
                    return Ok(());
                }
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "high-water pin rollback rejected: {} < {}",
                        next_head.revision, prev.head.revision
                    ),
                ));
            }
            if next_head.revision == prev.head.revision
                && (next_head.digest != prev.head.digest
                    || (prev.head.is_removed() && !next_head.is_removed()))
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "high-water pin conflict at equal revision",
                ));
            }
            if prev.head.is_removed() && !next_head.is_removed() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "removed machine sharing policy is terminal within generation",
                ));
            }
        }

        self.cache.remove(&key);
        self.pins.insert(
            key,
            MachineSharingPin {
                head: next_head,
                original: next_original,
            },
        );
        Ok(())
    }

    /// Captures a read-start fence (`invalidation_epoch` + wall/monotonic stamp) via `ClockPort`.
    pub fn begin_read(&self, clock: &dyn ClockPort) -> PortResult<ReadFence> {
        if self.closed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine sharing host is closed",
            ));
        }
        Ok(ReadFence {
            invalidation_epoch: self.invalidation_epoch,
            started: MachineSharingClockStamp::capture(clock),
        })
    }

    /// Validates an authenticated `readHead` reply against the local pin, verifying any
    /// inline original or fetching plan, and records terminal `Removed` heads in the pin.
    pub fn plan_read_from_head(
        &mut self,
        binding: &MachineSharingScope,
        reply: &MachineSharingReadHeadReply,
    ) -> PortResult<Option<OriginalFetchPlan>> {
        if self.closed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine sharing host is closed",
            ));
        }
        binding.validate()?;
        let key = binding.resource_key()?;
        let remote_head = extract_head_without_inline(reply)?;
        let saved = self.pins.get(&key).cloned();

        if let Some(saved_pin) = &saved {
            let Some(head) = &remote_head else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "remote head absent while local pin exists",
                ));
            };
            if &head.scope != binding {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "remote head scope mismatch",
                ));
            }
            if head.revision < saved_pin.head.revision
                || (head.revision == saved_pin.head.revision
                    && head.digest != saved_pin.head.digest)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "remote head regressed behind local pin",
                ));
            }
            if saved_pin.head.is_removed() && !head.is_removed() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "remote head active after terminal removal in same generation",
                ));
            }
        }

        match remote_head {
            None => Ok(None),
            Some(head) if head.is_removed() => {
                self.update_pin(head, None, false)?;
                Ok(None)
            }
            Some(_) => select_original_source(binding, reply, saved.as_ref()),
        }
    }

    /// Commits a verified active policy read into the pin and RAM cache iff the read fence
    /// was neither invalidated nor expired (`< 15m` on both wall and monotonic clocks).
    pub fn commit_verified_read(
        &mut self,
        clock: &dyn ClockPort,
        fence: ReadFence,
        expected_head: &MachineSharingHead,
        original: MachineSharingV4,
        policy: MachineSharingPolicyBody,
    ) -> PortResult<()> {
        if self.closed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine sharing host is closed",
            ));
        }
        if fence.invalidation_epoch != self.invalidation_epoch {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "read invalidated before cache refill",
            ));
        }
        let now = MachineSharingClockStamp::capture(clock);
        if !fence
            .started
            .is_within(now, MACHINE_SHARING_FRESHNESS_TTL_MS)
        {
            return Err(PortError::new(
                PortErrorKind::Timeout,
                "read-start window exceeded 15 minute freshness limit",
            ));
        }
        expected_head.validate()?;
        if expected_head.is_removed() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "cannot commit active policy under removed head",
            ));
        }
        let _digest = original.validate()?;
        if original.scope != expected_head.scope
            || original.revision != expected_head.revision
            || Some(original.digest.as_str()) != expected_head.digest.as_deref()
            || policy.scope != expected_head.scope
            || policy.revision != original.revision
            || policy.request_id != original.request_id
            || policy.previous_digest != original.previous_digest
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "policy body, original, and head metadata mismatch",
            ));
        }

        self.update_pin(expected_head.clone(), Some(original), false)?;
        let key = expected_head.scope.resource_key()?;
        self.cache.insert(
            key,
            VerifiedCachedPolicy {
                head: expected_head.clone(),
                policy,
                stamp: fence.started,
            },
        );
        Ok(())
    }

    /// Retains an outbound write original before commit; rejects conflicting rewrites or
    /// concurrent pending requests for the same resource.
    pub fn retain_pending_request(
        &mut self,
        request: MachineSharingPendingRequest,
        adopt_existing: bool,
    ) -> PortResult<MachineSharingPendingRequest> {
        if self.closed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "machine sharing host is closed",
            ));
        }
        request.scope.validate()?;
        let _rid: [u8; 16] = decode_hex_array(&request.request_id)?;
        let key = request.scope.resource_key()?;
        let bucket = self.pending_requests.entry(key).or_default();

        if let Some(existing) = bucket.get(&request.request_id) {
            if existing.intent_json != request.intent_json {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "requestId reused with different sharing intent",
                ));
            }
            if adopt_existing {
                return Ok(existing.clone());
            }
            if existing.frame_hex != request.frame_hex
                || existing.revision != request.revision
                || existing.previous_digest != request.previous_digest
                || (existing.state != PendingRequestState::Pending
                    && existing.state != request.state)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "requestId conflicts with previously retained original",
                ));
            }
        } else if bucket
            .values()
            .any(|row| row.state == PendingRequestState::Pending)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "another pending sharing request exists for this resource",
            ));
        }

        bucket.insert(request.request_id.clone(), request.clone());
        Ok(request)
    }

    /// Returns whether any pending request exists for `scope`.
    pub fn has_pending_request(&self, scope: &MachineSharingScope) -> PortResult<bool> {
        let key = scope.resource_key()?;
        Ok(self
            .pending_requests
            .get(&key)
            .is_some_and(|b| b.values().any(|r| r.state == PendingRequestState::Pending)))
    }

    /// Records or checks the 5-second denial refresh cooldown via `ClockPort`.
    pub fn should_refresh_denial(
        &mut self,
        scope: &MachineSharingScope,
        clock: &dyn ClockPort,
    ) -> PortResult<bool> {
        let key = scope.resource_key()?;
        let now = MachineSharingClockStamp::capture(clock);
        if let Some(prev) = self.denial_cooldowns.get(&key)
            && prev.is_within(now, MACHINE_SHARING_DENIAL_COOLDOWN_MS)
        {
            return Ok(false);
        }
        self.denial_cooldowns.insert(key, now);
        Ok(true)
    }

    /// Returns a fresh, verified cached policy body for `scope` if the cache is open,
    /// not pinned-removed, has no pending write, and is within the freshness TTL.
    pub fn cached_policy(
        &self,
        clock: &dyn ClockPort,
        scope: &MachineSharingScope,
    ) -> PortResult<Option<MachineSharingPolicyBody>> {
        if self.closed {
            return Ok(None);
        }
        scope.validate()?;
        let key = scope.resource_key()?;
        if let Some(pin) = self.pins.get(&key)
            && pin.head.is_removed()
        {
            return Ok(None);
        }
        if self.has_pending_request(scope)? {
            return Ok(None);
        }
        let Some(entry) = self.cache.get(&key) else {
            return Ok(None);
        };
        let now = MachineSharingClockStamp::capture(clock);
        if !entry.stamp.is_within(now, MACHINE_SHARING_FRESHNESS_TTL_MS) {
            return Ok(None);
        }
        if entry.policy.scope != *scope {
            return Ok(None);
        }
        Ok(Some(entry.policy.clone()))
    }

    /// Evaluates authorization against current RAM freshness (`< 15m` wall & monotonic via
    /// `ClockPort`) and retained pin state.
    ///
    /// - Same-owner membership returns `Allowed { Owner }` regardless of sharing cache/pin.
    /// - Pending local write or expired/absent cache falls back to `PolicyUnavailable` (unknown)
    ///   unless a removed pin makes denial known (`MachineNotShared`).
    pub fn authorize_from_cache(
        &self,
        clock: &dyn ClockPort,
        scope: &MachineSharingScope,
        requester_membership_id: &str,
        local_project_id: Option<&LocalProjectId>,
        cached_policy_verified: Option<&MachineSharingPolicyBody>,
    ) -> PortResult<MachineExecutionDecision> {
        if self.closed {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable,
            });
        }
        scope.validate()?;
        let _req_mem: [u8; 16] = decode_hex_array(requester_membership_id)?;
        if let Some(proj) = local_project_id {
            validate_non_empty_id(&proj.0, "localProjectId")?;
        }
        if requester_membership_id == scope.owner_membership_id {
            return Ok(MachineExecutionDecision::Allowed {
                reason: MachineExecutionAllowReason::Owner,
            });
        }
        let key = scope.resource_key()?;
        if let Some(pin) = self.pins.get(&key)
            && pin.head.is_removed()
        {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::MachineNotShared,
            });
        }
        if self.has_pending_request(scope)? {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable,
            });
        }

        let Some(entry) = self.cache.get(&key) else {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable,
            });
        };
        let now = MachineSharingClockStamp::capture(clock);
        if !entry.stamp.is_within(now, MACHINE_SHARING_FRESHNESS_TTL_MS) {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable,
            });
        }

        let policy = cached_policy_verified.unwrap_or(&entry.policy);
        if policy.scope != *scope {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyBindingMismatch,
            });
        }
        if !policy.shared_with_team {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::MachineNotShared,
            });
        }
        if let Some(proj) = local_project_id
            && !policy.projects.iter().any(|p| p == &proj.0)
        {
            return Ok(MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::ProjectNotShared,
            });
        }
        Ok(MachineExecutionDecision::Allowed {
            reason: MachineExecutionAllowReason::Team,
        })
    }

    /// Evaluates a verified pinned policy locally on offline/timeout/restart paths.
    ///
    /// A pinned denial (`MachineNotShared` / `ProjectNotShared`) stays known until a newer
    /// verified head replaces it; a pinned *grant* never authorizes offline execution.
    pub fn known_denial_from_pin(
        &self,
        scope: &MachineSharingScope,
        requester_membership_id: &str,
        local_project_id: Option<&LocalProjectId>,
        verified_pinned_policy: Option<&MachineSharingPolicyBody>,
    ) -> PortResult<Option<MachineExecutionDenialReason>> {
        scope.validate()?;
        if requester_membership_id == scope.owner_membership_id {
            return Ok(None);
        }
        let key = scope.resource_key()?;
        let Some(pin) = self.pins.get(&key) else {
            return Ok(None);
        };
        if pin.head.is_removed() {
            return Ok(Some(MachineExecutionDenialReason::MachineNotShared));
        }
        let Some(policy) = verified_pinned_policy else {
            return Ok(None);
        };
        if policy.scope != *scope || policy.revision != pin.head.revision {
            return Ok(None);
        }
        if !policy.shared_with_team {
            return Ok(Some(MachineExecutionDenialReason::MachineNotShared));
        }
        if let Some(proj) = local_project_id
            && !policy.projects.iter().any(|p| p == &proj.0)
        {
            return Ok(Some(MachineExecutionDenialReason::ProjectNotShared));
        }
        Ok(None)
    }

    /// Observes retained RAM objects only. Never reads a clock, triggers a refresh, or
    /// establishes authorization.
    pub fn inspect_cache(&self, machine_id: &MachineId) -> MachineSharingCacheStats {
        let mut stats = MachineSharingCacheStats::default();
        for entry in self.cache.values() {
            if &entry.policy.scope.machine_id != machine_id {
                continue;
            }
            stats.cached_policies += 1;
            if entry.policy.shared_with_team {
                stats.cached_execution_grants += 1;
            }
        }
        stats
    }

    /// Retires the RAM cache and advances the invalidation fence so in-flight reads
    /// started before invalidation can never refill the cache.
    pub fn invalidate(&mut self) {
        self.invalidation_epoch = self.invalidation_epoch.saturating_add(1);
        self.cache.clear();
        self.denial_cooldowns.clear();
    }

    /// Closes the host state, clearing all RAM caches and blocking subsequent operations.
    pub fn stop(&mut self) {
        self.closed = true;
        self.invalidate();
    }

    /// Returns distinct machine sharing generations currently pinned in storage.
    pub fn pinned_generations(&self, machine_id: &MachineId) -> BTreeSet<String> {
        self.pins
            .values()
            .filter(|pin| &pin.head.scope.machine_id == machine_id)
            .map(|pin| pin.head.scope.generation.clone())
            .collect()
    }
}

/// Canonical `content-v1` resource identifier for a `MachineSharingV4` policy head,
/// matching `machineSharingContentScope` in `packages/e2ee-core/src/internal/machine-sharing.ts`:
/// `"machine-access:<urlSafeBase64NoPad(machineId)>:<ownerMembershipId>:<generation>"`.
pub fn machine_sharing_resource(
    machine_id: &MachineId,
    owner_membership_id: &str,
    generation: &str,
) -> PortResult<String> {
    validate_non_empty_id(&machine_id.0, "machineId")?;
    let _owner: [u8; 16] = decode_hex_array(owner_membership_id)?;
    let _gen: [u8; 32] = decode_hex_array(generation)?;
    let encoded_machine = URL_SAFE_NO_PAD.encode(machine_id.0.as_bytes());
    Ok(format!(
        "machine-access:{encoded_machine}:{owner_membership_id}:{generation}"
    ))
}

fn map_content_err(err: ContentError) -> PortError {
    let kind = match err.kind {
        ContentErrorKind::Unauthorized | ContentErrorKind::PolicyMismatch => {
            PortErrorKind::Forbidden
        }
        ContentErrorKind::UnknownKey | ContentErrorKind::MissingProvider => {
            PortErrorKind::Unauthorized
        }
        ContentErrorKind::CryptoAuthFailed => PortErrorKind::Unauthorized,
        ContentErrorKind::Unsupported | ContentErrorKind::Protocol => PortErrorKind::InvalidInput,
    };
    PortError::new(kind, err.message)
}

/// Seals a `MachineSharingOuterEnvelope` CBOR payload inside `content-v1` (`ContentPurpose::DocUpdate`,
/// `MACHINE_SHARING_V4_DOMAIN` additional data, and [`machine_sharing_resource`]).
pub fn seal_machine_sharing_frame_v1_with_nonce(
    scope: &MachineSharingScope,
    epoch: u32,
    epoch_key: &[u8; 32],
    signer_device_id: &[u8; 32],
    p384_signing_key_bytes: &[u8],
    outer: &MachineSharingOuterEnvelope,
    nonce_bytes: &[u8; CONTENT_NONCE_BYTES],
) -> PortResult<Vec<u8>> {
    scope.validate()?;
    let genesis: [u8; 32] = decode_hex_array(&scope.genesis_hash)?;
    let resource = machine_sharing_resource(
        &scope.machine_id,
        &scope.owner_membership_id,
        &scope.generation,
    )?;
    let doc_key = derive_content_key_v1(
        epoch_key,
        &genesis,
        epoch,
        &resource,
        ContentPurpose::DocUpdate,
    )
    .map_err(map_content_err)?;
    let (signing_key, _signing_pk) =
        parse_p384_signing_key(p384_signing_key_bytes).map_err(map_content_err)?;
    let outer_cbor = Zeroizing::new(outer.encode_cbor()?);
    seal_content_v1_with_nonce(
        &doc_key,
        &genesis,
        epoch,
        &resource,
        ContentPurpose::DocUpdate,
        None,
        signer_device_id,
        &signing_key,
        MACHINE_SHARING_V4_DOMAIN,
        outer_cbor.as_slice(),
        nonce_bytes,
    )
    .map_err(map_content_err)
}

/// Opens and authenticates a `content-v1`-encrypted `MachineSharingV4` frame using [`machine_sharing_resource`],
/// `ContentPurpose::DocUpdate`, and `MACHINE_SHARING_V4_DOMAIN`, then decodes and verifies the inner
/// composite-signed [`MachineSharingOuterEnvelope`] and scope/signer binding.
pub fn open_machine_sharing_frame_v1<A, K>(
    scope: &MachineSharingScope,
    frame_bytes: &[u8],
    authorize_device: A,
    lookup_epoch_key: K,
    profile: &ProtocolProfile,
) -> PortResult<(
    MachineSharingOuterEnvelope,
    MachineSharingPolicyBody,
    [u8; 32],
)>
where
    A: FnOnce(u32, &[u8; 32]) -> PortResult<[u8; P384_PUBLIC_KEY_BYTES]>,
    K: FnOnce(u32) -> PortResult<Option<Zeroizing<[u8; 32]>>>,
{
    scope.validate()?;
    let genesis: [u8; 32] = decode_hex_array(&scope.genesis_hash)?;
    let resource = machine_sharing_resource(
        &scope.machine_id,
        &scope.owner_membership_id,
        &scope.generation,
    )?;

    let mut authorize_err: Option<PortError> = None;
    let mut key_err: Option<PortError> = None;

    let (plaintext, meta) = open_content_v1(
        frame_bytes,
        &genesis,
        &resource,
        ContentPurpose::DocUpdate,
        None,
        MACHINE_SHARING_V4_DOMAIN,
        |epoch, signer_device_id| match authorize_device(epoch, signer_device_id) {
            Ok(pk) => Ok(pk),
            Err(err) => {
                authorize_err = Some(err.clone());
                Err(ContentError {
                    kind: ContentErrorKind::Unauthorized,
                    message: err.message,
                })
            }
        },
        |epoch| match lookup_epoch_key(epoch) {
            Ok(Some(epoch_key)) => derive_content_key_v1(
                &epoch_key,
                &genesis,
                epoch,
                &resource,
                ContentPurpose::DocUpdate,
            ),
            Ok(None) => {
                let err = PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("missing workspace epoch key for epoch {epoch}"),
                );
                key_err = Some(err.clone());
                Err(ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: err.message,
                })
            }
            Err(err) => {
                key_err = Some(err.clone());
                Err(ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: err.message,
                })
            }
        },
    )
    .map_err(|content_err| {
        authorize_err
            .take()
            .or_else(|| key_err.take())
            .unwrap_or_else(|| map_content_err(content_err))
    })?;

    let plaintext = Zeroizing::new(plaintext);
    let (outer, policy) = MachineSharingOuterEnvelope::decode_and_verify(&plaintext, profile)?;
    if policy.scope != *scope {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "machine sharing policy body scope does not match content scope",
        ));
    }
    let body_signer: [u8; 32] = decode_hex_array(&policy.signer)?;
    if body_signer != meta.signer_pubkey {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "machine sharing policy signer disagrees with content-v1 signer device",
        ));
    }
    Ok((outer, policy, meta.signer_pubkey))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use loro_e2ee_core::pq_sig::{
        RND_LEN, composite_sign, derive_control_public_key, derive_device_p384_key,
        ed25519_public_key,
    };
    use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;

    fn test_scope(gen_byte: u8) -> MachineSharingScope {
        MachineSharingScope {
            workspace_id: WorkspaceId("ws-1".to_string()),
            genesis_hash: hex::encode([0x11u8; 32]),
            machine_id: MachineId("machine-1".to_string()),
            owner_membership_id: hex::encode([0x22u8; 16]),
            generation: hex::encode([gen_byte; 32]),
        }
    }

    fn test_policy(
        scope: MachineSharingScope,
        rev: u64,
        shared: bool,
        projects: Vec<&str>,
    ) -> MachineSharingPolicyBody {
        MachineSharingPolicyBody {
            scope,
            revision: rev,
            previous_digest: if rev == 1 {
                None
            } else {
                Some(hex::encode([0x44u8; 32]))
            },
            shared_with_team: shared,
            projects: projects.into_iter().map(String::from).collect(),
            signer: hex::encode([0x33u8; 32]),
            issued_at: 1_760_000_000_000,
            request_id: hex::encode([0x55u8; 16]),
            sessions: vec![MachineSharingSessionGrant {
                session_id: SessionId("sess-1".to_string()),
                audience: MachineSharingAudience::Team,
                level: MachineSharingSessionLevel::Read,
            }],
        }
    }

    fn make_original(scope: &MachineSharingScope, rev: u64, frame: &[u8]) -> MachineSharingV4 {
        MachineSharingV4 {
            version: MACHINE_SHARING_V4_VERSION,
            scope: scope.clone(),
            revision: rev,
            digest: hex::encode(Sha256::digest(frame)),
            previous_digest: if rev == 1 {
                None
            } else {
                Some(hex::encode([0x44u8; 32]))
            },
            request_id: hex::encode([0x55u8; 16]),
            frame_hex: hex::encode(frame),
        }
    }

    #[test]
    fn machine_sharing_v4_cbor_and_outer_composite_signature_roundtrip() {
        let profile = ProtocolProfile::lody_v1();
        let seed = [0x07u8; 32];
        let enc_seed = [0x08u8; 32];
        let tr_seed = [0x09u8; 32];
        let ctrl_pk = derive_control_public_key(&seed, &profile);
        let dev_p384 = derive_device_p384_key(&seed, &profile);
        let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
        let tr_pk = ed25519_public_key(&tr_seed);
        let dev_id = derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);

        let scope = test_scope(0xAA);
        let mut policy = test_policy(scope, 1, true, vec!["proj-b", "proj-a"]);
        policy.signer = hex::encode(dev_id);

        let cbor = policy.encode_cbor().expect("encode policy cbor");
        let decoded = MachineSharingPolicyBody::decode_cbor(&cbor).expect("decode policy cbor");
        assert_eq!(decoded.projects, vec!["proj-a", "proj-b"]);

        let sig = composite_sign(
            &seed,
            &profile,
            &[0u8; RND_LEN],
            MACHINE_SHARING_V4_DOMAIN,
            &cbor,
        )
        .expect("composite sign");
        let outer = MachineSharingOuterEnvelope {
            policy_bytes: cbor.clone(),
            control_public_key: ctrl_pk.to_vec(),
            device_signing_public_key: dev_p384.public_key().to_vec(),
            encryption_public_key: enc_pk.to_vec(),
            transport_public_key: tr_pk.to_vec(),
            composite_signature: sig.to_vec(),
        };
        let outer_bytes = outer.encode_cbor().expect("encode outer");
        let (_, verified_policy) =
            MachineSharingOuterEnvelope::decode_and_verify(&outer_bytes, &profile)
                .expect("verify outer envelope");
        assert_eq!(verified_policy.signer, hex::encode(dev_id));

        // Tampered policy bytes inside outer must fail composite verification.
        let mut tampered = outer;
        tampered.policy_bytes[0] ^= 1;
        let bad_bytes = tampered.encode_cbor().expect("encode tampered outer");
        assert!(MachineSharingOuterEnvelope::decode_and_verify(&bad_bytes, &profile).is_err());
    }

    #[test]
    fn machine_sharing_v4_enforces_generation_isolation_high_water_pin_and_terminal_removal() {
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut host = MachineSharingHostState::new();
        let gen_a = test_scope(0xAA);
        let gen_b = test_scope(0xBB);

        let orig_a2 = make_original(&gen_a, 2, b"frame-a2");
        let head_a2 = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 2,
            digest: Some(orig_a2.digest.clone()),
        };
        let policy_a2 = test_policy(gen_a.clone(), 2, true, vec!["proj-a"]);

        let fence = host.begin_read(&clock).expect("begin read");
        host.commit_verified_read(&clock, fence, &head_a2, orig_a2, policy_a2)
            .expect("commit rev 2");

        // Rollback to rev 1 in gen_a must fail.
        let orig_a1 = make_original(&gen_a, 1, b"frame-a1");
        let head_a1 = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 1,
            digest: Some(orig_a1.digest.clone()),
        };
        assert_eq!(
            host.update_pin(head_a1, Some(orig_a1), false)
                .expect_err("rollback rejected")
                .kind,
            PortErrorKind::Conflict
        );

        // Revision gap (rev 2 -> rev 5) is allowed.
        let orig_a5 = make_original(&gen_a, 5, b"frame-a5");
        let head_a5 = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 5,
            digest: Some(orig_a5.digest.clone()),
        };
        host.update_pin(head_a5, Some(orig_a5), false)
            .expect("revision gap allowed");

        // Equal revision with different digest must fail.
        let orig_a5_alt = make_original(&gen_a, 5, b"frame-a5-fork");
        let head_a5_alt = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 5,
            digest: Some(orig_a5_alt.digest.clone()),
        };
        assert_eq!(
            host.update_pin(head_a5_alt, Some(orig_a5_alt), false)
                .expect_err("same-rev digest mismatch")
                .kind,
            PortErrorKind::Conflict
        );

        // Generation B is completely isolated from Generation A's pin & cache.
        let team_member = hex::encode([0x99u8; 16]);
        let decision_b = host
            .authorize_from_cache(&clock, &gen_b, &team_member, None, None)
            .expect("auth gen_b");
        assert_eq!(
            decision_b,
            MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable
            }
        );

        // Terminal removal in gen_a cannot be resurrected in gen_a.
        let head_removed = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Removed,
            revision: 6,
            digest: Some(hex::encode([0x66u8; 32])),
        };
        host.update_pin(head_removed, None, false)
            .expect("remove gen_a");
        let orig_a7 = make_original(&gen_a, 7, b"frame-a7");
        let head_a7 = MachineSharingHead {
            scope: gen_a.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 7,
            digest: Some(orig_a7.digest.clone()),
        };
        assert_eq!(
            host.update_pin(head_a7, Some(orig_a7), false)
                .expect_err("resurrection after removal rejected")
                .kind,
            PortErrorKind::Conflict
        );
    }

    #[test]
    fn machine_sharing_v4_ram_freshness_under_15m_and_invalidation_fence() {
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut host = MachineSharingHostState::new();
        let scope = test_scope(0xCC);
        let team_member = hex::encode([0x99u8; 16]);
        let proj = LocalProjectId("proj-1".to_string());

        let orig = make_original(&scope, 1, b"frame-1");
        let head = MachineSharingHead {
            scope: scope.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 1,
            digest: Some(orig.digest.clone()),
        };
        let policy = test_policy(scope.clone(), 1, true, vec!["proj-1"]);

        // Start read A, then invalidate before commit -> late refill must be rejected.
        let stale_fence = host.begin_read(&clock).expect("stale fence");
        host.invalidate();
        assert_eq!(
            host.commit_verified_read(&clock, stale_fence, &head, orig.clone(), policy.clone())
                .expect_err("stale read after invalidate must not refill cache")
                .kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(host.inspect_cache(&scope.machine_id).cached_policies, 0);

        // Fresh read commits and authorizes within < 15 minutes.
        let fence = host.begin_read(&clock).expect("fresh fence");
        host.commit_verified_read(&clock, fence, &head, orig, policy)
            .expect("commit");
        assert_eq!(host.inspect_cache(&scope.machine_id).cached_policies, 1);
        assert_eq!(
            host.inspect_cache(&scope.machine_id)
                .cached_execution_grants,
            1
        );

        clock.advance_ms(MACHINE_SHARING_FRESHNESS_TTL_MS - 1);
        assert_eq!(
            host.authorize_from_cache(&clock, &scope, &team_member, Some(&proj), None)
                .expect("auth"),
            MachineExecutionDecision::Allowed {
                reason: MachineExecutionAllowReason::Team
            }
        );

        // Exactly at 15m (900_000 ms), RAM freshness expires -> PolicyUnavailable.
        clock.advance_ms(1);
        assert_eq!(
            host.authorize_from_cache(&clock, &scope, &team_member, Some(&proj), None)
                .expect("auth"),
            MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable
            }
        );

        // Same-owner execution succeeds independent of expired RAM cache.
        assert_eq!(
            host.authorize_from_cache(
                &clock,
                &scope,
                &scope.owner_membership_id,
                Some(&proj),
                None
            )
            .expect("owner auth"),
            MachineExecutionDecision::Allowed {
                reason: MachineExecutionAllowReason::Owner
            }
        );
    }

    #[test]
    fn machine_sharing_v4_validates_inline_head_and_never_persists_it_as_head() {
        let mut host = MachineSharingHostState::new();
        let scope = test_scope(0xDD);
        let inline = make_original(&scope, 3, b"inline-frame-3");
        let reply = MachineSharingReadHeadReply::Active {
            scope: scope.clone(),
            revision: 3,
            digest: inline.digest.clone(),
            inline_version: Some(Box::new(inline.clone())),
        };

        let head_only = extract_head_without_inline(&reply)
            .expect("extract")
            .expect("active head");
        assert_eq!(head_only.revision, 3);

        let plan = host
            .plan_read_from_head(&scope, &reply)
            .expect("plan")
            .expect("fetch plan");
        assert_eq!(plan, OriginalFetchPlan::UseInlineOriginal(inline));

        // Mismatched inline digest falls back to FetchVersion.
        let mut bad_inline = make_original(&scope, 3, b"other-frame");
        bad_inline.revision = 3;
        let bad_reply = MachineSharingReadHeadReply::Active {
            scope: scope.clone(),
            revision: 3,
            digest: hex::encode([0x12u8; 32]),
            inline_version: Some(Box::new(bad_inline)),
        };
        let fallback_plan = host
            .plan_read_from_head(&scope, &bad_reply)
            .expect("fallback plan")
            .expect("plan");
        assert_eq!(
            fallback_plan,
            OriginalFetchPlan::FetchVersion { revision: 3 }
        );
    }

    #[test]
    fn machine_sharing_v4_state_mutations_denial_cooldown_and_pending_request_identity() {
        let clock = VirtualClock::new(1_760_000_000_000);
        let mut host = MachineSharingHostState::new();
        let scope = test_scope(0xEE);

        // State transitions: enabling a project enables team sharing; turning machine off retains projects.
        let state0 = MachineSharingState::default();
        let state1 = update_machine_sharing_state(
            &state0,
            &MachineSharingChange::Project {
                local_project_id: LocalProjectId("proj-1".to_string()),
                shared_with_team: true,
            },
        )
        .expect("enable project");
        assert!(state1.shared_with_team);
        assert_eq!(state1.projects, vec!["proj-1"]);
        let state2 = update_machine_sharing_state(
            &state1,
            &MachineSharingChange::Machine {
                shared_with_team: false,
            },
        )
        .expect("disable machine");
        assert!(!state2.shared_with_team);
        assert_eq!(state2.projects, vec!["proj-1"]);

        // 5-second denial cooldown via ClockPort.
        assert!(host.should_refresh_denial(&scope, &clock).expect("first"));
        clock.advance_ms(MACHINE_SHARING_DENIAL_COOLDOWN_MS - 1);
        assert!(!host.should_refresh_denial(&scope, &clock).expect("cooled"));
        clock.advance_ms(1);
        assert!(host.should_refresh_denial(&scope, &clock).expect("elapsed"));

        // Clock moving backward immediately expires RAM freshness.
        let orig = make_original(&scope, 1, b"frame-backward");
        let head = MachineSharingHead {
            scope: scope.clone(),
            status: MachineSharingHeadStatus::Active,
            revision: 1,
            digest: Some(orig.digest.clone()),
        };
        let policy = test_policy(scope.clone(), 1, true, vec!["proj-1"]);
        let fence = host.begin_read(&clock).expect("fence");
        host.commit_verified_read(&clock, fence, &head, orig, policy)
            .expect("commit");
        clock.set_epoch_ms(1_760_000_000_000);
        let team_member = hex::encode([0x99u8; 16]);
        assert_eq!(
            host.authorize_from_cache(&clock, &scope, &team_member, None, None)
                .expect("auth"),
            MachineExecutionDecision::Denied {
                reason: MachineExecutionDenialReason::PolicyUnavailable
            }
        );

        // Pending request retention blocks conflicting requestId reuse without rebasing.
        let req = MachineSharingPendingRequest {
            scope: scope.clone(),
            request_id: hex::encode([0xAAu8; 16]),
            intent_json: "{\"kind\":\"machine\",\"sharedWithTeam\":true}".to_string(),
            revision: 2,
            previous_digest: Some(head.digest.clone().expect("digest")),
            frame_hex: hex::encode(b"frame-2"),
            state: PendingRequestState::Pending,
        };
        host.retain_pending_request(req.clone(), false)
            .expect("retain");
        let mut conflicting = req;
        conflicting.intent_json = "{\"kind\":\"machine\",\"sharedWithTeam\":false}".to_string();
        assert_eq!(
            host.retain_pending_request(conflicting, true)
                .expect_err("conflicting intent rejected")
                .kind,
            PortErrorKind::Conflict
        );
    }

    #[test]
    fn machine_sharing_content_v1_seal_open_roundtrips_and_rejects_raw_or_mismatched() {
        let profile = ProtocolProfile::lody_v1();
        let seed = [0x07u8; 32];
        let enc_seed = [0x08u8; 32];
        let tr_seed = [0x09u8; 32];
        let ctrl_pk = derive_control_public_key(&seed, &profile);
        let dev_p384 = derive_device_p384_key(&seed, &profile);
        let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
        let tr_pk = ed25519_public_key(&tr_seed);
        let dev_id = derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);

        let scope = MachineSharingScope {
            workspace_id: WorkspaceId("ws-1".to_string()),
            genesis_hash: hex::encode([0x11u8; 32]),
            machine_id: MachineId("machine:edge/1".to_string()),
            owner_membership_id: hex::encode([0x22u8; 16]),
            generation: hex::encode([0xAAu8; 32]),
        };
        assert_eq!(
            machine_sharing_resource(
                &scope.machine_id,
                &scope.owner_membership_id,
                &scope.generation,
            )
            .expect("resource"),
            format!(
                "machine-access:bWFjaGluZTplZGdlLzE:{}:{}",
                scope.owner_membership_id, scope.generation
            )
        );

        let mut policy = test_policy(scope.clone(), 1, true, vec!["proj-a"]);
        policy.signer = hex::encode(dev_id);
        let cbor = policy.encode_cbor().expect("policy cbor");
        let sig = composite_sign(
            &seed,
            &profile,
            &[0u8; RND_LEN],
            MACHINE_SHARING_V4_DOMAIN,
            &cbor,
        )
        .expect("sig");
        let outer = MachineSharingOuterEnvelope {
            policy_bytes: cbor,
            control_public_key: ctrl_pk.to_vec(),
            device_signing_public_key: dev_p384.public_key().to_vec(),
            encryption_public_key: enc_pk.to_vec(),
            transport_public_key: tr_pk.to_vec(),
            composite_signature: sig.to_vec(),
        };
        let raw_cbor = outer.encode_cbor().expect("raw cbor");

        let epoch_key = [0x42u8; 32];
        let sealed = seal_machine_sharing_frame_v1_with_nonce(
            &scope,
            3,
            &epoch_key,
            &dev_id,
            dev_p384.private_scalar().as_slice(),
            &outer,
            &[0x15u8; CONTENT_NONCE_BYTES],
        )
        .expect("seal v1 frame");

        // Raw plaintext CBOR must fail closed (Audit-5 6.2a).
        let raw_err = open_machine_sharing_frame_v1(
            &scope,
            &raw_cbor,
            |_epoch, _| Ok(*dev_p384.public_key()),
            |_epoch| Ok(Some(Zeroizing::new(epoch_key))),
            &profile,
        )
        .expect_err("raw cbor rejected");
        assert_eq!(raw_err.kind, PortErrorKind::Unauthorized);

        // Sealed content-v1 opens cleanly and binds signer & scope.
        let (_, opened_policy, signer) = open_machine_sharing_frame_v1(
            &scope,
            &sealed,
            |epoch, sid| {
                assert_eq!(epoch, 3);
                assert_eq!(sid, &dev_id);
                Ok(*dev_p384.public_key())
            },
            |epoch| {
                assert_eq!(epoch, 3);
                Ok(Some(Zeroizing::new(epoch_key)))
            },
            &profile,
        )
        .expect("open v1 frame");
        assert_eq!(signer, dev_id);
        assert_eq!(opened_policy.projects, vec!["proj-a"]);

        // Wrong machine_id fails resource authentication.
        let mut wrong_scope = scope.clone();
        wrong_scope.machine_id = MachineId("machine-other".to_string());
        let mismatch = open_machine_sharing_frame_v1(
            &wrong_scope,
            &sealed,
            |_epoch, _| Ok(*dev_p384.public_key()),
            |_epoch| Ok(Some(Zeroizing::new(epoch_key))),
            &profile,
        )
        .expect_err("mismatched machine scope must fail");
        assert_eq!(mismatch.kind, PortErrorKind::Unauthorized);
    }
}
