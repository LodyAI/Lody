//! Desktop full-mode E2EE member management: invitations, joining, approval with key
//! delivery, removal, roles and ownership (`packages/platform/src/e2ee-workspaces.ts`).

use super::LoroE2eeRuntimeEngine;
use super::custody::{
    KEY_DELIVERIES_LOCK, MEMBER_ADMISSIONS_LOCK, PersistedKeyDelivery, load_key_deliveries,
    load_member_admissions, save_key_deliveries, save_member_admissions,
};
use super::desktop_lifecycle::validate_workspace_id;
use super::desktop_management::append_ledger_operation;
use super::lifecycle::map_runtime_err;
use super::ops::{
    EpochKeyDelivery, INVITE_TTL_MS, PendingJoinClaimOutcome, check_join_account,
    claim_pending_join_from_anchor, decode_v2_member_key_package, deliver_member_epoch_key,
    derive_invite_safety_number, load_pending_join_for_workspace, member_offer_json,
    remove_pending_join_for_workspace, s5_invite_join, s5_invite_revoke,
};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{decode_hex_16, random_bytes, require_str};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::RotationKind;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    DeviceKind, MembershipId, RequestId, Role,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{LedgerStateSnapshot, Operation};
use loro_e2ee::loro_e2ee_core::protocol::pairing::MemberOfferMode;
use serde_json::{Value, json};

/// Ledger capability that allows removing a member without publishing an epoch.
const PLAIN_REMOVAL_CAPABILITY: u32 = 1;

fn invalid_input() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input")
}

fn conflict() -> PortError {
    PortError::new(PortErrorKind::Conflict, "e2ee_conflict")
}

fn forbidden_management() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "e2ee_member_management_forbidden")
}

fn field<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    require_str(payload, key).map_err(|_| invalid_input())
}

fn membership_id(raw: &str) -> PortResult<MembershipId> {
    decode_hex_16(raw, "membershipId").map_err(|_| invalid_input())
}

fn delivery_key(account_id: &str, workspace_id: &str, request_id: &str) -> String {
    format!("{account_id}\0{workspace_id}\0{request_id}")
}

fn admission_key(ws: &WorkspaceId, request_id: &str) -> String {
    format!("{}\0{request_id}", ws.0)
}

/// Whether the relay says that it would not admit this waiting request now: the free plan is
/// full, or a payment is due (`memberAdmissionBlocked` in `packages/e2ee-client`).
fn admission_blocked(listed: &Value, request_id: &str) -> bool {
    let payment_due = listed["seatPreview"]["paymentAction"].is_string();
    listed["items"].as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item["requestId"] == request_id
                && item["state"] == "pending"
                && (payment_due || item["memberLimitReached"] == true)
        })
    })
}

fn delivery_view(delivery: &PersistedKeyDelivery) -> Value {
    let mut view = json!({
        "requestId": delivery.request_id,
        "state": match (delivery.delivered, &delivery.code) {
            (true, _) => "delivered",
            (false, Some(_)) => "failed",
            (false, None) => "pending",
        },
    });
    if let Some(code) = &delivery.code {
        view["code"] = json!(code);
    }
    view
}

/// Membership management needs a personal device; returns its member's role.
fn require_manager(snap: &LedgerStateSnapshot, actor_device: &[u8; 32]) -> PortResult<Role> {
    let device = snap
        .devices
        .get(actor_device)
        .filter(|d| d.kind == DeviceKind::Personal)
        .ok_or_else(forbidden_management)?;
    snap.members
        .get(&device.membership_id)
        .map(|member| member.role)
        .ok_or_else(forbidden_management)
}

