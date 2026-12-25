use crate::e2ee::{decode_base64url_unpadded, map_hpke_err};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit, Nonce};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::xwing_hpke::{
    EKM_LEN, ENC_LEN, FIXED_KEY_CT_LEN, FIXED_KEY_PT_LEN, PK_LEN, SEED_LEN, XWingSecretSeed,
    open_key, seal_key_with_ekm, validate_public_key,
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// Type discriminator for `rpc-secret` v2 public keys.
pub const RPC_SECRET_PUBLIC_KEY_V2_TYPE: &str = "rpc-secret-public-key-v2";

/// Type discriminator for `rpc-secret` v2 sealed envelopes.
pub const RPC_SECRET_ENVELOPE_V2_TYPE: &str = "rpc-secret-envelope-v2";

/// Post-quantum hybrid algorithm for `rpc-secret` v2 (X-Wing HPKE + ChaCha20-Poly1305).
pub const RPC_SECRET_V2_ALGORITHM: &str = "XWING-HPKE-CHACHA20POLY1305";

/// HPKE `info` parameter for `rpc-secret` v2.
pub const RPC_SECRET_V2_INFO: &[u8] = b"lody-machine-rpc-secret/v2\0";

/// Total byte overhead added by an X-Wing sealed box (`enc(1120) + wrappedKey(48) + tag(16)`).
pub const XWING_SEALED_BOX_OVERHEAD_BYTES: usize = ENC_LEN + FIXED_KEY_CT_LEN + 16;

/// Canonical unpadded base64url length of a 1216-byte X-Wing public key.
pub const XWING_PUBLIC_KEY_BASE64URL_LENGTH: usize = 1622;

/// Minimum unpadded base64url length of a valid v2 sealed envelope (`ceil(1184 * 4 / 3)`).
pub const RPC_SECRET_V2_MIN_SEALED_CHARS: usize = 1579;

/// Maximum unpadded base64url length of a v2 sealed envelope (`packages/shared/src/rpc-secret.ts`).
pub const RPC_SECRET_V2_MAX_SEALED_CHARS: usize = 16_384 + 1_600;

/// Maximum unpadded base64url length of a large v2 envelope (`AgentConfigSecretEnvelopeSchema`, 8 MiB).
pub const RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS: usize = 8 * 1024 * 1024;

/// Maximum key ID length in characters.
pub const RPC_SECRET_KEY_ID_MAX_CHARS: usize = 128;

const ZERO_NONCE: [u8; 12] = [0u8; 12];

fn is_valid_base64url_token(value: &str, min_len: usize, max_len: usize) -> bool {
    value.len() >= min_len
        && value.len() <= max_len
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Builds the exact `rpc-secret` v2 AAD:
/// UTF-8 `"rpc-secret-envelope-v2\0<keyId>\0<context>"`.
pub fn build_rpc_secret_v2_aad(key_id: &str, context: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        RPC_SECRET_ENVELOPE_V2_TYPE.len() + 1 + key_id.len() + 1 + context.len(),
    );
    out.extend_from_slice(RPC_SECRET_ENVELOPE_V2_TYPE.as_bytes());
    out.push(0);
    out.extend_from_slice(key_id.as_bytes());
    out.push(0);
    out.extend_from_slice(context.as_bytes());
    out
}

/// Seals `plaintext` into an X-Wing Sealed Box (`enc(1120) || wrappedKey(48) || chacha20poly1305(pt)`)
/// using caller-supplied deterministic `cek` (32 bytes) and `ekm` (64 bytes).
pub fn seal_xwing_sealed_box_with_entropy(
    public_key: &[u8],
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
    cek: &[u8; FIXED_KEY_PT_LEN],
    ekm: &[u8; EKM_LEN],
) -> PortResult<Vec<u8>> {
    validate_public_key(public_key).map_err(map_hpke_err)?;
    let wrapped = seal_key_with_ekm(public_key, ekm, info, aad, cek).map_err(map_hpke_err)?;
    let cipher = ChaCha20Poly1305::new(cek.into());
    let nonce = Nonce::from_slice(&ZERO_NONCE);
    let ct_and_tag = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| PortError::new(PortErrorKind::Internal, "ChaCha20-Poly1305 sealing failed"))?;

    let mut out = Vec::with_capacity(wrapped.len() + ct_and_tag.len());
    out.extend_from_slice(&wrapped);
    out.extend_from_slice(&ct_and_tag);
    Ok(out)
}

/// Seals `plaintext` into an X-Wing Sealed Box using OS CSPRNG entropy (`getrandom`).
pub fn seal_xwing_sealed_box(
    public_key: &[u8],
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> PortResult<Vec<u8>> {
    let mut cek = Zeroizing::new([0u8; FIXED_KEY_PT_LEN]);
    let mut ekm = Zeroizing::new([0u8; EKM_LEN]);
    getrandom::fill(cek.as_mut()).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("OS CSPRNG unavailable for sealed box CEK: {err}"),
        )
    })?;
    getrandom::fill(ekm.as_mut()).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("OS CSPRNG unavailable for sealed box EKM: {err}"),
        )
    })?;
    seal_xwing_sealed_box_with_entropy(public_key, info, aad, plaintext, &cek, &ekm)
}

/// Opens an X-Wing Sealed Box (`enc(1120) || wrappedKey(48) || chacha20poly1305(pt)`)
/// using the recipient's 32-byte seed and matching `info` + `aad`.
pub fn open_xwing_sealed_box(
    seed: &[u8; SEED_LEN],
    info: &[u8],
    aad: &[u8],
    sealed: &[u8],
) -> PortResult<Zeroizing<Vec<u8>>> {
    if sealed.len() < XWING_SEALED_BOX_OVERHEAD_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "sealed box length {} below minimum {}",
                sealed.len(),
                XWING_SEALED_BOX_OVERHEAD_BYTES
            ),
        ));
    }
    let (enc, rest) = sealed.split_at(ENC_LEN);
    let (wrapped_key, ct_and_tag) = rest.split_at(FIXED_KEY_CT_LEN);
    let cek = open_key(seed, enc, info, aad, wrapped_key).map_err(map_hpke_err)?;
    let cipher = ChaCha20Poly1305::new(cek.as_ref().into());
    let nonce = Nonce::from_slice(&ZERO_NONCE);
    let plaintext = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ct_and_tag,
                aad,
            },
        )
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "sealed box AEAD authentication failed",
            )
        })?;
    Ok(Zeroizing::new(plaintext))
}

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

