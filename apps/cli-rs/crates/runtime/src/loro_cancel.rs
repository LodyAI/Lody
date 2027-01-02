use crate::DaemonDependencies;
use crate::kernel_action_exec::{
    SessionSlot, dp_lookup_owned_session_meta, dp_read_session_control,
};
use lody_kernel::{
    SessionPhase, cancel_id_to_marker, canonical_cancel_marker, turn_id_matches_target,
};
use lody_ports::{
    AcpSessionPort, DataPlaneSyncPort, LoroMetaSessionInfo, LoroSessionControlSnapshot, PortError,
    PortErrorKind, PortResult, SessionId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CancelOutcome {
    pub applied: bool,
    pub paused_inbox: bool,
}

pub(crate) type SeenCancelMarkerMap = Arc<Mutex<BTreeMap<String, BTreeSet<String>>>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedDocCancel {
    pub(crate) marker: String,
    pub(crate) target_turn_id: Option<String>,
    pub(crate) pause_inbox: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DocCancelResolution {
    Ignore,
    AwaitingControl,
    Apply(ResolvedDocCancel),
}

/// Resolves a `meta.lastCanceledTurn` marker against optional session-doc `cancelRequest`.
///
/// Control markers (`cancel-request:<id>`) must wait until the matching `cancelRequest`
/// payload with a non-empty `turnId` is present in the session document. Legacy raw
/// markers cancel only the named turn without setting persistent Inbox pause.
pub(crate) fn resolve_meta_cancel_action(
    last_canceled_turn: &str,
    ctrl: Option<&LoroSessionControlSnapshot>,
) -> DocCancelResolution {
    let Some(marker) = canonical_cancel_marker(last_canceled_turn) else {
        return DocCancelResolution::Ignore;
    };
    if let Some(req_id) = marker.strip_prefix("cancel-request:") {
        let Some(c) = ctrl else {
            return DocCancelResolution::AwaitingControl;
        };
        let id_matches = c
            .cancel_request_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|id| id == req_id);
        let Some(turn_id) = c
            .cancel_turn_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return DocCancelResolution::AwaitingControl;
        };
        if !id_matches {
            return DocCancelResolution::AwaitingControl;
        }
        return DocCancelResolution::Apply(ResolvedDocCancel {
            marker,
            target_turn_id: Some(turn_id.to_string()),
            pause_inbox: c.cancel_pause_inbox != Some(false),
        });
    }
    DocCancelResolution::Apply(ResolvedDocCancel {
        marker: marker.clone(),
        target_turn_id: Some(marker),
        pause_inbox: false,
    })
}

/// Resolves a `session-<id>` document `cancelRequest` arrival against owned session metadata.
pub(crate) fn resolve_doc_cancel_action(
    ctrl: &LoroSessionControlSnapshot,
    meta: Option<&LoroMetaSessionInfo>,
    machine_id: &str,
) -> DocCancelResolution {
    let Some(req_id) = ctrl
        .cancel_request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return DocCancelResolution::Ignore;
    };
    let Some(turn_id) = ctrl
        .cancel_turn_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return DocCancelResolution::Ignore;
    };
    let Some(m) = meta else {
        return DocCancelResolution::Ignore;
    };
    if m.machine_id != machine_id || m.is_archived || m.is_deleted {
        return DocCancelResolution::Ignore;
    }
    let marker = format!("cancel-request:{req_id}");
    if let Some(last) = m
        .last_canceled_turn
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && canonical_cancel_marker(last).as_deref() != Some(marker.as_str())
    {
        return DocCancelResolution::Ignore;
    }
    DocCancelResolution::Apply(ResolvedDocCancel {
        marker,
        target_turn_id: Some(turn_id.to_string()),
        pause_inbox: ctrl.cancel_pause_inbox != Some(false),
    })
}

pub(crate) fn normalize_cancel_id_marker(cancel_id: Option<&str>) -> Option<String> {
    cancel_id.and_then(cancel_id_to_marker)
}

pub(crate) fn is_cancel_marker_seen(
    map: &SeenCancelMarkerMap,
    session_id: &str,
    marker: &str,
) -> bool {
    let Some(canonical) = canonical_cancel_marker(marker) else {
        return true;
    };
    map.lock()
        .get(session_id)
        .is_some_and(|set| set.contains(&canonical))
}

pub(crate) fn record_cancel_marker_seen(
    map: &SeenCancelMarkerMap,
    session_id: &str,
    marker: Option<&str>,
) -> Option<String> {
    let raw = marker?;
    let canonical = canonical_cancel_marker(raw)?;
    let mut guard = map.lock();
    let set = guard.entry(session_id.to_string()).or_default();
    if set.insert(canonical.clone()) {
        Some(canonical)
    } else {
        None
    }
}

