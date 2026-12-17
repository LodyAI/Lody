#![forbid(unsafe_code)]

//! Live bidirectional cryptographic & protocol parity harness for `e2ee-xcheck`.
//!
//! Reads one JSON request per line from stdin and writes one JSON response per line to stdout,
//! flushing immediately after every response.

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STD, URL_SAFE_NO_PAD};
use lody_core::e2ee::encrypted_attachment::{
    ENCRYPTED_ATTACHMENT_AAD_DOMAIN, ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
    ENCRYPTED_ATTACHMENT_MAX_BYTES,
};
use lody_core::e2ee::rpc_secret::{
    RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS, RPC_SECRET_ENVELOPE_V2_TYPE,
    RPC_SECRET_PUBLIC_KEY_V2_TYPE, RPC_SECRET_V2_ALGORITHM, RPC_SECRET_V2_INFO,
    RPC_SECRET_V2_MAX_SEALED_CHARS, RPC_SECRET_V2_MIN_SEALED_CHARS,
    XWING_PUBLIC_KEY_BASE64URL_LENGTH, XWING_SEALED_BOX_OVERHEAD_BYTES,
    automation_response_secret_context, e2ee_acp_interaction_input_context,
    e2ee_acp_interaction_response_context, machine_acp_authentication_input_secret_context,
    machine_acp_authorization_code_secret_context,
};
use lody_core::{
    AttachmentContext, E2EE_LOCAL_ONLY_METHODS, E2EE_RPC_POLICIES, E2eeRpcLane, E2eeRpcPolicy,
    E2eeRpcScope, EXECUTION_INTENT_V2_BASE64URL_LEN, EXECUTION_INTENT_V2_BYTES,
    EXECUTION_INTENT_V2_DOMAIN, EXECUTION_INTENT_V2_VERSION, EncryptedAttachmentDecryptor,
    EncryptedAttachmentEncryptor, EncryptedAttachmentKind, EncryptedAttachmentManifest,
    ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MACHINE_SHARING_V4_DOMAIN,
    MACHINE_SHARING_V4_VERSION, MachineSharingAudience, MachineSharingOuterEnvelope,
    MachineSharingPolicyBody, MachineSharingScope, MachineSharingSessionGrant,
    MachineSharingSessionLevel, RpcSecretEnvelopeV2, RpcSecretPublicKeyV2, RpcSecretRecipientV2,
    agent_config_exchange_context, canonical_intent_digest, canonical_intent_json,
    encrypt_rpc_secret_v2_with_max_chars, machine_sharing_resource, open_machine_sharing_frame_v1,
    seal_machine_sharing_frame_v1_with_nonce,
};
use lody_ports::{MachineId, PortError, PortErrorKind, SessionId, UserId, WorkspaceId};
use loro_e2ee_core::ProtocolProfile;
use loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, CONTENT_OVERHEAD_BYTES_V1, ContentPurpose, P384_PUBLIC_KEY_BYTES,
    derive_content_key_v1, derive_notification_key, notification_binding, open_content_v1,
    open_notification_content_with_key, parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee_core::kdf::Argon2idParams;
use loro_e2ee_core::pq_sig::{
    RND_LEN, composite_sign, derive_control_public_key, derive_device_id, derive_device_p384_key,
    ed25519_public_key,
};
use loro_e2ee_core::protocol::epoch::custody::{
    ClientCustodyBinding, ClientKeyPurpose, NodeDeviceKind, NodeDeviceSecrets, client_custody_aad,
    client_custody_unwrap, client_custody_wrap_with_nonce, open_node_custody, open_node_device,
    seal_node_custody_with_nonce, seal_node_device_with_nonce,
};
use loro_e2ee_core::protocol::epoch::{
    EPOCH_ENVELOPE_OVERHEAD, EpochEnvelopeContext, commit_epoch_key, envelope_frame_digest,
    open_epoch_envelope, open_history_packet, seal_epoch_envelope_with_ekm,
    seal_history_packet_with_nonce,
};
use loro_e2ee_core::protocol::pairing::{
    PAIRING_STRING_LENGTH, PairingApprovalRowV2, PairingApprovalV2, PairingDirection,
    PairingRequestRowV2, PairingRequestV2, derive_pairing_keys, encode_pairing_approval,
    encode_pairing_request, encode_pairing_secret, format_pairing_string, pairing_approval_tag,
    pairing_qr_payload, pairing_request_digest, pairing_request_tag, parse_pairing_string,
    verify_pairing_approval_bytes_and_tag, verify_pairing_request_bytes_and_tag,
};
use loro_e2ee_core::protocol::vault::{
    VaultCiphertext, VaultMasterKey, VaultPurpose, decrypt_vault_entry,
    normalize_recovery_password, open_password_wrap, password_wrap_entry_id,
    seal_password_wrap_bytes, seal_vault_entry,
};
use loro_e2ee_core::xwing_hpke::{EKM_LEN, SEED_LEN, derive_public_key as xwing_derive_pk};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{BufRead, Cursor, Write, stdin, stdout};
use zeroize::Zeroizing;

type XResult<T> = Result<T, String>;

fn main() {
    let stdin_handle = stdin();
    let stdout_handle = stdout();
    let mut reader = stdin_handle.lock();
    let mut writer = stdout_handle.lock();
    let mut line = String::new();

    loop {
        line.clear();
        let read = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(err) => {
                if write_response(
                    &mut writer,
                    json!({ "ok": false, "error": format!("stdin read failed: {err}") }),
                )
                .is_err()
                {
                    break;
                }
                break;
            }
        };
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let payload = match serde_json::from_str::<Value>(trimmed) {
            Ok(req) => match dispatch(req) {
                Ok(result) => json!({ "ok": true, "result": result }),
                Err(error) => json!({ "ok": false, "error": error }),
            },
            Err(err) => json!({ "ok": false, "error": format!("invalid json: {err}") }),
        };
        if write_response(&mut writer, payload).is_err() {
            break;
        }
    }
}

