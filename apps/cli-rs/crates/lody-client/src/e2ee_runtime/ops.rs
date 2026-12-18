//! High-level S5 E2EE RPC dispatch, workspace status/refresh/create, member invites,
//! machine sharing policies, and member/device management on [`LoroE2eeRuntimeEngine`].

use super::custody::{
    PersistedLinkSecret, PersistedPendingJoin, load_link_secrets, load_pending_joins,
    save_link_secrets, save_pending_joins, unseal_custody_blob,
};
use super::lifecycle::map_runtime_err;
use super::pins::VerifiedPinProof;
use super::projection::{
    format_safety_number_from_bytes, safety_number_from_hex, sample_state_event,
};
use super::recovery::{
    fetch_and_verify_ledger_from_cloud, s5_recovery, s5_replace_checkpoint,
    seal_recovery_bundle_json, try_install_custody_from_mailbox,
};
use super::{DEFAULT_KEK_ID, LoroE2eeRuntimeEngine};
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{decode_hex_32, decode_params, encode_result, random_bytes};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use hmac::{KeyInit as HmacKeyInit, Mac};
use lody_core::GenesisHash;
use lody_core::e2ee::machine_sharing::{
    MACHINE_SHARING_V4_DOMAIN, MachineSharingOuterEnvelope, MachineSharingPolicyBody,
    MachineSharingScope, open_machine_sharing_frame_v1, seal_machine_sharing_frame_v1_with_nonce,
};
use lody_mobile_projection::{
    E2eeCreateWorkspaceParams, E2eeCreateWorkspaceResult, E2eeDeviceSummary, E2eeDeviceSummaryKind,
    E2eeInviteCreateParams, E2eeInviteCreateResult, E2eeInviteDecideParams, E2eeInviteDecideResult,
    E2eeInviteJoinParams, E2eeInviteJoinResult, E2eeInviteListPendingParams,
    E2eeInviteListPendingResult, E2eeInviteRevokeParams, E2eeInviteRevokeResult, E2eeInviteRole,
    E2eeMachineSharingListParams, E2eeMachineSharingListResult, E2eeMachineSharingPolicySummary,
    E2eeMachineSharingUpdateParams, E2eeMachineSharingUpdateResult, E2eeMailboxDeliverySummary,
    E2eeManageActionKind, E2eeManageActionParams, E2eeManageActionResult, E2eeManageListParams,
    E2eeManageListResult, E2eeMemberRetireParams, E2eeMemberRetireResult, E2eeMemberRole,
    E2eeMemberSummary, E2eePendingJoinRequest, E2eePendingJoinRequestMacStatus, E2eeStateEvent,
    E2eeStatusParams, E2eeWorkspaceStateKind,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::clock::OsCryptoRng;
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
    DeviceCredentialBinding, MemberOfferMode, sign_device_credential_binding,
    verify_device_credential_binding,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{CustodyScope, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, SimControlCloud};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tokio::sync::Mutex as AsyncMutex;
use url::form_urlencoded;
use zeroize::Zeroizing;

const MEMBER_LINK_MAC_DOMAIN: &str = "lody-e2ee/member-join-request-mac/v1\0";
const INVITE_SAFETY_NUMBER_DOMAIN: &str = "lody-e2ee/safety-number/v1\0";
const INVITE_TTL_MS: u64 = 48 * 60 * 60 * 1_000;
const MAX_KEY_PACKAGE_CHARS: usize = 40_960;
const MAX_EVIDENCE_BYTES: usize = 16_384;

static INVITE_ROLES: OnceLock<AsyncMutex<BTreeMap<String, E2eeInviteRole>>> = OnceLock::new();

fn invite_roles_map() -> &'static AsyncMutex<BTreeMap<String, E2eeInviteRole>> {
    INVITE_ROLES.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

fn invite_role_key(workspace_id: &str, token: &str) -> String {
    format!("{workspace_id}\0{token}")
}

fn derive_invite_safety_number(key_package_json: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(INVITE_SAFETY_NUMBER_DOMAIN.as_bytes());
    hasher.update(key_package_json.as_bytes());
    let digest = hasher.finalize();
    let mut groups = Vec::with_capacity(6);
    for i in 0..6 {
        let off = i * 4;
        let n = u32::from_be_bytes([
            digest[off],
            digest[off + 1],
            digest[off + 2],
            digest[off + 3],
        ]);
        groups.push(format!("{:05}", n % 100_000));
    }
    groups.join(" ")
}

fn normalize_safety_number(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(char::to_uppercase)
        .collect()
}

#[derive(Clone)]
pub(crate) struct StoredLinkSecret {
    pub(crate) link_secret: Zeroizing<String>,
    pub(crate) genesis_hash: String,
}

pub(super) fn decode_s5<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    decode_params(method, params)
}

pub(super) fn encode_s5<T: Serialize>(method: &str, val: T) -> PortResult<Value> {
    encode_result(method, val)
}

impl LoroE2eeRuntimeEngine {
    pub(super) fn require_cloud_rpc(&self) -> PortResult<Arc<dyn E2eeCloudRpcPort>> {
        self.cloud_rpc
            .as_ref()
            .map(Arc::clone)
            .ok_or_else(|| PortError::capability_unavailable("e2ee_cloud_rpc"))
    }

