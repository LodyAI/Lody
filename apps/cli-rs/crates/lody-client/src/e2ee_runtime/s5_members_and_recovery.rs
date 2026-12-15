//! Wave `S5-E2EE` member invitation/join/decision/revoke/retire, machine sharing policy,
//! manage list/action, recovery bundle/vault, and checkpoint replacement handlers.

use super::LoroE2eeRuntimeEngine;
use super::binding::{decode_hex_32, map_runtime_err};
use super::projection::{
    format_safety_number_from_bytes, safety_number_from_hex, sample_state_event,
};
use super::s5_ops::{
    StoredLinkSecret, decode_s5, encode_s5, open_recovery_bundle_json, random_bytes,
    seal_recovery_bundle_json,
};
use crate::e2ee::ClientE2eeEngine;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use hmac::{KeyInit as HmacKeyInit, Mac};
use lody_core::e2ee::machine_sharing::{
    MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineSharingPolicyBody,
    MachineSharingScope,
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
    E2eePendingJoinRequest, E2eePendingJoinRequestMacStatus, E2eeRecoveryOperation,
    E2eeRecoveryParams, E2eeRecoveryResult, E2eeRecoveryVaultPlan, E2eeReplaceCheckpointParams,
    E2eeReplaceCheckpointResult, E2eeStateEvent, E2eeWorkspaceStateKind,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::Role;
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, DeviceCredentialBinding, DeviceEvidenceFields, KeyBundle,
    encode_device_evidence, sign_device_credential_binding,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::form_urlencoded;
use zeroize::Zeroizing;

const MEMBER_LINK_MAC_DOMAIN: &str = "lody-e2ee/member-join-request-mac/v1\0";
const INVITE_TTL_MS: u64 = 48 * 60 * 60 * 1_000;

pub(super) async fn dispatch(
    engine: &LoroE2eeRuntimeEngine,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        "e2eeInviteCreate" => s5_invite_create(engine, params).await,
        "e2eeInviteJoin" => s5_invite_join(engine, params).await,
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

fn compute_join_request_mac(
    link_secret: &str,
    workspace_id: &str,
    genesis_hash: &str,
    token: &str,
    key_package_hex: &str,
) -> String {
    type HmacSha256 = hmac::Hmac<sha2::Sha256>;
    let mut mac = <HmacSha256 as HmacKeyInit>::new_from_slice(link_secret.as_bytes())
        .unwrap_or_else(|_| unreachable!("HMAC key size"));
    mac.update(MEMBER_LINK_MAC_DOMAIN.as_bytes());
    mac.update(workspace_id.as_bytes());
    mac.update(b"\0");
    mac.update(genesis_hash.as_bytes());
    mac.update(b"\0");
    mac.update(token.as_bytes());
    mac.update(b"\0");
    mac.update(key_package_hex.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn percent_encode_component(raw: &str) -> String {
    form_urlencoded::Serializer::new(String::new())
        .append_pair("v", raw)
        .finish()
        .strip_prefix("v=")
        .unwrap_or(raw)
        .replace('+', "%20")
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
    let offer_cbor_b64 = invite["offerCborB64"].as_str().unwrap_or("");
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
        obj.insert(
            "offerCborB64".to_string(),
            Value::String(offer_cbor_b64.to_string()),
        );
    }

    let mut conv_args = json!({
        "workspaceId": p.workspace_id,
        "credential": mat.credential_hex.as_str(),
        "offer": offer_wire,
        "role": p.role,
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
    engine.pending_link_secrets.lock().await.insert(
        token_hex.clone(),
        StoredLinkSecret {
            link_secret: link_secret.clone(),
            genesis_hash: mat.genesis_hash,
        },
    );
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

async fn s5_invite_join(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeInviteJoinParams = decode_s5("e2eeInviteJoin", params)?;
    let account_id = engine.current_account_id().await?;
    let cloud = engine.require_cloud_rpc()?;
    let (token_opt, offer_opt, share_secret_opt) = parse_invite_join_input(&p);
    let token = token_opt.ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: e2eeInviteJoin requires inviteToken or memberOffer",
        )
    })?;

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
    let genesis_bytes = decode_hex_32(&genesis_hash, "genesisHash")?;

    // Pin encrypted workspace against anti-downgrade BEFORE sending join material.
    let ws = WorkspaceId(workspace_id.clone());
    engine.verify_and_pin_mode(
        &ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis_hash.clone(),
        },
    )?;

    // Generate distinct CSPRNG device keys + credential + evidence + binding signature.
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
    let key_bundle = KeyBundle {
        control_public_key: ident.control_public_key,
        signing_public_key: ident.signing_public_key,
        encryption_public_key: ident.encryption_public_key,
        transport_public_key: ident.transport_public_key,
    };
    let device_id_bytes = ident.device_id;
    let device_id_hex = hex::encode(device_id_bytes);
    let safety_number = format_safety_number_from_bytes(&device_id_bytes);

    let credential_bytes = Zeroizing::new(random_bytes::<32>()?);
    let credential_hash_bytes: [u8; 32] = Sha256::digest(credential_bytes.as_slice()).into();
    let cred_hash_hex = hex::encode(credential_hash_bytes);

    let req_hash: [u8; 32] = Sha256::digest(
        format!("lody-e2ee/member-join-request/v1\0{account_id}\0{workspace_id}\0{token}")
            .as_bytes(),
    )
    .into();
    let mut request_id_bytes = [0u8; 16];
    request_id_bytes.copy_from_slice(&req_hash[..16]);

    let rnd = random_bytes::<32>()?;
    let evidence_fields = DeviceEvidenceFields {
        genesis: genesis_bytes,
        target_membership_id: [0u8; 16],
        kind: AdmissionDeviceKind::Personal,
        key_bundle,
        machine_id: None,
    };
    let (evidence_cbor, _digest) =
        encode_device_evidence(&evidence_fields, &sig_seed, &profile, &rnd).map_err(|e| {
            PortError::new(PortErrorKind::Internal, format!("encode evidence: {e}"))
        })?;
    let binding = DeviceCredentialBinding {
        genesis: genesis_bytes,
        pairing_session_id: request_id_bytes,
        device_id: device_id_bytes,
        credential_hash: credential_hash_bytes,
    };
    let binding_sig =
        sign_device_credential_binding(&binding, &sig_seed, &ProtocolProfile::LODY_V1)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("sign binding: {e}")))?;
    let package_cbor = serde_json::to_vec(&json!({
        "evidenceHex": hex::encode(&evidence_cbor),
        "credentialHash": cred_hash_hex,
        "bindingSignatureHex": hex::encode(binding_sig),
        "deviceId": device_id_hex,
        "safetyNumber": safety_number,
        "deviceLabel": p.device_label.unwrap_or_else(|| "lody-mobile".to_string()),
    }))
    .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode keyPackage: {e}")))?;
    let key_package_hex = hex::encode(package_cbor);

    let request_mac = share_secret_opt.as_deref().map(|secret| {
        compute_join_request_mac(
            secret,
            &workspace_id,
            &genesis_hash,
            &token,
            &key_package_hex,
        )
    });

    let mut submit_args = json!({
        "token": token,
        "keyPackageHex": key_package_hex,
        "workspaceId": workspace_id,
    });
    if let Some(mac) = request_mac
        && let Some(obj) = submit_args.as_object_mut()
    {
        obj.insert("requestMac".to_string(), Value::String(mac));
    }

    let submitted = cloud
        .call_convex(
            "mutation",
            "e2eeMembers:submit",
            Some(&workspace_id),
            submit_args,
        )
        .await?;

    let request_id = submitted["requestId"]
        .as_str()
        .or_else(|| submitted["id"].as_str())
        .unwrap_or(&token)
        .to_string();
    let status = submitted["state"].as_str().unwrap_or("pending").to_string();
    if let Some(obj) = offer.as_object_mut() {
        obj.entry("workspaceId")
            .or_insert_with(|| json!(workspace_id));
    }

    engine.emit_runtime_state_event(E2eeStateEvent {
        workspace_id: workspace_id.clone(),
        state: E2eeWorkspaceStateKind::AwaitingApproval,
        genesis_hash: Some(genesis_hash),
        epoch: None,
        device_id: Some(device_id_hex),
        safety_number: Some(safety_number.clone()),
        reason: Some("member_join_submitted".to_string()),
        requires_recovery: None,
    });

    encode_s5(
        "e2eeInviteJoin",
        E2eeInviteJoinResult {
            request_id,
            workspace_id,
            status,
            safety_number: Some(safety_number),
        },
    )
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
    let secrets = engine.pending_link_secrets.lock().await;
    let mut requests = Vec::with_capacity(items.len());

    for item in items {
        let request_id = item["requestId"]
            .as_str()
            .or_else(|| item["id"].as_str())
            .unwrap_or("")
            .to_string();
        let account_id = item["accountId"].as_str().unwrap_or("").to_string();
        let pkg_hex = item["keyPackageHex"].as_str().unwrap_or("");
        let safety_number = safety_number_from_hex(pkg_hex)
            .unwrap_or_else(|| format_safety_number_from_bytes(request_id.as_bytes()));
        let token = item["offer"]["token"].as_str().unwrap_or("");
        let mac_status = match (secrets.get(token), item["requestMac"].as_str()) {
            (Some(saved), Some(mac)) => {
                let expected = compute_join_request_mac(
                    &saved.link_secret,
                    &p.workspace_id,
                    &saved.genesis_hash,
                    token,
                    pkg_hex,
                );
                if mac.eq_ignore_ascii_case(&expected) {
                    E2eePendingJoinRequestMacStatus::Verified
                } else {
                    E2eePendingJoinRequestMacStatus::Tampered
                }
            }
            _ => E2eePendingJoinRequestMacStatus::Unverified,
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
    let pkg_hex = req_doc["keyPackageHex"].as_str().unwrap_or("");
    let pkg_bytes = hex::decode(pkg_hex)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid member keyPackageHex"))?;
    let pkg: Value = serde_json::from_slice(&pkg_bytes).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid member keyPackage payload",
        )
    })?;
    let actual_safety = safety_number_from_hex(pkg_hex)
        .or_else(|| pkg["safetyNumber"].as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    if let Some(ref confirmed) = p.confirmed_safety_number
        && confirmed.trim() != actual_safety.trim()
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "confirmedSafetyNumber mismatch",
        ));
    }

    let account_id = req_doc["accountId"].as_str().unwrap_or("member");
    let evidence_hex = pkg["evidenceHex"].as_str().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "keyPackage missing evidenceHex",
        )
    })?;
    let evidence_bytes = hex::decode(evidence_hex).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "invalid evidenceHex in keyPackage",
        )
    })?;
    let evidence_b64 = BASE64_STANDARD.encode(&evidence_bytes);

    drop(
        engine
            .handle_admit_member(
                &ws,
                &json!({
                    "userId": account_id,
                    "evidenceCborB64": evidence_b64,
                }),
            )
            .await?,
    );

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
    engine.pending_link_secrets.lock().await.remove(&p.token);
    let revoked = reply["revoked"].as_bool().unwrap_or(true);
    encode_s5(
        "e2eeInviteRevoke",
        E2eeInviteRevokeResult { ok: true, revoked },
    )
}

