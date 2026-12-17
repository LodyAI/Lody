//! Account pairing, member invite/admission, and remote machine pairing/admission
//! unified onto [`LoroE2eeRuntimeEngine`].

use super::custody::UnsealedWorkspaceCustody;
use super::lifecycle::{
    PendingPairingEntry, WorkspaceE2eeSlot, map_runtime_err, parse_key_bundle,
    parse_optional_membership_id, parse_user_id_or_default,
};
use super::ops::{decode_s5, encode_s5};
use super::pins::VerifiedPinProof;
use super::projection::format_safety_number_from_bytes;
use super::recovery::{fetch_and_verify_ledger_from_cloud, try_install_custody_from_mailbox};
use super::{DEFAULT_OFFER_TTL_MS, DEFAULT_PAIRING_TTL_MS, LoroE2eeRuntimeEngine};
use crate::e2ee::{E2EE_REASON_PAIRING, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::port::E2eeState;
use crate::util::{decode_hex_16, decode_hex_32, optional_str, random_bytes, require_str};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_core::e2ee::machine_pairing::{
    LocalE2eePrepareResponseV2, REMOTE_MACHINE_OFFER_V2_VERSION, RemoteMachineCommandV2,
    RemoteMachineOfferV2, UnsignedRemoteMachineOfferV2, remote_machine_summary_v2,
    verify_remote_machine_claim_mac_v1,
};
use lody_mobile_projection::{
    E2eeAccountPairingPendingStatus, E2eeAccountPairingPendingSummary, E2eeAutoPairOperation,
    E2eeAutoPairParams, E2eeAutoPairRecord, E2eeAutoPairResult, E2eeAutoPairState,
    E2eeMachineOfferOperation, E2eeMachineOfferParams, E2eeMachineOfferResult,
    E2eePairApproveParams, E2eePairApproveResult, E2eePairListPendingResult, E2eePairPollParams,
    E2eePairPollResult, E2eePairStartMode, E2eePairStartParams, E2eePairStartResult,
    E2eeStateEvent, E2eeWorkspaceStateKind,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::{
    AccountPairingDirection, AccountPairingRequestRecord, AccountPairingStatus,
    AccountPairingSubmitRequest, AccountPairingWorkspaceDto,
};
use loro_e2ee::loro_e2ee_core::pq_sig::{SignatureSeed, derive_device_p384_key};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    DeviceEvidenceFields, MemberEvidenceFields, decode_device_evidence_key_bundle,
    sign_device_evidence_with_rnd, verify_member_evidence,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{MembershipId, RequestId, UserId};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle, LedgerStateSnapshot, MemberAdmission, Operation, Role,
    possession_digest, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, MemberOfferMode, PairingDirection, PairingKeys, PairingRequestRowV2,
    PairingRequestV2, decode_and_verify_device_evidence, derive_pairing_keys,
    encode_pairing_request, encode_pairing_secret, format_pairing_string, pairing_request_digest,
    pairing_request_tag, parse_pairing_string, verify_pairing_approval_bytes_and_tag,
    verify_pairing_request_bytes_and_tag,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{
    AccountPairingSummary, CustodyScope, E2eeBackend, E2eeRuntime, LedgerCheckpointPayload,
    PendingPairingSession, RotationKind, RuntimeError,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tokio::sync::Mutex as AsyncMutex;
use zeroize::Zeroizing;

#[derive(Clone)]
struct ApproverShowsRequesterSession {
    workspace_id: WorkspaceId,
    scope: CustodyScope,
    keys: PairingKeys,
    request_digest: [u8; 32],
    request_id: Option<String>,
    secrets: NodeDeviceSecrets,
    device_id: [u8; 32],
    device_credential: Zeroizing<[u8; 32]>,
    expires_at_ms: u64,
}

type RequesterShowsMeta = ([u8; 32], Option<String>);

static APPROVER_SESSIONS: OnceLock<AsyncMutex<BTreeMap<String, (WorkspaceId, String)>>> =
    OnceLock::new();
static APPROVER_SHOWS_REQUESTER_SESSIONS: OnceLock<
    AsyncMutex<BTreeMap<String, ApproverShowsRequesterSession>>,
> = OnceLock::new();
static REQUESTER_SHOWS_META: OnceLock<AsyncMutex<BTreeMap<String, RequesterShowsMeta>>> =
    OnceLock::new();
static REQUESTER_ATTEMPTS: OnceLock<AsyncMutex<BTreeMap<String, (WorkspaceId, String)>>> =
    OnceLock::new();

fn approver_sessions_map() -> &'static AsyncMutex<BTreeMap<String, (WorkspaceId, String)>> {
    APPROVER_SESSIONS.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

fn approver_shows_requester_map()
-> &'static AsyncMutex<BTreeMap<String, ApproverShowsRequesterSession>> {
    APPROVER_SHOWS_REQUESTER_SESSIONS.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

fn requester_shows_meta_map() -> &'static AsyncMutex<BTreeMap<String, RequesterShowsMeta>> {
    REQUESTER_SHOWS_META.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

fn requester_attempts_map() -> &'static AsyncMutex<BTreeMap<String, (WorkspaceId, String)>> {
    REQUESTER_ATTEMPTS.get_or_init(|| AsyncMutex::new(BTreeMap::new()))
}

pub(super) const DEFAULT_MACHINE_OFFER_TTL_MS: u64 = 10 * 60 * 1_000;
pub(super) const MACHINE_OFFER_TTL_MS: u64 = 30 * 60 * 1_000;
const AUTO_PAIR_TTL_MS: u64 = 5 * 60 * 1_000;

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum MachineOfferLifecycle {
    Offered,
    ClaimVerified {
        displayed_mac: String,
        displayed_summary: String,
    },
    Admitting {
        displayed_mac: String,
        displayed_summary: String,
    },
}

#[derive(Clone)]
pub(crate) struct PendingMachineOfferState {
    pub(crate) workspace_id: String,
    pub(crate) offer: RemoteMachineOfferV2,
    pub(crate) claim_secret: Zeroizing<[u8; 32]>,
    pub(crate) expires_at: u64,
    pub(crate) lifecycle: MachineOfferLifecycle,
}

pub(super) struct PairCompleteOutcome {
    pub(super) genesis_hash: String,
    pub(super) device_id: Option<String>,
    pub(super) member_id: MembershipId,
    pub(super) epoch: u32,
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn pair_initiate_typed(
        &self,
        workspace_id: &WorkspaceId,
        gid: GroupId,
        account: &str,
        device_name: &str,
        member_id: MembershipId,
        ttl_ms: u64,
    ) -> PortResult<PendingPairingSession> {
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let session = rt
            .initiate_pairing(account, device_name, member_id, ttl_ms)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let channel_id = session.channel_id.clone();
        {
            let mut guard = self.workspaces.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
                slot.pending_pairing = Some(PendingPairingEntry {
                    session: session.clone(),
                    member_id,
                    genesis: gid,
                });
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!("{E2EE_REASON_PAIRING}{channel_id}"),
        });
        Ok(session)
    }

    pub(super) async fn handle_pair_initiate(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let gid = self
            .group_id_from_pin_or_payload(workspace_id, payload)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "genesisHash is required when initiating pairing on an unpinned workspace",
                )
            })?;
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let account = optional_str(payload, "account").unwrap_or("account@lody");
        let device_name = optional_str(payload, "deviceName").unwrap_or("lody-client");
        let member_id = if let Some(raw) = optional_str(payload, "memberId") {
            decode_hex_16(raw, "memberId")?
        } else if let Some(existing) = rt.member_id().await {
            existing
        } else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "payload.memberId (32-hex) is required for pair_initiate",
            ));
        };
        let ttl_ms = payload
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_PAIRING_TTL_MS);

        let session = self
            .pair_initiate_typed(workspace_id, gid, account, device_name, member_id, ttl_ms)
            .await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(gid),
            "channelId": session.channel_id,
            "lookupId": session.channel_id,
            "pairingCode": session.pairing_code,
            "formattedCode": session.formatted_code,
            "deviceId": hex::encode(session.device_id),
            "keyBundle": {
                "controlPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.control_public_key()),
                "signingPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.signing_public_key()),
                "encryptionPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.encryption_public_key()),
                "transportPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.transport_public_key()),
            },
            "state": state,
        }))
    }

    pub(super) async fn pair_approve_typed(
        &self,
        workspace_id: &WorkspaceId,
        pairing_code: &str,
    ) -> PortResult<[u8; 32]> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.approve_pairing(pairing_code)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))
    }

    pub(super) async fn handle_pair_approve(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pairing_code = require_str(payload, "pairingCode")?;
        let approved_dev = self.pair_approve_typed(workspace_id, pairing_code).await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "approvedDeviceId": hex::encode(approved_dev),
            "state": state,
        }))
    }

    pub(super) async fn pair_complete_typed(
        &self,
        workspace_id: &WorkspaceId,
        user_id: UserId,
        member_id_override: Option<MembershipId>,
    ) -> PortResult<PairCompleteOutcome> {
        let pending = {
            let mut guard = self.workspaces.write();
            let slot = match guard.get_mut(workspace_id) {
                Some(WorkspaceE2eeSlot::Encrypted(slot)) => slot,
                _ => {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "no active pair_initiate session for workspace",
                    ));
                }
            };
            slot.pending_pairing.take().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no pending pairing session; call pair_initiate first",
                )
            })?
        };
        let member_id = member_id_override.unwrap_or(pending.member_id);
        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(pending.genesis))
            .await?;
        match Box::pin(rt.complete_pairing(&pending.session, user_id, member_id)).await {
            Ok(snap) => {
                let genesis = GenesisHash::from_bytes(snap.genesis);
                let genesis_hash = genesis.to_hex();
                self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                    workspace_id.clone(),
                    genesis,
                ))?;
                self.finish_workspace_unlock(workspace_id).await?;
                let device_id = rt.device_id().await.map(hex::encode);
                Ok(PairCompleteOutcome {
                    genesis_hash,
                    device_id,
                    member_id,
                    epoch: snap.epoch,
                })
            }
            Err(err) => {
                if !matches!(err, RuntimeError::PendingWipe { .. }) {
                    let mut guard = self.workspaces.write();
                    if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
                        slot.pending_pairing = Some(pending);
                    }
                }
                Err(self.finish_runtime_err(workspace_id, err))
            }
        }
    }

    pub(super) async fn handle_pair_complete(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let user_id = parse_user_id_or_default(payload)?;
        let member_id_override = optional_str(payload, "memberId")
            .map(|raw| decode_hex_16(raw, "memberId"))
            .transpose()?;
        let outcome = self
            .pair_complete_typed(workspace_id, user_id, member_id_override)
            .await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": outcome.genesis_hash,
            "deviceId": outcome.device_id,
            "memberId": hex::encode(outcome.member_id),
            "epoch": outcome.epoch,
            "state": state,
        }))
    }

    /// Lists open pending account-pairing requests awaiting approval (`pair_list_pending`).
    pub async fn pair_list_pending_typed(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<AccountPairingSummary>> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.list_pending_pairings()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))
    }

    pub(super) async fn handle_pair_list_pending(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let pending = self.pair_list_pending_typed(workspace_id).await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "pending": pending,
            "state": state,
        }))
    }

    /// Withdraws an initiator's open pairing request on timeout/close (`pair_withdraw`).
    pub async fn pair_withdraw_typed(
        &self,
        workspace_id: &WorkspaceId,
        explicit_lookup: Option<&str>,
    ) -> PortResult<(String, loro_e2ee::AccountPairingStatus)> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        if let Some(id) = explicit_lookup {
            let reply_res = rt
                .withdraw_pairing_by_lookup_id(id)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e));
            let status = match reply_res {
                Ok(reply) => reply.status,
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                    let stored_req_id = requester_shows_meta_map()
                        .lock()
                        .await
                        .get(id)
                        .and_then(|(_, req_id)| req_id.clone());
                    let req_id = if let Some(req_id) = stored_req_id {
                        req_id
                    } else if let Ok(Some(rec)) = rt.read_pairing_request(id).await {
                        rec.summary.request_id
                    } else {
                        return Err(err);
                    };
                    let decline = self
                        .control_adapter(workspace_id)
                        .pairing_decline(&req_id)
                        .await
                        .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
                    decline.status
                }
                Err(err) => return Err(err),
            };
            let mut guard = self.workspaces.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id)
                && slot
                    .pending_pairing
                    .as_ref()
                    .is_some_and(|p| p.session.channel_id == id)
            {
                slot.pending_pairing = None;
            }
            Ok((id.to_string(), status))
        } else {
            let pending = {
                let guard = self.workspaces.read();
                match guard.get(workspace_id) {
                    Some(WorkspaceE2eeSlot::Encrypted(slot)) => {
                        slot.pending_pairing.as_ref().map(|p| p.session.clone())
                    }
                    _ => None,
                }
            }
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "pair_withdraw requires payload.lookupId/channelId or an active pending pairing session",
                )
            })?;
            let id = pending.channel_id.clone();
            let status = match rt
                .withdraw_pairing(&pending)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))
            {
                Ok(reply) => reply.status,
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                    let req_id = if let Some(req_id) = pending.request_id.clone() {
                        req_id
                    } else if let Ok(Some(rec)) = rt.read_pairing_request(&id).await {
                        rec.summary.request_id
                    } else {
                        return Err(err);
                    };
                    let decline = self
                        .control_adapter(workspace_id)
                        .pairing_decline(&req_id)
                        .await
                        .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
                    decline.status
                }
                Err(err) => return Err(err),
            };
            let mut guard = self.workspaces.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(workspace_id) {
                slot.pending_pairing = None;
            }
            Ok((id, status))
        }
    }

    pub(super) async fn handle_pair_withdraw(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let explicit_lookup =
            optional_str(payload, "lookupId").or_else(|| optional_str(payload, "channelId"));
        let (lookup_id, status) = self
            .pair_withdraw_typed(workspace_id, explicit_lookup)
            .await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "lookupId": lookup_id,
            "status": status,
            "state": state,
        }))
    }

    /// Declines a pending account-pairing request on the approving device (`pair_decline`).
    pub async fn pair_decline_typed(
        &self,
        workspace_id: &WorkspaceId,
        request_id: &str,
    ) -> PortResult<loro_e2ee::AccountPairingStatus> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let reply = rt
            .decline_pairing(request_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        Ok(reply.status)
    }

    pub(super) async fn handle_pair_decline(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let request_id = require_str(payload, "requestId")?;
        let status = self.pair_decline_typed(workspace_id, request_id).await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "requestId": request_id,
            "status": status,
            "state": state,
        }))
    }

    pub(super) async fn invite_member_typed(
        &self,
        workspace_id: &WorkspaceId,
        mode: MemberOfferMode,
        token: [u8; 32],
        expires_at: u64,
    ) -> PortResult<(
        loro_e2ee::loro_e2ee_core::protocol::pairing::MemberOfferBodyV2,
        Vec<u8>,
    )> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        rt.create_member_offer(mode, token, expires_at)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))
    }

    pub(super) async fn handle_invite_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let mode = match optional_str(payload, "mode") {
            Some("email") => MemberOfferMode::Email,
            Some("link") | None => MemberOfferMode::Link,
            Some(other) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported invite_member mode '{other}'"),
                ));
            }
        };
        let token = if let Some(hex_str) = optional_str(payload, "tokenHex") {
            decode_hex_32(hex_str, "tokenHex")?
        } else {
            random_bytes::<32>()?
        };
        let expires_at = payload
            .get("expiresAtMs")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| {
                let ttl = payload
                    .get("ttlMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(DEFAULT_OFFER_TTL_MS);
                self.clock.now_epoch_ms().as_u64().saturating_add(ttl)
            });

        let (body, sig) = self
            .invite_member_typed(workspace_id, mode, token, expires_at)
            .await?;
        let body_bytes = body.encode().map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("encode member offer: {e}"),
                e,
            )
        })?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(body.genesis_hash),
            "endorserDeviceId": hex::encode(body.endorser_device_id),
            "mode": match body.mode {
                MemberOfferMode::Email => "email",
                MemberOfferMode::Link => "link",
            },
            "tokenHex": hex::encode(body.token),
            "expiresAtMs": body.expires_at,
            "checkpointPosition": body.checkpoint_position,
            "checkpointHash": hex::encode(body.checkpoint_hash),
            "offerCborB64": BASE64_STANDARD.encode(body_bytes),
            "signatureB64": BASE64_STANDARD.encode(sig),
            "state": state,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn admit_member_typed(
        &self,
        workspace_id: &WorkspaceId,
        membership_id: MembershipId,
        user_id: UserId,
        request_id: RequestId,
        key_bundle: KeyBundle,
        evidence_cbor: &[u8],
        expires_at: Option<u64>,
        role: Role,
        credential_hash_hex: Option<String>,
    ) -> PortResult<[u8; 32]> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let mut rec_hash = if let (Some(cred_hash), Some(cloud)) =
            (credential_hash_hex, self.cloud_rpc.as_ref())
        {
            drop(
                rt.sync_ledger()
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            );
            let custody = self.unseal_workspace_custody(workspace_id).await?;
            let (head_hash, _) = custody.checkpoint.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "missing ledger checkpoint head for member admission",
                )
            })?;
            let profile = ProtocolProfile::LODY_V1;
            let fields = MemberEvidenceFields {
                genesis: custody.scope.group_id,
                request_id,
                user_id,
                key_bundle: key_bundle.clone(),
                expires_at,
            };
            let digest = possession_digest(evidence_cbor, &profile);
            verify_member_evidence(evidence_cbor, &fields, &digest, &profile).map_err(|e| {
                PortError::new(
                    PortErrorKind::Forbidden,
                    format!("verify member evidence: {e}"),
                )
            })?;
            let op = Operation::AdmitMember {
                membership_id,
                request: MemberAdmission {
                    request_id,
                    user_id,
                    key_bundle,
                    expires_at,
                    possession_digest: digest,
                },
            };
            let signature_seed = custody.signature_seed();
            let (record_cbor, hash) = sign_ordinary_record_with_rng(
                &signature_seed,
                &custody.device_id,
                &head_hash,
                &op,
                &mut OsCryptoRng,
                &profile,
            )
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("sign AdmitMember record: {e}"),
                )
            })?;
            let reply = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id: workspace_id.0.clone(),
                    request_id: hex::encode(hash),
                    record_hex: hex::encode(record_cbor),
                    credential_hash: Some(cred_hash),
                    machine_pairing_session_id: None,
                    evidence_hex: Some(hex::encode(evidence_cbor)),
                })
                .await?;
            if reply["status"] != "committed" || reply["recordHash"] != hex::encode(hash) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "member admission unconfirmed",
                ));
            }
            drop(
                rt.sync_ledger()
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            );
            hash
        } else {
            rt.admit_member(
                membership_id,
                user_id,
                request_id,
                key_bundle,
                evidence_cbor,
                expires_at,
            )
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?
        };

        if role != Role::Member {
            let custody = self.unseal_workspace_custody(workspace_id).await?;
            let (head_hash, expected_head_seq) = custody.checkpoint.unwrap_or((rec_hash, 1));
            let signature_seed = custody.signature_seed();
            let profile = ProtocolProfile::LODY_V1;
            let op = Operation::SetRole {
                membership_id,
                role,
            };
            let (set_role_cbor, set_role_hash) = sign_ordinary_record_with_rng(
                &signature_seed,
                &custody.device_id,
                &head_hash,
                &op,
                &mut OsCryptoRng,
                &profile,
            )
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("sign SetRole record: {e}"))
            })?;
            let _receipt = self
                .control_adapter(workspace_id)
                .append_ledger_event(&custody.scope.group_id, expected_head_seq, set_role_cbor)
                .await
                .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
            drop(
                rt.sync_ledger()
                    .await
                    .map_err(|e| self.handle_runtime_err(workspace_id, e))?,
            );
            rec_hash = set_role_hash;
        }
        Ok(rec_hash)
    }

    pub(super) async fn handle_admit_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let membership_id = parse_optional_membership_id(payload, "membershipId")?;
        let user_id = parse_user_id_or_default(payload)?;
        let request_id: RequestId = parse_optional_membership_id(payload, "requestId")?;
        let key_bundle = parse_key_bundle(payload)?;
        let evidence_b64 = require_str(payload, "evidenceCborB64")?;
        let evidence_cbor = BASE64_STANDARD.decode(evidence_b64).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("evidenceCborB64: {e}"))
        })?;
        let expires_at = payload.get("expiresAt").and_then(Value::as_u64);
        let role = match optional_str(payload, "role") {
            Some("admin") => Role::Admin,
            Some("guest") => Role::Guest,
            _ => Role::Member,
        };
        let cred_hash = optional_str(payload, "credentialHash").map(ToOwned::to_owned);

        let rec_hash = Box::pin(self.admit_member_typed(
            workspace_id,
            membership_id,
            user_id,
            request_id,
            key_bundle,
            &evidence_cbor,
            expires_at,
            role,
            cred_hash,
        ))
        .await?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "membershipId": hex::encode(membership_id),
            "userId": hex::encode(user_id),
            "recordHash": hex::encode(rec_hash),
            "state": state,
        }))
    }

    async fn respond_auto_pair(
        &self,
        workspace_id: Option<&str>,
        id: &str,
        terminal: E2eeAutoPairState,
    ) -> PortResult<()> {
        if let Some(rpc) = self.cloud_rpc.as_ref() {
            drop(
                rpc.call_e2ee_endpoint(E2eeConvexEndpoint::E2eeAutomaticPairingExchangeRespond {
                    workspace_id: workspace_id.map(ToOwned::to_owned),
                    id: id.to_string(),
                    terminal,
                })
                .await?,
            );
        }
        if let Some(rec) = self.pending_auto_pairs.lock().await.get_mut(id) {
            rec.state = terminal;
        }
        Ok(())
    }

    pub(super) async fn s5_e2ee_auto_pair(&self, params: Value) -> PortResult<Value> {
        let p: E2eeAutoPairParams = decode_s5("e2eeAutoPair", params)?;
        let cloud = self.cloud_rpc.as_ref();
        match p.operation {
            E2eeAutoPairOperation::Announce => {
                let ws = p.workspace_id.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "workspaceId is required")
                })?;
                let genesis_hash = p.genesis_hash.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "genesisHash is required")
                })?;
                let device_name = p.device_name.unwrap_or_else(|| "lody-mobile".to_string());
                let now = self.clock.now_epoch_ms().as_u64();
                let expires_at = (now + AUTO_PAIR_TTL_MS) as i64;
                let id = format!("autopair-{}", hex::encode(random_bytes::<12>()?));
                let rec = if let Some(rpc) = cloud {
                    let reply = rpc
                        .call_e2ee_endpoint(
                            E2eeConvexEndpoint::E2eeAutomaticPairingExchangeAnnounce {
                                workspace_id: ws.clone(),
                                genesis_hash: genesis_hash.clone(),
                                device_name: device_name.clone(),
                            },
                        )
                        .await?;
                    E2eeAutoPairRecord {
                        id: reply
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or(&id)
                            .to_string(),
                        workspace_id: ws.clone(),
                        genesis_hash: genesis_hash.clone(),
                        device_name,
                        expires_at: reply
                            .get("expiresAt")
                            .and_then(Value::as_i64)
                            .unwrap_or(expires_at),
                        state: E2eeAutoPairState::Pending,
                    }
                } else {
                    E2eeAutoPairRecord {
                        id: id.clone(),
                        workspace_id: ws.clone(),
                        genesis_hash,
                        device_name,
                        expires_at,
                        state: E2eeAutoPairState::Pending,
                    }
                };
                self.pending_auto_pairs
                    .lock()
                    .await
                    .insert(rec.id.clone(), rec.clone());
                self.emit_runtime_state_event(E2eeStateEvent {
                    workspace_id: ws,
                    state: E2eeWorkspaceStateKind::AwaitingApproval,
                    genesis_hash: Some(rec.genesis_hash.clone()),
                    epoch: None,
                    device_id: None,
                    safety_number: None,
                    reason: Some("pairing_required".to_string()),
                    requires_recovery: None,
                });
                encode_s5(
                    "e2eeAutoPair",
                    E2eeAutoPairResult {
                        ok: true,
                        id: Some(rec.id),
                        state: Some(E2eeAutoPairState::Pending),
                        records: None,
                        error_code: None,
                    },
                )
            }
            E2eeAutoPairOperation::Pending => {
                let mut records: Vec<E2eeAutoPairRecord> = self
                    .pending_auto_pairs
                    .lock()
                    .await
                    .values()
                    .filter(|r| r.state == E2eeAutoPairState::Pending)
                    .cloned()
                    .collect();
                if let Some(rpc) = cloud
                    && let Ok(remote) = rpc
                        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeAutomaticPairingPending {
                            workspace_id: p.workspace_id.clone(),
                        })
                        .await
                    && let Some(arr) = remote.get("records").and_then(Value::as_array)
                {
                    for item in arr {
                        if let Ok(rec) = serde_json::from_value::<E2eeAutoPairRecord>(item.clone())
                            && !records.iter().any(|r| r.id == rec.id)
                        {
                            records.push(rec);
                        }
                    }
                }
                encode_s5(
                    "e2eeAutoPair",
                    E2eeAutoPairResult {
                        ok: true,
                        id: None,
                        state: None,
                        records: Some(records),
                        error_code: None,
                    },
                )
            }
            E2eeAutoPairOperation::Poll => {
                let id = p.id.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "id is required for autoPair poll",
                    )
                })?;
                if let Some(rpc) = cloud {
                    let remote = rpc
                        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeAutomaticPairingRead {
                            workspace_id: p.workspace_id.clone(),
                            id: id.clone(),
                        })
                        .await?;
                    if let Some(st) = remote.get("state").and_then(Value::as_str).and_then(|s| {
                        serde_json::from_value::<E2eeAutoPairState>(Value::String(s.to_string()))
                            .ok()
                    }) {
                        if let Some(rec) = self.pending_auto_pairs.lock().await.get_mut(&id) {
                            rec.state = st;
                        }
                        return encode_s5(
                            "e2eeAutoPair",
                            E2eeAutoPairResult {
                                ok: true,
                                id: Some(id),
                                state: Some(st),
                                records: None,
                                error_code: None,
                            },
                        );
                    }
                }
                let st = self
                    .pending_auto_pairs
                    .lock()
                    .await
                    .get(&id)
                    .map(|r| r.state)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "autoPair record not found")
                    })?;
                encode_s5(
                    "e2eeAutoPair",
                    E2eeAutoPairResult {
                        ok: true,
                        id: Some(id),
                        state: Some(st),
                        records: None,
                        error_code: None,
                    },
                )
            }
            E2eeAutoPairOperation::Respond => {
                let id = p.id.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "id is required for autoPair respond",
                    )
                })?;
                let terminal = p.terminal.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "terminal state is required")
                })?;
                self.respond_auto_pair(p.workspace_id.as_deref(), &id, terminal)
                    .await?;
                encode_s5(
                    "e2eeAutoPair",
                    E2eeAutoPairResult {
                        ok: true,
                        id: Some(id),
                        state: Some(terminal),
                        records: None,
                        error_code: None,
                    },
                )
            }
        }
    }

    pub(super) async fn s5_e2ee_pair_start(&self, params: Value) -> PortResult<Value> {
        let p: E2eePairStartParams = decode_s5("e2eePairStart", params)?;
        match p.mode {
            E2eePairStartMode::Requester => {
                let (ws, gid, member_id_opt) =
                    resolve_requester_pairing_context(self, p.workspace_id.as_deref()).await?;
                let rt = self.resolve_runtime_for_command(&ws, Some(gid)).await?;
                let member_id = match member_id_opt {
                    Some(mid) => mid,
                    None => rt.member_id().await.ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "memberId could not be resolved for pair_start requester",
                        )
                    })?,
                };
                let account = self
                    .current_account_id()
                    .await
                    .unwrap_or_else(|_| "account@lody".to_string());
                let device_name = p
                    .device_label
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "lody-mobile".to_string());

                if let Some(raw_code) = p
                    .pairing_code
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let normalized_code = normalize_pairing_code(raw_code);
                    let secret = parse_pairing_string(&normalized_code).map_err(|_| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "invalid pairingCode format or checksum",
                        )
                    })?;
                    let keys = derive_pairing_keys(secret.as_bytes());
                    let pairing_session_id = hex::encode(keys.lookup_id);
                    let server_id = self
                        .control_backend
                        .profile()
                        .server_id
                        .as_str()
                        .to_string();
                    let scope = CustodyScope {
                        server_id,
                        group_id: gid,
                    };
                    let profile = ProtocolProfile::LODY_V1;
                    let transport_seed = Zeroizing::new(random_bytes::<32>()?);
                    let encryption_seed = Zeroizing::new(random_bytes::<32>()?);
                    let signature_seed = Zeroizing::new(random_bytes::<32>()?);
                    let secrets = NodeDeviceSecrets {
                        transport_seed: *transport_seed,
                        encryption_seed: *encryption_seed,
                        signature_seed: *signature_seed,
                    };
                    let dev_id_info = secrets.derive_identity(&profile).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("derive identity: {e}"))
                    })?;
                    let key_bundle = KeyBundle::from_parts(
                        &dev_id_info.control_public_key,
                        &dev_id_info.signing_public_key,
                        &dev_id_info.encryption_public_key,
                        &dev_id_info.transport_public_key,
                    )
                    .map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("build key bundle: {e}"))
                    })?;
                    let device_id = dev_id_info.device_id;
                    let rnd = random_bytes::<32>()?;
                    let ev_fields = DeviceEvidenceFields {
                        genesis: gid,
                        target_membership_id: member_id,
                        kind: DeviceKind::Personal,
                        key_bundle,
                        machine_id: None,
                    };
                    let (evidence, _) = sign_device_evidence_with_rnd(
                        &secrets.signature_seed,
                        &ev_fields,
                        &rnd,
                        &profile,
                    )
                    .map_err(|e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("sign device evidence: {e}"),
                        )
                    })?;
                    let now_ms = self.clock.now_epoch_ms().as_u64();
                    let expires_at_ms = now_ms.saturating_add(DEFAULT_PAIRING_TTL_MS);
                    let device_credential = Zeroizing::new(random_bytes::<32>()?);
                    let cred_hash: [u8; 32] = Sha256::digest(device_credential.as_slice()).into();
                    let req = PairingRequestV2 {
                        account,
                        lookup_id: keys.lookup_id,
                        direction: PairingDirection::ApproverShows,
                        device_name: device_name.clone(),
                        expires_at: expires_at_ms,
                        rows: vec![PairingRequestRowV2 {
                            genesis: gid,
                            possession_evidence: evidence,
                            credential_hash: cred_hash,
                        }],
                    };
                    let req_bytes = encode_pairing_request(&req).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("encode request: {e}"))
                    })?;
                    let req_tag = pairing_request_tag(&keys, &req).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("tag request: {e}"))
                    })?;
                    let request_digest = pairing_request_digest(&req).map_err(|e| {
                        PortError::new(PortErrorKind::Internal, format!("digest request: {e}"))
                    })?;
                    let submit_req = AccountPairingSubmitRequest {
                        lookup_id: pairing_session_id.clone(),
                        request_hex: hex::encode(&req_bytes),
                        request_tag_hex: hex::encode(req_tag),
                        direction: AccountPairingDirection::ApproverShows,
                        device_name,
                        expires_at: expires_at_ms,
                        workspaces: vec![AccountPairingWorkspaceDto {
                            workspace_id: ws.0.clone(),
                            genesis_hash: hex::encode(gid),
                        }],
                    };
                    let summary = self
                        .control_adapter(&ws)
                        .pairing_submit(submit_req)
                        .await
                        .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
                    let safety_number = format_safety_number_from_bytes(&device_id);
                    approver_shows_requester_map().lock().await.insert(
                        pairing_session_id.clone(),
                        ApproverShowsRequesterSession {
                            workspace_id: ws.clone(),
                            scope,
                            keys,
                            request_digest,
                            request_id: Some(summary.request_id),
                            secrets,
                            device_id,
                            device_credential,
                            expires_at_ms,
                        },
                    );
                    self.pending_pairing_workspaces
                        .lock()
                        .await
                        .insert(pairing_session_id.clone(), ws.clone());
                    if let Some(attempt_id) = p.attempt_id.as_deref() {
                        requester_attempts_map()
                            .lock()
                            .await
                            .insert(attempt_id.to_string(), (ws, pairing_session_id.clone()));
                    }
                    return encode_s5(
                        "e2eePairStart",
                        E2eePairStartResult {
                            pairing_session_id,
                            status: "awaiting_approval".to_string(),
                            pairing_code: Some(normalized_code),
                            qr_payload: None,
                            safety_number: Some(safety_number),
                            device_label: None,
                        },
                    );
                }

                let session = self
                    .pair_initiate_typed(
                        &ws,
                        gid,
                        &account,
                        &device_name,
                        member_id,
                        DEFAULT_PAIRING_TTL_MS,
                    )
                    .await?;
                drop(self.refresh_and_emit_status(&ws).await?);
                let pairing_session_id = session.channel_id.clone();
                let pairing_code =
                    (!session.pairing_code.is_empty()).then_some(session.pairing_code.clone());
                let safety_number = Some(format_safety_number_from_bytes(&session.device_id));
                if !pairing_session_id.is_empty() {
                    self.pending_pairing_workspaces
                        .lock()
                        .await
                        .insert(pairing_session_id.clone(), ws.clone());
                    requester_shows_meta_map().lock().await.insert(
                        pairing_session_id.clone(),
                        (session.device_id, session.request_id.clone()),
                    );
                    if let Some(attempt_id) = p.attempt_id.as_deref() {
                        requester_attempts_map()
                            .lock()
                            .await
                            .insert(attempt_id.to_string(), (ws, pairing_session_id.clone()));
                    }
                }
                let qr_payload = pairing_code.as_deref().map(|code| {
                    let compact = code.replace(['-', ' '], "");
                    format!("lody://pair/{compact}")
                });
                encode_s5(
                    "e2eePairStart",
                    E2eePairStartResult {
                        pairing_session_id,
                        status: "pending".to_string(),
                        pairing_code,
                        qr_payload,
                        safety_number,
                        device_label: None,
                    },
                )
            }
            E2eePairStartMode::Approver => {
                let ws = resolve_approver_pairing_workspace(self, p.workspace_id.as_deref(), None)
                    .await?;
                if let Some(raw_code) = p
                    .pairing_code
                    .or(p.attempt_id)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    let normalized_code = normalize_pairing_code(&raw_code);
                    let secret = parse_pairing_string(&normalized_code).map_err(|_| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "invalid pairingCode format or checksum",
                        )
                    })?;
                    let keys = derive_pairing_keys(secret.as_bytes());
                    let lookup_id = hex::encode(keys.lookup_id);
                    let rt = self.resolve_runtime_for_command(&ws, None).await?;
                    self.pending_pairing_codes
                        .lock()
                        .await
                        .insert(lookup_id.clone(), Zeroizing::new(normalized_code.clone()));
                    self.pending_pairing_workspaces
                        .lock()
                        .await
                        .insert(lookup_id.clone(), ws.clone());
                    approver_sessions_map()
                        .lock()
                        .await
                        .insert(lookup_id.clone(), (ws, normalized_code.clone()));

                    if let Some(summary) = rt
                        .read_pairing_request(&normalized_code)
                        .await
                        .map_err(|e| map_runtime_err(&e))?
                    {
                        let safety = verify_approver_request_summary(&keys, &summary)?;
                        return encode_s5(
                            "e2eePairStart",
                            E2eePairStartResult {
                                pairing_session_id: summary.lookup_id,
                                status: "request_received".to_string(),
                                pairing_code: Some(normalized_code),
                                qr_payload: None,
                                safety_number: safety,
                                device_label: Some(summary.summary.device_name),
                            },
                        );
                    }

                    return encode_s5(
                        "e2eePairStart",
                        E2eePairStartResult {
                            pairing_session_id: lookup_id,
                            status: "awaiting_requester".to_string(),
                            pairing_code: Some(normalized_code),
                            qr_payload: None,
                            safety_number: None,
                            device_label: None,
                        },
                    );
                }

                let secret: Zeroizing<[u8; 16]> = Zeroizing::new(random_bytes::<16>()?);
                let raw_code = encode_pairing_secret(&secret);
                let formatted_code = format_pairing_string(&raw_code);
                let qr_payload = format!("lody://pair/{raw_code}");
                let keys = derive_pairing_keys(&secret);
                let lookup_id = hex::encode(keys.lookup_id);
                self.pending_pairing_codes
                    .lock()
                    .await
                    .insert(lookup_id.clone(), Zeroizing::new(formatted_code.clone()));
                self.pending_pairing_workspaces
                    .lock()
                    .await
                    .insert(lookup_id.clone(), ws.clone());
                approver_sessions_map()
                    .lock()
                    .await
                    .insert(lookup_id.clone(), (ws, formatted_code.clone()));
                encode_s5(
                    "e2eePairStart",
                    E2eePairStartResult {
                        pairing_session_id: lookup_id,
                        status: "awaiting_requester".to_string(),
                        pairing_code: Some(formatted_code),
                        qr_payload: Some(qr_payload),
                        safety_number: None,
                        device_label: None,
                    },
                )
            }
        }
    }

    pub(super) async fn s5_e2ee_pair_poll(&self, params: Value) -> PortResult<Value> {
        let p: E2eePairPollParams = decode_s5("e2eePairPoll", params)?;

        let approver_sess = {
            approver_sessions_map()
                .lock()
                .await
                .get(&p.pairing_session_id)
                .cloned()
        };
        if let Some((approver_ws, pairing_code)) = approver_sess {
            let rt = self.resolve_runtime_for_command(&approver_ws, None).await?;
            return match rt
                .read_pairing_request(&pairing_code)
                .await
                .map_err(|e| map_runtime_err(&e))?
            {
                Some(summary) => match summary.summary.status {
                    AccountPairingStatus::Declined | AccountPairingStatus::Withdrawn => {
                        approver_sessions_map()
                            .lock()
                            .await
                            .remove(&p.pairing_session_id);
                        poll_status_reply(p.pairing_session_id, "declined", None)
                    }
                    AccountPairingStatus::Expired => {
                        approver_sessions_map()
                            .lock()
                            .await
                            .remove(&p.pairing_session_id);
                        poll_status_reply(p.pairing_session_id, "expired", None)
                    }
                    AccountPairingStatus::Pending | AccountPairingStatus::Approved => {
                        let secret = parse_pairing_string(&pairing_code).map_err(|_| {
                            PortError::new(PortErrorKind::InvalidInput, "invalid pairingCode")
                        })?;
                        let keys = derive_pairing_keys(secret.as_bytes());
                        let safety = verify_approver_request_summary(&keys, &summary)?;
                        encode_s5(
                            "e2eePairPoll",
                            E2eePairPollResult {
                                pairing_session_id: p.pairing_session_id,
                                status: "request_received".to_string(),
                                safety_number: safety,
                                device_label: Some(summary.summary.device_name),
                                completed_workspace_id: None,
                                unfinished_workspace_ids: None,
                                error_code: None,
                            },
                        )
                    }
                },
                None => poll_status_reply(p.pairing_session_id, "awaiting_requester", None),
            };
        }

        let approver_shows_sess = {
            approver_shows_requester_map()
                .lock()
                .await
                .get(&p.pairing_session_id)
                .cloned()
        };
        if let Some(sess) = approver_shows_sess {
            if self.clock.now_epoch_ms().as_u64() >= sess.expires_at_ms {
                approver_shows_requester_map()
                    .lock()
                    .await
                    .remove(&p.pairing_session_id);
                return poll_status_reply(
                    p.pairing_session_id,
                    "expired",
                    Some(vec![sess.workspace_id.0]),
                );
            }
            let claim_opt = self
                .control_adapter(&sess.workspace_id)
                .pairing_claim(&p.pairing_session_id)
                .await
                .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
            let Some(claim) = claim_opt else {
                return poll_status_reply(
                    p.pairing_session_id,
                    "pending",
                    Some(vec![sess.workspace_id.0]),
                );
            };
            match claim.status {
                AccountPairingStatus::Declined | AccountPairingStatus::Withdrawn => {
                    approver_shows_requester_map()
                        .lock()
                        .await
                        .remove(&p.pairing_session_id);
                    return poll_status_reply(
                        p.pairing_session_id,
                        "declined",
                        Some(vec![sess.workspace_id.0]),
                    );
                }
                AccountPairingStatus::Expired => {
                    approver_shows_requester_map()
                        .lock()
                        .await
                        .remove(&p.pairing_session_id);
                    return poll_status_reply(
                        p.pairing_session_id,
                        "expired",
                        Some(vec![sess.workspace_id.0]),
                    );
                }
                AccountPairingStatus::Pending | AccountPairingStatus::Approved => {}
            }
            let verified_approval = claim.approvals.iter().any(|app_dto| {
                let Ok(app_bytes) = hex::decode(&app_dto.approval_hex) else {
                    return false;
                };
                let Ok(app_tag) = hex::decode(&app_dto.approval_tag_hex) else {
                    return false;
                };
                verify_pairing_approval_bytes_and_tag(
                    &sess.keys,
                    &app_bytes,
                    &app_tag,
                    Some(&sess.request_digest),
                    None,
                )
                .is_ok()
            });
            if !verified_approval {
                return poll_status_reply(
                    p.pairing_session_id,
                    "pending",
                    Some(vec![sess.workspace_id.0]),
                );
            }

            let cloud = self.require_cloud_rpc()?;
            let (_recs, view) = fetch_and_verify_ledger_from_cloud(
                self,
                &cloud,
                &sess.workspace_id.0,
                sess.scope.group_id,
            )
            .await?;
            if !view.inspect_state().devices.contains_key(&sess.device_id) {
                return poll_status_reply(
                    p.pairing_session_id,
                    "pending",
                    Some(vec![sess.workspace_id.0]),
                );
            }
            self.commit_verified_pin(VerifiedPinProof::from_verified_ledger(
                sess.workspace_id.clone(),
                GenesisHash::from_bytes(sess.scope.group_id),
            ))?;
            let installed = try_install_custody_from_mailbox(
                self,
                &cloud,
                &sess.workspace_id,
                &sess.scope,
                &view,
                &sess.secrets,
                &sess.device_credential,
            )
            .await?;
            if installed {
                approver_shows_requester_map()
                    .lock()
                    .await
                    .remove(&p.pairing_session_id);
                self.pending_pairing_workspaces
                    .lock()
                    .await
                    .remove(&p.pairing_session_id);
                return encode_s5(
                    "e2eePairPoll",
                    E2eePairPollResult {
                        pairing_session_id: p.pairing_session_id,
                        status: "completed".to_string(),
                        safety_number: Some(format_safety_number_from_bytes(&sess.device_id)),
                        device_label: None,
                        completed_workspace_id: Some(sess.workspace_id.0),
                        unfinished_workspace_ids: None,
                        error_code: None,
                    },
                );
            }
            return poll_status_reply(
                p.pairing_session_id,
                "awaiting_keys",
                Some(vec![sess.workspace_id.0]),
            );
        }

        let ws = match p.workspace_id.as_deref() {
            Some(ws_id) => WorkspaceId(ws_id.to_string()),
            None => self
                .pending_pairing_workspaces
                .lock()
                .await
                .get(&p.pairing_session_id)
                .cloned()
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid_params: workspaceId is required for e2eePairPoll",
                    )
                })?,
        };
        let ws_id = ws.0.clone();
        let account_id = self.current_account_id().await?;
        let account_user_id = Self::account_user_id_bytes(&account_id);
        match self.pair_complete_typed(&ws, account_user_id, None).await {
            Ok(done) => {
                drop(self.refresh_and_emit_status(&ws).await?);
                self.pending_pairing_workspaces
                    .lock()
                    .await
                    .remove(&p.pairing_session_id);
                let stored_meta = requester_shows_meta_map()
                    .lock()
                    .await
                    .remove(&p.pairing_session_id);
                let safety = done
                    .device_id
                    .as_deref()
                    .and_then(|hex_str| decode_hex_32(hex_str, "deviceId").ok())
                    .or_else(|| stored_meta.map(|(did, _)| did))
                    .map(|did| format_safety_number_from_bytes(&did));
                encode_s5(
                    "e2eePairPoll",
                    E2eePairPollResult {
                        pairing_session_id: p.pairing_session_id,
                        status: "completed".to_string(),
                        safety_number: safety,
                        device_label: None,
                        completed_workspace_id: Some(ws_id),
                        unfinished_workspace_ids: None,
                        error_code: None,
                    },
                )
            }
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::NotFound | PortErrorKind::Conflict | PortErrorKind::InvalidInput
                ) =>
            {
                let expired_locally = {
                    let guard = self.workspaces.read();
                    match guard.get(&ws) {
                        Some(WorkspaceE2eeSlot::Encrypted(slot)) => {
                            slot.pending_pairing.as_ref().is_some_and(|pend| {
                                self.clock.now_epoch_ms().as_u64() >= pend.session.expires_at_ms
                            })
                        }
                        _ => false,
                    }
                };
                if expired_locally {
                    clear_requester_shows_state(self, &ws, &p.pairing_session_id).await;
                    return poll_status_reply(p.pairing_session_id, "expired", Some(vec![ws_id]));
                }
                let claim_status = self
                    .control_adapter(&ws)
                    .pairing_claim(&p.pairing_session_id)
                    .await
                    .ok()
                    .flatten()
                    .map(|c| c.status);
                match claim_status {
                    Some(AccountPairingStatus::Declined | AccountPairingStatus::Withdrawn) => {
                        clear_requester_shows_state(self, &ws, &p.pairing_session_id).await;
                        poll_status_reply(p.pairing_session_id, "declined", Some(vec![ws_id]))
                    }
                    Some(AccountPairingStatus::Expired) => {
                        clear_requester_shows_state(self, &ws, &p.pairing_session_id).await;
                        poll_status_reply(p.pairing_session_id, "expired", Some(vec![ws_id]))
                    }
                    _ => poll_status_reply(p.pairing_session_id, "pending", Some(vec![ws_id])),
                }
            }
            Err(err) => encode_s5(
                "e2eePairPoll",
                E2eePairPollResult {
                    pairing_session_id: p.pairing_session_id,
                    status: "error".to_string(),
                    safety_number: None,
                    device_label: None,
                    completed_workspace_id: None,
                    unfinished_workspace_ids: Some(vec![ws_id]),
                    error_code: Some(err.message),
                },
            ),
        }
    }

    pub(super) async fn s5_e2ee_pair_list_pending(&self, _params: Value) -> PortResult<Value> {
        let cloud = self.require_cloud_rpc()?;
        let val = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeAccountPairingPending)
            .await?;
        let items = val
            .as_array()
            .or_else(|| val.get("requests").and_then(Value::as_array))
            .cloned()
            .unwrap_or_default();
        let mut requests = Vec::with_capacity(items.len());
        for item in items {
            let request_id = item["requestId"]
                .as_str()
                .or_else(|| item["lookupId"].as_str())
                .unwrap_or("")
                .to_string();
            let status = match item["status"].as_str() {
                Some("approved") => E2eeAccountPairingPendingStatus::Approved,
                Some("declined") => E2eeAccountPairingPendingStatus::Declined,
                Some("expired") => E2eeAccountPairingPendingStatus::Expired,
                _ => E2eeAccountPairingPendingStatus::Pending,
            };
            let device_name = item["deviceName"]
                .as_str()
                .unwrap_or("Unknown device")
                .to_string();
            let approximate_location = item["approximateLocation"].as_str().map(ToOwned::to_owned);
            let requested_at = item["requestedAt"]
                .as_i64()
                .or_else(|| item["createdAt"].as_i64())
                .unwrap_or(0);
            let expires_at = item["expiresAt"].as_i64().unwrap_or(0);
            requests.push(E2eeAccountPairingPendingSummary {
                request_id,
                status,
                device_name,
                approximate_location,
                requested_at,
                expires_at,
            });
        }
        encode_s5(
            "e2eePairListPending",
            E2eePairListPendingResult { requests },
        )
    }

    pub(super) async fn s5_e2ee_pair_approve(&self, params: Value) -> PortResult<Value> {
        let p: E2eePairApproveParams = decode_s5("e2eePairApprove", params)?;
        if let Some(auto_id) = p.auto_pair_id {
            let term = if p.approve {
                E2eeAutoPairState::Approved
            } else {
                E2eeAutoPairState::Declined
            };
            self.respond_auto_pair(p.workspace_id.as_deref(), &auto_id, term)
                .await?;
            return encode_s5(
                "e2eePairApprove",
                E2eePairApproveResult {
                    ok: true,
                    status: if p.approve {
                        "approved".to_string()
                    } else {
                        "declined".to_string()
                    },
                },
            );
        }

        let attempt_resolved = if let Some(attempt_id) = p.attempt_id.as_deref() {
            requester_attempts_map().lock().await.remove(attempt_id)
        } else {
            None
        };
        let session_ref = p
            .pairing_session_id
            .as_deref()
            .or_else(|| attempt_resolved.as_ref().map(|(_, sid)| sid.as_str()))
            .or(p.attempt_id.as_deref());

        if !p.approve {
            if p.pairing_session_id.is_none()
                && p.attempt_id.is_some()
                && attempt_resolved.is_none()
            {
                return encode_s5(
                    "e2eePairApprove",
                    E2eePairApproveResult {
                        ok: true,
                        status: "declined".to_string(),
                    },
                );
            }
            let ws = if let Some((ref aws, _)) = attempt_resolved {
                aws.clone()
            } else {
                resolve_approver_pairing_workspace(self, p.workspace_id.as_deref(), session_ref)
                    .await?
            };
            let resolved_sid = if let Some((_, ref sid)) = attempt_resolved {
                Some(sid.clone())
            } else if let Some(sid) = session_ref {
                Some(sid.to_string())
            } else if let Some(ref raw_code) = p.pairing_code {
                let normalized = normalize_pairing_code(raw_code);
                let secret = parse_pairing_string(&normalized).map_err(|_| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid pairingCode for decline",
                    )
                })?;
                let keys = derive_pairing_keys(secret.as_bytes());
                Some(hex::encode(keys.lookup_id))
            } else {
                None
            };

            let removed_approver_shows = match resolved_sid.as_deref() {
                Some(sid) => {
                    let sess = approver_shows_requester_map().lock().await.remove(sid);
                    sess.map(|s| (sid.to_string(), s))
                }
                None => None,
            };
            if let Some((sid, sess)) = removed_approver_shows {
                let req_id = if let Some(req_id) = sess.request_id {
                    Some(req_id)
                } else if let Ok(Some(rec)) = self.control_adapter(&ws).pairing_read(&sid).await {
                    Some(rec.summary.request_id)
                } else {
                    None
                };
                if let Some(req_id) = req_id {
                    match self.control_adapter(&ws).pairing_withdraw(&sid).await {
                        Ok(_) => {}
                        Err(loro_e2ee::BackendError::Unsupported(_)) => {
                            let _reply = self
                                .control_adapter(&ws)
                                .pairing_decline(&req_id)
                                .await
                                .map_err(|e| map_runtime_err(&RuntimeError::Backend(e)))?;
                        }
                        Err(err) => return Err(map_runtime_err(&RuntimeError::Backend(err))),
                    }
                }
                self.pending_pairing_workspaces.lock().await.remove(&sid);
                return encode_s5(
                    "e2eePairApprove",
                    E2eePairApproveResult {
                        ok: true,
                        status: "declined".to_string(),
                    },
                );
            }

            let is_requester_withdraw = {
                let is_approver = match resolved_sid.as_deref() {
                    Some(sid) => approver_sessions_map().lock().await.contains_key(sid),
                    None => false,
                };
                if is_approver {
                    false
                } else {
                    let has_requester_meta = match resolved_sid.as_deref() {
                        Some(sid) => requester_shows_meta_map().lock().await.contains_key(sid),
                        None => false,
                    };
                    let has_pending_slot = matches!(
                        self.workspaces.read().get(&ws),
                        Some(WorkspaceE2eeSlot::Encrypted(slot)) if slot.pending_pairing.is_some()
                    );
                    attempt_resolved.is_some()
                        || has_requester_meta
                        || has_pending_slot
                        || !self.unlocked_encrypted_workspaces().contains(&ws)
                }
            };

            if is_requester_withdraw {
                let (withdrawn_sid, _status) = self
                    .pair_withdraw_typed(&ws, resolved_sid.as_deref())
                    .await?;
                drop(self.refresh_and_emit_status(&ws).await?);
                self.pending_pairing_workspaces
                    .lock()
                    .await
                    .remove(&withdrawn_sid);
                requester_shows_meta_map()
                    .lock()
                    .await
                    .remove(&withdrawn_sid);
                return encode_s5(
                    "e2eePairApprove",
                    E2eePairApproveResult {
                        ok: true,
                        status: "declined".to_string(),
                    },
                );
            }

            let lookup_id = resolved_sid.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: pairingCode or pairingSessionId is required",
                )
            })?;
            let rt = self.resolve_runtime_for_command(&ws, None).await?;
            let real_request_id = rt
                .read_pairing_request(&lookup_id)
                .await
                .map_err(|e| map_runtime_err(&e))?
                .map(|rec| rec.summary.request_id);
            if let Some(req_id) = real_request_id {
                let _decline_status = self.pair_decline_typed(&ws, &req_id).await?;
                drop(self.refresh_and_emit_status(&ws).await?);
            }
            approver_sessions_map().lock().await.remove(&lookup_id);
            self.pending_pairing_codes.lock().await.remove(&lookup_id);
            self.pending_pairing_workspaces
                .lock()
                .await
                .remove(&lookup_id);
            return encode_s5(
                "e2eePairApprove",
                E2eePairApproveResult {
                    ok: true,
                    status: "declined".to_string(),
                },
            );
        }

        let ws = resolve_approver_pairing_workspace(self, p.workspace_id.as_deref(), session_ref)
            .await?;
        {
            let normalized_input = p.pairing_code.as_deref().map(normalize_pairing_code);
            let stored_code = if normalized_input.is_none()
                && let Some(sid) = session_ref
            {
                self.pending_pairing_codes.lock().await.get(sid).cloned()
            } else {
                None
            };
            let pairing_code = if let Some(code) = normalized_input {
                code
            } else if let Some(stored) = stored_code {
                stored.to_string()
            } else if let Some(sid) = session_ref {
                let candidate = normalize_pairing_code(sid);
                if parse_pairing_string(&candidate).is_ok() {
                    candidate
                } else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid_params: pairingCode is required to approve account pairing (lookupId alone cannot authenticate approval)",
                    ));
                }
            } else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: pairingCode or pairingSessionId is required",
                ));
            };
            let _approved_dev = self.pair_approve_typed(&ws, &pairing_code).await?;
            drop(self.refresh_and_emit_status(&ws).await?);
            if let Some(sid) = session_ref {
                approver_sessions_map().lock().await.remove(sid);
                self.pending_pairing_codes.lock().await.remove(sid);
                self.pending_pairing_workspaces.lock().await.remove(sid);
            }
            encode_s5(
                "e2eePairApprove",
                E2eePairApproveResult {
                    ok: true,
                    status: "approved".to_string(),
                },
            )
        }
    }

    pub(super) async fn s5_e2ee_machine_offer(&self, params: Value) -> PortResult<Value> {
        let p: E2eeMachineOfferParams = decode_s5("e2eeMachineOffer", params)?;
        let ws = WorkspaceId(p.workspace_id.clone());
        let cloud = self.require_cloud_rpc()?;

        match p.operation {
            E2eeMachineOfferOperation::Create => {
                let account_id = self.current_account_id().await?;
                let custody = self.unseal_workspace_custody(&ws).await?;
                let runtime = self
                    .resolve_runtime_for_command(&ws, Some(custody.scope.group_id))
                    .await?;
                let ledger = runtime
                    .inspect_verified_ledger()
                    .await
                    .map_err(|e| map_runtime_err(&e))?;
                let gid = custody.scope.group_id;
                let membership_id = custody.member_id;
                if membership_id == [0u8; 16] {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "active device has no membership in workspace",
                    ));
                }
                let pairing_session_bytes = random_bytes::<16>()?;
                let pairing_session_id = hex::encode(pairing_session_bytes);
                let token_bytes = random_bytes::<32>()?;
                let now_ms = self.clock.now_epoch_ms().as_u64();
                let ttl_ms = match p.ttl_ms {
                    Some(0) => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "invalid_params: e2eeMachineOffer: ttlMs must be positive",
                        ));
                    }
                    Some(v) => v.min(MACHINE_OFFER_TTL_MS),
                    None => DEFAULT_MACHINE_OFFER_TTL_MS,
                };
                let expires_at_ms = now_ms.saturating_add(ttl_ms);
                let default_origin = self
                    .control_backend
                    .profile()
                    .server_origin_typed()?
                    .as_str()
                    .to_string();
                let deployment_url = p
                    .deployment_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&default_origin)
                    .trim_end_matches('/')
                    .to_string();
                let ingress_url = p
                    .ingress_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&deployment_url)
                    .trim_end_matches('/')
                    .to_string();

                let (checkpoint_position, checkpoint_hash) = custody
                    .checkpoint
                    .map(|(head, length)| {
                        let pos = length.saturating_sub(1);
                        if pos == 0 || !pos.is_multiple_of(129) {
                            (0u64, gid)
                        } else {
                            (pos, head)
                        }
                    })
                    .unwrap_or((0u64, gid));

                drop(ledger);
                let seed_bytes = custody.signature_seed();
                let seed = SignatureSeed::from_bytes(*seed_bytes);
                let p384_key = derive_device_p384_key(seed.as_bytes(), &ProtocolProfile::LODY_V1);
                let unsigned = UnsignedRemoteMachineOfferV2 {
                    version: REMOTE_MACHINE_OFFER_V2_VERSION,
                    account_id,
                    workspace_id: p.workspace_id.clone(),
                    genesis_hash: gid,
                    membership_id,
                    approver_device_id: custody.device_id,
                    checkpoint_position,
                    checkpoint_hash,
                    pairing_session_id: pairing_session_bytes,
                    deployment_url,
                    ingress_url,
                    expires_at: expires_at_ms,
                    token: token_bytes,
                    approver_signing_public_key: *p384_key.public_key(),
                };
                let signed_offer =
                    RemoteMachineOfferV2::sign(unsigned, &seed, &ProtocolProfile::LODY_V1)?;

                drop(
                    cloud
                        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingBegin {
                            workspace_id: p.workspace_id.clone(),
                            credential: custody.credential_hex.clone(),
                            offer: Box::new(signed_offer.clone()),
                        })
                        .await?,
                );

                let claim_secret_bytes = Zeroizing::new(random_bytes::<32>()?);
                let claim_secret_hex = Zeroizing::new(hex::encode(*claim_secret_bytes));
                let encoded = RemoteMachineCommandV2 {
                    offer: signed_offer.clone(),
                    claim_secret: Some(*claim_secret_bytes),
                }
                .encode_payload()?;
                let cli_command = format!("lody machine pair --e2ee-offer {encoded}");

                self.pending_machine_offers.lock().await.insert(
                    pairing_session_id.clone(),
                    PendingMachineOfferState {
                        workspace_id: p.workspace_id.clone(),
                        offer: signed_offer,
                        claim_secret: claim_secret_bytes,
                        expires_at: expires_at_ms,
                        lifecycle: MachineOfferLifecycle::Offered,
                    },
                );

                encode_s5(
                    "e2eeMachineOffer",
                    E2eeMachineOfferResult {
                        offer_id: Some(pairing_session_id),
                        cli_command: Some(cli_command),
                        claim_secret: Some(claim_secret_hex.to_string()),
                        expires_at: Some(expires_at_ms),
                        offer: Some(encoded),
                        status: "pending".to_string(),
                        machine_id: None,
                        machine_name: p.label,
                        confirmation_summary: None,
                        machine_location: None,
                        auto_approved: Some(false),
                    },
                )
            }
            E2eeMachineOfferOperation::Poll => {
                let offer_id = p.offer_id.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "offerId is required")
                })?;
                let pending = self
                    .pending_machine_offers
                    .lock()
                    .await
                    .get(&offer_id)
                    .cloned();
                let Some(pending) = pending else {
                    return encode_s5(
                        "e2eeMachineOffer",
                        E2eeMachineOfferResult {
                            offer_id: Some(offer_id),
                            cli_command: None,
                            claim_secret: None,
                            expires_at: None,
                            offer: None,
                            status: "claim_secret_lost".to_string(),
                            machine_id: None,
                            machine_name: None,
                            confirmation_summary: None,
                            machine_location: None,
                            auto_approved: Some(false),
                        },
                    );
                };
                if pending.workspace_id != p.workspace_id {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "machine offer workspaceId mismatch",
                    ));
                }
                let custody = self
                    .unseal_workspace_custody_checked(&ws, None, false)
                    .await?;
                let reply = cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingInspect {
                        workspace_id: p.workspace_id.clone(),
                        credential: custody.credential_hex.clone(),
                        pairing_session_id: offer_id.clone(),
                    })
                    .await?;
                let status_str = reply["status"].as_str().unwrap_or("pending").to_string();
                let machine_id = extract_claimed_machine_id(&reply);
                let machine_name = reply["machineName"].as_str().map(ToOwned::to_owned);
                let machine_location = extract_machine_location(&reply);
                let expires_at = reply["expiresAt"].as_u64().or(Some(pending.expires_at));

                // Strictly read-only: NEVER call `authorizeExisting` or set `autoApproved: true` during poll.
                if status_str == "claimed" {
                    if !verify_machine_claim_mac(
                        &pending.claim_secret,
                        &custody.scope.group_id,
                        &offer_id,
                        &reply,
                    ) {
                        return encode_s5(
                            "e2eeMachineOffer",
                            E2eeMachineOfferResult {
                                offer_id: Some(offer_id),
                                cli_command: None,
                                claim_secret: None,
                                expires_at,
                                offer: None,
                                status: "mac_mismatch".to_string(),
                                machine_id,
                                machine_name,
                                confirmation_summary: None,
                                machine_location,
                                auto_approved: Some(false),
                            },
                        );
                    }
                    let target: LocalE2eePrepareResponseV2 =
                        serde_json::from_value(reply["material"].clone()).map_err(|_| {
                            PortError::new(PortErrorKind::Forbidden, "invalid machine claim")
                        })?;
                    let summary = remote_machine_summary_v2(&pending.offer, &target)?;
                    let mac = reply["claimMac"].as_str().ok_or_else(|| {
                        PortError::new(PortErrorKind::Forbidden, "missing claim MAC")
                    })?;
                    let mut offers = self.pending_machine_offers.lock().await;
                    let current = offers
                        .get_mut(&offer_id)
                        .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "offer closed"))?;
                    if self.clock.now_epoch_ms().as_u64() >= current.expires_at {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "machine claim changed or expired",
                        ));
                    }
                    match &current.lifecycle {
                        MachineOfferLifecycle::Offered => {
                            current.lifecycle = MachineOfferLifecycle::ClaimVerified {
                                displayed_mac: mac.to_owned(),
                                displayed_summary: summary.clone(),
                            };
                        }
                        MachineOfferLifecycle::ClaimVerified {
                            displayed_mac,
                            displayed_summary,
                        }
                        | MachineOfferLifecycle::Admitting {
                            displayed_mac,
                            displayed_summary,
                        } => {
                            if displayed_mac != mac || displayed_summary != &summary {
                                return Err(PortError::new(
                                    PortErrorKind::Conflict,
                                    "machine claim changed or expired",
                                ));
                            }
                        }
                    }
                    return encode_s5(
                        "e2eeMachineOffer",
                        E2eeMachineOfferResult {
                            offer_id: Some(offer_id),
                            cli_command: None,
                            claim_secret: None,
                            expires_at,
                            offer: None,
                            status: "claimed".to_string(),
                            machine_id,
                            machine_name,
                            confirmation_summary: Some(summary),
                            machine_location,
                            auto_approved: Some(false),
                        },
                    );
                }

                if matches!(
                    status_str.as_str(),
                    "expired"
                        | "cancelled"
                        | "canceled"
                        | "conflict"
                        | "admitted"
                        | "ready"
                        | "approved"
                ) {
                    let mut offers = self.pending_machine_offers.lock().await;
                    if offers.get(&offer_id).is_some_and(|entry| {
                        !matches!(entry.lifecycle, MachineOfferLifecycle::Admitting { .. })
                    }) {
                        offers.remove(&offer_id);
                    }
                }
                let final_status = match status_str.as_str() {
                    "admitted" | "ready" | "approved" | "registered" => "registered".to_string(),
                    "canceled" => "cancelled".to_string(),
                    _ => status_str,
                };
                encode_s5(
                    "e2eeMachineOffer",
                    E2eeMachineOfferResult {
                        offer_id: Some(offer_id),
                        cli_command: None,
                        claim_secret: None,
                        expires_at,
                        offer: None,
                        status: final_status,
                        machine_id,
                        machine_name,
                        confirmation_summary: None,
                        machine_location,
                        auto_approved: Some(false),
                    },
                )
            }
            E2eeMachineOfferOperation::Approve => {
                let offer_id = p.offer_id.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "offerId is required")
                })?;
                let pending = {
                    let offers = self.pending_machine_offers.lock().await;
                    let entry = offers.get(&offer_id).ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Conflict,
                            "claim_secret_lost: machine offer claim secret is unavailable",
                        )
                    })?;
                    if entry.workspace_id != p.workspace_id {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "machine offer workspaceId mismatch",
                        ));
                    }
                    if matches!(entry.lifecycle, MachineOfferLifecycle::Admitting { .. }) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "machine offer approval already in progress",
                        ));
                    }
                    entry.clone()
                };
                let mut custody = self.unseal_workspace_custody(&ws).await?;
                let runtime = self
                    .resolve_runtime_for_command(&ws, Some(custody.scope.group_id))
                    .await?;
                let reply = cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingInspect {
                        workspace_id: p.workspace_id.clone(),
                        credential: custody.credential_hex.clone(),
                        pairing_session_id: offer_id.clone(),
                    })
                    .await?;
                let status_str = reply["status"].as_str().unwrap_or("pending");
                if status_str != "claimed" {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!("machine offer cannot be approved in status '{status_str}'"),
                    ));
                }
                let expires_at = reply["expiresAt"].as_u64().or(Some(pending.expires_at));
                let machine_name = reply["machineName"].as_str().map(ToOwned::to_owned);
                let machine_location = extract_machine_location(&reply);
                let inspected_machine_id = extract_claimed_machine_id(&reply);
                let requested_machine_id = p
                    .machine_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if let (Some(inspected), Some(requested)) = (
                    inspected_machine_id.as_deref(),
                    requested_machine_id.as_deref(),
                ) && inspected != requested
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "machineId mismatch against claimed machine offer",
                    ));
                }
                let resolved_machine_id = inspected_machine_id
                    .or(requested_machine_id)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Conflict,
                            "claimed machine offer missing machineId",
                        )
                    })?;
                if !verify_machine_claim_mac(
                    &pending.claim_secret,
                    &custody.scope.group_id,
                    &offer_id,
                    &reply,
                ) {
                    return encode_s5(
                        "e2eeMachineOffer",
                        E2eeMachineOfferResult {
                            offer_id: Some(offer_id),
                            cli_command: None,
                            claim_secret: None,
                            expires_at,
                            offer: None,
                            status: "mac_mismatch".to_string(),
                            machine_id: Some(resolved_machine_id),
                            machine_name,
                            confirmation_summary: None,
                            machine_location,
                            auto_approved: Some(false),
                        },
                    );
                }
                let target: LocalE2eePrepareResponseV2 =
                    serde_json::from_value(reply["material"].clone()).map_err(|_| {
                        PortError::new(PortErrorKind::Forbidden, "invalid machine claim")
                    })?;
                let summary = remote_machine_summary_v2(&pending.offer, &target)?;
                if let Some(ref expected_summary) = p.confirmation_summary
                    && normalize_summary(expected_summary) != normalize_summary(&summary)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "confirmation_summary_mismatch: machine confirmation summary does not match",
                    ));
                }
                {
                    let mut offers = self.pending_machine_offers.lock().await;
                    let current = offers.get_mut(&offer_id).ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Conflict,
                            "claim_secret_lost: machine offer claim secret is unavailable",
                        )
                    })?;
                    let now = self.clock.now_epoch_ms().as_u64();
                    if now >= current.expires_at
                        || expires_at.is_some_and(|t| now >= t)
                        || target.machine_id != resolved_machine_id
                        || p.machine_id.as_deref() != Some(resolved_machine_id.as_str())
                    {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "machine claim changed or expired",
                        ));
                    }
                    let next_lifecycle = match &current.lifecycle {
                        MachineOfferLifecycle::ClaimVerified {
                            displayed_mac,
                            displayed_summary,
                        } => {
                            if Some(displayed_mac.as_str()) != reply["claimMac"].as_str()
                                || displayed_summary != &summary
                            {
                                return Err(PortError::new(
                                    PortErrorKind::Conflict,
                                    "machine claim changed or expired",
                                ));
                            }
                            MachineOfferLifecycle::Admitting {
                                displayed_mac: displayed_mac.clone(),
                                displayed_summary: displayed_summary.clone(),
                            }
                        }
                        MachineOfferLifecycle::Admitting { .. } => {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "machine offer approval already in progress",
                            ));
                        }
                        MachineOfferLifecycle::Offered => {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "machine claim changed or expired",
                            ));
                        }
                    };
                    current.lifecycle = next_lifecycle;
                }

                match Box::pin(self.admit_machine(&ws, &mut custody, &runtime, &offer_id, &target))
                    .await
                {
                    Ok(()) => {
                        self.pending_machine_offers.lock().await.remove(&offer_id);
                    }
                    Err(err) => {
                        let mut offers = self.pending_machine_offers.lock().await;
                        if is_retryable_machine_admit_error(&err) {
                            if let Some(entry) = offers.get_mut(&offer_id)
                                && let MachineOfferLifecycle::Admitting {
                                    displayed_mac,
                                    displayed_summary,
                                } = &entry.lifecycle
                            {
                                entry.lifecycle = MachineOfferLifecycle::ClaimVerified {
                                    displayed_mac: displayed_mac.clone(),
                                    displayed_summary: displayed_summary.clone(),
                                };
                            }
                        } else {
                            offers.remove(&offer_id);
                        }
                        return Err(err);
                    }
                }
                encode_s5(
                    "e2eeMachineOffer",
                    E2eeMachineOfferResult {
                        offer_id: Some(offer_id),
                        cli_command: None,
                        claim_secret: None,
                        expires_at,
                        offer: None,
                        status: "approved".to_string(),
                        machine_id: Some(resolved_machine_id),
                        machine_name,
                        confirmation_summary: Some(summary),
                        machine_location,
                        auto_approved: Some(false),
                    },
                )
            }
            E2eeMachineOfferOperation::Cancel => {
                let offer_id = p.offer_id.ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "offerId is required")
                })?;
                let custody = self
                    .unseal_workspace_custody_checked(&ws, None, false)
                    .await?;
                drop(
                    cloud
                        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingCancel {
                            workspace_id: p.workspace_id.clone(),
                            credential: custody.credential_hex.clone(),
                            pairing_session_id: offer_id.clone(),
                        })
                        .await?,
                );
                let removed = self.pending_machine_offers.lock().await.remove(&offer_id);
                encode_s5(
                    "e2eeMachineOffer",
                    E2eeMachineOfferResult {
                        offer_id: Some(offer_id),
                        cli_command: None,
                        claim_secret: None,
                        expires_at: removed.map(|r| r.expires_at),
                        offer: None,
                        status: "cancelled".to_string(),
                        machine_id: None,
                        machine_name: None,
                        confirmation_summary: None,
                        machine_location: None,
                        auto_approved: Some(false),
                    },
                )
            }
        }
    }

    async fn store_checkpoint_head(
        &self,
        custody: &UnsealedWorkspaceCustody,
    ) -> PortResult<[u8; 32]> {
        let state = self
            .store
            .load(&custody.scope)
            .await
            .map_err(|_| invalid_machine_admission())?
            .ok_or_else(invalid_machine_admission)?;
        LedgerCheckpointPayload::decode(&state.ledger_checkpoint_cbor)
            .map(|c| c.head)
            .map_err(|_| invalid_machine_admission())
    }

    async fn admit_machine(
        &self,
        ws: &WorkspaceId,
        custody: &mut UnsealedWorkspaceCustody,
        runtime: &Arc<E2eeRuntime>,
        session: &str,
        target: &LocalE2eePrepareResponseV2,
    ) -> PortResult<()> {
        let gid = custody.scope.group_id;
        let membership = custody.member_id;
        if membership == [0u8; 16] {
            return Err(invalid_machine_admission());
        }
        let profile = ProtocolProfile::LODY_V1;
        let (proof, digest) = decode_and_verify_device_evidence(&target.possession_evidence)
            .map_err(|_| invalid_machine_admission())?;
        let keys = &proof.key_bundle;
        if proof.kind != AdmissionDeviceKind::Machine
            || proof.genesis != gid
            || proof.target_membership_id != membership
            || proof.machine_id.as_ref() != Some(&target.machine_id)
            || keys.device_id(&profile) != target.device_id
            || hex::encode(target.pairing_session_id) != session
        {
            return Err(invalid_machine_admission());
        }
        target.verify_binding_signature(gid, &keys.signing_public_key)?;
        let bundle = KeyBundle::from_parts(
            &keys.control_public_key,
            &keys.signing_public_key,
            &keys.encryption_public_key,
            &keys.transport_public_key,
        )
        .map_err(|_| invalid_machine_admission())?;
        let cloud = self.require_cloud_rpc()?;
        let snapshot = runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        custody.refresh_from_store(self.store.as_ref()).await?;
        let device_admitted = |view: &LedgerStateSnapshot| {
            view.genesis == gid
                && view.devices.get(&target.device_id).is_some_and(|d| {
                    d.kind == DeviceKind::Machine
                        && d.membership_id == membership
                        && d.machine_id.as_ref() == Some(&target.machine_id)
                        && d.key_bundle == bundle
                })
        };
        let active = |view: &LedgerStateSnapshot| !view.rotation_required && device_admitted(view);
        if snapshot.devices.contains_key(&target.device_id) {
            if !active(&snapshot) {
                return Err(invalid_machine_admission());
            }
            let result = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingAuthorizeExisting {
                    workspace_id: ws.0.clone(),
                    credential: custody.credential_hex.clone(),
                    pairing_session_id: session.to_string(),
                })
                .await?;
            if !matches!(result["status"].as_str(), Some("admitted" | "ready")) {
                return Err(invalid_machine_admission());
            }
        } else {
            let replaces = snapshot
                .devices
                .iter()
                .filter(|(did, d)| {
                    *did != &target.device_id
                        && d.kind == DeviceKind::Machine
                        && d.membership_id == membership
                        && d.machine_id.as_ref() == Some(&target.machine_id)
                })
                .map(|(did, _)| *did)
                .next();
            let op = Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: bundle.clone(),
                possession_digest: digest,
                machine_id: Some(target.machine_id.clone()),
                replaces,
            };
            let head = custody
                .checkpoint
                .map(|(h, _)| h)
                .ok_or_else(invalid_machine_admission)?;
            let signature_seed = custody.signature_seed();
            let (record, hash) = sign_ordinary_record_with_rng(
                &signature_seed,
                &custody.device_id,
                &head,
                &op,
                &mut OsCryptoRng,
                &profile,
            )
            .map_err(|_| invalid_machine_admission())?;
            let result = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                    workspace_id: ws.0.clone(),
                    request_id: hex::encode(hash),
                    record_hex: hex::encode(record),
                    credential_hash: Some(hex::encode(target.credential_hash)),
                    machine_pairing_session_id: Some(session.to_string()),
                    evidence_hex: Some(hex::encode(&target.possession_evidence)),
                })
                .await?;
            if result["status"] != "committed" || result["recordHash"] != hex::encode(hash) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "machine admission unconfirmed",
                ));
            }
            let confirmed = runtime
                .sync_ledger()
                .await
                .map_err(|e| map_runtime_err(&e))?;
            if !device_admitted(&confirmed) || self.store_checkpoint_head(custody).await? != hash {
                return Err(invalid_machine_admission());
            }
            if replaces.is_some() || confirmed.rotation_required {
                let _rotated_epoch = Box::pin(runtime.rotate_epoch(RotationKind::PublishEpoch))
                    .await
                    .map_err(|e| map_runtime_err(&e))?;
            }
        }
        let view = runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        custody.refresh_from_store(self.store.as_ref()).await?;
        if !active(&view) {
            return Err(invalid_machine_admission());
        }
        let epoch_key = custody
            .open_installed_epoch(view.epoch, &view.epoch_commitment)?
            .ok_or_else(invalid_machine_admission)?;
        let ctx = EpochEnvelopeContext {
            genesis: gid,
            epoch: view.epoch,
            sender_device_id: custody.device_id,
            recipient_device_id: target.device_id,
        };
        let signature_seed = custody.signature_seed();
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &profile,
            &signature_seed,
            &keys.encryption_public_key,
            &epoch_key,
            Some(&view.epoch_commitment),
            &mut OsCryptoRng,
        )
        .map_err(|_| invalid_machine_admission())?;
        let frame_hex = hex::encode(frame);
        let mut id_hasher = Sha256::new();
        id_hasher.update(b"lody-e2ee/machine-mailbox-id/v1\0");
        id_hasher.update(session.as_bytes());
        id_hasher.update(b"\0");
        id_hasher.update(target.device_id);
        id_hasher.update(view.epoch.to_be_bytes());
        let mailbox_id = hex::encode(&id_hasher.finalize()[..16]);
        let receipt = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                id: mailbox_id,
                frame_hex: frame_hex.clone(),
                include_receipt: true,
            })
            .await?;
        if receipt["frameHex"] != frame_hex {
            return Err(invalid_machine_admission());
        }
        Ok(())
    }
}

