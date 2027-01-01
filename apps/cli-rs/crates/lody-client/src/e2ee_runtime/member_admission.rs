//! Durable post-admission `SetRole` intent tracking and retry logic so a
//! transient step-2 failure after `AdmitMember` never silently leaves an
//! intended Guest with Member permissions.

use super::LoroE2eeRuntimeEngine;
use super::custody::{
    PersistedPendingRoleChange, load_pending_role_changes, save_pending_role_changes,
};
use super::lifecycle::{
    map_runtime_err, parse_key_bundle, parse_optional_membership_id, parse_user_id_or_default,
};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{optional_str, require_str};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, verify_member_evidence,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{
    GenesisHash, MembershipId, PossessionDigest, RequestId, UserId,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle, LedgerStateSnapshot, MemberAdmission, Operation, Role,
    possession_digest, sign_ordinary_record_with_rng,
};
use loro_e2ee::{E2eeBackend, E2eeRuntime, RuntimeError};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::sync::Mutex as AsyncMutex;

static PENDING_ROLE_CHANGES_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();

const SET_ROLE_MAX_ATTEMPTS: usize = 3;

fn pending_role_changes_lock() -> &'static AsyncMutex<()> {
    PENDING_ROLE_CHANGES_LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn pending_role_change_key(workspace_id: &WorkspaceId, membership_id: &MembershipId) -> String {
    format!("{}:{}", workspace_id.0, hex::encode(membership_id))
}

fn role_label(role: Role) -> &'static str {
    match role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
        Role::Guest => "guest",
    }
}

/// Ensures a post-admission `SetRole` record chains onto the newly admitted
/// `AdmitMember` checkpoint (or a newer verified head that already includes the
/// admitted member), never onto a stale parent or fabricated sequence number.
fn resolve_post_admit_set_role_head(
    checkpoint: Option<([u8; 32], u64)>,
    admit_rec_hash: [u8; 32],
    pre_admit_length: Option<u64>,
    member_present_in_synced_snapshot: bool,
) -> PortResult<([u8; 32], u64)> {
    let (head, length) = checkpoint.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Conflict,
            "missing ledger checkpoint after AdmitMember; refusing to sign SetRole",
        )
    })?;
    if length == 0 {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "invalid zero ledger checkpoint length after AdmitMember; refusing to sign SetRole",
        ));
    }
    if let Some(pre) = pre_admit_length
        && length <= pre
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "stale ledger checkpoint after AdmitMember (length {length} <= pre-admit {pre}); refusing to sign SetRole on stale parent"
            ),
        ));
    }
    if head == admit_rec_hash {
        return Ok((head, length));
    }
    if member_present_in_synced_snapshot && pre_admit_length.is_none_or(|pre| length > pre) {
        return Ok((head, length));
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "ledger checkpoint head does not match AdmitMember record; refusing to sign SetRole",
    ))
}

/// Admission the caller is asking for; a resumed `SetRole` must match the
/// persisted intent on every field so a stale retry never rewrites a role.
struct AdmissionIntent<'a> {
    workspace_id: &'a WorkspaceId,
    membership_id: &'a MembershipId,
    user_id: &'a UserId,
    request_id: &'a RequestId,
    role: Role,
}

fn actor_of(snapshot: &LedgerStateSnapshot, device_id: &[u8; 32]) -> Option<(DeviceKind, Role)> {
    let device = snapshot.devices.get(device_id)?;
    let member = snapshot.members.get(&device.membership_id)?;
    Some((device.kind, member.role))
}

/// Ledger policy lets Admins admit but only a personal Owner device sign
/// `SetRole`, so a non-Member admission is refused before step 1 commits.
fn require_owner_for_role_assignment(
    actor: Option<(DeviceKind, Role)>,
    target: Role,
) -> PortResult<()> {
    if target == Role::Member || actor == Some((DeviceKind::Personal, Role::Owner)) {
        return Ok(());
    }
    Err(PortError::new(
        PortErrorKind::Forbidden,
        format!(
            "owner_required: only the workspace owner can admit a member as {}; admission was not submitted",
            role_label(target)
        ),
    ))
}

