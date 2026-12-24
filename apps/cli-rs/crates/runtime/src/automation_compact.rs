#![forbid(unsafe_code)]

//! `compact-idle` session automation policy (`session.compact`) scheduling and execution.

use crate::loro_session_runner::LoroTurnSettlement;
use crate::{DaemonDependencies, DaemonRuntime};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, TurnId, WorkspaceId};
use lody_kernel::automation_identity;
use lody_ports::{
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationWorkspaceScope, DataPlaneRoom, LoroSessionDocMutation, SessionRunStatus,
    WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const COMPACT_RETRY_DELAY_MS: i64 = 15_000;

/// Matches TS `supportsNativeCompact`: a same-named skill shadows native `/compact`.
pub(crate) fn supports_native_compact(commands: &[Value]) -> bool {
    let mut found = false;
    for cmd in commands {
        let name = cmd.get("name").and_then(Value::as_str);
        if matches!(name, Some("compact" | "/compact")) {
            found = true;
            if cmd.get("kind").and_then(Value::as_str) == Some("skill") {
                return false;
            }
        }
    }
    found
}

fn read_prompt_cache_expires_at_ms(usage: &Value) -> Option<i64> {
    let raw = usage
        .pointer("/promptCache/expiresAtUnixMs")
        .or_else(|| usage.pointer("/_meta/lody/promptCache/expiresAtUnixMs"))
        .and_then(Value::as_f64)?;
    (raw.is_finite() && raw > 0.0).then_some(raw as i64)
}

fn read_context_used_tokens(usage: &Value) -> Option<f64> {
    let used = usage
        .get("used")
        .or_else(|| usage.pointer("/context/used"))
        .and_then(Value::as_f64)?;
    used.is_finite().then_some(used)
}

/// Evaluates enabled `compact-idle` rules when a turn settles successfully.
///
/// Captures only `deps` and `wake` (never `DaemonRuntime`) to preserve the
/// cycle-free settlement hook contract.
pub(crate) fn on_turn_settled(
    deps: &Arc<DaemonDependencies>,
    wake: &(dyn Fn(&WorkspaceId) + Send + Sync),
    settlement: &LoroTurnSettlement,
) {
    if !settlement.succeeded || settlement.cancelled {
        return;
    }
    let Some(turn_id) = settlement.turn_ids.last() else {
        return;
    };
    let Some(usage) = settlement.latest_usage.as_ref() else {
        return;
    };
    let Some(used_tokens) = read_context_used_tokens(usage) else {
        return;
    };
    // Plaintext-only: fail closed when workspace security mode cannot be verified as plaintext.
    if !matches!(
        deps.engine
            .read_workspace_security_mode(&settlement.workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return;
    }
    let scope = AutomationWorkspaceScope {
        machine_id: deps.machine_id.clone(),
        workspace_id: settlement.workspace_id.clone(),
    };
    let Ok(rules) = deps
        .automation_store
        .list_enabled_policy_rules(&scope, "compact-idle")
    else {
        return;
    };
    let now_ms = deps.clock.now_epoch_ms().as_i64();
    let mut created_any = false;
    for rule in rules {
        if rule.pointer("/scope/sessionId").and_then(Value::as_str)
            != Some(settlement.session_id.as_str())
        {
            continue;
        }
        let Some(options) = rule.pointer("/handler/options") else {
            continue;
        };
        let Some(context_tokens) = options.get("contextTokens").and_then(Value::as_f64) else {
            continue;
        };
        let Some(cache_ttl_ms) = options.get("cacheTtlMs").and_then(Value::as_f64) else {
            continue;
        };
        let Some(lead_time_ms) = options.get("leadTimeMs").and_then(Value::as_f64) else {
            continue;
        };
        if used_tokens < context_tokens {
            continue;
        }
        let expires_at = read_prompt_cache_expires_at_ms(usage)
            .unwrap_or_else(|| now_ms.saturating_add(cache_ttl_ms as i64));
        let not_before = expires_at.saturating_sub(lead_time_ms as i64);
        let event_id = automation_identity(&[
            &settlement.session_id,
            turn_id,
            &settlement.assistant_id,
            "finalized",
        ]);
        let mut data = json!({
            "turnId": turn_id,
            "assistantTurnId": settlement.assistant_id,
            "outcome": "completed",
            "released": true,
            "finalized": true,
            "context": { "used": used_tokens },
        });
        if let Some(cache_exp) = read_prompt_cache_expires_at_ms(usage) {
            data["promptCache"] = json!({ "expiresAtUnixMs": cache_exp });
        }
        let event = json!({
            "id": event_id,
            "source": format!("session/{}", settlement.session_id),
            "type": "session.turn.finalized",
            "version": 1,
            "subject": turn_id,
            "observedAt": now_ms,
            "scope": {
                "workspaceId": settlement.workspace_id.0,
                "sessionId": settlement.session_id,
            },
            "data": data,
            "provenance": "callback",
            "completeness": "observed",
            "depth": 0,
        });
        let intent = json!({
            "key": event_id,
            "notBefore": not_before,
            "action": {
                "kind": "session.compact",
                "parameters": {
                    "sessionId": settlement.session_id,
                    "idleTurnId": turn_id,
                    "expiresAt": expires_at,
                }
            }
        });
        match deps
            .automation_store
            .publish_compact_receipt(&scope, &rule, &event, &intent, not_before, now_ms)
        {
            Ok(Some(_)) => created_any = true,
            Ok(None) => {}
            Err(err) => Err::<(), _>(err).log_warn_if_err("automation.publish_compact_receipt"),
        }
    }
    if created_any {
        wake(&settlement.workspace_id);
    }
}

fn retains_compact_grant(
    receipt: &AutomationReceiptRecord,
    current_rule: &Value,
    target_session_id: &str,
    machine_id: &str,
    workspace_id: &str,
) -> bool {
    if current_rule.get("enabled").and_then(Value::as_bool) != Some(true)
        || current_rule.get("ownerUserId") != receipt.rule.get("ownerUserId")
        || current_rule.get("ownerMachineId").and_then(Value::as_str) != Some(machine_id)
        || current_rule
            .pointer("/scope/workspaceId")
            .and_then(Value::as_str)
            != Some(workspace_id)
    {
        return false;
    }
    let event_session_id = receipt
        .event
        .pointer("/scope/sessionId")
        .and_then(Value::as_str);
    let grants = [&receipt.rule["grants"], &current_rule["grants"]];
    grants.iter().all(|grant| {
        let has_action = grant
            .get("actions")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("session.compact")));
        if !has_action {
            return false;
        }
        let has_session = grant
            .get("sessionIds")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(target_session_id)));
        let allow_linked = grant
            .get("allowLinkedSession")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && event_session_id == Some(target_session_id);
        has_session || allow_linked
    })
}

