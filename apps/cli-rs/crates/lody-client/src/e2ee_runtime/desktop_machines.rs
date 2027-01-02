//! Desktop full-mode E2EE machine sharing and remote machine pairing
//! (`packages/platform/src/e2ee-machine-sharing.ts`, `e2ee-workspaces.ts`).

use super::LoroE2eeRuntimeEngine;
use super::custody::UnsealedWorkspaceCustody;
use super::desktop_lifecycle::validate_workspace_id;
use super::lifecycle::map_runtime_err;
use super::ops::{
    OpenedSharingPolicy, open_sharing_policy, parse_sharing_head, read_sharing_head,
    seal_sharing_policy,
};
use super::pairing::verify_machine_claim_mac;
use crate::e2ee::{
    DesktopEncryptedMachineSharing, DesktopEncryptedSessionGrant, DesktopEncryptedWorkspaceState,
    E2eeCloudRpcPort,
};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::require_str;
use lody_core::e2ee::machine_pairing::{LocalE2eePrepareResponseV2, remote_machine_summary_v2};
use lody_core::e2ee::machine_sharing::{
    MachineSharingAudience, MachineSharingChange, MachineSharingScope, MachineSharingSessionGrant,
    update_machine_sharing_state,
};
use lody_ports::{
    LocalProjectId, MachineId, PortError, PortErrorKind, PortResult, SessionId, UserId, WorkspaceId,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{DeviceKind, Role};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{ActiveDevice, LedgerStateSnapshot};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

static SHARING_POLICY_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Monotonic counter bumped whenever a local desktop machine-sharing policy commit lands.
pub(crate) fn desktop_sharing_policy_epoch() -> u64 {
    SHARING_POLICY_EPOCH.load(Ordering::SeqCst)
}

fn invalid_input() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "e2ee_invalid-input")
}

fn field<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    require_str(payload, key).map_err(|_| invalid_input())
}

/// One owner intent in the shape of `E2eeMachineSharingChange`.
fn sharing_change(value: &Value) -> PortResult<MachineSharingChange> {
    let shared = || {
        value
            .get("sharedWithTeam")
            .and_then(serde_json::Value::as_bool)
            .ok_or_else(invalid_input)
    };
    match field(value, "kind")? {
        "machine" => Ok(MachineSharingChange::Machine {
            shared_with_team: shared()?,
        }),
        "project" => Ok(MachineSharingChange::Project {
            local_project_id: LocalProjectId(field(value, "localProjectId")?.to_string()),
            shared_with_team: shared()?,
        }),
        "session" => {
            let audience = match value.get("audience").unwrap_or(&serde_json::Value::Null) {
                Value::Null => None,
                Value::String(team) if team == "team" => Some(MachineSharingAudience::Team),
                member => Some(MachineSharingAudience::Member {
                    user_id: UserId(field(member, "userId")?.to_string()),
                }),
            };
            let shared = match value.get("level").unwrap_or(&serde_json::Value::Null) {
                Value::Null => false,
                Value::String(level) if level == "read" => true,
                _ => return Err(invalid_input()),
            };
            Ok(MachineSharingChange::Session {
                session_id: SessionId(field(value, "sessionId")?.to_string()),
                audience,
                shared,
            })
        }
        _ => Err(invalid_input()),
    }
}

fn session_view(grant: &MachineSharingSessionGrant) -> Value {
    let audience = match &grant.audience {
        MachineSharingAudience::Team => json!("team"),
        MachineSharingAudience::Member { user_id } => json!({ "userId": user_id.0 }),
    };
    json!({ "sessionId": grant.session_id.0, "audience": audience, "level": "read" })
}

/// One machine's latest sharing policy, as this device can verify it.
struct SharedMachine {
    custody: UnsealedWorkspaceCustody,
    cloud: Arc<dyn E2eeCloudRpcPort>,
    snap: LedgerStateSnapshot,
    scope: MachineSharingScope,
    revision: u64,
    removed: bool,
    digest: Option<String>,
    expected_head: Option<Value>,
    opened: Option<OpenedSharingPolicy>,
    owned: bool,
    can_manage: bool,
    /// The viewer may use a machine its owner shared with the team.
    can_use_shared: bool,
}

