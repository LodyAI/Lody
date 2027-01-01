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

//! Server-side dispatch helpers for all 15 Phase 3G canonical Spec §3.3
//! session and proposal commands.
//!
//! Zero fabricated success: every method validates its strict DTO, verifies
//! attached host & workspace scope, delegates directly to existing `Host`
//! handlers (`rewrite`, `branch`, `goals`, `proposals`, `manage`/`terminate`),
//! and returns honest `NextError::{Unsupported, Unauthorized, NotFound, Stale,
//! Busy, InvalidRequest, Unconfirmed}` when a primitive or backend path is
//! unavailable or rejects the request.

use crate::router_helpers::next_wire::port;
use lody_app_protocol::next::{Error as NextError, SessionId, WorkspaceId};
use lody_app_protocol::session_commands::{
    ProposalDecideParams, SessionAcknowledgeFailureParams, SessionAcknowledgeFailureResult,
    SessionEditAndResendParams, SessionEditAndResendResult, SessionForkDispositionDto,
    SessionForkParams, SessionForkResult, SessionForkWarningDto, SessionGoalParams,
    SessionGoalResult, SessionMarkReadParams, SessionMarkReadResult, SessionMarkUnreadParams,
    SessionMarkUnreadResult, SessionRetrySyncParams, SessionSetCollaborationStoppedParams,
    SessionSetParentParams, SessionSetParentResult, SessionSetStatusParams, SessionSetStatusResult,
    SessionSetTabClosedParams, SessionSetTabClosedResult, SessionStatusItemOutcome,
    SessionStatusMutation, SessionSuggestTitleAction, SessionSuggestTitleParams,
    SessionSuggestTitleResult, SessionTerminateParams, SessionTerminateResult,
    SessionUndoStatusParams, SessionUpsertTurnParams, SessionUpsertTurnResult,
};
use lody_app_protocol::{
    METHOD_PROPOSAL_DECIDE, METHOD_SESSION_ACKNOWLEDGE_FAILURE, METHOD_SESSION_EDIT_AND_RESEND,
    METHOD_SESSION_FORK, METHOD_SESSION_GOAL, METHOD_SESSION_MARK_READ, METHOD_SESSION_MARK_UNREAD,
    METHOD_SESSION_RETRY_SYNC, METHOD_SESSION_SET_COLLABORATION_STOPPED, METHOD_SESSION_SET_PARENT,
    METHOD_SESSION_SET_STATUS, METHOD_SESSION_SET_TAB_CLOSED, METHOD_SESSION_SUGGEST_TITLE,
    METHOD_SESSION_TERMINATE, METHOD_SESSION_UNDO_STATUS, METHOD_SESSION_UPSERT_TURN,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// Existing `Host` handler domain invoked by `router_helpers_session`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionDomain {
    CheckSession,
    Rewrite,
    Branch,
    Goals,
    Proposals,
    Manage,
}

