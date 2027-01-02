//! ACP restart continuity, strict-resume fallback, and `resume_from_external_chat_history` notices.
//!
//! Aligns with TS `session-execution-service.ts` (`restoreAttempt` / `waitForReplayableHistory`)
//! and reuses `agent_switch_handover::build_agent_switch_replay` while keeping resume notices and
//! failure semantics distinct from mid-session agent switches (`agent_switched`):
//! - Only `SessionNotFound` (`-32001`), `Unsupported(SessionResume)`, `-32601`, and
//!   definitive `"Session not found"` `-32603` errors permit falling back from resume/load
//!   to a fresh ACP session.
//! - `-32000` (AuthRequired / authorization failures) and internal/transient `-32603` errors
//!   never fall back to `session/new`.
//! - Prior history is checked and waited on BEFORE spawning `session/new`; if no replayable
//!   conversation arrives before the sync timeout, context-free recovery is refused and
//!   `meta.acpSessionId` stays intact.

use crate::DaemonDependencies;
use crate::McpStdioMountBuilder;
use crate::acp_helpers::read_cached_acp_capability;
use crate::agent_switch_handover::{
    AgentSwitchReplayResult, DEFAULT_AGENT_SWITCH_MAX_CHARS,
    DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES, DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
    build_bounded_replay,
};
use crate::kernel_action_exec::{
    PersistentAcpSink, SessionSlot, WarmAgentSpawnRequest, install_warm_acp_port,
    launch_loro_acp_session_port_with_policy,
};
use crate::mcp_mounts::build_session_mcp_mounts;
use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
use crate::text::non_empty_trimmed;
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{Generation, WarmAgentHandle, WarmAgentReusePolicy};
use lody_ports::{
    AcpFailure, AcpObservedSessionCapabilities, AcpOp, DataPlanePushSink, DataPlaneRoom,
    DegradedAcpStartupReason, LoroMetaSessionInfo, McpServerMount, PortError, PortResult,
    SessionId, WorkspaceId, classify_degraded_acp_startup,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::time::Duration;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

pub(crate) const DEFAULT_HISTORY_SYNC_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) const CONTEXT_FREE_RESTORE_MESSAGE: &str = "The agent session could not be resumed, and this machine has not synced the earlier conversation yet, so there was nothing to restore the context from. The turn was not started — retry once the session finishes syncing so the agent keeps its history.";

#[derive(Debug, Clone)]
pub(crate) struct ResumeHandoverPlan {
    pub replay_prompt_text: String,
    pub notice_id: String,
    pub notice_entry: Value,
}

/// Startup health outcome for a prepared ACP session. Observed capabilities are
/// discarded on `Degraded` so callers cannot publish them to Machine Flock.
pub(crate) enum AcpStartupHealth {
    Healthy(Option<AcpObservedSessionCapabilities>),
    Degraded(DegradedAcpStartupReason),
}

impl AcpStartupHealth {
    pub(crate) fn reuse_policy(&self) -> WarmAgentReusePolicy {
        match self {
            Self::Healthy(_) => WarmAgentReusePolicy::Reusable,
            Self::Degraded(_) => WarmAgentReusePolicy::RetireAfterTurn,
        }
    }

    pub(crate) fn publishable_capabilities(&self) -> Option<&AcpObservedSessionCapabilities> {
        match self {
            Self::Healthy(caps) => caps.as_ref(),
            Self::Degraded(_) => None,
        }
    }
}

pub(crate) struct PreparedResumeAgentOutcome {
    pub handle: WarmAgentHandle,
    pub resume_handover: Option<ResumeHandoverPlan>,
    pub startup_health: AcpStartupHealth,
}

struct LaunchedAcpPort {
    port: Arc<dyn lody_ports::AcpSessionPort>,
    active_generation: Arc<AtomicU64>,
    ev_rx: tokio::sync::mpsc::UnboundedReceiver<crate::kernel_action_exec::TaggedAcpEvent>,
}

struct EvaluatedAcpPort {
    launched: LaunchedAcpPort,
    health: AcpStartupHealth,
}

fn evaluate_port_health(
    req: &WarmAgentSpawnRequest<'_>,
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    observed: Option<AcpObservedSessionCapabilities>,
) -> AcpStartupHealth {
    let Some(observed) = observed else {
        return AcpStartupHealth::Healthy(None);
    };
    let requested_model_id = req
        .session_config
        .as_ref()
        .and_then(lody_ports::AcpSessionStartupConfig::requested_model_id);
    let degraded = classify_degraded_acp_startup(&observed, req.cfg, requested_model_id, || {
        read_cached_acp_capability(
            data_plane.as_ref(),
            &req.deps.machine_id.0,
            req.workspace_id,
            &req.cfg.id,
        )
    });
    match degraded {
        Some(reason) => AcpStartupHealth::Degraded(reason),
        None => AcpStartupHealth::Healthy(Some(observed)),
    }
}

async fn terminate_port_checked(port: Arc<dyn lody_ports::AcpSessionPort>) -> Result<(), String> {
    match tokio::task::spawn_blocking(move || port.terminate()).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => Err(err.to_string()),
        Err(join_err) => Err(join_err.to_string()),
    }
}

async fn record_auth_failure_if_needed(
    sink: &LoroHistorySink,
    trigger_turn_id: &str,
    err: &PortError,
) {
    if is_auth_failure(err) {
        let assistant_id = format!("assistant-{trigger_turn_id}");
        sink.record_chat_failed_notice(
            trigger_turn_id,
            &assistant_id,
            &format!("acp-auth-required-{trigger_turn_id}"),
            "acp_auth_required",
            err.message(),
            err.acp_failure(),
        )
        .await;
    }
}

