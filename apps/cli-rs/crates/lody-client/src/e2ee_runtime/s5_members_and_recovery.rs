//! Wave `S5-E2EE` member invitation/join/decision/revoke/retire, machine sharing policy,
//! manage list/action, recovery bundle/vault, and checkpoint replacement handlers.

use super::LoroE2eeRuntimeEngine;
use super::binding::{decode_hex_32, map_runtime_err};
use super::custody_state::{
    PersistedLinkSecret, PersistedPendingJoin, load_link_secrets, load_pending_joins,
    save_link_secrets, save_pending_joins,
};
use super::pins::is_valid_genesis_hash;
use super::projection::{format_safety_number_from_bytes, safety_number_from_hex};
use super::s5_ops::{StoredLinkSecret, decode_s5, encode_s5, random_bytes};
use super::s5_recovery::{
    fetch_and_verify_ledger_from_cloud, s5_recovery, s5_replace_checkpoint,
    try_install_custody_from_mailbox,
};
use crate::e2ee::ClientE2eeEngine;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use hmac::{KeyInit as HmacKeyInit, Mac};
use lody_core::e2ee::machine_sharing::{
    MACHINE_SHARING_V4_DOMAIN, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
    MachineSharingScope, open_machine_sharing_frame_v1, seal_machine_sharing_frame_v1_with_nonce,
};
use lody_mobile_projection::{
    E2eeDeviceSummary, E2eeDeviceSummaryKind, E2eeInviteCreateParams, E2eeInviteCreateResult,
    E2eeInviteDecideParams, E2eeInviteDecideResult, E2eeInviteJoinParams, E2eeInviteJoinResult,
    E2eeInviteListPendingParams, E2eeInviteListPendingResult, E2eeInviteRevokeParams,
    E2eeInviteRevokeResult, E2eeMachineSharingListParams, E2eeMachineSharingListResult,
    E2eeMachineSharingPolicySummary, E2eeMachineSharingUpdateParams,
    E2eeMachineSharingUpdateResult, E2eeMailboxDeliverySummary, E2eeManageActionKind,
    E2eeManageActionParams, E2eeManageActionResult, E2eeManageListParams, E2eeManageListResult,
    E2eeMemberRetireParams, E2eeMemberRetireResult, E2eeMemberRole, E2eeMemberSummary,
    E2eePendingJoinRequest, E2eePendingJoinRequestMacStatus, E2eeStateEvent,
    E2eeWorkspaceStateKind,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::pq_sig::{
    RND_LEN, SignatureSeed, composite_sign, derive_device_p384_key,
};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, decode_member_evidence, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{KeyBundle, Role, UserId};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    DeviceCredentialBinding, sign_device_credential_binding, verify_device_credential_binding,
};
use loro_e2ee::{CustodyContainer, CustodyScope, KekCustody, RuntimeError, custody_kek_aad};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use url::form_urlencoded;
use zeroize::Zeroizing;

const MEMBER_LINK_MAC_DOMAIN: &str = "lody-e2ee/member-join-request-mac/v1\0";
const INVITE_TTL_MS: u64 = 48 * 60 * 60 * 1_000;
const MAX_KEY_PACKAGE_CHARS: usize = 40_960;
const MAX_EVIDENCE_BYTES: usize = 16_384;

pub(super) async fn dispatch(
    engine: &LoroE2eeRuntimeEngine,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        "e2eeInviteCreate" => s5_invite_create(engine, params).await,
        "e2eeInviteJoin" => Box::pin(s5_invite_join(engine, params)).await,
        "e2eeInviteListPending" => s5_invite_list_pending(engine, params).await,
        "e2eeInviteDecide" => Box::pin(s5_invite_decide(engine, params)).await,
        "e2eeInviteRevoke" => s5_invite_revoke(engine, params).await,
        "e2eeMachineSharingList" => s5_machine_sharing_list(engine, params).await,
        "e2eeMachineSharingUpdate" => s5_machine_sharing_update(engine, params).await,
        "e2eeManageList" => s5_manage_list(engine, params).await,
        "e2eeManageAction" => Box::pin(s5_manage_action(engine, params)).await,
        "e2eeMemberRetire" => s5_member_retire(engine, params).await,
        "e2eeRecovery" => Box::pin(s5_recovery(engine, params)).await,
        "e2eeReplaceCheckpoint" => Box::pin(s5_replace_checkpoint(engine, params)).await,
        _ => Err(PortError::capability_unavailable(method)),
    }
}

fn parse_link_secret_bytes(link_secret: &str) -> PortResult<[u8; 16]> {
    let trimmed = link_secret.trim();
    if trimmed.len() != 22
        || !trimmed
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid member invite link secret",
        ));
    }
    let decoded = URL_SAFE_NO_PAD.decode(trimmed).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid base64url member invite link secret",
        )
    })?;
    let bytes: [u8; 16] = decoded.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "member invite link secret must be 16 bytes",
        )
    })?;
    if URL_SAFE_NO_PAD.encode(bytes) != trimmed {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "non-canonical member invite link secret",
        ));
    }
    Ok(bytes)
}

/// Computes `HMAC-SHA256(linkSecretBytes, "lody-e2ee/member-join-request-mac/v1\0" ||
/// workspaceId || "\0" || genesisHash || "\0" || sha256(token) || sha256(keyPackageHex))`
/// byte-for-byte compatible with TS `packages/e2ee-client/src/member.ts`.
pub(super) fn compute_join_request_mac(
    link_secret: &str,
    workspace_id: &str,
    genesis_hash: &str,
    token: &str,
    key_package_hex: &str,
) -> PortResult<String> {
    let secret_bytes = parse_link_secret_bytes(link_secret)?;
    type HmacSha256 = hmac::Hmac<sha2::Sha256>;
    let mut mac = <HmacSha256 as HmacKeyInit>::new_from_slice(&secret_bytes)
        .unwrap_or_else(|_| unreachable!("HMAC accepts 16-byte key"));
    let token_hash = Sha256::digest(token.as_bytes());
    let pkg_hash = Sha256::digest(key_package_hex.as_bytes());
    mac.update(MEMBER_LINK_MAC_DOMAIN.as_bytes());
    mac.update(workspace_id.as_bytes());
    mac.update(b"\0");
    mac.update(genesis_hash.as_bytes());
    mac.update(b"\0");
    mac.update(&token_hash);
    mac.update(&pkg_hash);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn user_id_from_account(account_id: &str) -> PortResult<UserId> {
    super::ledger_user_id_from_account_id(account_id)
}

struct DecodedMemberKeyPackage {
    fields: MemberEvidenceFields,
    evidence_bytes: Vec<u8>,
    device_id: [u8; 32],
    safety_number: String,
}

fn decode_v2_member_key_package(raw: &str) -> PortResult<DecodedMemberKeyPackage> {
    if raw.len() > MAX_KEY_PACKAGE_CHARS {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "member keyPackage exceeds max size",
        ));
    }
    let val: Value = serde_json::from_str(raw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "member keyPackage must be a valid v2 JSON object",
        )
    })?;
    let obj = val.as_object().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "member keyPackage must be a JSON object",
        )
    })?;
    if obj.len() != 4 || obj.get("version").and_then(Value::as_u64) != Some(2) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "member keyPackage must have strict v2 schema",
        ));
    }
    let evidence_hex = obj
        .get("evidenceHex")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "keyPackage missing evidenceHex",
            )
        })?;
    let cred_hash_hex = obj
        .get("credentialHash")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "keyPackage missing credentialHash",
            )
        })?;
    let binding_sig_hex = obj
        .get("bindingSignature")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "keyPackage missing bindingSignature",
            )
        })?;

    if !is_valid_genesis_hash(cred_hash_hex) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "keyPackage credentialHash must be 64 lowercase hex chars",
        ));
    }
    if binding_sig_hex.len() != 192
        || !binding_sig_hex
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "keyPackage bindingSignature must be 192 lowercase hex chars",
        ));
    }
    if evidence_hex.is_empty()
        || !evidence_hex.len().is_multiple_of(2)
        || evidence_hex.len() > MAX_EVIDENCE_BYTES * 2
        || !evidence_hex
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "keyPackage evidenceHex must be canonical lowercase hex <= 16 KiB",
        ));
    }

    let evidence_bytes = hex::decode(evidence_hex)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid evidenceHex"))?;
    let credential_hash = decode_hex_32(cred_hash_hex, "credentialHash")?;
    let binding_sig_bytes = hex::decode(binding_sig_hex)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid bindingSignature"))?;

    let profile = ProtocolProfile::LODY_V1;
    let (fields, _digest) = decode_member_evidence(&evidence_bytes, &profile).map_err(|_| {
        PortError::new(
            PortErrorKind::Forbidden,
            "invalid or unauthenticated member join evidence",
        )
    })?;
    if fields.expires_at.is_none() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "member join evidence missing expiresAt",
        ));
    }
    let device_id = fields.key_bundle.device_id(&profile);
    let binding = DeviceCredentialBinding {
        genesis: fields.genesis,
        pairing_session_id: fields.request_id,
        device_id,
        credential_hash,
    };
    verify_device_credential_binding(
        &binding,
        fields.key_bundle.signing_public_key(),
        &binding_sig_bytes,
    )
    .map_err(|_| {
        PortError::new(
            PortErrorKind::Forbidden,
            "invalid member keyPackage device credential binding signature",
        )
    })?;
    let safety_number = format_safety_number_from_bytes(&device_id);
    Ok(DecodedMemberKeyPackage {
        fields,
        evidence_bytes,
        device_id,
        safety_number,
    })
}

