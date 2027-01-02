//! Resolve residual processing after a daemon restart. Only legacy inputs
//! without a host submission record use the continuation policy.
use super::{LoroHistorySink, SessionHistorySink};
use lody_kernel::{
    INTERRUPTED_TURN_CONTINUATION_ID_PREFIX, StartupProcessingRecoveryAction,
    StartupProcessingRecoveryInput, plan_startup_processing_recovery,
};
use lody_ports::{LoroMetaSessionInfo, PortError};
use lody_telemetry::ResultObserveExt as _;
use std::sync::Arc;

pub(crate) async fn reconcile_loro_session_startup_processing(
    sink: &LoroHistorySink,
    workspace_encrypted: bool,
    meta: &LoroMetaSessionInfo,
    turn_id: &str,
    receipt: Option<&lody_ports::input_queue::QueueReceipt>,
) -> bool {
    let dp = Arc::clone(&sink.data_plane);
    let ws = sink.workspace_id.clone();
    let sid = sink.session_id.clone();
    let is_roost = sink.is_roost;
    let Some((entries, control, fields)) = tokio::task::spawn_blocking(move || {
        let entries = dp.read_history_entries(&ws, &sid, is_roost)?;
        let control = dp.read_loro_session_control(&ws, &sid)?;
        Ok::<_, PortError>((
            entries,
            control,
            dp.read_session_meta_fields_map(&ws, &sid)?,
        ))
    })
    .await
    .warn_on_err("loro_history_sink.recovery_read_join")
    .and_then(|result| result.warn_on_err("loro_history_sink.recovery_read")) else {
        return false;
    };

    // Only the last copy of the claimed input is authoritative. A stored
    // processing row alone may be imported history or a superseded copy.
    let Some(entry) = entries
        .iter()
        .rev()
        .find(|e| e["id"].as_str() == Some(turn_id))
    else {
        return false;
    };
    if entry["role"] != "user"
        || matches!(
            entry["status"].as_str(),
            Some("handled" | "canceled" | "failed" | "error")
        )
    {
        return false;
    }
    let user_id = entry["userId"].as_str().or(meta.owner_user_id.as_deref());
    let now_ms = sink.clock.now_epoch_ms().as_u64();
    let now_iso = sink.clock.now_iso_utc();
    // The Node daemon names replies differently.
    let assistant_id = entries
        .iter()
        .rev()
        .find(|entry| entry["role"] == "assistant" && entry["userTurnId"] == turn_id)
        .and_then(|entry| entry["id"].as_str())
        .map_or_else(|| format!("assistant-{turn_id}"), str::to_string);
    // The scheduling snapshot combines legacy and owned IDs. A processing
    // marker can arrive before the matching revision and executor result.
    // Only the original legacy field permits a continuation.
    let Some(fields) = fields else { return false };
    let field = |key: &str| fields.get(key).and_then(|v| v.as_str());
    let owned = field("processingOwnedInputId") == Some(turn_id);
    if (!owned && field("processingUserMsgId") != Some(turn_id))
        || field("machineId") != Some(meta.machine_id.as_str())
        || field("userId") != meta.owner_user_id.as_deref()
        || (field("historyBackend") == Some("roost")) != is_roost
    {
        return false;
    }
    if lody_ports::input_queue::has_owned_input_marker(&fields, turn_id)
        || !entry["queueRevisionId"].is_null()
        || receipt.is_some()
    {
        if workspace_encrypted {
            return false;
        }
        let Some(r) = receipt.filter(|r| {
            r.destination_id.as_deref() == Some(turn_id)
                && r.revision_id.is_some()
                && r.revision_id.as_deref() == entry["queueRevisionId"].as_str()
        }) else {
            return false;
        };
        let Some(d) = &r.delivery else { return false };
        let status = if let Some(status) = d.terminal.as_deref() {
            status
        } else if matches!(
            d.phase,
            lody_ports::input_queue::DeliveryPhase::Unknown
                | lody_ports::input_queue::DeliveryPhase::Applied
        ) {
            "delivery_unknown"
        } else {
            return false;
        };
        let outcome = sink
            .persist_user_turn_outcome(turn_id, status, status == "failed")
            .await;
        let ended = sink
            .end_assistant_turn(turn_id, &assistant_id, now_ms, None)
            .await;
        if outcome {
            sink.set_idle_meta_and_presence(now_ms, false).await;
        }
        return outcome && ended;
    }
    let expected_cont = format!("{INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}{turn_id}");
    let superseded = meta
        .latest_user_msg_id
        .as_deref()
        .is_some_and(|id| id != turn_id);
    let stopped = meta.last_canceled_turn.as_deref() == Some(turn_id)
        || (control.cancel_request_id.is_some()
            && control.cancel_turn_id.as_deref() == Some(turn_id));
    let action = plan_startup_processing_recovery(&StartupProcessingRecoveryInput {
        turn_id: turn_id.to_owned(),
        workspace_encrypted,
        is_archived: meta.is_archived,
        has_newer_turn: superseded || stopped,
        has_queued_input: control.has_queued_drafts
            || control.queued_count > 0
            || entries.iter().any(|e| e["status"] == "queued"),
        continuation_already_exists: entries.iter().any(|entry| entry["id"] == expected_cont),
    });
    lody_telemetry::tracing::info!(
        workspace_id = %sink.workspace_id.0,
        session_id = %sink.session_id,
        turn_id = %turn_id,
        workspace_encrypted = workspace_encrypted,
        "recovering residual processing turn from crash"
    );
    match action {
        StartupProcessingRecoveryAction::PlaintextSettleStoppedAndClearProcessing {
            turn_id: tid,
            continuation_turn_id,
        } => {
            let outcome_ok = sink
                .persist_user_turn_outcome(&tid, "canceled", false)
                .await;
            let end_ok = sink
                .end_assistant_turn(&tid, &assistant_id, now_ms, None)
                .await;
            let cont_ok = if let Some(cont_id) = continuation_turn_id {
                sink.append_interrupted_continuation(&tid, &cont_id, user_id, &now_iso)
                    .await;
                !sink.has_unconfirmed_write_error()
            } else {
                true
            };
            if outcome_ok {
                sink.set_idle_meta_and_presence(now_ms, false).await;
            }
            outcome_ok && end_ok && cont_ok
        }
        StartupProcessingRecoveryAction::EncryptedMarkFailedAndClearProcessing {
            turn_id: tid,
            notice_id,
            reason_code,
            message,
        } => {
            let outcome_ok = sink.persist_user_turn_outcome(&tid, "failed", true).await;
            let end_ok = sink
                .end_assistant_turn(
                    &tid,
                    &assistant_id,
                    now_ms,
                    Some("Session interrupted by daemon restart.".to_string()),
                )
                .await;
            let notice_ok = sink
                .record_chat_failed_notice(
                    &tid,
                    &assistant_id,
                    &notice_id,
                    reason_code,
                    &message,
                    None,
                )
                .await;
            if outcome_ok {
                sink.set_idle_meta_and_presence(now_ms, false).await;
            }
            outcome_ok && end_ok && notice_ok
        }
    }
}