/// Retires a degraded first ACP startup attempt before sleeping and retrying once.
/// Keeps attempt 1 quarantined without spawning an overlapping replacement if retiring fails.
async fn recover_degraded_acp_port<Classify, Spawn, SpawnFut>(
    first: LaunchedAcpPort,
    first_reason: DegradedAcpStartupReason,
    retry_delay: Duration,
    turn_cancel: &CancellationToken,
    shutdown_token: &CancellationToken,
    classify: Classify,
    spawn_retry: Spawn,
) -> PortResult<EvaluatedAcpPort>
where
    Classify: Fn(Option<AcpObservedSessionCapabilities>) -> AcpStartupHealth,
    Spawn: FnOnce() -> SpawnFut,
    SpawnFut: std::future::Future<Output = PortResult<LaunchedAcpPort>>,
{
    if let Err(err) = terminate_port_checked(Arc::clone(&first.port)).await {
        lody_telemetry::tracing::warn!(
            reason = first_reason.as_str(),
            error = %err,
            "failed to retire degraded ACP startup attempt 1; keeping it quarantined without spawning an overlapping replacement"
        );
        return Ok(EvaluatedAcpPort {
            launched: first,
            health: AcpStartupHealth::Degraded(first_reason),
        });
    }
    first
        .active_generation
        .store(0, std::sync::atomic::Ordering::SeqCst);

    if turn_cancel.is_cancelled() || shutdown_token.is_cancelled() {
        return Err(PortError::new(
            lody_ports::PortErrorKind::Unavailable,
            "agent preparation cancelled during degraded startup retry",
        ));
    }

    tokio::select! {
        biased;
        _ = turn_cancel.cancelled() => {
            return Err(PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "agent preparation cancelled during degraded startup retry",
            ));
        }
        _ = shutdown_token.cancelled() => {
            return Err(PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "runner is shutting down during degraded startup retry",
            ));
        }
        _ = tokio::time::sleep(retry_delay) => {}
    }

    let retry = spawn_retry().await?;
    let health = classify(retry.port.observed_capabilities());
    match &health {
        AcpStartupHealth::Degraded(reason) => {
            lody_telemetry::tracing::warn!(
                reason = reason.as_str(),
                "ACP startup retry still returned degraded capabilities; quarantining warm agent for post-turn retirement"
            );
        }
        AcpStartupHealth::Healthy(_) => {
            lody_telemetry::tracing::info!(
                first_reason = first_reason.as_str(),
                "ACP startup recovered healthy capabilities after retrying degraded attempt 1"
            );
        }
    }
    Ok(EvaluatedAcpPort {
        launched: retry,
        health,
    })
}

/// True only for ACP resume/load failures that permit bounded history replay fallback.
///
/// Auth failures (`-32000` / `AuthRequired`) and internal/transient errors (arbitrary `-32603`,
/// timeouts, process crashes, transport errors) MUST NEVER fall back to `session/new`.
/// Definitive missing-session `-32002` / `-32603` responses whose diagnostic text reports
/// `"Session not found"` (without auth indicators) match TS `isAcpSessionNotFoundError`.
pub(crate) fn is_resumable_session_fallback_error(err: &PortError) -> bool {
    match err.acp_failure() {
        Some(
            AcpFailure::SessionNotFound { .. }
            | AcpFailure::Unsupported(AcpOp::SessionResume)
            | AcpFailure::AgentRpc { code: -32601, .. },
        ) => true,
        Some(AcpFailure::AgentRpc {
            code,
            message,
            data,
            ..
        }) => matches!(
            AcpFailure::session_rpc_failure(*code, message, data.as_ref()),
            Some(AcpFailure::SessionNotFound { .. })
        ),
        _ => false,
    }
}

fn is_auth_failure(err: &PortError) -> bool {
    matches!(
        err.acp_failure(),
        Some(AcpFailure::AuthRequired { .. } | AcpFailure::AgentRpc { code: -32000, .. })
    )
}

/// Check whether the entry immediately preceding `trigger_turn_id` (or the latest user turn if
/// `trigger_turn_id` is not yet present) is already a `resume_from_external_chat_history` notice.
pub(crate) fn has_recent_resume_notice(entries: &[Value], trigger_turn_id: &str) -> bool {
    let target_id = format!("resume-history:{trigger_turn_id}");
    if entries.iter().any(|e| {
        e.get("id")
            .or_else(|| e.get("lodyTurnId"))
            .and_then(Value::as_str)
            == Some(target_id.as_str())
    }) {
        return true;
    }

    let Some(target_user_idx) = entries
        .iter()
        .rposition(|e| {
            e.get("role").and_then(Value::as_str) == Some("user")
                && entry_id_str(e) == Some(trigger_turn_id)
        })
        .or_else(|| {
            entries
                .iter()
                .rposition(|e| e.get("role").and_then(Value::as_str) == Some("user"))
        })
    else {
        return false;
    };
    if target_user_idx == 0 {
        return false;
    }
    let prev = &entries[target_user_idx - 1];
    if prev.get("role").and_then(Value::as_str) != Some("system") {
        return false;
    }
    prev.get("items")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|item| {
                item.get("type").and_then(Value::as_str) == Some("system_notice")
                    && item.get("name").and_then(Value::as_str)
                        == Some("resume_from_external_chat_history")
            })
        })
}

fn build_resume_notice_entry(
    trigger_turn_id: &str,
    now_iso: &str,
    replay: &AgentSwitchReplayResult,
) -> Value {
    let mut meta = serde_json::Map::new();
    if replay.truncated {
        meta.insert("truncated".to_string(), json!(true));
    }
    if replay.terminal_omitted {
        meta.insert("terminalOmitted".to_string(), json!(true));
    }
    if replay.thinking_omitted {
        meta.insert("thinkingOmitted".to_string(), json!(true));
    }

    let notice_item = if meta.is_empty() {
        json!({
            "type": "system_notice",
            "name": "resume_from_external_chat_history",
        })
    } else {
        json!({
            "type": "system_notice",
            "name": "resume_from_external_chat_history",
            "meta": Value::Object(meta),
        })
    };

    json!({
        "id": format!("resume-history:{trigger_turn_id}"),
        "role": "system",
        "timestamp": now_iso,
        "fileDiff": [],
        "items": [notice_item],
    })
}

async fn read_replay_entries(
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
) -> PortResult<Vec<Value>> {
    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();
    let sid = session_id.to_string();
    tokio::task::spawn_blocking(move || dp.read_history_entries(&ws, &sid, is_roost))
        .await
        .map_err(|e| PortError::new(lody_ports::PortErrorKind::Internal, format!("{e}")))?
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct CreateHistorySignal {
    strong_prior: bool,
    latest_differs_id: Option<String>,
}

impl CreateHistorySignal {
    fn expects_prior_history(&self) -> bool {
        self.strong_prior || self.latest_differs_id.is_some()
    }
}

fn entry_id_str(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn is_undispatched_user_status(entry: &Value) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("user") {
        return false;
    }
    let status = entry.get("status").and_then(Value::as_str);
    matches!(
        status,
        Some("pending" | "seen" | "prepared" | "pending_apply" | "queued")
    ) || (status.is_none() && entry.get("read").and_then(Value::as_bool) == Some(false))
}

async fn inspect_create_history_signal(
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta: &LoroMetaSessionInfo,
    trigger_turn_id: &str,
) -> CreateHistorySignal {
    let last_handled_differs = non_empty_trimmed(meta.last_handled_user_msg_id.as_deref())
        .is_some_and(|id| id != trigger_turn_id);
    let processing_differs = non_empty_trimmed(meta.processing_user_msg_id.as_deref())
        .is_some_and(|id| id != trigger_turn_id);
    let latest_differs_id = non_empty_trimmed(meta.latest_user_msg_id.as_deref())
        .filter(|&id| id != trigger_turn_id)
        .map(ToOwned::to_owned);
    let imported = if last_handled_differs || processing_differs {
        false
    } else {
        let dp = Arc::clone(data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            dp.read_session_meta_fields_map(&ws, &sid)
                .ok()
                .flatten()
                .and_then(|fields| {
                    fields
                        .get("externalHistory")
                        .and_then(|eh| eh.get("importedTurnCount"))
                        .and_then(Value::as_u64)
                })
                .unwrap_or(0)
                > 0
        })
        .await
        .unwrap_or(false)
    };
    CreateHistorySignal {
        strong_prior: last_handled_differs || processing_differs || imported,
        latest_differs_id,
    }
}