fn percent_encode_component(raw: &str) -> String {
    form_urlencoded::Serializer::new(String::new())
        .append_pair("v", raw)
        .finish()
        .strip_prefix("v=")
        .unwrap_or(raw)
        .replace('+', "%20")
}

async fn load_merged_link_secrets(
    engine: &LoroE2eeRuntimeEngine,
) -> PortResult<BTreeMap<String, StoredLinkSecret>> {
    let mut out: BTreeMap<String, StoredLinkSecret> = engine
        .pending_link_secrets
        .lock()
        .await
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    for (token, entry) in load_link_secrets(engine).await? {
        out.entry(token).or_insert(StoredLinkSecret {
            link_secret: entry.link_secret,
            genesis_hash: entry.genesis_hash,
        });
    }
    Ok(out)
}

async fn persist_link_secret(
    engine: &LoroE2eeRuntimeEngine,
    token: &str,
    workspace_id: &str,
    genesis_hash: &str,
    link_secret: Zeroizing<String>,
) -> PortResult<()> {
    engine.pending_link_secrets.lock().await.insert(
        token.to_string(),
        StoredLinkSecret {
            link_secret: link_secret.clone(),
            genesis_hash: genesis_hash.to_string(),
        },
    );
    let mut disk = load_link_secrets(engine).await?;
    disk.insert(
        token.to_string(),
        PersistedLinkSecret {
            workspace_id: workspace_id.to_string(),
            genesis_hash: genesis_hash.to_string(),
            link_secret,
        },
    );
    save_link_secrets(engine, &disk).await
}

async fn remove_persisted_link_secret(
    engine: &LoroE2eeRuntimeEngine,
    token: &str,
) -> PortResult<()> {
    engine.pending_link_secrets.lock().await.remove(token);
    let mut disk = load_link_secrets(engine).await?;
    if disk.remove(token).is_some() {
        save_link_secrets(engine, &disk).await?;
    }
    Ok(())
}

async fn load_pending_join_for_workspace(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &str,
) -> PortResult<Option<PersistedPendingJoin>> {
    if let Some(mem) = engine
        .pending_member_joins
        .lock()
        .await
        .get(workspace_id)
        .cloned()
    {
        return Ok(Some(mem));
    }
    let disk = load_pending_joins(engine).await?;
    if let Some(found) = disk.get(workspace_id).cloned() {
        engine
            .pending_member_joins
            .lock()
            .await
            .insert(workspace_id.to_string(), found.clone());
        return Ok(Some(found));
    }
    Ok(None)
}

async fn save_pending_join_for_workspace(
    engine: &LoroE2eeRuntimeEngine,
    record: PersistedPendingJoin,
) -> PortResult<()> {
    let ws_id = record.workspace_id.clone();
    engine
        .pending_member_joins
        .lock()
        .await
        .insert(ws_id.clone(), record.clone());
    let mut disk = load_pending_joins(engine).await?;
    disk.insert(ws_id, record);
    save_pending_joins(engine, &disk).await
}

async fn remove_pending_join_for_workspace(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &str,
) -> PortResult<()> {
    engine
        .pending_member_joins
        .lock()
        .await
        .remove(workspace_id);
    let mut disk = load_pending_joins(engine).await?;
    if disk.remove(workspace_id).is_some() {
        save_pending_joins(engine, &disk).await?;
    }
    Ok(())
}

/// Attempts to claim and cryptographically unlock an approved member join from
/// KEK-sealed pending join material (`e2eeMembers:claim` -> checkpoint + ledger verify ->
/// mailbox fetch -> epoch unwrap -> custody persist -> `rt.unlock()`).
pub(super) async fn try_claim_and_unlock_pending_join(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
) -> PortResult<Option<E2eeInviteJoinResult>> {
    let Some(pending) = load_pending_join_for_workspace(engine, &ws.0).await? else {
        return Ok(None);
    };
    let cloud = engine.require_cloud_rpc()?;
    let claim_req_id = pending
        .server_request_id
        .as_deref()
        .unwrap_or(&pending.request_id_hex);
    let claim_reply = cloud
        .call_convex(
            "query",
            "e2eeMembers:claim",
            Some(&ws.0),
            json!({
                "workspaceId": ws.0,
                "requestId": claim_req_id,
            }),
        )
        .await?;
    let claim_state = claim_reply["state"].as_str().unwrap_or("");
    if let Some(claim_ws) = claim_reply.get("workspaceId").and_then(Value::as_str)
        && claim_ws != ws.0
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2eeMembers:claim workspaceId mismatch",
        ));
    }
    if matches!(claim_state, "rejected" | "cancelled") {
        remove_pending_join_for_workspace(engine, &ws.0).await?;
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("member join request was {claim_state}"),
        ));
    }

    let gid = decode_hex_32(&pending.genesis_hash, "genesisHash")?;
    let (_records, view) = fetch_and_verify_ledger_from_cloud(engine, &cloud, &ws.0, gid).await?;

    // Verify invite offer checkpoint holds on verified ledger.
    let ckpt_pos = pending.offer_json["checkpointPosition"]
        .as_u64()
        .unwrap_or(0);
    let ckpt_hash_hex = pending.offer_json["checkpointHash"]
        .as_str()
        .unwrap_or(&pending.genesis_hash);
    if ckpt_pos == 0 {
        if ckpt_hash_hex != pending.genesis_hash {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invite checkpoint hash disagrees with genesisHash",
            ));
        }
    } else {
        let ckpt_hash = decode_hex_32(ckpt_hash_hex, "checkpointHash")?;
        if !view.has_verified_record_hash(&ckpt_hash) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invite offer checkpoint not present in verified ledger",
            ));
        }
    }

    let sig_raw = Zeroizing::new(
        BASE64_STANDARD
            .decode(&pending.signature_seed_b64)
            .map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "corrupt pending signature seed")
            })?,
    );
    let enc_raw = Zeroizing::new(
        BASE64_STANDARD
            .decode(&pending.encryption_seed_b64)
            .map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "corrupt pending encryption seed")
            })?,
    );
    let trn_raw = Zeroizing::new(
        BASE64_STANDARD
            .decode(&pending.transport_seed_b64)
            .map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "corrupt pending transport seed")
            })?,
    );
    let cred_raw = Zeroizing::new(
        BASE64_STANDARD
            .decode(&pending.credential_b64)
            .map_err(|_| PortError::new(PortErrorKind::Forbidden, "corrupt pending credential"))?,
    );
    let secrets =
        NodeDeviceSecrets {
            signature_seed: sig_raw.as_slice().try_into().map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "bad signature seed length")
            })?,
            encryption_seed: enc_raw.as_slice().try_into().map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "bad encryption seed length")
            })?,
            transport_seed: trn_raw.as_slice().try_into().map_err(|_| {
                PortError::new(PortErrorKind::Forbidden, "bad transport seed length")
            })?,
        };
    let cred_bytes: [u8; 32] = cred_raw
        .as_slice()
        .try_into()
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "bad credential length"))?;
    let cred_hex = Zeroizing::new(hex::encode(cred_bytes));

    let server_id = engine
        .control_backend
        .profile()
        .server_id
        .as_str()
        .to_string();
    let scope = CustodyScope {
        server_id,
        group_id: gid,
    };

    let _unused_cred_hex = &cred_hex;
    let installed =
        try_install_custody_from_mailbox(engine, &cloud, ws, &scope, &view, &secrets, &cred_bytes)
            .await?;
    if !installed {
        return Ok(None);
    }

    remove_pending_join_for_workspace(engine, &ws.0).await?;
    Ok(Some(E2eeInviteJoinResult {
        request_id: claim_req_id.to_string(),
        workspace_id: ws.0.clone(),
        status: "claimed".to_string(),
        safety_number: Some(pending.safety_number),
    }))
}