impl LoroE2eeRuntimeEngine {
    pub(super) async fn handle_desktop_create_member_invitation(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let mode = match field(payload, "mode")? {
            "email" => MemberOfferMode::Email,
            "link" => MemberOfferMode::Link,
            _ => return Err(invalid_input()),
        };
        let email = payload
            .get("email")
            .and_then(Value::as_str)
            .map(str::to_string);
        self.require_open_desktop_reader(ws).await?;
        let cloud = self.require_cloud_rpc()?;
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let expires_at = self
            .clock
            .now_epoch_ms()
            .as_u64()
            .saturating_add(INVITE_TTL_MS);
        let (body, signature) = self
            .invite_member_typed(ws, mode, random_bytes::<32>()?, expires_at)
            .await?;
        let mut offer = member_offer_json(&ws.0, &body);
        offer["signature"] = json!(hex::encode(signature));
        let reply = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersCreateInvitation {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                offer: offer.clone(),
                email,
            })
            .await?;
        let stored = &reply["offer"];
        let accepted = stored["token"] == offer["token"];
        // Inviting an email again answers with its earlier invitation.
        if stored["workspaceId"] != ws.0.as_str()
            || stored["genesisHash"] != offer["genesisHash"]
            || (!accepted && (offer["mode"] != "email" || stored["mode"] != "email"))
        {
            return Err(conflict());
        }
        // A link's pins must not pass through the relay, which could have changed the
        // checkpoint: hand out what this device signed.
        Ok(if accepted { offer } else { stored.clone() })
    }

    pub(super) async fn handle_desktop_revoke_member_invitation(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let token = field(payload, "token")?;
        self.require_open_desktop_reader(ws).await?;
        drop(s5_invite_revoke(self, json!({ "workspaceId": ws.0, "token": token })).await?);
        Ok(json!({ "revoked": true }))
    }

    /// Saves this device's join request and submits it. Calling it again with the same
    /// offer resumes the saved request, so an app quit or dropped network loses nothing.
    pub(super) async fn handle_desktop_prepare_member_join(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let offer = payload
            .get("offer")
            .filter(|o| o["workspaceId"] == ws.0.as_str())
            .ok_or_else(invalid_input)?;
        let token = field(offer, "token")?;
        let account_id = self.current_account_id().await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        if let Some(saved) = load_pending_join_for_workspace(self, &ws.0).await? {
            if saved.account_id != account_id {
                // A waiter whose account changed must not discard the new account's request.
                check_join_account(&account_id, &self.current_account_id().await?)?;
                remove_pending_join_for_workspace(self, &ws.0).await?;
            } else if saved.token != token {
                let retired = self
                    .require_cloud_rpc()?
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRetire {
                        workspace_id: ws.0.clone(),
                        token: Some(saved.token),
                        key_package_hex: Some(saved.key_package_json),
                        cancel_pending: false,
                    })
                    .await?;
                if retired["state"] != "cancelled" {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_original_join_pending",
                    ));
                }
                remove_pending_join_for_workspace(self, &ws.0).await?;
            }
        }
        let mut params = json!({ "workspaceId": ws.0, "memberOffer": offer.to_string() });
        if let Some(secret) = payload.get("linkSecret").and_then(Value::as_str) {
            params["shareSecret"] = json!(secret);
        }
        let joined = Box::pin(s5_invite_join(self, params, &account_id)).await?;
        // A sign-in change while submitting or resuming must not relabel the original.
        check_join_account(&account_id, &self.current_account_id().await?)?;
        let state = match joined["status"].as_str() {
            Some("claimed") => "committed",
            Some(other) => other,
            None => "pending",
        };
        Ok(json!({
            "workspaceId": ws.0,
            "accountId": account_id,
            "requestId": joined["requestId"],
            "state": state,
        }))
    }

    pub(super) async fn handle_desktop_pending_member_join(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let account_id = self.current_account_id().await?;
        let Some(saved) = load_pending_join_for_workspace(self, &ws.0)
            .await?
            .filter(|saved| saved.account_id == account_id)
        else {
            return Ok(Value::Null);
        };
        let mut pending = json!({
            "offer": saved.offer_json,
            "requestId": saved.server_request_id.as_ref().unwrap_or(&saved.request_id_hex),
            "safetyNumber": derive_invite_safety_number(&saved.key_package_json),
        });
        if saved.server_request_id.is_none() {
            pending["submitted"] = json!(false);
        }
        Ok(pending)
    }

    pub(super) async fn handle_desktop_cancel_pending_member_join(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let account_id = self.current_account_id().await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let Some(saved) = load_pending_join_for_workspace(self, &ws.0)
            .await?
            .filter(|saved| saved.account_id == account_id)
        else {
            return Ok(json!({ "state": "cancelled" }));
        };
        let request_id = saved
            .server_request_id
            .as_ref()
            .unwrap_or(&saved.request_id_hex);
        if payload
            .get("expectedRequestId")
            .and_then(Value::as_str)
            .is_some_and(|expected| expected != request_id)
        {
            return Err(conflict());
        }
        let retired = self
            .require_cloud_rpc()?
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRetire {
                workspace_id: ws.0.clone(),
                token: Some(saved.token.clone()),
                key_package_hex: Some(saved.key_package_json.clone()),
                cancel_pending: true,
            })
            .await?;
        if retired["state"] == "cancelled" {
            remove_pending_join_for_workspace(self, &ws.0).await?;
        }
        Ok(json!({ "state": retired["state"] }))
    }

    pub(super) async fn handle_desktop_claim_member_join(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let request_id = field(payload, "requestId")?;
        let anchor = match payload.get("recoveryAnchor").filter(|a| !a.is_null()) {
            Some(anchor) => Some((
                anchor["checkpointPosition"]
                    .as_u64()
                    .ok_or_else(invalid_input)?,
                field(anchor, "checkpointHash")?.to_string(),
            )),
            None => None,
        };
        let account_id = self.current_account_id().await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let ready = json!({ "ready": true, "state": "committed" });
        let Some(saved) = load_pending_join_for_workspace(self, &ws.0)
            .await?
            .filter(|saved| saved.account_id == account_id)
        else {
            // An earlier claim installed the keys; the membership id is the request id.
            let custody = self.unseal_workspace_custody(ws).await?;
            if hex::encode(custody.member_id) == request_id {
                return Ok(ready);
            }
            return Err(conflict());
        };
        let reply = self
            .require_cloud_rpc()?
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersClaim {
                workspace_id: ws.0.clone(),
                request_id: request_id.to_string(),
            })
            .await?;
        let state = reply["state"].as_str().unwrap_or("pending");
        if matches!(state, "rejected" | "cancelled") {
            if saved.server_request_id.as_deref() == Some(request_id) {
                remove_pending_join_for_workspace(self, &ws.0).await?;
            }
            return Ok(json!({ "ready": false, "state": state }));
        }
        if state != "committed" {
            return Ok(json!({ "ready": false, "state": state }));
        }
        Ok(
            match Box::pin(claim_pending_join_from_anchor(self, ws, anchor)).await? {
                PendingJoinClaimOutcome::Committed(_) => ready,
                PendingJoinClaimOutcome::StillPending { state, .. } => {
                    json!({ "ready": false, "state": state })
                }
                PendingJoinClaimOutcome::NoPending => json!({ "ready": false, "state": state }),
            },
        )
    }

    pub(super) async fn handle_desktop_member_join_requests(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        self.require_open_desktop_reader(ws).await?;
        // The admission worker and team settings poll here; that drives delivery retries.
        self.retry_undelivered_member_keys(ws).await?;
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let mut reply = self
            .require_cloud_rpc()?
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersPending {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
            })
            .await?;
        // One malformed or stale applicant never suppresses the other requests. Approving and
        // refusing name a request by this id, so no entry may stand for another one's package.
        if let Some(items) = reply.get_mut("items").and_then(Value::as_array_mut) {
            items.retain(|item| {
                item["keyPackageHex"]
                    .as_str()
                    .and_then(|raw| decode_v2_member_key_package(raw).ok())
                    .is_some_and(|package| {
                        package.fields.genesis == custody.scope.group_id
                            && item["requestId"] == hex::encode(package.fields.request_id)
                    })
            });
        }
        Ok(reply)
    }

    pub(super) async fn handle_desktop_approve_member_join(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let request_id = field(payload, "requestId")?;
        let reviewed_package = field(payload, "keyPackageHex")?;
        if field(payload, "mode")? != "explicit" {
            return Err(invalid_input());
        }
        self.require_open_desktop_reader(ws).await?;
        let cloud = self.require_cloud_rpc()?;
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let material = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersRead {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                request_id: request_id.to_string(),
            })
            .await?;
        // The administrator approved one reviewed package; the relay may now return another.
        if material["workspaceId"] != ws.0.as_str()
            || material["requestId"] != request_id
            || material["keyPackageHex"] != reviewed_package
        {
            return Err(conflict());
        }
        let package = decode_v2_member_key_package(reviewed_package)?;
        let applicant = super::account_id_from_ledger_user_id(&package.fields.user_id);
        if package.fields.genesis != custody.scope.group_id
            || applicant.as_deref() != material["accountId"].as_str()
        {
            return Err(conflict());
        }
        let membership = package.fields.request_id;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let (custody, _cloud, rt, snap) = self.prepare_management_write(ws).await?;
        let account_id = self.current_account_id().await?;
        let key = delivery_key(&account_id, &ws.0, &hex::encode(membership));
        if !snap.members.contains_key(&membership) {
            let expires_at = package
                .fields
                .expires_at
                .filter(|at| *at > self.clock.now_epoch_ms().as_u64())
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Forbidden, "e2ee_member_approval_failed")
                })?;
            // Once signed, an admission the relay turns down can no longer be refused, so a
            // full or unpaid workspace is found out before that. One signed here before, on
            // the current head, is past that: the relay decides.
            let signed_after = load_member_admissions(self)
                .await?
                .remove(&admission_key(ws, &hex::encode(membership)));
            let signed = signed_after.is_some()
                && signed_after == custody.checkpoint.map(|(head, _)| hex::encode(head));
            if !signed {
                let listed = cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersPending {
                        workspace_id: ws.0.clone(),
                        credential: custody.credential_hex.clone(),
                    })
                    .await?;
                if admission_blocked(&listed, request_id) {
                    return Err(conflict());
                }
            }
            // Recorded before the admission so a quit in between still delivers the key.
            let file = KEY_DELIVERIES_LOCK.lock().await;
            let mut deliveries = load_key_deliveries(self).await?;
            deliveries.insert(
                key.clone(),
                PersistedKeyDelivery {
                    account_id: account_id.clone(),
                    workspace_id: ws.0.clone(),
                    request_id: hex::encode(membership),
                    delivered: false,
                    code: None,
                },
            );
            save_key_deliveries(self, &deliveries).await?;
            drop(file);
            let admitted = Box::pin(self.admit_member_typed(
                ws,
                membership,
                package.fields.user_id,
                membership,
                package.fields.key_bundle.clone(),
                &package.evidence_bytes,
                Some(expires_at),
                Role::Member,
                Some(package.credential_hash_hex.clone()),
            ))
            .await;
            if let Err(err) = admitted {
                // A lost acknowledgement is reconciled from the ledger, never re-signed.
                drop(rt.sync_ledger().await);
                let current = rt
                    .inspect_verified_ledger()
                    .await
                    .map_err(|e| map_runtime_err(&e))?;
                if !current.members.contains_key(&membership) {
                    return Err(err);
                }
            }
        }
        let delivery = self.deliver_member_keys(ws, &key).await?;
        drop(self.refresh_and_emit_status(ws).await);
        Ok(json!({
            "admitted": true,
            "keyPending": true,
            "keyDelivery": delivery.map_or_else(|| json!("pending"), |d| d["state"].clone()),
        }))
    }

    /// Remembers which head an admission follows, before the relay sees its signed record.
    pub(super) async fn record_member_admission(
        &self,
        ws: &WorkspaceId,
        request_id: &RequestId,
        parent: &[u8; 32],
    ) -> PortResult<()> {
        let parent = hex::encode(parent);
        let workspace = admission_key(ws, "");
        let _file = MEMBER_ADMISSIONS_LOCK.lock().await;
        let mut admissions = load_member_admissions(self).await?;
        // An admission that follows an earlier head can no longer be appended.
        admissions.retain(|key, head| !key.starts_with(&workspace) || *head == parent);
        admissions.insert(admission_key(ws, &hex::encode(request_id)), parent);
        save_member_admissions(self, &admissions).await
    }

    /// Whether this request is already an active member in the verified ledger, or the admission
    /// signed here for it may still be appended (the ledger holds nothing after its parent). What
    /// the relay says about seats does not count: it may keep the signed record.
    async fn member_admission_open(&self, ws: &WorkspaceId, request_id: &str) -> PortResult<bool> {
        let membership = membership_id(request_id);
        let parent = load_member_admissions(self)
            .await?
            .remove(&admission_key(ws, request_id));
        if parent.is_none() && membership.is_err() {
            return Ok(false);
        }
        let group_id = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?
            .scope
            .group_id;
        let rt = self
            .resolve_desktop_runtime_for_command(ws, Some(group_id))
            .await?;
        drop(rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?);
        if let Ok(membership) = membership {
            let snap = rt
                .inspect_verified_ledger()
                .await
                .map_err(|e| map_runtime_err(&e))?;
            if snap.members.contains_key(&membership) {
                return Ok(true);
            }
        }
        let Some(parent) = parent else {
            return Ok(false);
        };
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        Ok(custody
            .checkpoint
            .is_some_and(|(head, _)| hex::encode(head) == parent))
    }

    /// Attempts one recorded delivery and persists the outcome. `None` means there is no
    /// such delivery, or its member is no longer in the ledger.
    async fn deliver_member_keys(&self, ws: &WorkspaceId, key: &str) -> PortResult<Option<Value>> {
        let Some(mut delivery) = load_key_deliveries(self).await?.remove(key) else {
            return Ok(None);
        };
        let attempt = self.send_member_keys(ws, &delivery.request_id).await;
        let _file = KEY_DELIVERIES_LOCK.lock().await;
        let mut deliveries = load_key_deliveries(self).await?;
        let view = match attempt {
            Ok(false) => {
                deliveries.remove(key);
                None
            }
            outcome => {
                delivery.delivered = outcome.is_ok();
                delivery.code = outcome
                    .err()
                    .map(|_| "e2ee_key_delivery_failed".to_string());
                let view = delivery_view(&delivery);
                deliveries.insert(key.to_string(), delivery);
                Some(view)
            }
        };
        save_key_deliveries(self, &deliveries).await?;
        Ok(view)
    }

    /// Seals the current epoch key to every personal device of the membership.
    async fn send_member_keys(&self, ws: &WorkspaceId, request_id: &str) -> PortResult<bool> {
        let membership = membership_id(request_id)?;
        let group_id = self.unseal_workspace_custody(ws).await?.scope.group_id;
        let cloud = self.require_cloud_rpc()?;
        let rt = self
            .resolve_desktop_runtime_for_command(ws, Some(group_id))
            .await?;
        let view = rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?;
        let snap = rt
            .inspect_verified_ledger()
            .await
            .map_err(|e| map_runtime_err(&e))?;
        if !snap.members.contains_key(&membership) {
            return Ok(false);
        }
        // Unsealed after the sync, which may have installed a newer epoch.
        let custody = self.unseal_workspace_custody(ws).await?;
        let epoch_key = custody
            .open_installed_epoch(view.epoch, &view.epoch_commitment)?
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "e2ee_epoch_key_missing"))?;
        for (device_id, device) in &snap.devices {
            if device.membership_id != membership || device.kind != DeviceKind::Personal {
                continue;
            }
            deliver_member_epoch_key(
                &cloud,
                &ws.0,
                &custody,
                &EpochKeyDelivery {
                    epoch: view.epoch,
                    epoch_commitment: view.epoch_commitment,
                    epoch_key: &epoch_key,
                    request_id: membership,
                    device_id: *device_id,
                    encryption_public_key: device.key_bundle.encryption_public_key(),
                },
            )
            .await?;
        }
        Ok(true)
    }

    async fn member_key_deliveries_for(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, PersistedKeyDelivery)>> {
        let account_id = self.current_account_id().await?;
        Ok(load_key_deliveries(self)
            .await?
            .into_iter()
            .filter(|(_, d)| d.account_id == account_id && d.workspace_id == ws.0)
            .collect())
    }

    async fn retry_undelivered_member_keys(&self, ws: &WorkspaceId) -> PortResult<()> {
        // An approval in progress has recorded a member the ledger does not show yet, so
        // a poll must not judge that record now; the next one does.
        let ws_lock = self.desktop_workspace_lock(ws);
        let Ok(_guard) = ws_lock.try_lock() else {
            return Ok(());
        };
        for (key, delivery) in self.member_key_deliveries_for(ws).await? {
            if !delivery.delivered {
                drop(self.deliver_member_keys(ws, &key).await?);
            }
        }
        Ok(())
    }

    pub(super) async fn handle_desktop_member_key_deliveries(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        self.require_open_desktop_reader(ws).await?;
        self.retry_undelivered_member_keys(ws).await?;
        let items: Vec<Value> = self
            .member_key_deliveries_for(ws)
            .await?
            .iter()
            .map(|(_, delivery)| delivery_view(delivery))
            .collect();
        Ok(json!({ "items": items }))
    }

    pub(super) async fn handle_desktop_retry_member_key_delivery(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let request_id = field(payload, "requestId")?;
        self.require_open_desktop_reader(ws).await?;
        let account_id = self.current_account_id().await?;
        let key = delivery_key(&account_id, &ws.0, request_id);
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        self.deliver_member_keys(ws, &key)
            .await?
            .ok_or_else(invalid_input)
    }

    pub(super) async fn handle_desktop_reject_member_join(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let request_id = field(payload, "requestId")?;
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        // The relay may hold or already have appended the admission signed here before.
        if self.member_admission_open(ws, request_id).await? {
            return Ok(json!({ "state": "allowed" }));
        }
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let reply = self
            .require_cloud_rpc()?
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMembersReject {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                request_id: request_id.to_string(),
            })
            .await?;
        if reply["state"].as_str() != Some("rejected") {
            return Err(conflict());
        }
        Ok(json!({ "state": "rejected" }))
    }

    /// Appends one membership record on a fresh writer prefix.
    async fn append_member_operation(
        &self,
        ws: &WorkspaceId,
        operation: Operation,
    ) -> PortResult<()> {
        let (custody, cloud, rt, _snap) = self.prepare_management_write(ws).await?;
        append_ledger_operation(ws, cloud.as_ref(), &custody, &operation)
            .await
            .map_err(|err| match err.kind {
                PortErrorKind::Conflict => {
                    PortError::new(PortErrorKind::Conflict, "e2ee_member_management_conflict")
                }
                _ => err,
            })?;
        drop(rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?);
        Ok(())
    }

    pub(super) async fn handle_desktop_remove_member(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let target = membership_id(field(payload, "membershipId")?)?;
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let (custody, _cloud, rt, snap) = self.prepare_management_write(ws).await?;
        let Some(role) = snap.members.get(&target).map(|m| m.role) else {
            return Ok(json!({ "ok": true }));
        };
        let actor = require_manager(&snap, &custody.device_id)?;
        let allowed = match actor {
            Role::Owner => role != Role::Owner,
            Role::Admin => !matches!(role, Role::Owner | Role::Admin),
            _ => false,
        };
        if !allowed {
            return Err(forbidden_management());
        }
        if actor == Role::Owner {
            // Finishes a rotation that was interrupted before starting a new one.
            let _resumed = Box::pin(self.run_resume_pending_rotations(&rt))
                .await
                .map_err(|e| self.finish_runtime_err(ws, e))?;
            let _epoch = Box::pin(self.run_rotate_epoch(
                &rt,
                RotationKind::RemoveMemberAndPublishEpoch {
                    membership_id: target,
                },
            ))
            .await
            .map_err(|e| self.finish_runtime_err(ws, e))?;
        } else {
            if !snap.capabilities.contains(&PLAIN_REMOVAL_CAPABILITY) {
                let mut capabilities = snap.capabilities.clone();
                capabilities.push(PLAIN_REMOVAL_CAPABILITY);
                capabilities.sort_unstable();
                self.append_member_operation(ws, Operation::DeclareCapabilities { capabilities })
                    .await?;
            }
            self.append_member_operation(
                ws,
                Operation::RemoveMember {
                    membership_id: target,
                },
            )
            .await?;
        }
        drop(self.refresh_and_emit_status(ws).await);
        Ok(json!({ "ok": true }))
    }

    pub(super) async fn handle_desktop_set_member_role(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let target = membership_id(field(payload, "membershipId")?)?;
        let role = match field(payload, "role")? {
            "admin" => Role::Admin,
            "member" => Role::Member,
            _ => return Err(invalid_input()),
        };
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let (custody, _cloud, _rt, snap) = self.prepare_management_write(ws).await?;
        let Some(current) = snap.members.get(&target).map(|m| m.role) else {
            return Ok(json!({ "ok": true }));
        };
        let actor = require_manager(&snap, &custody.device_id)?;
        if actor != Role::Owner || current == Role::Owner {
            return Err(forbidden_management());
        }
        if current != role {
            self.append_member_operation(
                ws,
                Operation::SetRole {
                    membership_id: target,
                    role,
                },
            )
            .await?;
            drop(self.refresh_and_emit_status(ws).await);
        }
        Ok(json!({ "ok": true }))
    }

    pub(super) async fn handle_desktop_transfer_ownership(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let target = membership_id(field(payload, "membershipId")?)?;
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let (custody, _cloud, _rt, snap) = self.prepare_management_write(ws).await?;
        let actor = require_manager(&snap, &custody.device_id)?;
        let successor = snap.members.get(&target).map(|m| m.role);
        // Already done, including a repeat after a lost acknowledgement.
        if successor == Some(Role::Owner) {
            return Ok(json!({ "ok": true }));
        }
        if actor != Role::Owner || successor.is_none_or(|role| role == Role::Guest) {
            return Err(forbidden_management());
        }
        self.append_member_operation(
            ws,
            Operation::TransferOwner {
                successor_membership_id: target,
            },
        )
        .await?;
        drop(self.refresh_and_emit_status(ws).await);
        Ok(json!({ "ok": true }))
    }
}
