#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Server-side dispatch helpers for the 12 Phase 4.1 canonical §3.2 cloud,
//! account, pairing, governance, and ledger methods.
//!
//! Zero fabricated success: every method validates its strict secret-free DTO,
//! delegates to existing `next::cloud` or `ClientCommand::E2ee` handlers when
//! available, strips raw ledger/record/credential fields, and returns honest
//! `NextError::{Unsupported, Unauthorized, NotFound, Stale, InvalidRequest}`
//! when a capability or backing port is unavailable.

use crate::router_dispatch::ReadySessionContext;
#[cfg(feature = "connected")]
use lody_app_protocol::cloud_commands::{
    AccountRecoveryState, AdmissionDecideResult, AuthRetryResult, CLOUD_CMD_MAX_GAP_POSITIONS,
    CreationStageState, CreationSubStage, KeyDeliveryState, LedgerAuditResult, LedgerAuditStatus,
    LedgerCompareResult, LedgerRelationship, PairingStartResult, WorkspaceCreateResult,
};
use lody_app_protocol::cloud_commands::{
    AdmissionDecideParams, AdmissionDecision, AuthCancelParams, AuthRetryParams, AuthSignOutParams,
    AuthStartParams, LedgerAuditParams, LedgerCompareParams, MachineResolveConflictsParams,
    PairingMode, PairingStartParams, ReconnectOutcome, WorkspaceAccessKind, WorkspaceCreateMode,
    WorkspaceCreateParams, WorkspaceReconnectParams, WorkspaceReconnectResult,
    WorkspaceSelectParams, WorkspaceSelectResult,
};
use lody_app_protocol::next::Error as NextError;
use lody_app_protocol::{
    METHOD_ADMISSION_DECIDE, METHOD_AUTH_CANCEL, METHOD_AUTH_RETRY, METHOD_AUTH_SIGN_OUT,
    METHOD_AUTH_START, METHOD_LEDGER_AUDIT, METHOD_LEDGER_COMPARE,
    METHOD_MACHINE_RESOLVE_CONFLICTS, METHOD_PAIRING_START, METHOD_WORKSPACE_CREATE,
    METHOD_WORKSPACE_RECONNECT, METHOD_WORKSPACE_SELECT,
};
use lody_client::desktop_workspace::DesktopWindow;
#[cfg(feature = "connected")]
use lody_client::{ClientCommand, ClientReply};
#[cfg(feature = "connected")]
use lody_ports::{PortError, PortErrorKind};
use lody_ports::{WorkspaceId, names_local_workspace};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
#[cfg(feature = "connected")]
use serde_json::json;
use std::sync::Arc;