async fn s5_invite_create(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeInviteCreateParams = decode_s5("e2eeInviteCreate", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let cloud = engine.require_cloud_rpc()?;
    let mat = engine.unseal_active_device_material(&ws).await?;
    let is_email = p.email.as_deref().is_some_and(|e| !e.trim().is_empty());
    let mode = if is_email { "email" } else { "link" };
    let expires_at = engine
        .clock
        .now_epoch_ms()
        .as_u64()
        .saturating_add(INVITE_TTL_MS);

    let invite = engine
        .handle_invite_member(
            &ws,
            &json!({
                "mode": mode,
                "expiresAtMs": expires_at,
            }),
        )
        .await?;
    let token_hex = invite["tokenHex"].as_str().unwrap_or("").to_string();
    let sig_b64 = invite["signatureB64"].as_str().unwrap_or("");
    let offer_sig_hex = BASE64_STANDARD
        .decode(sig_b64)
        .map(hex::encode)
        .unwrap_or_default();

    let public_offer = json!({
        "version": 2,
        "workspaceId": p.workspace_id,
        "genesisHash": invite["genesisHash"],
        "endorser": invite["endorserDeviceId"],
        "token": token_hex,
        "mode": mode,
        "expiresAt": expires_at,
        "checkpointPosition": invite["checkpointPosition"],
        "checkpointHash": invite["checkpointHash"],
    });
    let mut offer_wire = public_offer.clone();
    if let Some(obj) = offer_wire.as_object_mut() {
        obj.insert("signature".to_string(), Value::String(offer_sig_hex));
    }

    let mut conv_args = json!({
        "workspaceId": p.workspace_id,
        "credential": mat.credential_hex.as_str(),
        "offer": offer_wire,
    });
    if let Some(ref email) = p.email
        && !email.trim().is_empty()
        && let Some(obj) = conv_args.as_object_mut()
    {
        obj.insert("email".to_string(), Value::String(email.trim().to_string()));
    }

    drop(
        cloud
            .call_convex(
                "mutation",
                "e2eeMembers:createInvitation",
                Some(&p.workspace_id),
                conv_args,
            )
            .await?,
    );

    let encoded_public_offer =
        percent_encode_component(&serde_json::to_string(&public_offer).unwrap_or_default());
    if is_email {
        return encode_s5(
            "e2eeInviteCreate",
            E2eeInviteCreateResult {
                invitation_id: token_hex.clone(),
                invite_url: format!("https://lody.ai/join/{token_hex}#e2ee={encoded_public_offer}"),
                share_secret: "email".to_string(),
                expires_at: expires_at as i64,
            },
        );
    }

    let secret_bytes = Zeroizing::new(random_bytes::<16>()?);
    let link_secret = Zeroizing::new(URL_SAFE_NO_PAD.encode(secret_bytes.as_slice()));
    persist_link_secret(
        engine,
        &token_hex,
        &p.workspace_id,
        &mat.genesis_hash,
        link_secret.clone(),
    )
    .await?;
    let encoded_secret = percent_encode_component(&link_secret);
    encode_s5(
        "e2eeInviteCreate",
        E2eeInviteCreateResult {
            invitation_id: token_hex.clone(),
            invite_url: format!(
                "https://lody.ai/join/{token_hex}#e2ee={encoded_public_offer}&s={encoded_secret}"
            ),
            share_secret: link_secret.to_string(),
            expires_at: expires_at as i64,
        },
    )
}

fn parse_invite_join_input(
    p: &E2eeInviteJoinParams,
) -> (Option<String>, Option<Value>, Option<String>) {
    let mut token = p
        .invite_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let mut offer_json: Option<Value> = None;
    let mut share_secret = p
        .share_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if let Some(ref raw_offer) = p.member_offer {
        let trimmed = raw_offer.trim();
        if trimmed.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                offer_json = Some(v);
            }
        } else if let Some((_before, fragment)) = trimmed.split_once('#') {
            if let Some(path_part) = trimmed.split('#').next()
                && let Some(tok) = path_part.rsplit('/').next()
                && token.is_none()
                && !tok.is_empty()
            {
                token = Some(tok.to_string());
            }
            for (k, v) in form_urlencoded::parse(fragment.as_bytes()) {
                if k == "e2ee" && offer_json.is_none() {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&v) {
                        offer_json = Some(parsed);
                    }
                } else if k == "s" && share_secret.is_none() {
                    share_secret = Some(v.into_owned());
                }
            }
        } else if let Some(tok) = trimmed.rsplit('/').next()
            && token.is_none()
            && !tok.is_empty()
        {
            token = Some(tok.to_string());
        }
    }
    if token.is_none() {
        token = offer_json
            .as_ref()
            .and_then(|o| o.get("token").and_then(Value::as_str))
            .map(ToOwned::to_owned);
    }
    (token, offer_json, share_secret)
}

async fn submit_and_finalize_pending_join(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &std::sync::Arc<dyn crate::e2ee::E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_bytes: [u8; 32],
    offer_genesis_rec_hex: Option<&str>,
    mut pending_rec: PersistedPendingJoin,
) -> PortResult<Value> {
    let mut submit_args = json!({
        "token": pending_rec.token,
        "keyPackageHex": pending_rec.key_package_json,
    });
    if let Some(ref mac) = pending_rec.request_mac
        && let Some(obj) = submit_args.as_object_mut()
    {
        obj.insert("requestMac".to_string(), Value::String(mac.clone()));
    }

    let submitted = cloud
        .call_convex(
            "mutation",
            "e2eeMembers:submit",
            Some(&pending_rec.workspace_id),
            submit_args,
        )
        .await?;

    // R33: Server reply workspaceId MUST match the offer's workspaceId before pinning!
    if submitted["workspaceId"].as_str() != Some(pending_rec.workspace_id.as_str()) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2eeMembers:submit workspaceId mismatch against invite offer",
        ));
    }

    // Verify server genesis record hash matches offer genesisHash BEFORE pinning Encrypted.
    if offer_genesis_rec_hex.is_none() {
        let (_recs, view) = fetch_and_verify_ledger_from_cloud(
            engine,
            cloud,
            &pending_rec.workspace_id,
            genesis_bytes,
        )
        .await?;
        if view.inspect_state().genesis != genesis_bytes {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "server ledger genesis does not match invite genesisHash",
            ));
        }
    }

    let request_id = submitted["requestId"]
        .as_str()
        .or_else(|| submitted["id"].as_str())
        .unwrap_or(&pending_rec.request_id_hex)
        .to_string();
    let status = submitted["state"].as_str().unwrap_or("pending").to_string();

    pending_rec.server_request_id = Some(request_id.clone());
    save_pending_join_for_workspace(engine, pending_rec.clone()).await?;

    // R33: Safe to pin Encrypted ONLY AFTER submit succeeded AND server genesis verified.
    engine.verify_and_pin_mode(
        ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: pending_rec.genesis_hash.clone(),
        },
    )?;

    engine.emit_runtime_state_event(E2eeStateEvent {
        workspace_id: pending_rec.workspace_id.clone(),
        state: E2eeWorkspaceStateKind::AwaitingApproval,
        genesis_hash: Some(pending_rec.genesis_hash),
        epoch: None,
        device_id: Some(pending_rec.device_id_hex),
        safety_number: Some(pending_rec.safety_number.clone()),
        reason: Some("member_join_submitted".to_string()),
        requires_recovery: None,
    });

    encode_s5(
        "e2eeInviteJoin",
        E2eeInviteJoinResult {
            request_id,
            workspace_id: pending_rec.workspace_id,
            status,
            safety_number: Some(pending_rec.safety_number),
        },
    )
}

