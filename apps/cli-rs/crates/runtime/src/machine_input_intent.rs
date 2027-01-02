//! Machine-authored `ExecutionIntentV2` signing and synced-turn verification for
//! encrypted workspaces, matching TS `signMachineInput` (`workspace-legacy.ts`),
//! `makeVerifiedExecutionIntent` (`execution-intent-verification.ts`), and
//! `resolveDerivationOrigin` (`agent-execution.ts`).

use crate::DaemonRuntime;
use crate::e2ee_gateway::e2ee_trust::ContinuationSourceTurn;
use crate::e2ee_gateway::{
    E2eeLedgerClaimStatus, E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort,
    MachineAuthFailure,
};
use lody_core::{
    ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MachineExecutionAllowReason,
};
use lody_ports::{
    DataPlaneSyncPort, EnginePort, LocalProjectId, LoroPendingUserTurn, MachineId, PortError,
    PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub(crate) const E2EE_REFUSAL_SIGNATURE_MISSING: &str = "e2ee_signature_missing: This encrypted turn has no signature, so it will not run. Send it again.";
pub(crate) const E2EE_REFUSAL_SIGNATURE_INVALID: &str =
    "e2ee_signature_invalid: This encrypted turn does not match its signature, so it will not run.";
pub(crate) const E2EE_REFUSAL_MACHINE_NOT_SHARED: &str =
    "e2ee_machine_not_shared: 机器或本地项目未共享，请联系机器所有者。";
pub(crate) const E2EE_REFUSAL_MACHINE_NOT_MEMBER: &str = "e2ee_machine_not_member: This machine is no longer a member of this encrypted workspace, so it cannot run this turn.";
pub(crate) const E2EE_REFUSAL_SENDER_NOT_AUTHORIZED: &str = "e2ee_sender_not_authorized: The sender is not authorized to run turns in this encrypted workspace now, so this turn will not run.";

/// Structured decision for synced encrypted turn authorization, matching TS
/// `makeVerifiedExecutionIntent` (`Authorized` / `PendingEvidence` / `Refused`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TurnAuthDecision {
    Authorized {
        requester_user_id: String,
        signed_input: Option<Value>,
    },
    PendingEvidence,
    Refused {
        code: &'static str,
        message: &'static str,
    },
}

impl TurnAuthDecision {
    fn from_failure(failure: MachineAuthFailure) -> Self {
        match failure {
            MachineAuthFailure::Unavailable => Self::PendingEvidence,
            MachineAuthFailure::MachineNotShared => {
                Self::refused("e2ee_machine_not_shared", E2EE_REFUSAL_MACHINE_NOT_SHARED)
            }
            MachineAuthFailure::MachineNotMember => {
                Self::refused("e2ee_machine_not_member", E2EE_REFUSAL_MACHINE_NOT_MEMBER)
            }
            MachineAuthFailure::SenderNotAuthorized => Self::refused(
                "e2ee_sender_not_authorized",
                E2EE_REFUSAL_SENDER_NOT_AUTHORIZED,
            ),
        }
    }

    fn refused(code: &'static str, message: &'static str) -> Self {
        Self::Refused { code, message }
    }
}

/// Validated `derivedFrom` pointer matching TS `derivedFromSchema` (`{ sessionId, userTurnId }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivationOriginRef {
    pub session_id: String,
    pub user_turn_id: String,
}

impl DerivationOriginRef {
    pub fn to_json(&self) -> Value {
        json!({
            "sessionId": self.session_id,
            "userTurnId": self.user_turn_id,
        })
    }
}

/// Validated `scheduleRun` metadata matching TS `ScheduleAuthorizationRequestSchema.extend({ turnId })`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleRunRef {
    pub schedule_id: String,
    pub definition_fingerprint: String,
    pub manual_run_key: Option<String>,
    pub turn_id: String,
}

/// Result of cryptographically verifying a stored user turn's `e2eeIntent` and metadata shapes.
#[derive(Debug, Clone)]
pub struct VerifiedStoredTurnIntent {
    pub kind: IntentKind,
    pub device: E2eeLedgerDeviceRecord,
    pub is_self_device: bool,
    pub derived_from: Option<DerivationOriginRef>,
    pub schedule_run: Option<ScheduleRunRef>,
    pub signed_input: Value,
}

fn is_hex_64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_derived_from(value: &Value) -> Option<DerivationOriginRef> {
    let obj = value.as_object()?;
    if obj.len() != 2 {
        return None;
    }
    let session_id = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)?;
    let user_turn_id = obj
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)?;
    Some(DerivationOriginRef {
        session_id: session_id.to_owned(),
        user_turn_id: user_turn_id.to_owned(),
    })
}