async fn is_only_local_pending_multi_request_or_queue(
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entries: &[Value],
    trigger_turn_id: &str,
    latest_differs_id: &str,
) -> bool {
    let trigger_pos = entries
        .iter()
        .position(|e| entry_id_str(e) == Some(trigger_turn_id));
    if let Some(pos) = trigger_pos
        && entries[pos + 1..]
            .iter()
            .any(|e| entry_id_str(e) == Some(latest_differs_id) && is_undispatched_user_status(e))
    {
        return true;
    }
    if trigger_pos.is_none()
        && entries
            .iter()
            .any(|e| entry_id_str(e) == Some(latest_differs_id) && is_undispatched_user_status(e))
    {
        return true;
    }
    let dp = Arc::clone(data_plane);
    let ws = workspace_id.clone();
    let sid = session_id.to_string();
    tokio::task::spawn_blocking(move || {
        dp.read_loro_session_control(&ws, &sid)
            .ok()
            .is_some_and(|ctrl| ctrl.queued_count > 0 || ctrl.has_queued_drafts)
    })
    .await
    .unwrap_or(false)
}

fn filter_create_entries(entries: &[Value], skip_future_id: Option<&str>) -> Vec<Value> {
    let Some(future_id) = skip_future_id else {
        return entries.to_vec();
    };
    entries
        .iter()
        .filter(|e| !(entry_id_str(e) == Some(future_id) && is_undispatched_user_status(e)))
        .cloned()
        .collect()
}