async fn s5_invite_join(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeInviteJoinParams = decode_s5("e2eeInviteJoin", params)?;
    let (token_opt, offer_opt, share_secret_opt) = parse_invite_join_input(&p);

    // Allow claiming/completing an already-submitted KEK-sealed pending join.
    if let Some(ref explicit_ws) = p.workspace_id {
        let ws = WorkspaceId(explicit_ws.clone());
        if let Some(saved) = load_pending_join_for_workspace(engine, explicit_ws).await?
            && saved.server_request_id.is_some()
            && token_opt.as_deref().is_none_or(|t| t == saved.token)
        {
            if let Some(claimed) = Box::pin(try_claim_and_unlock_pending_join(engine, &ws)).await? {
                return encode_s5("e2eeInviteJoin", claimed);
            }
            return encode_s5(
                "e2eeInviteJoin",
                E2eeInviteJoinResult {
                    request_id: saved.server_request_id.unwrap_or(saved.request_id_hex),
                    workspace_id: explicit_ws.clone(),
                    status: "pending".to_string(),
                    safety_number: Some(saved.safety_number),
                },
            );
        }
    }

    let account_id = engine.current_account_id().await?;
    let cloud = engine.require_cloud_rpc()?;
    let token = token_opt.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: e2eeInviteJoin requires inviteToken or memberOffer",
        )
    })?;

    let mut preview_genesis_rec_hex: Option<String> = None;
    let mut offer = match offer_opt {
        Some(v) if v.get("workspaceId").is_some() && v.get("genesisHash").is_some() => v,
        _ => {
            let preview = cloud
                .call_convex(
                    "query",
                    "e2eeMembers:preview",
                    p.workspace_id.as_deref(),
                    json!({ "token": token }),
                )
                .await?;
            if preview["status"].as_str() != Some("available") {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "e2ee_invite_unavailable",
                ));
            }
            preview_genesis_rec_hex = preview
                .get("genesisRecordHex")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            preview["offer"].clone()
        }
    };
    if let Some(ref explicit_ws) = p.workspace_id
        && offer["workspaceId"].as_str() != Some(explicit_ws.as_str())
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee invite workspaceId mismatch",
        ));
    }

    let workspace_id = offer["workspaceId"]
        .as_str()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "offer missing workspaceId"))?
        .to_string();
    let genesis_hash = offer["genesisHash"]
        .as_str()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "offer missing genesisHash"))?
        .to_string();
    if !is_valid_genesis_hash(&genesis_hash) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "offer contains invalid genesisHash",
        ));
    }
    let genesis_bytes = decode_hex_32(&genesis_hash, "genesisHash")?;
    let ws = WorkspaceId(workspace_id.clone());

    // R33: Never upgrade an already-pinned Plaintext workspace via an invite link,
    // and never pin Encrypted before `submit` + server genesis verification succeed.
    engine.check_pin_isolation(&ws, true)?;
    if matches!(
        engine.pinned_mode(&ws),
        Some(WorkspaceSecurityMode::Plaintext)
    ) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "invite_plaintext_upgrade_forbidden: cannot upgrade a plaintext workspace to encrypted via invite link",
        ));
    }

    let expires_at = offer["expiresAt"]
        .as_u64()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "offer missing expiresAt"))?;
    let now_ms = engine.clock.now_epoch_ms().as_u64();
    if expires_at <= now_ms {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "member invite offer is expired",
        ));
    }

    // If an inline or preview genesis record was supplied, verify its hash before submission.
    let offer_genesis_rec_hex = offer
        .get("genesisRecordHex")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or(preview_genesis_rec_hex);
    if let Some(ref rec_hex) = offer_genesis_rec_hex {
        let rec_bytes = hex::decode(rec_hex)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid genesisRecordHex"))?;
        let computed = hash_record_bytes(&rec_bytes, &ProtocolProfile::LODY_V1).map_err(|_| {
            PortError::new(PortErrorKind::Forbidden, "corrupt invite genesisRecordHex")
        })?;
        if computed != genesis_bytes {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "invite genesisRecordHex does not hash to offer genesisHash",
            ));
        }
    }

    // Check if an identical pending join already exists before minting a new device identity.
    if let Some(mut saved) = load_pending_join_for_workspace(engine, &workspace_id).await?
        && saved.token == token
    {
        if saved.server_request_id.is_some() {
            if let Some(claimed) = Box::pin(try_claim_and_unlock_pending_join(engine, &ws)).await? {
                return encode_s5("e2eeInviteJoin", claimed);
            }
            return encode_s5(
                "e2eeInviteJoin",
                E2eeInviteJoinResult {
                    request_id: saved.server_request_id.unwrap_or(saved.request_id_hex),
                    workspace_id,
                    status: "pending".to_string(),
                    safety_number: Some(saved.safety_number),
                },
            );
        }
        // Previous `submit` failed after sealing pending join: idempotently retry with the exact
        // same sealed keyPackage and requestMac without locking out retries or rotating keys.
        if saved.request_mac.is_none()
            && let Some(secret) = share_secret_opt.as_deref()
        {
            saved.request_mac = Some(compute_join_request_mac(
                secret,
                &workspace_id,
                &genesis_hash,
                &token,
                &saved.key_package_json,
            )?);
            save_pending_join_for_workspace(engine, saved.clone()).await?;
        }
        let rec_hex_effective = offer_genesis_rec_hex
            .as_deref()
            .or(saved.genesis_record_hex.as_deref())
            .map(ToOwned::to_owned);
        return Box::pin(submit_and_finalize_pending_join(
            engine,
            &cloud,
            &ws,
            genesis_bytes,
            rec_hex_effective.as_deref(),
            saved,
        ))
        .await;
    }

    // Generate distinct CSPRNG device keys + credential + member join evidence + v2 JSON keyPackage.
    let sig_seed_raw = Zeroizing::new(random_bytes::<32>()?);
    let enc_seed_raw = Zeroizing::new(random_bytes::<32>()?);
    let trn_seed_raw = Zeroizing::new(random_bytes::<32>()?);
    let node_secrets = NodeDeviceSecrets {
        transport_seed: *trn_seed_raw,
        encryption_seed: *enc_seed_raw,
        signature_seed: *sig_seed_raw,
    };
    let profile = ProtocolProfile::LODY_V1;
    let ident = node_secrets
        .derive_identity(&profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("derive identity: {e}")))?;
    let sig_seed = SignatureSeed::from_bytes(*sig_seed_raw);
    let key_bundle = KeyBundle::from_parts(
        &ident.control_public_key,
        &ident.signing_public_key,
        &ident.encryption_public_key,
        &ident.transport_public_key,
    )
    .map_err(|e| PortError::new(PortErrorKind::Internal, format!("build key bundle: {e}")))?;
    let device_id_bytes = ident.device_id;
    let device_id_hex = hex::encode(device_id_bytes);
    let safety_number = format_safety_number_from_bytes(&device_id_bytes);

    let credential_bytes = Zeroizing::new(random_bytes::<32>()?);
    let credential_hash_bytes: [u8; 32] = Sha256::digest(credential_bytes.as_slice()).into();
    let cred_hash_hex = hex::encode(credential_hash_bytes);

    let invite_mode = offer["mode"].as_str().unwrap_or("link");
    let req_hash: [u8; 32] = if invite_mode == "email" {
        Sha256::digest(
            format!("lody-e2ee/member-join-request/email/v1\0{workspace_id}\0{token}").as_bytes(),
        )
        .into()
    } else {
        Sha256::digest(
            format!("lody-e2ee/member-join-request/v1\0{account_id}\0{workspace_id}\0{token}")
                .as_bytes(),
        )
        .into()
    };
    let mut request_id_bytes = [0u8; 16];
    request_id_bytes.copy_from_slice(&req_hash[..16]);
    let request_id_hex = hex::encode(request_id_bytes);
    let user_id = user_id_from_account(&account_id)?;

    let rnd = random_bytes::<32>()?;
    let member_fields = MemberEvidenceFields {
        genesis: genesis_bytes,
        request_id: request_id_bytes,
        user_id,
        key_bundle,
        expires_at: Some(expires_at),
    };
    let (evidence_cbor, _digest) =
        sign_member_evidence_with_rnd(&sig_seed_raw, &member_fields, &rnd, &profile).map_err(
            |e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("sign member evidence: {e}"),
                )
            },
        )?;
    let binding = DeviceCredentialBinding {
        genesis: genesis_bytes,
        pairing_session_id: request_id_bytes,
        device_id: device_id_bytes,
        credential_hash: credential_hash_bytes,
    };
    let binding_sig = sign_device_credential_binding(&binding, &sig_seed, &profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("sign binding: {e}")))?;
    let key_package_json = serde_json::to_string(&json!({
        "version": 2,
        "evidenceHex": hex::encode(&evidence_cbor),
        "credentialHash": cred_hash_hex,
        "bindingSignature": hex::encode(binding_sig),
    }))
    .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode keyPackage: {e}")))?;

    let request_mac = match share_secret_opt.as_deref() {
        Some(secret) => Some(compute_join_request_mac(
            secret,
            &workspace_id,
            &genesis_hash,
            &token,
            &key_package_json,
        )?),
        None => None,
    };

    if let Some(obj) = offer.as_object_mut() {
        obj.entry("workspaceId")
            .or_insert_with(|| json!(workspace_id));
    }

    // Seal pending seeds & credentials under KEK BEFORE network submission so crash/restart can resume.
    let pending_rec = PersistedPendingJoin {
        workspace_id: workspace_id.clone(),
        genesis_hash: genesis_hash.clone(),
        genesis_record_hex: offer_genesis_rec_hex.clone(),
        token: token.clone(),
        offer_json: offer,
        request_id_hex,
        server_request_id: None,
        request_mac,
        account_id,
        device_id_hex,
        signature_seed_b64: Zeroizing::new(BASE64_STANDARD.encode(*sig_seed_raw)),
        encryption_seed_b64: Zeroizing::new(BASE64_STANDARD.encode(*enc_seed_raw)),
        transport_seed_b64: Zeroizing::new(BASE64_STANDARD.encode(*trn_seed_raw)),
        credential_b64: Zeroizing::new(BASE64_STANDARD.encode(*credential_bytes)),
        key_package_json,
        safety_number,
    };
    save_pending_join_for_workspace(engine, pending_rec.clone()).await?;

    Box::pin(submit_and_finalize_pending_join(
        engine,
        &cloud,
        &ws,
        genesis_bytes,
        offer_genesis_rec_hex.as_deref(),
        pending_rec,
    ))
    .await
}

