//! ACP restart continuity, strict-resume fallback, and `resume_from_external_chat_history` notices.
//!
//! Aligns with TS `session-execution-service.ts` (`restoreAttempt` / `waitForReplayableHistory`)
//! and reuses `agent_switch_handover::build_agent_switch_replay` while keeping resume notices and
//! failure semantics distinct from mid-session agent switches (`agent_switched`):
//! - Only `SessionNotFound` (`-32001`), `Unsupported(SessionResume)`, and `-32601` permit
//!   falling back from resume/load to a fresh ACP session.
//! - `-32000` (AuthRequired / authorization failures) and `-32603` (transient/internal errors)
//!   never fall back to `session/new`.
//! - Prior history is checked and waited on BEFORE spawning `session/new`; if no replayable
//!   conversation arrives before the sync timeout, context-free recovery is refused and
//!   `meta.acpSessionId` stays intact.

use crate::DaemonDependencies;
use crate::McpStdioMountBuilder;
use crate::agent_switch_handover::{
    AgentSwitchReplayResult, DEFAULT_AGENT_SWITCH_MAX_CHARS,
    DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES, DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
    build_bounded_replay, non_empty_trimmed,
};
use crate::kernel_action_exec::{
    PersistentAcpSink, SessionSlot, WarmAgentSpawnRequest, install_warm_acp_port,
    launch_loro_acp_session_port_with_policy,
};
use crate::mcp_mounts::build_session_mcp_mounts;
use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{Generation, WarmAgentHandle};
use lody_ports::{
    AcpFailure, AcpOp, LoroMetaSessionInfo, McpServerMount, PortError, PortResult, SessionId,
    WorkspaceId,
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

pub(crate) struct PreparedResumeAgentOutcome {
    pub handle: WarmAgentHandle,
    pub resume_handover: Option<ResumeHandoverPlan>,
}

/// True only for ACP resume/load failures that permit bounded history replay fallback.
///
/// Auth failures (`-32000` / `AuthRequired`) and internal/transient errors (`-32603`,
/// timeouts, process crashes, transport errors) MUST NEVER fall back to `session/new`.
pub(crate) fn is_resumable_session_fallback_error(err: &PortError) -> bool {
    matches!(
        err.acp_failure(),
        Some(
            AcpFailure::SessionNotFound { .. }
                | AcpFailure::Unsupported(AcpOp::SessionResume)
                | AcpFailure::AgentRpc {
                    code: -32001 | -32601,
                    ..
                }
        )
    )
}

/// Check whether the entry immediately preceding the latest user turn is already a
/// `resume_from_external_chat_history` notice (or `notice_id` already exists).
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

    let Some(last_user_idx) = entries
        .iter()
        .rposition(|e| e.get("role").and_then(Value::as_str) == Some("user"))
    else {
        return false;
    };
    if last_user_idx == 0 {
        return false;
    }
    let prev = &entries[last_user_idx - 1];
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
    tokio::task::spawn_blocking(move || {
        if is_roost {
            dp.roost_read_raw_entries(&ws, &sid)
        } else {
            dp.read_loro_session_history_entries(&ws, &sid)
        }
    })
    .await
    .map_err(|e| PortError::new(lody_ports::PortErrorKind::Internal, format!("{e}")))?
}