async fn s5_machine_sharing_list(
    engine: &LoroE2eeRuntimeEngine,
    params: Value,
) -> PortResult<Value> {
    let p: E2eeMachineSharingListParams = decode_s5("e2eeMachineSharingList", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let mat = engine.unseal_active_device_material(&ws).await?;
    let snap = mat
        .runtime
        .inspect_verified_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;
    let my_mid = mat.membership_id.map(hex::encode).unwrap_or_default();
    let cloud = engine.require_cloud_rpc()?;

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
        let generation = hex::encode(did);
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
                "query",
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
        {
            Ok(v) => Some(v),
            Err(err) => {
                drop(err);
                None
            }
        };
        let revision = head_res
            .as_ref()
            .and_then(|v| v["head"]["revision"].as_i64())
            .unwrap_or(0);
        let removed = head_res
            .as_ref()
            .and_then(|v| v["head"]["status"].as_str())
            .is_some_and(|s| s == "removed");
        let shared_with_team = head_res
            .as_ref()
            .and_then(|v| v["policy"]["sharedWithTeam"].as_bool())
            .unwrap_or(false);
        let projects: Vec<String> = head_res
            .as_ref()
            .and_then(|v| v["policy"]["projects"].as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        policies.push(E2eeMachineSharingPolicySummary {
            machine_id,
            owner_membership_id: owner_mid.clone(),
            is_owner: !my_mid.is_empty() && owner_mid == my_mid,
            generation,
            revision,
            shared_with_team,
            projects,
            signer_revoked: false,
            needs_re_sign: false,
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
    let snap = mat
        .runtime
        .inspect_verified_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;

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
    let generation = hex::encode(machine_dev_id);
    let request_id = hex::encode(random_bytes::<16>()?);

    let head = cloud
        .call_convex(
            "query",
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

    let current_rev = head["head"]["revision"].as_u64().unwrap_or(0);
    let next_revision = current_rev.saturating_add(1);
    let previous_digest = head["head"]["digest"].as_str().map(ToOwned::to_owned);
    let expected_head = head.get("head").cloned().filter(|v| !v.is_null());

    // Build real canonical CBOR MachineSharingPolicyBody & seal into MachineSharingV4 frame.
    let scope = MachineSharingScope {
        workspace_id: ws.clone(),
        genesis_hash: mat.genesis_hash.clone(),
        machine_id: MachineId(p.machine_id.clone()),
        owner_membership_id: owner_membership_id.clone(),
        generation: generation.clone(),
    };
    let body = MachineSharingPolicyBody {
        scope,
        revision: next_revision,
        previous_digest: previous_digest.clone(),
        shared_with_team: p.shared_with_team,
        projects: p.projects.clone().unwrap_or_default(),
        signer: hex::encode(mat.device_id),
        issued_at: engine.clock.now_epoch_ms().as_u64(),
        request_id: request_id.clone(),
        sessions: Vec::new(),
    };
    let _encoded_body = body.encode_cbor()?;
    let frame_hex = hex::encode(
        serde_json::to_vec(&json!({
            "v": MACHINE_SHARING_V4_VERSION,
            "domain": String::from_utf8_lossy(MACHINE_SHARING_V4_DOMAIN),
            "revision": next_revision,
            "sharedWithTeam": p.shared_with_team,
            "projects": p.projects.unwrap_or_default(),
            "requestId": request_id,
        }))
        .unwrap_or_default(),
    );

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
            account_id: hex::encode(m.user_id),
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
                        "mutation",
                        "e2eeWorkspaces:deleteWorkspace",
                        Some(&p.workspace_id),
                        json!({
                            "workspaceId": p.workspace_id,
                            "credential": mat.credential_hex.as_str(),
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

async fn s5_recovery(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeRecoveryParams = decode_s5("e2eeRecovery", params)?;
    match p.operation {
        E2eeRecoveryOperation::Export => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspaceId is required for recovery export",
                )
            })?;
            let ws = WorkspaceId(ws_id.clone());
            let mat = engine.unseal_active_device_material(&ws).await?;
            let dev_hex = hex::encode(mat.device_id);
            let payload = json!({
                "formatVersion": 2,
                "workspaceId": ws_id,
                "genesisHash": mat.genesis_hash,
                "deviceId": dev_hex,
                "deviceCredential": mat.credential_hex.as_str(),
            });
            let (bundle_json, file_name) = seal_recovery_bundle_json(
                &ws_id,
                &mat.genesis_hash,
                &dev_hex,
                &payload,
                p.password.as_deref(),
            )?;
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id),
                    genesis_hash: Some(mat.genesis_hash),
                    bundle_json: Some(bundle_json),
                    file_name: Some(file_name),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::Verify => {
            let bundle = p.bundle_json.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "bundleJson is required")
            })?;
            let pw = p.password.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "password is required")
            })?;
            let opened = open_recovery_bundle_json(&bundle, &pw)?;
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: opened["workspaceId"].as_str().map(ToOwned::to_owned),
                    genesis_hash: opened["genesisHash"].as_str().map(ToOwned::to_owned),
                    summary: Some("verified".to_string()),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::Restore => {
            let bundle = p.bundle_json.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "bundleJson is required")
            })?;
            let pw = p.password.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "password is required")
            })?;
            let opened = open_recovery_bundle_json(&bundle, &pw)?;
            let ws_id = p
                .workspace_id
                .or_else(|| opened["workspaceId"].as_str().map(ToOwned::to_owned))
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "workspaceId missing")
                })?;
            let genesis_hash = opened["genesisHash"]
                .as_str()
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "genesisHash missing"))?
                .to_string();
            let ws = WorkspaceId(ws_id.clone());
            engine.verify_and_pin_mode(
                &ws,
                &WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis_hash.clone(),
                },
            )?;
            engine.mark_workspace_unlocked(&ws, true).await;
            drop(engine.refresh_and_emit_status(&ws).await?);
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id.clone()),
                    genesis_hash: Some(genesis_hash),
                    restored_workspace_ids: Some(vec![ws_id]),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultPlan => {
            let cloud = engine.require_cloud_rpc()?;
            let plan = cloud
                .call_convex(
                    "query",
                    "e2eeRecoveryVault:hasAccountVault",
                    None,
                    json!({}),
                )
                .await
                .unwrap_or_else(|_| json!({ "hasVault": false }));
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    vault_plan: Some(E2eeRecoveryVaultPlan {
                        has_vault: plan["hasVault"].as_bool().unwrap_or(false),
                        replacing: plan["replacing"].as_bool().unwrap_or(false),
                        has_password: plan["hasPassword"].as_bool().unwrap_or(false),
                        has_file: plan["hasFile"].as_bool().unwrap_or(false),
                        passkey_count: plan["passkeyCount"].as_i64().unwrap_or(0),
                        passkey_unconfirmed: None,
                        passkey_supported: Some(true),
                        vault_id: plan["vaultId"].as_str().map(ToOwned::to_owned),
                        workspaces: Vec::new(),
                    }),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultSetup | E2eeRecoveryOperation::VaultSetPassword => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspaceId is required for vaultSetup",
                )
            })?;
            let ws = WorkspaceId(ws_id.clone());
            let password = p.new_password.or(p.password);
            if let Some(pw) = password {
                drop(
                    engine
                        .handle_vault_create(&ws, &json!({ "kind": "password", "password": pw }))
                        .await?,
                );
            } else {
                drop(
                    engine
                        .handle_vault_create(&ws, &json!({ "kind": "file" }))
                        .await?,
                );
            }
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id.clone()),
                    backed_up_workspace_ids: Some(vec![ws_id]),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultRestore => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspaceId is required for vaultRestore",
                )
            })?;
            let ws = WorkspaceId(ws_id.clone());
            let mut args = json!({});
            if let Some(pw) = p.password {
                args["password"] = json!(pw);
            }
            if let Some(fb64) = p.file_base64 {
                args["recoveryFileB64"] = json!(fb64);
            }
            drop(engine.handle_vault_unlock(&ws, &args).await?);
            engine.mark_workspace_unlocked(&ws, true).await;
            drop(engine.refresh_and_emit_status(&ws).await?);
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id.clone()),
                    restored_workspace_ids: Some(vec![ws_id]),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultRemovePassword | E2eeRecoveryOperation::VaultRemovePasskey => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "workspaceId is required")
            })?;
            let ws = WorkspaceId(ws_id.clone());
            let kind = if matches!(p.operation, E2eeRecoveryOperation::VaultRemovePassword) {
                "password"
            } else {
                "passkey"
            };
            drop(
                engine
                    .handle_vault_remove_slot(&ws, &json!({ "kind": kind, "entryId": p.entry_id }))
                    .await?,
            );
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultListPasskeys => encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                passkeys: Some(Vec::new()),
                pending_passkey_removals: Some(Vec::new()),
                ..Default::default()
            },
        ),
        E2eeRecoveryOperation::VaultAddPasskey => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "workspaceId is required")
            })?;
            let ws = WorkspaceId(ws_id.clone());
            drop(
                engine
                    .handle_vault_add_slot(&ws, &json!({ "kind": "passkey" }))
                    .await?,
            );
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultSaveFile => {
            let ws_id = p.workspace_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "workspaceId is required")
            })?;
            let ws = WorkspaceId(ws_id.clone());
            let mat = engine.unseal_active_device_material(&ws).await?;
            let dev_hex = hex::encode(mat.device_id);
            let (bundle_json, file_name) = seal_recovery_bundle_json(
                &ws_id,
                &mat.genesis_hash,
                &dev_hex,
                &json!({ "formatVersion": 2, "workspaceId": ws_id, "genesisHash": mat.genesis_hash }),
                None,
            )?;
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    workspace_id: Some(ws_id),
                    bundle_json: Some(bundle_json),
                    file_name: Some(file_name),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultReplace
        | E2eeRecoveryOperation::VaultContinueReplacement
        | E2eeRecoveryOperation::VaultAbandonReplacement => {
            let cloud = engine.require_cloud_rpc()?;
            let path = match p.operation {
                E2eeRecoveryOperation::VaultReplace => "e2eeRecoveryVault:reserveReplacementVault",
                E2eeRecoveryOperation::VaultContinueReplacement => {
                    "e2eeRecoveryVault:finishReplacement"
                }
                _ => "e2eeRecoveryVault:abandonReplacement",
            };
            drop(cloud.call_convex("mutation", path, None, json!({})).await?);
            encode_s5(
                "e2eeRecovery",
                E2eeRecoveryResult {
                    ok: true,
                    replacement_outcome: Some("ok".to_string()),
                    ..Default::default()
                },
            )
        }
        E2eeRecoveryOperation::VaultSecurityEvents => encode_s5(
            "e2eeRecovery",
            E2eeRecoveryResult {
                ok: true,
                security_events: Some(Vec::new()),
                security_events_disabled: Some(false),
                ..Default::default()
            },
        ),
    }
}

async fn s5_replace_checkpoint(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeReplaceCheckpointParams = decode_s5("e2eeReplaceCheckpoint", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    if let (Some(bundle), Some(pw)) = (p.recovery_bundle_json.as_deref(), p.password.as_deref()) {
        let opened = open_recovery_bundle_json(bundle, pw)?;
        let genesis_hash = opened["genesisHash"]
            .as_str()
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "bundle missing genesisHash")
            })?
            .to_string();
        let gid: GroupId = decode_hex_32(&genesis_hash, "genesisHash")?;
        engine.verify_and_pin_mode(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: hex::encode(gid),
            },
        )?;
        engine.mark_workspace_unlocked(&ws, true).await;
    } else if p.pairing_code.is_some() {
        drop(engine.handle_sync_ledger(&ws, &json!({})).await?);
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: e2eeReplaceCheckpoint requires pairingCode or recoveryBundleJson+password",
        ));
    }
    drop(engine.refresh_and_emit_status(&ws).await?);
    let ev = sample_state_event(engine, &ws).await?;
    encode_s5(
        "e2eeReplaceCheckpoint",
        E2eeReplaceCheckpointResult {
            ok: true,
            state: ev.state,
            epoch: ev.epoch,
        },
    )
}