fn parse_validated<T: DeserializeOwned>(params: Value) -> Result<T, NextError> {
    serde_json::from_value(params).map_err(|_| NextError::InvalidRequest)
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, NextError> {
    serde_json::to_value(value).map_err(|_| NextError::Unconfirmed)
}

#[cfg(feature = "connected")]
fn port_err_to_next(err: PortError) -> NextError {
    match err.kind {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => NextError::Unauthorized,
        PortErrorKind::InvalidInput => NextError::InvalidRequest,
        PortErrorKind::NotFound => NextError::NotFound,
        PortErrorKind::Conflict => NextError::Stale,
        PortErrorKind::CapabilityUnavailable | PortErrorKind::Unavailable => NextError::Unsupported,
        PortErrorKind::EntitlementReadOnly => NextError::Unauthorized,
        PortErrorKind::Timeout | PortErrorKind::Internal => NextError::Unconfirmed,
    }
}

async fn verify_local_workspace_access(
    ctx: &ReadySessionContext,
    ws: &WorkspaceId,
) -> Result<(), NextError> {
    let machine = ctx
        .server
        .agent_subsystem
        .active_machine_id()
        .ok_or(NextError::Busy)?;
    let dir = ctx.server.data_dir.clone();
    let ws_cloned = ws.clone();
    tokio::task::spawn_blocking(move || {
        crate::router_helpers::resolve_workspace_user_id(&dir, &machine, &ws_cloned)
    })
    .await
    .map_err(|_| NextError::Unconfirmed)?
    .map(|_user| ())
}

#[cfg(feature = "connected")]
fn unwrap_cloud_reply(reply: Value) -> Result<Value, NextError> {
    if let Some(err_val) = reply.get("error") {
        let parsed =
            serde_json::from_value::<NextError>(err_val.clone()).unwrap_or(NextError::Unconfirmed);
        return Err(parsed);
    }
    reply.get("value").cloned().ok_or(NextError::Unconfirmed)
}

#[cfg(feature = "connected")]
async fn call_next_cloud(
    ctx: &ReadySessionContext,
    window: &Arc<DesktopWindow>,
    payload: Value,
) -> Result<Value, NextError> {
    let directory = ctx
        .server
        .next_cloud
        .as_ref()
        .ok_or(NextError::Unsupported)?;
    let raw = ctx
        .subscriptions
        .next
        .dispatch_cloud(directory, window, &ctx.connection_id, payload)
        .await;
    unwrap_cloud_reply(raw)
}

#[cfg(feature = "connected")]
async fn call_e2ee_action(
    ctx: &ReadySessionContext,
    window: &Arc<DesktopWindow>,
    workspace_id: &WorkspaceId,
    action: &'static str,
    payload: Value,
) -> Result<Value, NextError> {
    window.track_e2ee_workspace(workspace_id);
    let reply = ctx
        .server
        .ports
        .client_port
        .execute(ClientCommand::E2ee {
            action: action.to_owned(),
            workspace_id: workspace_id.clone(),
            payload,
        })
        .await
        .map_err(port_err_to_next)?;
    match reply {
        ClientReply::Json { data, .. } => Ok(data),
        ClientReply::Accepted => Ok(Value::Null),
    }
}

#[cfg(feature = "connected")]
fn parse_account_recovery_state(raw: Option<&str>) -> AccountRecoveryState {
    match raw {
        Some("verified") => AccountRecoveryState::Verified,
        Some("signedOut") => AccountRecoveryState::SignedOut,
        Some("restoring") => AccountRecoveryState::Restoring,
        Some("cacheOnly") => AccountRecoveryState::CacheOnly,
        Some("confirmedInvalid") => AccountRecoveryState::ConfirmedInvalid,
        _ => AccountRecoveryState::TemporarilyUnverifiable,
    }
}

#[cfg(feature = "connected")]
fn parse_reconnect_outcome(raw: Option<&str>) -> Result<ReconnectOutcome, NextError> {
    match raw {
        Some("started") => Ok(ReconnectOutcome::Started),
        Some("joined") => Ok(ReconnectOutcome::Joined),
        Some("blocked") => Ok(ReconnectOutcome::Blocked),
        Some("notApplicable") => Ok(ReconnectOutcome::NotApplicable),
        _ => Err(NextError::Unconfirmed),
    }
}

#[cfg(feature = "connected")]
struct LedgerSummary {
    genesis_hash: Option<String>,
    positions: Vec<u64>,
    contiguous_head: Option<u64>,
    gap_positions: Vec<u64>,
    has_gaps: bool,
}

#[cfg(feature = "connected")]
fn summarize_ledger_view(data: &Value) -> Result<LedgerSummary, NextError> {
    let genesis_hash = data
        .get("status")
        .and_then(|s| s.get("genesisHash"))
        .and_then(Value::as_str)
        .filter(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .map(ToOwned::to_owned);
    let mut positions: Vec<u64> = data
        .get("recordPositions")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_u64).collect())
        .unwrap_or_default();
    positions.sort_unstable();
    positions.dedup();

    let mut gap_positions = Vec::new();
    let mut has_gaps = false;
    let mut contiguous_head: Option<u64> = None;
    let mut expected: Option<u64> = None;

    for pos in &positions {
        match expected {
            None => {
                if *pos > 0 {
                    has_gaps = true;
                    for missing in 0..*pos {
                        if gap_positions.len() < CLOUD_CMD_MAX_GAP_POSITIONS {
                            gap_positions.push(missing);
                        } else {
                            break;
                        }
                    }
                } else {
                    contiguous_head = Some(0);
                }
                expected = pos.checked_add(1);
            }
            Some(exp) if *pos == exp => {
                if !has_gaps {
                    contiguous_head = Some(*pos);
                }
                expected = pos.checked_add(1);
            }
            Some(exp) if *pos > exp => {
                has_gaps = true;
                for missing in exp..*pos {
                    if gap_positions.len() < CLOUD_CMD_MAX_GAP_POSITIONS {
                        gap_positions.push(missing);
                    } else {
                        break;
                    }
                }
                expected = pos.checked_add(1);
            }
            Some(_) => {}
        }
    }

    Ok(LedgerSummary {
        genesis_hash,
        positions,
        contiguous_head,
        gap_positions,
        has_gaps,
    })
}