/// Wait on `history_sync_wake` up to `sync_timeout` until replayable prior history exists.
///
/// Uses `tokio::time::sleep` so simulated paused-time tests advance deterministically
/// without wall-clock sleeps, and returns `None` if history remains empty at the deadline.
#[allow(clippy::too_many_arguments)]
async fn wait_for_replayable_history(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    trigger_turn_id: &str,
    history_sync_tx: &watch::Sender<u64>,
    sync_timeout: Duration,
    turn_cancel: &CancellationToken,
    shutdown_token: &CancellationToken,
    future_latest_id: Option<&str>,
    short_circuit_on_local_future: bool,
) -> Result<Option<(AgentSwitchReplayResult, Vec<Value>)>, String> {
    let sync_ms = u64::try_from(sync_timeout.as_millis()).unwrap_or(u64::MAX);
    let deadline_ms = deps.clock.now_monotonic_ms().0.saturating_add(sync_ms);
    let mut sync_rx = history_sync_tx.subscribe();

    loop {
        // Mark current snapshot seen BEFORE reading history so concurrent updates stay level-triggered.
        sync_rx.borrow_and_update();
        let entries = read_replay_entries(data_plane, workspace_id, session_id, is_roost)
            .await
            .map_err(|e| format!("failed reading session history for resume fallback: {e}"))?;
        let filtered_entries = filter_create_entries(&entries, future_latest_id);
        let replay = build_bounded_replay(
            &filtered_entries,
            Some(session_id),
            Some(trigger_turn_id),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        if replay.messages_included > 0 && !replay.prompt_text.is_empty() {
            return Ok(Some((replay, entries)));
        }

        if short_circuit_on_local_future
            && let Some(latest_id) = future_latest_id
            && is_only_local_pending_multi_request_or_queue(
                data_plane,
                workspace_id,
                session_id,
                &entries,
                trigger_turn_id,
                latest_id,
            )
            .await
        {
            return Ok(None);
        }

        let remaining_ms = deadline_ms.saturating_sub(deps.clock.now_monotonic_ms().0);
        if sync_timeout.is_zero() || remaining_ms == 0 {
            return Ok(None);
        }

        tokio::select! {
            biased;
            _ = turn_cancel.cancelled() => {
                return Err("turn cancelled while waiting for session history sync".to_string());
            }
            _ = shutdown_token.cancelled() => {
                return Err("runner is shutting down while waiting for session history sync".to_string());
            }
            changed = sync_rx.changed() => {
                if changed.is_err() {
                    return Ok(None);
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(remaining_ms)) => {
                let final_entries = read_replay_entries(data_plane, workspace_id, session_id, is_roost)
                    .await
                    .map_err(|e| format!("failed reading session history for resume fallback: {e}"))?;
                let filtered_final = filter_create_entries(&final_entries, future_latest_id);
                let final_replay = build_bounded_replay(
                    &filtered_final,
                    Some(session_id),
                    Some(trigger_turn_id),
                    DEFAULT_AGENT_SWITCH_MAX_CHARS,
                    DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
                    DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
                );
                if final_replay.messages_included > 0 && !final_replay.prompt_text.is_empty() {
                    return Ok(Some((final_replay, final_entries)));
                }
                return Ok(None);
            }
        }
    }
}

/// Best-effort bounded history replay when launching an ID-less ACP session after earlier turns.
#[allow(clippy::too_many_arguments)]
async fn prepare_create_history_replay(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    meta: &LoroMetaSessionInfo,
    trigger_turn_id: &str,
    history_sync_tx: &watch::Sender<u64>,
    sync_timeout: Duration,
    turn_cancel: &CancellationToken,
    shutdown_token: &CancellationToken,
) -> Result<Option<ResumeHandoverPlan>, String> {
    let signal =
        inspect_create_history_signal(data_plane, workspace_id, session_id, meta, trigger_turn_id)
            .await;
    if !signal.expects_prior_history() {
        return Ok(None);
    }

    let waited = wait_for_replayable_history(
        deps,
        data_plane,
        workspace_id,
        session_id,
        is_roost,
        trigger_turn_id,
        history_sync_tx,
        sync_timeout,
        turn_cancel,
        shutdown_token,
        signal.latest_differs_id.as_deref(),
        !signal.strong_prior,
    )
    .await?;

    let Some((replay, _entries)) = waited else {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id,
            trigger_turn_id,
            "continuing ID-less session create without history replay; no replayable prior turns"
        );
        return Ok(None);
    };

    Ok(Some(ResumeHandoverPlan {
        replay_prompt_text: replay.prompt_text,
        notice_id: String::new(),
        notice_entry: Value::Null,
    }))
}

/// Spawn or strictly resume an ACP agent session, falling back with bounded history replay
/// only for resume-specific failures (`SessionNotFound`, `Unsupported(SessionResume)`, `-32001`,
/// `-32601`, or definitive `"Session not found"` `-32603`) and never creating a context-free
/// `session/new` when prior history has not synced.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn spawn_or_resume_acp_agent(
    req: WarmAgentSpawnRequest<'_>,
    data_plane: &Arc<dyn lody_ports::DataPlaneSyncPort>,
    sink: &LoroHistorySink,
    meta: &LoroMetaSessionInfo,
    trigger_turn_id: &str,
    now_iso: &str,
    switching_agent: bool,
    history_sync_timeout: Duration,
    degraded_retry_delay: Duration,
    turn_cancel: &CancellationToken,
) -> Result<PreparedResumeAgentOutcome, String> {
    if req.shutdown_token.is_cancelled() {
        return Err("runner is shutting down".to_string());
    }
    let session_id = req.identity.session_id.as_str();
    let mcp_mounts = build_session_mcp_mounts(
        req.mcp_endpoint,
        req.mcp_stdio_mount_builder,
        &req.deps.machine_id,
        req.workspace_id,
        &SessionId(session_id.to_owned()),
        req.cwd,
        req.external_mcp_mounts,
    );
    let resume_owned = non_empty_trimmed(req.resume_session_id).map(ToOwned::to_owned);

    let (is_roost, history_sync_tx) = {
        let guard = req.slot.lock();
        (guard.is_roost, guard.history_sync_tx.clone())
    };
    // A forked target's first agent opens with native `session/fork`, which carries the
    // parent context, so it never replays the copied history.
    let pending_fork = (!switching_agent && resume_owned.is_none())
        .then(|| {
            crate::session_fork::read_pending_acp_fork(
                data_plane.as_ref(),
                req.workspace_id,
                session_id,
            )
        })
        .flatten();
    let replay_failed_fork = pending_fork.is_some()
        && crate::session_fork::pending_fork_replays_on_failure(
            data_plane.as_ref(),
            req.workspace_id,
            session_id,
        );
    let create_replay_plan = if !switching_agent && resume_owned.is_none() && pending_fork.is_none()
    {
        prepare_create_history_replay(
            req.deps,
            data_plane,
            req.workspace_id,
            session_id,
            is_roost,
            meta,
            trigger_turn_id,
            &history_sync_tx,
            history_sync_timeout,
            turn_cancel,
            req.shutdown_token,
        )
        .await?
    } else {
        None
    };

    let session_config = {
        let resolver = crate::project_group::additional_directories_resolver(
            req.deps,
            &sink.data_plane,
            req.workspace_id,
            session_id,
            req.cwd,
        );
        match (req.session_config.clone(), resolver) {
            (Some(mut cfg), Some(resolver)) => {
                cfg.resolve_additional_directories = Some(resolver);
                Some(cfg)
            }
            (None, Some(resolver)) => Some(lody_ports::AcpSessionStartupConfig {
                resolve_additional_directories: Some(resolver),
                ..Default::default()
            }),
            (cfg, None) => cfg,
        }
    };

    let make_port_channel = || {
        let (ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
        let active_generation = Arc::new(AtomicU64::new(req.generation.0));
        let acp_sink = PersistentAcpSink::new(ev_tx, Arc::clone(&active_generation))
            as Arc<dyn lody_ports::AcpEventSink>;
        (active_generation, ev_rx, acp_sink)
    };
    let launch_port = |resume_id: Option<String>, strict_resume: bool, retry_transient: bool| {
        let deps = Arc::clone(req.deps);
        let cfg = req.cfg.clone();
        let managed_profile = req.managed_profile.cloned();
        let cwd = req.cwd.to_path_buf();
        let mcp_mounts = mcp_mounts.clone();
        let session_config = session_config.clone();
        let gitlab_config_entries = req.gitlab_config_entries.to_vec();
        let git_identity_patch = req.git_identity_patch.clone();
        let github_cred_launch = req.github_cred_launch.cloned();
        let identity = req.identity;
        let (active_generation, ev_rx, acp_sink) = make_port_channel();
        async move {
            let port = if retry_transient {
                crate::turn_robustness::retry_transient_start(
                    turn_cancel,
                    req.shutdown_token,
                    || {
                        launch_loro_acp_session_port_with_policy(
                            Arc::clone(&deps),
                            cfg.clone(),
                            managed_profile.clone(),
                            cwd.clone(),
                            mcp_mounts.clone(),
                            resume_id.clone(),
                            session_config.clone(),
                            Arc::clone(&acp_sink),
                            strict_resume,
                            gitlab_config_entries.clone(),
                            git_identity_patch.clone(),
                            github_cred_launch.clone(),
                            identity.clone(),
                        )
                    },
                )
                .await?
            } else {
                launch_loro_acp_session_port_with_policy(
                    deps,
                    cfg,
                    managed_profile,
                    cwd,
                    mcp_mounts,
                    resume_id,
                    session_config,
                    acp_sink,
                    strict_resume,
                    gitlab_config_entries,
                    git_identity_patch,
                    github_cred_launch,
                    identity.clone(),
                )
                .await?
            };
            Ok::<_, PortError>(LaunchedAcpPort {
                port,
                active_generation,
                ev_rx,
            })
        }
    };

    let is_pending_fork = pending_fork.is_some();
    let strict_resume = !switching_agent && resume_owned.is_some();
    let first_attempt = match pending_fork {
        Some(fork) => {
            let (active_generation, ev_rx, acp_sink) = make_port_channel();
            crate::session_fork::launch_pending_fork_port(
                Arc::clone(req.deps),
                req.cfg.clone(),
                req.managed_profile.cloned(),
                req.cwd.to_path_buf(),
                mcp_mounts.clone(),
                fork,
                session_config.clone(),
                acp_sink,
                req.gitlab_config_entries.to_vec(),
                req.git_identity_patch.clone(),
                req.github_cred_launch.cloned(),
                req.identity.clone(),
            )
            .await
            .map(|port| LaunchedAcpPort {
                port,
                active_generation,
                ev_rx,
            })
        }
        None => launch_port(resume_owned.clone(), strict_resume, true).await,
    };

    match first_attempt {
        Ok(first_launched) => {
            let first_health = evaluate_port_health(
                &req,
                data_plane,
                first_launched.port.observed_capabilities(),
            );
            let evaluated = match first_health {
                AcpStartupHealth::Degraded(first_reason) if !is_pending_fork => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %req.workspace_id.0,
                        session_id,
                        reason = first_reason.as_str(),
                        "ACP startup returned degraded capabilities; retiring attempt 1 and retrying once"
                    );
                    match recover_degraded_acp_port(
                        first_launched,
                        first_reason,
                        degraded_retry_delay,
                        turn_cancel,
                        req.shutdown_token,
                        |obs| evaluate_port_health(&req, data_plane, obs),
                        || launch_port(resume_owned.clone(), strict_resume, true),
                    )
                    .await
                    {
                        Ok(evaluated) => evaluated,
                        Err(err) => {
                            record_auth_failure_if_needed(sink, trigger_turn_id, &err).await;
                            return Err(err.message().to_string());
                        }
                    }
                }
                health => {
                    if let AcpStartupHealth::Degraded(reason) = &health {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %req.workspace_id.0,
                            session_id,
                            reason = reason.as_str(),
                            "ACP fork startup returned degraded capabilities; quarantining warm agent without retry"
                        );
                    }
                    EvaluatedAcpPort {
                        launched: first_launched,
                        health,
                    }
                }
            };
            let handle = install_warm_acp_port(
                &req,
                evaluated.launched.port,
                evaluated.launched.active_generation,
                evaluated.launched.ev_rx,
                evaluated.health.reuse_policy(),
            )
            .await?;
            Ok(PreparedResumeAgentOutcome {
                handle,
                resume_handover: create_replay_plan,
                startup_health: evaluated.health,
            })
        }
        Err(err)
            if (!switching_agent
                && resume_owned.is_some()
                && is_resumable_session_fallback_error(&err))
                || (replay_failed_fork && !is_auth_failure(&err)) =>
        {
            let assistant_id = format!("assistant-{trigger_turn_id}");

            let waited = wait_for_replayable_history(
                req.deps,
                data_plane,
                req.workspace_id,
                session_id,
                is_roost,
                trigger_turn_id,
                &history_sync_tx,
                history_sync_timeout,
                turn_cancel,
                req.shutdown_token,
                None,
                false,
            )
            .await;

            let (replay, entries) = match waited {
                Ok(Some(pair)) => pair,
                Ok(None) => {
                    sink.record_chat_failed_notice(
                        trigger_turn_id,
                        &assistant_id,
                        &format!("session-restore-failed-{trigger_turn_id}"),
                        "session_restore_failed",
                        CONTEXT_FREE_RESTORE_MESSAGE,
                        None,
                    )
                    .await;
                    return Err(CONTEXT_FREE_RESTORE_MESSAGE.to_string());
                }
                Err(wait_err) => {
                    return Err(wait_err);
                }
            };

            let fresh = launch_port(None, false, false)
                .await
                .map_err(|fallback_err| fallback_err.message().to_string())?;
            let startup_health =
                evaluate_port_health(&req, data_plane, fresh.port.observed_capabilities());
            if let AcpStartupHealth::Degraded(reason) = &startup_health {
                lody_telemetry::tracing::warn!(
                    workspace_id = %req.workspace_id.0,
                    session_id,
                    reason = reason.as_str(),
                    "ACP fallback startup returned degraded capabilities; quarantining warm agent without retry"
                );
            }
            let handle = install_warm_acp_port(
                &req,
                fresh.port,
                fresh.active_generation,
                fresh.ev_rx,
                startup_health.reuse_policy(),
            )
            .await?;
            let notice_id = format!("resume-history:{trigger_turn_id}");
            let notice_entry = build_resume_notice_entry(trigger_turn_id, now_iso, &replay);
            let already_has_notice = has_recent_resume_notice(&entries, trigger_turn_id);
            let plan = ResumeHandoverPlan {
                replay_prompt_text: replay.prompt_text,
                notice_id: if already_has_notice {
                    String::new()
                } else {
                    notice_id
                },
                notice_entry,
            };
            Ok(PreparedResumeAgentOutcome {
                handle,
                resume_handover: Some(plan),
                startup_health,
            })
        }
        Err(err) => {
            record_auth_failure_if_needed(sink, trigger_turn_id, &err).await;
            Err(err.message().to_string())
        }
    }
}