async fn patch_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    patch: AutomationReceiptPatch,
) -> PortResult<()> {
    let deps = Arc::clone(&runtime.deps);
    let scope_c = scope.clone();
    let rid = receipt.id.clone();
    let expected = receipt.state;
    tokio::task::spawn_blocking(move || {
        deps.automation_store
            .update_receipt_if_state(&scope_c, &rid, expected, &patch)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok(())
}

fn make_patch(
    receipt: &AutomationReceiptRecord,
    state: AutomationReceiptState,
    reason: &str,
    turn_id: Option<TurnId>,
    retry_at: Option<i64>,
    now_ms: i64,
) -> AutomationReceiptPatch {
    AutomationReceiptPatch {
        state,
        reason: Some(reason.to_string()),
        turn_id,
        attempts: receipt.attempts,
        retry_at,
        now_ms,
    }
}

/// Executes a `session.compact` receipt by enqueueing `/compact` through the normal Loro MQ path.
/// An outcome that no retry can change ends the receipt: an unfinished one keeps the session from
/// being archived after its pull request merges.
pub(crate) async fn execute_compact_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> PortResult<()> {
    if !matches!(
        runtime.resolve_workspace_mode(&scope.workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            make_patch(
                receipt,
                AutomationReceiptState::Cancelled,
                "workspace_mode_unsupported",
                receipt.turn_id.clone(),
                None,
                now_ms,
            ),
        )
        .await;
    }

    let Some(target_sid) = receipt
        .intent
        .pointer("/action/parameters/sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| receipt.session_id.as_ref().map(|s| s.0.as_str()))
        .map(ToOwned::to_owned)
    else {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            make_patch(
                receipt,
                AutomationReceiptState::Failed,
                "missing_target_session",
                receipt.turn_id.clone(),
                None,
                now_ms,
            ),
        )
        .await;
    };
    let Some(idle_turn_id) = receipt
        .intent
        .pointer("/action/parameters/idleTurnId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
    else {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            make_patch(
                receipt,
                AutomationReceiptState::Failed,
                "maintenance_input_unavailable",
                receipt.turn_id.clone(),
                None,
                now_ms,
            ),
        )
        .await;
    };
    let Some(expires_at) = receipt
        .intent
        .pointer("/action/parameters/expiresAt")
        .and_then(Value::as_i64)
        .filter(|t| *t > 0)
    else {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            make_patch(
                receipt,
                AutomationReceiptState::Failed,
                "maintenance_input_unavailable",
                receipt.turn_id.clone(),
                None,
                now_ms,
            ),
        )
        .await;
    };

    if expires_at <= now_ms {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            make_patch(
                receipt,
                AutomationReceiptState::Cancelled,
                "guard:maintenance_deadline_expired",
                receipt.turn_id.clone(),
                None,
                now_ms,
            ),
        )
        .await;
    }

    enum CompactOutcome {
        Queued(TurnId),
        Patch {
            state: AutomationReceiptState,
            reason: &'static str,
            retry_at: Option<i64>,
        },
    }

    let rt_c = runtime.clone();
    let scope_c = scope.clone();
    let receipt_c = receipt.clone();
    let outcome = tokio::task::spawn_blocking(move || -> PortResult<CompactOutcome> {
        let rules = rt_c
            .deps
            .automation_store
            .list_enabled_policy_rules(&scope_c, "compact-idle")?;
        let rule_id = receipt_c.rule.get("id").and_then(Value::as_str);
        let Some(current_rule) = rules
            .iter()
            .find(|r| r.get("id").and_then(Value::as_str) == rule_id)
        else {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "authorization_revoked",
                retry_at: None,
            });
        };
        if !retains_compact_grant(
            &receipt_c,
            current_rule,
            &target_sid,
            &rt_c.deps.machine_id.0,
            &scope_c.workspace_id.0,
        ) {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "authorization_revoked",
                retry_at: None,
            });
        }

        let sid = SessionId(target_sid.clone());
        let Ok(Some(meta)) = rt_c
            .deps
            .engine
            .read_session_meta(&scope_c.workspace_id, &sid)
        else {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Blocked,
                reason: "target_unavailable",
                retry_at: Some(now_ms.saturating_add(COMPACT_RETRY_DELAY_MS)),
            });
        };
        if meta.deleted || meta.status == SessionRunStatus::Archived {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "target_archived",
                retry_at: None,
            });
        }
        if meta.owner_machine_id != rt_c.deps.machine_id {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "target_owner_unavailable",
                retry_at: None,
            });
        }
        if meta.queue_paused {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Blocked,
                reason: "target_stopped",
                retry_at: Some(now_ms.saturating_add(COMPACT_RETRY_DELAY_MS)),
            });
        }

        let latest_id = meta.latest_user_msg_id.as_ref().map(|t| t.0.as_str());
        let handled_id = meta.last_handled_user_msg_id.as_ref().map(|t| t.0.as_str());
        let receipt_turn_str = receipt_c.turn_id.as_ref().map(|t| t.0.as_str());
        if (latest_id != Some(idle_turn_id.as_str()) && latest_id != receipt_turn_str)
            || handled_id != Some(idle_turn_id.as_str())
        {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "guard:maintenance_input_changed",
                retry_at: None,
            });
        }

        if rt_c
            .loro_runner
            .as_ref()
            .is_some_and(|r| r.is_session_busy_or_active(&scope_c.workspace_id, &target_sid))
            || meta.status == SessionRunStatus::Running
            || meta.queued_count > 0
        {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Blocked,
                reason: "target_busy",
                retry_at: Some(now_ms.saturating_add(COMPACT_RETRY_DELAY_MS)),
            });
        }

        let dp = rt_c
            .loro_runner
            .as_ref()
            .map(|r| Arc::clone(&r.data_plane))
            .or_else(|| rt_c.data_plane_slot.read().clone());
        let Some(dp) = dp else {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Blocked,
                reason: "target_unavailable",
                retry_at: Some(now_ms.saturating_add(COMPACT_RETRY_DELAY_MS)),
            });
        };
        let Some(meta_entry) = dp.read_session_meta_entry(&scope_c.workspace_id, &target_sid)?
        else {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Blocked,
                reason: "target_unavailable",
                retry_at: Some(now_ms.saturating_add(COMPACT_RETRY_DELAY_MS)),
            });
        };
        let raw_fields = dp
            .read_session_meta_fields_map(&scope_c.workspace_id, &target_sid)
            .ok()
            .flatten();
        let acp_session_id = raw_fields
            .as_ref()
            .and_then(|f| f.get("acpSessionId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let agent_config_id = meta_entry
            .agent_config_id
            .as_deref()
            .filter(|s| !s.is_empty());
        let (Some(acp_session_id), Some(agent_config_id)) = (acp_session_id, agent_config_id)
        else {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "native_session_unavailable",
                retry_at: None,
            });
        };

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", scope_c.workspace_id.0, rt_c.deps.machine_id.0),
        };
        let commands = dp
            .flock_get_value(
                &scope_c.workspace_id,
                &mf_room,
                &["acpCapability", agent_config_id],
            )
            .ok()
            .flatten()
            .and_then(|v| {
                v.get("availableCommands")
                    .and_then(Value::as_array)
                    .cloned()
            })
            .unwrap_or_default();
        if !supports_native_compact(&commands) {
            return Ok(CompactOutcome::Patch {
                state: AutomationReceiptState::Cancelled,
                reason: "native_compact_unavailable",
                retry_at: None,
            });
        }

        let turn_id = receipt_c.turn_id.clone().unwrap_or_else(|| {
            let digest = automation_identity(&[&receipt_c.id]);
            TurnId(format!("auto-compact-{}", &digest[..16]))
        });
        let owner_user_id = current_rule
            .get("ownerUserId")
            .and_then(Value::as_str)
            .unwrap_or(&meta.owner_user_id.0);
        let event_identity = json!([receipt_c.event["source"], receipt_c.event["id"]]).to_string();
        let config = json!({
            "prompt": "/compact",
            "inputBlocks": [{ "type": "text", "text": "/compact" }],
            "agentConfigId": agent_config_id,
            "cliType": meta_entry.cli_type,
            "agentType": meta_entry.agent_type,
            "resume": acp_session_id,
            "_lodyAutomation": {
                "invocationId": receipt_c.id,
                "ruleId": receipt_c.rule["id"],
                "ruleRevision": receipt_c.rule["revision"],
                "eventRef": crate::mcp_session_orchestration::sha256_hex(&event_identity),
                "authorizationUserId": owner_user_id,
                "nativeSessionId": acp_session_id,
                "maintenance": {
                    "kind": "compact",
                    "idleTurnId": idle_turn_id,
                    "expiresAt": expires_at,
                }
            }
        });
        let is_roost = meta_entry.history_backend.as_deref() == Some("roost");
        dp.mutate_loro_session_doc(
            &scope_c.workspace_id,
            &target_sid,
            is_roost,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "task": "/compact",
                    "userTurnId": turn_id.0,
                    "operationId": receipt_c.id,
                    "userId": owner_user_id,
                    "author": { "v": 1, "kind": "system" },
                    "acpSessionConfig": config,
                    "paused": false,
                    "createdAt": now_ms,
                }),
            },
        )?;
        dp.update_loro_session_meta_fields(
            &scope_c.workspace_id,
            &target_sid,
            &BTreeMap::from([
                ("lastMessageAt".into(), json!(now_ms)),
                ("lastActivityAt".into(), json!(now_ms)),
                ("messageQueueUpdatedAt".into(), json!(now_ms)),
            ]),
        )
        .log_trace_if_err("automation.compact_meta_update");
        if let Some(sink) = rt_c.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &scope_c.workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{target_sid}"),
                },
            );
            sink.notify_room_updated(&scope_c.workspace_id.0, DataPlaneRoom::Meta);
        }
        if let Some(runner) = rt_c.loro_runner.as_ref() {
            runner.schedule_session_drain(scope_c.workspace_id.clone(), target_sid.clone());
        }
        Ok(CompactOutcome::Queued(turn_id))
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    match outcome {
        CompactOutcome::Queued(turn_id) => {
            patch_receipt(
                runtime,
                scope,
                receipt,
                make_patch(
                    receipt,
                    AutomationReceiptState::Queued,
                    "compact_queued",
                    Some(turn_id),
                    None,
                    now_ms,
                ),
            )
            .await
        }
        CompactOutcome::Patch {
            state,
            reason,
            retry_at,
        } => {
            patch_receipt(
                runtime,
                scope,
                receipt,
                make_patch(
                    receipt,
                    state,
                    reason,
                    receipt.turn_id.clone(),
                    retry_at,
                    now_ms,
                ),
            )
            .await
        }
    }
}