fn parse_validated<T: DeserializeOwned>(params: Value) -> Result<T, NextError> {
    serde_json::from_value(params).map_err(|_| NextError::InvalidRequest)
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, NextError> {
    serde_json::to_value(value).map_err(|_| NextError::Unconfirmed)
}

fn require_ws(actual: &WorkspaceId, expected: &WorkspaceId) -> Result<(), NextError> {
    if actual != expected {
        return Err(NextError::Unauthorized);
    }
    Ok(())
}

fn map_fork_error_code(code: Option<&str>) -> NextError {
    match code {
        Some("SOURCE_SESSION_NOT_FOUND") => NextError::NotFound,
        Some("SOURCE_SESSION_BUSY") => NextError::Busy,
        Some("TARGET_SESSION_CONFLICT") => NextError::Stale,
        Some("MACHINE_ACCESS_DENIED") => NextError::Unauthorized,
        Some(
            "SOURCE_PROJECT_NOT_WORKTREE_CAPABLE" | "FORK_UNAVAILABLE" | "SOURCE_TURN_NOT_FORKABLE",
        ) => NextError::Unsupported,
        Some("SOURCE_SESSION_ARCHIVED" | "SOURCE_WORKTREE_DIRTY" | "SOURCE_HEAD_UNAVAILABLE") => {
            NextError::InvalidRequest
        }
        _ => NextError::Unconfirmed,
    }
}

fn map_goal_disposition_error(disposition: &str) -> NextError {
    match disposition {
        "rejected" | "invalid" => NextError::InvalidRequest,
        "busy" => NextError::Busy,
        "unsupported" => NextError::Unsupported,
        "stale" => NextError::Stale,
        "unauthorized" => NextError::Unauthorized,
        _ => NextError::Unconfirmed,
    }
}

fn map_title_error_code(code: Option<&str>) -> NextError {
    match code {
        Some("unsupported" | "unavailable") => NextError::Unsupported,
        Some("unauthorized" | "forbidden") => NextError::Unauthorized,
        Some("busy") => NextError::Busy,
        Some("stale") => NextError::Stale,
        Some("invalidRequest" | "invalid_request") => NextError::InvalidRequest,
        _ => NextError::Unconfirmed,
    }
}

fn project_fork_response(raw: Value) -> Result<SessionForkResult, NextError> {
    let source_session_id = raw
        .get("sourceSessionId")
        .and_then(Value::as_str)
        .ok_or(NextError::Unconfirmed)?;
    let target_session_id = raw
        .get("targetSessionId")
        .and_then(Value::as_str)
        .ok_or(NextError::Unconfirmed)?;
    let success = raw.get("success").and_then(Value::as_bool).unwrap_or(false);
    let disposition = raw
        .get("disposition")
        .and_then(|v| serde_json::from_value::<SessionForkDispositionDto>(v.clone()).ok());
    if !success && disposition != Some(SessionForkDispositionDto::ConfirmationRequired) {
        let code = raw.pointer("/error/code").and_then(Value::as_str);
        return Err(map_fork_error_code(code));
    }
    let partial = raw.get("partial").and_then(Value::as_bool).unwrap_or(false);
    let created = success
        && matches!(
            disposition,
            Some(SessionForkDispositionDto::Accepted | SessionForkDispositionDto::Completed)
        );
    let ready = success && disposition == Some(SessionForkDispositionDto::Completed) && !partial;
    let warnings = raw
        .get("warnings")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|w| {
                    let code = w.get("code").and_then(Value::as_str)?.to_owned();
                    let message = w.get("message").and_then(Value::as_str)?.to_owned();
                    Some(SessionForkWarningDto { code, message })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(SessionForkResult {
        source_session_id: SessionId(source_session_id.to_owned()),
        target_session_id: SessionId(target_session_id.to_owned()),
        success,
        created,
        ready,
        disposition,
        operation_id: raw
            .get("operationId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        reason: raw
            .get("reason")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        partial,
        warnings,
    })
}

async fn check_session_visible(
    host: &std::sync::Arc<crate::next::Host>,
    sid: &SessionId,
) -> Result<(), NextError> {
    host.dispatch_session_domain(SessionDomain::CheckSession, json!({ "sessionId": sid }))
        .await
        .map(|_| ())
}

fn dedup_session_ids(ids: Vec<SessionId>) -> Vec<SessionId> {
    let mut seen = HashSet::with_capacity(ids.len());
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if seen.insert(id.0.clone()) {
            out.push(id);
        }
    }
    out
}

/// Validates and dispatches one canonical Phase 3G Spec §3.3 RPC method.
pub(crate) async fn run_session_command(
    next: &crate::next::Connection,
    method: &str,
    params: Value,
) -> Result<Value, NextError> {
    if method == METHOD_SESSION_UPSERT_TURN {
        let host = next.require_host()?;
        let p: SessionUpsertTurnParams = parse_validated(params)?;
        p.validate()?;
        require_ws(&p.workspace_id, &host.owner.ws)?;
        host.verify().await?;
        let (_, meta) = host.view_session_header(&p.session_id)?;
        if crate::next::source::history_backend_for(host.is_cloud(), &meta)?
            != crate::next::source::HistoryBackend::Roost
        {
            return Err(NextError::Unsupported);
        }
        if lody_app::local_roost::archived(&meta) {
            return Err(NextError::InvalidRequest);
        }
        let cloud_user = host.is_cloud().then_some(&host.owner.user);
        let outcome = host
            .window()
            .next_roost_upsert_turn(&p.workspace_id, &p.session_id, cloud_user, p.turn)
            .await
            .map_err(port)?;
        host.verify().await?;
        return to_value(&SessionUpsertTurnResult {
            session_id: p.session_id,
            turn_id: outcome.turn_id,
            matched: outcome.matched,
            created: outcome.created,
        });
    }
    let host = next.require_local_host()?;
    host.verify().await?;
    match method {
        METHOD_SESSION_RETRY_SYNC => {
            let p: SessionRetrySyncParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            check_session_visible(&host, &p.session_id).await?;
            if p.expected_machine_id
                .as_ref()
                .is_some_and(|m| m != &host.owner.machine)
            {
                return Err(NextError::Unauthorized);
            }
            // No dedicated `retrySync` primitive exists on `Host` yet; fail honestly.
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_EDIT_AND_RESEND => {
            let p: SessionEditAndResendParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            check_session_visible(&host, &p.session_id).await?;
            // `rewrite.rs` preserves original quotes/attachments/runConfig server-side
            // and never accepts client overrides. Fail honestly rather than dropping them.
            if p.quotes.as_ref().is_some_and(|v| !v.is_empty())
                || p.attachments.as_ref().is_some_and(|v| !v.is_empty())
                || p.run_config.is_some()
            {
                return Err(NextError::Unsupported);
            }
            let mut payload = Map::new();
            payload.insert("op".to_owned(), json!("editAndResend"));
            payload.insert("sessionId".to_owned(), json!(p.session_id));
            payload.insert(
                "expectedUserTurnId".to_owned(),
                json!(p.expected_user_turn_id),
            );
            payload.insert(
                "replacementUserTurnId".to_owned(),
                json!(p.replacement_user_turn_id),
            );
            payload.insert("prompt".to_owned(), json!(p.prompt));
            if let Some(version) = p.expected_version {
                payload.insert("expectedVersion".to_owned(), json!(version));
            }
            if let Some(fp) = p.expected_fingerprint {
                payload.insert("expectedFingerprint".to_owned(), json!(fp));
            }
            let reply = host
                .dispatch_session_domain(SessionDomain::Rewrite, Value::Object(payload))
                .await?;
            let out = SessionEditAndResendResult {
                session_id: p.session_id,
                replacement_user_turn_id: p.replacement_user_turn_id,
                accepted: reply
                    .get("accepted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                deduplicated: reply
                    .get("deduplicated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            };
            to_value(&out)
        }
        METHOD_SESSION_FORK => {
            let p: SessionForkParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let mut payload = Map::new();
            payload.insert("op".to_owned(), json!("fork"));
            payload.insert("sourceSessionId".to_owned(), json!(p.session_id));
            payload.insert("sourceTurnId".to_owned(), json!(p.source_turn_id));
            payload.insert("targetSessionId".to_owned(), json!(p.target_session_id));
            if let Some(ctx) = p.target_context {
                payload.insert("targetContext".to_owned(), to_value(&ctx)?);
            }
            if let Some(placement) = p.target_placement {
                payload.insert("targetPlacement".to_owned(), to_value(&placement)?);
            }
            let reply = host
                .dispatch_session_domain(SessionDomain::Branch, Value::Object(payload))
                .await?;
            let out = project_fork_response(reply)?;
            to_value(&out)
        }
        METHOD_SESSION_GOAL => {
            let p: SessionGoalParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let mut payload = Map::new();
            payload.insert("op".to_owned(), json!("control"));
            payload.insert("sessionId".to_owned(), json!(p.session_id));
            payload.insert("action".to_owned(), json!(p.action.as_str()));
            if let Some(obj) = p.objective {
                payload.insert("objective".to_owned(), json!(obj));
            }
            let reply = host
                .dispatch_session_domain(SessionDomain::Goals, Value::Object(payload))
                .await?;
            let accepted = reply
                .get("accepted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let disposition = reply
                .get("disposition")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned();
            if !accepted {
                return Err(map_goal_disposition_error(&disposition));
            }
            to_value(&SessionGoalResult {
                session_id: p.session_id,
                action: p.action,
                accepted,
                disposition,
            })
        }
        METHOD_PROPOSAL_DECIDE => {
            let p: ProposalDecideParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let payload = json!({
                "op": "decide",
                "sessionId": p.session_id,
                "turnId": p.turn_id,
                "itemId": p.item_id,
                "proposalId": p.proposal_id,
                "expectedFingerprint": p.expected_fingerprint,
                "decision": p.decision.as_str(),
            });
            // `proposals.rs` checks session visibility and returns `Error::Unsupported`.
            drop(
                host.dispatch_session_domain(SessionDomain::Proposals, payload)
                    .await?,
            );
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_MARK_READ => {
            let p: SessionMarkReadParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let mut payload = Map::new();
            payload.insert("action".to_owned(), json!("markRead"));
            payload.insert("sessionId".to_owned(), json!(p.session_id));
            if let Some(ref tail) = p.seen_tail {
                payload.insert("seenTail".to_owned(), to_value(tail)?);
            }
            drop(
                host.dispatch_session_domain(SessionDomain::Manage, Value::Object(payload))
                    .await?,
            );
            to_value(&SessionMarkReadResult {
                session_id: p.session_id,
                marked: true,
                seen_tail: p.seen_tail,
            })
        }
        METHOD_SESSION_MARK_UNREAD => {
            let p: SessionMarkUnreadParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            drop(
                host.dispatch_session_domain(
                    SessionDomain::Manage,
                    json!({
                        "action": "markUnread",
                        "sessionId": p.session_id,
                    }),
                )
                .await?,
            );
            to_value(&SessionMarkUnreadResult {
                session_id: p.session_id,
                marked_unread: true,
            })
        }
        METHOD_SESSION_ACKNOWLEDGE_FAILURE => {
            let p: SessionAcknowledgeFailureParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            drop(
                host.dispatch_session_domain(
                    SessionDomain::Manage,
                    json!({
                        "action": "acknowledgeFailure",
                        "sessionId": p.session_id,
                        "failedUserMsgId": p.failed_user_msg_id,
                    }),
                )
                .await?,
            );
            to_value(&SessionAcknowledgeFailureResult {
                session_id: p.session_id,
                failed_user_msg_id: p.failed_user_msg_id,
                acknowledged: true,
            })
        }
        METHOD_SESSION_SUGGEST_TITLE => {
            let p: SessionSuggestTitleParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            match p.action {
                SessionSuggestTitleAction::Cancel => {
                    check_session_visible(&host, &p.session_id).await?;
                    // No server-side title-generation attempt cancellation registry exists yet.
                    Err(NextError::Unsupported)
                }
                SessionSuggestTitleAction::Generate => {
                    let reply = host
                        .dispatch_session_domain(
                            SessionDomain::Goals,
                            json!({
                                "op": "generateTitle",
                                "sessionId": p.session_id,
                            }),
                        )
                        .await?;
                    if reply.get("success").and_then(Value::as_bool) != Some(true) {
                        let code = reply.get("errorCode").and_then(Value::as_str);
                        return Err(map_title_error_code(code));
                    }
                    let title = reply
                        .get("title")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    to_value(&SessionSuggestTitleResult {
                        session_id: p.session_id,
                        attempt_id: p.attempt_id,
                        action: p.action,
                        title,
                        cancelled: None,
                    })
                }
            }
        }
        METHOD_SESSION_SET_TAB_CLOSED => {
            let p: SessionSetTabClosedParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            check_session_visible(&host, &p.session_id).await?;
            if let Some(ref expected_parent) = p.expected_parent_session_id {
                let (_, meta) = host.meta.session(&p.session_id.0).map_err(port)?;
                let actual_parent = meta
                    .as_ref()
                    .and_then(|m| m.get("parentSessionId"))
                    .and_then(Value::as_str);
                if actual_parent != Some(expected_parent.0.as_str()) {
                    return Err(NextError::Stale);
                }
            }
            let reply = host
                .dispatch_session_domain(
                    SessionDomain::Branch,
                    json!({
                        "op": "setTabClosed",
                        "sessionId": p.session_id,
                        "closed": p.closed,
                    }),
                )
                .await?;
            let parent_session_id = reply
                .get("parentSessionId")
                .and_then(Value::as_str)
                .map(|s| SessionId(s.to_owned()))
                .or(p.expected_parent_session_id);
            to_value(&SessionSetTabClosedResult {
                session_id: p.session_id,
                closed: p.closed,
                parent_session_id,
            })
        }
        METHOD_SESSION_SET_COLLABORATION_STOPPED => {
            let p: SessionSetCollaborationStoppedParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            check_session_visible(&host, &p.session_id).await?;
            // No write primitive exists on `Host` for tree-wide `collaborationStopped`.
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_SET_PARENT => {
            let p: SessionSetParentParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let reply = host
                .dispatch_session_domain(
                    SessionDomain::Branch,
                    json!({
                        "op": "setParent",
                        "sessionId": p.session_id,
                        "parentConversationId": p.parent_conversation_id,
                    }),
                )
                .await?;
            let parent_conversation_id = reply
                .get("parentConversationId")
                .and_then(Value::as_str)
                .map(|s| SessionId(s.to_owned()));
            to_value(&SessionSetParentResult {
                session_id: p.session_id,
                parent_conversation_id,
            })
        }
        METHOD_SESSION_SET_STATUS => {
            let p: SessionSetStatusParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let unique_ids = dedup_session_ids(p.session_ids);
            let (single_action, batch_op) = match p.status {
                SessionStatusMutation::Archive { archived } => (
                    json!({ "action": "archive", "archived": archived }),
                    json!({ "kind": "archive", "archived": archived }),
                ),
                SessionStatusMutation::Restore {} => (
                    json!({ "action": "archive", "archived": false }),
                    json!({ "kind": "archive", "archived": false }),
                ),
                SessionStatusMutation::Pin { pinned } => (
                    json!({ "action": "pin", "pinned": pinned }),
                    json!({ "kind": "pin", "pinned": pinned }),
                ),
                SessionStatusMutation::Group { .. }
                | SessionStatusMutation::Snooze { .. }
                | SessionStatusMutation::Complete {} => {
                    for sid in &unique_ids {
                        check_session_visible(&host, sid).await?;
                    }
                    return Err(NextError::Unsupported);
                }
            };

            let mut items: Vec<SessionStatusItemOutcome> = Vec::with_capacity(unique_ids.len());
            let mut eligible: Vec<SessionId> = Vec::with_capacity(unique_ids.len());
            for sid in unique_ids {
                if let Some(expected_rev) = p.expected_revisions.get(&sid.0) {
                    let (actual_rev, meta) = host.meta.session(&sid.0).map_err(port)?;
                    if meta.is_none() || actual_rev != *expected_rev {
                        items.push(SessionStatusItemOutcome {
                            session_id: sid,
                            ok: false,
                            error: Some(NextError::Stale),
                        });
                        continue;
                    }
                }
                eligible.push(sid);
            }

            if eligible.len() == 1
                && items.is_empty()
                && let Some(sid) = eligible.pop()
            {
                let mut payload = single_action;
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("sessionId".to_owned(), json!(sid));
                }
                drop(
                    host.dispatch_session_domain(SessionDomain::Manage, payload)
                        .await?,
                );
                items.push(SessionStatusItemOutcome {
                    session_id: sid,
                    ok: true,
                    error: None,
                });
                return to_value(&SessionSetStatusResult {
                    operation_id: None,
                    items,
                });
            }

            if !eligible.is_empty() {
                let batch_reply = host
                    .dispatch_session_domain(
                        SessionDomain::Manage,
                        json!({
                            "action": "batch",
                            "sessionIds": eligible,
                            "operation": batch_op,
                        }),
                    )
                    .await?;
                if let Some(results) = batch_reply.get("results").and_then(Value::as_array) {
                    for entry in results {
                        let Some(sid) = entry.get("sessionId").and_then(Value::as_str) else {
                            continue;
                        };
                        let ok = entry.get("ok").and_then(Value::as_bool).unwrap_or(false);
                        let err = entry
                            .get("error")
                            .and_then(|v| serde_json::from_value::<NextError>(v.clone()).ok());
                        items.push(SessionStatusItemOutcome {
                            session_id: SessionId(sid.to_owned()),
                            ok,
                            error: err,
                        });
                    }
                } else {
                    return Err(NextError::Unconfirmed);
                }
            }

            to_value(&SessionSetStatusResult {
                operation_id: None,
                items,
            })
        }
        METHOD_SESSION_UNDO_STATUS => {
            let p: SessionUndoStatusParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            for sid in &p.session_ids {
                check_session_visible(&host, sid).await?;
            }
            // No durable status-undo log exists on `Host` (see `rewrite_tests.rs`).
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_TERMINATE => {
            let p: SessionTerminateParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &host.owner.ws)?;
            let reply = host
                .dispatch_session_domain(
                    SessionDomain::Manage,
                    json!({
                        "action": "terminate",
                        "sessionId": p.session_id,
                        "expectedRuntimeId": p.expected_runtime_id,
                        "expectedAgentInstanceId": p.expected_agent_instance_id,
                        "expectedTurnId": p.expected_turn_id,
                    }),
                )
                .await?;
            let terminated = reply
                .get("terminated")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            to_value(&SessionTerminateResult {
                session_id: p.session_id,
                terminated,
            })
        }
        _ => Err(NextError::Unsupported),
    }
}