fn invalid_machine_admission() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "unverified machine admission")
}

fn is_retryable_machine_admit_error(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

fn normalize_summary(summary: &str) -> String {
    summary
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

fn extract_machine_location(reply: &Value) -> Option<String> {
    reply
        .get("approximateLocation")
        .or_else(|| reply.get("machineLocation"))
        .or_else(|| reply.get("location"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_claimed_machine_id(reply: &Value) -> Option<String> {
    reply
        .get("machineId")
        .and_then(Value::as_str)
        .or_else(|| {
            reply
                .get("material")
                .and_then(|m| m.get("machineId"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn verify_machine_claim_mac(
    claim_secret: &[u8; 32],
    genesis_hash: &GroupId,
    offer_id: &str,
    reply: &Value,
) -> bool {
    let Some(claim_mac_hex) = reply.get("claimMac").and_then(Value::as_str) else {
        return false;
    };
    let Ok(mac_vec) = hex::decode(claim_mac_hex) else {
        return false;
    };
    let Ok(claim_mac) = <[u8; 32]>::try_from(mac_vec.as_slice()) else {
        return false;
    };
    let Ok(psid_vec) = hex::decode(offer_id) else {
        return false;
    };
    let Ok(pairing_session_id) = <[u8; 16]>::try_from(psid_vec.as_slice()) else {
        return false;
    };
    let Some(mat_val) = reply.get("material").filter(|v| !v.is_null()) else {
        return false;
    };
    let Ok(material) = serde_json::from_value::<LocalE2eePrepareResponseV2>(mat_val.clone()) else {
        return false;
    };
    verify_remote_machine_claim_mac_v1(
        claim_secret,
        &pairing_session_id,
        genesis_hash,
        &material,
        &claim_mac,
    )
    .unwrap_or(false)
}

fn verify_approver_request_summary(
    keys: &PairingKeys,
    summary: &AccountPairingRequestRecord,
) -> PortResult<Option<String>> {
    let req_bytes = hex::decode(&summary.request_hex)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "invalid pairing requestHex"))?;
    let req_tag = hex::decode(&summary.request_tag_hex)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "invalid pairing requestTagHex"))?;
    let (req, _) =
        verify_pairing_request_bytes_and_tag(keys, &req_bytes, &req_tag).map_err(|_| {
            PortError::new(
                PortErrorKind::Forbidden,
                "pairing request authentication tag mismatch",
            )
        })?;
    Ok(req
        .rows
        .first()
        .and_then(|row| decode_device_evidence_key_bundle(&row.possession_evidence).ok())
        .map(|kb| format_safety_number_from_bytes(&kb.device_id(&ProtocolProfile::LODY_V1))))
}

fn poll_status_reply(
    pairing_session_id: String,
    status: &str,
    unfinished_workspace_ids: Option<Vec<String>>,
) -> PortResult<Value> {
    encode_s5(
        "e2eePairPoll",
        E2eePairPollResult {
            pairing_session_id,
            status: status.to_string(),
            safety_number: None,
            device_label: None,
            completed_workspace_id: None,
            unfinished_workspace_ids,
            error_code: None,
        },
    )
}

async fn clear_requester_shows_state(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    pairing_session_id: &str,
) {
    engine
        .pending_pairing_workspaces
        .lock()
        .await
        .remove(pairing_session_id);
    requester_shows_meta_map()
        .lock()
        .await
        .remove(pairing_session_id);
    let mut guard = engine.workspaces.write();
    if let Some(WorkspaceE2eeSlot::Encrypted(slot)) = guard.get_mut(ws) {
        slot.pending_pairing = None;
    }
}

fn normalize_pairing_code(raw: &str) -> String {
    let trimmed = raw.trim();
    for prefix in ["lody://pair/", "LODY://PAIR/", "lody://e2ee/pair?"] {
        if trimmed.len() >= prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
            if prefix.ends_with('?') {
                for part in trimmed[prefix.len()..].split('&') {
                    if let Some(code) = part.strip_prefix("code=") {
                        return code.trim().to_string();
                    }
                }
            } else {
                return trimmed[prefix.len()..].trim().to_string();
            }
        }
    }
    trimmed.to_string()
}

fn parse_hex_16(raw: &str) -> Option<[u8; 16]> {
    let trimmed = raw.trim();
    if trimmed.len() != 32 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    hex::decode(trimmed)
        .ok()
        .and_then(|bytes| <[u8; 16]>::try_from(bytes.as_slice()).ok())
}

fn member_id_from_members_list(item: &Value, account_id: Option<&str>) -> Option<[u8; 16]> {
    let acct = account_id.map(str::trim).filter(|s| !s.is_empty())?;
    let members = item.get("members")?.as_array()?;
    for member in members {
        let matches_user = member.get("userId").and_then(Value::as_str) == Some(acct)
            || member
                .get("user")
                .and_then(|u| u.get("id"))
                .and_then(Value::as_str)
                == Some(acct);
        if !matches_user {
            continue;
        }
        if let Some(mid) = member
            .get("membershipId")
            .and_then(Value::as_str)
            .or_else(|| member.get("id").and_then(Value::as_str))
            .and_then(parse_hex_16)
        {
            return Some(mid);
        }
    }
    None
}

async fn resolve_member_id_from_ledger(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    workspace_id: &str,
    gid: GroupId,
    account_id: Option<&str>,
) -> Option<[u8; 16]> {
    let (_recs, view) = fetch_and_verify_ledger_from_cloud(engine, cloud, workspace_id, gid)
        .await
        .ok()?;
    let snap = view.inspect_state();
    let acct = account_id.map(str::trim).filter(|s| !s.is_empty())?;
    let expected_uid = LoroE2eeRuntimeEngine::account_user_id_bytes(acct);
    snap.members
        .iter()
        .find(|(_mid, m)| {
            super::account_id_from_ledger_user_id(&m.user_id).as_deref() == Some(acct)
                || m.user_id == expected_uid
        })
        .map(|(mid, _)| *mid)
}

async fn resolve_requester_pairing_context(
    engine: &LoroE2eeRuntimeEngine,
    requested_ws: Option<&str>,
) -> PortResult<(WorkspaceId, [u8; 32], Option<[u8; 16]>)> {
    if let Some(ws_id) = requested_ws {
        let ws = WorkspaceId(ws_id.to_string());
        if let Some(gid) = engine.group_id_from_pin_or_payload(&ws, &json!({}))?
            && let Ok(rt) = engine.resolve_runtime_for_command(&ws, Some(gid)).await
            && let Some(member_id) = rt.member_id().await
        {
            return Ok((ws, gid, Some(member_id)));
        }
    }

    let account_id = engine.current_account_id().await.ok();
    let cloud = engine.require_cloud_rpc()?;
    if let Ok(list_val) = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersWorkspaces)
        .await
    {
        let items = list_val
            .as_array()
            .or_else(|| list_val.get("workspaces").and_then(Value::as_array))
            .cloned()
            .unwrap_or_default();
        for item in &items {
            let Some(ws_id) = item["id"].as_str().or_else(|| item["workspaceId"].as_str()) else {
                continue;
            };
            if requested_ws.is_some_and(|wanted| wanted != ws_id) {
                continue;
            }
            if let Some(mode) = item["contentMode"].as_str()
                && mode != "e2ee"
            {
                continue;
            }
            let Some(genesis_hex) = item["genesisHash"].as_str() else {
                continue;
            };
            if let Ok(gid) = decode_hex_32(genesis_hex, "genesisHash") {
                let member_id = match member_id_from_members_list(item, account_id.as_deref())
                    .or_else(|| item["membershipId"].as_str().and_then(parse_hex_16))
                {
                    Some(mid) => Some(mid),
                    None => {
                        resolve_member_id_from_ledger(
                            engine,
                            &cloud,
                            ws_id,
                            gid,
                            account_id.as_deref(),
                        )
                        .await
                    }
                };
                return Ok((WorkspaceId(ws_id.to_string()), gid, member_id));
            }
        }
    }

    if let Some(ws_id) = requested_ws {
        let ws = WorkspaceId(ws_id.to_string());
        if let Ok(desc) = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesDescribe {
                workspace_id: ws_id.to_string(),
            })
            .await
            && let Some(genesis_hex) = desc["genesisHash"].as_str()
            && let Ok(gid) = decode_hex_32(genesis_hex, "genesisHash")
        {
            let member_id = match member_id_from_members_list(&desc, account_id.as_deref())
                .or_else(|| desc["membershipId"].as_str().and_then(parse_hex_16))
            {
                Some(mid) => Some(mid),
                None => {
                    resolve_member_id_from_ledger(engine, &cloud, ws_id, gid, account_id.as_deref())
                        .await
                }
            };
            return Ok((ws, gid, member_id));
        }
    }

    Err(PortError::new(
        PortErrorKind::NotFound,
        "no eligible E2EE workspace found on account for requester pairing",
    ))
}

async fn resolve_approver_pairing_workspace(
    engine: &LoroE2eeRuntimeEngine,
    requested_ws: Option<&str>,
    session_ref: Option<&str>,
) -> PortResult<WorkspaceId> {
    if let Some(ws_id) = requested_ws {
        return Ok(WorkspaceId(ws_id.to_string()));
    }
    if let Some(sid) = session_ref
        && let Some(ws) = engine
            .pending_pairing_workspaces
            .lock()
            .await
            .get(sid)
            .cloned()
    {
        return Ok(ws);
    }
    if let Some(ws) = engine.unlocked_encrypted_workspaces().into_iter().next() {
        return Ok(ws);
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "invalid_params: workspaceId is required for approver",
    ))
}