    pub(super) async fn current_account_id(&self) -> PortResult<String> {
        let user = self
            .control_backend
            .auth_and_access()
            .current_user_id()
            .await?;
        let account_id = user
            .map(|u| u.0.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "unauthenticated"))?;
        *self.last_bound_account_id.write() = Some(account_id.clone());
        Ok(account_id)
    }

    pub(super) fn account_user_id_bytes(account_id: &str) -> UserId {
        if let Some(encoded) = super::encode_account_id_bytes(account_id) {
            return encoded;
        }
        if account_id.len() == 64
            && account_id.bytes().all(|b| b.is_ascii_hexdigit())
            && let Ok(raw) = decode_hex_32(account_id, "accountId")
        {
            return raw;
        }
        // Deterministic non-Crockford fallback for synthetic non-Convex test IDs;
        // leading byte 0xff is outside canonical 1..=49 Crockford lengths.
        let mut out = [0u8; 32];
        out[0] = 0xff;
        for (idx, byte) in account_id.as_bytes().iter().enumerate() {
            out[1 + (idx % 31)] ^= *byte;
        }
        out
    }

    pub(crate) async fn handle_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        match method {
            "e2eeStatus" => self.s5_e2ee_status(params).await,
            "e2eeRefresh" => self.s5_e2ee_refresh(params).await,
            "e2eeCreateWorkspace" => self.s5_e2ee_create_workspace(params).await,
            "e2eeAutoPair" => self.s5_e2ee_auto_pair(params).await,
            "e2eePairStart" => self.s5_e2ee_pair_start(params).await,
            "e2eePairPoll" => self.s5_e2ee_pair_poll(params).await,
            "e2eePairListPending" => self.s5_e2ee_pair_list_pending(params).await,
            "e2eePairApprove" => self.s5_e2ee_pair_approve(params).await,
            "e2eeMachineOffer" => self.s5_e2ee_machine_offer(params).await,
            "e2eeInviteCreate" => s5_invite_create(self, params).await,
            "e2eeInviteJoin" => Box::pin(s5_invite_join(self, params)).await,
            "e2eeInviteListPending" => s5_invite_list_pending(self, params).await,
            "e2eeInviteDecide" => Box::pin(s5_invite_decide(self, params)).await,
            "e2eeInviteRevoke" => s5_invite_revoke(self, params).await,
            "e2eeMachineSharingList" => s5_machine_sharing_list(self, params).await,
            "e2eeMachineSharingUpdate" => s5_machine_sharing_update(self, params).await,
            "e2eeManageList" => s5_manage_list(self, params).await,
            "e2eeManageAction" => Box::pin(s5_manage_action(self, params)).await,
            "e2eeMemberRetire" => s5_member_retire(self, params).await,
            "e2eeRecovery" => Box::pin(s5_recovery(self, params)).await,
            "e2eeReplaceCheckpoint" => Box::pin(s5_replace_checkpoint(self, params)).await,
            _ => Err(PortError::capability_unavailable(method)),
        }
    }

    async fn s5_e2ee_status(&self, params: Value) -> PortResult<Value> {
        let p: E2eeStatusParams = decode_s5("e2eeStatus", params)?;
        let ws = WorkspaceId(p.workspace_id);
        let ev = sample_state_event(self, &ws).await?;
        encode_s5("e2eeStatus", ev)
    }

    async fn s5_e2ee_refresh(&self, params: Value) -> PortResult<Value> {
        let p: E2eeStatusParams = decode_s5("e2eeRefresh", params)?;
        let ws = WorkspaceId(p.workspace_id);
        if !self.is_workspace_unlocked(&ws)
            && matches!(
                self.workspace_security_mode(&ws),
                WorkspaceSecurityMode::Encrypted { .. }
            )
            && try_claim_and_unlock_pending_join(self, &ws)
                .await?
                .is_some()
        {
            let ev = sample_state_event(self, &ws).await?;
            return encode_s5("e2eeRefresh", ev);
        }
        if matches!(
            self.workspace_security_mode(&ws),
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            match self.handle_sync_ledger(&ws, &json!({})).await {
                Ok(_) => {
                    drop(self.handle_sync_envelopes(&ws).await);
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    drop(self.refresh_and_emit_status(&ws).await);
                    return Err(err);
                }
                Err(_) => {
                    drop(self.refresh_and_emit_status(&ws).await);
                }
            }
        } else {
            drop(self.refresh_and_emit_status(&ws).await);
        }
        let ev = sample_state_event(self, &ws).await?;
        encode_s5("e2eeRefresh", ev)
    }

    async fn s5_e2ee_create_workspace(&self, params: Value) -> PortResult<Value> {
        let p: E2eeCreateWorkspaceParams = decode_s5("e2eeCreateWorkspace", params)?;
        let trimmed = p.name.trim().to_string();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: e2eeCreateWorkspace: name must not be empty",
            ));
        }
        let account_id = self.current_account_id().await?;
        let cloud = self.require_cloud_rpc()?;

        let nonce_hex = hex::encode(random_bytes::<6>()?);
        let slug_base = p
            .slug
            .as_deref()
            .unwrap_or(&trimmed)
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_string();
        let slug = if p.slug.is_some() && slug_base.len() >= 2 {
            slug_base
        } else {
            let prefix = if slug_base.is_empty() {
                "ws".to_string()
            } else {
                slug_base.chars().take(32).collect()
            };
            format!("{prefix}-{nonce_hex}")
        };
        let request_id = hex::encode(random_bytes::<16>()?);
        let temp_ws = WorkspaceId(format!("create-{request_id}"));
        let setup_cloud = Arc::new(SimControlCloud::default());
        let setup_cfg = E2eeRuntimeConfig::new(
            self.control_backend.profile().server_id.as_str(),
            temp_ws.0.clone(),
            Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
            Arc::clone(&self.store),
            Arc::new(self.kek_adapter(&temp_ws, "lody-host-kek")),
            Arc::clone(&self.keyring_sync) as Arc<dyn loro_e2ee::KeyringSync>,
        );
        let rt_temp = Arc::new(E2eeRuntime::new(setup_cfg));
        let user_bytes = Self::account_user_id_bytes(&account_id);
        let membership_id = random_bytes::<16>()?;
        let gid: GroupId = Box::pin(rt_temp.create_group(user_bytes, membership_id))
            .await
            .map_err(|e| map_runtime_err(&e))?;
        let genesis_hash = hex::encode(gid);
        let ledger_page = setup_cloud
            .fetch_ledger_events(&gid, 0, 4)
            .await
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("read genesis cbor: {e}"))
            })?;
        let genesis_record_hex = ledger_page
            .events
            .first()
            .map(|ev| hex::encode(&ev.signed_event_cbor))
            .unwrap_or_else(|| genesis_hash.clone());

        let temp_scope = CustodyScope {
            server_id: self
                .control_backend
                .profile()
                .server_id
                .as_str()
                .to_string(),
            group_id: gid,
        };
        let temp_loaded = self
            .store
            .load(&temp_scope)
            .await
            .map_err(|e| {
                PortError::from_source(PortErrorKind::Internal, format!("store load: {e}"), e)
            })?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing created custody"))?;

        let raw_custody = unseal_custody_blob(
            self,
            &temp_ws,
            &temp_scope,
            &temp_loaded,
            p.recovery_password.is_some(),
        )
        .await?;
        let device_id_bytes = raw_custody.device_id;
        let device_id_hex = hex::encode(device_id_bytes);
        let safety_number = format_safety_number_from_bytes(&device_id_bytes);
        let cred_hash_hex = match raw_custody.credential_hex.as_ref() {
            Some(cred_hex) => {
                let cred = decode_hex_32(cred_hex.as_str(), "credential_hex")?;
                hex::encode(Sha256::digest(cred))
            }
            None => hex::encode(random_bytes::<32>()?),
        };

        let created = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesCreate {
                account_id,
                name: trimmed,
                slug,
                request_id,
                genesis_record_hex,
                device_credential_hash: cred_hash_hex,
                developer_mode: true,
            })
            .await?;

        let workspace_id = created
            .get("workspaceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "e2eeWorkspaces:create response missing workspaceId",
                )
            })?
            .to_string();

        for ev in ledger_page.events.iter().skip(1) {
            let rec_hash = hash_record_bytes(&ev.signed_event_cbor, &ProtocolProfile::LODY_V1)
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("hash bootstrap record: {e}"),
                    )
                })?;
            drop(
                cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                        workspace_id: workspace_id.clone(),
                        request_id: hex::encode(rec_hash),
                        record_hex: hex::encode(&ev.signed_event_cbor),
                        credential_hash: None,
                        machine_pairing_session_id: None,
                        evidence_hex: None,
                    })
                    .await?,
            );
        }

        let real_ws = WorkspaceId(workspace_id.clone());
        let real_kek = self.kek_adapter(&real_ws, "lody-host-kek");
        rt_temp
            .rewrap_kek(&real_kek, DEFAULT_KEK_ID)
            .await
            .map_err(|e| map_runtime_err(&e))?;
        self.commit_verified_pin(VerifiedPinProof::from_verified_workspace_create(
            real_ws.clone(),
            GenesisHash::from_bytes(gid),
        ))?;
        let real_rt = self
            .resolve_runtime_for_command(&real_ws, Some(gid))
            .await?;
        Box::pin(real_rt.unlock())
            .await
            .map_err(|e| self.handle_runtime_err(&real_ws, e))?;
        self.finish_workspace_unlock(&real_ws).await?;
        drop(self.refresh_and_emit_status(&real_ws).await?);

        let (recovery_bundle_json, recovery_file_name) =
            if let Some(pw) = p.recovery_password.as_ref() {
                let secrets = &raw_custody.secrets;
                let mut epoch_keys = serde_json::Map::new();
                for ep in &raw_custody.container.installed_epochs {
                    let key = loro_e2ee::custody::open_installed_epoch(
                        &raw_custody.dek,
                        &gid,
                        &raw_custody.device_id,
                        ep,
                    )
                    .map_err(|e| map_runtime_err(&e))?;
                    let b64 = Zeroizing::new(BASE64_STANDARD.encode(*key));
                    epoch_keys.insert(ep.epoch.to_string(), json!(b64.as_str()));
                }
                let payload = json!({
                    "formatVersion": 2,
                    "workspaceId": workspace_id,
                    "genesisHash": genesis_hash,
                    "deviceId": device_id_hex,
                    "deviceCredential": raw_custody.credential_hex.as_ref().map(|c| c.as_str()),
                    "epochKeys": epoch_keys,
                    "deviceSeeds": {
                        "signatureSeedBase64": BASE64_STANDARD.encode(secrets.signature_seed),
                        "encryptionSeedBase64": BASE64_STANDARD.encode(secrets.encryption_seed),
                        "transportSeedBase64": BASE64_STANDARD.encode(secrets.transport_seed),
                        "deviceId": device_id_hex,
                    },
                });
                let (bundle, fname) = seal_recovery_bundle_json(
                    &workspace_id,
                    &genesis_hash,
                    &device_id_hex,
                    &payload,
                    Some(pw),
                )?;
                (Some(bundle), Some(fname))
            } else {
                (None, None)
            };

        encode_s5(
            "e2eeCreateWorkspace",
            E2eeCreateWorkspaceResult {
                workspace_id,
                genesis_hash,
                device_id: device_id_hex,
                safety_number,
                recovery_bundle_json,
                recovery_file_name,
            },
        )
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
    credential_hash_hex: String,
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

    if GenesisHash::parse_lowercase_hex(cred_hash_hex).is_err() {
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
    let safety_number = derive_invite_safety_number(raw);
    Ok(DecodedMemberKeyPackage {
        fields,
        evidence_bytes,
        credential_hash_hex: cred_hash_hex.to_string(),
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
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersClaim {
            workspace_id: ws.0.clone(),
            request_id: claim_req_id.to_string(),
        })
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
    let custody = engine
        .unseal_workspace_custody_checked(&ws, None, false)
        .await?;
    let is_email = p.email.as_deref().is_some_and(|e| !e.trim().is_empty());
    let (offer_mode, mode_str) = if is_email {
        (MemberOfferMode::Email, "email")
    } else {
        (MemberOfferMode::Link, "link")
    };
    let expires_at = engine
        .clock
        .now_epoch_ms()
        .as_u64()
        .saturating_add(INVITE_TTL_MS);
    let token = random_bytes::<32>()?;
    let (body, sig) = engine
        .invite_member_typed(&ws, offer_mode, token, expires_at)
        .await?;
    let token_hex = hex::encode(body.token);
    let genesis_hex = hex::encode(body.genesis_hash);
    let endorser_hex = hex::encode(body.endorser_device_id);
    let ckpt_hash_hex = hex::encode(body.checkpoint_hash);

    let public_offer = json!({
        "version": 2,
        "workspaceId": p.workspace_id,
        "genesisHash": genesis_hex,
        "endorser": endorser_hex,
        "token": token_hex,
        "mode": mode_str,
        "expiresAt": body.expires_at,
        "checkpointPosition": body.checkpoint_position,
        "checkpointHash": ckpt_hash_hex,
    });
    let mut offer_wire = public_offer.clone();
    if let Some(obj) = offer_wire.as_object_mut() {
        obj.insert("signature".to_string(), Value::String(hex::encode(sig)));
    }

    let email = p
        .email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    drop(
        cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersCreateInvitation {
                workspace_id: p.workspace_id.clone(),
                credential: custody.credential_hex.clone(),
                offer: offer_wire,
                email,
            })
            .await?,
    );

    invite_roles_map()
        .lock()
        .await
        .insert(invite_role_key(&p.workspace_id, &token_hex), p.role);

    let web_origin = {
        let profile = engine.control_backend.profile();
        match profile.typed_site_origin().ok().flatten() {
            Some(site) => site.as_str().trim_end_matches('/').to_string(),
            None => profile
                .server_origin_typed()?
                .as_str()
                .trim_end_matches('/')
                .to_string(),
        }
    };

    let encoded_public_offer =
        percent_encode_component(&serde_json::to_string(&public_offer).unwrap_or_default());
    if is_email {
        return encode_s5(
            "e2eeInviteCreate",
            E2eeInviteCreateResult {
                invitation_id: token_hex.clone(),
                invite_url: format!("{web_origin}/join/{token_hex}#e2ee={encoded_public_offer}"),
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
        &custody.genesis_hash,
        link_secret.clone(),
    )
    .await?;
    let encoded_secret = percent_encode_component(&link_secret);
    encode_s5(
        "e2eeInviteCreate",
        E2eeInviteCreateResult {
            invitation_id: token_hex.clone(),
            invite_url: format!(
                "{web_origin}/join/{token_hex}#e2ee={encoded_public_offer}&s={encoded_secret}"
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
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    ws: &WorkspaceId,
    genesis_bytes: [u8; 32],
    offer_genesis_rec_hex: Option<&str>,
    mut pending_rec: PersistedPendingJoin,
) -> PortResult<Value> {
    let submitted = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersSubmit {
            workspace_id: pending_rec.workspace_id.clone(),
            token: pending_rec.token.clone(),
            key_package_hex: pending_rec.key_package_json.clone(),
            request_mac: pending_rec.request_mac.clone(),
        })
        .await?;

    if submitted["workspaceId"].as_str() != Some(pending_rec.workspace_id.as_str()) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2eeMembers:submit workspaceId mismatch against invite offer",
        ));
    }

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

    engine.commit_verified_pin(VerifiedPinProof::from_verified_invite_submit(
        ws.clone(),
        GenesisHash::from_bytes(genesis_bytes),
    ))?;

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
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersPreview {
                    workspace_id: p.workspace_id.clone(),
                    token: token.clone(),
                })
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
    let genesis_bytes = GenesisHash::parse_lowercase_hex(&genesis_hash)
        .map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "offer contains invalid genesisHash",
            )
        })?
        .into_bytes();
    let ws = WorkspaceId(workspace_id.clone());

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
    let safety_number = derive_invite_safety_number(&key_package_json);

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
    let custody = engine
        .unseal_workspace_custody_checked(&ws, None, false)
        .await?;
    let reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersPending {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
        })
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
        let safety_number = decode_v2_member_key_package(pkg_raw)?.safety_number;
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
    let custody = engine.unseal_workspace_custody(&ws).await?;

    if !p.approve {
        drop(
            cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersReject {
                    workspace_id: p.workspace_id.clone(),
                    credential: custody.credential_hex.clone(),
                    request_id: p.request_id.clone(),
                })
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
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRead {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
            request_id: p.request_id.clone(),
        })
        .await?;
    let pkg_raw = req_doc["keyPackageHex"].as_str().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "join request missing keyPackageHex",
        )
    })?;
    let decoded_pkg = decode_v2_member_key_package(pkg_raw)?;
    if decoded_pkg.fields.genesis != custody.scope.group_id {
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

    let secrets = load_merged_link_secrets(engine).await?;
    let token = req_doc["offer"]["token"].as_str().unwrap_or("");
    let mac_verified = if let Some(saved) = secrets.get(token) {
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
        true
    } else {
        false
    };

    match p.confirmed_safety_number.as_deref() {
        Some(confirmed)
            if normalize_safety_number(confirmed)
                != normalize_safety_number(&decoded_pkg.safety_number) =>
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "confirmedSafetyNumber mismatch",
            ));
        }
        None if !mac_verified => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "confirmedSafetyNumber is required when invite link secret is unavailable",
            ));
        }
        _ => {}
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

    let invite_role = invite_roles_map()
        .lock()
        .await
        .get(&invite_role_key(&p.workspace_id, token))
        .copied()
        .unwrap_or(E2eeInviteRole::Member);
    let target_role = match invite_role {
        E2eeInviteRole::Member => Role::Member,
        E2eeInviteRole::Admin => Role::Admin,
    };

    let kb = &decoded_pkg.fields.key_bundle;
    let _rec_hash = Box::pin(engine.admit_member_typed(
        &ws,
        decoded_pkg.fields.request_id,
        decoded_pkg.fields.user_id,
        decoded_pkg.fields.request_id,
        kb.clone(),
        &decoded_pkg.evidence_bytes,
        Some(exp),
        target_role,
        Some(decoded_pkg.credential_hash_hex.clone()),
    ))
    .await?;

    let rt = engine
        .resolve_runtime_for_command(&ws, Some(custody.scope.group_id))
        .await?;
    let view = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
    let epoch_key = custody
        .open_installed_epoch(view.epoch, &view.epoch_commitment)?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "missing current epoch key to deliver to admitted member",
            )
        })?;

    let env_ctx = EpochEnvelopeContext {
        genesis: custody.scope.group_id,
        epoch: view.epoch,
        sender_device_id: custody.device_id,
        recipient_device_id: decoded_pkg.device_id,
    };
    let sig_seed = custody.signature_seed();
    let frame = seal_epoch_envelope_with_rng(
        &env_ctx,
        &ProtocolProfile::LODY_V1,
        &sig_seed,
        kb.encryption_public_key(),
        &epoch_key,
        Some(&view.epoch_commitment),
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
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxPut {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
            id: mailbox_id,
            frame_hex: hex::encode(&frame),
            include_receipt: true,
        })
        .await?;
    if receipt["frameHex"] != hex::encode(&frame) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "member mailbox delivery receipt frameHex mismatch",
        ));
    }

    drop(engine.refresh_and_emit_status(&ws).await?);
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
    let custody = engine
        .unseal_workspace_custody_checked(&ws, None, false)
        .await?;
    let reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRevoke {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
            token: p.token.clone(),
        })
        .await?;
    remove_persisted_link_secret(engine, &p.token).await?;
    invite_roles_map()
        .lock()
        .await
        .remove(&invite_role_key(&p.workspace_id, &p.token));
    let revoked = reply["revoked"].as_bool().unwrap_or(true);
    encode_s5(
        "e2eeInviteRevoke",
        E2eeInviteRevokeResult { ok: true, revoked },
    )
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
    let custody = engine.unseal_workspace_custody(&ws).await?;
    let cloud = engine.require_cloud_rpc()?;
    let (_recs, ledger_view) =
        fetch_and_verify_ledger_from_cloud(engine, &cloud, &p.workspace_id, custody.scope.group_id)
            .await?;
    let snap = ledger_view.inspect_state();
    let my_mid = hex::encode(custody.member_id);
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
            genesis_hash: custody.genesis_hash.clone(),
            machine_id: MachineId(machine_id.clone()),
            owner_membership_id: owner_mid.clone(),
            generation: generation.clone(),
        };
        scope.validate()?;

        let head_res = match cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingReadHead {
                workspace_id: p.workspace_id.clone(),
                credential: custody.credential_hex.clone(),
                machine_id: machine_id.clone(),
                owner_membership_id: owner_mid.clone(),
                generation: generation.clone(),
                include_version: Some(true),
            })
            .await
        {
            Ok(v) => Some(v),
            Err(_) => cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingReadHead {
                    workspace_id: p.workspace_id.clone(),
                    credential: custody.credential_hex.clone(),
                    machine_id: machine_id.clone(),
                    owner_membership_id: owner_mid.clone(),
                    generation: generation.clone(),
                    include_version: None,
                })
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
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingReadVersion {
                        workspace_id: p.workspace_id.clone(),
                        credential: custody.credential_hex.clone(),
                        machine_id: machine_id.clone(),
                        owner_membership_id: owner_mid.clone(),
                        generation: generation.clone(),
                        revision,
                    })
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
                |epoch| custody.open_epoch_by_number(epoch),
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
    let custody = engine.unseal_workspace_custody(&ws).await?;
    let cloud = engine.require_cloud_rpc()?;
    let (_recs, ledger_view) =
        fetch_and_verify_ledger_from_cloud(engine, &cloud, &p.workspace_id, custody.scope.group_id)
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
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingReadHead {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
            machine_id: p.machine_id.clone(),
            owner_membership_id: owner_membership_id.clone(),
            generation: generation.clone(),
            include_version: None,
        })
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

    let epoch_key = custody
        .open_installed_epoch(snap.epoch, &snap.epoch_commitment)?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "missing current workspace epoch key for machine sharing seal",
            )
        })?;

    let profile = ProtocolProfile::LODY_V1;
    let derived_id = custody.secrets.derive_identity(&profile).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("derive identity for machine sharing: {e}"),
        )
    })?;
    let dev_p384 = derive_device_p384_key(&custody.secrets.signature_seed, &profile);

    let scope = MachineSharingScope {
        workspace_id: ws.clone(),
        genesis_hash: custody.genesis_hash.clone(),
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
        signer: hex::encode(custody.device_id),
        issued_at: engine.clock.now_epoch_ms().as_u64(),
        request_id: request_id.clone(),
        sessions: Vec::new(),
    };
    let encoded_body = body.encode_cbor()?;
    let sign_rnd = random_bytes::<RND_LEN>()?;
    let sig = composite_sign(
        &custody.secrets.signature_seed,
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
        &custody.device_id,
        dev_p384.private_scalar().as_slice(),
        &outer,
        &nonce_bytes,
    )?;
    let frame_hex = hex::encode(frame_bytes);

    let commit_reply = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingCommit {
            workspace_id: p.workspace_id.clone(),
            credential: custody.credential_hex.clone(),
            genesis_hash: custody.genesis_hash.clone(),
            machine_id: p.machine_id.clone(),
            owner_membership_id,
            generation,
            expected_head,
            revision: next_revision,
            previous_digest,
            request_id,
            frame_hex,
        })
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
            error_code: (!committed).then(|| "e2ee_machine_sharing_conflict".to_string()),
        },
    )
}