fn parse_schedule_run(value: &Value, expected_turn_id: &str) -> Option<ScheduleRunRef> {
    let obj = value.as_object()?;
    let schedule_id = obj
        .get("scheduleId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)?;
    let definition_fingerprint = obj
        .get("definitionFingerprint")
        .and_then(Value::as_str)
        .filter(|s| is_hex_64(s))?;
    let manual_run_key = match obj.get("manualRunKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_hex_64(s) => Some(s.clone()),
        Some(_) => return None,
    };
    let turn_id = obj
        .get("turnId")
        .and_then(Value::as_str)
        .filter(|s| *s == expected_turn_id)?;
    Some(ScheduleRunRef {
        schedule_id: schedule_id.to_owned(),
        definition_fingerprint: definition_fingerprint.to_owned(),
        manual_run_key,
        turn_id: turn_id.to_owned(),
    })
}

/// Computes the canonical SHA-256 execution-intent digest matching TS `turnExecutionDigest`.
pub(crate) fn turn_execution_digest(
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
) -> PortResult<[u8; 32]> {
    let canonical = lody_core::turn_execution_content(input_config, derived_from, schedule_run)?;
    Ok(Sha256::digest(canonical.as_bytes()).into())
}

/// Single shared verifier for stored user-turn `ExecutionIntentV2` records, used by both
/// `lody-runtime` synced-turn / delegation verification and `lody`'s `ControllerProvenanceAdapter`.
///
/// Enforces:
/// - valid `ExecutionIntentV2` (`MemberMessage` or `MachineDerived`, or `MemberMessage`-only when
///   `require_member_message` is true);
/// - `MachineDerived` strictly signed by this machine's own device;
/// - `derivedFrom` strictly `{ sessionId, userTurnId }` and only allowed on this machine's own
///   `MachineDerived` turns (never on `MemberMessage` or combined with `scheduleRun`);
/// - `scheduleRun` matching TS `ScheduleAuthorizationRequestSchema` with `turnId == user_turn_id`;
/// - active non-recovery signer device and verified ledger position/head;
/// - cryptographic signature over `turn_execution_content(inputConfig, derivedFrom, scheduleRun)`.
#[allow(clippy::too_many_arguments)]
pub fn verify_stored_turn_intent(
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    genesis: [u8; 32],
    local_machine_id: &MachineId,
    session_id: &str,
    user_turn_id: &str,
    turn_entry: &Value,
    require_member_message: bool,
) -> PortResult<Option<VerifiedStoredTurnIntent>> {
    let Some(encoded) = turn_entry
        .get("e2eeIntent")
        .or_else(|| turn_entry.get("e2ee_intent"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let Ok(record) = ExecutionIntentV2::decode_base64url(encoded) else {
        return Ok(None);
    };
    if !matches!(
        record.kind,
        IntentKind::MemberMessage | IntentKind::MachineDerived
    ) {
        return Ok(None);
    }
    if require_member_message && record.kind != IntentKind::MemberMessage {
        return Ok(None);
    }

    let is_self_device =
        trust.local_machine_device_id(workspace_id)? == Some(record.signer_device_id);

    let raw_derived_from = turn_entry.get("derivedFrom").filter(|v| !v.is_null());
    let derived_from = match raw_derived_from {
        None => None,
        Some(raw) => {
            if !is_self_device || record.kind != IntentKind::MachineDerived {
                return Ok(None);
            }
            let Some(parsed) = parse_derived_from(raw) else {
                return Ok(None);
            };
            Some(parsed)
        }
    };

    let raw_schedule_run = turn_entry.get("scheduleRun").filter(|v| !v.is_null());
    let schedule_run = match raw_schedule_run {
        None => None,
        Some(raw) => {
            if derived_from.is_some() {
                return Ok(None);
            }
            let Some(parsed) = parse_schedule_run(raw, user_turn_id) else {
                return Ok(None);
            };
            Some(parsed)
        }
    };

    let Some(device) = trust.resolve_device(workspace_id, &record.signer_device_id)? else {
        return Ok(None);
    };
    if device.revoked || device.is_recovery {
        return Ok(None);
    }
    if trust.classify_ledger_claim(workspace_id, record.ledger_position, &record.ledger_head)?
        == E2eeLedgerClaimStatus::Conflict
    {
        return Ok(None);
    }
    let Some(input_config) = turn_entry.get("inputConfig").filter(|v| v.is_object()) else {
        return Ok(None);
    };
    let Ok(signed_input) = lody_core::turn_execution_input_value(input_config) else {
        return Ok(None);
    };
    let Ok(content_digest) =
        turn_execution_digest(input_config, raw_derived_from, raw_schedule_run)
    else {
        return Ok(None);
    };
    let subject = ExecutionIntentSubject {
        kind: record.kind,
        genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: local_machine_id.0.clone(),
        scope: session_id.to_owned(),
        message_id: user_turn_id.to_owned(),
        content_digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    if record.verify(&device.signing_public_key, &subject).is_err() {
        return Ok(None);
    }
    Ok(Some(VerifiedStoredTurnIntent {
        kind: record.kind,
        device,
        is_self_device,
        derived_from,
        schedule_run,
        signed_input,
    }))
}

fn collect_project_ids_from_lookup<'a>(
    get_meta: impl Fn(&str) -> Option<&'a Value>,
    input_config: Option<&Value>,
) -> Vec<LocalProjectId> {
    let mut ids = BTreeSet::new();
    let mut push_str = |val: Option<&Value>| {
        if let Some(id) = val
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            ids.insert(id.to_owned());
        }
    };
    push_str(get_meta("localProjectId"));
    if let Some(proj) = get_meta("project").and_then(Value::as_object) {
        push_str(proj.get("localProjectId"));
    }
    if let Some(wt) = get_meta("worktree").and_then(Value::as_object) {
        push_str(wt.get("localProjectId"));
    }
    if let Some(cfg) = input_config.and_then(Value::as_object) {
        push_str(cfg.get("localProjectId"));
    }
    ids.into_iter().map(LocalProjectId).collect()
}

/// Extracts every distinct local project id touched by a session's metadata map or turn config.
pub(crate) fn extract_touched_local_project_ids(
    meta_fields: Option<&serde_json::Map<String, Value>>,
    input_config: Option<&Value>,
) -> Vec<LocalProjectId> {
    collect_project_ids_from_lookup(|k| meta_fields.and_then(|m| m.get(k)), input_config)
}

/// Extracts every distinct local project id touched by a `BTreeMap` of session metadata fields.
pub(crate) fn extract_touched_local_project_ids_btree(
    meta_fields: Option<&BTreeMap<String, Value>>,
    input_config: Option<&Value>,
) -> Vec<LocalProjectId> {
    collect_project_ids_from_lookup(|k| meta_fields.and_then(|m| m.get(k)), input_config)
}

fn read_user_turn_entry_sync(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    user_turn_id: &str,
) -> Option<Value> {
    let find_in = |entries: Vec<Value>| {
        entries.into_iter().rev().find(|entry| {
            entry.get("role").and_then(Value::as_str) == Some("user")
                && entry
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id == user_turn_id)
        })
    };
    let is_roost = data_plane
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten()
        .and_then(|fields| {
            fields
                .get("historyBackend")
                .and_then(Value::as_str)
                .map(|b| b == "roost")
        })
        .unwrap_or(false);
    if is_roost {
        return match data_plane.roost_read_raw_entry(workspace_id, session_id, user_turn_id) {
            Ok(Some(entry)) if entry.get("role").and_then(Value::as_str) == Some("user") => {
                Some(entry)
            }
            Ok(None) => None,
            // Mixed user/non-user duplicate ID or read error: keep exact reverse-scan semantics.
            Ok(Some(_)) | Err(_) => data_plane
                .read_history_entries(workspace_id, session_id, true)
                .ok()
                .and_then(find_in),
        };
    }
    data_plane
        .read_history_entries(workspace_id, session_id, false)
        .ok()
        .and_then(find_in)
}

async fn authorize_device_for_targets(
    gateway: &E2eeRemoteRpcGateway,
    workspace_id: &WorkspaceId,
    trust_state: &crate::e2ee_gateway::E2eeWorkspaceTrustState,
    device: &E2eeLedgerDeviceRecord,
    local_project_ids: &[LocalProjectId],
) -> PortResult<MachineExecutionAllowReason> {
    let genesis = hex::encode(trust_state.genesis);
    // Boxed so that the futures of every session command do not grow with the gate's state.
    let authorize = |project| {
        Box::pin(gateway.authorize_schedule_signer(
            workspace_id,
            &genesis,
            &device.device_id,
            project,
        ))
    };
    if local_project_ids.is_empty() {
        return authorize(None).await;
    }
    let mut reason = MachineExecutionAllowReason::Owner;
    for project_id in local_project_ids {
        let project_reason = authorize(Some(project_id)).await?;
        if !matches!(project_reason, MachineExecutionAllowReason::Owner) {
            reason = project_reason;
        }
    }
    Ok(reason)
}

/// Signs a machine-authored user turn in an encrypted workspace using the TS
/// `turn_execution_content` digest (`inputConfig`, `derivedFrom`, `scheduleRun`).
///
/// - Preserves any non-empty `existing_intent` untouched (never overwrites a member signature).
/// - Returns `Ok(None)` in plaintext workspaces.
/// - Fails closed when the workspace security mode is `Unknown`, when targeting another machine,
///   or when the machine's E2EE signing key / verified ledger is unavailable.
#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_sign_machine_turn_input(
    engine: &dyn EnginePort,
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    local_machine_id: &MachineId,
    target_machine_id: &str,
    session_id: &str,
    user_turn_id: &str,
    input_config: &Value,
    derived_from: Option<&Value>,
    schedule_run: Option<&Value>,
    existing_intent: Option<&str>,
) -> PortResult<Option<String>> {
    if let Some(existing) = existing_intent.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(existing.to_owned()));
    }
    match engine.read_workspace_security_mode(workspace_id)? {
        WorkspaceSecurityMode::Plaintext => Ok(None),
        WorkspaceSecurityMode::Unknown => Err(PortError::machine_signing_unavailable(
            "e2ee_signature_unavailable",
        )),
        WorkspaceSecurityMode::Encrypted { .. } => {
            if target_machine_id != local_machine_id.0 && derived_from.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_derivation_cross_machine_unsupported",
                ));
            }
            let target_mid = MachineId(target_machine_id.to_owned());
            let digest = turn_execution_digest(input_config, derived_from, schedule_run)?;
            let encoded = trust.sign_machine_input(
                workspace_id,
                &target_mid,
                session_id,
                user_turn_id,
                digest,
            )?;
            if encoded.trim().is_empty() {
                return Err(PortError::machine_signing_unavailable(
                    "e2ee_signature_unavailable",
                ));
            }
            Ok(Some(encoded))
        }
    }
}

async fn authorize_device_for_targets_typed(
    gateway: &E2eeRemoteRpcGateway,
    workspace_id: &WorkspaceId,
    trust_state: &crate::e2ee_gateway::E2eeWorkspaceTrustState,
    device: &E2eeLedgerDeviceRecord,
    local_project_ids: &[LocalProjectId],
) -> Result<MachineExecutionAllowReason, MachineAuthFailure> {
    if local_project_ids.is_empty() {
        return gateway
            .authorize_turn_signer(workspace_id, trust_state, device, None)
            .await;
    }
    let mut reason = MachineExecutionAllowReason::Owner;
    for project_id in local_project_ids {
        let project_reason = gateway
            .authorize_turn_signer(workspace_id, trust_state, device, Some(project_id))
            .await?;
        if !matches!(project_reason, MachineExecutionAllowReason::Owner) {
            reason = project_reason;
        }
    }
    Ok(reason)
}

enum StoredTurnAuthStep {
    Verified(Box<VerifiedStoredTurnIntent>),
    PendingEvidence,
    Refused {
        code: &'static str,
        message: &'static str,
    },
}

fn classify_trust_read_err(err: &PortError) -> StoredTurnAuthStep {
    if err.disposition() == lody_ports::ErrorDisposition::AuthRevoked {
        StoredTurnAuthStep::Refused {
            code: "e2ee_machine_not_member",
            message: E2EE_REFUSAL_MACHINE_NOT_MEMBER,
        }
    } else {
        StoredTurnAuthStep::PendingEvidence
    }
}