pub(crate) struct PrepareAgentSpawnArgs {
    pub deps: Arc<DaemonDependencies>,
    pub data_plane: Arc<dyn lody_ports::DataPlaneSyncPort>,
    pub mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    pub mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    pub warm_agent_seq: Arc<AtomicU64>,
    pub shutdown_token: CancellationToken,
    pub history_sync_timeout: Duration,
    pub degraded_retry_delay: Duration,
    pub workspace_id: WorkspaceId,
    pub identity: lody_env::AgentSessionIdentity,
    pub cfg: lody_ports::AgentConfigRecord,
    pub managed_profile: Option<crate::managed_profile::ResolvedManagedProfile>,
    pub meta: LoroMetaSessionInfo,
    pub turn_id: String,
    pub switching_agent: bool,
    pub cwd: PathBuf,
    pub fingerprint: String,
    pub external_mcp_mounts: Vec<McpServerMount>,
    pub mcp_relay_leases: Vec<Arc<dyn std::any::Any + Send + Sync>>,
    pub mcp_selection_digest: String,
    pub gitlab_config_entries: Vec<(String, String)>,
    pub git_identity_patch: crate::git_identity::GitIdentityEnvPatch,
    pub github_cred_launch: Option<crate::gh_shim::GithubSessionEnvLaunch>,
    pub session_config: Option<lody_ports::AcpSessionStartupConfig>,
    pub generation: Generation,
    pub slot: Arc<Mutex<SessionSlot>>,
    pub sink: LoroHistorySink,
    pub push_sink: Option<Arc<dyn DataPlanePushSink>>,
}