pub(crate) fn slot_busy_turn_id(slot: &SessionSlot) -> Option<&str> {
    match &slot.state.phase {
        SessionPhase::Preparing { invocation, .. } => Some(&invocation.turn_id),
        SessionPhase::Running(r) => Some(&r.invocation.turn_id),
        SessionPhase::Settling { invocation, .. } => Some(&invocation.turn_id),
        SessionPhase::Idle { .. } | SessionPhase::Archived => None,
    }
}

pub(crate) fn persist_pause_inbox_and_mq(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    session_id: &str,
) {
    let sid = SessionId(session_id.to_string());
    deps.inbox
        .set_inbox_paused(workspace_id, &sid, true)
        .log_warn_if_err("loro_runner.set_inbox_paused");
    if deps.engine.is_connected() {
        deps.engine
            .set_message_queue_paused(workspace_id, &sid, true)
            .log_warn_if_err("loro_runner.set_mq_paused");
    }
}

pub(crate) fn clear_pause_inbox_and_mq(
    deps: &DaemonDependencies,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    let sid = SessionId(session_id.to_string());
    let mut cleared = false;
    let inbox_paused = match deps.inbox.is_inbox_paused(workspace_id, &sid) {
        Ok(paused) => paused,
        Err(err) => {
            lody_telemetry::tracing::warn!(error = %err, "loro_runner.check_inbox_paused");
            false
        }
    };
    if inbox_paused {
        cleared = true;
        deps.inbox
            .set_inbox_paused(workspace_id, &sid, false)
            .log_warn_if_err("loro_runner.clear_inbox_paused");
    }
    if deps.engine.is_connected() {
        let mq_paused = match deps.engine.is_message_queue_paused(workspace_id, &sid) {
            Ok(paused) => paused,
            Err(err) => {
                lody_telemetry::tracing::warn!(error = %err, "loro_runner.check_mq_paused");
                false
            }
        };
        if mq_paused {
            cleared = true;
            deps.engine
                .set_message_queue_paused(workspace_id, &sid, false)
                .log_warn_if_err("loro_runner.clear_mq_paused");
        }
    }
    cleared
}

pub(crate) fn is_human_history_entry(entry: &serde_json::Value) -> bool {
    if entry.get("role").and_then(serde_json::Value::as_str) != Some("user") {
        return false;
    }
    if let Some(id) = entry.get("id").and_then(serde_json::Value::as_str)
        && (id.starts_with("inbox-")
            || id.starts_with("automation:")
            || id.starts_with("schedule:"))
    {
        return false;
    }
    if entry
        .pointer("/inputConfig/_lodyAutomation")
        .is_some_and(|v| !v.is_null())
    {
        return false;
    }
    match entry
        .pointer("/author/kind")
        .and_then(serde_json::Value::as_str)
    {
        None | Some("human" | "user") => true,
        Some(_) => false,
    }
}

pub(crate) async fn execute_subagent_cancel(
    port: Option<Arc<dyn AcpSessionPort>>,
    task_id: String,
) -> PortResult<CancelOutcome> {
    let Some(p) = port else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "The agent is no longer connected.",
        ));
    };
    tokio::task::spawn_blocking(move || p.cancel_subagent(&task_id))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok(CancelOutcome {
        applied: true,
        paused_inbox: false,
    })
}

pub(crate) fn find_active_subagent_port(
    targets: Vec<(WorkspaceId, Arc<Mutex<SessionSlot>>)>,
    target_turn_id: Option<&str>,
) -> PortResult<Option<Arc<dyn AcpSessionPort>>> {
    for (_, slot) in targets {
        let guard = slot.lock();
        if guard.state.is_busy()
            && slot_busy_turn_id(&guard).is_some_and(|tid| {
                target_turn_id.is_none_or(|req| turn_id_matches_target(tid, req))
            })
        {
            return Ok(guard.warm.as_ref().map(|w| Arc::clone(&w.port)));
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "The parent turn is no longer active.",
    ))
}

pub(crate) async fn resolve_meta_cancel_async(
    data_plane: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    session_id: String,
    last_canceled_turn: &str,
) -> DocCancelResolution {
    let ctrl = if last_canceled_turn.trim().starts_with("cancel-request:") {
        dp_read_session_control(data_plane, workspace_id, session_id).await
    } else {
        None
    };
    resolve_meta_cancel_action(last_canceled_turn, ctrl.as_ref())
}