#[allow(clippy::too_many_arguments)]
async fn verify_stored_turn_intent_with_refresh(
    trust: &dyn E2eeWorkspaceTrustPort,
    workspace_id: &WorkspaceId,
    mut trust_state: crate::e2ee_gateway::E2eeWorkspaceTrustState,
    local_machine_id: &MachineId,
    session_id: &str,
    user_turn_id: &str,
    turn_entry: &Value,
    require_member_message: bool,
    refreshed: &mut bool,
) -> (
    crate::e2ee_gateway::E2eeWorkspaceTrustState,
    StoredTurnAuthStep,
) {
    let Some(encoded) = turn_entry
        .get("e2eeIntent")
        .or_else(|| turn_entry.get("e2ee_intent"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_missing",
                message: E2EE_REFUSAL_SIGNATURE_MISSING,
            },
        );
    };
    let Ok(record) = ExecutionIntentV2::decode_base64url(encoded) else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    };
    if !matches!(
        record.kind,
        IntentKind::MemberMessage | IntentKind::MachineDerived
    ) || (require_member_message && record.kind != IntentKind::MemberMessage)
    {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    }

    let local_device_id = match trust.local_machine_device_id(workspace_id) {
        Ok(Some(id)) => id,
        Ok(None) => {
            return (
                trust_state,
                StoredTurnAuthStep::Refused {
                    code: "e2ee_machine_not_member",
                    message: E2EE_REFUSAL_MACHINE_NOT_MEMBER,
                },
            );
        }
        Err(err) => return (trust_state, classify_trust_read_err(&err)),
    };
    let is_self_device = local_device_id == record.signer_device_id;

    let raw_derived_from = turn_entry.get("derivedFrom").filter(|v| !v.is_null());
    let derived_from = match raw_derived_from {
        None => None,
        Some(raw) => {
            if !is_self_device || record.kind != IntentKind::MachineDerived {
                return (
                    trust_state,
                    StoredTurnAuthStep::Refused {
                        code: "e2ee_signature_invalid",
                        message: E2EE_REFUSAL_SIGNATURE_INVALID,
                    },
                );
            }
            let Some(parsed) = parse_derived_from(raw) else {
                return (
                    trust_state,
                    StoredTurnAuthStep::Refused {
                        code: "e2ee_signature_invalid",
                        message: E2EE_REFUSAL_SIGNATURE_INVALID,
                    },
                );
            };
            Some(parsed)
        }
    };

    let raw_schedule_run = turn_entry.get("scheduleRun").filter(|v| !v.is_null());
    let schedule_run = match raw_schedule_run {
        None => None,
        Some(raw) => {
            if derived_from.is_some() {
                return (
                    trust_state,
                    StoredTurnAuthStep::Refused {
                        code: "e2ee_signature_invalid",
                        message: E2EE_REFUSAL_SIGNATURE_INVALID,
                    },
                );
            }
            let Some(parsed) = parse_schedule_run(raw, user_turn_id) else {
                return (
                    trust_state,
                    StoredTurnAuthStep::Refused {
                        code: "e2ee_signature_invalid",
                        message: E2EE_REFUSAL_SIGNATURE_INVALID,
                    },
                );
            };
            Some(parsed)
        }
    };

    let mut device = match trust.resolve_device(workspace_id, &record.signer_device_id) {
        Ok(dev) => dev,
        Err(err) => return (trust_state, classify_trust_read_err(&err)),
    };
    if device.is_none() && !*refreshed {
        *refreshed = true;
        if let Err(err) = trust.refresh_ledger(workspace_id).await {
            return (trust_state, classify_trust_read_err(&err));
        }
        trust_state = match trust.workspace_trust(workspace_id) {
            Ok(Some(state)) => state,
            Ok(None) => return (trust_state, StoredTurnAuthStep::PendingEvidence),
            Err(err) => return (trust_state, classify_trust_read_err(&err)),
        };
        device = match trust.resolve_device(workspace_id, &record.signer_device_id) {
            Ok(dev) => dev,
            Err(err) => return (trust_state, classify_trust_read_err(&err)),
        };
    }
    let Some(device) = device else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_sender_not_authorized",
                message: E2EE_REFUSAL_SENDER_NOT_AUTHORIZED,
            },
        );
    };
    if device.revoked || device.is_recovery {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_sender_not_authorized",
                message: E2EE_REFUSAL_SENDER_NOT_AUTHORIZED,
            },
        );
    }
    match trust.is_device_guest(workspace_id, &device.device_id) {
        Ok(true) => {
            return (
                trust_state,
                StoredTurnAuthStep::Refused {
                    code: "e2ee_sender_not_authorized",
                    message: E2EE_REFUSAL_SENDER_NOT_AUTHORIZED,
                },
            );
        }
        Ok(false) => {}
        Err(err) => return (trust_state, classify_trust_read_err(&err)),
    }

    let mut claim_status = match trust.classify_ledger_claim(
        workspace_id,
        record.ledger_position,
        &record.ledger_head,
    ) {
        Ok(status) => status,
        Err(err) => return (trust_state, classify_trust_read_err(&err)),
    };
    if claim_status == E2eeLedgerClaimStatus::Unknown && !*refreshed {
        *refreshed = true;
        if let Err(err) = trust.refresh_ledger(workspace_id).await {
            return (trust_state, classify_trust_read_err(&err));
        }
        trust_state = match trust.workspace_trust(workspace_id) {
            Ok(Some(state)) => state,
            Ok(None) => return (trust_state, StoredTurnAuthStep::PendingEvidence),
            Err(err) => return (trust_state, classify_trust_read_err(&err)),
        };
        claim_status = match trust.classify_ledger_claim(
            workspace_id,
            record.ledger_position,
            &record.ledger_head,
        ) {
            Ok(status) => status,
            Err(err) => return (trust_state, classify_trust_read_err(&err)),
        };
    }
    if claim_status == E2eeLedgerClaimStatus::Conflict {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    }

    let Some(input_config) = turn_entry.get("inputConfig").filter(|v| v.is_object()) else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    };
    let Ok(signed_input) = lody_core::turn_execution_input_value(input_config) else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    };
    let Ok(content_digest) =
        turn_execution_digest(input_config, raw_derived_from, raw_schedule_run)
    else {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    };
    let subject = ExecutionIntentSubject {
        kind: record.kind,
        genesis: trust_state.genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: local_machine_id.0.clone(),
        scope: session_id.to_owned(),
        message_id: user_turn_id.to_owned(),
        content_digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    if record.verify(&device.signing_public_key, &subject).is_err() {
        return (
            trust_state,
            StoredTurnAuthStep::Refused {
                code: "e2ee_signature_invalid",
                message: E2EE_REFUSAL_SIGNATURE_INVALID,
            },
        );
    }
    (
        trust_state,
        StoredTurnAuthStep::Verified(Box::new(VerifiedStoredTurnIntent {
            kind: record.kind,
            device,
            is_self_device,
            derived_from,
            schedule_run,
            signed_input,
        })),
    )
}

