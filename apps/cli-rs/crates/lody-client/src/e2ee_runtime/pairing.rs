use super::binding::{
    PendingPairingEntry, decode_hex_16, decode_hex_32, optional_str, parse_key_bundle,
    parse_optional_membership_id, parse_user_id_or_default, require_str,
};
use super::pins::VerifiedPinProof;
use super::{DEFAULT_OFFER_TTL_MS, DEFAULT_PAIRING_TTL_MS, LoroE2eeRuntimeEngine};
use crate::e2ee::E2EE_REASON_PAIRING;
use crate::port::E2eeState;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::RuntimeError;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::RequestId;
use loro_e2ee::loro_e2ee_core::protocol::pairing::MemberOfferMode;
use serde_json::{Value, json};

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

        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.pending_pairing = Some(PendingPairingEntry {
                    session,
                    member_id,
                    genesis: gid,
                });
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!(
                "{E2EE_REASON_PAIRING}{}",
                response["channelId"].as_str().unwrap_or("")
            ),
        });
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
        let pending = {
            let mut guard = self.workspaces.lock().await;
            let entry = guard.get_mut(workspace_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no active pair_initiate session for workspace",
                )
            })?;
            entry.pending_pairing.take().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no pending pairing session; call pair_initiate first",
                )
            })?
        };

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
                    let mut guard = self.workspaces.lock().await;
                    if let Some(entry) = guard.get_mut(workspace_id) {
                        entry.pending_pairing = Some(pending);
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
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id)
                && entry
                    .pending_pairing
                    .as_ref()
                    .is_some_and(|p| p.session.channel_id == id)
            {
                entry.pending_pairing = None;
            }
            (id, reply)
        } else {
            let pending = {
                let guard = self.workspaces.lock().await;
                guard
                    .get(workspace_id)
                    .and_then(|entry| entry.pending_pairing.as_ref().map(|p| p.session.clone()))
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
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.pending_pairing = None;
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