pub(crate) async fn resolve_doc_cancel_async(
    data_plane: Arc<dyn DataPlaneSyncPort>,
    workspace_id: WorkspaceId,
    session_id: String,
    machine_id: String,
    ctrl: &LoroSessionControlSnapshot,
) -> DocCancelResolution {
    if ctrl.cancel_request_id.is_none() {
        return DocCancelResolution::Ignore;
    }
    let meta = match dp_lookup_owned_session_meta(
        data_plane,
        workspace_id.clone(),
        session_id.clone(),
        machine_id.clone(),
    )
    .await
    {
        Ok(meta) => meta,
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                session_id = %session_id,
                error = %err,
                "failed reading session meta while resolving doc cancel"
            );
            return DocCancelResolution::Ignore;
        }
    };
    resolve_doc_cancel_action(ctrl, meta.as_ref(), &machine_id)
}

pub(crate) async fn wait_cancel_waiters(waiters: Vec<oneshot::Receiver<()>>, max_wait: Duration) {
    for rx in waiters {
        drop(tokio::time::timeout(max_wait, rx).await);
    }
}

pub(crate) struct SlotCancelCtx<'a> {
    pub(crate) ws: &'a WorkspaceId,
    pub(crate) session_id: &'a str,
    pub(crate) target_turn_id: Option<&'a str>,
    pub(crate) pause_inbox: bool,
    pub(crate) marker: Option<&'a str>,
    pub(crate) now_ms: u64,
}

pub(crate) struct PostCancelArgs {
    pub(crate) was_cancelling: bool,
    pub(crate) pause_inbox: bool,
    pub(crate) wait_for_release: bool,
    pub(crate) actions_non_empty: bool,
}

pub(crate) enum SlotCancelPrecheck {
    Skip,
    IdleMatchedPause,
    InFlightPreSubmit {
        waiter: Option<oneshot::Receiver<()>>,
    },
    Proceed {
        was_cancelling: bool,
    },
}

pub(crate) fn precheck_slot_cancel(
    guard: &mut SessionSlot,
    seen: &SeenCancelMarkerMap,
    ctx: &SlotCancelCtx<'_>,
    wait_for_release: bool,
    any_applied: &mut bool,
    paused_workspaces: &mut Vec<WorkspaceId>,
) -> SlotCancelPrecheck {
    if guard.state.is_archived() || guard.ownership_lost {
        return SlotCancelPrecheck::Skip;
    }
    guard.state.last_observed_clock_ms = ctx.now_ms;
    let has_live = guard.state.is_busy() || guard.state.has_live_out_of_turn_work(ctx.now_ms);
    if !has_live {
        if !guard.in_flight_turn_settled
            && let Some(inflight_tid) = guard.in_flight_turn_id.clone()
        {
            drop(record_cancel_marker_seen(seen, ctx.session_id, ctx.marker));
            let matches = ctx
                .target_turn_id
                .is_none_or(|req| turn_id_matches_target(&inflight_tid, req));
            if !matches {
                return SlotCancelPrecheck::Skip;
            }
            let should_pause = ctx.pause_inbox && ctx.target_turn_id.is_none();
            let already_canceled =
                guard.pre_submit_canceled_turn_id.as_deref() == Some(inflight_tid.as_str());
            if !already_canceled {
                guard.pre_submit_canceled_turn_id = Some(inflight_tid);
                guard.interrupt_cancel = !should_pause;
                guard.turn_cancel.cancel();
                *any_applied = true;
            } else if should_pause {
                guard.interrupt_cancel = false;
            }
            if should_pause {
                guard.state.inbox.paused = true;
                paused_workspaces.push(ctx.ws.clone());
            }
            let waiter = if wait_for_release {
                let (tx, rx) = oneshot::channel();
                guard.cancel_waiters.push(tx);
                Some(rx)
            } else {
                None
            };
            return SlotCancelPrecheck::InFlightPreSubmit { waiter };
        }
        drop(record_cancel_marker_seen(seen, ctx.session_id, ctx.marker));
        if ctx.target_turn_id.is_none() && ctx.pause_inbox {
            guard.state.inbox.paused = true;
            paused_workspaces.push(ctx.ws.clone());
        }
        return SlotCancelPrecheck::IdleMatchedPause;
    }
    if let Some(req_tid) = ctx.target_turn_id
        && !guard.state.cancel_target_matches(req_tid)
    {
        drop(record_cancel_marker_seen(seen, ctx.session_id, ctx.marker));
        return SlotCancelPrecheck::Skip;
    }
    drop(record_cancel_marker_seen(seen, ctx.session_id, ctx.marker));
    SlotCancelPrecheck::Proceed {
        was_cancelling: guard.state.is_cancelling(),
    }
}