fn write_response(writer: &mut impl Write, payload: Value) -> std::io::Result<()> {
    let serialized = serde_json::to_string(&payload).map_err(std::io::Error::other)?;
    writer.write_all(serialized.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn dispatch(req: Value) -> XResult<Value> {
    let op = req
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing string 'op' field".to_string())?
        .to_string();

    match op.as_str() {
        "manifest" => handle_manifest(),
        "derive_device_keys" => handle_derive_device_keys(parse_args(req, &op)?),
        "derive_notification_key" => handle_derive_notification_key(parse_args(req, &op)?),
        "content_v1_seal" => handle_content_v1_seal(parse_args(req, &op)?),
        "content_v1_open" => handle_content_v1_open(parse_args(req, &op)?),
        "execution_intent_v2_sign" => handle_execution_intent_v2_sign(parse_args(req, &op)?),
        "execution_intent_v2_verify" => handle_execution_intent_v2_verify(parse_args(req, &op)?),
        "machine_sharing_v4_seal" => handle_machine_sharing_v4_seal(parse_args(req, &op)?),
        "machine_sharing_v4_open" => handle_machine_sharing_v4_open(parse_args(req, &op)?),
        "rpc_secret_v2_keygen" => handle_rpc_secret_v2_keygen(parse_args(req, &op)?),
        "rpc_secret_v2_seal" => handle_rpc_secret_v2_seal(parse_args(req, &op)?),
        "rpc_secret_v2_open" => handle_rpc_secret_v2_open(parse_args(req, &op)?),
        "attachment_seal" => handle_attachment_seal(parse_args(req, &op)?),
        "attachment_open" => handle_attachment_open(parse_args(req, &op)?),
        "epoch_envelope_v3_seal" => handle_epoch_envelope_v3_seal(parse_args(req, &op)?),
        "epoch_envelope_v3_open" => handle_epoch_envelope_v3_open(parse_args(req, &op)?),
        "epoch_history_seal" => handle_epoch_history_seal(parse_args(req, &op)?),
        "epoch_history_open" => handle_epoch_history_open(parse_args(req, &op)?),
        "pairing_v2_derive" => handle_pairing_v2_derive(parse_args(req, &op)?),
        "pairing_v2_request_seal" => handle_pairing_v2_request_seal(parse_args(req, &op)?),
        "pairing_v2_request_verify" => handle_pairing_v2_request_verify(parse_args(req, &op)?),
        "pairing_v2_approval_seal" => handle_pairing_v2_approval_seal(parse_args(req, &op)?),
        "pairing_v2_approval_verify" => handle_pairing_v2_approval_verify(parse_args(req, &op)?),
        "vault_v1_password_seal" => handle_vault_v1_password_seal(parse_args(req, &op)?),
        "vault_v1_password_open" => handle_vault_v1_password_open(parse_args(req, &op)?),
        "vault_v1_entry_seal" => handle_vault_v1_entry_seal(parse_args(req, &op)?),
        "vault_v1_entry_open" => handle_vault_v1_entry_open(parse_args(req, &op)?),
        "custody_v2_client_wrap" => handle_custody_v2_client_wrap(parse_args(req, &op)?),
        "custody_v2_client_unwrap" => handle_custody_v2_client_unwrap(parse_args(req, &op)?),
        "custody_v2_node_seal" => handle_custody_v2_node_seal(parse_args(req, &op)?),
        "custody_v2_node_open" => handle_custody_v2_node_open(parse_args(req, &op)?),
        "custody_v2_node_device_seal" => handle_custody_v2_node_device_seal(parse_args(req, &op)?),
        "custody_v2_node_device_open" => handle_custody_v2_node_device_open(parse_args(req, &op)?),
        other => Err(format!("unknown op '{other}'")),
    }
}

fn parse_args<T: for<'de> Deserialize<'de>>(req: Value, op: &str) -> XResult<T> {
    serde_json::from_value(req).map_err(|err| format!("invalid arguments for {op}: {err}"))
}

fn decode_hex_vec(hex_str: &str, field: &str) -> XResult<Vec<u8>> {
    hex::decode(hex_str).map_err(|err| format!("invalid hex for {field}: {err}"))
}

fn decode_hex_exact<const N: usize>(hex_str: &str, field: &str) -> XResult<[u8; N]> {
    let raw = decode_hex_vec(hex_str, field)?;
    raw.try_into()
        .map_err(|_| format!("{field} must be {N} bytes ({} hex chars)", N * 2))
}

fn decode_optional_or_random<const N: usize>(
    hex_opt: Option<&str>,
    field: &str,
) -> XResult<[u8; N]> {
    match hex_opt {
        Some(h) => decode_hex_exact(h, field),
        None => {
            let mut buf = [0u8; N];
            getrandom::fill(&mut buf)
                .map_err(|err| format!("getrandom failed for {field}: {err}"))?;
            Ok(buf)
        }
    }
}

fn decode_base64_std(b64: &str, field: &str) -> XResult<Vec<u8>> {
    BASE64_STD
        .decode(b64.as_bytes())
        .map_err(|err| format!("invalid base64 for {field}: {err}"))
}

fn purpose_from_code(code: u8) -> XResult<ContentPurpose> {
    ContentPurpose::from_u8(code).ok_or_else(|| format!("unknown ContentPurpose tag {code}"))
}

fn purpose_name(purpose: ContentPurpose) -> &'static str {
    match purpose {
        ContentPurpose::DocUpdate => "doc-update",
        ContentPurpose::DocSnapshot => "doc-snapshot",
        ContentPurpose::FlockUpdate => "flock-update",
        ContentPurpose::FlockSnapshot => "flock-snapshot",
        ContentPurpose::Blob => "blob",
        ContentPurpose::EpochHistory => "epoch-history",
        ContentPurpose::Presence => "presence",
        ContentPurpose::RpcRequest => "rpc-request",
        ContentPurpose::RpcResponse => "rpc-response",
        ContentPurpose::RoostUpdate => "roost-update",
        ContentPurpose::Notification => "notification",
    }
}

fn policy_json(method: &str, policy: E2eeRpcPolicy) -> Value {
    let lane = match policy.lane {
        E2eeRpcLane::Read => "read",
        E2eeRpcLane::Write => "write",
    };
    let scope = match policy.scope {
        E2eeRpcScope::Machine => "machine",
        E2eeRpcScope::SessionRead => "session-read",
        E2eeRpcScope::Session => "session",
        E2eeRpcScope::Project => "project",
    };
    json!({
        "method": method,
        "lane": lane,
        "scope": scope,
        "remoteControl": policy.remote_control,
        "ownerOnly": policy.owner_only,
    })
}

fn handle_manifest() -> XResult<Value> {
    let rpc_policies: Vec<Value> = E2EE_RPC_POLICIES
        .iter()
        .map(|(method, policy)| policy_json(method, *policy))
        .collect();
    let local_only_methods: Vec<&'static str> =
        E2EE_LOCAL_ONLY_METHODS.iter().map(|m| m.as_str()).collect();
    let mut content_purposes = Vec::with_capacity(11);
    for code in 1u8..=11u8 {
        let p = purpose_from_code(code)?;
        content_purposes.push(json!({
            "tag": code,
            "name": purpose_name(p),
        }));
    }

    Ok(json!({
        "rpcPolicies": rpc_policies,
        "localOnlyMethods": local_only_methods,
        "contentPurposes": content_purposes,
        "constants": {
            "executionIntentV2Bytes": EXECUTION_INTENT_V2_BYTES,
            "executionIntentV2Base64UrlLen": EXECUTION_INTENT_V2_BASE64URL_LEN,
            "executionIntentV2Version": EXECUTION_INTENT_V2_VERSION,
            "executionIntentV2Domain": String::from_utf8_lossy(EXECUTION_INTENT_V2_DOMAIN),
            "encryptedAttachmentChunkBytes": ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
            "encryptedAttachmentMaxBytes": ENCRYPTED_ATTACHMENT_MAX_BYTES,
            "encryptedAttachmentAadDomain": ENCRYPTED_ATTACHMENT_AAD_DOMAIN,
            "machineSharingV4Version": MACHINE_SHARING_V4_VERSION,
            "machineSharingV4Domain": String::from_utf8_lossy(MACHINE_SHARING_V4_DOMAIN),
            "rpcSecretV2Type": RPC_SECRET_ENVELOPE_V2_TYPE,
            "rpcSecretPublicKeyV2Type": RPC_SECRET_PUBLIC_KEY_V2_TYPE,
            "rpcSecretV2Algorithm": RPC_SECRET_V2_ALGORITHM,
            "rpcSecretV2Info": String::from_utf8_lossy(RPC_SECRET_V2_INFO),
            "rpcSecretV2MinSealedChars": RPC_SECRET_V2_MIN_SEALED_CHARS,
            "rpcSecretV2MaxSealedChars": RPC_SECRET_V2_MAX_SEALED_CHARS,
            "rpcSecretAgentConfigMaxSealedChars": RPC_SECRET_AGENT_CONFIG_MAX_SEALED_CHARS,
            "xwingPublicKeyBase64UrlLength": XWING_PUBLIC_KEY_BASE64URL_LENGTH,
            "xwingSealedBoxOverheadBytes": XWING_SEALED_BOX_OVERHEAD_BYTES,
            "contentOverheadBytesV1": CONTENT_OVERHEAD_BYTES_V1,
            "epochEnvelopeOverhead": EPOCH_ENVELOPE_OVERHEAD,
            "pairingStringLength": PAIRING_STRING_LENGTH,
        }
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeriveDeviceKeysArgs {
    signature_seed_hex: String,
    encryption_seed_hex: String,
    transport_seed_hex: String,
}

fn handle_derive_device_keys(args: DeriveDeviceKeysArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let sig_seed: [u8; 32] = decode_hex_exact(&args.signature_seed_hex, "signatureSeedHex")?;
    let enc_seed: [u8; 32] = decode_hex_exact(&args.encryption_seed_hex, "encryptionSeedHex")?;
    let tr_seed: [u8; 32] = decode_hex_exact(&args.transport_seed_hex, "transportSeedHex")?;

    let ctrl_pk = derive_control_public_key(&sig_seed, &profile);
    let dev_p384 = derive_device_p384_key(&sig_seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).map_err(|err| format!("xwing derive failed: {err}"))?;
    let tr_pk = ed25519_public_key(&tr_seed);
    let device_id = derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);

    Ok(json!({
        "deviceIdHex": hex::encode(device_id),
        "controlPublicKeyHex": hex::encode(ctrl_pk),
        "signingPublicKeyHex": hex::encode(dev_p384.public_key()),
        "encryptionPublicKeyHex": hex::encode(enc_pk),
        "transportPublicKeyHex": hex::encode(tr_pk),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeriveNotificationKeyArgs {
    epoch_key_hex: String,
    genesis_hex: String,
    epoch: u32,
    recipient_user_id: Option<String>,
    event_id: Option<String>,
}

fn handle_derive_notification_key(args: DeriveNotificationKeyArgs) -> XResult<Value> {
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let key = derive_notification_key(&epoch_key, &genesis, args.epoch)
        .map_err(|err| format!("derive_notification_key failed: {err}"))?;
    let binding_hex = match (args.recipient_user_id.as_deref(), args.event_id.as_deref()) {
        (Some(recipient), Some(event)) => Some(hex::encode(
            notification_binding(recipient, event)
                .map_err(|err| format!("notification_binding failed: {err}"))?,
        )),
        (None, None) => None,
        _ => {
            return Err("recipientUserId and eventId must both be provided or both omitted".into());
        }
    };
    Ok(json!({
        "keyHex": hex::encode(*key),
        "bindingHex": binding_hex,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentV1SealArgs {
    epoch_key_hex: String,
    genesis_hex: String,
    epoch: u32,
    resource: String,
    purpose_code: u8,
    continuation_offset: Option<String>,
    signature_seed_hex: String,
    signer_device_id_hex: String,
    additional_data_hex: Option<String>,
    plaintext_hex: String,
    nonce_hex: Option<String>,
}

fn handle_content_v1_seal(args: ContentV1SealArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let sig_seed: [u8; 32] = decode_hex_exact(&args.signature_seed_hex, "signatureSeedHex")?;
    let signer_device_id: [u8; 32] =
        decode_hex_exact(&args.signer_device_id_hex, "signerDeviceIdHex")?;
    let purpose = purpose_from_code(args.purpose_code)?;
    let aad = match args.additional_data_hex.as_deref() {
        Some(h) => decode_hex_vec(h, "additionalDataHex")?,
        None => Vec::new(),
    };
    let plaintext = decode_hex_vec(&args.plaintext_hex, "plaintextHex")?;
    let nonce: [u8; CONTENT_NONCE_BYTES] =
        decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;

    let content_key =
        derive_content_key_v1(&epoch_key, &genesis, args.epoch, &args.resource, purpose)
            .map_err(|err| format!("derive_content_key_v1 failed: {err}"))?;
    let dev_p384 = derive_device_p384_key(&sig_seed, &profile);
    let (signing_key, _) = parse_p384_signing_key(dev_p384.private_scalar())
        .map_err(|err| format!("parse_p384_signing_key failed: {err}"))?;

    let frame = seal_content_v1_with_nonce(
        &content_key,
        &genesis,
        args.epoch,
        &args.resource,
        purpose,
        args.continuation_offset.as_deref(),
        &signer_device_id,
        &signing_key,
        &aad,
        &plaintext,
        &nonce,
    )
    .map_err(|err| format!("seal_content_v1_with_nonce failed: {err}"))?;

    Ok(json!({
        "frameHex": hex::encode(frame),
        "contentKeyHex": hex::encode(*content_key),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentV1OpenArgs {
    frame_hex: String,
    epoch_key_hex: String,
    genesis_hex: String,
    resource: String,
    purpose_code: u8,
    expected_continuation_offset: Option<String>,
    additional_data_hex: Option<String>,
    signer_signing_public_key_hex: Option<String>,
    expected_signer_device_id_hex: Option<String>,
    expected_epoch: Option<u32>,
    notification_key_only: Option<bool>,
}

fn handle_content_v1_open(args: ContentV1OpenArgs) -> XResult<Value> {
    let frame = decode_hex_vec(&args.frame_hex, "frameHex")?;
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let purpose = purpose_from_code(args.purpose_code)?;
    let aad = match args.additional_data_hex.as_deref() {
        Some(h) => decode_hex_vec(h, "additionalDataHex")?,
        None => Vec::new(),
    };

    if args.notification_key_only.unwrap_or(false) && purpose == ContentPurpose::Notification {
        let expected_epoch = args
            .expected_epoch
            .ok_or_else(|| "expectedEpoch required for notificationKeyOnly open".to_string())?;
        let notif_key = derive_notification_key(&epoch_key, &genesis, expected_epoch)
            .map_err(|err| format!("derive_notification_key failed: {err}"))?;
        let (plaintext, meta) =
            open_notification_content_with_key(&frame, &genesis, expected_epoch, &notif_key, &aad)
                .map_err(|err| format!("open_notification_content_with_key failed: {err}"))?;
        return Ok(json!({
            "plaintextHex": hex::encode(plaintext),
            "epoch": meta.epoch,
            "signerDeviceIdHex": hex::encode(meta.signer_pubkey),
            "continuationOffset": meta.continuation_offset,
        }));
    }

    let pk_hex = args
        .signer_signing_public_key_hex
        .as_deref()
        .ok_or_else(|| "signerSigningPublicKeyHex is required".to_string())?;
    let pk: [u8; P384_PUBLIC_KEY_BYTES] = decode_hex_exact(pk_hex, "signerSigningPublicKeyHex")?;
    let expected_signer: Option<[u8; 32]> = match args.expected_signer_device_id_hex.as_deref() {
        Some(h) => Some(decode_hex_exact(h, "expectedSignerDeviceIdHex")?),
        None => None,
    };

    let (plaintext, meta) = open_content_v1(
        &frame,
        &genesis,
        &args.resource,
        purpose,
        args.expected_continuation_offset.as_deref(),
        &aad,
        |epoch, signer_device_id| {
            if let Some(exp_epoch) = args.expected_epoch
                && epoch != exp_epoch
            {
                return Err(loro_e2ee_core::content::ContentError {
                    kind: loro_e2ee_core::content::ContentErrorKind::PolicyMismatch,
                    message: "epoch mismatch".into(),
                });
            }
            if let Some(exp_signer) = expected_signer
                && *signer_device_id != exp_signer
            {
                return Err(loro_e2ee_core::content::ContentError {
                    kind: loro_e2ee_core::content::ContentErrorKind::Unauthorized,
                    message: "signer deviceId mismatch".into(),
                });
            }
            Ok(pk)
        },
        |epoch| derive_content_key_v1(&epoch_key, &genesis, epoch, &args.resource, purpose),
    )
    .map_err(|err| format!("open_content_v1 failed: {err}"))?;

    Ok(json!({
        "plaintextHex": hex::encode(plaintext),
        "epoch": meta.epoch,
        "signerDeviceIdHex": hex::encode(meta.signer_pubkey),
        "continuationOffset": meta.continuation_offset,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionIntentSignArgs {
    kind: u8,
    genesis_hex: String,
    workspace_id: String,
    target_machine_id: String,
    scope: String,
    message_id: String,
    content_value: Option<Value>,
    content_digest_hex: Option<String>,
    ledger_position: u64,
    ledger_head_hex: String,
    signature_seed_hex: String,
    signer_device_id_hex: String,
}

fn resolve_intent_digest(
    content_value: Option<&Value>,
    content_digest_hex: Option<&str>,
) -> XResult<(Option<String>, [u8; 32])> {
    if let Some(val) = content_value {
        let canon = canonical_intent_json(val).map_err(|err| err.to_string())?;
        let digest = canonical_intent_digest(val).map_err(|err| err.to_string())?;
        if let Some(expected_hex) = content_digest_hex {
            let expected: [u8; 32] = decode_hex_exact(expected_hex, "contentDigestHex")?;
            if expected != digest {
                return Err("contentDigestHex disagrees with canonical_intent_digest".into());
            }
        }
        return Ok((Some(canon), digest));
    }
    let hex_str = content_digest_hex
        .ok_or_else(|| "either contentValue or contentDigestHex is required".to_string())?;
    Ok((None, decode_hex_exact(hex_str, "contentDigestHex")?))
}

fn handle_execution_intent_v2_sign(args: ExecutionIntentSignArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let kind = IntentKind::try_from(args.kind).map_err(|err| err.to_string())?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let ledger_head: [u8; 32] = decode_hex_exact(&args.ledger_head_hex, "ledgerHeadHex")?;
    let sig_seed: [u8; 32] = decode_hex_exact(&args.signature_seed_hex, "signatureSeedHex")?;
    let signer_device_id: [u8; 32] =
        decode_hex_exact(&args.signer_device_id_hex, "signerDeviceIdHex")?;
    let (canonical_json, content_digest) = resolve_intent_digest(
        args.content_value.as_ref(),
        args.content_digest_hex.as_deref(),
    )?;

    let subject = ExecutionIntentSubject {
        kind,
        genesis,
        workspace_id: args.workspace_id,
        target_machine_id: args.target_machine_id,
        scope: args.scope,
        message_id: args.message_id,
        content_digest,
        ledger_position: args.ledger_position,
        ledger_head,
    };
    let signing_bytes = subject.signing_bytes().map_err(|err| err.to_string())?;
    let record = subject
        .sign_record_with_device_seed(&sig_seed, signer_device_id, &profile)
        .map_err(|err| err.to_string())?;
    let record_bytes = record.try_encode_bytes().map_err(|err| err.to_string())?;
    let record_b64 = record.encode_base64url().map_err(|err| err.to_string())?;

    Ok(json!({
        "canonicalJson": canonical_json,
        "contentDigestHex": hex::encode(content_digest),
        "signingBytesHex": hex::encode(signing_bytes),
        "signatureHex": hex::encode(record.signature),
        "recordHex": hex::encode(record_bytes),
        "recordBase64Url": record_b64,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionIntentVerifyArgs {
    record_base64_url: String,
    kind: u8,
    genesis_hex: String,
    workspace_id: String,
    target_machine_id: String,
    scope: String,
    message_id: String,
    content_value: Option<Value>,
    content_digest_hex: Option<String>,
    ledger_position: u64,
    ledger_head_hex: String,
    signing_public_key_hex: String,
    expected_signer_device_id_hex: Option<String>,
}

fn handle_execution_intent_v2_verify(args: ExecutionIntentVerifyArgs) -> XResult<Value> {
    let record =
        ExecutionIntentV2::decode_base64url(&args.record_base64_url).map_err(|e| e.to_string())?;
    let kind = IntentKind::try_from(args.kind).map_err(|e| e.to_string())?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let ledger_head: [u8; 32] = decode_hex_exact(&args.ledger_head_hex, "ledgerHeadHex")?;
    let pk = decode_hex_vec(&args.signing_public_key_hex, "signingPublicKeyHex")?;
    let (_, content_digest) = resolve_intent_digest(
        args.content_value.as_ref(),
        args.content_digest_hex.as_deref(),
    )?;

    if let Some(expected_signer) = args.expected_signer_device_id_hex.as_deref() {
        let exp: [u8; 32] = decode_hex_exact(expected_signer, "expectedSignerDeviceIdHex")?;
        if record.signer_device_id != exp {
            return Err("execution intent signerDeviceId mismatch".into());
        }
    }

    let subject = ExecutionIntentSubject {
        kind,
        genesis,
        workspace_id: args.workspace_id,
        target_machine_id: args.target_machine_id,
        scope: args.scope,
        message_id: args.message_id,
        content_digest,
        ledger_position: args.ledger_position,
        ledger_head,
    };
    record.verify(&pk, &subject).map_err(|e| e.to_string())?;

    Ok(json!({
        "verified": true,
        "kind": record.kind as u8,
        "ledgerPosition": record.ledger_position,
        "signerDeviceIdHex": hex::encode(record.signer_device_id),
        "ledgerHeadHex": hex::encode(record.ledger_head),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionGrantDto {
    session_id: String,
    audience: AudienceDto,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum AudienceDto {
    Tag(String),
    Member {
        #[serde(rename = "userId")]
        user_id: String,
    },
}

fn to_session_grant(dto: SessionGrantDto) -> XResult<MachineSharingSessionGrant> {
    let audience = match dto.audience {
        AudienceDto::Tag(s) if s == "team" => MachineSharingAudience::Team,
        AudienceDto::Tag(other) => {
            return Err(format!("invalid session audience tag '{other}'"));
        }
        AudienceDto::Member { user_id } => MachineSharingAudience::Member {
            user_id: UserId(user_id),
        },
    };
    Ok(MachineSharingSessionGrant {
        session_id: SessionId(dto.session_id),
        audience,
        level: MachineSharingSessionLevel::Read,
    })
}

fn policy_to_json(policy: &MachineSharingPolicyBody) -> Value {
    let sessions: Vec<Value> = policy
        .sessions
        .iter()
        .map(|s| {
            let aud = match &s.audience {
                MachineSharingAudience::Team => json!("team"),
                MachineSharingAudience::Member { user_id } => json!({ "userId": user_id.0 }),
            };
            json!({
                "sessionId": s.session_id.0,
                "audience": aud,
                "level": "read",
            })
        })
        .collect();
    json!({
        "scope": policy.scope,
        "revision": policy.revision,
        "previousDigest": policy.previous_digest,
        "sharedWithTeam": policy.shared_with_team,
        "projects": policy.projects,
        "signer": policy.signer,
        "issuedAt": policy.issued_at,
        "requestId": policy.request_id,
        "sessions": sessions,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineSharingScopeDto {
    workspace_id: String,
    genesis_hash: String,
    machine_id: String,
    owner_membership_id: String,
    generation: String,
}

impl From<MachineSharingScopeDto> for MachineSharingScope {
    fn from(dto: MachineSharingScopeDto) -> Self {
        Self {
            workspace_id: WorkspaceId(dto.workspace_id),
            genesis_hash: dto.genesis_hash,
            machine_id: MachineId(dto.machine_id),
            owner_membership_id: dto.owner_membership_id,
            generation: dto.generation,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineSharingSealArgs {
    scope: MachineSharingScopeDto,
    epoch: u32,
    epoch_key_hex: String,
    revision: u64,
    previous_digest: Option<String>,
    shared_with_team: bool,
    projects: Vec<String>,
    sessions: Vec<SessionGrantDto>,
    issued_at: u64,
    request_id: String,
    signature_seed_hex: String,
    encryption_seed_hex: String,
    transport_seed_hex: String,
    nonce_hex: Option<String>,
}

fn handle_machine_sharing_v4_seal(args: MachineSharingSealArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let scope: MachineSharingScope = args.scope.into();
    scope.validate().map_err(|e| e.to_string())?;
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let sig_seed: [u8; 32] = decode_hex_exact(&args.signature_seed_hex, "signatureSeedHex")?;
    let enc_seed: [u8; 32] = decode_hex_exact(&args.encryption_seed_hex, "encryptionSeedHex")?;
    let tr_seed: [u8; 32] = decode_hex_exact(&args.transport_seed_hex, "transportSeedHex")?;
    let nonce: [u8; CONTENT_NONCE_BYTES] =
        decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;

    let ctrl_pk = derive_control_public_key(&sig_seed, &profile);
    let dev_p384 = derive_device_p384_key(&sig_seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).map_err(|e| format!("xwing derive failed: {e}"))?;
    let tr_pk = ed25519_public_key(&tr_seed);
    let device_id = derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);

    let sessions: Vec<MachineSharingSessionGrant> = args
        .sessions
        .into_iter()
        .map(to_session_grant)
        .collect::<XResult<_>>()?;

    let policy = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: args.revision,
        previous_digest: args.previous_digest,
        shared_with_team: args.shared_with_team,
        projects: args.projects,
        signer: hex::encode(device_id),
        issued_at: args.issued_at,
        request_id: args.request_id,
        sessions,
    };
    let policy_cbor = policy.encode_cbor().map_err(|e| e.to_string())?;
    let rnd: [u8; RND_LEN] = decode_optional_or_random(None, "mldsaRnd")?;
    let sig = composite_sign(
        &sig_seed,
        &profile,
        &rnd,
        MACHINE_SHARING_V4_DOMAIN,
        &policy_cbor,
    )
    .map_err(|e| format!("composite_sign failed: {e}"))?;

    let outer = MachineSharingOuterEnvelope {
        policy_bytes: policy_cbor.clone(),
        control_public_key: ctrl_pk.to_vec(),
        device_signing_public_key: dev_p384.public_key().to_vec(),
        encryption_public_key: enc_pk.to_vec(),
        transport_public_key: tr_pk.to_vec(),
        composite_signature: sig.to_vec(),
    };
    let outer_cbor = outer.encode_cbor().map_err(|e| e.to_string())?;
    let frame = seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        args.epoch,
        &epoch_key,
        &device_id,
        dev_p384.private_scalar(),
        &outer,
        &nonce,
    )
    .map_err(|e| e.to_string())?;

    let digest: [u8; 32] = Sha256::digest(&frame).into();
    let resource = machine_sharing_resource(
        &scope.machine_id,
        &scope.owner_membership_id,
        &scope.generation,
    )
    .map_err(|e| e.to_string())?;

    Ok(json!({
        "frameHex": hex::encode(frame),
        "digestHex": hex::encode(digest),
        "resource": resource,
        "policyCborHex": hex::encode(policy_cbor),
        "outerCborHex": hex::encode(outer_cbor),
        "signerDeviceIdHex": hex::encode(device_id),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineSharingOpenArgs {
    scope: MachineSharingScopeDto,
    frame_hex: String,
    epoch_key_hex: String,
    expected_signer_device_id_hex: String,
    signer_signing_public_key_hex: String,
    expected_digest_hex: Option<String>,
}

fn handle_machine_sharing_v4_open(args: MachineSharingOpenArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let scope: MachineSharingScope = args.scope.into();
    let frame = decode_hex_vec(&args.frame_hex, "frameHex")?;
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let expected_signer: [u8; 32] = decode_hex_exact(
        &args.expected_signer_device_id_hex,
        "expectedSignerDeviceIdHex",
    )?;
    let signing_pk: [u8; P384_PUBLIC_KEY_BYTES] = decode_hex_exact(
        &args.signer_signing_public_key_hex,
        "signerSigningPublicKeyHex",
    )?;

    let actual_digest: [u8; 32] = Sha256::digest(&frame).into();
    if let Some(exp_digest) = args.expected_digest_hex.as_deref() {
        let exp: [u8; 32] = decode_hex_exact(exp_digest, "expectedDigestHex")?;
        if exp != actual_digest {
            return Err("machine sharing frame digest mismatch".into());
        }
    }

    let (_outer, policy, signer_id) = open_machine_sharing_frame_v1(
        &scope,
        &frame,
        |_epoch, device_id| {
            if *device_id != expected_signer {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "unexpected machine sharing signer deviceId",
                ));
            }
            Ok(signing_pk)
        },
        |_epoch| Ok(Some(Zeroizing::new(epoch_key))),
        &profile,
    )
    .map_err(|e| e.to_string())?;

    let resource = machine_sharing_resource(
        &scope.machine_id,
        &scope.owner_membership_id,
        &scope.generation,
    )
    .map_err(|e| e.to_string())?;

    Ok(json!({
        "policy": policy_to_json(&policy),
        "outerSignerDeviceIdHex": hex::encode(signer_id),
        "digestHex": hex::encode(actual_digest),
        "resource": resource,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcSecretKeygenArgs {
    seed_hex: Option<String>,
    key_id: Option<String>,
}

fn handle_rpc_secret_v2_keygen(args: RpcSecretKeygenArgs) -> XResult<Value> {
    let seed: [u8; SEED_LEN] = decode_optional_or_random(args.seed_hex.as_deref(), "seedHex")?;
    let key_id = match args.key_id {
        Some(id) => id,
        None => {
            let mut raw = [0u8; 16];
            getrandom::fill(&mut raw).map_err(|e| format!("getrandom failed: {e}"))?;
            URL_SAFE_NO_PAD.encode(raw)
        }
    };
    let recipient = RpcSecretRecipientV2::from_seed_and_key_id(seed, key_id)
        .map_err(|e| format!("RpcSecretRecipientV2::from_seed_and_key_id failed: {e}"))?;
    Ok(json!({
        "seedHex": hex::encode(seed),
        "publicKey": recipient.public_key(),
    }))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RpcSecretContextSpec {
    Raw {
        context: String,
    },
    SorbetAuthCode {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "authenticationRequestId")]
        authentication_request_id: String,
    },
    SorbetAuthInput {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "authenticationRequestId")]
        authentication_request_id: String,
        #[serde(rename = "interactionId")]
        interaction_id: String,
    },
    AutomationResponse {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    AcpInteractionInput {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "requesterDevice")]
        requester_device: String,
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
        #[serde(rename = "interactionId")]
        interaction_id: String,
    },
    AcpInteractionResponse {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "requesterDevice")]
        requester_device: String,
        #[serde(rename = "interactionRequestId")]
        interaction_request_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    AgentConfig {
        direction: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "machineId")]
        machine_id: String,
        #[serde(rename = "requesterDevice")]
        requester_device: String,
        #[serde(rename = "exchangeId")]
        exchange_id: String,
    },
}

fn resolve_rpc_secret_context(
    context: Option<String>,
    spec: Option<RpcSecretContextSpec>,
) -> XResult<String> {
    if let Some(s) = spec {
        return match s {
            RpcSecretContextSpec::Raw { context } => Ok(context),
            RpcSecretContextSpec::SorbetAuthCode {
                workspace_id,
                machine_id,
                authentication_request_id,
            } => Ok(machine_acp_authorization_code_secret_context(
                &workspace_id,
                &machine_id,
                &authentication_request_id,
            )),
            RpcSecretContextSpec::SorbetAuthInput {
                workspace_id,
                machine_id,
                authentication_request_id,
                interaction_id,
            } => Ok(machine_acp_authentication_input_secret_context(
                &workspace_id,
                &machine_id,
                &authentication_request_id,
                &interaction_id,
            )),
            RpcSecretContextSpec::AutomationResponse {
                workspace_id,
                machine_id,
                session_id,
                request_id,
            } => automation_response_secret_context(
                &workspace_id,
                &machine_id,
                &session_id,
                &request_id,
            )
            .map_err(|e| e.to_string()),
            RpcSecretContextSpec::AcpInteractionInput {
                workspace_id,
                machine_id,
                requester_device,
                interaction_request_id,
                interaction_id,
            } => e2ee_acp_interaction_input_context(
                &workspace_id,
                &machine_id,
                &requester_device,
                &interaction_request_id,
                &interaction_id,
            )
            .map_err(|e| e.to_string()),
            RpcSecretContextSpec::AcpInteractionResponse {
                workspace_id,
                machine_id,
                requester_device,
                interaction_request_id,
                request_id,
            } => e2ee_acp_interaction_response_context(
                &workspace_id,
                &machine_id,
                &requester_device,
                &interaction_request_id,
                &request_id,
            )
            .map_err(|e| e.to_string()),
            RpcSecretContextSpec::AgentConfig {
                direction,
                workspace_id,
                machine_id,
                requester_device,
                exchange_id,
            } => agent_config_exchange_context(
                &direction,
                &workspace_id,
                &machine_id,
                &requester_device,
                &exchange_id,
            )
            .map_err(|e| e.to_string()),
        };
    }
    context.ok_or_else(|| "either context or contextSpec is required".to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcSecretSealArgs {
    recipient_public_key: Value,
    plaintext: String,
    context: Option<String>,
    context_spec: Option<RpcSecretContextSpec>,
    max_sealed_chars: Option<usize>,
}

fn handle_rpc_secret_v2_seal(args: RpcSecretSealArgs) -> XResult<Value> {
    let raw_pk = serde_json::to_string(&args.recipient_public_key)
        .map_err(|e| format!("serialize public key failed: {e}"))?;
    let pk = RpcSecretPublicKeyV2::from_json_str(&raw_pk).map_err(|e| e.to_string())?;
    let context = resolve_rpc_secret_context(args.context, args.context_spec)?;
    let max_chars = args
        .max_sealed_chars
        .unwrap_or(RPC_SECRET_V2_MAX_SEALED_CHARS);
    let envelope = encrypt_rpc_secret_v2_with_max_chars(&pk, &args.plaintext, &context, max_chars)
        .map_err(|e| e.to_string())?;
    Ok(json!({
        "envelope": envelope,
        "context": context,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcSecretOpenArgs {
    seed_hex: String,
    key_id: String,
    envelope: Value,
    context: Option<String>,
    context_spec: Option<RpcSecretContextSpec>,
    max_sealed_chars: Option<usize>,
}

fn handle_rpc_secret_v2_open(args: RpcSecretOpenArgs) -> XResult<Value> {
    let seed: [u8; SEED_LEN] = decode_hex_exact(&args.seed_hex, "seedHex")?;
    let recipient =
        RpcSecretRecipientV2::from_seed_and_key_id(seed, args.key_id).map_err(|e| e.to_string())?;
    let max_chars = args
        .max_sealed_chars
        .unwrap_or(RPC_SECRET_V2_MAX_SEALED_CHARS);
    let envelope: RpcSecretEnvelopeV2 =
        serde_json::from_value(args.envelope).map_err(|e| format!("invalid v2 envelope: {e}"))?;
    let _ = envelope
        .validate_with_max_chars(max_chars)
        .map_err(|e| e.to_string())?;
    let context = resolve_rpc_secret_context(args.context, args.context_spec)?;
    let plaintext = recipient
        .decrypt_with_max_chars(&envelope, &context, max_chars)
        .map_err(|e| e.to_string())?;
    Ok(json!({
        "plaintext": plaintext,
        "context": context,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentSealArgs {
    context: AttachmentContext,
    kind: EncryptedAttachmentKind,
    file_name: String,
    mime_type: String,
    plaintext_base64: String,
    key_hex: Option<String>,
    resource_id_hex: Option<String>,
    parts: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentChunkDto {
    part_index: u32,
    part_id: String,
    ciphertext_base64: String,
}

fn handle_attachment_seal(args: AttachmentSealArgs) -> XResult<Value> {
    let plaintext = decode_base64_std(&args.plaintext_base64, "plaintextBase64")?;
    let size_bytes = u64::try_from(plaintext.len()).map_err(|e| e.to_string())?;
    let encryptor = match (args.key_hex.as_deref(), args.resource_id_hex.as_deref()) {
        (Some(k), Some(r)) => {
            let key: [u8; 32] = decode_hex_exact(k, "keyHex")?;
            let res: [u8; 16] = decode_hex_exact(r, "resourceIdHex")?;
            EncryptedAttachmentEncryptor::new_with_material(
                args.context,
                args.kind,
                args.file_name,
                args.mime_type,
                size_bytes,
                key,
                res,
            )
            .map_err(|e| e.to_string())?
        }
        (None, None) => EncryptedAttachmentEncryptor::new(
            args.context,
            args.kind,
            args.file_name,
            args.mime_type,
            size_bytes,
        )
        .map_err(|e| e.to_string())?,
        _ => return Err("keyHex and resourceIdHex must both be provided or both omitted".into()),
    };

    let custom_parts = args.parts;
    let mut chunks = Vec::new();
    let mut cursor = Cursor::new(&plaintext);
    let (manifest, sha256_hex) = encryptor
        .encrypt_reader(&mut cursor, |index, chunk_bytes| {
            let part_id = match custom_parts.as_ref().and_then(|p| p.get(index as usize)) {
                Some(id) => id.clone(),
                None => format!("part-{index}"),
            };
            chunks.push(AttachmentChunkDto {
                part_index: index,
                part_id: part_id.clone(),
                ciphertext_base64: BASE64_STD.encode(chunk_bytes),
            });
            Ok(part_id)
        })
        .map_err(|e| e.to_string())?;

    Ok(json!({
        "manifest": manifest,
        "sha256Hex": sha256_hex,
        "chunks": chunks,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentOpenArgs {
    context: AttachmentContext,
    manifest: EncryptedAttachmentManifest,
    chunks: Vec<AttachmentChunkDto>,
}

fn handle_attachment_open(args: AttachmentOpenArgs) -> XResult<Value> {
    if args.chunks.len() != args.manifest.parts.len() {
        return Err(format!(
            "chunk count {} does not match manifest parts {}",
            args.chunks.len(),
            args.manifest.parts.len()
        ));
    }
    let mut by_index: BTreeMap<u32, (String, Vec<u8>)> = BTreeMap::new();
    for chunk in args.chunks {
        let ct = decode_base64_std(&chunk.ciphertext_base64, "ciphertextBase64")?;
        if by_index
            .insert(chunk.part_index, (chunk.part_id, ct))
            .is_some()
        {
            return Err(format!("duplicate chunk partIndex {}", chunk.part_index));
        }
    }

    let decryptor = EncryptedAttachmentDecryptor::new(args.context, args.manifest.clone())
        .map_err(|e| e.to_string())?;
    let mut restored = Vec::with_capacity(args.manifest.size_bytes as usize);
    let written = decryptor
        .decrypt_to_writer(
            |index, expected_part_id, out| {
                let (part_id, ct) = by_index.get(&index).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("missing chunk for partIndex {index}"),
                    )
                })?;
                if part_id != expected_part_id {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!(
                            "chunk partId mismatch at {index}: got '{part_id}', expected '{expected_part_id}'"
                        ),
                    ));
                }
                out.extend_from_slice(ct);
                Ok(())
            },
            &mut restored,
        )
        .map_err(|e| e.to_string())?;

    if written != args.manifest.size_bytes {
        return Err("decrypted byte length mismatch".into());
    }
    let sha256_hex = hex::encode(Sha256::digest(&restored));
    Ok(json!({
        "plaintextBase64": BASE64_STD.encode(restored),
        "sha256Hex": sha256_hex,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpochEnvelopeSealArgs {
    genesis_hex: String,
    epoch: u32,
    sender_device_id_hex: String,
    recipient_device_id_hex: String,
    sender_signature_seed_hex: String,
    recipient_encryption_pk_hex: String,
    epoch_key_hex: String,
    ekm_hex: Option<String>,
}

fn handle_epoch_envelope_v3_seal(args: EpochEnvelopeSealArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let ctx = EpochEnvelopeContext {
        genesis: decode_hex_exact(&args.genesis_hex, "genesisHex")?,
        epoch: args.epoch,
        sender_device_id: decode_hex_exact(&args.sender_device_id_hex, "senderDeviceIdHex")?,
        recipient_device_id: decode_hex_exact(
            &args.recipient_device_id_hex,
            "recipientDeviceIdHex",
        )?,
    };
    let sender_seed: [u8; 32] =
        decode_hex_exact(&args.sender_signature_seed_hex, "senderSignatureSeedHex")?;
    let recipient_pk = decode_hex_vec(
        &args.recipient_encryption_pk_hex,
        "recipientEncryptionPkHex",
    )?;
    let epoch_key: [u8; 32] = decode_hex_exact(&args.epoch_key_hex, "epochKeyHex")?;
    let ekm: [u8; EKM_LEN] = decode_optional_or_random(args.ekm_hex.as_deref(), "ekmHex")?;
    let commitment = commit_epoch_key(&ctx.genesis, ctx.epoch, &epoch_key);

    let frame = seal_epoch_envelope_with_ekm(
        &ctx,
        &profile,
        &sender_seed,
        &recipient_pk,
        &epoch_key,
        Some(&commitment),
        &ekm,
    )
    .map_err(|e| format!("seal_epoch_envelope_with_ekm failed: {e}"))?;

    let frame_digest = envelope_frame_digest(&frame);
    Ok(json!({
        "frameHex": hex::encode(frame),
        "commitmentHex": hex::encode(commitment),
        "frameDigestHex": hex::encode(frame_digest),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpochEnvelopeOpenArgs {
    genesis_hex: String,
    epoch: u32,
    sender_device_id_hex: String,
    recipient_device_id_hex: String,
    sender_signing_pk_hex: String,
    recipient_xwing_seed_hex: String,
    expected_commitment_hex: String,
    frame_hex: String,
}

fn handle_epoch_envelope_v3_open(args: EpochEnvelopeOpenArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let ctx = EpochEnvelopeContext {
        genesis: decode_hex_exact(&args.genesis_hex, "genesisHex")?,
        epoch: args.epoch,
        sender_device_id: decode_hex_exact(&args.sender_device_id_hex, "senderDeviceIdHex")?,
        recipient_device_id: decode_hex_exact(
            &args.recipient_device_id_hex,
            "recipientDeviceIdHex",
        )?,
    };
    let sender_pk = decode_hex_vec(&args.sender_signing_pk_hex, "senderSigningPkHex")?;
    let recipient_seed: [u8; 32] =
        decode_hex_exact(&args.recipient_xwing_seed_hex, "recipientXWingSeedHex")?;
    let expected_commitment: [u8; 32] =
        decode_hex_exact(&args.expected_commitment_hex, "expectedCommitmentHex")?;
    let frame = decode_hex_vec(&args.frame_hex, "frameHex")?;

    let key = open_epoch_envelope(
        &ctx,
        &profile,
        &sender_pk,
        &recipient_seed,
        &expected_commitment,
        &frame,
    )
    .map_err(|e| format!("open_epoch_envelope failed: {e}"))?;

    let commitment = commit_epoch_key(&ctx.genesis, ctx.epoch, &key);
    Ok(json!({
        "epochKeyHex": hex::encode(*key),
        "commitmentHex": hex::encode(commitment),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpochHistorySealArgs {
    genesis_hex: String,
    epoch: u32,
    base_epoch: Option<u32>,
    current_key_hex: String,
    previous_key_hex: String,
    nonce_hex: Option<String>,
}

fn handle_epoch_history_seal(args: EpochHistorySealArgs) -> XResult<Value> {
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let current_key: [u8; 32] = decode_hex_exact(&args.current_key_hex, "currentKeyHex")?;
    let previous_key: [u8; 32] = decode_hex_exact(&args.previous_key_hex, "previousKeyHex")?;
    let nonce: [u8; 24] = decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;
    let packet = seal_history_packet_with_nonce(
        &genesis,
        args.epoch,
        args.base_epoch,
        &current_key,
        &previous_key,
        &nonce,
    )
    .map_err(|e| format!("seal_history_packet_with_nonce failed: {e}"))?;
    let prev_epoch = args
        .base_epoch
        .unwrap_or_else(|| args.epoch.saturating_sub(1));
    Ok(json!({
        "packetHex": hex::encode(packet),
        "currentCommitmentHex": hex::encode(commit_epoch_key(&genesis, args.epoch, &current_key)),
        "previousCommitmentHex": hex::encode(commit_epoch_key(&genesis, prev_epoch, &previous_key)),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpochHistoryOpenArgs {
    genesis_hex: String,
    epoch: u32,
    base_epoch: Option<u32>,
    current_key_hex: String,
    packet_hex: String,
    expected_previous_commitment_hex: Option<String>,
}

fn handle_epoch_history_open(args: EpochHistoryOpenArgs) -> XResult<Value> {
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let current_key: [u8; 32] = decode_hex_exact(&args.current_key_hex, "currentKeyHex")?;
    let packet = decode_hex_vec(&args.packet_hex, "packetHex")?;
    let prev_key =
        open_history_packet(&genesis, args.epoch, args.base_epoch, &current_key, &packet)
            .map_err(|e| format!("open_history_packet failed: {e}"))?;
    let prev_epoch = args
        .base_epoch
        .unwrap_or_else(|| args.epoch.saturating_sub(1));
    let prev_commit = commit_epoch_key(&genesis, prev_epoch, &prev_key);
    if let Some(exp_hex) = args.expected_previous_commitment_hex.as_deref() {
        let exp: [u8; 32] = decode_hex_exact(exp_hex, "expectedPreviousCommitmentHex")?;
        if exp != prev_commit {
            return Err("previous epoch commitment mismatch".into());
        }
    }
    Ok(json!({
        "previousKeyHex": hex::encode(*prev_key),
        "previousCommitmentHex": hex::encode(prev_commit),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingDeriveArgs {
    secret_hex: Option<String>,
    pairing_string: Option<String>,
}

fn handle_pairing_v2_derive(args: PairingDeriveArgs) -> XResult<Value> {
    let secret: [u8; 16] = match (args.secret_hex.as_deref(), args.pairing_string.as_deref()) {
        (Some(h), None) => decode_hex_exact(h, "secretHex")?,
        (None, Some(s)) => *parse_pairing_string(s)
            .map_err(|e| format!("parse_pairing_string failed: {e}"))?
            .as_bytes(),
        (Some(h), Some(s)) => {
            let from_hex: [u8; 16] = decode_hex_exact(h, "secretHex")?;
            let from_str = *parse_pairing_string(s)
                .map_err(|e| format!("parse_pairing_string failed: {e}"))?
                .as_bytes();
            if from_hex != from_str {
                return Err("secretHex disagrees with pairingString".into());
            }
            from_hex
        }
        (None, None) => return Err("secretHex or pairingString is required".into()),
    };
    let pairing_string = encode_pairing_secret(&secret);
    let keys = derive_pairing_keys(&secret);
    Ok(json!({
        "secretHex": hex::encode(secret),
        "pairingString": pairing_string,
        "formattedString": format_pairing_string(&pairing_string),
        "qrPayload": pairing_qr_payload(&pairing_string),
        "lookupIdHex": hex::encode(keys.lookup_id),
        "requestKeyHex": hex::encode(keys.request_key),
        "approvalKeyHex": hex::encode(keys.approval_key),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingRequestRowDto {
    genesis_hex: String,
    possession_evidence_hex: String,
    credential_hash_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingRequestSealArgs {
    secret_hex: String,
    account: String,
    direction: String,
    device_name: String,
    expires_at: u64,
    rows: Vec<PairingRequestRowDto>,
}

fn handle_pairing_v2_request_seal(args: PairingRequestSealArgs) -> XResult<Value> {
    let secret: [u8; 16] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let keys = derive_pairing_keys(&secret);
    let direction = match args.direction.as_str() {
        "requester-shows" => PairingDirection::RequesterShows,
        "approver-shows" => PairingDirection::ApproverShows,
        other => return Err(format!("invalid pairing direction '{other}'")),
    };
    let rows = args
        .rows
        .into_iter()
        .map(|row| {
            Ok(PairingRequestRowV2 {
                genesis: decode_hex_exact(&row.genesis_hex, "genesisHex")?,
                possession_evidence: decode_hex_vec(
                    &row.possession_evidence_hex,
                    "possessionEvidenceHex",
                )?,
                credential_hash: decode_hex_exact(&row.credential_hash_hex, "credentialHashHex")?,
            })
        })
        .collect::<XResult<Vec<_>>>()?;

    let req = PairingRequestV2 {
        account: args.account,
        lookup_id: keys.lookup_id,
        direction,
        device_name: args.device_name,
        expires_at: args.expires_at,
        rows,
    };
    let encoded =
        encode_pairing_request(&req).map_err(|e| format!("encode_pairing_request failed: {e}"))?;
    let digest =
        pairing_request_digest(&req).map_err(|e| format!("pairing_request_digest failed: {e}"))?;
    let tag =
        pairing_request_tag(&keys, &req).map_err(|e| format!("pairing_request_tag failed: {e}"))?;
    Ok(json!({
        "requestBytesHex": hex::encode(encoded),
        "requestDigestHex": hex::encode(digest),
        "tagHex": hex::encode(tag),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingRequestVerifyArgs {
    secret_hex: String,
    request_bytes_hex: String,
    tag_hex: String,
}

fn handle_pairing_v2_request_verify(args: PairingRequestVerifyArgs) -> XResult<Value> {
    let secret: [u8; 16] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let keys = derive_pairing_keys(&secret);
    let request_bytes = decode_hex_vec(&args.request_bytes_hex, "requestBytesHex")?;
    let tag = decode_hex_vec(&args.tag_hex, "tagHex")?;
    let (req, digest) = verify_pairing_request_bytes_and_tag(&keys, &request_bytes, &tag)
        .map_err(|e| format!("verify_pairing_request_bytes_and_tag failed: {e}"))?;
    let rows: Vec<Value> = req
        .rows
        .iter()
        .map(|r| {
            json!({
                "genesisHex": hex::encode(r.genesis),
                "possessionEvidenceHex": hex::encode(&r.possession_evidence),
                "credentialHashHex": hex::encode(r.credential_hash),
            })
        })
        .collect();
    Ok(json!({
        "account": req.account,
        "lookupIdHex": hex::encode(req.lookup_id),
        "direction": req.direction.as_str(),
        "deviceName": req.device_name,
        "expiresAt": req.expires_at,
        "requestDigestHex": hex::encode(digest),
        "rows": rows,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingApprovalRowDto {
    genesis_hex: String,
    admission_record_hash_hex: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingApprovalSealArgs {
    secret_hex: String,
    request_digest_hex: String,
    approver_device_id_hex: String,
    rows: Vec<PairingApprovalRowDto>,
}

fn handle_pairing_v2_approval_seal(args: PairingApprovalSealArgs) -> XResult<Value> {
    let secret: [u8; 16] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let keys = derive_pairing_keys(&secret);
    let rows = args
        .rows
        .into_iter()
        .map(|r| {
            Ok(PairingApprovalRowV2 {
                genesis: decode_hex_exact(&r.genesis_hex, "genesisHex")?,
                admission_record_hash: decode_hex_exact(
                    &r.admission_record_hash_hex,
                    "admissionRecordHashHex",
                )?,
            })
        })
        .collect::<XResult<Vec<_>>>()?;
    let approval = PairingApprovalV2 {
        request_digest: decode_hex_exact(&args.request_digest_hex, "requestDigestHex")?,
        approver_device_id: decode_hex_exact(&args.approver_device_id_hex, "approverDeviceIdHex")?,
        rows,
    };
    let encoded = encode_pairing_approval(&approval)
        .map_err(|e| format!("encode_pairing_approval failed: {e}"))?;
    let tag = pairing_approval_tag(&keys, &approval)
        .map_err(|e| format!("pairing_approval_tag failed: {e}"))?;
    Ok(json!({
        "approvalBytesHex": hex::encode(encoded),
        "tagHex": hex::encode(tag),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingApprovalVerifyArgs {
    secret_hex: String,
    approval_bytes_hex: String,
    tag_hex: String,
    expected_request_digest_hex: Option<String>,
}

fn handle_pairing_v2_approval_verify(args: PairingApprovalVerifyArgs) -> XResult<Value> {
    let secret: [u8; 16] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let keys = derive_pairing_keys(&secret);
    let approval_bytes = decode_hex_vec(&args.approval_bytes_hex, "approvalBytesHex")?;
    let tag = decode_hex_vec(&args.tag_hex, "tagHex")?;
    let expected_digest: Option<[u8; 32]> = match args.expected_request_digest_hex.as_deref() {
        Some(h) => Some(decode_hex_exact(h, "expectedRequestDigestHex")?),
        None => None,
    };
    let approval = verify_pairing_approval_bytes_and_tag(
        &keys,
        &approval_bytes,
        &tag,
        expected_digest.as_ref(),
        None,
    )
    .map_err(|e| format!("verify_pairing_approval_bytes_and_tag failed: {e}"))?;
    let rows: Vec<Value> = approval
        .rows
        .iter()
        .map(|r| {
            json!({
                "genesisHex": hex::encode(r.genesis),
                "admissionRecordHashHex": hex::encode(r.admission_record_hash),
            })
        })
        .collect();
    Ok(json!({
        "requestDigestHex": hex::encode(approval.request_digest),
        "approverDeviceIdHex": hex::encode(approval.approver_device_id),
        "rows": rows,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultPasswordSealArgs {
    password: String,
    vault_id_hex: String,
    generation: u64,
    master_key_hex: String,
    m_cost_kib: u32,
    t_cost: u32,
    p_cost: u32,
    salt_hex: Option<String>,
    inner_nonce_hex: Option<String>,
    outer_nonce_hex: Option<String>,
}

fn handle_vault_v1_password_seal(args: VaultPasswordSealArgs) -> XResult<Value> {
    let password_bytes = normalize_recovery_password(&args.password)
        .map_err(|e| format!("normalize_recovery_password failed: {e}"))?;
    let entry_id = password_wrap_entry_id(&args.vault_id_hex, args.generation)
        .map_err(|e| format!("password_wrap_entry_id failed: {e}"))?;
    let master_bytes: [u8; 32] = decode_hex_exact(&args.master_key_hex, "masterKeyHex")?;
    let master_key = VaultMasterKey::from_bytes(master_bytes);
    let kdf = Argon2idParams::new(args.m_cost_kib, args.t_cost, args.p_cost)
        .map_err(|e| format!("invalid Argon2idParams: {e}"))?;
    let salt: [u8; 32] = decode_optional_or_random(args.salt_hex.as_deref(), "saltHex")?;
    let inner_nonce: [u8; 24] =
        decode_optional_or_random(args.inner_nonce_hex.as_deref(), "innerNonceHex")?;
    let outer_nonce: [u8; 24] =
        decode_optional_or_random(args.outer_nonce_hex.as_deref(), "outerNonceHex")?;

    let entry = seal_password_wrap_bytes(
        &password_bytes,
        &args.vault_id_hex,
        &entry_id,
        &master_key,
        &kdf,
        &salt,
        inner_nonce,
        outer_nonce,
    )
    .map_err(|e| format!("seal_password_wrap_bytes failed: {e}"))?;

    Ok(json!({
        "entryId": entry.entry_id,
        "revision": entry.revision,
        "bodyHex": hex::encode(&entry.body),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultPasswordOpenArgs {
    password: String,
    vault_id_hex: String,
    entry_id: String,
    revision: u64,
    body_hex: String,
}

fn handle_vault_v1_password_open(args: VaultPasswordOpenArgs) -> XResult<Value> {
    let body = decode_hex_vec(&args.body_hex, "bodyHex")?;
    let entry = VaultCiphertext {
        entry_id: args.entry_id,
        revision: args.revision,
        body,
    };
    let master_key = open_password_wrap(&args.password, &args.vault_id_hex, &entry)
        .map_err(|e| format!("open_password_wrap failed: {e}"))?;
    Ok(json!({
        "masterKeyHex": hex::encode(master_key.as_bytes()),
    }))
}

fn parse_vault_purpose(s: &str) -> XResult<VaultPurpose> {
    match s {
        "file-wrap" => Ok(VaultPurpose::FileWrap),
        "prf-wrap" => Ok(VaultPurpose::PrfWrap),
        "password-wrap" => Ok(VaultPurpose::PasswordWrap),
        "workspace-entry" => Ok(VaultPurpose::WorkspaceEntry),
        "index" => Ok(VaultPurpose::Index),
        other => Err(format!("unknown vault purpose '{other}'")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultEntrySealArgs {
    secret_hex: String,
    vault_id_hex: String,
    entry_id: String,
    revision: u64,
    previous_hex: Option<String>,
    purpose: String,
    plaintext_hex: String,
    inner_nonce_hex: Option<String>,
    outer_nonce_hex: Option<String>,
}

fn handle_vault_v1_entry_seal(args: VaultEntrySealArgs) -> XResult<Value> {
    let secret: [u8; 32] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let purpose = parse_vault_purpose(&args.purpose)?;
    let plaintext = decode_hex_vec(&args.plaintext_hex, "plaintextHex")?;
    let inner_nonce: [u8; 24] =
        decode_optional_or_random(args.inner_nonce_hex.as_deref(), "innerNonceHex")?;
    let outer_nonce: [u8; 24] =
        decode_optional_or_random(args.outer_nonce_hex.as_deref(), "outerNonceHex")?;
    let ct = seal_vault_entry(
        &secret,
        &args.vault_id_hex,
        &args.entry_id,
        args.revision,
        args.previous_hex.as_deref(),
        purpose,
        &plaintext,
        inner_nonce,
        outer_nonce,
    )
    .map_err(|e| format!("seal_vault_entry failed: {e}"))?;
    let digest_hex = ct.digest_hex().map_err(|e| e.to_string())?;
    Ok(json!({
        "entryId": ct.entry_id,
        "revision": ct.revision,
        "bodyHex": hex::encode(&ct.body),
        "digestHex": digest_hex,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultEntryOpenArgs {
    secret_hex: String,
    vault_id_hex: String,
    entry_id: String,
    revision: u64,
    body_hex: String,
    expected_purpose: Option<String>,
}

fn handle_vault_v1_entry_open(args: VaultEntryOpenArgs) -> XResult<Value> {
    let secret: [u8; 32] = decode_hex_exact(&args.secret_hex, "secretHex")?;
    let body = decode_hex_vec(&args.body_hex, "bodyHex")?;
    let expected_purpose = match args.expected_purpose.as_deref() {
        Some(p) => Some(parse_vault_purpose(p)?),
        None => None,
    };
    let ct = VaultCiphertext {
        entry_id: args.entry_id,
        revision: args.revision,
        body,
    };
    let opened = decrypt_vault_entry(&secret, &args.vault_id_hex, &ct, expected_purpose)
        .map_err(|e| format!("decrypt_vault_entry failed: {e}"))?;
    Ok(json!({
        "plaintextHex": hex::encode(&*opened),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientCustodyBindingDto {
    account_id: String,
    workspace_id: String,
    genesis_hex: String,
    device_id_hex: String,
    installation_id: String,
}

fn to_client_binding(dto: ClientCustodyBindingDto) -> XResult<ClientCustodyBinding> {
    Ok(ClientCustodyBinding {
        account_id: dto.account_id,
        workspace_id: dto.workspace_id,
        genesis: decode_hex_exact(&dto.genesis_hex, "genesisHex")?,
        device_id: decode_hex_exact(&dto.device_id_hex, "deviceIdHex")?,
        installation_id: dto.installation_id,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientCustodyWrapArgs {
    kek_hex: String,
    binding: ClientCustodyBindingDto,
    purpose: String,
    plaintext_hex: String,
    nonce_hex: Option<String>,
}

fn handle_custody_v2_client_wrap(args: ClientCustodyWrapArgs) -> XResult<Value> {
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let binding = to_client_binding(args.binding)?;
    let purpose = ClientKeyPurpose::parse(&args.purpose)
        .map_err(|e| format!("invalid ClientKeyPurpose: {e}"))?;
    let plaintext = decode_hex_vec(&args.plaintext_hex, "plaintextHex")?;
    let nonce: [u8; 12] = decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;
    let aad = client_custody_aad(&binding, purpose)
        .map_err(|e| format!("client_custody_aad failed: {e}"))?;
    let blob = client_custody_wrap_with_nonce(&kek, &binding, purpose, &nonce, &plaintext)
        .map_err(|e| format!("client_custody_wrap_with_nonce failed: {e}"))?;
    Ok(json!({
        "blobHex": hex::encode(blob),
        "aadHex": hex::encode(aad),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientCustodyUnwrapArgs {
    kek_hex: String,
    binding: ClientCustodyBindingDto,
    purpose: String,
    blob_hex: String,
}

fn handle_custody_v2_client_unwrap(args: ClientCustodyUnwrapArgs) -> XResult<Value> {
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let binding = to_client_binding(args.binding)?;
    let purpose = ClientKeyPurpose::parse(&args.purpose)
        .map_err(|e| format!("invalid ClientKeyPurpose: {e}"))?;
    let blob = decode_hex_vec(&args.blob_hex, "blobHex")?;
    let aad = client_custody_aad(&binding, purpose)
        .map_err(|e| format!("client_custody_aad failed: {e}"))?;
    let pt = client_custody_unwrap(&kek, &binding, purpose, &blob)
        .map_err(|e| format!("client_custody_unwrap failed: {e}"))?;
    Ok(json!({
        "plaintextHex": hex::encode(&*pt),
        "aadHex": hex::encode(aad),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeCustodySealArgs {
    kek_hex: String,
    aad_hex: String,
    plaintext_hex: String,
    nonce_hex: Option<String>,
}

fn handle_custody_v2_node_seal(args: NodeCustodySealArgs) -> XResult<Value> {
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let aad = decode_hex_vec(&args.aad_hex, "aadHex")?;
    let plaintext = decode_hex_vec(&args.plaintext_hex, "plaintextHex")?;
    let nonce: [u8; 24] = decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;
    let blob = seal_node_custody_with_nonce(&kek, &aad, &plaintext, &nonce)
        .map_err(|e| format!("seal_node_custody_with_nonce failed: {e}"))?;
    Ok(json!({ "blobHex": hex::encode(blob) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeCustodyOpenArgs {
    kek_hex: String,
    blob_hex: String,
    expected_aad_hex: Option<String>,
}

fn handle_custody_v2_node_open(args: NodeCustodyOpenArgs) -> XResult<Value> {
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let blob = decode_hex_vec(&args.blob_hex, "blobHex")?;
    let expected_aad = match args.expected_aad_hex.as_deref() {
        Some(h) => Some(decode_hex_vec(h, "expectedAadHex")?),
        None => None,
    };
    let (aad, pt) = open_node_custody(&kek, expected_aad.as_deref(), &blob)
        .map_err(|e| format!("open_node_custody failed: {e}"))?;
    Ok(json!({
        "aadHex": hex::encode(aad),
        "plaintextHex": hex::encode(&*pt),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeDeviceSealArgs {
    kek_hex: String,
    genesis_hex: String,
    kind: String,
    transport_seed_hex: String,
    encryption_seed_hex: String,
    signature_seed_hex: String,
    nonce_hex: Option<String>,
}

fn parse_node_device_kind(kind: &str) -> XResult<NodeDeviceKind> {
    match kind {
        "personal" => Ok(NodeDeviceKind::Personal),
        "machine" => Ok(NodeDeviceKind::Machine),
        other => Err(format!("invalid NodeDeviceKind '{other}'")),
    }
}

fn handle_custody_v2_node_device_seal(args: NodeDeviceSealArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let kind = parse_node_device_kind(&args.kind)?;
    let secrets = NodeDeviceSecrets {
        transport_seed: decode_hex_exact(&args.transport_seed_hex, "transportSeedHex")?,
        encryption_seed: decode_hex_exact(&args.encryption_seed_hex, "encryptionSeedHex")?,
        signature_seed: decode_hex_exact(&args.signature_seed_hex, "signatureSeedHex")?,
    };
    let nonce: [u8; 24] = decode_optional_or_random(args.nonce_hex.as_deref(), "nonceHex")?;
    let (id, blob) = seal_node_device_with_nonce(&kek, &genesis, kind, &secrets, &profile, &nonce)
        .map_err(|e| format!("seal_node_device_with_nonce failed: {e}"))?;
    Ok(json!({
        "blobHex": hex::encode(blob),
        "deviceIdHex": hex::encode(id.device_id),
        "encryptionPublicKeyHex": hex::encode(id.encryption_public_key),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeDeviceOpenArgs {
    kek_hex: String,
    genesis_hex: String,
    kind: String,
    blob_hex: String,
}

fn handle_custody_v2_node_device_open(args: NodeDeviceOpenArgs) -> XResult<Value> {
    let profile = ProtocolProfile::lody_v1();
    let kek: [u8; 32] = decode_hex_exact(&args.kek_hex, "kekHex")?;
    let genesis: [u8; 32] = decode_hex_exact(&args.genesis_hex, "genesisHex")?;
    let kind = parse_node_device_kind(&args.kind)?;
    let blob = decode_hex_vec(&args.blob_hex, "blobHex")?;
    let (secrets, id) = open_node_device(&kek, &genesis, kind, &profile, &blob)
        .map_err(|e| format!("open_node_device failed: {e}"))?;
    Ok(json!({
        "deviceIdHex": hex::encode(id.device_id),
        "transportSeedHex": hex::encode(secrets.transport_seed),
        "encryptionSeedHex": hex::encode(secrets.encryption_seed),
        "signatureSeedHex": hex::encode(secrets.signature_seed),
    }))
}