impl RpcSecretPublicKeyV2 {
    /// Validates strict v2 discriminator, algorithm, keyId, and 1216-byte X-Wing key.
    /// Rejects any legacy v1 P-256 key.
    pub fn validate(&self) -> PortResult<[u8; PK_LEN]> {
        if self.kind != RPC_SECRET_PUBLIC_KEY_V2_TYPE {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported rpc-secret public key type '{}', expected '{RPC_SECRET_PUBLIC_KEY_V2_TYPE}'",
                    self.kind
                ),
            ));
        }
        if self.algorithm != RPC_SECRET_V2_ALGORITHM {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported rpc-secret algorithm '{}', expected '{RPC_SECRET_V2_ALGORITHM}'",
                    self.algorithm
                ),
            ));
        }
        if !is_valid_base64url_token(&self.key_id, 1, RPC_SECRET_KEY_ID_MAX_CHARS) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid rpc-secret keyId format",
            ));
        }
        if self.public_key.len() != XWING_PUBLIC_KEY_BASE64URL_LENGTH {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "expected {XWING_PUBLIC_KEY_BASE64URL_LENGTH}-char X-Wing publicKey, got {}",
                    self.public_key.len()
                ),
            ));
        }
        let decoded = decode_base64url_unpadded(&self.public_key, "rpc-secret publicKey")?;
        let arr: [u8; PK_LEN] = decoded.try_into().map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "rpc-secret publicKey must decode to 1216 bytes",
            )
        })?;
        validate_public_key(&arr).map_err(map_hpke_err)?;
        Ok(arr)
    }

    /// Parses and strictly validates JSON as a v2-only `RpcSecretPublicKeyV2`.
    pub fn from_json_str(raw: &str) -> PortResult<Self> {
        let parsed: Self = serde_json::from_str(raw).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid rpc-secret v2 public key JSON: {err}"),
            )
        })?;
        let _pk = parsed.validate()?;
        Ok(parsed)
    }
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

impl RpcSecretEnvelopeV2 {
    /// Validates strict v2 discriminator, algorithm, keyId, and sealed box base64url bounds.
    /// Rejects any legacy v1 P-256 envelope.
    pub fn validate(&self) -> PortResult<Vec<u8>> {
        self.validate_with_max_chars(RPC_SECRET_V2_MAX_SEALED_CHARS)
    }

    /// Validates strict v2 discriminator, algorithm, keyId, and sealed box base64url bounds
    /// with a caller-supplied maximum `sealed` length (e.g. [`RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS`]).
    pub fn validate_with_max_chars(&self, max_sealed_chars: usize) -> PortResult<Vec<u8>> {
        if self.kind != RPC_SECRET_ENVELOPE_V2_TYPE {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported rpc-secret envelope type '{}', expected '{RPC_SECRET_ENVELOPE_V2_TYPE}'",
                    self.kind
                ),
            ));
        }
        if self.algorithm != RPC_SECRET_V2_ALGORITHM {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported rpc-secret envelope algorithm '{}', expected '{RPC_SECRET_V2_ALGORITHM}'",
                    self.algorithm
                ),
            ));
        }
        if !is_valid_base64url_token(&self.key_id, 1, RPC_SECRET_KEY_ID_MAX_CHARS) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid rpc-secret envelope keyId format",
            ));
        }
        if !is_valid_base64url_token(
            &self.sealed,
            RPC_SECRET_V2_MIN_SEALED_CHARS,
            max_sealed_chars,
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid rpc-secret v2 sealed payload length or alphabet",
            ));
        }
        let raw = decode_base64url_unpadded(&self.sealed, "rpc-secret sealed")?;
        if raw.len() < XWING_SEALED_BOX_OVERHEAD_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "decoded rpc-secret sealed payload smaller than overhead",
            ));
        }
        Ok(raw)
    }

    /// Parses and strictly validates JSON as a v2-only `RpcSecretEnvelopeV2`.
    pub fn from_json_str(raw: &str) -> PortResult<Self> {
        let parsed: Self = serde_json::from_str(raw).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid rpc-secret v2 envelope JSON: {err}"),
            )
        })?;
        let _bytes = parsed.validate()?;
        Ok(parsed)
    }
}

/// Namespace marker for v2-only RPC secret negotiation and envelope handling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RpcSecretV2 {
    PublicKey(RpcSecretPublicKeyV2),
    Envelope(RpcSecretEnvelopeV2),
}

/// Ephemeral request-scoped `rpc-secret` v2 recipient holding a zeroize-on-drop X-Wing seed.
pub struct RpcSecretRecipientV2 {
    public_key: RpcSecretPublicKeyV2,
    seed: XWingSecretSeed,
    disposed: bool,
}

