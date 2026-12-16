use super::custody::ActiveDeviceMaterial;
use super::lifecycle::{
    decode_hex_16, decode_hex_32, map_runtime_err, optional_str, parse_key_bundle,
    parse_optional_membership_id, parse_user_id_or_default, require_str,
};
use super::pins::VerifiedPinProof;
use super::projection::format_safety_number_from_bytes;
use super::{
    DEFAULT_OFFER_TTL_MS, DEFAULT_PAIRING_TTL_MS, LoroE2eeRuntimeEngine, WorkspaceE2eeSlot,
};
use crate::e2ee::{E2EE_REASON_PAIRING, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::port::E2eeState;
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
use loro_e2ee::loro_e2ee_core::GroupId;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::pq_sig::{SignatureSeed, derive_device_p384_key};
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{MembershipId, RequestId};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle, Operation, sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, MemberOfferMode, decode_and_verify_device_evidence,
};
use loro_e2ee::{LedgerCheckpointPayload, PendingPairingSession, RotationKind, RuntimeError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use zeroize::Zeroizing;

#[derive(Clone)]
pub(super) struct PendingPairingEntry {
    pub(super) session: PendingPairingSession,
    pub(super) member_id: MembershipId,
    pub(super) genesis: GroupId,
}

impl LoroE2eeRuntimeEngine {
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

        let session = rt
            .initiate_pairing(account, device_name, member_id, ttl_ms)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;

        let response = json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(gid),
            "channelId": session.channel_id.clone(),
            "lookupId": session.channel_id.clone(),
            "pairingCode": session.pairing_code.clone(),
            "formattedCode": session.formatted_code.clone(),
            "deviceId": hex::encode(session.device_id),
            "keyBundle": {
                "controlPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.control_public_key()),
                "signingPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.signing_public_key()),
                "encryptionPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.encryption_public_key()),
                "transportPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.transport_public_key()),
            },
        });

        self.with_encrypted_slot_mut(workspace_id, |slot| {
            slot.pending_pairing = Some(PendingPairingEntry {
                session,
                member_id,
                genesis: gid,
            });
        })?;
        if let Some(sink) = self.sinks.read().v1.clone() {
            sink(E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: format!(
                    "{E2EE_REASON_PAIRING}{}",
                    response["channelId"].as_str().unwrap_or("")
                ),
            });
        }
        let state = self.refresh_and_emit_status(workspace_id).await?;
        let mut out = response;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("state".to_string(), state);
        }
        Ok(out)
    }

    pub(super) async fn handle_pair_approve(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pairing_code = require_str(payload, "pairingCode")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let approved_dev = rt
            .approve_pairing(pairing_code)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "approvedDeviceId": hex::encode(approved_dev),
            "state": state,
        }))
    }

    pub(super) async fn handle_pair_complete(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pending = self
            .slots
            .write()
            .get_mut(workspace_id)
            .and_then(|slot| match slot {
                WorkspaceE2eeSlot::Encrypted(s) => s.pending_pairing.take(),
                _ => None,
            })
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no pending pairing session; call pair_initiate first",
                )
            })?;

        let user_id = parse_user_id_or_default(payload)?;
        let member_id = if let Some(raw) = optional_str(payload, "memberId") {
            decode_hex_16(raw, "memberId")?
        } else {
            pending.member_id
        };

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
                self.mark_workspace_unlocked(workspace_id, true).await;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                let device_id = rt.device_id().await.map(hex::encode);
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "genesisHash": genesis_hash,
                    "deviceId": device_id,
                    "memberId": hex::encode(member_id),
                    "epoch": snap.epoch,
                    "state": state,
                }))
            }
            Err(err) => {
                if !matches!(err, RuntimeError::PendingWipe { .. }) {
                    let mut slots = self.slots.write();
                    if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id) {
                        s.pending_pairing = Some(pending);
                    }
                }
                Err(self.finish_runtime_err(workspace_id, err).await)
            }
        }
    }

    /// Lists open pending account-pairing requests awaiting approval (`pair_list_pending`).
    pub(super) async fn handle_pair_list_pending(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let pending = rt
            .list_pending_pairings()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "pending": pending,
            "state": state,
        }))
    }

    /// Withdraws an initiator's open pairing request on timeout/close (`pair_withdraw`).
    pub(super) async fn handle_pair_withdraw(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let explicit_lookup = optional_str(payload, "lookupId")
            .or_else(|| optional_str(payload, "channelId"))
            .map(ToOwned::to_owned);
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        let (lookup_id, reply) = if let Some(id) = explicit_lookup {
            let reply = rt
                .withdraw_pairing_by_lookup_id(&id)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            let mut slots = self.slots.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id)
                && s.pending_pairing
                    .as_ref()
                    .is_some_and(|p| p.session.channel_id == id)
            {
                s.pending_pairing = None;
            }
            (id, reply)
        } else {
            let pending = {
                let slots = self.slots.read();
                slots.get(workspace_id).and_then(|slot| match slot {
                    WorkspaceE2eeSlot::Encrypted(s) => {
                        s.pending_pairing.as_ref().map(|p| p.session.clone())
                    }
                    _ => None,
                })
            }
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "pair_withdraw requires payload.lookupId/channelId or an active pending pairing session",
                )
            })?;
            let id = pending.channel_id.clone();
            let reply = rt
                .withdraw_pairing(&pending)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            let mut slots = self.slots.write();
            if let Some(WorkspaceE2eeSlot::Encrypted(s)) = slots.get_mut(workspace_id) {
                s.pending_pairing = None;
            }
            (id, reply)
        };

        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "lookupId": lookup_id,
            "status": reply.status,
            "state": state,
        }))
    }

    /// Declines a pending account-pairing request on the approving device (`pair_decline`).
    pub(super) async fn handle_pair_decline(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let request_id = require_str(payload, "requestId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let reply = rt
            .decline_pairing(request_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "requestId": request_id,
            "status": reply.status,
            "state": state,
        }))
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
            let mut buf = [0u8; 32];
            getrandom::fill(&mut buf)
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}")))?;
            buf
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

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let (body, sig) = rt
            .create_member_offer(mode, token, expires_at)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let body_bytes = body
            .encode()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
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

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let rec_hash = rt
            .admit_member(
                membership_id,
                user_id,
                request_id,
                key_bundle,
                &evidence_cbor,
                expires_at,
            )
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "membershipId": hex::encode(membership_id),
            "userId": hex::encode(user_id),
            "recordHash": hex::encode(rec_hash),
            "state": state,
        }))
    }
}