async fn fetch_member_profiles(
    engine: &LoroE2eeRuntimeEngine,
    workspace_id: &str,
) -> BTreeMap<String, (Option<String>, Option<String>)> {
    let mut out = BTreeMap::new();
    let Some(cloud) = engine.cloud_rpc.as_ref() else {
        return out;
    };
    let Ok(list_val) = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersWorkspaces)
        .await
    else {
        return out;
    };
    let items = list_val
        .as_array()
        .or_else(|| list_val.get("workspaces").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    for item in items {
        let ws_match = item["id"].as_str() == Some(workspace_id)
            || item["workspaceId"].as_str() == Some(workspace_id);
        if !ws_match {
            continue;
        }
        if let Some(arr) = item["members"].as_array() {
            for entry in arr {
                let user = &entry["user"];
                let uid = entry["userId"]
                    .as_str()
                    .or_else(|| user["id"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let Some(uid) = uid else {
                    continue;
                };
                let name = user["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let email = user["email"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                out.insert(uid.to_string(), (name, email));
            }
        }
        break;
    }
    out
}

async fn s5_manage_list(engine: &LoroE2eeRuntimeEngine, params: Value) -> PortResult<Value> {
    let p: E2eeManageListParams = decode_s5("e2eeManageList", params)?;
    let ws = WorkspaceId(p.workspace_id.clone());
    let (listed_devices, state_val) = engine.list_devices_typed(&ws).await?;
    let rt = engine.resolve_runtime_for_command(&ws, None).await?;
    let snap = rt
        .inspect_verified_ledger()
        .await
        .map_err(|e| map_runtime_err(&e))?;

    let own_device_id = rt
        .device_id()
        .await
        .map(hex::encode)
        .unwrap_or_else(|| state_val["deviceId"].as_str().unwrap_or("").to_string());
    let genesis_hash = hex::encode(snap.genesis);
    let epoch = i64::from(snap.epoch);
    let safety_number = safety_number_from_hex(&own_device_id).unwrap_or_default();

    let listed_by_id: BTreeMap<String, _> = listed_devices
        .into_iter()
        .map(|d| (d.device_id.clone(), d))
        .collect();

    let mut device_counts: BTreeMap<String, i64> = BTreeMap::new();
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
        let listed_entry = listed_by_id.get(&did_hex);
        let decrypted_note = listed_entry
            .and_then(|entry| entry.note.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (label, label_from_note) = match decrypted_note {
            Some(note) => (note.to_string(), Some(true)),
            None => (
                match dev
                    .machine_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                {
                    Some(mid) => mid.to_string(),
                    None => format!("Device {}", &did_hex[..8.min(did_hex.len())]),
                },
                None,
            ),
        };
        let approved_at = listed_entry
            .and_then(|entry| entry.approved_at)
            .and_then(|ms| i64::try_from(ms).ok());
        devices.push(E2eeDeviceSummary {
            device_id: did_hex.clone(),
            account_id,
            label,
            kind,
            is_current: did_hex == own_device_id,
            revoked: false,
            safety_number: format_safety_number_from_bytes(did),
            label_from_note,
            approved_at,
        });
    }

    let member_profiles = fetch_member_profiles(engine, &p.workspace_id).await;
    let mut members = Vec::with_capacity(snap.members.len());
    for (mid, m) in &snap.members {
        let mid_hex = hex::encode(mid);
        let role = match m.role {
            Role::Owner => E2eeMemberRole::Owner,
            Role::Admin => E2eeMemberRole::Admin,
            Role::Member => E2eeMemberRole::Member,
            Role::Guest => E2eeMemberRole::Guest,
        };
        let (name, email) = super::account_id_from_ledger_user_id(&m.user_id)
            .and_then(|uid| member_profiles.get(&uid))
            .cloned()
            .unwrap_or((None, None));
        members.push(E2eeMemberSummary {
            account_id: mid_hex.clone(),
            name,
            email,
            role,
            device_count: device_counts.get(&mid_hex).copied().unwrap_or(0),
            revoked: false,
        });
    }

    let delivery_summary = if let Some(cloud) = engine.cloud_rpc.as_ref()
        && let Ok(cred_hex) =
            super::custody::resolve_active_device_credential_hex(engine, &ws, None).await
        && let Ok(batch) = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxBatchStatus {
                workspace_id: p.workspace_id.clone(),
                credential: cred_hex,
                epoch: snap.epoch,
            })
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
            let target_dev = decode_hex_32(&target, "targetId")?;
            let (epoch, _state) = engine.revoke_device_typed(&ws, target_dev, false).await?;
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch: Some(i64::from(epoch)),
                    status: "revoked".to_string(),
                },
            )
        }
        E2eeManageActionKind::RevokeMember => {
            let target = p.target_id.ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "targetId memberId is required")
            })?;
            let mid = crate::util::decode_hex_16(&target, "targetId")?;
            let (epoch, _state) = engine.remove_member_typed(&ws, mid).await?;
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch: Some(i64::from(epoch)),
                    status: "revoked".to_string(),
                },
            )
        }
        E2eeManageActionKind::RotateEpoch => {
            let (epoch, _state) = engine
                .rotate_epoch_typed(&ws, loro_e2ee::RotationKind::PublishEpoch)
                .await?;
            encode_s5(
                "e2eeManageAction",
                E2eeManageActionResult {
                    ok: true,
                    epoch: Some(i64::from(epoch)),
                    status: "rotated".to_string(),
                },
            )
        }
        E2eeManageActionKind::DeleteWorkspace => {
            let cloud = engine.require_cloud_rpc()?;
            let custody = engine
                .unseal_workspace_custody_checked(&ws, None, false)
                .await?;
            drop(
                cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesDeleteWorkspace {
                        workspace_id: p.workspace_id.clone(),
                    })
                    .await?,
            );
            engine.mark_workspace_unlocked(&ws, false);
            engine.emit_runtime_state_event(E2eeStateEvent {
                workspace_id: p.workspace_id,
                state: E2eeWorkspaceStateKind::Revoked,
                genesis_hash: Some(custody.genesis_hash),
                epoch: None,
                device_id: Some(hex::encode(custody.device_id)),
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
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRetire {
                workspace_id: p.workspace_id.clone(),
                token: p.token,
                key_package_hex: p.key_package_hex,
            })
            .await?,
    );
    let ws = WorkspaceId(p.workspace_id.clone());
    engine.mark_workspace_unlocked(&ws, false);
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