impl RpcSecretRecipientV2 {
    /// Generates a fresh random X-Wing recipient keypair and 16-byte random `keyId`.
    pub fn generate() -> PortResult<Self> {
        let mut seed_bytes = Zeroizing::new([0u8; SEED_LEN]);
        let mut key_id_bytes = [0u8; 16];
        getrandom::fill(seed_bytes.as_mut()).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("OS CSPRNG unavailable for rpc-secret seed: {err}"),
            )
        })?;
        getrandom::fill(&mut key_id_bytes).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("OS CSPRNG unavailable for rpc-secret keyId: {err}"),
            )
        })?;
        let key_id = URL_SAFE_NO_PAD.encode(key_id_bytes);
        Self::from_seed_and_key_id(*seed_bytes, key_id)
    }

    /// Creates a deterministic recipient from a 32-byte X-Wing seed and `keyId`.
    pub fn from_seed_and_key_id(seed_bytes: [u8; SEED_LEN], key_id: String) -> PortResult<Self> {
        if !is_valid_base64url_token(&key_id, 1, RPC_SECRET_KEY_ID_MAX_CHARS) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid rpc-secret keyId",
            ));
        }
        let seed = XWingSecretSeed::from_bytes(seed_bytes);
        let pk = seed.derive_public_key().map_err(map_hpke_err)?;
        let public_key = RpcSecretPublicKeyV2 {
            kind: RPC_SECRET_PUBLIC_KEY_V2_TYPE.to_string(),
            algorithm: RPC_SECRET_V2_ALGORITHM.to_string(),
            key_id,
            public_key: URL_SAFE_NO_PAD.encode(pk),
        };
        Ok(Self {
            public_key,
            seed,
            disposed: false,
        })
    }

    /// Returns the public key advertised to the sender.
    pub fn public_key(&self) -> &RpcSecretPublicKeyV2 {
        &self.public_key
    }

    /// Decrypts and authenticates an `RpcSecretEnvelopeV2` bound to `context`.
    pub fn decrypt(&self, envelope: &RpcSecretEnvelopeV2, context: &str) -> PortResult<String> {
        self.decrypt_with_max_chars(envelope, context, RPC_SECRET_V2_MAX_SEALED_CHARS)
    }

    /// Decrypts and authenticates an `RpcSecretEnvelopeV2` bound to `context` allowing up to `max_sealed_chars`.
    pub fn decrypt_with_max_chars(
        &self,
        envelope: &RpcSecretEnvelopeV2,
        context: &str,
        max_sealed_chars: usize,
    ) -> PortResult<String> {
        if self.disposed {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "rpc-secret recipient was disposed",
            ));
        }
        let sealed = envelope.validate_with_max_chars(max_sealed_chars)?;
        if envelope.key_id != self.public_key.key_id {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "rpc-secret recipient keyId mismatch",
            ));
        }
        let aad = build_rpc_secret_v2_aad(&envelope.key_id, context);
        let plaintext =
            open_xwing_sealed_box(self.seed.as_bytes(), RPC_SECRET_V2_INFO, &aad, &sealed)?;
        String::from_utf8(plaintext.to_vec()).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "rpc-secret decrypted payload is not valid UTF-8",
            )
        })
    }

    /// Zeroizes the secret seed and rejects any future `decrypt` calls.
    pub fn dispose(&mut self) {
        self.disposed = true;
        self.seed = XWingSecretSeed::from_bytes([0u8; SEED_LEN]);
    }
}

/// Encrypts `plaintext` to a validated `RpcSecretPublicKeyV2` under `context`.
pub fn encrypt_rpc_secret_v2(
    recipient_public_key: &RpcSecretPublicKeyV2,
    plaintext: &str,
    context: &str,
) -> PortResult<RpcSecretEnvelopeV2> {
    encrypt_rpc_secret_v2_with_max_chars(
        recipient_public_key,
        plaintext,
        context,
        RPC_SECRET_V2_MAX_SEALED_CHARS,
    )
}

/// Encrypts `plaintext` to a validated `RpcSecretPublicKeyV2` under `context` with a custom
/// maximum `sealed` length (e.g. [`RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS`]).
pub fn encrypt_rpc_secret_v2_with_max_chars(
    recipient_public_key: &RpcSecretPublicKeyV2,
    plaintext: &str,
    context: &str,
    max_sealed_chars: usize,
) -> PortResult<RpcSecretEnvelopeV2> {
    let pk = recipient_public_key.validate()?;
    let aad = build_rpc_secret_v2_aad(&recipient_public_key.key_id, context);
    let sealed = seal_xwing_sealed_box(&pk, RPC_SECRET_V2_INFO, &aad, plaintext.as_bytes())?;
    let env = RpcSecretEnvelopeV2 {
        kind: RPC_SECRET_ENVELOPE_V2_TYPE.to_string(),
        algorithm: RPC_SECRET_V2_ALGORITHM.to_string(),
        key_id: recipient_public_key.key_id.clone(),
        sealed: URL_SAFE_NO_PAD.encode(sealed),
    };
    let _validated = env.validate_with_max_chars(max_sealed_chars)?;
    Ok(env)
}

/// Deterministic variant of [`encrypt_rpc_secret_v2`] using caller-provided `cek` and `ekm`.
pub fn encrypt_rpc_secret_v2_with_entropy(
    recipient_public_key: &RpcSecretPublicKeyV2,
    plaintext: &str,
    context: &str,
    cek: &[u8; FIXED_KEY_PT_LEN],
    ekm: &[u8; EKM_LEN],
) -> PortResult<RpcSecretEnvelopeV2> {
    let pk = recipient_public_key.validate()?;
    let aad = build_rpc_secret_v2_aad(&recipient_public_key.key_id, context);
    let sealed = seal_xwing_sealed_box_with_entropy(
        &pk,
        RPC_SECRET_V2_INFO,
        &aad,
        plaintext.as_bytes(),
        cek,
        ekm,
    )?;
    let env = RpcSecretEnvelopeV2 {
        kind: RPC_SECRET_ENVELOPE_V2_TYPE.to_string(),
        algorithm: RPC_SECRET_V2_ALGORITHM.to_string(),
        key_id: recipient_public_key.key_id.clone(),
        sealed: URL_SAFE_NO_PAD.encode(sealed),
    };
    let _validated = env.validate()?;
    Ok(env)
}

/// Secret context for `machine/acp-authenticate` (`packages/loro-streams-rpc/src/rpc-secret.ts`).
pub fn machine_acp_authorization_code_secret_context(
    workspace_id: &str,
    machine_id: &str,
    authentication_request_id: &str,
) -> String {
    format!("machine/acp-authenticate\0{workspace_id}\0{machine_id}\0{authentication_request_id}")
}

/// Secret context for `machine/acp-authenticate-input`.
pub fn machine_acp_authentication_input_secret_context(
    workspace_id: &str,
    machine_id: &str,
    authentication_request_id: &str,
    interaction_id: &str,
) -> String {
    format!(
        "machine/acp-authenticate-input\0{workspace_id}\0{machine_id}\0{authentication_request_id}\0{interaction_id}"
    )
}

/// Secret context for `ios-simulator/control` viewer URLs.
pub fn ios_simulator_viewer_secret_context(
    workspace_id: &str,
    machine_id: &str,
    session_id: &str,
    request_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "ios-simulator/control",
        workspace_id,
        machine_id,
        session_id,
        request_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("context JSON failed: {err}"),
        )
    })
}

/// Secret context for `android-emulator/control` viewer URLs.
pub fn android_emulator_viewer_secret_context(
    workspace_id: &str,
    machine_id: &str,
    session_id: &str,
    request_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "android-emulator/control",
        workspace_id,
        machine_id,
        session_id,
        request_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("context JSON failed: {err}"),
        )
    })
}