// --- Machine Admission ---
fn invalid() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "unverified machine admission")
}

impl LoroE2eeRuntimeEngine {
    async fn machine_checkpoint(&self, owner: &ActiveDeviceMaterial) -> PortResult<[u8; 32]> {
        let state = self
            .store
            .load(owner.scope())
            .await
            .map_err(|_| invalid())?
            .ok_or_else(invalid)?;
        LedgerCheckpointPayload::decode(&state.ledger_checkpoint_cbor)
            .map(|c| c.head)
            .map_err(|_| invalid())
    }

    pub(super) async fn admit_machine(
        &self,
        ws: &WorkspaceId,
        owner: &ActiveDeviceMaterial,
        session: &str,
        target: &LocalE2eePrepareResponseV2,
    ) -> PortResult<()> {
        let gid = owner.scope().group_id;
        let membership = owner.membership_id.ok_or_else(invalid)?;
        let profile = ProtocolProfile::LODY_V1;
        let (proof, digest) = decode_and_verify_device_evidence(&target.possession_evidence)
            .map_err(|_| invalid())?;
        let keys = &proof.key_bundle;
        if proof.kind != AdmissionDeviceKind::Machine
            || proof.genesis != gid
            || proof.target_membership_id != membership
            || proof.machine_id.as_ref() != Some(&target.machine_id)
            || keys.device_id(&profile) != target.device_id
            || hex::encode(target.pairing_session_id) != session
        {
            return Err(invalid());
        }
        target.verify_binding_signature(gid, &keys.signing_public_key)?;
        let bundle = KeyBundle::from_parts(
            &keys.control_public_key,
            &keys.signing_public_key,
            &keys.encryption_public_key,
            &keys.transport_public_key,
        )
        .map_err(|_| invalid())?;
        let cloud = self.require_cloud_rpc()?;
        let snapshot = owner
            .runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        let device_admitted =
            |view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerStateSnapshot| {
                view.genesis == gid
                    && view.devices.get(&target.device_id).is_some_and(|d| {
                        d.kind == DeviceKind::Machine
                            && d.membership_id == membership
                            && d.machine_id.as_ref() == Some(&target.machine_id)
                            && d.key_bundle == bundle
                    })
            };
        let active = |view: &loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerStateSnapshot| {
            !view.rotation_required && device_admitted(view)
        };
        if snapshot.devices.contains_key(&target.device_id) {
            if !active(&snapshot) {
                return Err(invalid());
            }
            let result = cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingAuthorizeExisting {
                    workspace_id: ws.0.clone(),
                    credential: owner.credential_hex().clone(),
                    pairing_session_id: session.to_string(),
                })
                .await?;
            if !matches!(result["status"].as_str(), Some("admitted" | "ready")) {
                return Err(invalid());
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
            let head = self.machine_checkpoint(owner).await?;
            let (record, hash) = sign_ordinary_record_with_rng(
                &owner.signature_seed,
                &owner.device_id,
                &head,
                &op,
                &mut OsCryptoRng,
                &profile,
            )
            .map_err(|_| invalid())?;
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
            let confirmed = owner
                .runtime
                .sync_ledger()
                .await
                .map_err(|e| map_runtime_err(&e))?;
            if !device_admitted(&confirmed) || self.machine_checkpoint(owner).await? != hash {
                return Err(invalid());
            }
            if replaces.is_some() || confirmed.rotation_required {
                let _rotated_epoch =
                    Box::pin(owner.runtime.rotate_epoch(RotationKind::PublishEpoch))
                        .await
                        .map_err(|e| map_runtime_err(&e))?;
            }
        }
        let view = owner
            .runtime
            .sync_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        if !active(&view) {
            return Err(invalid());
        }
        let key = match owner
            .custody
            .open_installed_epoch(view.epoch, Some(view.epoch_commitment))
        {
            Ok(k) => k,
            Err(err) if err.kind == PortErrorKind::NotFound => self
                .unseal_workspace_custody(ws, None)
                .await?
                .open_installed_epoch(view.epoch, Some(view.epoch_commitment))?,
            Err(err) => return Err(err),
        };
        let ctx = EpochEnvelopeContext {
            genesis: gid,
            epoch: view.epoch,
            sender_device_id: owner.device_id,
            recipient_device_id: target.device_id,
        };
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &profile,
            &owner.signature_seed,
            &keys.encryption_public_key,
            &key,
            Some(&view.epoch_commitment),
            &mut OsCryptoRng,
        )
        .map_err(|_| invalid())?;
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
                credential: owner.credential_hex().clone(),
                id: mailbox_id,
                frame_hex: frame_hex.clone(),
                include_receipt: true,
            })
            .await?;
        if receipt["frameHex"] != frame_hex {
            return Err(invalid());
        }
        Ok(())
    }
}