/// Verifies a synced encrypted user turn's stored `e2eeIntent`, validates `derivedFrom` /
/// `scheduleRun` rules, resolves any `derivedFrom` root to its verified human signer, refreshes
/// the ledger once on an unknown signer, and checks that the effective signer is currently
/// authorized to use this machine and every touched local project.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn verify_synced_turn_intent(
    gateway: &E2eeRemoteRpcGateway,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    local_machine_id: &MachineId,
    session_id: &str,
    user_turn_id: &str,
    turn_entry: &Value,
    meta_fields: Option<&serde_json::Map<String, Value>>,
) -> TurnAuthDecision {
    let trust = gateway.trust_port();
    let trust_state = match trust.workspace_trust(workspace_id) {
        Ok(Some(state)) => state,
        Ok(None) => return TurnAuthDecision::PendingEvidence,
        Err(err) => {
            return match classify_trust_read_err(&err) {
                StoredTurnAuthStep::Refused { code, message } => {
                    TurnAuthDecision::refused(code, message)
                }
                _ => TurnAuthDecision::PendingEvidence,
            };
        }
    };

    let mut refreshed = false;
    let (trust_state, step) = verify_stored_turn_intent_with_refresh(
        trust.as_ref(),
        workspace_id,
        trust_state,
        local_machine_id,
        session_id,
        user_turn_id,
        turn_entry,
        false,
        &mut refreshed,
    )
    .await;
    let verified = match step {
        StoredTurnAuthStep::Verified(v) => v,
        StoredTurnAuthStep::PendingEvidence => return TurnAuthDecision::PendingEvidence,
        StoredTurnAuthStep::Refused { code, message } => {
            return TurnAuthDecision::refused(code, message);
        }
    };

    let signed_input = verified.signed_input.clone();
    let (trust_state, authority_device) = if let Some(origin) = &verified.derived_from {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let root_sid = origin.session_id.clone();
        let root_tid = origin.user_turn_id.clone();
        let Some(root_entry) = tokio::task::spawn_blocking(move || {
            read_user_turn_entry_sync(dp.as_ref(), &ws, &root_sid, &root_tid)
        })
        .await
        .ok()
        .flatten() else {
            return TurnAuthDecision::refused(
                "e2ee_sender_not_authorized",
                E2EE_REFUSAL_SENDER_NOT_AUTHORIZED,
            );
        };
        let (trust_state, root_step) = verify_stored_turn_intent_with_refresh(
            trust.as_ref(),
            workspace_id,
            trust_state,
            local_machine_id,
            &origin.session_id,
            &origin.user_turn_id,
            &root_entry,
            true,
            &mut refreshed,
        )
        .await;
        let root = match root_step {
            StoredTurnAuthStep::Verified(v) => v,
            StoredTurnAuthStep::PendingEvidence => return TurnAuthDecision::PendingEvidence,
            StoredTurnAuthStep::Refused { code, message } => {
                return TurnAuthDecision::refused(code, message);
            }
        };
        if root.derived_from.is_some() || root.schedule_run.is_some() || root.is_self_device {
            return TurnAuthDecision::refused(
                "e2ee_signature_invalid",
                E2EE_REFUSAL_SIGNATURE_INVALID,
            );
        }
        (trust_state, root.device)
    } else {
        (trust_state, verified.device)
    };

    if session_id.starts_with("ps1_") {
        match trust.private_author(workspace_id, session_id, &authority_device.device_id) {
            Ok(true) => {}
            Ok(false) => {
                return TurnAuthDecision::refused(
                    "e2ee_signature_invalid",
                    E2EE_REFUSAL_SIGNATURE_INVALID,
                );
            }
            Err(_) => return TurnAuthDecision::PendingEvidence,
        }
    }
    let touched_projects =
        extract_touched_local_project_ids(meta_fields, turn_entry.get("inputConfig"));
    if let Err(failure) = authorize_device_for_targets_typed(
        gateway,
        workspace_id,
        &trust_state,
        &authority_device,
        &touched_projects,
    )
    .await
    {
        return TurnAuthDecision::from_failure(failure);
    }

    let verified_requester = authority_device.user_id.0.clone();

    TurnAuthDecision::Authorized {
        requester_user_id: verified_requester,
        signed_input: Some(signed_input),
    }
}

/// Admits again, as it starts, a turn whose sender's device the gateway admitted when the
/// turn was offered. The offer may have waited past the limit or a revocation.
pub(crate) async fn verify_offered_turn(
    gateway: &E2eeRemoteRpcGateway,
    workspace_id: &WorkspaceId,
    device_id_hex: &str,
    requester_user_id: String,
) -> TurnAuthDecision {
    let mut device_id = [0; 32];
    let Ok(Some(trust_state)) = gateway.trust_port().workspace_trust(workspace_id) else {
        return TurnAuthDecision::PendingEvidence;
    };
    if hex::decode_to_slice(device_id_hex, &mut device_id).is_err() {
        return TurnAuthDecision::from_failure(MachineAuthFailure::SenderNotAuthorized);
    }
    match gateway
        .admit_turn_sender(workspace_id, &trust_state, &device_id)
        .await
    {
        Ok(_) => TurnAuthDecision::Authorized {
            requester_user_id,
            signed_input: None,
        },
        Err(failure) => TurnAuthDecision::from_failure(failure),
    }
}

/// Rebuilds an encrypted pending turn strictly from the cryptographically verified `signed_input`
/// object (returned by `lody_core::turn_execution_input_value`) and verified signer identity so
/// unsigned history `items`, `text`, or `userId` can never alter what runs.
pub(crate) fn apply_verified_encrypted_turn(
    turn: &mut LoroPendingUserTurn,
    requester_user_id: &str,
    signed_input: Option<&Value>,
) {
    turn.user_id = Some(requester_user_id.to_owned());
    let Some(obj) = signed_input.and_then(Value::as_object) else {
        return;
    };
    let blocks = obj
        .get("inputBlocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt = obj
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        });
    let mut config_option_values = BTreeMap::new();
    if let Some(values) = obj.get("configOptionValues").and_then(Value::as_object) {
        for (key, value) in values {
            if !value.is_null() {
                config_option_values.insert(key.clone(), value.clone());
            }
        }
    }
    let string_field = |key: &str| {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    turn.prompt = prompt;
    turn.input_blocks = blocks;
    turn.mcp_server_ids = lody_ports::read_turn_mcp_server_ids(Some(&Value::Object(obj.clone())));
    turn.agent_config_id = lody_ports::read_turn_agent_config_id(Some(&Value::Object(obj.clone())));
    turn.cli_type = string_field("cliType");
    turn.agent_type = string_field("agentType");
    turn.mode_id = string_field("modeId");
    turn.model_id = string_field("modelId");
    turn.config_option_values = config_option_values;
}