/// Secret context for `session/automation-control` responses.
pub fn automation_response_secret_context(
    workspace_id: &str,
    machine_id: &str,
    session_id: &str,
    request_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "session/automation-control",
        workspace_id,
        machine_id,
        session_id,
        request_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("context JSON failed: {err}"),
        )
    })
}

/// Associated data for separately encrypted ACP interaction authentication input (`e2ee-rpc.ts`).
pub fn e2ee_acp_interaction_input_context(
    workspace_id: &str,
    machine_id: &str,
    requester_device: &str,
    interaction_request_id: &str,
    interaction_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "lody-e2ee-acp-input-v1",
        workspace_id,
        machine_id,
        requester_device,
        interaction_request_id,
        interaction_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("context JSON failed: {err}"),
        )
    })
}

/// Associated data for ACP interaction progress/results encrypted to the initiating device.
pub fn e2ee_acp_interaction_response_context(
    workspace_id: &str,
    machine_id: &str,
    requester_device: &str,
    interaction_request_id: &str,
    request_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "lody-e2ee-acp-response-v1",
        workspace_id,
        machine_id,
        requester_device,
        interaction_request_id,
        request_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("context JSON failed: {err}"),
        )
    })
}

/// Associated data of both `machine/agent-config` envelopes (`operation` or `outcome`),
/// matching `agentConfigExchangeContext` in `packages/shared/src/agent-config-control.ts`.
pub fn agent_config_exchange_context(
    direction: &str,
    workspace_id: &str,
    machine_id: &str,
    requester_device: &str,
    exchange_id: &str,
) -> PortResult<String> {
    let tag = match direction {
        "operation" => "lody-e2ee-agent-config-operation-v1",
        "outcome" => "lody-e2ee-agent-config-outcome-v1",
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported agent-config exchange direction '{other}'"),
            ));
        }
    };
    serde_json::to_string(&(tag, workspace_id, machine_id, requester_device, exchange_id)).map_err(
        |err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("context JSON failed: {err}"),
            )
        },
    )
}

/// Same-machine IPC methods that MUST NEVER be admitted on the encrypted remote feature channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum E2eeLocalOnlyMethod {
    IosSimulatorAgentControl,
    AndroidEmulatorAgentControl,
    McpListTools,
    McpAuthentication,
    SessionCallTool,
    SessionGetActiveInvocationContext,
    FileResolveLocal,
    SessionDispatchTurn,
    SessionPreviewEndpointAcquire,
    SessionPreviewEndpointRelease,
    CodeCollabV3Context,
}

impl E2eeLocalOnlyMethod {
    /// Returns the wire RPC method name matching `E2eeLocalOnlyMethod` in `e2ee-rpc.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IosSimulatorAgentControl => "ios-simulator/agent-control",
            Self::AndroidEmulatorAgentControl => "android-emulator/agent-control",
            Self::McpListTools => "mcp/list-tools",
            Self::McpAuthentication => "mcp/authentication",
            Self::SessionCallTool => "session/call-tool",
            Self::SessionGetActiveInvocationContext => "session/get-active-invocation-context",
            Self::FileResolveLocal => "file/resolve-local",
            Self::SessionDispatchTurn => "session/dispatch-turn",
            Self::SessionPreviewEndpointAcquire => "session/preview-endpoint-acquire",
            Self::SessionPreviewEndpointRelease => "session/preview-endpoint-release",
            Self::CodeCollabV3Context => "code-collab/v3-context",
        }
    }
}

/// Exhaustive 11-entry remote denial table (`E2eeLocalOnlyMethod` in `e2ee-rpc.ts`).
pub const E2EE_LOCAL_ONLY_METHODS: [E2eeLocalOnlyMethod; 11] = [
    E2eeLocalOnlyMethod::IosSimulatorAgentControl,
    E2eeLocalOnlyMethod::AndroidEmulatorAgentControl,
    E2eeLocalOnlyMethod::McpListTools,
    E2eeLocalOnlyMethod::McpAuthentication,
    E2eeLocalOnlyMethod::SessionCallTool,
    E2eeLocalOnlyMethod::SessionGetActiveInvocationContext,
    E2eeLocalOnlyMethod::FileResolveLocal,
    E2eeLocalOnlyMethod::SessionDispatchTurn,
    E2eeLocalOnlyMethod::SessionPreviewEndpointAcquire,
    E2eeLocalOnlyMethod::SessionPreviewEndpointRelease,
    E2eeLocalOnlyMethod::CodeCollabV3Context,
];

/// Returns `true` iff `method` is in the 11-method local-only remote-denial table.
pub fn is_e2ee_local_only_method(method: &str) -> bool {
    E2EE_LOCAL_ONLY_METHODS.iter().any(|m| m.as_str() == method)
}

/// Execution lane for an admitted E2EE feature RPC (`read` needs no execution journal; `write` claims one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum E2eeRpcLane {
    Read,
    Write,
}

/// Authorization scope deciding who may sign/invoke an E2EE feature RPC (`e2ee-rpc.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum E2eeRpcScope {
    Machine,
    SessionRead,
    Session,
    Project,
}

/// Policy descriptor for an admitted E2EE feature RPC method.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeRpcPolicy {
    pub lane: E2eeRpcLane,
    pub scope: E2eeRpcScope,
    pub remote_control: bool,
    pub owner_only: bool,
}

impl E2eeRpcPolicy {
    const fn new(lane: E2eeRpcLane, scope: E2eeRpcScope) -> Self {
        Self {
            lane,
            scope,
            remote_control: false,
            owner_only: false,
        }
    }

    const fn with_remote_control(mut self) -> Self {
        self.remote_control = true;
        self
    }

    const fn with_owner_only(mut self) -> Self {
        self.owner_only = true;
        self
    }
}

const MACHINE_READ: E2eeRpcPolicy = E2eeRpcPolicy::new(E2eeRpcLane::Read, E2eeRpcScope::Machine);
const MACHINE_WRITE: E2eeRpcPolicy = E2eeRpcPolicy::new(E2eeRpcLane::Write, E2eeRpcScope::Machine);
const SESSION_READ: E2eeRpcPolicy =
    E2eeRpcPolicy::new(E2eeRpcLane::Read, E2eeRpcScope::SessionRead);