#[cfg(feature = "connected")]
fn compare_against_summary(
    workspace_id: WorkspaceId,
    params: &LedgerCompareParams,
    summary: &LedgerSummary,
) -> LedgerCompareResult {
    if let Some(ref exp_genesis) = params.expected_genesis_hash
        && summary.genesis_hash.as_deref() != Some(exp_genesis.as_str())
    {
        return LedgerCompareResult {
            workspace_id,
            relationship: LedgerRelationship::Mismatch,
            proven_prefix_position: None,
            left_position: params.left_position,
            right_position: params.right_position,
        };
    }

    let Some(proven_head) = summary.contiguous_head else {
        return LedgerCompareResult {
            workspace_id,
            relationship: LedgerRelationship::Unknown,
            proven_prefix_position: None,
            left_position: params.left_position,
            right_position: params.right_position,
        };
    };

    let left_proven = params.left_position <= proven_head;
    let right_proven = params.right_position <= proven_head;
    let relationship = match params.left_position.cmp(&params.right_position) {
        std::cmp::Ordering::Equal if left_proven => LedgerRelationship::Match,
        std::cmp::Ordering::Equal => LedgerRelationship::Unknown,
        std::cmp::Ordering::Greater if left_proven => LedgerRelationship::Newer,
        std::cmp::Ordering::Greater => LedgerRelationship::Unknown,
        std::cmp::Ordering::Less if right_proven => LedgerRelationship::OlderWithProvenPrefix,
        std::cmp::Ordering::Less if left_proven => LedgerRelationship::OlderWithoutProvenPrefix,
        std::cmp::Ordering::Less => LedgerRelationship::Unknown,
    };
    let proven_prefix_position = match relationship {
        LedgerRelationship::Match => Some(params.left_position),
        LedgerRelationship::Newer | LedgerRelationship::OlderWithProvenPrefix => {
            Some(params.right_position.min(params.left_position))
        }
        LedgerRelationship::OlderWithoutProvenPrefix => Some(params.left_position),
        LedgerRelationship::Mismatch | LedgerRelationship::Unknown => None,
    };

    LedgerCompareResult {
        workspace_id,
        relationship,
        proven_prefix_position,
        left_position: params.left_position,
        right_position: params.right_position,
    }
}