#[cfg(test)]
mod tests {
    use super::super::pairing::MachineOfferLifecycle;
    use super::*;
    use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
    use async_trait::async_trait;
    use lody_core::e2ee::machine_pairing::{
        LocalE2eePrepareResponseV2, MachineKeyProtection, remote_machine_claim_mac_v1,
    };
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId as PortUserId,
        VirtualClock,
    };
    use loro_e2ee::MemE2eeStore;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, KEYRING_SECRET_FRAME_TAG, RpcResult,
        ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::Mutex as SyncMutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
    use tokio::sync::Notify;

    struct OfferTestBackend(ServerProfile);

    #[async_trait]
    impl AuthAndAccessPort for OfferTestBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn verify_delegated_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
            Ok(Some(PortUserId("user-race-owner".to_string())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for OfferTestBackend {
        async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _w: &WorkspaceId,
            _tok: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }

    impl LodyControlBackend for OfferTestBackend {
        fn profile(&self) -> &ServerProfile {
            &self.0
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    #[derive(Default)]
    struct TestKekPort {
        wrapped: SyncMutex<BTreeMap<(String, String), Vec<u8>>>,
        unwrap_calls: AtomicUsize,
    }

    #[async_trait]
    impl KekCustodyPort for TestKekPort {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .wrapped
                .lock()
                .get(&(namespace.to_string(), key_id.to_string()))
                .cloned())
        }

        async fn store_kek(
            &self,
            namespace: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<()> {
            self.wrapped.lock().insert(
                (namespace.to_string(), key_id.to_string()),
                wrapped_kek.to_vec(),
            );
            Ok(())
        }

        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            self.wrapped
                .lock()
                .remove(&(namespace.to_string(), key_id.to_string()));
            Ok(())
        }

        async fn wrap_kek(
            &self,
            namespace: &str,
            key_id: &str,
            plaintext_kek: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            let mut out = vec![0x5Au8];
            out.extend_from_slice(plaintext_kek);
            self.wrapped
                .lock()
                .insert((namespace.to_string(), key_id.to_string()), out.clone());
            Ok(Some(out))
        }

        async fn unwrap_kek(
            &self,
            namespace: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            self.unwrap_calls.fetch_add(1, Ordering::SeqCst);
            let key = (namespace.to_string(), key_id.to_string());
            if self.wrapped.lock().get(&key).map(Vec::as_slice) != Some(wrapped_kek)
                || wrapped_kek.first() != Some(&0x5Au8)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "wrapped kek mismatch",
                ));
            }
            Ok(Some(wrapped_kek[1..].to_vec()))
        }
    }

    struct OfferTestBridge {
        kek: Arc<TestKekPort>,
    }

    #[async_trait]
    impl ClientHostBridge for OfferTestBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("host-tok".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.kek.as_ref())
        }
    }

    struct RaceCloudRpc {
        cloud: Arc<SimControlCloud>,
        gid: SyncMutex<Option<[u8; 32]>>,
        expected_offer_id: SyncMutex<Option<String>>,
        fail_next_append_retryable: AtomicBool,
        admit_calls: AtomicUsize,
        admit_started: Arc<Notify>,
        admit_release: Arc<Notify>,
        claimed_reply: SyncMutex<Option<Value>>,
    }

    #[async_trait]
    impl E2eeCloudRpcPort for RaceCloudRpc {
        async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
            match endpoint {
                E2eeConvexEndpoint::E2eeMachinePairingBegin { offer, .. } => {
                    *self.expected_offer_id.lock() = Some(hex::encode(offer.pairing_session_id));
                    Ok(json!({ "ok": true }))
                }
                E2eeConvexEndpoint::E2eeMachinePairingInspect {
                    pairing_session_id, ..
                } => {
                    assert_eq!(
                        self.expected_offer_id.lock().as_deref(),
                        Some(pairing_session_id.as_str())
                    );
                    Ok(self
                        .claimed_reply
                        .lock()
                        .clone()
                        .unwrap_or_else(|| json!({ "status": "pending" })))
                }
                E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    request_id,
                    record_hex,
                    ..
                } => {
                    if self
                        .fail_next_append_retryable
                        .swap(false, Ordering::SeqCst)
                    {
                        return Err(PortError::retryable("transient network failure", None));
                    }
                    self.admit_calls.fetch_add(1, Ordering::SeqCst);
                    self.admit_started.notify_one();
                    self.admit_release.notified().await;
                    let gid = self
                        .gid
                        .lock()
                        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing gid"))?;
                    let page = self
                        .cloud
                        .fetch_ledger_events(&gid, 0, 128)
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    let head_seq = page.events.last().map_or(0, |e| e.seq);
                    let raw = hex::decode(&record_hex)
                        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                    let _receipt = self
                        .cloud
                        .append_ledger_event(&gid, head_seq, raw)
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    Ok(json!({ "status": "committed", "recordHash": request_id }))
                }
                E2eeConvexEndpoint::E2eeMailboxPut { frame_hex, .. } => {
                    Ok(json!({ "frameHex": frame_hex }))
                }
                other => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unexpected endpoint in RaceCloudRpc: {}", other.path()),
                )),
            }
        }
    }

    fn test_profile() -> ServerProfile {
        ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-race".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    fn spawn_dummy_wire() -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
        let (client_io, server_io) = duplex(64 * 1024);
        let wire_srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut payload = vec![0u8; len];
                if reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                if payload.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                    if let Ok((k_env, _secret)) = decode_keyring_secret_frame(&payload) {
                        let reply = ServerMessage::Ok {
                            req_id: k_env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(0),
                                room_tx_id: TxId(0),
                            },
                        };
                        if let Ok(frame) = encode_length_prefixed(&reply)
                            && (writer.write_all(&frame).await.is_err()
                                || writer.flush().await.is_err())
                        {
                            break;
                        }
                    }
                    continue;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::SyncRooms { .. } | ClientRequest::SyncNamespace { .. } => {
                        RpcResult::SyncReport {
                            tx_id: TxId(0),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        }
                    }
                    ClientRequest::FlockScan { .. } | ClientRequest::FlockReadMany { .. } => {
                        RpcResult::FlockEntries {
                            tx_id: TxId(0),
                            room_tx_id: TxId(0),
                            entries: Vec::new(),
                        }
                    }
                    ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                        page: FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(0),
                        room_tx_id: TxId(0),
                    },
                };
                let msg = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&msg)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (repo_client, wire_srv)
    }

    #[tokio::test]
    async fn recovery_export_unseals_custody_once() {
        let (repo_client, wire_srv) = spawn_dummy_wire();
        let cloud = Arc::new(SimControlCloud::default());
        let kek = Arc::new(TestKekPort::default());
        let ws = WorkspaceId("ws-export-once".to_string());
        let membership_id = [0x44u8; 16];
        let engine = LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::new(OfferTestBackend(test_profile())),
            Arc::new(OfferTestBridge {
                kek: Arc::clone(&kek),
            }),
            Arc::new(MemE2eeStore::new()),
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        )
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>);

        drop(
            engine
                .handle_create_group(
                    &ws,
                    &json!({
                        "userId": "user-race-owner",
                        "membershipId": hex::encode(membership_id)
                    }),
                )
                .await
                .expect("create group"),
        );

        kek.unwrap_calls.store(0, Ordering::SeqCst);
        let exported = engine
            .handle_s5_rpc(
                "e2eeRecovery",
                json!({
                    "operation": "export",
                    "workspaceId": ws.0,
                    "password": "correct horse battery staple"
                }),
            )
            .await
            .expect("export bundle");
        assert_eq!(exported["ok"], true);
        assert_eq!(
            kek.unwrap_calls.load(Ordering::SeqCst),
            1,
            "recovery export must unseal Keychain KEK strictly once"
        );
        wire_srv.abort();
    }

    #[tokio::test]
    async fn e2ee_machine_offer_concurrent_double_approve_allows_only_one_after_retryable_rollback()
    {
        let (repo_client, wire_srv) = spawn_dummy_wire();
        let cloud = Arc::new(SimControlCloud::default());
        let race_cloud = Arc::new(RaceCloudRpc {
            cloud: Arc::clone(&cloud),
            gid: SyncMutex::new(None),
            expected_offer_id: SyncMutex::new(None),
            fail_next_append_retryable: AtomicBool::new(true),
            admit_calls: AtomicUsize::new(0),
            admit_started: Arc::new(Notify::new()),
            admit_release: Arc::new(Notify::new()),
            claimed_reply: SyncMutex::new(None),
        });
        let ws = WorkspaceId("ws-offer-race".to_string());
        let membership_id = [0x33u8; 16];
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                repo_client,
                Arc::new(OfferTestBackend(test_profile())),
                Arc::new(OfferTestBridge {
                    kek: Arc::new(TestKekPort::default()),
                }),
                Arc::new(MemE2eeStore::new()),
                Arc::new(VirtualClock::new(1_760_000_000_000)),
            )
            .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
            .with_cloud_rpc(Arc::clone(&race_cloud) as Arc<dyn E2eeCloudRpcPort>),
        );

        let created_group = engine
            .handle_create_group(
                &ws,
                &json!({
                    "userId": "user-race-owner",
                    "membershipId": hex::encode(membership_id)
                }),
            )
            .await
            .expect("create group");
        let gid_hex = created_group["genesisHash"].as_str().expect("genesisHash");
        let gid: [u8; 32] = hex::decode(gid_hex)
            .expect("hex")
            .try_into()
            .expect("32B gid");
        *race_cloud.gid.lock() = Some(gid);

        let created = engine
            .handle_s5_rpc(
                "e2eeMachineOffer",
                json!({
                    "operation": "create",
                    "workspaceId": ws.0,
                    "machineId": "m-race"
                }),
            )
            .await
            .expect("create offer");
        let offer_id = created["offerId"].as_str().expect("offerId").to_string();
        let claim_secret_hex = created["claimSecret"].as_str().expect("claimSecret");
        let claim_secret: [u8; 32] = hex::decode(claim_secret_hex)
            .expect("secret hex")
            .try_into()
            .expect("32B claim secret");
        let psid: [u8; 16] = hex::decode(&offer_id)
            .expect("offer hex")
            .try_into()
            .expect("16B psid");

        let machine_secrets = NodeDeviceSecrets {
            transport_seed: [0x11; 32],
            encryption_seed: [0x22; 32],
            signature_seed: [0x33; 32],
        };
        let machine_profile = ProtocolProfile::LODY_V1;
        let machine_identity = machine_secrets
            .derive_identity(&machine_profile)
            .expect("derive identity");
        let material = LocalE2eePrepareResponseV2::build_signed(
            "m-race".to_string(),
            gid,
            membership_id,
            psid,
            lody_core::e2ee::machine_pairing::KeyBundle {
                control_public_key: machine_identity.control_public_key,
                signing_public_key: machine_identity.signing_public_key,
                encryption_public_key: machine_identity.encryption_public_key,
                transport_public_key: machine_identity.transport_public_key,
            },
            [0x42u8; 32],
            MachineKeyProtection::OsKeystore,
            &SignatureSeed::from_bytes(machine_secrets.signature_seed),
            &machine_profile,
        )
        .expect("build signed prepare material");
        let claim_mac =
            remote_machine_claim_mac_v1(&claim_secret, &psid, &gid, &material).expect("claim mac");
        *race_cloud.claimed_reply.lock() = Some(json!({
            "status": "claimed",
            "machineId": "m-race",
            "claimMac": hex::encode(claim_mac),
            "material": material,
            "expiresAt": 1_760_000_600_000u64,
        }));

        let polled = engine
            .handle_s5_rpc(
                "e2eeMachineOffer",
                json!({
                    "operation": "poll",
                    "workspaceId": ws.0,
                    "offerId": offer_id
                }),
            )
            .await
            .expect("poll offer");
        assert_eq!(polled["status"], "claimed");
        assert_eq!(polled["autoApproved"], false);
        let summary = polled["confirmationSummary"]
            .as_str()
            .expect("confirmationSummary")
            .to_string();

        let retry_err = engine
            .handle_s5_rpc(
                "e2eeMachineOffer",
                json!({
                    "operation": "approve",
                    "workspaceId": ws.0,
                    "offerId": offer_id,
                    "machineId": "m-race",
                    "confirmationSummary": summary
                }),
            )
            .await
            .expect_err("transient append error should fail first approve");
        assert_eq!(retry_err.kind, PortErrorKind::Unavailable);
        {
            let offers = engine.pending_machine_offers.lock().await;
            let state = offers
                .get(&offer_id)
                .expect("offer kept after retryable error");
            assert!(matches!(
                state.lifecycle,
                MachineOfferLifecycle::ClaimVerified { .. }
            ));
        }

        let engine1 = Arc::clone(&engine);
        let approve_params = json!({
            "operation": "approve",
            "workspaceId": ws.0,
            "offerId": offer_id,
            "machineId": "m-race",
            "confirmationSummary": summary
        });
        let p1 = approve_params.clone();
        let mut t1 =
            tokio::spawn(async move { engine1.handle_s5_rpc("e2eeMachineOffer", p1).await });
        tokio::select! {
            () = race_cloud.admit_started.notified() => {}
            res = &mut t1 => panic!("first approve exited before reaching admit stage: {res:?}"),
        }

        let second_err = engine
            .handle_s5_rpc("e2eeMachineOffer", approve_params)
            .await
            .expect_err("second concurrent approve must fail closed");
        assert_eq!(second_err.kind, PortErrorKind::Conflict);
        assert!(second_err.message.contains("already in progress"));

        race_cloud.admit_release.notify_one();
        let first_ok = t1
            .await
            .expect("join approve task 1")
            .expect("first approve should succeed");
        assert_eq!(first_ok["status"], "approved");
        assert_eq!(first_ok["autoApproved"], false);
        assert_eq!(race_cloud.admit_calls.load(Ordering::SeqCst), 1);
        assert!(engine.pending_machine_offers.lock().await.is_empty());
        wire_srv.abort();
    }
}