const PROJECT_READ: E2eeRpcPolicy = E2eeRpcPolicy::new(E2eeRpcLane::Read, E2eeRpcScope::Project);
const SESSION_WRITE: E2eeRpcPolicy = E2eeRpcPolicy::new(E2eeRpcLane::Write, E2eeRpcScope::Session);
const SESSION_CONTROL: E2eeRpcPolicy =
    E2eeRpcPolicy::new(E2eeRpcLane::Write, E2eeRpcScope::Session).with_remote_control();

/// Complete `E2EE_RPC_POLICIES` table matching `packages/shared/src/e2ee-rpc.ts` (79 methods).
pub const E2EE_RPC_POLICIES: [(&str, E2eeRpcPolicy); 79] = [
    ("plugin/control", MACHINE_WRITE),
    ("plugin/catalog", MACHINE_WRITE),
    ("plugin/session-create", MACHINE_WRITE),
    ("plugin/query", MACHINE_WRITE),
    ("plugin/mutate", MACHINE_WRITE),
    ("plugin/attachment-search", MACHINE_WRITE),
    ("plugin/attachment-resolve", MACHINE_WRITE),
    ("session/live-status", SESSION_READ),
    ("code-collab/open-diff-manifest", SESSION_READ),
    ("code-collab/read-blob", SESSION_READ),
    ("code-collab/v3-diff", SESSION_READ),
    ("code-collab/v3-diff-read", SESSION_READ),
    ("machine/status", MACHINE_READ),
    ("machine/ping", MACHINE_READ),
    ("machine/resolve-fork-claim", MACHINE_READ),
    (
        "machine/list-fork-conflicts",
        MACHINE_READ.with_owner_only(),
    ),
    ("machine/acp-binary-status", MACHINE_READ),
    ("file/preview", MACHINE_READ),
    ("file/download-chunk", MACHINE_READ),
    ("file/list-dir", MACHINE_READ.with_remote_control()),
    ("code-collab/open-text", MACHINE_READ),
    ("code-collab/refresh-text", MACHINE_READ),
    ("code-collab/search-files", MACHINE_READ),
    ("code-collab/list-dir", MACHINE_READ),
    ("code-collab/check-paths", MACHINE_READ),
    ("code-collab/v3-query", MACHINE_READ),
    ("code-collab/v3-read", MACHINE_READ),
    ("code-collab/v3-save", MACHINE_WRITE),
    ("code-collab/lsp-definition", MACHINE_READ),
    ("code-collab/lsp-references", MACHINE_READ),
    ("local-project/list-branches", PROJECT_READ),
    (
        "local-project/git-state",
        PROJECT_READ.with_remote_control(),
    ),
    (
        "project/probe-local-member",
        PROJECT_READ.with_remote_control(),
    ),
    ("session/fork", SESSION_WRITE),
    ("session/generate-title", SESSION_WRITE),
    ("session/cancel", SESSION_CONTROL),
    ("session/terminate", SESSION_CONTROL),
    ("session/steer", SESSION_CONTROL),
    ("session/goal", SESSION_CONTROL),
    ("session/withdraw-input", SESSION_CONTROL),
    ("session/edit-and-resend", MACHINE_WRITE),
    ("ios-simulator/control", MACHINE_WRITE.with_remote_control()),
    (
        "android-emulator/control",
        MACHINE_WRITE.with_remote_control(),
    ),
    ("session/preview-create", SESSION_WRITE),
    ("session/preview-revoke", SESSION_WRITE),
    ("session/preview-status", SESSION_WRITE),
    ("machine/acp-interaction", MACHINE_WRITE),
    ("machine/agent-config", MACHINE_WRITE),
    ("sorbet/credentials-list", MACHINE_WRITE.with_owner_only()),
    ("sorbet/credentials-logout", MACHINE_WRITE.with_owner_only()),
    ("sorbet/providers-list", MACHINE_WRITE.with_owner_only()),
    ("sorbet/providers-create", MACHINE_WRITE.with_owner_only()),
    ("sorbet/providers-update", MACHINE_WRITE.with_owner_only()),
    ("sorbet/providers-delete", MACHINE_WRITE.with_owner_only()),
    ("sorbet/providers-refresh", MACHINE_WRITE.with_owner_only()),
    ("sorbet/models-list", MACHINE_WRITE.with_owner_only()),
    (
        "sorbet/provider-endpoints-list",
        MACHINE_WRITE.with_owner_only(),
    ),
    (
        "sorbet/provider-endpoints-set",
        MACHINE_WRITE.with_owner_only(),
    ),
    (
        "sorbet/provider-endpoints-reset",
        MACHINE_WRITE.with_owner_only(),
    ),
    (
        "sorbet/local-providers-probe",
        MACHINE_WRITE.with_owner_only(),
    ),
    ("sorbet/host-settings-get", MACHINE_WRITE.with_owner_only()),
    (
        "sorbet/host-settings-update",
        MACHINE_WRITE.with_owner_only(),
    ),
    ("sorbet/plugins-scan", MACHINE_WRITE.with_owner_only()),
    ("sorbet/plugins-config-get", MACHINE_WRITE.with_owner_only()),
    (
        "sorbet/plugins-config-update",
        MACHINE_WRITE.with_owner_only(),
    ),
    (
        "sorbet/plugins-entry-configure",
        MACHINE_WRITE.with_owner_only(),
    ),
    ("code-collab/get-file-index", MACHINE_WRITE),
    ("code-collab/save-text", MACHINE_WRITE),
    ("code-collab/open-current-diff", MACHINE_WRITE),
    ("code-collab/open-all-changes-diff", MACHINE_WRITE),
    ("code-collab/open-turn-diff", MACHINE_WRITE),
    ("code-collab/init-directory", MACHINE_WRITE),
    ("local-project/control", MACHINE_WRITE.with_remote_control()),
    ("machine/memory", MACHINE_WRITE.with_remote_control()),
    (
        "machine/memory-repo",
        MACHINE_WRITE.with_remote_control().with_owner_only(),
    ),
    (
        "machine/git-host-control",
        MACHINE_WRITE.with_remote_control(),
    ),
    ("machine/pi-extensions", MACHINE_WRITE.with_remote_control()),
    (
        "machine/acp-binary-install",
        MACHINE_WRITE.with_remote_control(),
    ),
    (
        "machine/provider-rate-limits-refresh",
        MACHINE_WRITE.with_remote_control(),
    ),
];