/// Validates and dispatches one canonical Phase 4.1 Spec §3.2 RPC method.
#[cfg_attr(not(feature = "connected"), allow(unused_variables))]
pub(crate) async fn run_cloud_command(
    ctx: &ReadySessionContext,
    window: Option<Arc<DesktopWindow>>,
    method: &str,
    params: Value,
) -> Result<Value, NextError> {
    match method {
        METHOD_AUTH_START => {
            let p: AuthStartParams = parse_validated(params)?;
            p.validate()?;
            // No server-side interactive auth-start port is wired yet; auth
            // runs inside DesktopHost via `host/auth-token`.
            Err(NextError::Unsupported)
        }
        METHOD_AUTH_CANCEL => {
            let p: AuthCancelParams = parse_validated(params)?;
            p.validate()?;
            // No server-side auth attempt registry exists yet; do not fabricate cancellation.
            Err(NextError::Unsupported)
        }
        METHOD_AUTH_RETRY => {
            let p: AuthRetryParams = parse_validated(params)?;
            p.validate()?;
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                let value = call_next_cloud(ctx, &window, json!({ "op": "status" })).await?;
                let out = AuthRetryResult {
                    account_state: parse_account_recovery_state(
                        value.get("account").and_then(Value::as_str),
                    ),
                    cloud_state: value
                        .get("cloud")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_owned(),
                    directory_state: value
                        .get("directory")
                        .and_then(Value::as_str)
                        .unwrap_or("unavailable")
                        .to_owned(),
                    verified_at_ms: value.get("verifiedAt").and_then(Value::as_u64),
                };
                to_value(&out)
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_AUTH_SIGN_OUT => {
            let p: AuthSignOutParams = parse_validated(params)?;
            p.validate()?;
            // DesktopHost owns session credentials and remote revocation; do not
            // fabricate local credential clearing or remote cleanup.
            Err(NextError::Unsupported)
        }
        METHOD_WORKSPACE_SELECT => {
            let p: WorkspaceSelectParams = parse_validated(params)?;
            p.validate()?;
            if names_local_workspace(&p.workspace_id.0) {
                verify_local_workspace_access(ctx, &p.workspace_id).await?;
                return to_value(&WorkspaceSelectResult {
                    workspace_id: p.workspace_id,
                    selected: true,
                    access_state: WorkspaceAccessKind::LocalOnly,
                    encrypted: false,
                });
            }
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                let value = call_next_cloud(
                    ctx,
                    &window,
                    json!({ "op": "status", "workspaceId": p.workspace_id.0 }),
                )
                .await?;
                let reason = value.get("reason").and_then(Value::as_str);
                let access = value.get("access").and_then(Value::as_str);
                let encrypted = reason == Some("encrypted");
                let access_state = if encrypted {
                    WorkspaceAccessKind::Locked
                } else if access == Some("authorized") {
                    WorkspaceAccessKind::Authorized
                } else {
                    WorkspaceAccessKind::Unverified
                };
                to_value(&WorkspaceSelectResult {
                    workspace_id: p.workspace_id,
                    selected: true,
                    access_state,
                    encrypted,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_WORKSPACE_CREATE => {
            let p: WorkspaceCreateParams = parse_validated(params)?;
            p.validate()?;
            if p.mode != WorkspaceCreateMode::Encrypted {
                return Err(NextError::Unsupported);
            }
            let account_id = p.account_id.ok_or(NextError::InvalidRequest)?;
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                if ctx.server.next_cloud.is_none() {
                    return Err(NextError::Unsupported);
                }
                let data = call_e2ee_action(
                    ctx,
                    &window,
                    &WorkspaceId("__account__".to_owned()),
                    "desktop_prepare_creation",
                    json!({
                        "accountId": account_id,
                        "requestId": p.request_id,
                        "name": p.name,
                        "slug": p.slug,
                    }),
                )
                .await?;
                // Strip genesisRecordHex and deviceCredentialHash; expose only public genesisHash.
                let genesis_hash = data
                    .get("genesisHashHex")
                    .and_then(Value::as_str)
                    .filter(|h| {
                        h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    })
                    .map(ToOwned::to_owned);
                to_value(&WorkspaceCreateResult {
                    request_id: p.request_id,
                    creation_state: CreationStageState::Prepared,
                    payment_state: CreationSubStage::Unknown,
                    device_setup_state: CreationSubStage::Prepared,
                    backup_state: CreationSubStage::Pending,
                    workspace_id: None,
                    genesis_hash,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_WORKSPACE_RECONNECT => {
            let p: WorkspaceReconnectParams = parse_validated(params)?;
            p.validate()?;
            if names_local_workspace(&p.workspace_id.0) {
                verify_local_workspace_access(ctx, &p.workspace_id).await?;
                return to_value(&WorkspaceReconnectResult {
                    workspace_id: p.workspace_id,
                    result: ReconnectOutcome::NotApplicable,
                    reason: None,
                });
            }
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                let value = call_next_cloud(
                    ctx,
                    &window,
                    json!({ "op": "reconnect", "workspaceId": p.workspace_id.0 }),
                )
                .await?;
                let result = parse_reconnect_outcome(value.get("result").and_then(Value::as_str))?;
                let reason = value
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                to_value(&WorkspaceReconnectResult {
                    workspace_id: p.workspace_id,
                    result,
                    reason,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_PAIRING_START => {
            let p: PairingStartParams = parse_validated(params)?;
            p.validate()?;
            if p.mode.unwrap_or(PairingMode::ShowCode) != PairingMode::ShowCode {
                return Err(NextError::Unsupported);
            }
            let Some(workspace_id) = p.workspace_id else {
                // `next::cloud::pairing` requires an explicit workspaceId; account-level
                // pairing before workspace selection is not yet wired here.
                return Err(NextError::Unsupported);
            };
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                let value = call_next_cloud(
                    ctx,
                    &window,
                    json!({ "op": "pairStart", "workspaceId": workspace_id.0 }),
                )
                .await?;
                let attempt_id = value
                    .get("attemptId")
                    .and_then(Value::as_str)
                    .ok_or(NextError::Unconfirmed)?
                    .to_owned();
                let state = value
                    .get("state")
                    .and_then(Value::as_str)
                    .ok_or(NextError::Unconfirmed)?
                    .to_owned();
                let expires_at_ms = value.get("expiresAt").and_then(Value::as_u64);
                to_value(&PairingStartResult {
                    workspace_id: Some(workspace_id),
                    attempt_id,
                    state,
                    expires_at_ms,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_ADMISSION_DECIDE => {
            let p: AdmissionDecideParams = parse_validated(params)?;
            p.validate()?;
            // Existing `desktop_approve_member_join` does not enforce
            // `deviceId` + `observedKeyPackageVersion` pinning required by Spec §6.3.
            if p.decision == AdmissionDecision::Approve {
                return Err(NextError::Unsupported);
            }
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                if ctx.server.next_cloud.is_none() {
                    return Err(NextError::Unsupported);
                }
                let data = call_e2ee_action(
                    ctx,
                    &window,
                    &p.workspace_id,
                    "desktop_reject_member_join",
                    json!({ "requestId": p.request_id }),
                )
                .await?;
                if data.get("state").and_then(Value::as_str) != Some("rejected") {
                    return Err(NextError::Unconfirmed);
                }
                to_value(&AdmissionDecideResult {
                    workspace_id: p.workspace_id,
                    request_id: p.request_id,
                    decision: AdmissionDecision::Reject,
                    admitted: false,
                    key_delivery: KeyDeliveryState::NotApplicable,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_MACHINE_RESOLVE_CONFLICTS => {
            let p: MachineResolveConflictsParams = parse_validated(params)?;
            p.validate()?;
            // Existing `desktop_sign_fork_claim_resolution` only returns a raw signed
            // envelope without submitting or verifying remaining conflicts / execution eligibility.
            Err(NextError::Unsupported)
        }
        METHOD_LEDGER_AUDIT => {
            let p: LedgerAuditParams = parse_validated(params)?;
            p.validate()?;
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                if ctx.server.next_cloud.is_none() {
                    return Err(NextError::Unsupported);
                }
                let data = call_e2ee_action(
                    ctx,
                    &window,
                    &p.workspace_id,
                    "desktop_ledger_view",
                    json!({}),
                )
                .await?;
                let summary = summarize_ledger_view(&data)?;
                if let Some(ref exp) = p.expected_genesis_hash
                    && summary.genesis_hash.as_deref() != Some(exp.as_str())
                {
                    return Err(NextError::Stale);
                }
                let status = if summary.positions.is_empty() {
                    LedgerAuditStatus::Unavailable
                } else if summary.has_gaps {
                    LedgerAuditStatus::GapDetected
                } else {
                    LedgerAuditStatus::Complete
                };
                to_value(&LedgerAuditResult {
                    workspace_id: p.workspace_id,
                    status,
                    verified_position: summary.contiguous_head,
                    record_count: u64::try_from(summary.positions.len()).unwrap_or(u64::MAX),
                    has_gaps: summary.has_gaps,
                    gap_positions: summary.gap_positions,
                    genesis_hash: summary.genesis_hash,
                })
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        METHOD_LEDGER_COMPARE => {
            let p: LedgerCompareParams = parse_validated(params)?;
            p.validate()?;
            #[cfg(feature = "connected")]
            {
                let Some(window) = window else {
                    return Err(NextError::Unsupported);
                };
                if ctx.server.next_cloud.is_none() {
                    return Err(NextError::Unsupported);
                }
                let data = call_e2ee_action(
                    ctx,
                    &window,
                    &p.workspace_id,
                    "desktop_ledger_view",
                    json!({}),
                )
                .await?;
                let summary = summarize_ledger_view(&data)?;
                let out = compare_against_summary(p.workspace_id.clone(), &p, &summary);
                to_value(&out)
            }
            #[cfg(not(feature = "connected"))]
            {
                Err(NextError::Unsupported)
            }
        }
        _ => Err(NextError::Unsupported),
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "connected")]
    #[test]
    fn summarize_ledger_view_detects_gaps_and_strips_raw_hex() {
        use super::*;
        let genesis = "ab".repeat(32);
        let raw = json!({
            "status": { "genesisHash": genesis },
            "stateHex": "deadbeef",
            "recordsHex": ["cafe", "babe"],
            "recordPositions": [0, 1, 3, 4]
        });
        let summary = summarize_ledger_view(&raw).expect("summary");
        assert_eq!(summary.genesis_hash.as_deref(), Some(genesis.as_str()));
        assert_eq!(summary.contiguous_head, Some(1));
        assert!(summary.has_gaps);
        assert_eq!(summary.gap_positions, vec![2]);

        let ws = WorkspaceId("ws-e2ee".to_owned());
        let cmp = compare_against_summary(
            ws.clone(),
            &LedgerCompareParams {
                workspace_id: ws.clone(),
                left_position: 1,
                right_position: 4,
                expected_genesis_hash: Some(genesis.clone()),
            },
            &summary,
        );
        assert_eq!(
            cmp.relationship,
            LedgerRelationship::OlderWithoutProvenPrefix
        );
        assert_eq!(cmp.proven_prefix_position, Some(1));

        let mismatch = compare_against_summary(
            ws.clone(),
            &LedgerCompareParams {
                workspace_id: ws,
                left_position: 0,
                right_position: 0,
                expected_genesis_hash: Some("cd".repeat(32)),
            },
            &summary,
        );
        assert_eq!(mismatch.relationship, LedgerRelationship::Mismatch);
        assert_eq!(mismatch.proven_prefix_position, None);
    }
}