// --- S5 Account Pairing & Machine Offers ---
const DEFAULT_MACHINE_OFFER_TTL_MS: u64 = 10 * 60 * 1_000;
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

#[derive(Clone)]
pub(crate) struct StoredLinkSecret {
    pub(crate) link_secret: Zeroizing<String>,
    pub(crate) genesis_hash: String,
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn s5_e2ee_auto_pair(&self, params: Value) -> PortResult<Value> {
        let p: E2eeAutoPairParams = crate::util::decode_params("e2eeAutoPair", params)?;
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
                let id = format!(
                    "autopair-{}",
                    hex::encode(crate::util::random_bytes::<12>()?)
                );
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
                self.pending
                    .write()
                    .auto_pairs
                    .insert(rec.id.clone(), rec.clone());
                if let Some(sink) = self.sinks.read().runtime_event.clone() {
                    sink(E2eeStateEvent {
                        workspace_id: ws,
                        state: E2eeWorkspaceStateKind::AwaitingApproval,
                        genesis_hash: Some(rec.genesis_hash.clone()),
                        epoch: None,
                        device_id: None,
                        safety_number: None,
                        reason: Some("pairing_required".to_string()),
                        requires_recovery: None,
                    });
                }
                crate::util::encode_result(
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
                    .pending
                    .read()
                    .auto_pairs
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
                crate::util::encode_result(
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
                        if let Some(rec) = self.pending.write().auto_pairs.get_mut(&id) {
                            rec.state = st;
                        }
                        return crate::util::encode_result(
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
                    .pending
                    .read()
                    .auto_pairs
                    .get(&id)
                    .map(|r| r.state)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "autoPair record not found")
                    })?;
                crate::util::encode_result(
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
                if let Some(rpc) = cloud {
                    drop(
                        rpc.call_e2ee_endpoint(
                            E2eeConvexEndpoint::E2eeAutomaticPairingExchangeRespond {
                                workspace_id: p.workspace_id.clone(),
                                id: id.clone(),
                                terminal,
                            },
                        )
                        .await?,
                    );
                }
                if let Some(rec) = self.pending.write().auto_pairs.get_mut(&id) {
                    rec.state = terminal;
                }
                crate::util::encode_result(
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
        let p: E2eePairStartParams = crate::util::decode_params("e2eePairStart", params)?;
        match p.mode {
            E2eePairStartMode::Requester => {
                let (ws, gid, member_id_opt) =
                    resolve_requester_pairing_context(self, p.workspace_id.as_deref()).await?;
                let account = self
                    .current_account_id()
                    .await
                    .unwrap_or_else(|_| "account@lody".to_string());
                let mut init_payload = json!({
                    "account": account,
                    "deviceName": p.device_label.unwrap_or_else(|| "lody-mobile".to_string()),
                    "genesisHash": hex::encode(gid),
                });
                if let Some(member_id) = member_id_opt {
                    init_payload["memberId"] = json!(hex::encode(member_id));
                }
                let res = self.handle_pair_initiate(&ws, &init_payload).await?;
                let pairing_session_id = res["channelId"].as_str().unwrap_or("").to_string();
                let pairing_code = res["pairingCode"].as_str().map(ToOwned::to_owned);
                let safety_number = if pairing_session_id.is_empty() {
                    None
                } else {
                    Some(pairing_safety_number(&pairing_session_id))
                };
                if !pairing_session_id.is_empty() {
                    self.pending
                        .write()
                        .pairing_workspaces
                        .insert(pairing_session_id.clone(), ws);
                }
                let qr_payload = pairing_code.as_deref().map(|code| {
                    let compact = code.replace(['-', ' '], "");
                    format!("lody://pair/{compact}")
                });
                crate::util::encode_result(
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
                let raw_code = p.pairing_code.or(p.attempt_id).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid_params: e2eePairStart approver requires pairingCode or attemptId",
                    )
                })?;
                let normalized_code = normalize_pairing_code(&raw_code);
                let ws = resolve_approver_pairing_workspace(self, p.workspace_id.as_deref(), None)
                    .await?;
                let rt = self.resolve_runtime_for_command(&ws, None).await?;
                let summary = rt
                    .read_pairing_request(&normalized_code)
                    .await
                    .map_err(|e| map_runtime_err(&e))?
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "pairing request not found")
                    })?;
                let secret = loro_e2ee::loro_e2ee_core::protocol::pairing::parse_pairing_string(
                    &normalized_code,
                )
                .map_err(|_| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid pairingCode format or checksum",
                    )
                })?;
                let keys = loro_e2ee::loro_e2ee_core::protocol::pairing::derive_pairing_keys(
                    secret.as_bytes(),
                );
                let req_bytes = hex::decode(&summary.request_hex).map_err(|_| {
                    PortError::new(PortErrorKind::Forbidden, "invalid pairing requestHex")
                })?;
                let req_tag = hex::decode(&summary.request_tag_hex).map_err(|_| {
                    PortError::new(PortErrorKind::Forbidden, "invalid pairing requestTagHex")
                })?;
                drop(
                    loro_e2ee::loro_e2ee_core::protocol::pairing::verify_pairing_request_bytes_and_tag(
                        &keys, &req_bytes, &req_tag,
                    )
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::Forbidden,
                            "pairing request authentication tag mismatch",
                        )
                    })?,
                );
                self.pending.write().pairing_codes.insert(
                    summary.lookup_id.clone(),
                    Zeroizing::new(normalized_code.clone()),
                );
                self.pending
                    .write()
                    .pairing_workspaces
                    .insert(summary.lookup_id.clone(), ws);
                let safety = pairing_safety_number(&summary.lookup_id);
                crate::util::encode_result(
                    "e2eePairStart",
                    E2eePairStartResult {
                        pairing_session_id: summary.lookup_id,
                        status: "pending".to_string(),
                        pairing_code: Some(normalized_code),
                        qr_payload: None,
                        safety_number: Some(safety),
                        device_label: Some(summary.summary.device_name),
                    },
                )
            }
        }
    }

    pub(super) async fn s5_e2ee_pair_poll(&self, params: Value) -> PortResult<Value> {
        let p: E2eePairPollParams = crate::util::decode_params("e2eePairPoll", params)?;
        let ws = match p.workspace_id.as_deref() {
            Some(ws_id) => WorkspaceId(ws_id.to_string()),
            None => self
                .pending
                .read()
                .pairing_workspaces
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
        match self.handle_pair_complete(&ws, &json!({})).await {
            Ok(_done) => {
                self.pending
                    .write()
                    .pairing_workspaces
                    .remove(&p.pairing_session_id);
                let safety = if p.pairing_session_id.is_empty() {
                    None
                } else {
                    Some(pairing_safety_number(&p.pairing_session_id))
                };
                crate::util::encode_result(
                    "e2eePairPoll",
                    E2eePairPollResult {
                        pairing_session_id: p.pairing_session_id,
                        status: "approved".to_string(),
                        safety_number: safety,
                        device_label: None,
                        completed_workspace_id: Some(ws_id),
                        unfinished_workspace_ids: None,
                        error_code: None,
                    },
                )
            }
            Err(err) if matches!(err.kind, PortErrorKind::NotFound | PortErrorKind::Conflict) => {
                crate::util::encode_result(
                    "e2eePairPoll",
                    E2eePairPollResult {
                        pairing_session_id: p.pairing_session_id,
                        status: "pending".to_string(),
                        safety_number: None,
                        device_label: None,
                        completed_workspace_id: None,
                        unfinished_workspace_ids: Some(vec![ws_id]),
                        error_code: None,
                    },
                )
            }
            Err(err) => crate::util::encode_result(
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
        crate::util::encode_result(
            "e2eePairListPending",
            E2eePairListPendingResult { requests },
        )
    }

    pub(super) async fn s5_e2ee_pair_approve(&self, params: Value) -> PortResult<Value> {
        let p: E2eePairApproveParams = crate::util::decode_params("e2eePairApprove", params)?;
        if let Some(auto_id) = p.auto_pair_id {
            let term = if p.approve {
                E2eeAutoPairState::Approved
            } else {
                E2eeAutoPairState::Declined
            };
            drop(
                self.s5_e2ee_auto_pair(json!({
                    "operation": "respond",
                    "id": auto_id,
                    "workspaceId": p.workspace_id,
                    "terminal": term,
                }))
                .await?,
            );
            return crate::util::encode_result(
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

        let session_ref = p.pairing_session_id.as_deref().or(p.attempt_id.as_deref());
        let ws = resolve_approver_pairing_workspace(self, p.workspace_id.as_deref(), session_ref)
            .await?;
        if p.approve {
            let normalized_input = p.pairing_code.as_deref().map(normalize_pairing_code);
            let stored_code = if normalized_input.is_none()
                && let Some(sid) = session_ref
            {
                self.pending.write().pairing_codes.get(sid).cloned()
            } else {
                None
            };
            let pairing_code = if let Some(code) = normalized_input {
                code
            } else if let Some(stored) = stored_code {
                stored.to_string()
            } else if let Some(sid) = session_ref {
                let candidate = normalize_pairing_code(sid);
                if loro_e2ee::loro_e2ee_core::protocol::pairing::parse_pairing_string(&candidate)
                    .is_ok()
                {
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
            drop(
                self.handle_pair_approve(&ws, &json!({ "pairingCode": pairing_code }))
                    .await?,
            );
            if let Some(sid) = session_ref {
                self.pending.write().pairing_codes.remove(sid);
                self.pending.write().pairing_workspaces.remove(sid);
            }
            crate::util::encode_result(
                "e2eePairApprove",
                E2eePairApproveResult {
                    ok: true,
                    status: "approved".to_string(),
                },
            )
        } else {
            let request_id = if let Some(sid) = session_ref {
                sid.to_string()
            } else if let Some(ref raw_code) = p.pairing_code {
                let normalized = normalize_pairing_code(raw_code);
                let secret =
                    loro_e2ee::loro_e2ee_core::protocol::pairing::parse_pairing_string(&normalized)
                        .map_err(|_| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                "invalid pairingCode for decline",
                            )
                        })?;
                let keys = loro_e2ee::loro_e2ee_core::protocol::pairing::derive_pairing_keys(
                    secret.as_bytes(),
                );
                hex::encode(keys.lookup_id)
            } else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid_params: pairingCode or pairingSessionId is required",
                ));
            };
            drop(
                self.handle_pair_decline(&ws, &json!({ "requestId": request_id }))
                    .await?,
            );
            let mut pending = self.pending.write();
            pending.pairing_codes.remove(&request_id);
            pending.pairing_workspaces.remove(&request_id);
            crate::util::encode_result(
                "e2eePairApprove",
                E2eePairApproveResult {
                    ok: true,
                    status: "declined".to_string(),
                },
            )
        }
    }

    pub(super) async fn s5_e2ee_machine_offer(&self, params: Value) -> PortResult<Value> {
        let p: E2eeMachineOfferParams = crate::util::decode_params("e2eeMachineOffer", params)?;
        let ws = WorkspaceId(p.workspace_id.clone());
        let cloud = self.require_cloud_rpc()?;

        match p.operation {
            E2eeMachineOfferOperation::Create => {
                let account_id = self.current_account_id().await?;
                let mat = self.unseal_active_device_material(&ws).await?;
                let ledger = mat
                    .runtime
                    .inspect_verified_ledger()
                    .await
                    .map_err(|e| map_runtime_err(&e))?;
                let gid = mat.scope().group_id;
                let membership_id = mat.membership_id.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        "active device has no membership in workspace",
                    )
                })?;
                let pairing_session_bytes = crate::util::random_bytes::<16>()?;
                let pairing_session_id = hex::encode(pairing_session_bytes);
                let token_bytes = crate::util::random_bytes::<32>()?;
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

                let stored_state = self
                    .store
                    .load(mat.scope())
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let (checkpoint_position, checkpoint_hash) = stored_state
                    .as_ref()
                    .and_then(|st| LedgerCheckpointPayload::decode(&st.ledger_checkpoint_cbor).ok())
                    .map(|ckpt| {
                        let pos = ckpt.length.saturating_sub(1);
                        if pos == 0 || !pos.is_multiple_of(129) {
                            (0u64, gid)
                        } else {
                            (pos, ckpt.head)
                        }
                    })
                    .unwrap_or((0u64, gid));

                drop(ledger);
                let seed = SignatureSeed::from_bytes(*mat.signature_seed);
                let p384_key = derive_device_p384_key(seed.as_bytes(), &ProtocolProfile::LODY_V1);
                let unsigned = UnsignedRemoteMachineOfferV2 {
                    version: REMOTE_MACHINE_OFFER_V2_VERSION,
                    account_id,
                    workspace_id: p.workspace_id.clone(),
                    genesis_hash: gid,
                    membership_id,
                    approver_device_id: mat.device_id,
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
                            credential: mat.credential_hex().clone(),
                            offer: Box::new(signed_offer.clone()),
                        })
                        .await?,
                );

                let claim_secret_bytes = Zeroizing::new(crate::util::random_bytes::<32>()?);
                let claim_secret_hex = Zeroizing::new(hex::encode(*claim_secret_bytes));
                let encoded = RemoteMachineCommandV2 {
                    offer: signed_offer.clone(),
                    claim_secret: Some(*claim_secret_bytes),
                }
                .encode_payload()?;
                let cli_command = format!("lody machine pair --e2ee-offer {encoded}");

                self.pending.write().machine_offers.insert(
                    pairing_session_id.clone(),
                    PendingMachineOfferState {
                        workspace_id: p.workspace_id.clone(),
                        offer: signed_offer,
                        claim_secret: claim_secret_bytes,
                        expires_at: expires_at_ms,
                        lifecycle: MachineOfferLifecycle::Offered,
                    },
                );

                crate::util::encode_result(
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
                let pending = self.pending.read().machine_offers.get(&offer_id).cloned();
                let Some(pending) = pending else {
                    return crate::util::encode_result(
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
                let mat = self.unseal_active_device_material(&ws).await?;
                let reply = cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingInspect {
                        workspace_id: p.workspace_id.clone(),
                        credential: mat.credential_hex().clone(),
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
                        &mat.scope().group_id,
                        &offer_id,
                        &reply,
                    ) {
                        return crate::util::encode_result(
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
                    let mut pending_flows = self.pending.write();
                    let offers = &mut pending_flows.machine_offers;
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
                    return crate::util::encode_result(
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
                    let mut pending_flows = self.pending.write();
                    let offers = &mut pending_flows.machine_offers;
                    if offers.get(&offer_id).is_some_and(|entry| {
                        !matches!(entry.lifecycle, MachineOfferLifecycle::Admitting { .. })
                    }) {
                        offers.remove(&offer_id);
                    }
                }
                let final_status = match status_str.as_str() {
                    "admitted" | "ready" | "approved" => "approved".to_string(),
                    "canceled" => "cancelled".to_string(),
                    _ => status_str,
                };
                crate::util::encode_result(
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
                    let offers = &self.pending.read().machine_offers;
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
                let mat = self.unseal_active_device_material(&ws).await?;
                let reply = cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingInspect {
                        workspace_id: p.workspace_id.clone(),
                        credential: mat.credential_hex().clone(),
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
                    &mat.scope().group_id,
                    &offer_id,
                    &reply,
                ) {
                    return crate::util::encode_result(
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
                    let mut pending_flows = self.pending.write();
                    let offers = &mut pending_flows.machine_offers;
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

                match Box::pin(self.admit_machine(&ws, &mat, &offer_id, &target)).await {
                    Ok(()) => {
                        self.pending.write().machine_offers.remove(&offer_id);
                    }
                    Err(err) => {
                        let mut pending_flows = self.pending.write();
                        let offers = &mut pending_flows.machine_offers;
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
                crate::util::encode_result(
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
                let mat = self.unseal_active_device_material(&ws).await?;
                drop(
                    cloud
                        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingCancel {
                            workspace_id: p.workspace_id.clone(),
                            credential: mat.credential_hex().clone(),
                            pairing_session_id: offer_id.clone(),
                        })
                        .await?,
                );
                let removed = self.pending.write().machine_offers.remove(&offer_id);
                crate::util::encode_result(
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
}

fn pairing_safety_number(lookup_id: &str) -> String {
    let digest: [u8; 32] = Sha256::digest(lookup_id.as_bytes()).into();
    format_safety_number_from_bytes(&digest)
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
    let (_recs, view) =
        super::recovery::fetch_and_verify_ledger_from_cloud(engine, cloud, workspace_id, gid)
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
        && let Some(ws) = engine.pending.read().pairing_workspaces.get(sid).cloned()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee::E2eeCloudRpcPort;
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
        MachineAccessCheck, MachineAccessDecision, MachineId, StreamsSyncToken,
        UserId as PortUserId, VirtualClock,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
    use loro_e2ee::loro_e2ee_core::protocol::pairing::KeyBundle;
    use loro_e2ee::{E2eeBackend, MemE2eeStore, SimControlCloud};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, KEYRING_SECRET_FRAME_TAG, RpcResult,
        ServerMessage, TxId, decode_json_body, decode_keyring_secret_frame, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::Mutex as SyncMutex;
    use std::collections::BTreeMap;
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
        kek: TestKekPort,
    }

    #[async_trait]
    impl ClientHostBridge for OfferTestBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("host-tok".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.kek)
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

    #[tokio::test]
    async fn e2ee_machine_offer_concurrent_double_approve_allows_only_one_after_retryable_rollback()
    {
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
        let profile = ServerProfile {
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
        };
        let ws = WorkspaceId("ws-offer-race".to_string());
        let membership_id = [0x33u8; 16];
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                repo_client,
                Arc::new(OfferTestBackend(profile)),
                Arc::new(OfferTestBridge {
                    kek: TestKekPort::default(),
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
            .s5_e2ee_machine_offer(json!({
                "operation": "create",
                "workspaceId": ws.0,
                "machineId": "m-race"
            }))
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
            KeyBundle {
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
            .s5_e2ee_machine_offer(json!({
                "operation": "poll",
                "workspaceId": ws.0,
                "offerId": offer_id
            }))
            .await
            .expect("poll offer");
        assert_eq!(polled["status"], "claimed");
        assert_eq!(polled["autoApproved"], false);
        let summary = polled["confirmationSummary"]
            .as_str()
            .expect("confirmationSummary")
            .to_string();

        // Retryable admit failure must roll Admitting back to ClaimVerified.
        let retry_err = engine
            .s5_e2ee_machine_offer(json!({
                "operation": "approve",
                "workspaceId": ws.0,
                "offerId": offer_id,
                "machineId": "m-race",
                "confirmationSummary": summary
            }))
            .await
            .expect_err("transient append error should fail first approve");
        assert_eq!(retry_err.kind, PortErrorKind::Unavailable);
        {
            let pending_flows = engine.pending.read();
            let offers = &pending_flows.machine_offers;
            let state = offers
                .get(&offer_id)
                .expect("offer kept after retryable error");
            assert!(matches!(
                state.lifecycle,
                MachineOfferLifecycle::ClaimVerified { .. }
            ));
        }

        // Concurrent double approve: task 1 pauses in Admitting; task 2 must reject immediately.
        let engine1 = Arc::clone(&engine);
        let approve_params = json!({
            "operation": "approve",
            "workspaceId": ws.0,
            "offerId": offer_id,
            "machineId": "m-race",
            "confirmationSummary": summary
        });
        let p1 = approve_params.clone();
        let mut t1 = tokio::spawn(async move { engine1.s5_e2ee_machine_offer(p1).await });
        tokio::select! {
            () = race_cloud.admit_started.notified() => {}
            res = &mut t1 => panic!("first approve exited before reaching admit stage: {res:?}"),
        }

        let second_err = engine
            .s5_e2ee_machine_offer(approve_params)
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
        assert!(engine.pending.read().machine_offers.is_empty());
        wire_srv.abort();
    }
}