impl SharedMachine {
    fn view(&self) -> Value {
        let policy = self.opened.as_ref().map(|opened| &opened.policy);
        let shared_with_team = policy.is_some_and(|p| p.shared_with_team);
        let mut view = json!({
            "machineId": self.scope.machine_id.0,
            "ownerMembershipId": self.scope.owner_membership_id,
            "generation": self.scope.generation,
            "head": self.digest.as_ref().filter(|_| !self.removed).map(|digest| json!({
                "revision": self.revision,
                "digest": digest,
            })),
            "sharedWithTeam": shared_with_team,
            "projects": policy.map(|p| p.projects.clone()).unwrap_or_default(),
            "sessions": policy
                .map(|p| p.sessions.iter().map(session_view).collect::<Vec<_>>())
                .unwrap_or_default(),
            "canManage": self.can_manage,
            "signer": policy.map(|p| p.signer.clone()),
            "needsResign": self.opened.as_ref().is_some_and(|opened| opened.signer_revoked),
            "removed": self.removed,
        });
        if !(self.owned || shared_with_team && self.can_use_shared) {
            if let Some(obj) = view.as_object_mut() {
                obj.insert("deniedReason".to_owned(), json!("e2ee_machine_not_shared"));
            }
        }
        view
    }

    fn to_desktop_sharing(&self) -> DesktopEncryptedMachineSharing {
        let policy = self.opened.as_ref().map(|opened| &opened.policy);
        let shared_with_team = policy.is_some_and(|p| p.shared_with_team);
        let denied_reason = (!(self.owned || shared_with_team && self.can_use_shared))
            .then(|| "e2ee_machine_not_shared".to_string());
        let sessions = policy
            .map(|p| {
                p.sessions
                    .iter()
                    .map(|grant| DesktopEncryptedSessionGrant {
                        session_id: grant.session_id.0.clone(),
                        member_user_id: match &grant.audience {
                            MachineSharingAudience::Team => None,
                            MachineSharingAudience::Member { user_id } => Some(user_id.0.clone()),
                        },
                    })
                    .collect()
            })
            .unwrap_or_default();
        DesktopEncryptedMachineSharing {
            machine_id: self.scope.machine_id.0.clone(),
            owner_membership_id: self.scope.owner_membership_id.clone(),
            shared_with_team,
            projects: policy.map(|p| p.projects.clone()).unwrap_or_default(),
            sessions,
            denied_reason,
            removed: self.removed,
            unavailable: false,
        }
    }
}