/// Authorizes resuming `SetRole` on an already-admitted member only when this
/// device persisted the same admission intent and the member still holds the
/// `Member` role `AdmitMember` grants (an Owner's later change is never overwritten).
fn authorize_set_role_resume(
    pending: Option<&PersistedPendingRoleChange>,
    intent: &AdmissionIntent<'_>,
    existing_user_id: &UserId,
    existing_role: Role,
) -> PortResult<()> {
    let conflict = |msg: &str| {
        PortError::new(
            PortErrorKind::Conflict,
            format!(
                "member {} is already admitted; {msg}",
                hex::encode(intent.membership_id)
            ),
        )
    };
    let Some(pending) = pending else {
        return Err(conflict(
            "no pending role change recorded for this admission",
        ));
    };
    let matches = pending.workspace_id == intent.workspace_id.0
        && pending.membership_id_hex == hex::encode(intent.membership_id)
        && pending.user_id_hex == hex::encode(intent.user_id)
        && pending.request_id_hex == hex::encode(intent.request_id)
        && pending.role == role_label(intent.role);
    if !matches {
        return Err(conflict(
            "pending role change does not match this admission request",
        ));
    }
    if existing_user_id != intent.user_id {
        return Err(conflict(
            "admitted user does not match this admission request",
        ));
    }
    if existing_role != Role::Member {
        return Err(conflict(&format!(
            "role changed to {} since admission; pending SetRole({}) superseded",
            role_label(existing_role),
            role_label(intent.role)
        )));
    }
    Ok(())
}