/// Wait on `history_sync_wake` up to `sync_timeout` until replayable prior history exists.
///
/// Uses `tokio::time::sleep_until` so simulated paused-time tests advance deterministically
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
        let replay = build_bounded_replay(
            &entries,
            Some(session_id),
            Some(trigger_turn_id),
            false,
            DEFAULT_AGENT_SWITCH_MAX_CHARS,
            DEFAULT_AGENT_SWITCH_MAX_SOURCE_MESSAGES,
            DEFAULT_AGENT_SWITCH_TOOL_EVIDENCE_MAX_CHARS,
        );
        if replay.messages_included > 0 && !replay.prompt_text.is_empty() {
            return Ok(Some((replay, entries)));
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
                let final_replay = build_bounded_replay(
                    &final_entries,
                    Some(session_id),
                    Some(trigger_turn_id),
                    false,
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

/// Spawn or strictly resume an ACP agent session, falling back with bounded history replay
/// only for resume-specific failures (`SessionNotFound`, `Unsupported(SessionResume)`, `-32001`,
/// `-32601`) and never creating a context-free `session/new` when prior history has not synced.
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
    turn_cancel: &CancellationToken,
) -> Result<PreparedResumeAgentOutcome, String> {
    if req.shutdown_token.is_cancelled() {
        return Err("runner is shutting down".to_string());
    }
    let mcp_mounts = build_session_mcp_mounts(
        req.mcp_endpoint,
        req.mcp_stdio_mount_builder,
        &req.deps.machine_id,
        req.workspace_id,
        &SessionId(req.session_id.to_owned()),
        req.cwd,
        req.external_mcp_mounts,
    );
    let resume_owned = non_empty_trimmed(req.resume_session_id).map(ToOwned::to_owned);
    let (ev_tx, ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let active_generation = Arc::new(AtomicU64Fallback::new(req.generation.0));
    let acp_sink = PersistentAcpSink::new(ev_tx, active_generation.inner())
        as Arc<dyn lody_ports::AcpEventSink>;

    let first_attempt = launch_loro_acp_session_port_with_policy(
        Arc::clone(req.deps),
        req.cfg.clone(),
        req.cwd.to_path_buf(),
        mcp_mounts.clone(),
        resume_owned.clone(),
        acp_sink,
        !switching_agent && resume_owned.is_some(),
    )
    .await;

    match first_attempt {
        Ok(port) => {
            let handle =
                install_warm_acp_port(&req, port, active_generation.inner(), ev_rx).await?;
            Ok(PreparedResumeAgentOutcome {
                handle,
                resume_handover: None,
            })
        }
        Err(err)
            if !switching_agent
                && resume_owned.is_some()
                && is_resumable_session_fallback_error(&err) =>
        {
            let (is_roost, history_sync_tx) = {
                let guard = req.slot.lock();
                (guard.is_roost, guard.history_sync_tx.clone())
            };
            let _prior_sid = meta.acp_session_id.as_deref().unwrap_or("");
            let assistant_id = format!("assistant-{trigger_turn_id}");

            let waited = wait_for_replayable_history(
                req.deps,
                data_plane,
                req.workspace_id,
                req.session_id,
                is_roost,
                trigger_turn_id,
                &history_sync_tx,
                history_sync_timeout,
                turn_cancel,
                req.shutdown_token,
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
                    )
                    .await;
                    return Err(CONTEXT_FREE_RESTORE_MESSAGE.to_string());
                }
                Err(wait_err) => {
                    return Err(wait_err);
                }
            };

            let (fresh_tx, fresh_rx) = tokio::sync::mpsc::unbounded_channel();
            let fresh_generation = Arc::new(std::sync::atomic::AtomicU64::new(req.generation.0));
            let fresh_sink = PersistentAcpSink::new(fresh_tx, Arc::clone(&fresh_generation))
                as Arc<dyn lody_ports::AcpEventSink>;

            let fresh_port = launch_loro_acp_session_port_with_policy(
                Arc::clone(req.deps),
                req.cfg.clone(),
                req.cwd.to_path_buf(),
                mcp_mounts,
                None,
                fresh_sink,
                false,
            )
            .await
            .map_err(|fallback_err| fallback_err.message().to_string())?;

            let handle =
                install_warm_acp_port(&req, fresh_port, fresh_generation, fresh_rx).await?;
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
            })
        }
        Err(err) => {
            if matches!(err.acp_failure(), Some(AcpFailure::AuthRequired { .. }))
                || matches!(
                    err.acp_failure(),
                    Some(AcpFailure::AgentRpc { code: -32000, .. })
                )
            {
                let assistant_id = format!("assistant-{trigger_turn_id}");
                sink.record_chat_failed_notice(
                    trigger_turn_id,
                    &assistant_id,
                    &format!("acp-auth-required-{trigger_turn_id}"),
                    "acp_auth_required",
                    err.message(),
                )
                .await;
            }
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
    pub workspace_id: WorkspaceId,
    pub session_id: String,
    pub cfg: lody_ports::AgentConfigRecord,
    pub meta: LoroMetaSessionInfo,
    pub turn_id: String,
    pub switching_agent: bool,
    pub cwd: PathBuf,
    pub fingerprint: String,
    pub external_mcp_mounts: Vec<McpServerMount>,
    pub mcp_selection_digest: String,
    pub generation: Generation,
    pub slot: Arc<Mutex<SessionSlot>>,
    pub sink: LoroHistorySink,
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

    let mut spawn_task = tokio::spawn(async move {
        spawn_or_resume_acp_agent(
            WarmAgentSpawnRequest {
                deps: &args.deps,
                mcp_endpoint: &args.mcp_endpoint,
                mcp_stdio_mount_builder: args.mcp_stdio_mount_builder.as_ref(),
                warm_agent_seq: &args.warm_agent_seq,
                shutdown_token: &args.shutdown_token,
                workspace_id: &args.workspace_id,
                session_id: &args.session_id,
                cfg: &args.cfg,
                cwd: &args.cwd,
                fingerprint: &args.fingerprint,
                external_mcp_mounts: &args.external_mcp_mounts,
                mcp_selection_digest: &args.mcp_selection_digest,
                resume_session_id: resume_owned.as_deref(),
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
            &turn_cancel_child,
        )
        .await
    });

    tokio::select! {
        biased;
        _ = turn_cancel.cancelled() => None,
        _ = shutdown_token.cancelled() => None,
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

struct AtomicU64Fallback(Arc<std::sync::atomic::AtomicU64>);

impl AtomicU64Fallback {
    fn new(val: u64) -> Self {
        Self(Arc::new(std::sync::atomic::AtomicU64::new(val)))
    }

    fn inner(&self) -> Arc<std::sync::atomic::AtomicU64> {
        Arc::clone(&self.0)
    }
}

#[cfg(test)]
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
    }

    #[test]
    fn resume_replay_excludes_current_turn_thoughts_and_stale_inflight_tools() {
        use crate::agent_switch_handover::build_agent_switch_replay;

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

        let replay = build_agent_switch_replay(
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
}