/// Verifies a synced `PermissionResponse` (`IntentKind::PermissionResponse`) stored on a tool
/// call's `permissionRequest.outcome` in an encrypted workspace, matching TS
/// `makeVerifiedPermissionResponse`.
///
/// Returns `true` only when the outcome carries a valid P-384 `ExecutionIntentV2` over the
/// canonical prompt binding + outcome, signed by an active non-recovery, non-guest member device
/// (refreshing the ledger once if the signer is unknown) that is authorized for this machine and
/// every touched local project. Any unverified or unavailable response returns `false` so the
/// prompt stays open.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn verify_synced_permission_response(
    gateway: &E2eeRemoteRpcGateway,
    workspace_id: &WorkspaceId,
    local_machine_id: &MachineId,
    session_id: &str,
    request_id: &str,
    outcome: &Value,
    tool_item: &Value,
    meta_fields: Option<&serde_json::Map<String, Value>>,
) -> bool {
    let trust = gateway.trust_port();
    let mut trust_state = match trust.workspace_trust(workspace_id) {
        Ok(Some(state)) => state,
        _ => return false,
    };
    if trust
        .local_machine_device_id(workspace_id)
        .ok()
        .flatten()
        .is_none()
    {
        return false;
    }
    let Some(encoded) = outcome
        .get("e2eeIntent")
        .or_else(|| outcome.get("e2ee_intent"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let Ok(record) = ExecutionIntentV2::decode_base64url(encoded) else {
        return false;
    };
    if record.kind != IntentKind::PermissionResponse {
        return false;
    }
    let Ok(prompt_binding) = lody_core::permission_prompt_binding(tool_item) else {
        return false;
    };
    let Ok(canonical) = lody_core::permission_response_content(outcome, &prompt_binding) else {
        return false;
    };
    let content_digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();

    let mut refreshed = false;
    let mut device = match trust.resolve_device(workspace_id, &record.signer_device_id) {
        Ok(dev) => dev,
        Err(_) => return false,
    };
    if device.is_none() {
        refreshed = true;
        if trust.refresh_ledger(workspace_id).await.is_err() {
            return false;
        }
        trust_state = match trust.workspace_trust(workspace_id) {
            Ok(Some(state)) => state,
            _ => return false,
        };
        if trust
            .local_machine_device_id(workspace_id)
            .ok()
            .flatten()
            .is_none()
        {
            return false;
        }
        device = match trust.resolve_device(workspace_id, &record.signer_device_id) {
            Ok(dev) => dev,
            Err(_) => return false,
        };
    }
    let Some(device) = device else {
        return false;
    };
    if device.revoked
        || device.is_recovery
        || (session_id.starts_with("ps1_")
            && !matches!(
                trust.private_author(workspace_id, session_id, &device.device_id),
                Ok(true)
            ))
    {
        return false;
    }
    if trust
        .is_device_guest(workspace_id, &device.device_id)
        .unwrap_or(true)
    {
        return false;
    }

    let mut claim_status = trust
        .classify_ledger_claim(workspace_id, record.ledger_position, &record.ledger_head)
        .unwrap_or(E2eeLedgerClaimStatus::Conflict);
    if claim_status == E2eeLedgerClaimStatus::Unknown && !refreshed {
        if trust.refresh_ledger(workspace_id).await.is_err() {
            return false;
        }
        trust_state = match trust.workspace_trust(workspace_id) {
            Ok(Some(state)) => state,
            _ => return false,
        };
        claim_status = trust
            .classify_ledger_claim(workspace_id, record.ledger_position, &record.ledger_head)
            .unwrap_or(E2eeLedgerClaimStatus::Conflict);
    }
    if claim_status == E2eeLedgerClaimStatus::Conflict {
        return false;
    }

    let subject = ExecutionIntentSubject {
        kind: IntentKind::PermissionResponse,
        genesis: trust_state.genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: local_machine_id.0.clone(),
        scope: session_id.to_owned(),
        message_id: request_id.to_owned(),
        content_digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    if record.verify(&device.signing_public_key, &subject).is_err() {
        return false;
    }
    let touched_projects = extract_touched_local_project_ids(meta_fields, None);
    authorize_device_for_targets_typed(
        gateway,
        workspace_id,
        &trust_state,
        &device,
        &touched_projects,
    )
    .await
    .is_ok()
}

impl DaemonRuntime {
    /// Resolves `derivedFrom` provenance for an agent-initiated local turn in an encrypted
    /// workspace before machine signing, matching TS `resolveDerivationOrigin` (`agent-execution.ts`)
    /// and `classifyDelegatedEncryptedInput` (`commands/session.ts`).
    ///
    /// - Plaintext workspaces: returns `Ok(None)`.
    /// - Encrypted workspaces: resolves the driving turn to its verified human root (using
    ///   `ContinuationProvenancePort::resolve_human_root` when wired, or verifying the stored
    ///   turn chain directly over `data_plane`), rechecks the root's current machine/project
    ///   authorization via `authorize_schedule_signer`, and returns:
    ///   - `Ok(Some({ sessionId, userTurnId }))` for human-rooted turns (both owner and shared
    ///     member roots);
    ///   - `Ok(None)` only when the driving turn is a verified owner-authorized machine root
    ///     (`MachineDerived` by `selfDevice`, no `derivedFrom`, owner principal — e.g. owner
    ///     schedule, edit-and-resend, or local CLI);
    ///   - `Err(Forbidden("e2ee_derivation_root_unverified"))` when the driving turn is missing,
    ///     unsigned, invalid, or lacks verified authorization.
    pub(crate) async fn resolve_encrypted_delegation_derived_from(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        workspace_id: &WorkspaceId,
        invoking_session_id: &str,
        driving_turn_id: Option<&str>,
        target_machine_id: &str,
        target_local_projects: &[LocalProjectId],
    ) -> PortResult<Option<Value>> {
        let is_remote_target = target_machine_id != self.deps.machine_id.0;
        let finalize_origin = |reason: MachineExecutionAllowReason,
                               local_origin: Option<Value>|
         -> PortResult<Option<Value>> {
            if is_remote_target {
                if matches!(reason, MachineExecutionAllowReason::Owner) {
                    // Cross-machine owner delegation uses machine-signed turns without `derivedFrom`
                    // (matching TS `classifyEncryptedDerivation`).
                    Ok(None)
                } else {
                    Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_derivation_cross_machine_unsupported",
                    ))
                }
            } else {
                Ok(local_origin)
            }
        };
        match self
            .deps
            .engine
            .read_workspace_security_mode(workspace_id)?
        {
            WorkspaceSecurityMode::Plaintext => return Ok(None),
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::machine_signing_unavailable(
                    "e2ee_signature_unavailable",
                ));
            }
            WorkspaceSecurityMode::Encrypted { .. } => {}
        }

        let Some(driving_tid) = driving_turn_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_unverified",
            ));
        };

        let trust = self.e2ee_gateway.trust_port();
        let Some(trust_state) = trust.workspace_trust(workspace_id)? else {
            return Err(PortError::machine_signing_unavailable(
                "e2ee_signature_unavailable",
            ));
        };

        // 1. Prefer the wired ContinuationProvenancePort::resolve_human_root when present.
        if let Some(quota) = self.e2ee_gateway.member_derivation_quota() {
            let source = ContinuationSourceTurn {
                session_id: invoking_session_id.to_owned(),
                turn_id: driving_tid.to_owned(),
            };
            if let Some(root) = quota.resolve_human_root(workspace_id, &source)? {
                if root.workspace_id != *workspace_id
                    || root.genesis != trust_state.genesis
                    || root.target_machine_id != self.deps.machine_id
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_derivation_root_unverified",
                    ));
                }
                let dp = Arc::clone(data_plane);
                let ws = workspace_id.clone();
                let r_sid = root.session_id.clone();
                let r_tid = root.turn_id.clone();
                let root_entry = tokio::task::spawn_blocking(move || {
                    read_user_turn_entry_sync(dp.as_ref(), &ws, &r_sid, &r_tid)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
                })?;
                let root_verified = verify_stored_turn_intent(
                    trust.as_ref(),
                    workspace_id,
                    trust_state.genesis,
                    &self.deps.machine_id,
                    &root.session_id,
                    &root.turn_id,
                    &root_entry,
                    true,
                )?
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
                })?;
                if root_verified.derived_from.is_some()
                    || root_verified.schedule_run.is_some()
                    || root_verified.is_self_device
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_derivation_root_unverified",
                    ));
                }
                let reason = authorize_device_for_targets(
                    &self.e2ee_gateway,
                    workspace_id,
                    &trust_state,
                    &root_verified.device,
                    if is_remote_target {
                        &[]
                    } else {
                        target_local_projects
                    },
                )
                .await?;
                return finalize_origin(
                    reason,
                    Some(
                        DerivationOriginRef {
                            session_id: root.session_id,
                            user_turn_id: root.turn_id,
                        }
                        .to_json(),
                    ),
                );
            }
        }

        // 2. Inspect the driving turn directly over data_plane (handles both human-rooted chains
        //    when quota provenance isn't wired and owner machine-authored roots such as schedules).
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let sid = invoking_session_id.to_owned();
        let tid = driving_tid.to_owned();
        let driving_entry = tokio::task::spawn_blocking(move || {
            read_user_turn_entry_sync(dp.as_ref(), &ws, &sid, &tid)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        .ok_or_else(|| {
            PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
        })?;

        let driving = verify_stored_turn_intent(
            trust.as_ref(),
            workspace_id,
            trust_state.genesis,
            &self.deps.machine_id,
            invoking_session_id,
            driving_tid,
            &driving_entry,
            false,
        )?
        .ok_or_else(|| {
            PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
        })?;

        let auth_projects: &[LocalProjectId] = if is_remote_target {
            &[]
        } else {
            target_local_projects
        };

        if let Some(origin) = driving.derived_from {
            let dp = Arc::clone(data_plane);
            let ws = workspace_id.clone();
            let r_sid = origin.session_id.clone();
            let r_tid = origin.user_turn_id.clone();
            let root_entry = tokio::task::spawn_blocking(move || {
                read_user_turn_entry_sync(dp.as_ref(), &ws, &r_sid, &r_tid)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
            })?;
            let root = verify_stored_turn_intent(
                trust.as_ref(),
                workspace_id,
                trust_state.genesis,
                &self.deps.machine_id,
                &origin.session_id,
                &origin.user_turn_id,
                &root_entry,
                true,
            )?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Forbidden, "e2ee_derivation_root_unverified")
            })?;
            if root.derived_from.is_some() || root.schedule_run.is_some() || root.is_self_device {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_derivation_root_unverified",
                ));
            }
            let reason = authorize_device_for_targets(
                &self.e2ee_gateway,
                workspace_id,
                &trust_state,
                &root.device,
                auth_projects,
            )
            .await?;
            return finalize_origin(reason, Some(origin.to_json()));
        }

        if driving.kind == IntentKind::MemberMessage && !driving.is_self_device {
            let reason = authorize_device_for_targets(
                &self.e2ee_gateway,
                workspace_id,
                &trust_state,
                &driving.device,
                auth_projects,
            )
            .await?;
            return finalize_origin(
                reason,
                Some(
                    DerivationOriginRef {
                        session_id: invoking_session_id.to_owned(),
                        user_turn_id: driving_tid.to_owned(),
                    }
                    .to_json(),
                ),
            );
        }

        if driving.is_self_device || driving.kind == IntentKind::MachineDerived {
            let reason = authorize_device_for_targets(
                &self.e2ee_gateway,
                workspace_id,
                &trust_state,
                &driving.device,
                auth_projects,
            )
            .await?;
            if matches!(reason, MachineExecutionAllowReason::Owner) {
                return Ok(None);
            }
        }

        Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_derivation_root_unverified",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SystemClock;
    use crate::e2ee_gateway::{
        E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway, E2eeWorkspaceTrustState,
        InMemoryE2eeWorkspaceTrust,
    };
    use crate::ts_schedule_targets::materialize_prepared_session_with_backend;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{DataPlaneSyncPort, UserId};
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use serde_json::json;
    use std::sync::Arc;

    struct TestTrustBundle {
        trust: Arc<InMemoryE2eeWorkspaceTrust>,
        gateway: Arc<E2eeRemoteRpcGateway>,
        genesis: [u8; 32],
        member_device_id: [u8; 32],
        unshared_member_device_id: [u8; 32],
        ledger_head: [u8; 32],
        member_scalar: [u8; 48],
        unshared_member_scalar: [u8; 48],
    }

    fn setup_trust(
        ws: &WorkspaceId,
        mid: &MachineId,
        engine: Arc<dyn EnginePort>,
        dp: Arc<dyn DataPlaneSyncPort>,
    ) -> TestTrustBundle {
        use crate::sorbet_bridge::DaemonStoreMirrorSink;
        use crate::workspace::FleetWorkspaceTable;
        use lody_agent::UnavailableSorbetControl;
        use lody_ports::ClockPort;
        use parking_lot::RwLock;

        let genesis = [0x42u8; 32];
        let local_device_id = [0x11u8; 32];
        let member_device_id = [0x12u8; 32];
        let unshared_member_device_id = [0x13u8; 32];
        let ledger_head = [0x33u8; 32];
        let owner_mem = hex::encode([0x22u8; 16]);
        let other_mem = hex::encode([0x23u8; 16]);
        let profile = ProtocolProfile::lody_v1();
        let machine_key = derive_device_p384_key(&[0x55u8; 32], &profile);
        let member_key = derive_device_p384_key(&[0x66u8; 32], &profile);
        let unshared_key = derive_device_p384_key(&[0x67u8; 32], &profile);

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: owner_mem.clone(),
            generation: hex::encode([0x77u8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.set_local_machine_device_id(ws.clone(), local_device_id);
        trust.set_local_machine_signing_key(
            ws.clone(),
            *machine_key.private_scalar(),
            1,
            ledger_head,
        );
        trust.insert_ledger_head(ws.clone(), 1, ledger_head);
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: local_device_id,
                membership_id: owner_mem.clone(),
                user_id: UserId("user-1".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: machine_key.public_key().to_vec(),
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member_device_id,
                membership_id: owner_mem,
                user_id: UserId("user-1".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: member_key.public_key().to_vec(),
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: unshared_member_device_id,
                membership_id: other_mem,
                user_id: UserId("user-unshared".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: unshared_key.public_key().to_vec(),
            },
        );
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let dp_lock = Arc::new(RwLock::new(Some(dp)));
        let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
            mid.clone(),
            Arc::clone(&clock),
            Arc::new(RwLock::new(FleetWorkspaceTable::default())),
            Arc::clone(&dp_lock),
            Arc::new(RwLock::new(None)),
        ));
        let gateway = Arc::new(E2eeRemoteRpcGateway::new(
            mid.clone(),
            clock,
            engine,
            dp_lock,
            Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
            Arc::new(UnavailableSorbetControl),
            mirror_sink,
        ));
        TestTrustBundle {
            trust,
            gateway,
            genesis,
            member_device_id,
            unshared_member_device_id,
            ledger_head,
            member_scalar: *member_key.private_scalar(),
            unshared_member_scalar: *unshared_key.private_scalar(),
        }
    }

    #[tokio::test]
    async fn scheduled_materialize_and_strict_verification_enforce_sharing_derived_from_and_schedule_rules()
     {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m-sched".to_string());
        let ws = WorkspaceId("ws-sched-e2ee".to_string());
        let hub = LoroEngineHub::open_dir(dir.path().join("engine"), mid.clone()).expect("hub");
        let engine_arc: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let dp: Arc<dyn DataPlaneSyncPort> = hub.clone();
        let TestTrustBundle {
            trust,
            gateway,
            genesis,
            member_device_id,
            unshared_member_device_id,
            ledger_head,
            member_scalar,
            unshared_member_scalar,
        } = setup_trust(&ws, &mid, Arc::clone(&engine_arc), Arc::clone(&dp));
        hub.configure_workspace_e2ee(&ws, genesis, [0x88u8; 32], &[])
            .expect("configure e2ee");
        let engine = engine_arc.as_ref();

        // 1. Valid scheduled run with 64-hex definitionFingerprint and matching turnId passes.
        let schedule_run = json!({
            "scheduleId": "sched-1",
            "definitionFingerprint": "a".repeat(64),
            "turnId": "sched-turn-1",
        });
        let input_config = json!({
            "prompt": "Run nightly report",
            "cliType": "builtin",
            "agentType": "claude",
            "mcpServerIds": ["docs-mcp"],
        });
        let prepared = json!({
            "sessionId": "sess-sched-1",
            "meta": {
                "id": "sess-sched-1",
                "machineId": mid.0,
                "userId": "user-1",
                "agentConfigId": "cfg-claude",
                "historyBackend": "loro",
            },
            "userTurn": {
                "id": "sched-turn-1",
                "role": "user",
                "status": "pending",
                "userId": "user-1",
                "inputConfig": input_config,
                "scheduleRun": schedule_run,
            }
        });
        materialize_prepared_session_with_backend(
            &dp,
            &ws,
            &prepared,
            Some((engine, trust.as_ref(), &mid)),
            |dp, ws, sid, meta| {
                let map = meta.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                dp.create_loro_session_meta(ws, sid, &map)
            },
        )
        .expect("materialize scheduled run");

        let stored = dp
            .read_loro_session_history_entries(&ws, "sess-sched-1")
            .expect("read history")
            .into_iter()
            .find(|e| e["id"] == "sched-turn-1")
            .expect("stored sched-turn-1");
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-sched-1",
                "sched-turn-1",
                &stored,
                None,
            )
            .await,
            TurnAuthDecision::Authorized { .. }
        ));

        // Tampering with mcpServerIds invalidates verification.
        let mut tampered = stored.clone();
        tampered["inputConfig"]["mcpServerIds"] = json!(["evil-mcp"]);
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-sched-1",
                "sched-turn-1",
                &tampered,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_signature_invalid",
                ..
            }
        ));

        // Unsigned turn fails verification with e2ee_signature_missing.
        let mut unsigned = stored.clone();
        unsigned.as_object_mut().unwrap().remove("e2eeIntent");
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-sched-1",
                "sched-turn-1",
                &unsigned,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_signature_missing",
                ..
            }
        ));

        // scheduleRun with mismatched turnId or invalid definitionFingerprint is rejected even if signed.
        let bad_sched_run = json!({
            "scheduleId": "sched-1",
            "definitionFingerprint": "a".repeat(64),
            "turnId": "other-turn-id",
        });
        let bad_sched_intent = maybe_sign_machine_turn_input(
            engine,
            trust.as_ref(),
            &ws,
            &mid,
            &mid.0,
            "sess-sched-1",
            "sched-bad-turn",
            &stored["inputConfig"],
            None,
            Some(&bad_sched_run),
            None,
        )
        .expect("sign bad scheduleRun")
        .unwrap();
        let bad_sched_entry = json!({
            "id": "sched-bad-turn",
            "role": "user",
            "inputConfig": stored["inputConfig"],
            "scheduleRun": bad_sched_run,
            "e2eeIntent": bad_sched_intent,
        });
        assert!(
            matches!(
                verify_synced_turn_intent(
                    gateway.as_ref(),
                    &dp,
                    &ws,
                    &mid,
                    "sess-sched-1",
                    "sched-bad-turn",
                    &bad_sched_entry,
                    None,
                )
                .await,
                TurnAuthDecision::Refused {
                    code: "e2ee_signature_invalid",
                    ..
                }
            ),
            "scheduleRun with turnId != user_turn_id must be rejected"
        );

        // 2. Existing member signature is preserved verbatim (never overwritten as MachineDerived).
        let member_input = json!({
            "prompt": "Human authored",
            "cliType": "builtin",
            "agentType": "claude",
            "mcpServerIds": ["docs-mcp"],
        });
        let member_digest = turn_execution_digest(&member_input, None, None).expect("digest");
        let member_subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "member-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        };
        let member_sig = member_subject
            .sign_with_p384_scalar(&member_scalar)
            .expect("sign member");
        let member_intent = ExecutionIntentV2::new(
            IntentKind::MemberMessage,
            member_device_id,
            1,
            ledger_head,
            member_sig,
        )
        .encode_base64url()
        .expect("encode member intent");

        let prepared_member = json!({
            "sessionId": "sess-member-1",
            "meta": {
                "id": "sess-member-1",
                "machineId": mid.0,
                "userId": "user-1",
                "agentConfigId": "cfg-claude",
                "historyBackend": "loro",
            },
            "userTurn": {
                "id": "member-turn-1",
                "role": "user",
                "status": "pending",
                "userId": "user-1",
                "inputConfig": member_input,
                "e2eeIntent": member_intent,
            }
        });
        materialize_prepared_session_with_backend(
            &dp,
            &ws,
            &prepared_member,
            Some((engine, trust.as_ref(), &mid)),
            |dp, ws, sid, meta| {
                let map = meta.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                dp.create_loro_session_meta(ws, sid, &map)
            },
        )
        .expect("materialize member turn");

        let stored_member = dp
            .read_loro_session_history_entries(&ws, "sess-member-1")
            .expect("read member history")
            .into_iter()
            .find(|e| e["id"] == "member-turn-1")
            .expect("stored member-turn-1");
        assert_eq!(
            stored_member["e2eeIntent"].as_str(),
            Some(member_intent.as_str()),
            "existing member e2eeIntent must be preserved verbatim"
        );
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-member-1",
                "member-turn-1",
                &stored_member,
                None,
            )
            .await,
            TurnAuthDecision::Authorized { .. }
        ));

        // 3. A MemberMessage carrying derivedFrom MUST be rejected even when validly signed.
        let forged_derived = json!({ "sessionId": "sess-member-1", "userTurnId": "member-turn-1" });
        let member_with_derived_digest =
            turn_execution_digest(&stored_member["inputConfig"], Some(&forged_derived), None)
                .expect("digest");
        let member_with_derived_subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "member-derived-1".to_string(),
            content_digest: member_with_derived_digest,
            ledger_position: 1,
            ledger_head,
        };
        let member_with_derived_sig = member_with_derived_subject
            .sign_with_p384_scalar(&member_scalar)
            .expect("sign member with derivedFrom");
        let member_with_derived_entry = json!({
            "id": "member-derived-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "derivedFrom": forged_derived,
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MemberMessage,
                member_device_id,
                1,
                ledger_head,
                member_with_derived_sig,
            )
            .encode_base64url()
            .unwrap(),
        });
        assert!(
            matches!(
                verify_synced_turn_intent(
                    gateway.as_ref(),
                    &dp,
                    &ws,
                    &mid,
                    "sess-member-1",
                    "member-derived-1",
                    &member_with_derived_entry,
                    None,
                )
                .await,
                TurnAuthDecision::Refused {
                    code: "e2ee_signature_invalid",
                    ..
                }
            ),
            "MemberMessage carrying derivedFrom must be rejected"
        );

        // 4. Validly signed MemberMessage from a non-owner member this machine is NOT shared with
        //    is rejected with e2ee_machine_not_shared (signature alone does not grant authority).
        let unshared_subject = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-unshared".to_string(),
            message_id: "unshared-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        };
        let unshared_sig = unshared_subject
            .sign_with_p384_scalar(&unshared_member_scalar)
            .expect("sign unshared member");
        let unshared_entry = json!({
            "id": "unshared-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MemberMessage,
                unshared_member_device_id,
                1,
                ledger_head,
                unshared_sig,
            )
            .encode_base64url()
            .unwrap(),
        });
        assert!(
            verify_stored_turn_intent(
                trust.as_ref(),
                &ws,
                genesis,
                &mid,
                "sess-unshared",
                "unshared-turn-1",
                &unshared_entry,
                true,
            )
            .expect("verify crypto")
            .is_some(),
            "crypto signature itself is valid"
        );
        assert!(
            matches!(
                verify_synced_turn_intent(
                    gateway.as_ref(),
                    &dp,
                    &ws,
                    &mid,
                    "sess-unshared",
                    "unshared-turn-1",
                    &unshared_entry,
                    None,
                )
                .await,
                TurnAuthDecision::Refused {
                    code: "e2ee_machine_not_shared",
                    ..
                }
            ),
            "member without machine sharing must be refused with e2ee_machine_not_shared"
        );

        // 4b. When sharing backend is unreachable for a non-owner member, return PendingEvidence
        //     instead of refusing; owner still authorizes offline without touching the backend.
        trust.set_sharing_head_error(Some(PortErrorKind::Unavailable));
        assert_eq!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-unshared",
                "unshared-turn-1",
                &unshared_entry,
                None,
            )
            .await,
            TurnAuthDecision::PendingEvidence,
            "unreachable sharing backend must keep non-owner turn pending"
        );
        assert!(
            matches!(
                verify_synced_turn_intent(
                    gateway.as_ref(),
                    &dp,
                    &ws,
                    &mid,
                    "sess-member-1",
                    "member-turn-1",
                    &stored_member,
                    None,
                )
                .await,
                TurnAuthDecision::Authorized { .. }
            ),
            "owner turn must authorize offline even when sharing backend is unreachable"
        );
        trust.set_sharing_head_error(None);

        // 4c. Unknown signer refreshes the ledger ONCE:
        //     - refresh failure -> PendingEvidence
        //     - refresh succeeds, still unknown -> Refused(e2ee_sender_not_authorized)
        //     - refresh succeeds and loads new owner device -> Authorized
        let unknown_dev_id = [0x19u8; 32];
        let unknown_key = derive_device_p384_key(&[0x69u8; 32], &ProtocolProfile::lody_v1());
        let unknown_sig = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-refresh".to_string(),
            message_id: "refresh-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(unknown_key.private_scalar())
        .expect("sign unknown");
        let unknown_entry = json!({
            "id": "refresh-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MemberMessage,
                unknown_dev_id,
                1,
                ledger_head,
                unknown_sig,
            )
            .encode_base64url()
            .unwrap(),
        });
        trust.set_refresh_hook(Some(Arc::new(|_| {
            Err(PortError::new(PortErrorKind::Unavailable, "offline"))
        })));
        let before_calls = trust.refresh_call_count();
        assert_eq!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-refresh",
                "refresh-turn-1",
                &unknown_entry,
                None,
            )
            .await,
            TurnAuthDecision::PendingEvidence
        );
        assert_eq!(trust.refresh_call_count(), before_calls + 1);

        trust.set_refresh_hook(None);
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-refresh",
                "refresh-turn-1",
                &unknown_entry,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_sender_not_authorized",
                ..
            }
        ));
        assert_eq!(trust.refresh_call_count(), before_calls + 2);

        let trust_for_hook = Arc::clone(&trust);
        let ws_for_hook = ws.clone();
        let pk_for_hook = unknown_key.public_key().to_vec();
        trust.set_refresh_hook(Some(Arc::new(move |_| {
            trust_for_hook.upsert_device(
                ws_for_hook.clone(),
                E2eeLedgerDeviceRecord {
                    device_id: unknown_dev_id,
                    membership_id: hex::encode([0x22u8; 16]),
                    user_id: UserId("user-1".to_string()),
                    is_owner: true,
                    is_recovery: false,
                    revoked: false,
                    signing_public_key: pk_for_hook.clone(),
                },
            );
            Ok(())
        })));
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-refresh",
                "refresh-turn-1",
                &unknown_entry,
                None,
            )
            .await,
            TurnAuthDecision::Authorized { .. }
        ));
        assert_eq!(trust.refresh_call_count(), before_calls + 3);
        trust.set_refresh_hook(None);

        // 4d. Guest device is refused even if validly signed.
        trust.set_device_guest(ws.clone(), unshared_member_device_id, true);
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-unshared",
                "unshared-turn-1",
                &unshared_entry,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_sender_not_authorized",
                ..
            }
        ));
        trust.set_device_guest(ws.clone(), unshared_member_device_id, false);

        // 4e. Unreadable workspace trust (ledger not loaded yet) returns PendingEvidence.
        trust.clear_workspace_trust(&ws);
        assert_eq!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-member-1",
                "member-turn-1",
                &stored_member,
                None,
            )
            .await,
            TurnAuthDecision::PendingEvidence
        );
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: hex::encode([0x22u8; 16]),
            generation: hex::encode([0x77u8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });

        // 5. Cross-machine delegation:
        //    - Another machine in the owner's membership signing MachineDerived without derivedFrom
        //      is authorized on this target machine (owner delegation).
        //    - A foreign machine's MachineDerived carrying derivedFrom is still refused.
        //    - An unshared foreign machine's MachineDerived is refused with e2ee_machine_not_shared.
        //    - Source machine signing for another target machine succeeds without derivedFrom and
        //      refuses derivedFrom on cross-machine turns.
        let other_owner_machine_dev = [0x18u8; 32];
        let other_owner_machine_key =
            derive_device_p384_key(&[0x68u8; 32], &ProtocolProfile::lody_v1());
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: other_owner_machine_dev,
                membership_id: hex::encode([0x22u8; 16]),
                user_id: UserId("user-1".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: other_owner_machine_key.public_key().to_vec(),
            },
        );
        let remote_owner_subject = ExecutionIntentSubject {
            kind: IntentKind::MachineDerived,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "remote-owner-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        };
        let remote_owner_sig = remote_owner_subject
            .sign_with_p384_scalar(other_owner_machine_key.private_scalar())
            .expect("sign remote owner machine derived");
        let remote_owner_entry = json!({
            "id": "remote-owner-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MachineDerived,
                other_owner_machine_dev,
                1,
                ledger_head,
                remote_owner_sig,
            )
            .encode_base64url()
            .expect("encode remote owner intent"),
        });
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-member-1",
                "remote-owner-turn-1",
                &remote_owner_entry,
                None,
            )
            .await,
            TurnAuthDecision::Authorized {
                requester_user_id,
                ..
            } if requester_user_id == "user-1"
        ));

        let foreign_derived =
            json!({ "sessionId": "sess-member-1", "userTurnId": "member-turn-1" });
        let foreign_derived_digest =
            turn_execution_digest(&stored_member["inputConfig"], Some(&foreign_derived), None)
                .expect("foreign derived digest");
        let foreign_derived_sig = ExecutionIntentSubject {
            kind: IntentKind::MachineDerived,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "foreign-derived-turn-1".to_string(),
            content_digest: foreign_derived_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(other_owner_machine_key.private_scalar())
        .expect("sign foreign derived");
        let foreign_derived_entry = json!({
            "id": "foreign-derived-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "derivedFrom": foreign_derived,
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MachineDerived,
                other_owner_machine_dev,
                1,
                ledger_head,
                foreign_derived_sig,
            )
            .encode_base64url()
            .expect("encode foreign derived"),
        });
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-member-1",
                "foreign-derived-turn-1",
                &foreign_derived_entry,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_signature_invalid",
                ..
            }
        ));

        let unshared_machine_sig = ExecutionIntentSubject {
            kind: IntentKind::MachineDerived,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-member-1".to_string(),
            message_id: "unshared-machine-turn-1".to_string(),
            content_digest: member_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(&unshared_member_scalar)
        .expect("sign unshared machine");
        let unshared_machine_entry = json!({
            "id": "unshared-machine-turn-1",
            "role": "user",
            "inputConfig": stored_member["inputConfig"],
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MachineDerived,
                unshared_member_device_id,
                1,
                ledger_head,
                unshared_machine_sig,
            )
            .encode_base64url()
            .expect("encode unshared machine"),
        });
        assert!(matches!(
            verify_synced_turn_intent(
                gateway.as_ref(),
                &dp,
                &ws,
                &mid,
                "sess-member-1",
                "unshared-machine-turn-1",
                &unshared_machine_entry,
                None,
            )
            .await,
            TurnAuthDecision::Refused {
                code: "e2ee_machine_not_shared",
                ..
            }
        ));

        let remote_signed = maybe_sign_machine_turn_input(
            engine,
            trust.as_ref(),
            &ws,
            &mid,
            "other-machine",
            "sess-member-1",
            "t-other",
            &stored_member["inputConfig"],
            None,
            None,
            None,
        )
        .expect("cross-machine owner signing without derivedFrom must succeed")
        .expect("must emit signature");
        let remote_decoded =
            ExecutionIntentV2::decode_base64url(&remote_signed).expect("decode remote sig");
        assert_eq!(remote_decoded.kind, IntentKind::MachineDerived);

        let cross_derived_err = maybe_sign_machine_turn_input(
            engine,
            trust.as_ref(),
            &ws,
            &mid,
            "other-machine",
            "sess-member-1",
            "t-other-derived",
            &stored_member["inputConfig"],
            Some(&foreign_derived),
            None,
            None,
        )
        .expect_err("cross-machine signing with derivedFrom must be refused");
        assert_eq!(cross_derived_err.kind, PortErrorKind::Forbidden);

        // 6. Compacted plain-text TS/web turn (no inputBlocks) and image+file turn both verify
        //    and preserve their signed content via apply_verified_encrypted_turn.
        let compacted_cfg = json!({
            "prompt": "plain text from web",
            "cliType": "builtin",
            "agentType": "claude"
        });
        let compacted_digest = turn_execution_digest(&compacted_cfg, None, None).expect("digest");
        let compacted_sig = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-media".to_string(),
            message_id: "t-compacted".to_string(),
            content_digest: compacted_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(&member_scalar)
        .expect("sign compacted");
        let compacted_entry = json!({
            "id": "t-compacted",
            "role": "user",
            "items": [{ "type": "text", "text": "TAMPERED" }],
            "inputConfig": compacted_cfg,
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MemberMessage,
                member_device_id,
                1,
                ledger_head,
                compacted_sig,
            )
            .encode_base64url()
            .expect("encode"),
        });
        let TurnAuthDecision::Authorized {
            requester_user_id: req_uid,
            signed_input: compacted_signed,
        } = verify_synced_turn_intent(
            gateway.as_ref(),
            &dp,
            &ws,
            &mid,
            "sess-media",
            "t-compacted",
            &compacted_entry,
            None,
        )
        .await
        else {
            panic!("compacted TS/web plain-text message must authorize");
        };
        let mut compacted_turn = LoroPendingUserTurn {
            turn_id: "t-compacted".to_string(),
            user_id: Some("spoofed".to_string()),
            prompt: "TAMPERED".to_string(),
            input_blocks: vec![json!({ "type": "text", "text": "TAMPERED" })],
            mcp_server_ids: vec![],
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };
        apply_verified_encrypted_turn(&mut compacted_turn, &req_uid, compacted_signed.as_ref());
        assert_eq!(compacted_turn.prompt, "plain text from web");
        assert_eq!(
            compacted_turn.input_blocks,
            vec![json!({ "type": "text", "text": "plain text from web" })]
        );
        assert_eq!(compacted_turn.user_id.as_deref(), Some("user-1"));

        let media_cfg = json!({
            "prompt": "inspect these",
            "cliType": "builtin",
            "agentType": "claude",
            "inputBlocks": [
                {
                    "type": "image",
                    "imageId": "img-1",
                    "transport": "r2",
                    "mimeType": "image/png",
                    "fileName": "img-1.png",
                    "sizeBytes": 1234
                },
                {
                    "type": "file",
                    "fileId": "file-1",
                    "fileName": "doc-1.pdf",
                    "mimeType": "application/pdf",
                    "sizeBytes": 5678,
                    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                    "textPreview": false,
                    "transport": "r2",
                    "uploadedAt": 1_700_000_000_000i64
                },
                { "type": "text", "text": "inspect these" }
            ]
        });
        let media_digest = turn_execution_digest(&media_cfg, None, None).expect("media digest");
        let media_sig = ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: "sess-media".to_string(),
            message_id: "t-media".to_string(),
            content_digest: media_digest,
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(&member_scalar)
        .expect("sign media");
        let media_entry = json!({
            "id": "t-media",
            "role": "user",
            "items": [{ "type": "text", "text": "TAMPERED ITEMS" }],
            "inputConfig": media_cfg,
            "e2eeIntent": ExecutionIntentV2::new(
                IntentKind::MemberMessage,
                member_device_id,
                1,
                ledger_head,
                media_sig,
            )
            .encode_base64url()
            .expect("encode media"),
        });
        let TurnAuthDecision::Authorized {
            requester_user_id: media_uid,
            signed_input: media_signed,
        } = verify_synced_turn_intent(
            gateway.as_ref(),
            &dp,
            &ws,
            &mid,
            "sess-media",
            "t-media",
            &media_entry,
            None,
        )
        .await
        else {
            panic!("signed message with image and file must authorize");
        };
        let mut media_turn = LoroPendingUserTurn {
            turn_id: "t-media".to_string(),
            user_id: None,
            prompt: "TAMPERED".to_string(),
            input_blocks: vec![json!({ "type": "text", "text": "TAMPERED" })],
            mcp_server_ids: vec![],
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };
        apply_verified_encrypted_turn(&mut media_turn, &media_uid, media_signed.as_ref());
        assert_eq!(media_turn.prompt, "inspect these");
        assert!(
            media_turn
                .input_blocks
                .iter()
                .any(|b| b["type"] == "image" && b["imageId"] == "img-1"),
            "signed image block must be preserved: {:?}",
            media_turn.input_blocks
        );
        assert!(
            media_turn
                .input_blocks
                .iter()
                .any(|b| b["type"] == "file" && b["fileId"] == "file-1"),
            "signed file block must be preserved: {:?}",
            media_turn.input_blocks
        );
        assert!(
            media_turn
                .input_blocks
                .iter()
                .all(|b| b["text"] != "TAMPERED" && b["text"] != "TAMPERED ITEMS"),
            "tampered items must not leak into verified media turn: {:?}",
            media_turn.input_blocks
        );
    }
}