pub(crate) fn apply_slot_post_cancel(
    guard: &mut SessionSlot,
    ws: &WorkspaceId,
    args: PostCancelArgs,
    any_applied: &mut bool,
    paused_workspaces: &mut Vec<WorkspaceId>,
) -> Option<oneshot::Receiver<()>> {
    if !args.was_cancelling {
        guard.interrupt_cancel = !args.pause_inbox;
        guard.turn_cancel.cancel();
    } else if args.pause_inbox {
        guard.interrupt_cancel = false;
    }
    if args.pause_inbox {
        paused_workspaces.push(ws.clone());
    }
    if args.actions_non_empty {
        *any_applied = true;
    }
    if args.wait_for_release && guard.state.is_busy() {
        let (tx, rx) = oneshot::channel();
        guard.cancel_waiters.push(tx);
        Some(rx)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx<'a>(ws: &'a WorkspaceId, target_turn_id: Option<&'a str>) -> SlotCancelCtx<'a> {
        SlotCancelCtx {
            ws,
            session_id: "sid-cancel",
            target_turn_id,
            pause_inbox: true,
            marker: None,
            now_ms: 1_000,
        }
    }

    #[test]
    fn precheck_slot_cancel_ignores_settled_in_flight_turn() {
        let ws = WorkspaceId("ws-cancel".to_string());
        let seen = SeenCancelMarkerMap::default();
        let mut slot = SessionSlot::new("sid-cancel", false, None);
        slot.in_flight_turn_id = Some("u_cur_1".to_string());
        slot.in_flight_turn_settled = true;
        slot.turn_cancel.cancel();

        let mut any_applied = false;
        let mut paused = Vec::new();
        let res = precheck_slot_cancel(
            &mut slot,
            &seen,
            &test_ctx(&ws, None),
            false,
            &mut any_applied,
            &mut paused,
        );

        assert!(matches!(res, SlotCancelPrecheck::IdleMatchedPause));
        assert!(
            !any_applied,
            "re-cancelling a settled turn must report applied=false"
        );
        assert!(slot.pre_submit_canceled_turn_id.is_none());
        assert!(slot.state.inbox.paused);
        assert_eq!(paused, vec![ws]);
    }

    #[test]
    fn precheck_slot_cancel_applies_once_per_pre_submit_turn() {
        let ws = WorkspaceId("ws-cancel".to_string());
        let seen = SeenCancelMarkerMap::default();
        let mut slot = SessionSlot::new("sid-cancel", false, None);
        slot.in_flight_turn_id = Some("u_cur_1".to_string());

        let mut any_applied = false;
        let mut paused = Vec::new();
        let first = precheck_slot_cancel(
            &mut slot,
            &seen,
            &test_ctx(&ws, Some("u_cur_1")),
            false,
            &mut any_applied,
            &mut paused,
        );
        assert!(matches!(
            first,
            SlotCancelPrecheck::InFlightPreSubmit { .. }
        ));
        assert!(any_applied);
        assert!(slot.turn_cancel.is_cancelled());
        assert_eq!(slot.pre_submit_canceled_turn_id.as_deref(), Some("u_cur_1"));

        let mut second_applied = false;
        let mut second_paused = Vec::new();
        let second = precheck_slot_cancel(
            &mut slot,
            &seen,
            &test_ctx(&ws, Some("u_cur_1")),
            false,
            &mut second_applied,
            &mut second_paused,
        );
        assert!(matches!(
            second,
            SlotCancelPrecheck::InFlightPreSubmit { .. }
        ));
        assert!(
            !second_applied,
            "duplicate pre-submit cancel must report applied=false"
        );
    }

    #[test]
    fn precheck_slot_cancel_cancels_new_turn_even_if_prior_token_was_cancelled() {
        let ws = WorkspaceId("ws-cancel".to_string());
        let seen = SeenCancelMarkerMap::default();
        let mut slot = SessionSlot::new("sid-cancel", false, None);
        slot.in_flight_turn_id = Some("u_next_2".to_string());
        slot.in_flight_turn_settled = false;
        slot.turn_cancel.cancel();

        let mut any_applied = false;
        let mut paused = Vec::new();
        let res = precheck_slot_cancel(
            &mut slot,
            &seen,
            &test_ctx(&ws, None),
            false,
            &mut any_applied,
            &mut paused,
        );

        assert!(matches!(res, SlotCancelPrecheck::InFlightPreSubmit { .. }));
        assert!(any_applied);
        assert_eq!(
            slot.pre_submit_canceled_turn_id.as_deref(),
            Some("u_next_2")
        );
    }
}