/// Looks up the policy for an admitted remote E2EE RPC method. Returns `None` (fail-closed)
/// for all 10 `E2eeLocalOnlyMethod`s and any unknown method.
pub fn e2ee_rpc_policy(method: &str) -> Option<E2eeRpcPolicy> {
    if is_e2ee_local_only_method(method) {
        return None;
    }
    E2EE_RPC_POLICIES
        .iter()
        .find_map(|(name, policy)| (*name == method).then_some(*policy))
}

pub fn is_e2ee_feature_method(method: &str) -> bool {
    e2ee_rpc_policy(method).is_some()
}

pub fn is_e2ee_remote_control_method(method: &str) -> bool {
    e2ee_rpc_policy(method).is_some_and(|p| p.remote_control)
}

pub fn is_e2ee_project_scoped_method(method: &str) -> bool {
    e2ee_rpc_policy(method).is_some_and(|p| p.scope == E2eeRpcScope::Project)
}

pub fn is_e2ee_read_query(method: &str) -> bool {
    e2ee_rpc_policy(method).is_some_and(|p| p.lane == E2eeRpcLane::Read)
}

/// Closed set of Code Collab v3 methods carried on the E2EE Feature RPC plane (spec §2, §3, §6).
/// Includes reserved body/content and save methods so single-chunk/single-frame and 256 KiB
/// envelope metering apply uniformly. `code-collab/v3-context` is local-only and never appears here.
pub const CODE_COLLAB_V3_E2EE_METHODS: [&str; 5] = [
    "code-collab/v3-query",
    "code-collab/v3-read",
    "code-collab/v3-diff",
    "code-collab/v3-diff-read",
    "code-collab/v3-save",
];

/// Returns `true` iff `method` is one of the 5 remote E2EE Code Collab v3 methods.
pub fn is_code_collab_v3_e2ee_method(method: &str) -> bool {
    CODE_COLLAB_V3_E2EE_METHODS.contains(&method)
}

/// Maximum full application envelope bytes per direction for Code Collab v3 (256 KiB).
pub const E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES: usize = 256 * 1024;
/// Compact `{id,frame}` JSON with 32-hex `id` and empty `frame`: `{"id":"<32hex>","frame":""}` = 52 bytes.
pub const E2EE_CODE_COLLAB_V3_STREAMS_ENVELOPE_OVERHEAD_BYTES: usize = 52;
/// Maximum sealed content-v1 frame bytes fitting in a 262,144-byte `{id,frame}` hex envelope.
pub const E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES: usize = 131_046;
/// Content-v1 frame overhead: 39 prefix + 24 nonce + 16 AEAD tag + 96 P-384 signature = 175 bytes.
pub const E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES: usize = 175;
/// Purpose-8 RPC request header without method string: 1 + 16 + 8 + 2 + 4 = 31 bytes.
pub const E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES: usize = 31;
/// Purpose-9 RPC response header: 1 + 16 + 32 + 1 + 4 + 4 = 58 bytes.
pub const E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES: usize = 58;
/// Feature part/page header: 4-byte index/totalPages + 4-byte count/totalBytes = 8 bytes.
pub const E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES: usize = 8;
/// Maximum UTF-8 JSON bytes of `LocalMachineRpcResponse` fitting in one E2EE v3 response envelope.
pub const E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES: usize =
    E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES
        - E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES
        - E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES
        - E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES;

/// Exact UTF-8 bytes of compact `{"id":"<32hex>","frame":"<hex>"}` for `sealed_frame_bytes`.
#[must_use]
pub const fn e2ee_code_collab_v3_sealed_envelope_bytes(sealed_frame_bytes: usize) -> Option<usize> {
    match sealed_frame_bytes.checked_mul(2) {
        Some(hex_len) => hex_len.checked_add(E2EE_CODE_COLLAB_V3_STREAMS_ENVELOPE_OVERHEAD_BYTES),
        None => None,
    }
}

/// Exact final `{id,frame}` envelope UTF-8 bytes for a single-chunk E2EE v3 request.
#[must_use]
pub const fn e2ee_code_collab_v3_request_envelope_bytes(
    method_bytes: usize,
    input_json_utf8_bytes: usize,
) -> Option<usize> {
    let Some(n) = E2EE_CODE_COLLAB_V3_REQUEST_HEADER_BASE_BYTES.checked_add(method_bytes) else {
        return None;
    };
    let Some(n) = n.checked_add(E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES) else {
        return None;
    };
    let Some(body_bytes) = n.checked_add(input_json_utf8_bytes) else {
        return None;
    };
    let Some(sealed_bytes) =
        body_bytes.checked_add(E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES)
    else {
        return None;
    };
    e2ee_code_collab_v3_sealed_envelope_bytes(sealed_bytes)
}

/// Exact final `{id,frame}` envelope UTF-8 bytes for a single-terminal-frame E2EE v3 response.
#[must_use]
pub const fn e2ee_code_collab_v3_response_envelope_bytes(
    outcome_json_utf8_bytes: usize,
) -> Option<usize> {
    let Some(n) = E2EE_CODE_COLLAB_V3_CONTENT_FRAME_OVERHEAD_BYTES
        .checked_add(E2EE_CODE_COLLAB_V3_RESPONSE_HEADER_BYTES)
    else {
        return None;
    };
    let Some(n) = n.checked_add(E2EE_CODE_COLLAB_V3_PART_HEADER_BYTES) else {
        return None;
    };
    let Some(sealed_bytes) = n.checked_add(outcome_json_utf8_bytes) else {
        return None;
    };
    e2ee_code_collab_v3_sealed_envelope_bytes(sealed_bytes)
}