/// Spawn or strictly resume the turn's ACP process while honouring turn/runner cancellation.
/// Returns `None` when cancelled before completion so the caller exits early.
pub(crate) async fn run_cancellable_prepare_agent_spawn(
    args: PrepareAgentSpawnArgs,
) -> Option<Result<PreparedResumeAgentOutcome, String>> {
    let turn_cancel = args.slot.lock().turn_cancel.clone();
    let shutdown_token = args.shutdown_token.clone();
    let now_iso = args.deps.clock.now_iso_utc();
    let resume_owned = (!args.switching_agent)
        .then(|| args.meta.acp_session_id.clone())
        .flatten();
    let turn_cancel_child = turn_cancel.clone();

    let log_ws = args.workspace_id.0.clone();
    let log_sid = args.identity.session_id.clone();
    let log_tid = args.turn_id.clone();
    let log_gen = args.generation.0;
    let mut spawn_task =
        lody_task_scope::spawn_tracked_named("runtime.acp_spawn_or_resume", async move {
            let spawn_res = spawn_or_resume_acp_agent(
                WarmAgentSpawnRequest {
                    deps: &args.deps,
                    mcp_endpoint: &args.mcp_endpoint,
                    mcp_stdio_mount_builder: args.mcp_stdio_mount_builder.as_ref(),
                    warm_agent_seq: &args.warm_agent_seq,
                    shutdown_token: &args.shutdown_token,
                    workspace_id: &args.workspace_id,
                    identity: &args.identity,
                    cfg: &args.cfg,
                    managed_profile: args.managed_profile.as_ref(),
                    cwd: &args.cwd,
                    fingerprint: &args.fingerprint,
                    external_mcp_mounts: &args.external_mcp_mounts,
                    mcp_relay_leases: args.mcp_relay_leases,
                    mcp_selection_digest: &args.mcp_selection_digest,
                    gitlab_config_entries: &args.gitlab_config_entries,
                    git_identity_patch: &args.git_identity_patch,
                    github_cred_launch: args.github_cred_launch.as_ref(),
                    credential_owner_user_id: args
                        .github_cred_launch
                        .as_ref()
                        .and_then(|g| g.bound_owner_user_id.as_deref()),
                    resume_session_id: resume_owned.as_deref(),
                    session_config: args.session_config.clone(),
                    generation: args.generation,
                    slot: &args.slot,
                },
                &args.data_plane,
                &args.sink,
                &args.meta,
                &args.turn_id,
                &now_iso,
                args.switching_agent,
                args.history_sync_timeout,
                args.degraded_retry_delay,
                &turn_cancel_child,
            )
            .await;
            if let Ok(ref outcome) = spawn_res
                && let Some(observed) = outcome.startup_health.publishable_capabilities().cloned()
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %args.workspace_id.0,
                    session_id = %args.identity.session_id,
                    turn_id = %args.turn_id,
                    generation = args.generation.0,
                    step = "write_live_acp_capabilities_start",
                    "turn_dispatch_step"
                );
                let write_deps = Arc::clone(&args.deps);
                let write_dp = Arc::clone(&args.data_plane);
                let write_ws = args.workspace_id.clone();
                let write_cfg = args.cfg.clone();
                let updated = tokio::task::spawn_blocking(move || {
                    crate::acp_helpers::write_live_acp_capabilities_if_missing(
                        &write_deps,
                        write_dp.as_ref(),
                        &write_ws,
                        &write_cfg,
                        observed,
                    )
                })
                .await
                .unwrap_or(false);
                if updated && let Some(push_sink) = args.push_sink {
                    push_sink.notify_room_updated(
                        &args.workspace_id.0,
                        DataPlaneRoom::FlockDoc {
                            flock_doc_id: format!(
                                "{}:mf:{}",
                                args.workspace_id.0, args.deps.machine_id.0
                            ),
                        },
                    );
                }
                lody_telemetry::tracing::debug!(
                    workspace_id = %args.workspace_id.0,
                    session_id = %args.identity.session_id,
                    turn_id = %args.turn_id,
                    generation = args.generation.0,
                    updated,
                    step = "write_live_acp_capabilities_done",
                    "turn_dispatch_step"
                );
            }
            spawn_res
        });

    tokio::select! {
        biased;
        _ = turn_cancel.cancelled() => {
            lody_telemetry::tracing::warn!(
                workspace_id = %log_ws,
                session_id = %log_sid,
                turn_id = %log_tid,
                generation = log_gen,
                step = "prepare_agent_select_turn_cancel",
                "turn_dispatch_step"
            );
            None
        }
        _ = shutdown_token.cancelled() => {
            lody_telemetry::tracing::warn!(
                workspace_id = %log_ws,
                session_id = %log_sid,
                turn_id = %log_tid,
                generation = log_gen,
                step = "prepare_agent_select_shutdown",
                "turn_dispatch_step"
            );
            None
        }
        res = &mut spawn_task => {
            Some(match res {
                Ok(inner) => inner,
                Err(err) => Err(err.to_string()),
            })
        }
    }
}

