use crate::DaemonRuntime;
use crate::kernel_action_exec::SessionSlot;
use lody_app::PortResult;
use lody_kernel::{SessionPhase, SessionState, TurnOutcome};
use lody_ports::{
    ActiveInvocationContext, DataPlaneSyncPort, EnginePort, LoroPendingUserTurn, PortError,
    PortErrorKind, SessionId, SessionRunStatus, VerifiedPrincipal, WorkspaceId,
    WorkspaceSecurityMode,
};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;

const MAX_RETAINED_TURN_CONFIGS: usize = 16;

/// Builds a sanitized `inputConfig` object for `session/get-active-invocation-context`.
///
/// Includes safe routing/model/mode fields, frozen execution `prompt`, and frozen
/// Agent Role provenance (`agentRoleId`, `agentRoleRevision`, `agentRoleSnapshot`),
/// while never exporting private `AgentConfigRecord` fields (`env`, `command`, `customAcp`).
pub(crate) fn sanitize_loro_turn_input_config_with_provenance(
    turn: &LoroPendingUserTurn,
    raw_input_config: Option<&Value>,
    session_meta_fields: Option<&Map<String, Value>>,
) -> Value {
    let mut map = Map::new();
    if let Some(id) = turn
        .agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert("agentConfigId".to_string(), Value::String(id.to_string()));
    }
    if let Some(cli_type) = turn
        .cli_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert("cliType".to_string(), Value::String(cli_type.to_string()));
    }
    if let Some(agent_type) = turn
        .agent_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert(
            "agentType".to_string(),
            Value::String(agent_type.to_string()),
        );
    }
    if let Some(mode_id) = turn
        .mode_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert("modeId".to_string(), Value::String(mode_id.to_string()));
    }
    if let Some(model_id) = turn
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        map.insert("modelId".to_string(), Value::String(model_id.to_string()));
    }
    if !turn.mcp_server_ids.is_empty() {
        let ids = turn
            .mcp_server_ids
            .iter()
            .filter_map(|s| {
                let t = s.trim();
                (!t.is_empty()).then(|| Value::String(t.to_string()))
            })
            .collect::<Vec<_>>();
        if !ids.is_empty() {
            map.insert("mcpServerIds".to_string(), Value::Array(ids));
        }
    }
    if !turn.config_option_values.is_empty() {
        let opts: Map<String, Value> = turn
            .config_option_values
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        map.insert("configOptionValues".to_string(), Value::Object(opts));
    }
    let prompt = (!turn.prompt.trim().is_empty())
        .then(|| turn.prompt.trim())
        .or_else(|| {
            raw_input_config
                .and_then(|v| v.get("prompt"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(prompt) = prompt {
        map.insert("prompt".to_string(), Value::String(prompt.to_string()));
    }
    let raw_obj = raw_input_config.and_then(Value::as_object);
    if let Some(role_id) = raw_obj
        .and_then(|o| o.get("agentRoleId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            session_meta_fields
                .and_then(|m| m.get("agentRoleId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
    {
        map.insert(
            "agentRoleId".to_string(),
            Value::String(role_id.to_string()),
        );
    }
    if let Some(rev) = raw_obj
        .and_then(|o| o.get("agentRoleRevision"))
        .filter(|v| v.is_number())
        .or_else(|| {
            session_meta_fields
                .and_then(|m| m.get("agentRoleRevision"))
                .filter(|v| v.is_number())
        })
    {
        map.insert("agentRoleRevision".to_string(), rev.clone());
    }
    if let Some(snapshot) = raw_obj
        .and_then(|o| o.get("agentRoleSnapshot"))
        .filter(|v| v.is_object())
        .or_else(|| {
            session_meta_fields
                .and_then(|m| m.get("agentRoleSnapshot"))
                .filter(|v| v.is_object())
        })
    {
        map.insert("agentRoleSnapshot".to_string(), snapshot.clone());
    }
    Value::Object(map)
}

pub(crate) fn sanitize_admitted_turn_input_config(mcp_server_ids: &[String]) -> Value {
    let mut map = Map::new();
    let ids = mcp_server_ids
        .iter()
        .filter_map(|s| {
            let t = s.trim();
            (!t.is_empty()).then(|| Value::String(t.to_string()))
        })
        .collect::<Vec<_>>();
    if !ids.is_empty() {
        map.insert("mcpServerIds".to_string(), Value::Array(ids));
    }
    Value::Object(map)
}

pub(crate) fn record_turn_input_config(
    map: &mut BTreeMap<String, Value>,
    turn_id: &str,
    input_config: Value,
) {
    if map.len() >= MAX_RETAINED_TURN_CONFIGS
        && !map.contains_key(turn_id)
        && let Some(first_key) = map.keys().next().cloned()
    {
        map.remove(&first_key);
    }
    map.insert(turn_id.to_string(), input_config);
}

/// Extracts the active invocation context from kernel session state.
///
/// Mirrors TS `readInvokingRuntime` + `getActiveInvocationContext`:
/// returns `None` when idle without a live agent process, cancelled, failed,
/// archived, or carrying unverified intent.
pub(crate) fn extract_active_invocation_from_state(
    state: &SessionState,
    has_live_agent_process: bool,
    turn_input_configs: &BTreeMap<String, Value>,
) -> Option<ActiveInvocationContext> {
    if state.is_archived() || state.is_cancelling() {
        return None;
    }
    let invocation = match &state.phase {
        SessionPhase::Preparing { invocation, .. } => invocation,
        SessionPhase::Running(running) => &running.invocation,
        SessionPhase::Settling {
            invocation,
            outcome: TurnOutcome::Completed | TurnOutcome::Silent,
            ..
        } => invocation,
        SessionPhase::Settling { .. } => return None,
        SessionPhase::Idle {
            retained_turn: Some(retained),
            warm_agent: Some(_),
        } if has_live_agent_process => &retained.invocation,
        SessionPhase::Idle { .. } | SessionPhase::Archived => return None,
    };
    if !invocation.signed_intent_verified || invocation.requester_user_id.trim().is_empty() {
        return None;
    }
    let input_config = turn_input_configs
        .get(&invocation.turn_id)
        .cloned()
        .unwrap_or_else(|| json!({}));
    Some(ActiveInvocationContext {
        requester_user_id: invocation.requester_user_id.clone(),
        source_turn_id: invocation.turn_id.clone(),
        input_config,
        notification_origin_turn_ids: None,
    })
}

type SlotMap = BTreeMap<(String, String), Arc<Mutex<SessionSlot>>>;

pub(crate) fn effective_workspace_security_mode(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> WorkspaceSecurityMode {
    if let Some(attached) = runtime
        .workspaces
        .read()
        .list_views()
        .into_iter()
        .find(|v| &v.workspace_id == workspace_id)
    {
        return attached.security_mode;
    }
    runtime
        .resolve_workspace_mode(workspace_id)
        .unwrap_or(WorkspaceSecurityMode::Unknown)
}

pub(crate) fn caller_authorized_for_encrypted_workspace(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    genesis_hash_hex: &str,
) -> bool {
    if !runtime
        .e2ee_gateway
        .has_verified_workspace_trust(workspace_id, genesis_hash_hex)
    {
        return false;
    }
    match caller {
        VerifiedPrincipal::EncryptedMember {
            execution_user_id, ..
        } => !execution_user_id.0.trim().is_empty(),
        VerifiedPrincipal::LocalHost {
            account_id: Some(uid),
            ..
        } => !uid.0.trim().is_empty(),
        VerifiedPrincipal::AgentSession {
            workspace_id: caller_ws,
            session_id: caller_sid,
            machine_id: caller_mid,
            ..
        } => {
            caller_ws == workspace_id
                && caller_sid == session_id
                && caller_mid == &runtime.deps.machine_id
        }
        VerifiedPrincipal::LocalHost {
            account_id: None, ..
        }
        | VerifiedPrincipal::ConnectedMember { .. } => false,
    }
}

fn runner_active_invocation_context_opt(
    slots: &Mutex<SlotMap>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    engine: &Arc<dyn EnginePort>,
    machine_id: &str,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> Option<ActiveInvocationContext> {
    if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" || session_id.trim().is_empty() {
        return None;
    }
    if matches!(
        engine.read_workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
    ) {
        return None;
    }
    if let Ok(Some(meta)) = data_plane.read_session_meta_entry(workspace_id, session_id)
        && (meta.is_deleted || meta.is_archived || meta.machine_id != machine_id)
    {
        return None;
    }
    let slot = {
        let map = slots.lock();
        map.get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
    }?;
    let guard = slot.lock();
    if guard.state.workspace_encrypted || guard.turn_cancel.is_cancelled() || guard.interrupt_cancel
    {
        return None;
    }
    let has_live_agent = guard
        .warm
        .as_ref()
        .is_some_and(|w| !w.exited.load(Ordering::SeqCst));
    extract_active_invocation_from_state(&guard.state, has_live_agent, &guard.turn_input_configs)
}

pub(crate) fn block_on_runtime<F, T>(runtime: &DaemonRuntime, fut: F) -> PortResult<T>
where
    F: std::future::Future<Output = PortResult<T>>,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current()
        && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
    {
        return tokio::task::block_in_place(|| handle.block_on(fut));
    }
    if let Some(rt) = &runtime.owned_tokio {
        return rt.block_on(fut);
    }
    Err(PortError::new(
        PortErrorKind::Internal,
        "tokio runtime unavailable",
    ))
}

pub(crate) fn resolve_active_invocation_context(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> PortResult<Option<ActiveInvocationContext>> {
    if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" || session_id.0.trim().is_empty() {
        return Ok(None);
    }
    match effective_workspace_security_mode(runtime, workspace_id) {
        WorkspaceSecurityMode::Plaintext => {}
        WorkspaceSecurityMode::Encrypted { genesis_hash } => {
            if !caller_authorized_for_encrypted_workspace(
                runtime,
                caller,
                workspace_id,
                session_id,
                &genesis_hash,
            ) {
                return Ok(None);
            }
        }
        WorkspaceSecurityMode::Unknown => return Ok(None),
    }
    if let Ok(Some(meta)) = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        && (meta.deleted
            || meta.status == SessionRunStatus::Archived
            || meta.owner_machine_id != runtime.deps.machine_id)
    {
        return Ok(None);
    }
    if let Some(runner) = &runtime.loro_runner {
        if let Ok(Some(meta)) = runner
            .data_plane
            .read_session_meta_entry(workspace_id, &session_id.0)
            && (meta.is_deleted || meta.is_archived || meta.machine_id != runner.deps.machine_id.0)
        {
            return Ok(None);
        }
        if let Some(ctx) = runner_active_invocation_context_opt(
            &runner.slots,
            &runner.data_plane,
            &runner.deps.engine,
            &runner.deps.machine_id.0,
            workspace_id,
            &session_id.0,
        ) {
            return Ok(Some(ctx));
        }
    }
    if let Some(handle) = runtime.session_handle(workspace_id, session_id) {
        return block_on_runtime(
            runtime,
            async move { handle.inspect_active_invocation().await },
        );
    }
    Ok(None)
}

fn runner_has_session(
    runner: &crate::loro_session_runner::LoroSessionRunner,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    if runner
        .slots
        .lock()
        .contains_key(&(workspace_id.0.clone(), session_id.to_string()))
    {
        return true;
    }
    runner
        .data_plane
        .read_session_meta_entry(workspace_id, session_id)
        .ok()
        .flatten()
        .is_some_and(|m| !m.is_deleted && m.machine_id == runner.deps.machine_id.0)
}

pub(crate) fn resolve_session_exists_in_workspace(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> PortResult<bool> {
    if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" || session_id.0.trim().is_empty() {
        return Ok(false);
    }
    if let Ok(Some(meta)) = runtime
        .deps
        .engine
        .read_session_meta(workspace_id, session_id)
        && !meta.deleted
        && meta.owner_machine_id == runtime.deps.machine_id
    {
        return Ok(true);
    }
    if let Some(runner) = &runtime.loro_runner
        && runner_has_session(runner, workspace_id, &session_id.0)
    {
        return Ok(true);
    }
    Ok(runtime.session_handle(workspace_id, session_id).is_some())
}

pub(crate) fn revoke_preview_candidate_in_workspace(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    stop_process: bool,
) -> PortResult<bool> {
    if !resolve_session_exists_in_workspace(runtime, workspace_id, session_id)? {
        return Err(PortError::new(PortErrorKind::NotFound, "session_not_found"));
    }
    if stop_process {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "stopProcess is not supported by local daemon preview registry",
        ));
    }
    let key = (workspace_id.clone(), session_id.clone());
    let removed = runtime.preview_candidates.write().remove(&key).is_some();
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_kernel::{
        FinalizationContext, FrozenTurnInvocation, Generation, RetainedTurn, RunningTurnState,
        TurnSourceKind, TurnTerminalReason, WarmAgentHandle,
    };

    fn sample_fin_ctx() -> FinalizationContext {
        FinalizationContext {
            has_visible_output: false,
            prompt_started: true,
            has_pending_permissions: false,
            has_native_background_work: false,
            has_worktree_or_project: false,
            is_delegated_child: false,
            is_encrypted_workspace: false,
            cancel_outcome_already_persisted: false,
        }
    }

    fn sample_invocation(turn_id: &str, verified: bool) -> FrozenTurnInvocation {
        FrozenTurnInvocation {
            turn_id: turn_id.to_string(),
            requester_user_id: "user-owner-1".to_string(),
            prompt_text: "secret prompt body".to_string(),
            source: TurnSourceKind::Human,
            adapter_id: "claude".to_string(),
            mcp_selection_digest: "digest-0".to_string(),
            signed_intent_verified: verified,
            from_inbox: false,
        }
    }

    fn sample_warm_agent() -> WarmAgentHandle {
        WarmAgentHandle {
            agent_instance_id: "agent-1".to_string(),
            adapter_id: "claude".to_string(),
            mcp_selection_digest: "digest-0".to_string(),
            owner_user_id: "user-owner-1".to_string(),
            advertises_session_activity: true,
        }
    }

    #[test]
    fn sanitize_loro_turn_input_config_keeps_only_safe_routing_fields() {
        let mut config_option_values = BTreeMap::new();
        config_option_values.insert("thinking".to_string(), json!("high"));
        let turn = LoroPendingUserTurn {
            turn_id: "turn-1".to_string(),
            user_id: Some("user-owner-1".to_string()),
            prompt: "sensitive prompt".to_string(),
            input_blocks: vec![json!({ "type": "text", "text": "secret" })],
            mcp_server_ids: vec![" docs ".to_string(), "".to_string(), "gh".to_string()],
            agent_config_id: Some(" cfg-1 ".to_string()),
            cli_type: Some("builtin".to_string()),
            agent_type: Some("claude".to_string()),
            mode_id: Some("code".to_string()),
            model_id: Some("sonnet".to_string()),
            config_option_values,
            status: "pending".to_string(),
        };
        let sanitized = sanitize_loro_turn_input_config_with_provenance(
            &turn,
            Some(&json!({
                "agentRoleId": "role-1",
                "agentRoleRevision": 1,
                "agentRoleSnapshot": {
                    "id": "role-1",
                    "name": "Reviewer",
                    "promptPrefix": "Initial instruction"
                },
                "env": { "SECRET": "drop" },
                "command": "drop"
            })),
            None,
        );
        assert_eq!(sanitized["agentConfigId"], "cfg-1");
        assert_eq!(sanitized["cliType"], "builtin");
        assert_eq!(sanitized["agentType"], "claude");
        assert_eq!(sanitized["modeId"], "code");
        assert_eq!(sanitized["modelId"], "sonnet");
        assert_eq!(sanitized["mcpServerIds"], json!(["docs", "gh"]));
        assert_eq!(sanitized["configOptionValues"]["thinking"], "high");
        assert_eq!(sanitized["prompt"], "sensitive prompt");
        assert_eq!(sanitized["agentRoleId"], "role-1");
        assert_eq!(sanitized["agentRoleRevision"], 1);
        assert_eq!(
            sanitized["agentRoleSnapshot"]["promptPrefix"],
            "Initial instruction"
        );
        assert!(sanitized.get("inputBlocks").is_none());
        assert!(sanitized.get("customAcp").is_none());
        assert!(sanitized.get("env").is_none());
        assert!(sanitized.get("command").is_none());

        let fallback_sanitized = sanitize_loro_turn_input_config_with_provenance(&turn, None, None);
        assert_eq!(fallback_sanitized["prompt"], "sensitive prompt");
        assert!(fallback_sanitized.get("agentRoleId").is_none());
    }

    #[test]
    fn extract_active_invocation_tracks_lifecycle_and_agent_process_liveness() {
        let mut cfgs = BTreeMap::new();
        cfgs.insert("turn-1".to_string(), json!({ "modelId": "sonnet" }));

        // 1. Fresh idle session with no turn -> inactive.
        let mut state = SessionState::new("sess-1", false, 0);
        assert_eq!(
            extract_active_invocation_from_state(&state, false, &cfgs),
            None
        );

        // 2. Preparing -> active.
        let inv = sample_invocation("turn-1", true);
        state.phase = SessionPhase::Preparing {
            invocation: inv.clone(),
            generation: Generation(1),
            started_at_ms: 100,
            user_turn_durable: true,
            stale_acp_retries_used: 0,
            prior_warm_agent: None,
        };
        let ctx = extract_active_invocation_from_state(&state, false, &cfgs).expect("preparing");
        assert_eq!(ctx.source_turn_id, "turn-1");
        assert_eq!(ctx.requester_user_id, "user-owner-1");
        assert_eq!(ctx.input_config, json!({ "modelId": "sonnet" }));

        // 3. Running -> active unless cancelling.
        let mut running = RunningTurnState::new(
            inv.clone(),
            sample_warm_agent(),
            Generation(1),
            100,
            true,
            0,
        );
        state.phase = SessionPhase::Running(Box::new(running.clone()));
        assert!(extract_active_invocation_from_state(&state, true, &cfgs).is_some());

        running.cancelling = true;
        state.phase = SessionPhase::Running(Box::new(running));
        assert_eq!(
            extract_active_invocation_from_state(&state, true, &cfgs),
            None
        );

        // 4. Settling: Completed is active, Canceled/Failed is inactive.
        state.phase = SessionPhase::Settling {
            invocation: inv.clone(),
            agent: Some(sample_warm_agent()),
            generation: Generation(1),
            reason: TurnTerminalReason::Completed,
            outcome: TurnOutcome::Completed,
            started_at_ms: 200,
            finalization_ctx: sample_fin_ctx(),
        };
        assert!(extract_active_invocation_from_state(&state, true, &cfgs).is_some());

        state.phase = SessionPhase::Settling {
            invocation: inv.clone(),
            agent: Some(sample_warm_agent()),
            generation: Generation(1),
            reason: TurnTerminalReason::Canceled,
            outcome: TurnOutcome::Canceled,
            started_at_ms: 200,
            finalization_ctx: sample_fin_ctx(),
        };
        assert_eq!(
            extract_active_invocation_from_state(&state, true, &cfgs),
            None
        );

        // 5. Idle with retained turn: active only while same warm agent process is alive.
        state.phase = SessionPhase::Idle {
            retained_turn: Some(RetainedTurn {
                invocation: inv,
                generation: Generation(1),
                late_activity_until_ms: None,
            }),
            warm_agent: Some(sample_warm_agent()),
        };
        assert!(extract_active_invocation_from_state(&state, true, &cfgs).is_some());
        assert_eq!(
            extract_active_invocation_from_state(&state, false, &cfgs),
            None
        );

        // 6. Unverified intent or Archived -> inactive.
        state.phase = SessionPhase::Idle {
            retained_turn: Some(RetainedTurn {
                invocation: sample_invocation("turn-1", false),
                generation: Generation(1),
                late_activity_until_ms: None,
            }),
            warm_agent: Some(sample_warm_agent()),
        };
        assert_eq!(
            extract_active_invocation_from_state(&state, true, &cfgs),
            None
        );

        state.phase = SessionPhase::Archived;
        assert_eq!(
            extract_active_invocation_from_state(&state, true, &cfgs),
            None
        );
    }

    struct ModeEngine {
        mode: WorkspaceSecurityMode,
    }

    impl EnginePort for ModeEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _ws: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.mode.clone())
        }
        fn read_session_meta(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
        ) -> PortResult<Option<lody_ports::SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _meta: &lody_ports::SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
        ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _ws: &WorkspaceId,
            _sid: &SessionId,
            _paused: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _ws: &WorkspaceId,
            _keys: &[lody_ports::EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct StubDataPlane;
    impl DataPlaneSyncPort for StubDataPlane {
        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &lody_ports::DataPlaneRoom,
            _since: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Ok(lody_ports::DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &lody_ports::DataPlaneRoom,
            _delta: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[test]
    fn runner_active_invocation_denies_encrypted_and_cancelling_turns() {
        let ws = WorkspaceId("ws-runner".to_string());
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(StubDataPlane);
        let plain_engine: Arc<dyn EnginePort> = Arc::new(ModeEngine {
            mode: WorkspaceSecurityMode::Plaintext,
        });
        let enc_engine: Arc<dyn EnginePort> = Arc::new(ModeEngine {
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: "ab".repeat(32),
            },
        });

        let inv = sample_invocation("turn-enc-1", true);
        let running = RunningTurnState::new(inv, sample_warm_agent(), Generation(1), 100, true, 0);

        let mut slot = SessionSlot::new("sess-1", false, 0);
        slot.state.phase = SessionPhase::Running(Box::new(running.clone()));
        record_turn_input_config(
            &mut slot.turn_input_configs,
            "turn-enc-1",
            json!({ "modelId": "sonnet" }),
        );

        let slots: Mutex<SlotMap> = Mutex::new(BTreeMap::from([(
            ("ws-runner".to_string(), "sess-1".to_string()),
            Arc::new(Mutex::new(slot)),
        )]));

        // Plaintext running turn is readable.
        assert!(
            runner_active_invocation_context_opt(&slots, &dp, &plain_engine, "m-1", &ws, "sess-1")
                .is_some()
        );

        // Encrypted engine rejects synced runner invocation even if slot had historical requesterUserId.
        assert_eq!(
            runner_active_invocation_context_opt(&slots, &dp, &enc_engine, "m-1", &ws, "sess-1"),
            None
        );

        // Even on plaintext engine, slot.state.workspace_encrypted or cancel flags return None.
        {
            let map = slots.lock();
            let s = map
                .get(&("ws-runner".to_string(), "sess-1".to_string()))
                .expect("slot");
            s.lock().state.workspace_encrypted = true;
        }
        assert_eq!(
            runner_active_invocation_context_opt(&slots, &dp, &plain_engine, "m-1", &ws, "sess-1"),
            None
        );

        {
            let map = slots.lock();
            let s = map
                .get(&("ws-runner".to_string(), "sess-1".to_string()))
                .expect("slot");
            let mut guard = s.lock();
            guard.state.workspace_encrypted = false;
            guard.interrupt_cancel = true;
        }
        assert_eq!(
            runner_active_invocation_context_opt(&slots, &dp, &plain_engine, "m-1", &ws, "sess-1"),
            None
        );

        {
            let map = slots.lock();
            let s = map
                .get(&("ws-runner".to_string(), "sess-1".to_string()))
                .expect("slot");
            let mut guard = s.lock();
            guard.interrupt_cancel = false;
            guard.turn_cancel.cancel();
        }
        assert_eq!(
            runner_active_invocation_context_opt(&slots, &dp, &plain_engine, "m-1", &ws, "sess-1"),
            None
        );
    }
}