async fn s5_invite_list_pending(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeInviteListPendingParams = decode_s5("e2eeInviteListPending", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let cloud = engine.require_cloud_rpc()?;
    let mat = engine.unseal_active_device_material(&ws).await?;
    let reply = cloud
        .call_convex(
            "query",
            "e2eeMembers:pending",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
            }),
        )
        .await?;
    let items = reply["items"]
        .as_array()
        .or_else(|| reply.as_array())
        .cloned()
        .unwrap_or_default();
    let secrets = load_merged_link_secrets(engine).await?;
    let mut requests = Vec::with_capacity(items.len());

    for item in items {
        let request_id = item["requestId"]
            .as_str()
            .or_else(|| item["id"].as_str())
            .unwrap_or("")
            .to_string();
        let account_id = item["accountId"].as_str().unwrap_or("").to_string();
        let pkg_raw = item["keyPackageHex"].as_str().unwrap_or("");
        let safety_number = decode_v2_member_key_package(pkg_raw)
            .map(|decoded| decoded.safety_number)
            .unwrap_or_else(|_| format_safety_number_from_bytes(request_id.as_bytes()));
        let token = item["offer"]["token"].as_str().unwrap_or("");
        let mac_status = match (secrets.get(token), item["requestMac"].as_str()) {
            (Some(saved), Some(mac)) => match compute_join_request_mac(
                &saved.link_secret,
                &p.workspace_id,
                &saved.genesis_hash,
                token,
                pkg_raw,
            ) {
                Ok(expected) if mac.eq_ignore_ascii_case(&expected) => {
                    E2eePendingJoinRequestMacStatus::Verified
                }
                _ => E2eePendingJoinRequestMacStatus::Tampered,
            },
            (Some(_), None) => E2eePendingJoinRequestMacStatus::Tampered,
            (None, _) => E2eePendingJoinRequestMacStatus::Unverified,
        };
        requests.push(E2eePendingJoinRequest {
            request_id,
            account_id,
            member_name: item["applicantName"].as_str().map(ToOwned::to_owned),
            member_email: item["applicantEmail"].as_str().map(ToOwned::to_owned),
            mac_status,
            safety_number,
            created_at: item["createdAt"].as_i64().unwrap_or(0),
            expires_at: item["expiresAt"].as_i64().unwrap_or(0),
        });
    }

    encode_s5(
        "e2eeInviteListPending",
        E2eeInviteListPendingResult { requests },
    )
}