/// Fail-closed authorization gate for any remote E2EE RPC invocation.
///
/// Rejects:
/// - All 10 `E2eeLocalOnlyMethod`s (with `Forbidden`),
/// - Unknown methods (with `Forbidden`),
/// - `ownerOnly` methods invoked by a non-owner (with `Forbidden`),
/// - `remoteControl` methods when the target does not advertise `e2eeRemoteControl`
///   (with `CapabilityUnavailable`).
pub fn authorize_remote_e2ee_rpc(
    method: &str,
    caller_is_owner: bool,
    target_supports_remote_control: bool,
) -> PortResult<E2eeRpcPolicy> {
    if is_e2ee_local_only_method(method) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("method '{method}' is local-only and forbidden on encrypted remote RPC"),
        ));
    }
    let Some(policy) = e2ee_rpc_policy(method) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("method '{method}' is not admitted on encrypted remote RPC"),
        ));
    };
    if policy.owner_only && !caller_is_owner {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_machine_not_owned",
        ));
    }
    if policy.remote_control && !target_supports_remote_control {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("method '{method}' requires target e2eeRemoteControl capability"),
        ));
    }
    Ok(policy)
}

/// Extracted resource target used to authorize an E2EE feature request (`e2eeFeatureTarget`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum E2eeFeatureTarget {
    Machine,
    SessionRead { session_id: String },
    Session { session_id: String },
    Project { local_project_id: String },
}