/// Commit the `resume_from_external_chat_history` system notice idempotently after new ACP meta commits.
pub(crate) async fn commit_resume_handover_notice(
    sink: &LoroHistorySink,
    trigger_turn_id: &str,
    handover: Option<&ResumeHandoverPlan>,
) {
    let Some(plan) = handover else {
        return;
    };
    if plan.notice_id.is_empty() {
        return;
    }
    sink.upsert_system_notice_checked(
        plan.notice_id.clone(),
        plan.notice_entry.clone(),
        Some(trigger_turn_id.to_string()),
    )
    .await;
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[test]
    fn fallback_classifier_accepts_only_missing_or_unsupported_resume() {
        let not_found = PortError::new(lody_ports::PortErrorKind::NotFound, "missing")
            .with_acp_failure(AcpFailure::SessionNotFound {
                session_id: "s1".to_string(),
                detail: "missing".to_string(),
            });
        assert!(is_resumable_session_fallback_error(&not_found));

        let unsupported =
            PortError::new(lody_ports::PortErrorKind::CapabilityUnavailable, "no load")
                .with_acp_failure(AcpFailure::Unsupported(AcpOp::SessionResume));
        assert!(is_resumable_session_fallback_error(&unsupported));

        let method_missing = PortError::new(lody_ports::PortErrorKind::Internal, "-32601")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/resume".to_string(),
                code: -32601,
                message: "Method not found".to_string(),
                data: None,
            });
        assert!(is_resumable_session_fallback_error(&method_missing));

        let auth_required = PortError::new(lody_ports::PortErrorKind::Unauthorized, "-32000")
            .with_acp_failure(AcpFailure::AuthRequired {
                method_hint: None,
                detail: "Authentication Required".to_string(),
            });
        assert!(!is_resumable_session_fallback_error(&auth_required));

        let auth_code = PortError::new(lody_ports::PortErrorKind::Internal, "-32000")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/resume".to_string(),
                code: -32000,
                message: "unauthorized".to_string(),
                data: None,
            });
        assert!(!is_resumable_session_fallback_error(&auth_code));

        let internal_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "transient error".to_string(),
                data: None,
            });
        assert!(!is_resumable_session_fallback_error(&internal_32603));

        let oauth_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "Internal error".to_string(),
                data: Some(json!({ "details": "OAuth session expired" })),
            });
        assert!(!is_resumable_session_fallback_error(&oauth_32603));

        let corrupt_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "Internal error".to_string(),
                data: Some(json!({ "details": "Session artifact is corrupt" })),
            });
        assert!(!is_resumable_session_fallback_error(&corrupt_32603));

        let non_boundary_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "mysession not found_x".to_string(),
                data: None,
            });
        assert!(!is_resumable_session_fallback_error(&non_boundary_32603));

        let missing_msg_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "Session not found".to_string(),
                data: None,
            });
        assert!(is_resumable_session_fallback_error(&missing_msg_32603));

        let missing_details_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/resume".to_string(),
                code: -32603,
                message: "Internal error".to_string(),
                data: Some(json!({ "details": "Session not found: acp-old" })),
            });
        assert!(is_resumable_session_fallback_error(&missing_details_32603));

        let auth_plus_missing_32603 = PortError::new(lody_ports::PortErrorKind::Internal, "-32603")
            .with_acp_failure(AcpFailure::AgentRpc {
                method: "session/load".to_string(),
                code: -32603,
                message: "Session not found".to_string(),
                data: Some(json!({ "details": "OAuth session expired" })),
            });
        assert!(!is_resumable_session_fallback_error(
            &auth_plus_missing_32603
        ));

        let load = "session/load";
        let resume = "session/resume";
        let missing = "Session not found: acp-old";
        let expired = "OAuth session expired";
        for (method, message, details, expected) in [
            (resume, missing, None, true),
            (load, "Resource not found", Some(missing), true),
            (load, "Resource not found: /missing/file", None, false),
            (resume, "Session not found", Some(expired), false),
        ] {
            let rpc = AcpFailure::AgentRpc {
                method: method.into(),
                code: -32002,
                message: message.into(),
                data: details.map(|s| json!({"details":s})),
            };
            assert_eq!(is_resumable_session_fallback_error(&rpc.into()), expected);
        }
    }

    #[test]
    fn has_recent_resume_notice_targets_trigger_turn_even_with_trailing_queued_turns() {
        let entries = vec![
            json!({ "id": "t1", "role": "user", "items": [{ "type": "text", "text": "u1" }] }),
            json!({ "id": "assistant-t1", "role": "assistant", "items": [{ "type": "text", "text": "a1" }] }),
            json!({
                "id": "system-notice-ts-uuid",
                "role": "system",
                "items": [{ "type": "system_notice", "name": "resume_from_external_chat_history" }]
            }),
            json!({ "id": "t2", "role": "user", "items": [{ "type": "text", "text": "u2" }] }),
            json!({ "id": "t3", "role": "user", "status": "queued", "items": [{ "type": "text", "text": "u3" }] }),
        ];
        assert!(has_recent_resume_notice(&entries, "t2"));
        assert!(!has_recent_resume_notice(&entries, "t3"));
    }

    #[test]
    fn resume_replay_excludes_current_turn_thoughts_and_stale_inflight_tools() {
        use crate::agent_switch_handover::build_bounded_replay;

        let entries = vec![
            json!({
                "id": "t1",
                "role": "user",
                "items": [{ "type": "text", "text": "question one" }]
            }),
            json!({
                "id": "assistant-t1",
                "role": "assistant",
                "items": [
                    { "type": "thought", "text": "hidden reasoning must not leak" },
                    { "type": "text", "text": "answer one" },
                    {
                        "type": "tool_call",
                        "toolName": "bash",
                        "kind": "edit",
                        "status": "completed",
                        "locations": [{ "path": "src/a.rs" }],
                        "rawInput": { "cmd": "rm -rf" },
                        "rawOutput": { "stdout": "RAW_TOOL_STDOUT" }
                    },
                    {
                        "type": "tool_call",
                        "toolName": "stale_perm_tool",
                        "kind": "other",
                        "status": "waiting_permission",
                        "permissionRequest": { "requestId": "perm-stale" }
                    }
                ]
            }),
            json!({
                "id": "t2",
                "role": "user",
                "items": [{ "type": "text", "text": "current prompt turn 2" }]
            }),
        ];

        let replay = build_bounded_replay(
            &entries,
            Some("s-resume"),
            Some("t2"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(replay.messages_included, 2);
        assert!(replay.prompt_text.contains("question one"));
        assert!(replay.prompt_text.contains("answer one"));
        assert!(replay.prompt_text.contains("[Tool: bash]"));
        assert!(!replay.prompt_text.contains("hidden reasoning"));
        assert!(!replay.prompt_text.contains("RAW_TOOL_STDOUT"));
        assert!(!replay.prompt_text.contains("stale_perm_tool"));
        assert!(!replay.prompt_text.contains("perm-stale"));
        assert!(!replay.prompt_text.contains("current prompt turn 2"));

        let notice = build_resume_notice_entry("t2", "2026-01-01T00:00:00Z", &replay);
        assert_eq!(notice["id"], "resume-history:t2");
        assert_eq!(
            notice["items"][0]["name"],
            "resume_from_external_chat_history"
        );
        assert_eq!(notice["items"][0]["meta"]["thinkingOmitted"], true);
        assert_eq!(notice["items"][0]["meta"]["terminalOmitted"], true);
    }

    #[test]
    fn create_and_replay_filters_skip_undispatched_future_and_queued_turns() {
        let multi_request = vec![
            json!({
                "id": "u1",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "first prompt" }]
            }),
            json!({
                "id": "u2",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "second queued-like prompt" }]
            }),
            json!({
                "id": "q3",
                "role": "user",
                "status": "queued",
                "items": [{ "type": "text", "text": "queued draft three" }]
            }),
        ];
        let replay_u1 = crate::agent_switch_handover::build_bounded_replay(
            &multi_request,
            Some("s-multi"),
            Some("u1"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(replay_u1.messages_included, 0);
        assert!(replay_u1.prompt_text.is_empty());

        let with_prior_failed = vec![
            json!({
                "id": "u0",
                "role": "user",
                "status": "failed",
                "items": [{ "type": "text", "text": "prior rejected turn" }]
            }),
            json!({
                "id": "u0-fail-notice",
                "role": "system",
                "items": [{
                    "type": "system_notice",
                    "name": "chat_failed",
                    "meta": { "reason": "turn_pre_prompt_failed", "message": "secret cfg-missing" }
                }]
            }),
            json!({
                "id": "u1",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "current valid turn" }]
            }),
            json!({
                "id": "u2",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "future multi request" }]
            }),
        ];
        let filtered = filter_create_entries(&with_prior_failed, Some("u2"));
        let replay_u1_after_fail = crate::agent_switch_handover::build_bounded_replay(
            &filtered,
            Some("s-multi"),
            Some("u1"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(replay_u1_after_fail.messages_included, 1);
        assert!(
            replay_u1_after_fail
                .prompt_text
                .contains("[User]\nprior rejected turn")
        );
        assert!(
            !replay_u1_after_fail
                .prompt_text
                .contains("current valid turn")
        );
        assert!(
            !replay_u1_after_fail
                .prompt_text
                .contains("future multi request")
        );
        assert!(!replay_u1_after_fail.prompt_text.contains("cfg-missing"));
    }

    #[test]
    fn resume_replay_stops_at_current_turn_and_never_includes_trailing_entries() {
        let rows = vec![
            json!({
                "id": "t1",
                "role": "user",
                "status": "handled",
                "items": [{ "type": "text", "text": "prior question t1" }]
            }),
            json!({
                "id": "assistant-t1",
                "role": "assistant",
                "finished": true,
                "items": [{ "type": "text", "text": "prior answer t1" }]
            }),
            json!({
                "id": "t2",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "current prompt t2" }]
            }),
            json!({
                "id": "t3",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "trailing input t3 must not leak" }]
            }),
        ];

        let replay = crate::agent_switch_handover::build_bounded_replay(
            &rows,
            Some("s-stop"),
            Some("t2"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(replay.messages_included, 2);
        assert!(replay.prompt_text.contains("prior question t1"));
        assert!(replay.prompt_text.contains("prior answer t1"));
        assert!(!replay.prompt_text.contains("current prompt t2"));
        assert!(!replay.prompt_text.contains("trailing input t3"));

        let empty_before_t2 = vec![
            json!({
                "id": "t2",
                "role": "user",
                "status": "pending",
                "items": [{ "type": "text", "text": "current prompt t2" }]
            }),
            json!({
                "id": "t3",
                "role": "user",
                "status": "handled",
                "items": [{ "type": "text", "text": "trailing entry with text" }]
            }),
        ];
        let empty_replay = crate::agent_switch_handover::build_bounded_replay(
            &empty_before_t2,
            Some("s-empty-before"),
            Some("t2"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(empty_replay.messages_included, 0);
        assert!(empty_replay.prompt_text.is_empty());

        let with_leading_assistant_stub = vec![
            json!({
                "id": "assistant-t2",
                "role": "assistant",
                "items": []
            }),
            rows[0].clone(),
            rows[1].clone(),
            rows[2].clone(),
            rows[3].clone(),
        ];
        let stub_replay = crate::agent_switch_handover::build_bounded_replay(
            &with_leading_assistant_stub,
            Some("s-stub"),
            Some("t2"),
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        assert_eq!(stub_replay.messages_included, 2);
        assert!(stub_replay.prompt_text.contains("prior question t1"));
        assert!(stub_replay.prompt_text.contains("prior answer t1"));
        assert!(!stub_replay.prompt_text.contains("current prompt t2"));
        assert!(!stub_replay.prompt_text.contains("trailing input t3"));
    }

    struct StubObservedPort {
        id: &'static str,
        events: Arc<Mutex<Vec<String>>>,
        terminate_err: Option<&'static str>,
        terminated: Option<CancellationToken>,
    }

    impl lody_ports::AcpSessionPort for StubObservedPort {
        fn acp_session_id(&self) -> &str {
            self.id
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<lody_ports::SteerVerdict> {
            Ok(lody_ports::SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            self.events.lock().push(format!("terminate-{}", self.id));
            if let Some(token) = &self.terminated {
                token.cancel();
            }
            if let Some(msg) = self.terminate_err {
                return Err(PortError::new(lody_ports::PortErrorKind::Internal, msg));
            }
            Ok(())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn recover_degraded_acp_port_skips_spawn_when_terminate_fails_or_cancelled() {
        let make_launched = |port: Arc<dyn lody_ports::AcpSessionPort>| {
            let (_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
            super::LaunchedAcpPort {
                port,
                active_generation: Arc::new(AtomicU64::new(1)),
                ev_rx,
            }
        };

        // Failed terminate must keep attempt 1 quarantined without spawning an overlapping replacement.
        let failing_port = Arc::new(StubObservedPort {
            id: "p1",
            events: Arc::new(Mutex::new(Vec::new())),
            terminate_err: Some("kill failed"),
            terminated: None,
        }) as Arc<dyn lody_ports::AcpSessionPort>;
        let spawned = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let spawned_cb = Arc::clone(&spawned);
        let kept = super::recover_degraded_acp_port(
            make_launched(failing_port),
            DegradedAcpStartupReason::EmptyModelSelectOption,
            Duration::from_millis(1_500),
            &CancellationToken::new(),
            &CancellationToken::new(),
            super::AcpStartupHealth::Healthy,
            move || {
                spawned_cb.store(true, std::sync::atomic::Ordering::SeqCst);
                async { unreachable!("must not spawn overlapping replacement") }
            },
        )
        .await
        .expect("kept quarantined port");
        assert_eq!(kept.launched.port.acp_session_id(), "p1");
        assert_eq!(
            kept.health.reuse_policy(),
            WarmAgentReusePolicy::RetireAfterTurn
        );
        assert!(!spawned.load(std::sync::atomic::Ordering::SeqCst));

        // Cancel after attempt 1 terminates must abort before spawning attempt 2.
        let events_cancel = Arc::new(Mutex::new(Vec::new()));
        let terminated = CancellationToken::new();
        let cancel_port = Arc::new(StubObservedPort {
            id: "p1",
            events: Arc::clone(&events_cancel),
            terminate_err: None,
            terminated: Some(terminated.clone()),
        }) as Arc<dyn lody_ports::AcpSessionPort>;
        let turn_cancel = CancellationToken::new();
        let cancel_trigger = turn_cancel.clone();
        let spawned_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let spawned_cancel_cb = Arc::clone(&spawned_cancel);
        let task = tokio::spawn(async move {
            super::recover_degraded_acp_port(
                make_launched(cancel_port),
                DegradedAcpStartupReason::EmptyModelSelectOption,
                Duration::from_millis(1_500),
                &turn_cancel,
                &CancellationToken::new(),
                super::AcpStartupHealth::Healthy,
                move || {
                    spawned_cancel_cb.store(true, std::sync::atomic::Ordering::SeqCst);
                    async { unreachable!("must not spawn after cancel") }
                },
            )
            .await
        });
        terminated.cancelled().await;
        cancel_trigger.cancel();
        let res = task.await.expect("join");
        assert!(res.is_err());
        assert_eq!(*events_cancel.lock(), vec!["terminate-p1"]);
        assert!(!spawned_cancel.load(std::sync::atomic::Ordering::SeqCst));
    }
}