fn verify_admission_evidence(
    genesis: GenesisHash,
    request_id: RequestId,
    user_id: UserId,
    key_bundle: &KeyBundle,
    expires_at: Option<u64>,
    evidence_cbor: &[u8],
) -> PortResult<PossessionDigest> {
    let profile = ProtocolProfile::LODY_V1;
    let fields = MemberEvidenceFields {
        genesis,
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
    Ok(digest)
}

fn incomplete_role_change_error(
    membership_id: &MembershipId,
    role: Role,
    cause: &PortError,
) -> PortError {
    PortError::new(
        PortErrorKind::Conflict,
        format!(
            "incomplete_role_change: member {} admitted as member; pending SetRole({}) retained for retry: {}",
            hex::encode(membership_id),
            role_label(role),
            cause.message
        ),
    )
}

/// A failed `SetRole` attempt: `Retry` may be transient; `Abort` means the
/// pending intent no longer applies and is returned to the caller unchanged.
enum SetRoleAttemptError {
    Retry(PortError),
    Abort(PortError),
}

impl From<PortError> for SetRoleAttemptError {
    fn from(err: PortError) -> Self {
        Self::Retry(err)
    }
}

/// Where the admitted member stands before a `SetRole` attempt.
enum PostAdmitRole {
    Reached,
    NeedsSetRole,
    Superseded(PortError),
}

/// Re-checked after every ledger sync: `SetRole` only ever moves the member this
/// admission created from the `Member` role `AdmitMember` grants. Any other
/// role means an Owner decided since, and that decision is never overwritten.
fn classify_post_admit_member(
    member: Option<(&UserId, Role)>,
    expected_user: &UserId,
    membership_id: &MembershipId,
    target: Role,
) -> PostAdmitRole {
    let superseded = |msg: String| {
        PostAdmitRole::Superseded(PortError::new(
            PortErrorKind::Conflict,
            format!(
                "member {} {msg}; pending SetRole({}) superseded",
                hex::encode(membership_id),
                role_label(target)
            ),
        ))
    };
    match member {
        // Not yet visible after AdmitMember: head resolution decides whether to sign.
        None => PostAdmitRole::NeedsSetRole,
        Some((user, _)) if user != expected_user => {
            superseded("belongs to a different user than this admission".to_owned())
        }
        Some((_, role)) if role == target => PostAdmitRole::Reached,
        Some((_, Role::Member)) => PostAdmitRole::NeedsSetRole,
        Some((_, role)) => superseded(format!("role changed to {}", role_label(role))),
    }
}

async fn run_set_role_retries<F, Fut>(
    max_attempts: usize,
    membership_id: &MembershipId,
    role: Role,
    mut attempt_fn: F,
) -> PortResult<[u8; 32]>
where
    F: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<[u8; 32], SetRoleAttemptError>>,
{
    let attempts = max_attempts.max(1);
    let mut last_err: Option<PortError> = None;
    for attempt in 0..attempts {
        match attempt_fn(attempt).await {
            Ok(hash) => return Ok(hash),
            Err(SetRoleAttemptError::Abort(err)) => return Err(err),
            Err(SetRoleAttemptError::Retry(err)) => {
                if matches!(
                    err.kind,
                    PortErrorKind::Unauthorized | PortErrorKind::Forbidden
                ) {
                    return Err(incomplete_role_change_error(membership_id, role, &err));
                }
                last_err = Some(err);
            }
        }
    }
    let cause = last_err
        .unwrap_or_else(|| PortError::new(PortErrorKind::Conflict, "SetRole retry exhausted"));
    Err(incomplete_role_change_error(membership_id, role, &cause))
}

impl LoroE2eeRuntimeEngine {
    async fn persist_pending_role_change(
        &self,
        intent: &AdmissionIntent<'_>,
        admit_record_hash: Option<[u8; 32]>,
    ) -> PortResult<()> {
        let _guard = pending_role_changes_lock().lock().await;
        let mut map = load_pending_role_changes(self).await?;
        map.insert(
            pending_role_change_key(intent.workspace_id, intent.membership_id),
            PersistedPendingRoleChange {
                workspace_id: intent.workspace_id.0.clone(),
                membership_id_hex: hex::encode(intent.membership_id),
                user_id_hex: hex::encode(intent.user_id),
                request_id_hex: hex::encode(intent.request_id),
                role: role_label(intent.role).to_string(),
                admit_record_hash_hex: admit_record_hash.map(hex::encode),
            },
        );
        save_pending_role_changes(self, &map).await
    }

    async fn load_pending_role_change(
        &self,
        workspace_id: &WorkspaceId,
        membership_id: &MembershipId,
    ) -> PortResult<Option<PersistedPendingRoleChange>> {
        let _guard = pending_role_changes_lock().lock().await;
        let mut map = load_pending_role_changes(self).await?;
        Ok(map.remove(&pending_role_change_key(workspace_id, membership_id)))
    }

    async fn clear_pending_role_change(
        &self,
        workspace_id: &WorkspaceId,
        membership_id: &MembershipId,
    ) -> PortResult<()> {
        let _guard = pending_role_changes_lock().lock().await;
        let mut map = load_pending_role_changes(self).await?;
        if map
            .remove(&pending_role_change_key(workspace_id, membership_id))
            .is_some()
        {
            save_pending_role_changes(self, &map).await?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_set_role_with_retry(
        &self,
        workspace_id: &WorkspaceId,
        rt: &Arc<E2eeRuntime>,
        membership_id: MembershipId,
        user_id: UserId,
        role: Role,
        admit_rec_hash: [u8; 32],
        pre_admit_length: Option<u64>,
    ) -> PortResult<[u8; 32]> {
        let superseded = AtomicBool::new(false);
        let result = run_set_role_retries(SET_ROLE_MAX_ATTEMPTS, &membership_id, role, |_| async {
            let snapshot = rt
                .sync_ledger()
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            let member = snapshot
                .members
                .get(&membership_id)
                .map(|member| (&member.user_id, member.role));
            match classify_post_admit_member(member, &user_id, &membership_id, role) {
                PostAdmitRole::Reached => return Ok(admit_rec_hash),
                PostAdmitRole::Superseded(err) => {
                    superseded.store(true, Ordering::Relaxed);
                    return Err(SetRoleAttemptError::Abort(err));
                }
                PostAdmitRole::NeedsSetRole => {}
            }
            let member_present = snapshot.members.contains_key(&membership_id);
            let custody = self.unseal_workspace_custody(workspace_id).await?;
            let (head_hash, expected_head_seq) = resolve_post_admit_set_role_head(
                custody.checkpoint,
                admit_rec_hash,
                pre_admit_length,
                member_present,
            )?;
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
            let verified = rt
                .sync_ledger()
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            if verified
                .members
                .get(&membership_id)
                .is_none_or(|member| member.role != role)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "SetRole record was not reflected in verified ledger",
                )
                .into());
            }
            Ok(set_role_hash)
        })
        .await;
        if result.is_ok() || superseded.load(Ordering::Relaxed) {
            drop(
                self.clear_pending_role_change(workspace_id, &membership_id)
                    .await,
            );
        }
        result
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
        let needs_set_role = role != Role::Member;
        let intent = AdmissionIntent {
            workspace_id,
            membership_id: &membership_id,
            user_id: &user_id,
            request_id: &request_id,
            role,
        };
        let pre_snapshot = rt
            .sync_ledger()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let pre_custody = self.unseal_workspace_custody(workspace_id).await?;
        let pre_admit_length = pre_custody.checkpoint.map(|(_, len)| len);
        require_owner_for_role_assignment(actor_of(&pre_snapshot, &pre_custody.device_id), role)?;

        if needs_set_role && let Some(existing) = pre_snapshot.members.get(&membership_id) {
            let pending = self
                .load_pending_role_change(workspace_id, &membership_id)
                .await?;
            if existing.role == role {
                if pending.is_some() {
                    drop(
                        self.clear_pending_role_change(workspace_id, &membership_id)
                            .await,
                    );
                }
                let (head_hash, _) = pre_custody.checkpoint.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Conflict,
                        "missing ledger checkpoint head for existing member",
                    )
                })?;
                return Ok(head_hash);
            }
            if let Err(err) = authorize_set_role_resume(
                pending.as_ref(),
                &intent,
                &existing.user_id,
                existing.role,
            ) {
                if pending.is_some() && existing.role != Role::Member {
                    drop(
                        self.clear_pending_role_change(workspace_id, &membership_id)
                            .await,
                    );
                }
                return Err(err);
            }
            verify_admission_evidence(
                pre_custody.scope.group_id,
                request_id,
                user_id,
                &key_bundle,
                expires_at,
                evidence_cbor,
            )?;
            let (resume_hash, _) = pre_custody.checkpoint.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "missing ledger checkpoint head for pending SetRole retry",
                )
            })?;
            return self
                .apply_set_role_with_retry(
                    workspace_id,
                    &rt,
                    membership_id,
                    user_id,
                    role,
                    resume_hash,
                    None,
                )
                .await;
        }

        // Record the intended post-admission role durably before submitting AdmitMember
        // so a transient step-2 failure never silently leaves an intended Guest as Member.
        if needs_set_role {
            self.persist_pending_role_change(&intent, None).await?;
        }

        let cloud_rpc = self.cloud_rpc();
        let admit_result =
            if let (Some(cred_hash), Some(cloud)) = (credential_hash_hex, cloud_rpc.as_ref()) {
                let (head_hash, _) = pre_custody.checkpoint.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Conflict,
                        "missing ledger checkpoint head for member admission",
                    )
                })?;
                let profile = ProtocolProfile::LODY_V1;
                let digest = verify_admission_evidence(
                    pre_custody.scope.group_id,
                    request_id,
                    user_id,
                    &key_bundle,
                    expires_at,
                    evidence_cbor,
                )?;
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
                let signature_seed = pre_custody.signature_seed();
                let (record_cbor, hash) = sign_ordinary_record_with_rng(
                    &signature_seed,
                    &pre_custody.device_id,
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
                self.record_member_admission(workspace_id, &request_id, &head_hash)
                    .await?;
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
                    Err(PortError::new(
                        PortErrorKind::Conflict,
                        "member admission unconfirmed",
                    ))
                } else {
                    Ok(hash)
                }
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
                .map_err(|e| self.handle_runtime_err(workspace_id, e))
            };

        let rec_hash = match admit_result {
            Ok(hash) => hash,
            Err(err) => {
                if needs_set_role
                    && matches!(
                        err.kind,
                        PortErrorKind::InvalidInput
                            | PortErrorKind::Forbidden
                            | PortErrorKind::Unauthorized
                    )
                {
                    drop(
                        self.clear_pending_role_change(workspace_id, &membership_id)
                            .await,
                    );
                }
                return Err(err);
            }
        };

        if needs_set_role {
            // AdmitMember is committed: a failed marker update must not skip step 2.
            // The pre-admission marker still binds this intent for a later resume.
            drop(
                self.persist_pending_role_change(&intent, Some(rec_hash))
                    .await,
            );
            return self
                .apply_set_role_with_retry(
                    workspace_id,
                    &rt,
                    membership_id,
                    user_id,
                    role,
                    rec_hash,
                    pre_admit_length,
                )
                .await;
        }

        if let Err(err) = rt.sync_ledger().await {
            return Err(self.handle_runtime_err(workspace_id, err));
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_member_admission_requires_personal_owner_before_admit() {
        // Admin may admit ordinary Members, but cannot complete SetRole, so a
        // Guest/Admin invite by an Admin must fail before AdmitMember commits.
        let admin = Some((DeviceKind::Personal, Role::Admin));
        assert!(require_owner_for_role_assignment(admin, Role::Member).is_ok());
        for target in [Role::Guest, Role::Admin] {
            let err = require_owner_for_role_assignment(admin, target)
                .expect_err("admin must not start a two-step role admission");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert!(err.message.contains("owner_required"));
        }
        assert!(
            require_owner_for_role_assignment(
                Some((DeviceKind::Personal, Role::Owner)),
                Role::Guest
            )
            .is_ok()
        );
        assert!(
            require_owner_for_role_assignment(
                Some((DeviceKind::Machine, Role::Owner)),
                Role::Guest
            )
            .is_err()
        );
        assert!(require_owner_for_role_assignment(None, Role::Guest).is_err());
    }

    #[test]
    fn set_role_resume_requires_matching_persisted_intent_and_untouched_member_role() {
        let ws = WorkspaceId("ws-1".to_owned());
        let membership: MembershipId = [0x01; 16];
        let user: UserId = [0x02; 32];
        let request: RequestId = [0x03; 16];
        let intent = AdmissionIntent {
            workspace_id: &ws,
            membership_id: &membership,
            user_id: &user,
            request_id: &request,
            role: Role::Guest,
        };
        let pending = PersistedPendingRoleChange {
            workspace_id: ws.0.clone(),
            membership_id_hex: hex::encode(membership),
            user_id_hex: hex::encode(user),
            request_id_hex: hex::encode(request),
            role: "guest".to_owned(),
            admit_record_hash_hex: None,
        };

        assert!(authorize_set_role_resume(Some(&pending), &intent, &user, Role::Member).is_ok());
        // A retry without this device's persisted intent never rewrites a role.
        assert!(authorize_set_role_resume(None, &intent, &user, Role::Member).is_err());
        // A different admission request for the same membership is rejected.
        let other_request = PersistedPendingRoleChange {
            request_id_hex: hex::encode([0x09u8; 16]),
            ..pending.clone()
        };
        assert!(
            authorize_set_role_resume(Some(&other_request), &intent, &user, Role::Member).is_err()
        );
        let other_role = PersistedPendingRoleChange {
            role: "admin".to_owned(),
            ..pending.clone()
        };
        assert!(
            authorize_set_role_resume(Some(&other_role), &intent, &user, Role::Member).is_err()
        );
        // The admitted member belongs to another user.
        assert!(
            authorize_set_role_resume(Some(&pending), &intent, &[0x0a; 32], Role::Member).is_err()
        );
        // The Owner already changed the role after admission: never overwrite it.
        let err = authorize_set_role_resume(Some(&pending), &intent, &user, Role::Admin)
            .expect_err("owner's later role change must win");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("superseded"));
    }

    #[test]
    fn resolve_post_admit_set_role_head_rejects_missing_or_stale_checkpoint() {
        let stale_head = [0x11u8; 32];
        let admit_hash = [0x22u8; 32];

        // Missing checkpoint must never fabricate (rec_hash, 1).
        assert!(resolve_post_admit_set_role_head(None, admit_hash, Some(3), true).is_err());
        // Zero sequence is never valid after AdmitMember.
        assert!(
            resolve_post_admit_set_role_head(Some((admit_hash, 0)), admit_hash, None, true)
                .is_err()
        );
        // Stale parent (length did not advance past pre-admit length) must be rejected.
        let err =
            resolve_post_admit_set_role_head(Some((stale_head, 3)), admit_hash, Some(3), true)
                .expect_err("stale parent must be rejected");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("stale"));

        // Mismatched head when synced snapshot does not contain the member must be rejected.
        assert!(
            resolve_post_admit_set_role_head(Some((stale_head, 4)), admit_hash, Some(3), false)
                .is_err()
        );
    }

    #[test]
    fn resolve_post_admit_set_role_head_accepts_admit_head_or_newer_verified_head() {
        let admit_hash = [0x22u8; 32];
        let newer_head = [0x33u8; 32];

        // Exact post-admit checkpoint.
        assert_eq!(
            resolve_post_admit_set_role_head(Some((admit_hash, 4)), admit_hash, Some(3), false)
                .expect("exact admit head should be accepted"),
            (admit_hash, 4)
        );
        // Concurrent commit after AdmitMember when synced snapshot confirms the member exists.
        assert_eq!(
            resolve_post_admit_set_role_head(Some((newer_head, 5)), admit_hash, Some(3), true)
                .expect("newer verified head with member present should be accepted"),
            (newer_head, 5)
        );
    }

    #[test]
    fn set_role_retry_never_overwrites_a_role_an_owner_changed_after_admission() {
        let membership: MembershipId = [0x05; 16];
        let user: UserId = [0x06; 32];
        let target = Role::Admin;
        assert!(matches!(
            classify_post_admit_member(Some((&user, Role::Member)), &user, &membership, target),
            PostAdmitRole::NeedsSetRole
        ));
        assert!(matches!(
            classify_post_admit_member(Some((&user, Role::Admin)), &user, &membership, target),
            PostAdmitRole::Reached
        ));
        assert!(matches!(
            classify_post_admit_member(None, &user, &membership, target),
            PostAdmitRole::NeedsSetRole
        ));
        // Another Owner made the member a Guest while this retry was pending.
        let PostAdmitRole::Superseded(err) =
            classify_post_admit_member(Some((&user, Role::Guest)), &user, &membership, target)
        else {
            panic!("an Owner's later Guest decision must stop the Admin retry");
        };
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("superseded"));
        // The membership now belongs to a different user.
        assert!(matches!(
            classify_post_admit_member(
                Some((&[0x07; 32], Role::Member)),
                &user,
                &membership,
                target
            ),
            PostAdmitRole::Superseded(_)
        ));
    }

    #[tokio::test]
    async fn run_set_role_retries_stops_at_once_when_the_intent_is_superseded() {
        let member: MembershipId = [0xef; 16];
        let mut calls = 0usize;
        let err = run_set_role_retries(3, &member, Role::Admin, |_| {
            calls += 1;
            async {
                Err(SetRoleAttemptError::Abort(PortError::new(
                    PortErrorKind::Conflict,
                    "role changed to guest; pending SetRole(admin) superseded",
                )))
            }
        })
        .await
        .expect_err("a superseded intent is never retried");
        assert_eq!(calls, 1);
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("superseded"));
        assert!(!err.message.contains("incomplete_role_change"));
    }

    #[tokio::test]
    async fn run_set_role_retries_recovers_on_transient_failure() {
        let member: MembershipId = [0xab; 16];
        let mut calls = 0usize;
        let expected_hash = [0x44u8; 32];

        let hash = run_set_role_retries(3, &member, Role::Guest, |attempt| {
            calls += 1;
            async move {
                if attempt == 0 {
                    Err(SetRoleAttemptError::Retry(PortError::new(
                        PortErrorKind::Conflict,
                        "transient head conflict",
                    )))
                } else {
                    Ok(expected_hash)
                }
            }
        })
        .await
        .expect("should succeed on second attempt");

        assert_eq!(calls, 2);
        assert_eq!(hash, expected_hash);
    }

    #[tokio::test]
    async fn run_set_role_retries_surfaces_incomplete_demotion_when_exhausted() {
        let member: MembershipId = [0xcd; 16];
        let mut calls = 0usize;

        let err = run_set_role_retries(3, &member, Role::Guest, |_| {
            calls += 1;
            async {
                Err(SetRoleAttemptError::Retry(PortError::new(
                    PortErrorKind::Unavailable,
                    "relay down",
                )))
            }
        })
        .await
        .expect_err("exhausted retries should return explicit incomplete_role_change");

        assert_eq!(calls, 3);
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("incomplete_role_change"));
        assert!(err.message.contains("guest"));
        assert!(err.message.contains(&hex::encode(member)));
    }
}
