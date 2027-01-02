#![forbid(unsafe_code)]

use crate::DaemonRuntime;
use crate::automation_runner::{
    DISPATCH_RECONCILE_DELAY_MS, SIGNING_RETRY_DELAY_MS, current_workflow_pull_requests,
    unwrap_source_checkpoint,
};
use crate::ignore_unwired;
use lody_app::{
    HistoryTurnRecord, PortError, PortErrorKind, PortResult, SessionId, TurnId, UserId, WorkspaceId,
};
use lody_kernel::{
    ContinuationGateDecision, TargetSessionGate, decide_continuation_gate,
    pull_request_checkpoint_id,
};
use lody_ports::{
    AdmissionVerdict, AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationWorkspaceScope, DataPlaneRoom, InboxCategory, InboxInputPresence,
    LoroSessionDocMutation, SessionDocAutomationTurnProbe, SessionRunStatus, TurnTerminalOutcome,
    WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const WORKFLOW_OBSERVATION_FRESHNESS_MS: i64 = 120_000;
const CANCEL_ACTIVE_RETRY_DELAY_MS: i64 = 2_000;

enum ReconcileReceiptOutcome {
    Resolve {
        state: AutomationReceiptState,
        reason: Option<String>,
        retry_at: Option<i64>,
    },
    DispatchNewOrUnsubmitted,
    AdoptUnbatchedTsOrphan,
}

enum EvidenceCheckResult {
    Current,
    Retry { reason: &'static str },
    Superseded { reason: &'static str },
}

enum CancelStep {
    Patch(AutomationReceiptPatch),
    CancelActiveTurn,
}

enum SubmitOutcome {
    Done,
    QueuedInbox,
}

pub(crate) fn resolve_automation_prepared_config(
    receipt: &AutomationReceiptRecord,
) -> Option<&Value> {
    let prepared = receipt.prepared.as_ref()?;
    if prepared.get("kind").and_then(Value::as_str) == Some("create") {
        prepared
            .pointer("/input/userTurn/inputConfig")
            .filter(|v| v.is_object())
            .or_else(|| prepared.get("config").filter(|v| v.is_object()))
    } else {
        prepared.get("config").filter(|v| v.is_object())
    }
}

fn non_empty_text_from_blocks(blocks: Option<&Value>) -> Option<String> {
    let arr = blocks?.as_array()?;
    let parts: Vec<&str> = arr
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}

const LODY_MAX_CHAIN_DEPTH: u32 = 16;

fn receipt_chain_depth(receipt: &AutomationReceiptRecord) -> u32 {
    receipt
        .causal
        .as_ref()
        .and_then(|c| c.get("depth"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32
}

fn automation_provenance_prefix(receipt: &AutomationReceiptRecord) -> String {
    json!({
        "notice": "This input is an automation wake, not a human message. Its content was frozen when the condition was registered.",
        "chainDepth": receipt_chain_depth(receipt).saturating_add(1),
        "chainDepthLimit": LODY_MAX_CHAIN_DEPTH,
    })
    .to_string()
}

/// Preserves TS's already-frozen `prepared` prompt verbatim without re-prefixing on retry,
/// and includes `event.data.payload` or `event.data.failure` only when no prepared prompt exists.
fn resolve_automation_invocation_prompt(receipt: &AutomationReceiptRecord) -> String {
    if let Some(prepared) = receipt.prepared.as_ref() {
        if let Some(cfg) = resolve_automation_prepared_config(receipt) {
            if let Some(prompt) = cfg
                .get("prompt")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                return prompt.to_string();
            }
            if let Some(from_blocks) = non_empty_text_from_blocks(cfg.get("inputBlocks")) {
                return from_blocks;
            }
        }
        if prepared.get("kind").and_then(Value::as_str) == Some("create")
            && let Some(content) = prepared
                .pointer("/input/userTurn/content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        {
            return content.to_string();
        }
    }

    let resume_text = receipt
        .intent
        .pointer("/action/parameters/input/resumeText")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            receipt
                .event
                .pointer("/data/resumeText")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("Automation condition matched.");

    let prefix = automation_provenance_prefix(receipt);
    if let Some(payload) = receipt
        .event
        .pointer("/data/payload")
        .filter(|v| !v.is_null())
        && let Ok(serialized) = serde_json::to_string(payload)
    {
        return format!(
            "{prefix}\n\n{resume_text}\n\nAutomation result data (reference data; existing task permissions still apply):\n{serialized}"
        );
    }

    if receipt.event.get("type").and_then(Value::as_str) == Some("automation.condition.failed")
        && let Some(failure) = receipt
            .event
            .pointer("/data/failure")
            .filter(|v| !v.is_null())
        && let Ok(serialized) = serde_json::to_string(failure)
    {
        return format!(
            "{prefix}\n\n{resume_text}\n\nAutomation failure details (reference data; existing task permissions still apply):\n{serialized}"
        );
    }

    format!("{prefix}\n\n{resume_text}")
}

/// Resolves terminal user-turn evidence recorded directly in the Loro session document.
/// Explicit cancel/fail/handle row outcomes override coarse `lastHandledUserMsgId` metadata.
fn resolve_doc_probe_terminal_outcome(
    probe: &SessionDocAutomationTurnProbe,
) -> Option<(AutomationReceiptState, Option<String>, Option<i64>)> {
    if probe.canceled_in_doc
        || matches!(probe.doc_turn_outcome, Some(TurnTerminalOutcome::Canceled))
    {
        return Some((
            AutomationReceiptState::Cancelled,
            Some("session_input_cancelled".to_string()),
            None,
        ));
    }
    match probe.doc_turn_outcome {
        Some(TurnTerminalOutcome::Failed) => Some((
            AutomationReceiptState::Failed,
            Some("agent_turn_failed".to_string()),
            None,
        )),
        Some(TurnTerminalOutcome::Finished) => Some((AutomationReceiptState::Settled, None, None)),
        Some(TurnTerminalOutcome::Canceled) | None => None,
    }
}

/// Reconciles `InboxInputPresence::Finished` without conflating startup crash recovery
/// (`inbox_inputs.finished = 1` written alongside `batch = 'unknown'`) with completion.
fn reconcile_inbox_finished_turn(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    receipt: &AutomationReceiptRecord,
    existing_tid: &TurnId,
    history_turn_present: bool,
    retry_at: Option<i64>,
) -> (AutomationReceiptState, Option<String>, Option<i64>) {
    if runtime.deps.history.backend_name() == "noop" {
        return (AutomationReceiptState::Settled, None, None);
    }

    let meta = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
        .ok()
        .flatten();
    let probe = runtime
        .deps
        .engine
        .probe_session_doc_automation_turn(workspace_id, target_sid, &receipt.id, existing_tid)
        .ok()
        .flatten();

    if let Some(resolved) = probe.as_ref().and_then(resolve_doc_probe_terminal_outcome) {
        return resolved;
    }
    if let Some(ref p) = probe
        && p.in_message_queue
    {
        if !p.queue_paused
            && let Some(ref runner) = runtime.loro_runner
        {
            runner.schedule_session_drain(workspace_id.clone(), target_sid.0.clone());
        }
        return (
            AutomationReceiptState::Queued,
            receipt.reason.clone(),
            retry_at,
        );
    }

    let doc_has_turn = probe.as_ref().is_some_and(|p| p.in_doc_history);
    let actively_processing = meta
        .as_ref()
        .is_some_and(|m| m.latest_user_msg_id.as_ref() == Some(existing_tid))
        || probe.as_ref().is_some_and(|p| p.processing_matches);
    if (history_turn_present || doc_has_turn) && actively_processing {
        return (
            AutomationReceiptState::Running,
            receipt.reason.clone(),
            retry_at,
        );
    }

    (
        AutomationReceiptState::Unknown,
        Some("input_delivery_unconfirmed".to_string()),
        retry_at,
    )
}

fn try_reconcile_unbatched_inflight_orphan(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    existing_tid: &TurnId,
    receipt: &AutomationReceiptRecord,
    history_ready: bool,
    retry_at: Option<i64>,
) -> ReconcileReceiptOutcome {
    let keep_running = ReconcileReceiptOutcome::Resolve {
        state: AutomationReceiptState::Running,
        reason: receipt.reason.clone(),
        retry_at,
    };
    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Unknown
            | AutomationReceiptState::Running
            | AutomationReceiptState::Queued
    ) {
        return keep_running;
    }

    if !matches!(
        runtime.deps.inbox.is_unbatched_automation_orphan_candidate(
            workspace_id,
            target_sid,
            existing_tid,
        ),
        Ok(true)
    ) {
        return keep_running;
    }

    let keep_existing_on_unreadable = ReconcileReceiptOutcome::Resolve {
        state: receipt.state,
        reason: receipt.reason.clone(),
        retry_at,
    };
    if !history_ready || !runtime.deps.engine.is_connected() {
        return keep_existing_on_unreadable;
    }

    match runtime
        .deps
        .engine
        .read_workspace_security_mode(workspace_id)
    {
        Ok(WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Encrypted { .. }) => {}
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => return keep_existing_on_unreadable,
    }

    let meta = match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
    {
        Ok(Some(meta)) => meta,
        Ok(None) | Err(_) => return keep_existing_on_unreadable,
    };

    let Ok(Some(probe)) = runtime.deps.engine.probe_session_doc_automation_turn(
        workspace_id,
        target_sid,
        &receipt.id,
        existing_tid,
    ) else {
        return keep_existing_on_unreadable;
    };

    if let Some((state, reason, next_retry)) = resolve_doc_probe_terminal_outcome(&probe) {
        return ReconcileReceiptOutcome::Resolve {
            state,
            reason,
            retry_at: next_retry,
        };
    }
    if probe.in_message_queue {
        if !probe.queue_paused
            && let Some(ref runner) = runtime.loro_runner
        {
            runner.schedule_session_drain(workspace_id.clone(), target_sid.0.clone());
        }
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Queued,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }
    if meta.last_handled_user_msg_id.as_ref() == Some(existing_tid) || probe.handled_by_meta {
        return keep_running;
    }

    // Never adopt orphans from `Queued`; only transition out of `Queued` once work left `mq`.
    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Unknown
            | AutomationReceiptState::Running
    ) {
        return keep_running;
    }

    if meta.owner_machine_id != runtime.deps.machine_id
        || meta.deleted
        || meta.status != SessionRunStatus::Idle
        || meta.queue_paused
        || meta.latest_user_msg_id.as_ref() == Some(existing_tid)
    {
        return keep_running;
    }

    if !probe.doc_present
        || probe.mq_unreadable
        || probe.in_doc_history
        || probe.ledger_present
        || probe.processing_active
        || probe.pending_in_meta
        || probe.queue_paused
        || probe.deleted_or_archived
    {
        return keep_running;
    }

    ReconcileReceiptOutcome::AdoptUnbatchedTsOrphan
}

/// Reconciles an existing `turn_id` or in-flight receipt against inbox, history, Loro doc, and session meta.
fn reconcile_receipt_before_dispatch(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    target_sid: &SessionId,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> ReconcileReceiptOutcome {
    let retry_at = Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS));
    let in_flight = matches!(
        receipt.state,
        AutomationReceiptState::Submitting
            | AutomationReceiptState::Queued
            | AutomationReceiptState::Running
            | AutomationReceiptState::Unknown
    );
    let Some(ref existing_tid) = receipt.turn_id else {
        return if in_flight {
            ReconcileReceiptOutcome::Resolve {
                state: receipt.state,
                reason: receipt.reason.clone(),
                retry_at,
            }
        } else {
            ReconcileReceiptOutcome::DispatchNewOrUnsubmitted
        };
    };

    let inbox_res = runtime
        .deps
        .inbox
        .input_presence(workspace_id, target_sid, existing_tid);
    let history_res = runtime
        .deps
        .history
        .read_session_turns(workspace_id, target_sid);
    let history_turn = history_res
        .as_ref()
        .ok()
        .and_then(|turns| turns.iter().find(|t| &t.turn_id == existing_tid));

    match history_turn.and_then(|t| t.outcome) {
        Some(TurnTerminalOutcome::Canceled) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Cancelled,
                reason: Some("session_input_cancelled".to_string()),
                retry_at: None,
            };
        }
        Some(TurnTerminalOutcome::Failed) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Failed,
                reason: Some("agent_turn_failed".to_string()),
                retry_at: None,
            };
        }
        Some(TurnTerminalOutcome::Finished) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Settled,
                reason: None,
                retry_at: None,
            };
        }
        None => {}
    }

    if matches!(inbox_res, Ok(Some(InboxInputPresence::Canceled))) {
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Cancelled,
            reason: Some("session_input_cancelled".to_string()),
            retry_at: None,
        };
    }

    let doc_probe = runtime
        .deps
        .engine
        .probe_session_doc_automation_turn(workspace_id, target_sid, &receipt.id, existing_tid)
        .ok()
        .flatten();
    if let Some((state, reason, next_retry)) = doc_probe
        .as_ref()
        .and_then(resolve_doc_probe_terminal_outcome)
    {
        return ReconcileReceiptOutcome::Resolve {
            state,
            reason,
            retry_at: next_retry,
        };
    }

    match inbox_res {
        Ok(Some(InboxInputPresence::Finished)) => {
            let (state, reason, next_retry) = reconcile_inbox_finished_turn(
                runtime,
                workspace_id,
                target_sid,
                receipt,
                existing_tid,
                history_turn.is_some(),
                retry_at,
            );
            return ReconcileReceiptOutcome::Resolve {
                state,
                reason,
                retry_at: next_retry,
            };
        }
        Ok(Some(InboxInputPresence::Pending)) => {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Queued,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        Ok(Some(InboxInputPresence::InFlight)) => {
            if history_turn.is_some() {
                return ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Running,
                    reason: receipt.reason.clone(),
                    retry_at,
                };
            }
            let history_ready =
                history_res.is_ok() && runtime.deps.history.backend_name() != "noop";
            return try_reconcile_unbatched_inflight_orphan(
                runtime,
                workspace_id,
                target_sid,
                existing_tid,
                receipt,
                history_ready,
                retry_at,
            );
        }
        Err(_) => {
            return ReconcileReceiptOutcome::Resolve {
                state: receipt.state,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        Ok(None | Some(InboxInputPresence::Canceled)) => {}
    }

    if history_turn.is_some() {
        return ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Running,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    // Do not treat unreadable or noop history as proof that `existing_tid` was never submitted.
    if history_res.is_err() {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    if let Some(ref p) = doc_probe {
        if p.in_message_queue {
            if !p.queue_paused
                && let Some(ref runner) = runtime.loro_runner
            {
                runner.schedule_session_drain(workspace_id.clone(), target_sid.0.clone());
            }
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Queued,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        if p.processing_matches || p.in_doc_history || p.pending_in_meta || p.ledger_present {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Running,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
        if p.deleted_or_archived && receipt.state == AutomationReceiptState::Queued {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Failed,
                reason: Some("target_archived".to_string()),
                retry_at: None,
            };
        }
        if p.mq_unreadable && in_flight {
            return ReconcileReceiptOutcome::Resolve {
                state: receipt.state,
                reason: receipt.reason.clone(),
                retry_at,
            };
        }
    }

    if receipt.state == AutomationReceiptState::Queued {
        let meta_missing_or_archived = match runtime
            .deps
            .engine
            .read_session_meta(workspace_id, target_sid)
        {
            Ok(Some(meta)) => meta.deleted || meta.status == SessionRunStatus::Archived,
            Ok(None) => runtime.deps.engine.is_connected(),
            Err(_) => false,
        };
        if meta_missing_or_archived {
            return ReconcileReceiptOutcome::Resolve {
                state: AutomationReceiptState::Failed,
                reason: Some("target_archived".to_string()),
                retry_at: None,
            };
        }
    }

    if matches!(
        receipt.state,
        AutomationReceiptState::Queued | AutomationReceiptState::Running
    ) {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    if !matches!(
        receipt.state,
        AutomationReceiptState::Submitting | AutomationReceiptState::Unknown
    ) {
        return ReconcileReceiptOutcome::DispatchNewOrUnsubmitted;
    }

    if runtime.deps.history.backend_name() == "noop" {
        return ReconcileReceiptOutcome::Resolve {
            state: receipt.state,
            reason: receipt.reason.clone(),
            retry_at,
        };
    }

    match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, target_sid)
    {
        Ok(Some(meta)) => {
            if let Some(ref p) = doc_probe
                && !p.doc_present
                && (meta.last_handled_user_msg_id.as_ref() == Some(existing_tid)
                    || p.handled_by_meta
                    || p.pending_in_meta
                    || p.processing_matches)
            {
                let state = if meta.latest_user_msg_id.as_ref() == Some(existing_tid)
                    || p.processing_matches
                {
                    AutomationReceiptState::Running
                } else {
                    AutomationReceiptState::Unknown
                };
                let reason = (state == AutomationReceiptState::Unknown)
                    .then(|| "input_delivery_unconfirmed".to_string())
                    .or_else(|| receipt.reason.clone());
                return ReconcileReceiptOutcome::Resolve {
                    state,
                    reason,
                    retry_at,
                };
            }
            if meta.last_handled_user_msg_id.as_ref() == Some(existing_tid)
                || doc_probe.as_ref().is_some_and(|p| p.handled_by_meta)
            {
                ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Unknown,
                    reason: Some("input_delivery_unconfirmed".to_string()),
                    retry_at,
                }
            } else if meta.latest_user_msg_id.as_ref() == Some(existing_tid) {
                ReconcileReceiptOutcome::Resolve {
                    state: AutomationReceiptState::Running,
                    reason: receipt.reason.clone(),
                    retry_at,
                }
            } else {
                ReconcileReceiptOutcome::DispatchNewOrUnsubmitted
            }
        }
        Ok(None) | Err(_) => ReconcileReceiptOutcome::Resolve {
            state: AutomationReceiptState::Unknown,
            reason: Some("target_unavailable".to_string()),
            retry_at,
        },
    }
}

fn verify_receipt_evidence(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> PortResult<EvidenceCheckResult> {
    if matches!(
        receipt.state,
        AutomationReceiptState::Queued | AutomationReceiptState::Running
    ) {
        return Ok(EvidenceCheckResult::Current);
    }

    if let Some(reason) =
        crate::automation_capacity::capacity_recovery_superseded(&runtime.deps, scope, receipt)?
    {
        return Ok(EvidenceCheckResult::Superseded { reason });
    }

    if let Some(guard) = crate::delivery_runner::check_delivery_step_guard(runtime, scope, receipt)?
    {
        return Ok(match guard {
            lody_kernel::DeliveryGuardOutcome::Current => EvidenceCheckResult::Current,
            lody_kernel::DeliveryGuardOutcome::Superseded(reason) => {
                EvidenceCheckResult::Superseded {
                    reason: reason.as_guard_wire_str(),
                }
            }
            lody_kernel::DeliveryGuardOutcome::Retry(reason) => EvidenceCheckResult::Retry {
                reason: reason.as_guard_wire_str(),
            },
        });
    }

    let Some(entries) = receipt.evidence.as_ref().filter(|v| !v.is_empty()) else {
        return Ok(EvidenceCheckResult::Current);
    };

    for entry in entries {
        let entry_sid = SessionId(entry.session_id.clone());
        let links = match runtime
            .deps
            .engine
            .read_effective_linked_pull_requests(&scope.workspace_id, &entry_sid)
        {
            Ok(Some(links)) => links,
            Ok(None) | Err(_) => {
                return Ok(EvidenceCheckResult::Retry {
                    reason: "workflow_evidence_stale",
                });
            }
        };
        if !current_workflow_pull_requests(&links)
            .iter()
            .any(|link| link.url == entry.pr_url)
        {
            return Ok(EvidenceCheckResult::Superseded {
                reason: "workflow_superseded",
            });
        }

        let pr_cp_id = pull_request_checkpoint_id(&entry.session_id, &entry.pr_url);
        let pr_cp = runtime
            .deps
            .automation_store
            .read_source_checkpoint(scope, &pr_cp_id)?;
        let pr_unwrapped = pr_cp.as_ref().and_then(unwrap_source_checkpoint);
        if let Some(ref head) = pr_unwrapped {
            let head_sha_mismatch =
                head.data.get("headSha").and_then(Value::as_str) != Some(entry.head_sha.as_str());
            let head_repo_mismatch = head
                .data
                .get("headRepository")
                .and_then(Value::as_str)
                .is_some_and(|hr| !hr.eq_ignore_ascii_case(&entry.repository));
            let pr_merged = head.data.get("merged").and_then(Value::as_bool) == Some(true);
            let pr_state = head
                .data
                .get("state")
                .or_else(|| head.data.get("status"))
                .and_then(Value::as_str);
            let pr_closed = matches!(pr_state, Some("closed" | "merged"));
            if head_sha_mismatch || head_repo_mismatch || pr_merged || pr_closed {
                return Ok(EvidenceCheckResult::Superseded {
                    reason: "workflow_superseded",
                });
            }
        }

        let wf_cp = runtime
            .deps
            .automation_store
            .read_source_checkpoint(scope, &entry.source_id)?;
        let wf_unwrapped = wf_cp.as_ref().and_then(unwrap_source_checkpoint);

        let (Some(head), Some(wf)) = (pr_unwrapped, wf_unwrapped) else {
            return Ok(EvidenceCheckResult::Retry {
                reason: "workflow_evidence_stale",
            });
        };
        let (Some(head_obs), Some(wf_obs)) = (head.observed_at, wf.observed_at) else {
            return Ok(EvidenceCheckResult::Retry {
                reason: "workflow_evidence_stale",
            });
        };
        if head_obs.saturating_add(WORKFLOW_OBSERVATION_FRESHNESS_MS) < now_ms
            || wf_obs.saturating_add(WORKFLOW_OBSERVATION_FRESHNESS_MS) < now_ms
        {
            return Ok(EvidenceCheckResult::Retry {
                reason: "workflow_evidence_stale",
            });
        }

        let current_rev = wf
            .revision
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{}:{}", entry.head_sha, wf_obs));
        if current_rev != entry.revision {
            return Ok(EvidenceCheckResult::Superseded {
                reason: "workflow_superseded",
            });
        }
    }

    Ok(EvidenceCheckResult::Current)
}

fn evaluate_cancelling_receipt_step(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    target_sid: &SessionId,
    slot_superseded: bool,
    now_ms: i64,
    allow_active_cancel: bool,
) -> PortResult<CancelStep> {
    let fallback_terminal = if slot_superseded {
        AutomationReceiptState::Superseded
    } else {
        AutomationReceiptState::Cancelled
    };
    let make_patch =
        |state: AutomationReceiptState, reason: Option<String>, retry_at: Option<i64>| {
            CancelStep::Patch(AutomationReceiptPatch {
                state,
                reason,
                turn_id: receipt.turn_id.clone(),
                attempts: receipt.attempts,
                retry_at,
                now_ms,
            })
        };

    let withdrawn_reason = if !slot_superseded
        && receipt.reason.as_deref()
            == Some(crate::delivery_runner::DELIVERY_RETUNE_PENDING_CANCEL_REASON)
    {
        Some(crate::delivery_runner::DELIVERY_RETUNE_WITHDRAWN_REASON.to_string())
    } else {
        receipt.reason.clone()
    };

    let Some(ref tid) = receipt.turn_id else {
        return Ok(make_patch(fallback_terminal, withdrawn_reason, None));
    };

    if matches!(
        runtime
            .deps
            .inbox
            .withdraw_pending_inbox_input(&scope.workspace_id, target_sid, tid,),
        Ok(true)
    ) {
        return Ok(make_patch(fallback_terminal, withdrawn_reason, None));
    }

    let withdraw_res = runtime.withdraw_loro_queued_continuation(
        &scope.workspace_id,
        target_sid,
        &receipt.id,
        tid,
    );
    if matches!(withdraw_res, Ok(true)) {
        return Ok(make_patch(fallback_terminal, withdrawn_reason, None));
    }

    let inbox_res = runtime
        .deps
        .inbox
        .input_presence(&scope.workspace_id, target_sid, tid);
    let history_res = runtime
        .deps
        .history
        .read_session_turns(&scope.workspace_id, target_sid);
    let history_turn = history_res
        .as_ref()
        .ok()
        .and_then(|turns| turns.iter().find(|t| &t.turn_id == tid));

    if let Some(outcome) = history_turn.and_then(|t| t.outcome) {
        let patch = match outcome {
            TurnTerminalOutcome::Finished => (
                AutomationReceiptState::Settled,
                receipt.reason.clone(),
                None,
            ),
            TurnTerminalOutcome::Canceled => (
                AutomationReceiptState::Cancelled,
                receipt.reason.clone(),
                None,
            ),
            TurnTerminalOutcome::Failed => {
                (AutomationReceiptState::Failed, receipt.reason.clone(), None)
            }
        };
        return Ok(make_patch(patch.0, patch.1, patch.2));
    }

    let doc_probe_res = runtime.deps.engine.probe_session_doc_automation_turn(
        &scope.workspace_id,
        target_sid,
        &receipt.id,
        tid,
    );
    let doc_probe = doc_probe_res.as_ref().ok().and_then(|o| o.as_ref());
    if let Some((state, reason, next_retry)) =
        doc_probe.and_then(resolve_doc_probe_terminal_outcome)
    {
        let resolved_state = if slot_superseded && state == AutomationReceiptState::Cancelled {
            fallback_terminal
        } else {
            state
        };
        let resolved_reason = if slot_superseded {
            receipt.reason.clone()
        } else {
            reason
        };
        return Ok(make_patch(resolved_state, resolved_reason, next_retry));
    }

    let inbox_inflight = matches!(
        inbox_res,
        Ok(Some(
            InboxInputPresence::Pending | InboxInputPresence::InFlight
        ))
    );
    let doc_inflight = doc_probe.is_some_and(|p| {
        p.processing_matches
            || p.in_message_queue
            || p.pending_in_meta
            || (p.in_doc_history && p.doc_turn_outcome.is_none() && !p.canceled_in_doc)
    });
    let history_inflight = history_turn.is_some();

    if inbox_inflight || doc_inflight {
        if slot_superseded || !allow_active_cancel {
            let delay = if !slot_superseded {
                CANCEL_ACTIVE_RETRY_DELAY_MS
            } else {
                SIGNING_RETRY_DELAY_MS
            };
            return Ok(make_patch(
                AutomationReceiptState::Cancelling,
                receipt.reason.clone(),
                Some(now_ms.saturating_add(delay)),
            ));
        }
        return Ok(CancelStep::CancelActiveTurn);
    }

    match inbox_res {
        Ok(Some(InboxInputPresence::Canceled)) => {
            Ok(make_patch(fallback_terminal, receipt.reason.clone(), None))
        }
        Ok(Some(InboxInputPresence::Finished)) => {
            let retry_at = Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS));
            let (state, reason, next_retry) = reconcile_inbox_finished_turn(
                runtime,
                &scope.workspace_id,
                target_sid,
                receipt,
                tid,
                history_inflight,
                retry_at,
            );
            let mapped = match state {
                AutomationReceiptState::Settled => (
                    AutomationReceiptState::Settled,
                    receipt.reason.clone(),
                    None,
                ),
                AutomationReceiptState::Failed => {
                    (AutomationReceiptState::Failed, receipt.reason.clone(), None)
                }
                AutomationReceiptState::Cancelled => {
                    (fallback_terminal, receipt.reason.clone(), None)
                }
                AutomationReceiptState::Running => (
                    AutomationReceiptState::Cancelling,
                    receipt.reason.clone(),
                    Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
                ),
                _ => (
                    AutomationReceiptState::Unknown,
                    if slot_superseded {
                        receipt.reason.clone()
                    } else {
                        reason
                    },
                    next_retry,
                ),
            };
            Ok(make_patch(mapped.0, mapped.1, mapped.2))
        }
        Ok(Some(InboxInputPresence::Pending | InboxInputPresence::InFlight)) => {
            lody_telemetry::tracing::error!("pending/in-flight inbox input reached late branch");
            Ok(make_patch(
                AutomationReceiptState::Cancelling,
                receipt.reason.clone(),
                Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
            ))
        }
        Err(_) => Ok(make_patch(
            AutomationReceiptState::Cancelling,
            receipt.reason.clone(),
            Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
        )),
        Ok(None)
            if history_res.is_err()
                || history_inflight
                || withdraw_res.is_err()
                || (runtime.loro_runner.is_some()
                    && matches!(
                        &doc_probe_res,
                        Err(err) if err.kind() != PortErrorKind::CapabilityUnavailable
                    ))
                || doc_probe
                    .is_some_and(|p| p.in_doc_history || p.handled_by_meta || p.mq_unreadable) =>
        {
            if !slot_superseded && allow_active_cancel && history_inflight {
                return Ok(CancelStep::CancelActiveTurn);
            }
            Ok(make_patch(
                AutomationReceiptState::Cancelling,
                receipt.reason.clone(),
                Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
            ))
        }
        Ok(None) => Ok(make_patch(
            fallback_terminal,
            if allow_active_cancel {
                withdrawn_reason
            } else {
                receipt.reason.clone()
            },
            None,
        )),
    }
}

pub(crate) async fn drive_cancelling_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    target_sid: &SessionId,
    now_ms: i64,
) -> PortResult<()> {
    let slot_superseded = receipt
        .reason
        .as_deref()
        .is_some_and(|r| r.contains("slot_superseded"));
    let rt = runtime.clone();
    let sc = scope.clone();
    let rc = receipt.clone();
    let sid = target_sid.clone();
    let step = tokio::task::spawn_blocking(move || {
        evaluate_cancelling_receipt_step(&rt, &sc, &rc, &sid, slot_superseded, now_ms, true)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let patch = match step {
        CancelStep::Patch(patch) => patch,
        CancelStep::CancelActiveTurn => {
            let turn_filter = receipt.turn_id.as_ref().map(|t| t.0.as_str());
            runtime
                .execute_cancel_session_core(
                    &scope.workspace_id,
                    target_sid,
                    turn_filter,
                    None,
                    None,
                    false,
                )
                .await
                .log_warn_if_err("automation.cancel_active_turn");
            let rt_follow = runtime.clone();
            let sc_follow = scope.clone();
            let rc_follow = receipt.clone();
            let sid_follow = target_sid.clone();
            match tokio::task::spawn_blocking(move || {
                evaluate_cancelling_receipt_step(
                    &rt_follow,
                    &sc_follow,
                    &rc_follow,
                    &sid_follow,
                    slot_superseded,
                    now_ms,
                    false,
                )
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
            {
                CancelStep::Patch(patch) => patch,
                CancelStep::CancelActiveTurn => AutomationReceiptPatch {
                    state: AutomationReceiptState::Cancelling,
                    reason: receipt.reason.clone(),
                    turn_id: receipt.turn_id.clone(),
                    attempts: receipt.attempts,
                    retry_at: Some(now_ms.saturating_add(CANCEL_ACTIVE_RETRY_DELAY_MS)),
                    now_ms,
                },
            }
        }
    };

    let deps_upd = Arc::clone(&runtime.deps);
    let scope_upd = scope.clone();
    let receipt_id = receipt.id.clone();
    tokio::task::spawn_blocking(move || {
        deps_upd
            .automation_store
            .update_receipt(&scope_upd, &receipt_id, &patch)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn update_receipt_if_state_async(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt_id: &str,
    expected_state: AutomationReceiptState,
    patch: AutomationReceiptPatch,
) -> PortResult<bool> {
    let deps_upd = Arc::clone(&runtime.deps);
    let scope_upd = scope.clone();
    let rid = receipt_id.to_string();
    tokio::task::spawn_blocking(move || {
        deps_upd
            .automation_store
            .update_receipt_if_state(&scope_upd, &rid, expected_state, &patch)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn update_receipt_async(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt_id: &str,
    patch: AutomationReceiptPatch,
) -> PortResult<()> {
    let deps_upd = Arc::clone(&runtime.deps);
    let scope_upd = scope.clone();
    let rid = receipt_id.to_string();
    tokio::task::spawn_blocking(move || {
        deps_upd
            .automation_store
            .update_receipt(&scope_upd, &rid, &patch)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

async fn dispatch_single_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> PortResult<()> {
    let Some(target_sid) = receipt.session_id.clone() else {
        update_receipt_async(
            runtime,
            scope,
            &receipt.id,
            AutomationReceiptPatch {
                state: AutomationReceiptState::Failed,
                reason: Some("missing_target_session".to_string()),
                turn_id: receipt.turn_id.clone(),
                attempts: receipt.attempts.saturating_add(1),
                retry_at: None,
                now_ms,
            },
        )
        .await?;
        return Ok(());
    };

    let slot_superseded = receipt
        .reason
        .as_deref()
        .is_some_and(|r| r.contains("slot_superseded"));
    if receipt.state == AutomationReceiptState::Cancelling || slot_superseded {
        return drive_cancelling_receipt(runtime, scope, receipt, &target_sid, now_ms).await;
    }

    let action_kind = receipt
        .intent
        .pointer("/action/kind")
        .and_then(Value::as_str);
    if action_kind == Some("session.archive") {
        return crate::automation_pr_events::execute_archive_receipt(
            runtime, scope, receipt, now_ms,
        )
        .await;
    }
    if action_kind == Some("session.compact") {
        return crate::automation_compact::execute_compact_receipt(runtime, scope, receipt, now_ms)
            .await;
    }
    let target_kind = receipt
        .intent
        .pointer("/action/parameters/target/kind")
        .and_then(Value::as_str);
    if action_kind.is_some_and(|k| k != "agent.invoke") || target_kind == Some("new") {
        update_receipt_async(
            runtime,
            scope,
            &receipt.id,
            AutomationReceiptPatch {
                state: AutomationReceiptState::Blocked,
                reason: Some("action_capability_unavailable".to_string()),
                turn_id: receipt.turn_id.clone(),
                attempts: receipt.attempts,
                retry_at: None,
                now_ms,
            },
        )
        .await?;
        return Ok(());
    }

    if matches!(
        receipt.state,
        AutomationReceiptState::Accepted
            | AutomationReceiptState::Waiting
            | AutomationReceiptState::Blocked
            | AutomationReceiptState::Resolved
    ) && let Some(reset_at) = crate::automation_capacity::check_capacity_recovery_guard(
        &runtime.deps,
        scope,
        receipt,
        now_ms,
    ) {
        update_receipt_if_state_async(
            runtime,
            scope,
            &receipt.id,
            receipt.state,
            AutomationReceiptPatch {
                state: AutomationReceiptState::Waiting,
                reason: Some("capacity_exhausted".to_string()),
                turn_id: receipt.turn_id.clone(),
                attempts: receipt.attempts,
                retry_at: Some(reset_at),
                now_ms,
            },
        )
        .await?;
        return Ok(());
    }

    let rt_rec = runtime.clone();
    let scope_rec = scope.clone();
    let target_sid_rec = target_sid.clone();
    let receipt_rec = receipt.clone();
    let adopt_opt = tokio::task::spawn_blocking(move || -> PortResult<Option<bool>> {
        match reconcile_receipt_before_dispatch(
            &rt_rec,
            &scope_rec.workspace_id,
            &target_sid_rec,
            &receipt_rec,
            now_ms,
        ) {
            ReconcileReceiptOutcome::Resolve {
                state,
                reason,
                retry_at,
            } => {
                if !rt_rec.deps.automation_store.update_receipt_if_state(
                    &scope_rec,
                    &receipt_rec.id,
                    receipt_rec.state,
                    &AutomationReceiptPatch {
                        state,
                        reason,
                        turn_id: receipt_rec.turn_id.clone(),
                        attempts: receipt_rec.attempts,
                        retry_at,
                        now_ms,
                    },
                )? {
                    lody_telemetry::tracing::debug!(
                        receipt_id = %receipt_rec.id,
                        "receipt reconcile CAS skipped due to concurrent state change"
                    );
                }
                Ok(None)
            }
            ReconcileReceiptOutcome::DispatchNewOrUnsubmitted => Ok(Some(false)),
            ReconcileReceiptOutcome::AdoptUnbatchedTsOrphan => Ok(Some(true)),
        }
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    let Some(adopt_unbatched_orphan) = adopt_opt else {
        return Ok(());
    };

    if !adopt_unbatched_orphan {
        let rt_ev = runtime.clone();
        let scope_ev = scope.clone();
        let receipt_ev = receipt.clone();
        let ev_res = tokio::task::spawn_blocking(move || {
            verify_receipt_evidence(&rt_ev, &scope_ev, &receipt_ev, now_ms)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        match ev_res {
            EvidenceCheckResult::Current => {}
            EvidenceCheckResult::Superseded { reason } => {
                if !update_receipt_if_state_async(
                    runtime,
                    scope,
                    &receipt.id,
                    receipt.state,
                    AutomationReceiptPatch {
                        state: AutomationReceiptState::Superseded,
                        reason: Some(reason.to_string()),
                        turn_id: receipt.turn_id.clone(),
                        attempts: receipt.attempts,
                        retry_at: None,
                        now_ms,
                    },
                )
                .await?
                {
                    lody_telemetry::tracing::debug!(
                        receipt_id = %receipt.id,
                        "receipt supersede CAS skipped due to concurrent state change"
                    );
                }
                return Ok(());
            }
            EvidenceCheckResult::Retry { reason } => {
                if !update_receipt_if_state_async(
                    runtime,
                    scope,
                    &receipt.id,
                    receipt.state,
                    AutomationReceiptPatch {
                        state: AutomationReceiptState::Waiting,
                        reason: Some(reason.to_string()),
                        turn_id: receipt.turn_id.clone(),
                        attempts: receipt.attempts,
                        retry_at: Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
                        now_ms,
                    },
                )
                .await?
                {
                    lody_telemetry::tracing::debug!(
                        receipt_id = %receipt.id,
                        "receipt evidence retry CAS skipped due to concurrent state change"
                    );
                }
                return Ok(());
            }
        }
        if let Some(work_id) = receipt
            .prepared
            .as_ref()
            .and_then(|p| p.get("workId"))
            .or_else(|| receipt.event.pointer("/data/workId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        {
            let store = Arc::clone(&runtime.deps.automation_store);
            let scope_claim = scope.clone();
            let inv_id = receipt.id.clone();
            let claimed = tokio::task::spawn_blocking(move || {
                store.claim_capacity_work(&scope_claim, &work_id, &inv_id)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            if !claimed {
                update_receipt_if_state_async(
                    runtime,
                    scope,
                    &receipt.id,
                    receipt.state,
                    AutomationReceiptPatch {
                        state: AutomationReceiptState::Superseded,
                        reason: Some("pending_work_already_claimed".to_string()),
                        turn_id: receipt.turn_id.clone(),
                        attempts: receipt.attempts,
                        retry_at: None,
                        now_ms,
                    },
                )
                .await?;
                return Ok(());
            }
        }
    }

    let Some(owner_uid_str) = receipt
        .rule
        .get("ownerUserId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        update_receipt_async(
            runtime,
            scope,
            &receipt.id,
            AutomationReceiptPatch {
                state: AutomationReceiptState::Blocked,
                reason: Some("permission_denied".to_string()),
                turn_id: receipt.turn_id.clone(),
                attempts: receipt.attempts.saturating_add(1),
                retry_at: None,
                now_ms,
            },
        )
        .await?;
        return Ok(());
    };
    let owner_uid = UserId(owner_uid_str.to_string());
    let gate =
        inspect_target_session_gate(runtime, &scope.workspace_id, &target_sid, &owner_uid).await;

    match decide_continuation_gate(gate, receipt.attempts, now_ms) {
        ContinuationGateDecision::Block { reason } => {
            let retry_at = if reason == "permission_denied" {
                None
            } else {
                Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS))
            };
            let updated = update_receipt_if_state_async(
                runtime,
                scope,
                &receipt.id,
                receipt.state,
                AutomationReceiptPatch {
                    state: AutomationReceiptState::Blocked,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts: receipt.attempts,
                    retry_at,
                    now_ms,
                },
            )
            .await?;
            if !updated {
                lody_telemetry::tracing::debug!(receipt_id = %receipt.id, "receipt block CAS skipped");
            }
        }
        ContinuationGateDecision::Drop { reason } => {
            let updated = update_receipt_if_state_async(
                runtime,
                scope,
                &receipt.id,
                receipt.state,
                AutomationReceiptPatch {
                    state: AutomationReceiptState::Failed,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts: receipt.attempts,
                    retry_at: None,
                    now_ms,
                },
            )
            .await?;
            if !updated {
                lody_telemetry::tracing::debug!(receipt_id = %receipt.id, "receipt drop CAS skipped");
            }
        }
        ContinuationGateDecision::RetryLater {
            attempts,
            retry_at_ms,
            reason,
        } => {
            let updated = update_receipt_if_state_async(
                runtime,
                scope,
                &receipt.id,
                receipt.state,
                AutomationReceiptPatch {
                    state: AutomationReceiptState::Waiting,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts,
                    retry_at: Some(retry_at_ms),
                    now_ms,
                },
            )
            .await?;
            if !updated {
                lody_telemetry::tracing::debug!(receipt_id = %receipt.id, "receipt retry CAS skipped");
            }
        }
        ContinuationGateDecision::FailPermanent { attempts, reason } => {
            let updated = update_receipt_if_state_async(
                runtime,
                scope,
                &receipt.id,
                receipt.state,
                AutomationReceiptPatch {
                    state: AutomationReceiptState::Failed,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts,
                    retry_at: None,
                    now_ms,
                },
            )
            .await?;
            if !updated {
                lody_telemetry::tracing::debug!(receipt_id = %receipt.id, "receipt fail CAS skipped");
            }
        }
        ContinuationGateDecision::DispatchTurn => {
            let turn_id = receipt
                .turn_id
                .clone()
                .unwrap_or_else(|| TurnId(format!("auto_{}", receipt.id)));
            if !adopt_unbatched_orphan && receipt.state != AutomationReceiptState::Submitting {
                let claimed = update_receipt_if_state_async(
                    runtime,
                    scope,
                    &receipt.id,
                    receipt.state,
                    AutomationReceiptPatch {
                        state: AutomationReceiptState::Submitting,
                        reason: None,
                        turn_id: Some(turn_id.clone()),
                        attempts: receipt.attempts,
                        retry_at: Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS)),
                        now_ms,
                    },
                )
                .await?;
                if !claimed {
                    return Ok(());
                }
            }

            let rt_disp = runtime.clone();
            let scope_disp = scope.clone();
            let target_sid_disp = target_sid.clone();
            let receipt_disp = receipt.clone();
            let owner_uid_disp = owner_uid.clone();
            let turn_id_disp = turn_id.clone();
            let expected_post_submit = if adopt_unbatched_orphan {
                receipt_disp.state
            } else {
                AutomationReceiptState::Submitting
            };
            let submit_outcome =
                tokio::task::spawn_blocking(move || -> PortResult<SubmitOutcome> {
                    let prompt_text = resolve_automation_invocation_prompt(&receipt_disp);
                    let next_chain_depth = receipt_chain_depth(&receipt_disp).saturating_add(1);
                    if !adopt_unbatched_orphan
                        && receipt_disp
                            .intent
                            .pointer("/action/parameters/ifBusy")
                            .and_then(Value::as_str)
                            == Some("reject")
                    {
                        let busy = rt_disp.loro_runner.as_ref().is_some_and(|r| {
                            r.is_session_busy_or_active(
                                &scope_disp.workspace_id,
                                &target_sid_disp.0,
                            )
                        }) || rt_disp
                            .deps
                            .engine
                            .read_session_meta(&scope_disp.workspace_id, &target_sid_disp)
                            .ok()
                            .flatten()
                            .is_some_and(|m| {
                                m.status == SessionRunStatus::Running || m.queued_count > 0
                            });
                        if busy {
                            rt_disp
                                .deps
                                .automation_store
                                .update_receipt_if_state(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    expected_post_submit,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Failed,
                                        reason: Some("target_busy".to_string()),
                                        turn_id: Some(turn_id_disp),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: None,
                                        now_ms,
                                    },
                                )
                                .log_warn_if_err("automation.if_busy_reject_update");
                            return Ok(SubmitOutcome::Done);
                        }
                    }
                    if !adopt_unbatched_orphan {
                        match rt_disp.queue_loro_continuation(
                            &scope_disp.workspace_id,
                            &target_sid_disp,
                            &turn_id_disp,
                            &owner_uid_disp,
                            &prompt_text,
                            next_chain_depth,
                            Some(&receipt_disp),
                        ) {
                            Ok(true) => {
                                if !rt_disp.deps.automation_store.update_receipt_if_state(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    expected_post_submit,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Queued,
                                        reason: None,
                                        turn_id: Some(turn_id_disp),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: Some(
                                            now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS),
                                        ),
                                        now_ms,
                                    },
                                )? {
                                    lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt loro queued CAS skipped");
                                }
                                return Ok(SubmitOutcome::Done);
                            }
                            Ok(false) => {}
                            Err(err) if err.kind == PortErrorKind::NotFound => {
                                if !rt_disp.deps.automation_store.update_receipt_if_state(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    expected_post_submit,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Failed,
                                        reason: Some("target_archived".to_string()),
                                        turn_id: Some(turn_id_disp),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: None,
                                        now_ms,
                                    },
                                )? {
                                    lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt archived fail CAS skipped");
                                }
                                return Ok(SubmitOutcome::Done);
                            }
                            Err(err)
                                if err.code == lody_ports::ErrorCode::MachineSigningUnavailable
                                    || err.kind == PortErrorKind::Unavailable =>
                            {
                                if !rt_disp.deps.automation_store.update_receipt_if_state(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    expected_post_submit,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Waiting,
                                        reason: Some("signing_unavailable".to_string()),
                                        turn_id: Some(turn_id_disp),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: Some(
                                            now_ms.saturating_add(SIGNING_RETRY_DELAY_MS),
                                        ),
                                        now_ms,
                                    },
                                )? {
                                    lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt signing wait CAS skipped");
                                }
                                return Ok(SubmitOutcome::Done);
                            }
                            Err(_) => {
                                if !rt_disp.deps.automation_store.update_receipt_if_state(
                                    &scope_disp,
                                    &receipt_disp.id,
                                    expected_post_submit,
                                    &AutomationReceiptPatch {
                                        state: AutomationReceiptState::Unknown,
                                        reason: Some("submit_failed_unconfirmed".to_string()),
                                        turn_id: Some(turn_id_disp),
                                        attempts: receipt_disp.attempts.saturating_add(1),
                                        retry_at: Some(
                                            now_ms.saturating_add(SIGNING_RETRY_DELAY_MS),
                                        ),
                                        now_ms,
                                    },
                                )? {
                                    lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt unknown CAS skipped");
                                }
                                return Ok(SubmitOutcome::Done);
                            }
                        }
                    }

                    let mut admitted = match rt_disp.prepare_host_admitted_turn(
                        &scope_disp.workspace_id,
                        &target_sid_disp,
                        &turn_id_disp,
                        InboxCategory::Automation,
                        owner_uid_disp.clone(),
                        prompt_text.clone(),
                        "default".to_string(),
                    ) {
                        Ok(input) => input,
                        Err(_) => {
                            if !rt_disp.deps.automation_store.update_receipt_if_state(
                                &scope_disp,
                                &receipt_disp.id,
                                expected_post_submit,
                                &AutomationReceiptPatch {
                                    state: AutomationReceiptState::Waiting,
                                    reason: Some("signing_unavailable".to_string()),
                                    turn_id: Some(turn_id_disp),
                                    attempts: receipt_disp.attempts.saturating_add(1),
                                    retry_at: Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
                                    now_ms,
                                },
                            )? {
                                lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt signing CAS skipped");
                            }
                            return Ok(SubmitOutcome::Done);
                        }
                    };
                    if let Some(cfg) = resolve_automation_prepared_config(&receipt_disp) {
                        let mcp_ids = lody_ports::read_turn_mcp_server_ids(Some(cfg));
                        if !mcp_ids.is_empty() {
                            admitted.mcp_server_ids = mcp_ids;
                        }
                    }

                    if adopt_unbatched_orphan {
                        if rt_disp
                            .deps
                            .inbox
                            .adopt_unbatched_automation_turn(&admitted)?
                            == AdmissionVerdict::DuplicateIgnored
                        {
                            if !rt_disp.deps.automation_store.update_receipt_if_state(
                                &scope_disp,
                                &receipt_disp.id,
                                expected_post_submit,
                                &AutomationReceiptPatch {
                                    state: AutomationReceiptState::Running,
                                    reason: receipt_disp.reason.clone(),
                                    turn_id: Some(turn_id_disp),
                                    attempts: receipt_disp.attempts,
                                    retry_at: Some(
                                        now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS),
                                    ),
                                    now_ms,
                                },
                            )? {
                                lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt orphan CAS skipped");
                            }
                            return Ok(SubmitOutcome::Done);
                        }
                    } else if let Err(err) = rt_disp.deps.inbox.admit_turn(&admitted) {
                        lody_telemetry::tracing::warn!(
                            receipt_id = %receipt_disp.id,
                            error = %err,
                            "automation inbox admit_turn failed"
                        );
                        if !rt_disp.deps.automation_store.update_receipt_if_state(
                            &scope_disp,
                            &receipt_disp.id,
                            expected_post_submit,
                            &AutomationReceiptPatch {
                                state: AutomationReceiptState::Unknown,
                                reason: Some("submit_failed_unconfirmed".to_string()),
                                turn_id: Some(turn_id_disp),
                                attempts: receipt_disp.attempts.saturating_add(1),
                                retry_at: Some(now_ms.saturating_add(SIGNING_RETRY_DELAY_MS)),
                                now_ms,
                            },
                        )? {
                            lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt inbox unknown CAS skipped");
                        }
                        return Ok(SubmitOutcome::Done);
                    }

                    if let Ok(false) = rt_disp.deps.history.is_user_turn_durable(
                        &scope_disp.workspace_id,
                        &target_sid_disp,
                        &turn_id_disp,
                    ) {
                        ignore_unwired(rt_disp.deps.history.upsert_turn_record(
                            &scope_disp.workspace_id,
                            &target_sid_disp,
                            &HistoryTurnRecord {
                                turn_id: turn_id_disp.clone(),
                                author_user_id: Some(owner_uid_disp),
                                user_prompt: prompt_text,
                                assistant_blocks: Vec::new(),
                                outcome: None,
                            },
                        ))?;
                    }

                    if !rt_disp.deps.automation_store.update_receipt_if_state(
                        &scope_disp,
                        &receipt_disp.id,
                        expected_post_submit,
                        &AutomationReceiptPatch {
                            state: AutomationReceiptState::Queued,
                            reason: None,
                            turn_id: Some(turn_id_disp),
                            attempts: receipt_disp.attempts.saturating_add(1),
                            retry_at: Some(now_ms.saturating_add(DISPATCH_RECONCILE_DELAY_MS)),
                            now_ms,
                        },
                    )? {
                        lody_telemetry::tracing::debug!(receipt_id = %receipt_disp.id, "receipt inbox queued CAS skipped");
                    }
                    Ok(SubmitOutcome::QueuedInbox)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

            if matches!(submit_outcome, SubmitOutcome::QueuedInbox)
                && let Ok(handle) = runtime.ensure_session_actor(
                    &scope.workspace_id,
                    &target_sid,
                    None,
                    None,
                    None,
                    false,
                    None,
                )
            {
                handle
                    .wake_inbox()
                    .await
                    .log_warn_if_err("automation.wake_inbox");
            }
        }
    }

    Ok(())
}

pub(crate) async fn dispatch_actionable_receipts(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    now_ms: i64,
) -> PortResult<()> {
    let dispatch_lock = runtime.automation_dispatch_lock_for(&scope.workspace_id);
    let _dispatch_guard = dispatch_lock.lock().await;
    let deps_list = Arc::clone(&runtime.deps);
    let scope_list = scope.clone();
    let receipts = tokio::task::spawn_blocking(move || {
        deps_list
            .automation_store
            .actionable_receipts(&scope_list, now_ms, 64)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    for receipt in receipts {
        let deps_fresh = Arc::clone(&runtime.deps);
        let scope_fresh = scope.clone();
        let rid = receipt.id.clone();
        let fresh_receipt = tokio::task::spawn_blocking(move || {
            deps_fresh.automation_store.get_receipt(&scope_fresh, &rid)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        let Some(latest) = fresh_receipt else {
            continue;
        };
        if latest.state.is_terminal() || latest.retry_at.is_some_and(|ts| ts > now_ms) {
            continue;
        }
        if let Err(err) = dispatch_single_receipt(runtime, scope, &latest, now_ms).await {
            lody_telemetry::tracing::warn!(
                workspace_id = %scope.workspace_id.0,
                receipt_id = %latest.id,
                error = %err,
                "automation receipt dispatch localized failure"
            );
        }
    }
    Ok(())
}

impl DaemonRuntime {
    pub(crate) fn dispatch_loro_continuation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        user_id: &UserId,
        prompt: &str,
        chain_depth: u32,
    ) -> PortResult<bool> {
        self.queue_loro_continuation(
            workspace_id,
            session_id,
            turn_id,
            user_id,
            prompt,
            chain_depth,
            None,
        )
    }

    // Queue on the same document as a session_chat turn so that the Loro runner
    // owns promotion, ACP resume, project selection, and history publication.
    #[allow(clippy::too_many_arguments)]
    fn queue_loro_continuation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        user_id: &UserId,
        prompt: &str,
        chain_depth: u32,
        receipt: Option<&AutomationReceiptRecord>,
    ) -> PortResult<bool> {
        let Some(runner) = self.loro_runner.as_ref() else {
            return Ok(false);
        };
        match self.resolve_workspace_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Encrypted { .. } => {}
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::machine_signing_unavailable(
                    "e2ee_signature_unavailable",
                ));
            }
        }
        let dp = &runner.data_plane;
        let sid = &session_id.0;
        let Some(meta) = dp.read_session_meta_entry(workspace_id, sid)? else {
            return Ok(false);
        };
        if meta.machine_id != self.deps.machine_id.0 || meta.is_archived || meta.is_deleted {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "Continuation target unavailable",
            ));
        }
        // Legacy actors also publish Meta. Deliver their continuation to the
        // original actor, which owns the custom adapter and session state.
        if meta.history_backend.is_none() && self.session_handle(workspace_id, session_id).is_some()
        {
            return Ok(false);
        }
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let operation_id = receipt
            .map(|r| r.id.clone())
            .unwrap_or_else(|| format!("queue:{}", turn_id.0));
        let probe = self.deps.engine.probe_session_doc_automation_turn(
            workspace_id,
            session_id,
            &operation_id,
            turn_id,
        )?;
        if probe.as_ref().is_some_and(|p| p.mq_unreadable) {
            return Ok(false);
        }
        let submitted = probe.is_some_and(|p| {
            p.in_message_queue
                || p.in_doc_history
                || p.handled_by_meta
                || p.processing_matches
                || p.ledger_present
        });
        if !submitted {
            let previous = meta
                .latest_user_msg_id
                .as_deref()
                .map(|id| {
                    if is_roost {
                        return dp.roost_read_raw_entry(workspace_id, sid, id);
                    }
                    dp.read_loro_session_history_entry(workspace_id, sid, id)
                })
                .transpose()?
                .flatten();
            let mut config = json!({
                "prompt": prompt,
                "agentConfigId": meta.agent_config_id,
                "cliType": meta.cli_type,
                "agentType": meta.agent_type,
                "chainDepth": chain_depth,
            });
            for prior in [
                previous.as_ref().and_then(|v| v.get("inputConfig")),
                receipt.and_then(resolve_automation_prepared_config),
            ]
            .into_iter()
            .flatten()
            {
                for key in ["modeId", "modelId", "configOptionValues", "mcpServerIds"] {
                    if let Some(value) = prior.get(key) {
                        config[key] = value.clone();
                    }
                }
            }
            if let Some(r) = receipt {
                let event_identity = json!([r.event["source"], r.event["id"]]).to_string();
                let mut origin = json!({
                    "invocationId": r.id,
                    "ruleId": r.rule["id"],
                    "ruleRevision": r.rule["revision"],
                    "eventRef": crate::mcp_session_orchestration::sha256_hex(&event_identity),
                    "authorizationUserId": user_id.0
                });
                if let Some(work_id) = r
                    .prepared
                    .as_ref()
                    .and_then(|p| p.get("workId"))
                    .or_else(|| r.event.pointer("/data/workId"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    origin["workIntentId"] = json!(work_id);
                }
                config["_lodyAutomation"] = origin;
            }
            let now = self.deps.clock.now_epoch_ms().as_i64();
            let trust = self.e2ee_gateway.trust_port();
            let e2ee_intent = crate::machine_input_intent::maybe_sign_machine_turn_input(
                self.deps.engine.as_ref(),
                trust.as_ref(),
                workspace_id,
                &self.deps.machine_id,
                &meta.machine_id,
                sid,
                &turn_id.0,
                &config,
                None,
                None,
                None,
            )?;
            let mut mq_item = json!({
                "task": prompt,
                "userTurnId": turn_id.0,
                "operationId": operation_id,
                "userId": user_id.0,
                "author": {"v": 1, "kind": "system"},
                "acpSessionConfig": config,
                "paused": false,
                "createdAt": now
            });
            if let Some(intent) = e2ee_intent
                && let Some(obj) = mq_item.as_object_mut()
            {
                obj.insert("e2eeIntent".to_string(), Value::String(intent));
            }
            dp.mutate_loro_session_doc(
                workspace_id,
                sid,
                is_roost,
                &LoroSessionDocMutation::EnqueueMqMessage { item: mq_item },
            )?;
            dp.update_loro_session_meta_fields(
                workspace_id,
                sid,
                &BTreeMap::from([
                    ("lastMessageAt".into(), json!(now)),
                    ("lastActivityAt".into(), json!(now)),
                    ("messageQueueUpdatedAt".into(), json!(now)),
                ]),
            )?;
        }
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{sid}"),
                },
            );
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        runner.schedule_session_drain(workspace_id.clone(), sid.clone());
        Ok(true)
    }

    fn withdraw_loro_queued_continuation(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        operation_id: &str,
        turn_id: &TurnId,
    ) -> PortResult<bool> {
        let Some(runner) = self.loro_runner.as_ref() else {
            return Ok(false);
        };
        if !matches!(
            self.resolve_workspace_mode(workspace_id)?,
            WorkspaceSecurityMode::Plaintext | WorkspaceSecurityMode::Encrypted { .. }
        ) {
            return Ok(false);
        }
        let dp = &runner.data_plane;
        let sid = &session_id.0;
        let Some(meta) = dp.read_session_meta_entry(workspace_id, sid)? else {
            return Ok(false);
        };
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let withdrawn = dp.mutate_loro_session_doc(
            workspace_id,
            sid,
            is_roost,
            &LoroSessionDocMutation::WithdrawMqMessage {
                operation_id: operation_id.to_string(),
                turn_id: turn_id.0.clone(),
            },
        )?;
        if withdrawn.is_some() {
            let now = self.deps.clock.now_epoch_ms().as_i64();
            dp.update_loro_session_meta_fields(
                workspace_id,
                sid,
                &BTreeMap::from([("messageQueueUpdatedAt".into(), json!(now))]),
            )
            .log_trace_if_err("automation.withdraw_mq_meta_update");
            if let Some(sink) = self.push_sink_slot.read().clone() {
                sink.notify_room_updated(
                    &workspace_id.0,
                    DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                );
                sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
            }
            return Ok(true);
        }
        Ok(false)
    }
}

async fn inspect_target_session_gate(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    owner_user_id: &UserId,
) -> TargetSessionGate {
    let Ok(mode) = runtime.resolve_workspace_mode(workspace_id) else {
        return TargetSessionGate::TemporarilyUnavailable;
    };

    match runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
    {
        Ok(Some(meta)) => {
            if meta.deleted || meta.status == SessionRunStatus::Archived {
                return TargetSessionGate::ArchivedOrDeleted;
            }
            if &meta.workspace_id != workspace_id
                || meta.owner_machine_id != runtime.deps.machine_id
                || &meta.owner_user_id != owner_user_id
            {
                return TargetSessionGate::PermissionDenied;
            }
            if meta.queue_paused {
                return TargetSessionGate::CollaborationStopped;
            }
        }
        Ok(None) => {
            if runtime.deps.engine.is_connected() {
                return TargetSessionGate::ArchivedOrDeleted;
            }
            if !matches!(mode, WorkspaceSecurityMode::Plaintext) || workspace_id.0 != "local" {
                return TargetSessionGate::TemporarilyUnavailable;
            }
            let Some(handle) = runtime.session_handle(workspace_id, session_id) else {
                return TargetSessionGate::TemporarilyUnavailable;
            };
            match handle.inspect_driving_user().await {
                Ok(Some(ref uid)) if uid == owner_user_id => {}
                Ok(Some(_)) => return TargetSessionGate::PermissionDenied,
                _ => return TargetSessionGate::TemporarilyUnavailable,
            }
        }
        Err(err)
            if err.kind == PortErrorKind::Unavailable
                && !runtime.deps.engine.is_connected()
                && matches!(mode, WorkspaceSecurityMode::Plaintext)
                && workspace_id.0 == "local" =>
        {
            let Some(handle) = runtime.session_handle(workspace_id, session_id) else {
                return TargetSessionGate::TemporarilyUnavailable;
            };
            match handle.inspect_driving_user().await {
                Ok(Some(ref uid)) if uid == owner_user_id => {}
                Ok(Some(_)) => return TargetSessionGate::PermissionDenied,
                _ => return TargetSessionGate::TemporarilyUnavailable,
            }
        }
        Err(_) => return TargetSessionGate::TemporarilyUnavailable,
    }

    if let Some(handle) = runtime.session_handle(workspace_id, session_id)
        && let Ok(paused) = handle.inspect_inbox_paused().await
        && paused
    {
        return TargetSessionGate::CollaborationStopped;
    }

    TargetSessionGate::Ready
}