/// Extracts the authorization target from `(method, params)` matching `e2eeFeatureTarget` in `e2ee-rpc.ts`.
pub fn e2ee_feature_target(method: &str, params: &serde_json::Value) -> E2eeFeatureTarget {
    let scope = e2ee_rpc_policy(method)
        .map(|p| p.scope)
        .unwrap_or(E2eeRpcScope::Machine);
    if scope == E2eeRpcScope::Project
        && let Some(local_project_id) = params.get("localProjectId").and_then(|v| v.as_str())
    {
        return E2eeFeatureTarget::Project {
            local_project_id: local_project_id.to_string(),
        };
    }
    if matches!(scope, E2eeRpcScope::Session | E2eeRpcScope::SessionRead) {
        let session_id = params
            .get("sourceSessionId")
            .and_then(|v| v.as_str())
            .or_else(|| params.get("sessionId").and_then(|v| v.as_str()));
        if let Some(sid) = session_id {
            return match scope {
                E2eeRpcScope::SessionRead => E2eeFeatureTarget::SessionRead {
                    session_id: sid.to_string(),
                },
                E2eeRpcScope::Session => E2eeFeatureTarget::Session {
                    session_id: sid.to_string(),
                },
                _ => E2eeFeatureTarget::Machine,
            };
        }
    }
    E2eeFeatureTarget::Machine
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee::decode_hex_array;
    use std::collections::BTreeSet;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ShareDeliveryVectors {
        hpke_info: String,
        valid_cases: Vec<ShareDeliveryValidCase>,
        invalid_cases: Vec<ShareDeliveryInvalidCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ShareDeliveryValidCase {
        name: String,
        share_request_id: String,
        secret: String,
        xwing_seed: String,
        xwing_public_key: String,
        aad_utf8: String,
        envelope: ShareDeliveryEnvelope,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ShareDeliveryInvalidCase {
        name: String,
        xwing_seed: String,
        decrypt_request_id: String,
        envelope: ShareDeliveryEnvelope,
    }

    #[derive(Deserialize)]
    struct ShareDeliveryEnvelope {
        origin: String,
        sealed: String,
    }

    #[test]
    fn xwing_sealed_box_cross_verifies_share_delivery_v2_golden_vectors() {
        let raw = include_str!(
            "../../../../../../packages/e2ee-core/test/session-share-delivery-v2-vector.json"
        );
        let vectors: ShareDeliveryVectors =
            serde_json::from_str(raw).expect("parse share-delivery-v2 vectors");
        let info = vectors.hpke_info.as_bytes();

        for case in &vectors.valid_cases {
            let seed: [u8; 32] = decode_hex_array(&case.xwing_seed).expect("seed");
            let expected_pk: [u8; PK_LEN] = decode_hex_array(&case.xwing_public_key).expect("pk");
            let derived_pk = XWingSecretSeed::from_bytes(seed)
                .derive_public_key()
                .expect("derive pk");
            assert_eq!(derived_pk, expected_pk, "{}", case.name);

            let sealed = hex::decode(&case.envelope.sealed).expect("sealed hex");
            let opened = open_xwing_sealed_box(&seed, info, case.aad_utf8.as_bytes(), &sealed)
                .expect("open valid sealed box");
            assert_eq!(&**opened, case.secret.as_bytes(), "{}", case.name);
        }

        for case in &vectors.invalid_cases {
            if case.name == "non-hex-secret-plaintext" {
                continue;
            }
            let seed: [u8; 32] = decode_hex_array(&case.xwing_seed).expect("seed");
            let sealed = hex::decode(&case.envelope.sealed).expect("sealed hex");
            let aad = serde_json::to_string(&(
                "lody-share-delivery-v2",
                &case.decrypt_request_id,
                &case.envelope.origin,
            ))
            .expect("aad");
            assert!(
                open_xwing_sealed_box(&seed, info, aad.as_bytes(), &sealed).is_err(),
                "expected open failure for {}",
                case.name
            );
        }
        // Keep compiler happy about share_request_id field used for fixture documentation.
        assert!(!vectors.valid_cases[0].share_request_id.is_empty());
    }

    #[test]
    fn rpc_secret_v2_roundtrip_and_strict_v1_rejection() {
        let seed = [0x42u8; SEED_LEN];
        let mut recipient =
            RpcSecretRecipientV2::from_seed_and_key_id(seed, "key_id-01".to_string())
                .expect("create recipient");
        let context = machine_acp_authorization_code_secret_context("ws1", "m1", "req1");
        let secret = "sk-ant-synthetic-secret-token";
        let envelope =
            encrypt_rpc_secret_v2(recipient.public_key(), secret, &context).expect("encrypt v2");
        assert_eq!(envelope.kind, RPC_SECRET_ENVELOPE_V2_TYPE);
        assert_eq!(envelope.algorithm, RPC_SECRET_V2_ALGORITHM);
        assert!(envelope.sealed.len() >= RPC_SECRET_V2_MIN_SEALED_CHARS);

        let decrypted = recipient.decrypt(&envelope, &context).expect("decrypt v2");
        assert_eq!(decrypted, secret);

        // Wrong context fails AEAD verification.
        assert!(recipient.decrypt(&envelope, "wrong-context").is_err());

        // Legacy v1 P-256 public key and envelope JSON are strictly rejected.
        let v1_pk_json = r#"{"type":"rpc-secret-public-key-v1","algorithm":"ECDH-P256-AES-256-GCM","keyId":"abc","publicKey":{"kty":"EC","crv":"P-256","x":"AA","y":"BB"}}"#;
        assert!(RpcSecretPublicKeyV2::from_json_str(v1_pk_json).is_err());

        let v1_env_json = r#"{"type":"rpc-secret-envelope-v1","algorithm":"ECDH-P256-AES-256-GCM","keyId":"abc","ephemeralPublicKey":{"kty":"EC","crv":"P-256","x":"AA","y":"BB"},"iv":"AA","ciphertext":"BB"}"#;
        assert!(RpcSecretEnvelopeV2::from_json_str(v1_env_json).is_err());

        // Disposed recipient refuses decryption.
        recipient.dispose();
        assert!(recipient.decrypt(&envelope, &context).is_err());
    }

    #[test]
    fn e2ee_rpc_policies_cover_all_scopes_lanes_and_reject_all_local_only_methods() {
        assert_eq!(E2EE_LOCAL_ONLY_METHODS.len(), 11);
        assert_eq!(E2EE_RPC_POLICIES.len(), 79);
        assert_eq!(
            e2ee_rpc_policy("machine/memory-repo"),
            Some(MACHINE_WRITE.with_remote_control().with_owner_only())
        );
        assert_eq!(e2ee_rpc_policy("machine/agent-config"), Some(MACHINE_WRITE));
        assert_eq!(
            e2ee_rpc_policy("machine/git-host-control"),
            Some(MACHINE_WRITE.with_remote_control())
        );
        assert_eq!(e2ee_rpc_policy("code-collab/v3-query"), Some(MACHINE_READ));
        assert_eq!(e2ee_rpc_policy("code-collab/v3-read"), Some(MACHINE_READ));
        assert_eq!(e2ee_rpc_policy("code-collab/v3-diff"), Some(SESSION_READ));
        assert_eq!(
            e2ee_rpc_policy("code-collab/v3-diff-read"),
            Some(SESSION_READ)
        );
        assert_eq!(e2ee_rpc_policy("code-collab/v3-save"), Some(MACHINE_WRITE));
        assert!(is_e2ee_local_only_method("code-collab/v3-context"));
        assert!(!is_e2ee_local_only_method("code-collab/v3-save"));
        assert!(!is_code_collab_v3_e2ee_method("code-collab/v3-context"));
        assert!(is_code_collab_v3_e2ee_method("code-collab/v3-query"));
        assert!(is_code_collab_v3_e2ee_method("code-collab/v3-diff"));
        assert!(is_code_collab_v3_e2ee_method("code-collab/v3-read"));
        assert!(is_code_collab_v3_e2ee_method("code-collab/v3-diff-read"));
        assert!(is_code_collab_v3_e2ee_method("code-collab/v3-save"));
        assert_eq!(
            e2ee_code_collab_v3_sealed_envelope_bytes(E2EE_CODE_COLLAB_V3_MAX_SEALED_FRAME_BYTES),
            Some(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
        );
        assert_eq!(
            e2ee_code_collab_v3_response_envelope_bytes(
                E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES
            ),
            Some(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
        );
        assert_eq!(
            e2ee_code_collab_v3_response_envelope_bytes(
                E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES + 1
            ),
            Some(E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES + 2)
        );

        // Verify all 10 local-only methods are unique and fail-closed on remote RPC.
        let mut local_names = BTreeSet::new();
        for local in E2EE_LOCAL_ONLY_METHODS {
            let name = local.as_str();
            assert!(local_names.insert(name));
            assert!(is_e2ee_local_only_method(name));
            assert!(e2ee_rpc_policy(name).is_none());
            assert!(!is_e2ee_feature_method(name));
            let err = authorize_remote_e2ee_rpc(name, true, true)
                .expect_err("local-only method must fail closed on remote channel");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
        }

        // Verify admitted methods have no overlap with local-only methods and cover all 4 scopes x 2 lanes.
        let mut admitted_names = BTreeSet::new();
        let mut scopes = BTreeSet::new();
        let mut lanes = BTreeSet::new();
        for (name, policy) in E2EE_RPC_POLICIES {
            assert!(!is_e2ee_local_only_method(name));
            assert!(admitted_names.insert(name));
            assert_eq!(e2ee_rpc_policy(name), Some(policy));
            scopes.insert(match policy.scope {
                E2eeRpcScope::Machine => "machine",
                E2eeRpcScope::SessionRead => "session-read",
                E2eeRpcScope::Session => "session",
                E2eeRpcScope::Project => "project",
            });
            lanes.insert(match policy.lane {
                E2eeRpcLane::Read => "read",
                E2eeRpcLane::Write => "write",
            });
        }
        assert_eq!(scopes.len(), 4);
        assert_eq!(lanes.len(), 2);

        // Owner-only gating.
        let owner_only_err = authorize_remote_e2ee_rpc("machine/list-fork-conflicts", false, true)
            .expect_err("non-owner rejected");
        assert_eq!(owner_only_err.kind, PortErrorKind::Forbidden);
        assert_eq!(owner_only_err.message, "e2ee_machine_not_owned");
        assert!(authorize_remote_e2ee_rpc("machine/list-fork-conflicts", true, true).is_ok());

        // Remote-control capability gating.
        assert_eq!(
            authorize_remote_e2ee_rpc("session/cancel", true, false)
                .expect_err("remote control capability required")
                .kind,
            PortErrorKind::CapabilityUnavailable
        );
        assert!(authorize_remote_e2ee_rpc("session/cancel", true, true).is_ok());

        // Unknown method fails closed.
        assert_eq!(
            authorize_remote_e2ee_rpc("unknown/method", true, true)
                .expect_err("unknown method rejected")
                .kind,
            PortErrorKind::Forbidden
        );

        // Target extraction parity.
        let proj_target = e2ee_feature_target(
            "local-project/git-state",
            &serde_json::json!({ "localProjectId": "proj-1" }),
        );
        assert_eq!(
            proj_target,
            E2eeFeatureTarget::Project {
                local_project_id: "proj-1".to_string()
            }
        );
        let sess_read = e2ee_feature_target(
            "session/live-status",
            &serde_json::json!({ "sessionId": "sess-9" }),
        );
        assert_eq!(
            sess_read,
            E2eeFeatureTarget::SessionRead {
                session_id: "sess-9".to_string()
            }
        );
    }
}