impl LoroE2eeRuntimeEngine {
    async fn load_shared_machine(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<SharedMachine> {
        self.load_shared_machine_inner(ws, machine_id, true).await
    }

    async fn load_shared_machine_inner(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
        sync_ledger: bool,
    ) -> PortResult<SharedMachine> {
        let cloud = self.require_cloud_rpc()?;
        let gid = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?
            .scope
            .group_id;
        if sync_ledger {
            let rt = self
                .resolve_desktop_runtime_for_command(ws, Some(gid))
                .await?;
            drop(rt.sync_ledger().await.map_err(|e| map_runtime_err(&e))?);
        }
        let ledger = self.load_verified_ledger_view_for_desktop(ws, gid).await?;
        let snap = ledger.inspect_state();
        // Read after the sync, so an epoch key it installed is here. A save signs with it.
        let custody = self.unseal_workspace_custody(ws).await?;
        let viewer = snap.devices.get(&custody.device_id);
        let viewer_member = viewer.map(|device| device.membership_id);
        let is_machine = |device: &ActiveDevice| device.machine_id.as_deref() == Some(machine_id);
        let (device_id, machine) = snap
            .devices
            .iter()
            .find(|(_, d)| is_machine(d) && Some(d.membership_id) == viewer_member)
            .or_else(|| snap.devices.iter().find(|(_, d)| is_machine(d)))
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "e2ee_sharing_unavailable"))?;
        let owner = machine.membership_id;
        let generation = ledger
            .historical_device(device_id)
            .and_then(|record| record.generation_id)
            .unwrap_or(*device_id);
        let scope = MachineSharingScope {
            workspace_id: ws.clone(),
            genesis_hash: custody.genesis_hash.clone(),
            machine_id: MachineId(machine_id.to_string()),
            owner_membership_id: hex::encode(owner),
            generation: hex::encode(generation),
        };
        scope.validate()?;
        let head = read_sharing_head(&cloud, &custody, &scope).await?;
        let (revision, removed, digest, expected_head, _) = parse_sharing_head(Some(&head));
        let opened = if !removed && revision > 0 {
            Some(open_sharing_policy(&cloud, &custody, &ledger, &scope, &owner, Some(&head)).await?)
        } else {
            None
        };
        let writes = viewer_member
            .and_then(|member| snap.members.get(&member))
            .is_some_and(|member| member.role != Role::Guest);
        let owned = viewer_member == Some(owner);
        let can_manage =
            owned && writes && viewer.is_some_and(|device| device.kind == DeviceKind::Personal);
        Ok(SharedMachine {
            custody,
            cloud,
            snap,
            scope,
            revision: u64::try_from(revision).unwrap_or(0),
            removed,
            digest,
            expected_head,
            opened,
            owned,
            can_manage,
            can_use_shared: writes,
        })
    }

    pub(super) async fn desktop_encrypted_workspace_state_impl(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<DesktopEncryptedWorkspaceState> {
        validate_workspace_id(&ws.0)?;
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let gid = custody.scope.group_id;
        let ledger = match self.load_verified_ledger_view_for_desktop(ws, gid).await {
            Ok(ledger) => ledger,
            Err(err) if err.code() == lody_ports::ErrorCode::E2eeUpgradeRequired => {
                return Ok(DesktopEncryptedWorkspaceState {
                    membership_id: None,
                    may_write: false,
                    upgrade_required: true,
                    ledger_head_hex: None,
                });
            }
            Err(err) => return Err(err),
        };
        let snap = ledger.inspect_state();
        let viewer_member = snap
            .devices
            .get(&custody.device_id)
            .map(|device| device.membership_id);
        let may_write = viewer_member
            .and_then(|member| snap.members.get(&member))
            .is_some_and(|member| member.role != Role::Guest);
        let scope = self.custody_scope(gid);
        let ledger_head_hex = self
            .store
            .load(&scope)
            .await
            .ok()
            .flatten()
            .and_then(|stored| {
                loro_e2ee::LedgerCheckpointPayload::decode(&stored.ledger_checkpoint_cbor).ok()
            })
            .map(|ckpt| hex::encode(ckpt.head));
        Ok(DesktopEncryptedWorkspaceState {
            membership_id: viewer_member.map(hex::encode),
            may_write,
            upgrade_required: false,
            ledger_head_hex,
        })
    }

    pub(super) async fn desktop_read_machine_sharing_cached_impl(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<DesktopEncryptedMachineSharing> {
        validate_workspace_id(&ws.0)?;
        match self.load_shared_machine_inner(ws, machine_id, false).await {
            Ok(machine) => Ok(machine.to_desktop_sharing()),
            Err(err) if err.kind == PortErrorKind::NotFound => Ok(DesktopEncryptedMachineSharing {
                machine_id: machine_id.to_string(),
                owner_membership_id: String::new(),
                shared_with_team: false,
                projects: Vec::new(),
                sessions: Vec::new(),
                denied_reason: Some("e2ee_sharing_unavailable".to_string()),
                removed: false,
                unavailable: true,
            }),
            Err(err) => Err(err),
        }
    }

    pub(super) async fn handle_desktop_read_machine_sharing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let machine_id = field(payload, "machineId")?;
        self.require_open_desktop_reader(ws).await?;
        Ok(self.load_shared_machine(ws, machine_id).await?.view())
    }

    pub(super) async fn handle_desktop_update_machine_sharing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let machine_id = field(payload, "machineId")?;
        let generation = field(payload, "generation")?;
        let request_id = field(payload, "requestId")?;
        let change = sharing_change(payload.get("change").unwrap_or(&serde_json::Value::Null))?;
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let machine = self.load_shared_machine(ws, machine_id).await?;
        let reply = |status: &str| Ok(json!({ "status": status, "requestId": request_id }));
        if !machine.can_manage {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_not_owned",
            ));
        }
        if machine.scope.generation != generation {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_sharing_conflict",
            ));
        }
        if machine.removed {
            return reply("removed");
        }
        let policy = machine.opened.as_ref().map(|opened| &opened.policy);
        // A retry of a commit whose reply was lost.
        if policy.is_some_and(|p| p.request_id == request_id) {
            return reply("saved");
        }
        let state = policy.map(|p| p.state()).unwrap_or_default();
        let next = update_machine_sharing_state(&state, &change)?;
        let SharedMachine {
            custody,
            cloud,
            snap,
            scope,
            revision,
            digest,
            expected_head,
            ..
        } = machine;
        let epoch_key = custody
            .open_installed_epoch(snap.epoch, &snap.epoch_commitment)?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "e2ee_sharing_unavailable")
            })?;
        let revision = revision.saturating_add(1);
        let frame_hex = seal_sharing_policy(
            &custody,
            scope.clone(),
            next,
            revision,
            digest.clone(),
            request_id.to_string(),
            snap.epoch,
            &epoch_key,
            self.clock.now_epoch_ms().as_u64(),
        )?;
        let committed = cloud
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachineSharingCommit {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                genesis_hash: custody.genesis_hash.clone(),
                machine_id: scope.machine_id.0,
                owner_membership_id: scope.owner_membership_id,
                generation: scope.generation,
                expected_head,
                revision,
                previous_digest: digest,
                request_id: request_id.to_string(),
                frame_hex,
            })
            .await;
        match committed {
            Ok(done) => {
                let status = match done
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("committed")
                {
                    "committed" => "saved",
                    "removed" => "removed",
                    _ => "conflict",
                };
                if status == "saved" || status == "removed" {
                    SHARING_POLICY_EPOCH.fetch_add(1, Ordering::SeqCst);
                }
                reply(status)
            }
            // The commit may have landed; the same request reconciles it.
            Err(err)
                if matches!(
                    err.kind,
                    PortErrorKind::Unavailable | PortErrorKind::Timeout
                ) || err.disposition.is_retryable() =>
            {
                reply("pending")
            }
            Err(err) => Err(err),
        }
    }

    /// Runs one step of the machine offer flow on the desktop keyring.
    async fn desktop_machine_offer(
        &self,
        ws: &WorkspaceId,
        mut params: Value,
    ) -> PortResult<Value> {
        let gid = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?
            .scope
            .group_id;
        // The offer flow reuses the slot's runtime, so it must be the desktop-keyring one.
        drop(
            self.resolve_desktop_runtime_for_command(ws, Some(gid))
                .await?,
        );
        crate::util::json_set(&mut params, "workspaceId", json!(ws.0))?;
        Box::pin(self.s5_e2ee_machine_offer(params)).await
    }

    /// The relay's claim the user was last shown; `Null` when there is none.
    async fn shown_machine_claim(&self, session: &str) -> Value {
        self.pending_machine_offers
            .lock()
            .await
            .get(session)
            .and_then(|offer| offer.claim_reply.clone())
            .unwrap_or_default()
    }

    pub(super) async fn handle_desktop_begin_remote_machine_pairing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        self.require_open_desktop_reader(ws).await?;
        let created = self
            .desktop_machine_offer(
                ws,
                json!({
                    "operation": "create",
                    "deploymentUrl": payload.get("deploymentUrl").unwrap_or(&serde_json::Value::Null),
                    "ingressUrl": payload.get("ingressUrl").unwrap_or(&serde_json::Value::Null),
                }),
            )
            .await?;
        let offer = field(&created, "offer")?;
        Ok(json!({
            "pairingSessionId": created.get("offerId").unwrap_or(&serde_json::Value::Null),
            "status": "pending",
            "expiresAt": created.get("expiresAt").unwrap_or(&serde_json::Value::Null),
            "material": null,
            "location": null,
            "payload": offer,
            "command": format!("lody machine pair --offer {offer}"),
        }))
    }

    pub(super) async fn handle_desktop_inspect_remote_machine_pairing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let session = field(payload, "pairingSessionId")?;
        self.require_open_desktop_reader(ws).await?;
        let custody = self
            .unseal_workspace_custody_checked(ws, None, false)
            .await?;
        let relay = self
            .require_cloud_rpc()?
            .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMachinePairingInspect {
                workspace_id: ws.0.clone(),
                credential: custody.credential_hex.clone(),
                pairing_session_id: session.to_string(),
            })
            .await?;
        let mut view = json!({
            "pairingSessionId": session,
            "status": relay.get("status").unwrap_or(&serde_json::Value::Null),
            "expiresAt": relay.get("expiresAt").unwrap_or(&serde_json::Value::Null),
            "material": null,
            "location": relay.get("location").unwrap_or(&serde_json::Value::Null),
            "summary": null,
        });
        // Only the process that created the command can check the machine's claim.
        let held = self
            .pending_machine_offers
            .lock()
            .await
            .get(session)
            .filter(|offer| offer.workspace_id == ws.0)
            .cloned();
        let Some(held) = held else {
            return Ok(view);
        };
        match relay.get("status").and_then(serde_json::Value::as_str) {
            Some("claimed") => {
                let polled = self
                    .desktop_machine_offer(ws, json!({ "operation": "poll", "offerId": session }))
                    .await?;
                crate::util::json_set(
                    &mut view,
                    "macVerified",
                    json!(polled.get("status").unwrap_or(&serde_json::Value::Null) == "claimed"),
                )?;
                if polled.get("status").unwrap_or(&serde_json::Value::Null) == "claimed" {
                    let shown = self.shown_machine_claim(session).await;
                    crate::util::json_set(
                        &mut view,
                        "material",
                        shown.get("material").cloned().unwrap_or(Value::Null),
                    )?;
                    crate::util::json_set(
                        &mut view,
                        "summary",
                        polled
                            .get("confirmationSummary")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null),
                    )?;
                }
            }
            // Approving removes the offer, so one still held here means the approval stopped
            // part way and approving again finishes the key delivery. That includes `ready`:
            // the machine completes as soon as the ledger admits it, key or no key.
            Some(state @ ("admitting" | "admitted" | "ready")) => {
                let verified = verify_machine_claim_mac(
                    &held.claim_secret,
                    &custody.scope.group_id,
                    session,
                    &relay,
                );
                crate::util::json_set(&mut view, "macVerified", json!(verified))?;
                if verified {
                    // The dialog offers to resume only before `ready`.
                    if state == "ready" {
                        crate::util::json_set(&mut view, "status", json!("admitted"))?;
                    }
                    let target: LocalE2eePrepareResponseV2 = serde_json::from_value(
                        relay
                            .get("material")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null),
                    )
                    .map_err(|_| invalid_input())?;
                    crate::util::json_set(
                        &mut view,
                        "material",
                        relay
                            .get("material")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null),
                    )?;
                    crate::util::json_set(
                        &mut view,
                        "summary",
                        json!(remote_machine_summary_v2(&held.offer, &target)?),
                    )?;
                }
            }
            _ => {}
        }
        Ok(view)
    }

    pub(super) async fn handle_desktop_approve_remote_machine_pairing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let session = field(payload, "pairingSessionId")?;
        let summary = field(payload, "summary")?;
        self.require_open_desktop_reader(ws).await?;
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        // A first admission needs the ledger's fixed-position records in place.
        drop(self.prepare_management_write(ws).await?);
        let claim = self.shown_machine_claim(session).await;
        let machine_id = claim
            .get("material")
            .and_then(|v| v.get("machineId"))
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "e2ee_pairing_conflict"))?;
        let approved = self
            .desktop_machine_offer(
                ws,
                json!({
                    "operation": "approve",
                    "offerId": session,
                    "machineId": machine_id,
                    "confirmationSummary": summary,
                }),
            )
            .await?;
        if approved.get("status").unwrap_or(&serde_json::Value::Null) != "approved" {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_pairing_mac_invalid",
            ));
        }
        drop(self.refresh_and_emit_status(ws).await);
        Ok(json!({ "admitted": true, "ready": true }))
    }

    pub(super) async fn handle_desktop_cancel_remote_machine_pairing(
        &self,
        ws: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        validate_workspace_id(&ws.0)?;
        let session = field(payload, "pairingSessionId")?;
        self.require_open_desktop_reader(ws).await?;
        let cancelled = self
            .desktop_machine_offer(ws, json!({ "operation": "cancel", "offerId": session }))
            .await?;
        Ok(json!({
            "pairingSessionId": session,
            "status": "cancelled",
            "expiresAt": cancelled.get("expiresAt").unwrap_or(&serde_json::Value::Null),
            "material": null,
            "location": null,
        }))
    }
}