async fn s5_invite_decide(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeInviteDecideParams = decode_s5("e2eeInviteDecide", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let cloud = engine.require_cloud_rpc()?;
    let mat = engine.unseal_active_device_material(&ws).await?;

    if !p.approve {
        drop(
            cloud
                .call_convex(
                    "mutation",
                    "e2eeMembers:reject",
                    Some(&p.workspace_id),
                    json!({
                        "workspaceId": p.workspace_id,
                        "credential": mat.credential_hex.as_str(),
                        "requestId": p.request_id,
                    }),
                )
                .await?,
        );
        return encode_s5(
            "e2eeInviteDecide",
            E2eeInviteDecideResult {
                ok: true,
                status: "rejected".to_string(),
            },
        );
    }

    let req_doc = cloud
        .call_convex(
            "query",
            "e2eeMembers:read",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
                "requestId": p.request_id,
            }),
        )
        .await?;
    let pkg_raw = req_doc["keyPackageHex"].as_str().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "join request missing keyPackageHex",
        )
    })?;
    let decoded_pkg = decode_v2_member_key_package(pkg_raw)?;
    if decoded_pkg.fields.genesis != mat.scope.group_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "member join request genesis does not match workspace genesis",
        ));
    }
    let exp = decoded_pkg.fields.expires_at.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "member join evidence missing expiresAt",
        )
    })?;
    if exp <= engine.clock.now_epoch_ms().as_u64() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "member join request has expired",
        ));
    }

    // Verify link MAC using KEK-persisted secret whenever this device created the link invite.
    let secrets = load_merged_link_secrets(engine).await?;
    let token = req_doc["offer"]["token"].as_str().unwrap_or("");
    if let Some(saved) = secrets.get(token) {
        let actual_mac = req_doc["requestMac"].as_str().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "missing requestMac on link invite join request",
            )
        })?;
        let expected_mac = compute_join_request_mac(
            &saved.link_secret,
            &p.workspace_id,
            &saved.genesis_hash,
            token,
            pkg_raw,
        )?;
        if !actual_mac.eq_ignore_ascii_case(&expected_mac) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "tampered member join request MAC",
            ));
        }
    }

    if let Some(ref confirmed) = p.confirmed_safety_number
        && confirmed.trim() != decoded_pkg.safety_number.trim()
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "confirmedSafetyNumber mismatch",
        ));
    }

    let account_id = req_doc["accountId"].as_str().unwrap_or("").trim();
    if !account_id.is_empty()
        && (user_id_from_account(account_id)? != decoded_pkg.fields.user_id
            || super::account_id_from_ledger_user_id(&decoded_pkg.fields.user_id).as_deref()
                != Some(account_id))
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "member join evidence userId does not match request accountId",
        ));
    }

    let membership_id_hex = hex::encode(decoded_pkg.fields.request_id);
    let user_id_hex = hex::encode(decoded_pkg.fields.user_id);
    let kb = &decoded_pkg.fields.key_bundle;
    let evidence_b64 = BASE64_STANDARD.encode(&decoded_pkg.evidence_bytes);

    drop(
        engine
            .handle_admit_member(
                &ws,
                &json!({
                    "membershipId": membership_id_hex,
                    "requestId": membership_id_hex,
                    "userIdHex": user_id_hex,
                    "keyBundle": {
                        "controlPublicKeyB64": BASE64_STANDARD.encode(kb.control_public_key()),
                        "signingPublicKeyB64": BASE64_STANDARD.encode(kb.signing_public_key()),
                        "encryptionPublicKeyB64": BASE64_STANDARD.encode(kb.encryption_public_key()),
                        "transportPublicKeyB64": BASE64_STANDARD.encode(kb.transport_public_key()),
                    },
                    "evidenceCborB64": evidence_b64,
                    "expiresAt": exp,
                }),
            )
            .await?,
    );

    // Seal current workspace epoch key and deliver via e2eeMailbox:put for the admitted member device.
    let view = mat
        .runtime
        .sync_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;
    let (container, dek) = unseal_custody_and_epochs(engine, &ws, &mat).await?;
    let epoch_entry = container
        .installed_epochs
        .iter()
        .find(|e| e.epoch == view.epoch && e.commitment == view.epoch_commitment)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "missing current epoch key to deliver to admitted member",
            )
        })?;
    let epoch_key = loro_e2ee::custody::open_installed_epoch(
        &dek,
        &mat.scope.group_id,
        &container.device_id,
        epoch_entry,
    )
    .map_err(|e| map_runtime_err(&e))?;

    let env_ctx = EpochEnvelopeContext {
        genesis: mat.scope.group_id,
        epoch: view.epoch,
        sender_device_id: mat.device_id,
        recipient_device_id: decoded_pkg.device_id,
    };
    let frame = seal_epoch_envelope_with_rng(
        &env_ctx,
        &ProtocolProfile::LODY_V1,
        &mat.signature_seed,
        kb.encryption_public_key(),
        &epoch_key,
        Some(&epoch_entry.commitment),
        &mut OsCryptoRng,
    )
    .map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("seal member epoch envelope: {e}"),
        )
    })?;

    let mut id_hasher = Sha256::new();
    id_hasher.update(b"lody-e2ee/member-mailbox-id/v1\0");
    id_hasher.update(decoded_pkg.fields.request_id);
    id_hasher.update(decoded_pkg.device_id);
    id_hasher.update(view.epoch.to_be_bytes());
    let mailbox_id = hex::encode(&id_hasher.finalize()[..16]);

    let receipt = cloud
        .call_convex(
            "mutation",
            "e2eeMailbox:put",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
                "id": mailbox_id,
                "frameHex": hex::encode(&frame),
                "includeReceipt": true,
            }),
        )
        .await?;
    if receipt["frameHex"] != hex::encode(&frame) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "member mailbox delivery receipt frameHex mismatch",
        ));
    }

    encode_s5(
        "e2eeInviteDecide",
        E2eeInviteDecideResult {
            ok: true,
            status: "approved".to_string(),
        },
    )
}

async fn s5_invite_revoke(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeInviteRevokeParams = decode_s5("e2eeInviteRevoke", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let cloud = engine.require_cloud_rpc()?;
    let mat = engine.unseal_active_device_material(&ws).await?;
    let reply = cloud
        .call_convex(
            "mutation",
            "e2eeMembers:revoke",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
                "token": p.token,
            }),
        )
        .await?;
    remove_persisted_link_secret(engine, &p.token).await?;
    let revoked = reply["revoked"].as_bool().unwrap_or(true);
    encode_s5(
        "e2eeInviteRevoke",
        E2eeInviteRevokeResult { ok: true, revoked },
    )
}

async fn unseal_custody_and_epochs(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    mat: &super::s5_ops::ActiveDeviceMaterial,
) -> PortResult<(CustodyContainer, Zeroizing<[u8; 32]>)> {
    let loaded = engine
        .store
        .load(&mat.scope)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee custody not initialized"))?;
    let container = CustodyContainer::decode(&loaded.custody_blob)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let aad = custody_kek_aad(&mat.scope, &container.device_id).map_err(|e| map_runtime_err(&e))?;
    let kek = engine.kek_adapter(ws, "lody-host-kek");
    let dek = kek
        .unwrap_kek(&container.key_id, &aad, &container.wrapped_dek)
        .await
        .map_err(|e| map_runtime_err(&RuntimeError::Kek(e)))?;
    Ok((container, dek))
}

fn parse_sharing_head(
    head_res: Option<&Value>,
) -> (i64, bool, Option<String>, Option<Value>, Option<String>) {
    let Some(v) = head_res.filter(|v| !v.is_null()) else {
        return (0, false, None, None, None);
    };
    let head_obj = if v.get("head").is_some_and(Value::is_object) {
        &v["head"]
    } else {
        v
    };
    let revision = head_obj["revision"].as_i64().unwrap_or(0);
    let removed = head_obj["status"].as_str() == Some("removed");
    let digest = head_obj["digest"].as_str().map(ToOwned::to_owned);
    let expected_head = if head_obj["status"].is_string() {
        Some(head_obj.clone())
    } else {
        None
    };
    let inline_frame_hex = v["version"]["frameHex"]
        .as_str()
        .or_else(|| v["frameHex"].as_str())
        .map(ToOwned::to_owned);
    (revision, removed, digest, expected_head, inline_frame_hex)
}

async fn s5_machine_sharing_list(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeMachineSharingListParams = decode_s5("e2eeMachineSharingList", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let mat = engine.unseal_active_device_material(&ws).await?;
    let cloud = engine.require_cloud_rpc()?;
    let (_recs, ledger_view) =
        fetch_and_verify_ledger_from_cloud(engine, &cloud, &p.workspace_id, mat.scope.group_id)
            .await?;
    let snap = ledger_view.inspect_state();
    let (container, dek) = unseal_custody_and_epochs(engine, &ws, &mat).await?;
    let my_mid = mat.membership_id.map(hex::encode).unwrap_or_default();
    let profile = ProtocolProfile::LODY_V1;

    let mut policies = Vec::new();
    for (did, dev) in &snap.devices {
        let Some(machine_id) = dev
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let owner_mid = hex::encode(dev.membership_id);
        let generation_id = ledger_view
            .historical_device(did)
            .and_then(|record| record.generation_id)
            .unwrap_or(*did);
        let generation = hex::encode(generation_id);
        let scope = MachineSharingScope {
            workspace_id: ws.clone(),
            genesis_hash: mat.genesis_hash.clone(),
            machine_id: MachineId(machine_id.clone()),
            owner_membership_id: owner_mid.clone(),
            generation: generation.clone(),
        };
        scope.validate()?;

        let head_res = match cloud
            .call_convex(
                "action",
                "e2eeMachineSharing:readHead",
                Some(&p.workspace_id),
                json!({
                    "workspaceId": p.workspace_id,
                    "credential": mat.credential_hex.as_str(),
                    "machineId": machine_id,
                    "ownerMembershipId": owner_mid,
                    "generation": generation,
                    "includeVersion": true,
                }),
            )
            .await
        {
            Ok(v) => Some(v),
            Err(_) => cloud
                .call_convex(
                    "action",
                    "e2eeMachineSharing:readHead",
                    Some(&p.workspace_id),
                    json!({
                        "workspaceId": p.workspace_id,
                        "credential": mat.credential_hex.as_str(),
                        "machineId": machine_id,
                        "ownerMembershipId": owner_mid,
                        "generation": generation,
                    }),
                )
                .await
                .ok(),
        };
        let (revision, removed, _digest, _expected_head, mut frame_hex_opt) =
            parse_sharing_head(head_res.as_ref());

        let mut shared_with_team = false;
        let mut projects = Vec::new();
        let mut signer_revoked = false;
        let mut needs_re_sign = false;

        if !removed && revision > 0 {
            if frame_hex_opt.is_none() {
                let ver_res = cloud
                    .call_convex(
                        "action",
                        "e2eeMachineSharing:readVersion",
                        Some(&p.workspace_id),
                        json!({
                            "workspaceId": p.workspace_id,
                            "credential": mat.credential_hex.as_str(),
                            "machineId": machine_id,
                            "ownerMembershipId": owner_mid,
                            "generation": generation,
                            "revision": revision,
                        }),
                    )
                    .await?;
                frame_hex_opt = ver_res["frameHex"].as_str().map(ToOwned::to_owned);
            }
            let frame_hex = frame_hex_opt.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    "missing encrypted machine sharing frame for active revision",
                )
            })?;
            let frame_bytes = hex::decode(&frame_hex).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid machine sharing frameHex: {err}"),
                )
            })?;
            let (_outer, verified_policy, _signer_id) = open_machine_sharing_frame_v1(
                &scope,
                &frame_bytes,
                |_epoch, signer_id| {
                    let pk_slice = ledger_view
                        .historical_device_signing_key(signer_id)
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::Forbidden,
                                "machine sharing signer device not found in verified ledger",
                            )
                        })?;
                    if let Some(active_signer) = snap.devices.get(signer_id) {
                        if active_signer.membership_id != dev.membership_id {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "machine sharing policy signer membership mismatch",
                            ));
                        }
                    } else {
                        signer_revoked = true;
                        needs_re_sign = true;
                    }
                    <[u8; 97]>::try_from(pk_slice).map_err(|_| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "machine sharing signer P-384 key must be 97 bytes",
                        )
                    })
                },
                |epoch| {
                    let Some(entry) = container.installed_epochs.iter().find(|e| e.epoch == epoch)
                    else {
                        return Ok(None);
                    };
                    let epoch_key = loro_e2ee::custody::open_installed_epoch(
                        &dek,
                        &mat.scope.group_id,
                        &container.device_id,
                        entry,
                    )
                    .map_err(|e| map_runtime_err(&e))?;
                    Ok(Some(epoch_key))
                },
                &profile,
            )?;
            if verified_policy.revision as i64 != revision {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "machine sharing frame revision mismatch against head",
                ));
            }
            shared_with_team = verified_policy.shared_with_team;
            projects = verified_policy.projects;
        }

        policies.push(E2eeMachineSharingPolicySummary {
            machine_id,
            owner_membership_id: owner_mid.clone(),
            is_owner: !my_mid.is_empty() && owner_mid == my_mid,
            generation,
            revision,
            shared_with_team,
            projects,
            signer_revoked,
            needs_re_sign,
            removed,
        });
    }

    encode_s5(
        "e2eeMachineSharingList",
        E2eeMachineSharingListResult {
            workspace_id: p.workspace_id,
            policies,
        },
    )
}

async fn s5_machine_sharing_update(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeMachineSharingUpdateParams = decode_s5("e2eeMachineSharingUpdate", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let mat = engine.unseal_active_device_material(&ws).await?;
    let cloud = engine.require_cloud_rpc()?;
    let (_recs, ledger_view) =
        fetch_and_verify_ledger_from_cloud(engine, &cloud, &p.workspace_id, mat.scope.group_id)
            .await?;
    let snap = ledger_view.inspect_state();

    let (machine_dev_id, machine_dev) = snap
        .devices
        .iter()
        .find(|(_did, d)| d.machine_id.as_deref() == Some(p.machine_id.as_str()))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("machine '{}' not found in verified ledger", p.machine_id),
            )
        })?;
    let owner_membership_id = hex::encode(machine_dev.membership_id);
    let generation_id = ledger_view
        .historical_device(machine_dev_id)
        .and_then(|record| record.generation_id)
        .unwrap_or(*machine_dev_id);
    let generation = hex::encode(generation_id);
    let request_id = hex::encode(random_bytes::<16>()?);

    let head = cloud
        .call_convex(
            "action",
            "e2eeMachineSharing:readHead",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
                "machineId": p.machine_id,
                "ownerMembershipId": owner_membership_id,
                "generation": generation,
            }),
        )
        .await
        .unwrap_or(Value::Null);

    let (current_rev_i64, removed, previous_digest, expected_head, _) =
        parse_sharing_head(Some(&head));
    if removed {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "machine sharing resource was removed and is terminal",
        ));
    }
    let current_rev = u64::try_from(current_rev_i64).unwrap_or(0);
    let next_revision = current_rev.saturating_add(1);

    let (container, dek) = unseal_custody_and_epochs(engine, &ws, &mat).await?;
    let epoch_entry = container
        .installed_epochs
        .iter()
        .find(|e| e.epoch == snap.epoch && e.commitment == snap.epoch_commitment)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "missing current workspace epoch key for machine sharing seal",
            )
        })?;
    let epoch_key = loro_e2ee::custody::open_installed_epoch(
        &dek,
        &mat.scope.group_id,
        &container.device_id,
        epoch_entry,
    )
    .map_err(|e| map_runtime_err(&e))?;

    let (device_secrets, _ident) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &mat.scope.group_id,
        loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .map_err(|e| map_runtime_err(&e))?;

    let profile = ProtocolProfile::LODY_V1;
    let derived_id = device_secrets.derive_identity(&profile).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("derive identity for machine sharing: {e}"),
        )
    })?;
    let dev_p384 = derive_device_p384_key(&device_secrets.signature_seed, &profile);

    let scope = MachineSharingScope {
        workspace_id: ws.clone(),
        genesis_hash: mat.genesis_hash.clone(),
        machine_id: MachineId(p.machine_id.clone()),
        owner_membership_id: owner_membership_id.clone(),
        generation: generation.clone(),
    };
    let body = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: next_revision,
        previous_digest: previous_digest.clone(),
        shared_with_team: p.shared_with_team,
        projects: p.projects.clone().unwrap_or_default(),
        signer: hex::encode(mat.device_id),
        issued_at: engine.clock.now_epoch_ms().as_u64(),
        request_id: request_id.clone(),
        sessions: Vec::new(),
    };
    let encoded_body = body.encode_cbor()?;
    let sign_rnd = random_bytes::<RND_LEN>()?;
    let sig = composite_sign(
        &device_secrets.signature_seed,
        &profile,
        &sign_rnd,
        MACHINE_SHARING_V4_DOMAIN,
        &encoded_body,
    )
    .map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("composite sign machine sharing policy: {e}"),
        )
    })?;
    let outer = MachineSharingOuterEnvelope {
        policy_bytes: encoded_body,
        control_public_key: derived_id.control_public_key.to_vec(),
        device_signing_public_key: derived_id.signing_public_key.to_vec(),
        encryption_public_key: derived_id.encryption_public_key.to_vec(),
        transport_public_key: derived_id.transport_public_key.to_vec(),
        composite_signature: sig.to_vec(),
    };
    let nonce_bytes = random_bytes::<24>()?;
    let frame_bytes = seal_machine_sharing_frame_v1_with_nonce(
        &scope,
        snap.epoch,
        &epoch_key,
        &mat.device_id,
        dev_p384.private_scalar().as_slice(),
        &outer,
        &nonce_bytes,
    )?;
    let frame_hex = hex::encode(frame_bytes);

    let commit_reply = cloud
        .call_convex(
            "action",
            "e2eeMachineSharing:commit",
            Some(&p.workspace_id),
            json!({
                "workspaceId": p.workspace_id,
                "credential": mat.credential_hex.as_str(),
                "genesisHash": mat.genesis_hash,
                "machineId": p.machine_id,
                "ownerMembershipId": owner_membership_id,
                "generation": generation,
                "expectedHead": expected_head,
                "revision": next_revision,
                "previousDigest": previous_digest,
                "requestId": request_id,
                "frameHex": frame_hex,
            }),
        )
        .await?;

    let status = commit_reply["status"]
        .as_str()
        .unwrap_or("committed")
        .to_string();
    let committed = status == "committed";
    let rev_out = commit_reply["version"]["revision"]
        .as_i64()
        .unwrap_or(next_revision as i64);
    encode_s5(
        "e2eeMachineSharingUpdate",
        E2eeMachineSharingUpdateResult {
            ok: committed,
            status,
            revision: Some(rev_out),
            error_code: if committed {
                None
            } else {
                Some("e2ee_machine_sharing_conflict".to_string())
            },
        },
    )
}

async fn s5_manage_list(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeManageListParams = decode_s5("e2eeManageList", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let listed = engine.handle_list_devices(&ws).await?;
    let rt = engine.resolve_runtime_for_command(&ws, None).await?;
    let snap = rt
        .inspect_verified_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;

    let own_device_id = listed["deviceId"].as_str().unwrap_or("").to_string();
    let genesis_hash = hex::encode(snap.genesis);
    let epoch = i64::from(snap.epoch);
    let safety_number = safety_number_from_hex(&own_device_id).unwrap_or_default();

    let mut device_counts: std::collections::BTreeMap<String, i64> = Default::default();
    let mut devices = Vec::with_capacity(snap.devices.len());
    for (did, dev) in &snap.devices {
        let did_hex = hex::encode(did);
        let account_id = hex::encode(dev.membership_id);
        *device_counts.entry(account_id.clone()).or_insert(0) += 1;
        let is_machine = dev
            .machine_id
            .as_deref()
            .is_some_and(|m| !m.trim().is_empty());
        let kind = if is_machine {
            E2eeDeviceSummaryKind::Machine
        } else if did_hex == own_device_id {
            E2eeDeviceSummaryKind::Mobile
        } else {
            E2eeDeviceSummaryKind::Unknown
        };
        let label = match dev
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            Some(mid) => mid.to_string(),
            None => format!("Device {}", &did_hex[..8.min(did_hex.len())]),
        };
        devices.push(E2eeDeviceSummary {
            device_id: did_hex.clone(),
            account_id,
            label,
            kind,
            is_current: did_hex == own_device_id,
            revoked: false,
            safety_number: format_safety_number_from_bytes(did),
            label_from_note: None,
            approved_at: None,
        });
    }

    let mut members = Vec::with_capacity(snap.members.len());
    for (mid, m) in &snap.members {
        let mid_hex = hex::encode(mid);
        let role = match m.role {
            Role::Owner => E2eeMemberRole::Owner,
            Role::Admin => E2eeMemberRole::Admin,
            Role::Member => E2eeMemberRole::Member,
            Role::Guest => E2eeMemberRole::Guest,
        };
        members.push(E2eeMemberSummary {
            account_id: super::account_id_from_ledger_user_id(&m.user_id)
                .unwrap_or_else(|| hex::encode(m.user_id)),
            name: None,
            email: None,
            role,
            device_count: device_counts.get(&mid_hex).copied().unwrap_or(0),
            revoked: false,
        });
    }

    let delivery_summary = if let Some(cloud) = engine.cloud_rpc.as_ref()
        && let Ok(mat) = engine.unseal_active_device_material(&ws).await
        && let Ok(batch) = cloud
            .call_convex(
                "query",
                "e2eeMailbox:batchStatus",
                Some(&p.workspace_id),
                json!({
                    "workspaceId": p.workspace_id,
                    "credential": mat.credential_hex.as_str(),
                    "epoch": snap.epoch,
                }),
            )
            .await
    {
        Some(E2eeMailboxDeliverySummary {
            installed: batch["installed"].as_i64().unwrap_or(0),
            pending: batch["pending"].as_i64().unwrap_or(0),
            needs_repair: batch["needsRepair"].as_i64().unwrap_or(0),
        })
    } else {
        None
    };

    encode_s5(
        "e2eeManageList",
        E2eeManageListResult {
            workspace_id: p.workspace_id,
            genesis_hash,
            epoch,
            own_device_id,
            safety_number,
            devices,
            members,
            delivery_summary,
        },
    )
}

async fn s5_manage_action(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeManageActionParams = decode_s5("e2eeManageAction", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    match p.action {
        E2eeManageActionKind::RevokeDevice => {
            let target = p.target_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "targetId deviceId is required")
            })?;
            let reply = engine
                .handle_revoke_device(&ws, &json!({ "deviceId": target }))
                .await?;
            let epoch = reply["state"]["epoch"].as_i64();
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch,
                    status: "revoked".to_string(),
                },
            )
        }
        E2eeManageActionKind::RevokeMember => {
            let target = p.target_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "targetId memberId is required")
            })?;
            let reply = engine
                .handle_remove_member(&ws, &json!({ "memberId": target }))
                .await?;
            let epoch = reply["state"]["epoch"].as_i64();
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch,
                    status: "revoked".to_string(),
                },
            )
        }
        E2eeManageActionKind::RotateEpoch => {
            let reply = engine
                .handle_rotate_epoch(&ws, &json!({ "kind": "publish_epoch" }))
                .await?;
            let epoch = reply["epoch"].as_i64();
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch,
                    status: "rotated".to_string(),
                },
            )
        }
        E2eeManageActionKind::DeleteWorkspace => {
            let cloud = engine.require_cloud_rpc()?;
            let mat = engine.unseal_active_device_material(&ws).await?;
            drop(
                cloud
                    .call_convex(
                        "action",
                        "e2eeWorkspaces:deleteWorkspace",
                        Some(&p.workspace_id),
                        json!({
                            "workspaceId": p.workspace_id,
                        }),
                    )
                    .await?,
            );
            engine.unlocked_workspaces.write().remove(&ws);
            engine.emit_runtime_state_event(E2eeStateEvent {
                workspace_id: p.workspace_id,
                state: E2eeWorkspaceStateKind::Revoked,
                genesis_hash: Some(mat.genesis_hash),
                epoch: None,
                device_id: Some(hex::encode(mat.device_id)),
                safety_number: None,
                reason: Some("workspace_deleted".to_string()),
                requires_recovery: Some(false),
            });
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch: None,
                    status: "deleted".to_string(),
                },
            )
        }
    }
}

async fn s5_member_retire(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeMemberRetireParams = decode_s5("e2eeMemberRetire", params)?;
    let cloud = engine.require_cloud_rpc()?;
    drop(
        cloud
            .call_convex(
                "mutation",
                "e2eeMembers:retire",
                Some(&p.workspace_id),
                json!({
                    "workspaceId": p.workspace_id,
                    "token": p.token,
                    "keyPackageHex": p.key_package_hex,
                }),
            )
            .await?,
    );
    let ws = WorkspaceId(p.workspace_id.clone());
    engine.unlocked_workspaces.write().remove(&ws);
    engine.emit_runtime_state_event(E2eeStateEvent {
        workspace_id: p.workspace_id,
        state: E2eeWorkspaceStateKind::Revoked,
        genesis_hash: None,
        epoch: None,
        device_id: None,
        safety_number: None,
        reason: Some("member_retired".to_string()),
        requires_recovery: Some(false),
    });
    encode_s5(
        "e2eeMemberRetire",
        E2eeMemberRetireResult {
            ok: true,
            state: "retired".to_string(),
        },
    )
}
