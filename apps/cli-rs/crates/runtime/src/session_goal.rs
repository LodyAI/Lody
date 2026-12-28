//! Thread Goal control plane (`session/goal` RPC, out-of-band `_lody/session/goal`
//! dispatch, prompt `_meta.lody.goalControl` turn queueing, and Session Meta persistence).

use crate::DaemonRuntime;
use crate::loro_session_runner::OfferAuthority;
use crate::title_generator::generate_session_title_rpc;
use lody_agent::session::goal::{
    GoalActionTransport, GoalTransportContext, build_goal_prompt_meta,
    build_goal_slash_command_text, resolve_goal_action_transport, sanitize_goal_objective,
};
use lody_ports::{
    AcpGoalPromptControl, AcpGoalSnapshot, AcpGoalUpdate, AcpPromptBlock, AcpProtocolVersion,
    AcpSessionPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LoroPendingUserTurn,
    PortError, PortErrorKind, PortResult, SessionGenerateTitleOutcome, SessionGenerateTitleRequest,
    SessionGoalDisposition, SessionGoalOutcome, SessionGoalRequest, SessionTitleGoalPort,
    WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const VALID_GOAL_ACTIONS: [&str; 4] = ["set", "pause", "resume", "clear"];
pub(crate) const GOAL_CONTINUATION_PROMPT: &str = "Continue working toward the active goal.";

/// Runtime implementation of [`SessionTitleGoalPort`] exposed via `ApplicationService`.
pub(crate) struct RuntimeSessionTitleGoalPort {
    runtime: DaemonRuntime,
}

impl RuntimeSessionTitleGoalPort {
    pub(crate) fn new(runtime: DaemonRuntime) -> Self {
        Self { runtime }
    }
}

impl SessionTitleGoalPort for RuntimeSessionTitleGoalPort {
    fn generate_session_title(
        &self,
        request: SessionGenerateTitleRequest,
    ) -> PortResult<SessionGenerateTitleOutcome> {
        generate_session_title_rpc(&self.runtime, request)
    }

    fn control_session_goal(&self, request: SessionGoalRequest) -> PortResult<SessionGoalOutcome> {
        control_session_goal_rpc(&self.runtime, request)
    }
}

/// Returns `true` when the latest stored goal for `(workspace_id, session_id)` has
/// `status == "active"`, matching TS `hasActiveGoal` / `isSessionGoalActive`.
pub(crate) fn has_active_goal(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    let meta_fields = dp
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten();
    if let Some(goal) = meta_fields.as_ref().and_then(|m| m.get("latestGoal")) {
        return goal.get("status").and_then(Value::as_str) == Some("active");
    }
    let is_roost = meta_fields
        .as_ref()
        .and_then(|m| m.get("historyBackend"))
        .and_then(Value::as_str)
        == Some("roost");
    // An archive probe must not materialize a missing session room.
    let entries = if is_roost {
        dp.roost_read_raw_entries(workspace_id, session_id)
    } else {
        dp.read_session_doc_snapshot_fields(workspace_id, session_id)
            .map(|doc| doc.unwrap_or_default().history)
    };
    let Ok(entries) = entries else { return true };
    let latest_history_goal = entries.iter().rev().find_map(|entry| {
        if entry.get("type").and_then(Value::as_str) == Some("goal") {
            return Some(entry);
        }
        entry
            .get("items")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .rev()
                    .find(|item| item.get("type").and_then(Value::as_str) == Some("goal"))
            })
    });
    latest_history_goal
        .and_then(|g| g.get("status"))
        .and_then(Value::as_str)
        == Some("active")
}

/// Converts an [`AcpGoalSnapshot`] into the canonical `SessionGoalMessage` JSON stored in Meta.
pub fn build_session_goal_meta_value(thread_id: &str, snapshot: &AcpGoalSnapshot) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("type".to_string(), json!("goal"));
    obj.insert("threadId".to_string(), json!(thread_id));
    obj.insert(
        "objective".to_string(),
        json!(sanitize_goal_objective(&snapshot.objective)),
    );
    let status = if snapshot.status == "limited" {
        "blocked"
    } else {
        snapshot.status.as_str()
    };
    obj.insert("status".to_string(), json!(status));
    obj.insert(
        "tokenBudget".to_string(),
        match snapshot.token_budget {
            Some(budget) => json!(budget),
            None => Value::Null,
        },
    );
    if let Some(tokens_used) = snapshot.tokens_used {
        obj.insert("tokensUsed".to_string(), json!(tokens_used));
    }
    if let Some(time_used) = snapshot.time_used_seconds {
        obj.insert("timeUsedSeconds".to_string(), json!(time_used));
    }
    if let Some(created_sec) = snapshot.created_at_epoch_seconds {
        obj.insert(
            "createdAt".to_string(),
            json!(created_sec.saturating_mul(1_000)),
        );
    }
    if let Some(updated_sec) = snapshot.updated_at_epoch_seconds {
        obj.insert(
            "updatedAt".to_string(),
            json!(updated_sec.saturating_mul(1_000)),
        );
    }
    Value::Object(obj)
}

/// Persists an inbound ACP [`AcpGoalUpdate`] into Session Meta (`latestGoal`), strictly
/// scoped to `(workspace_id, session_id)`.
pub(crate) fn persist_goal_update(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    update: &AcpGoalUpdate,
    now_ms: u64,
) {
    match update {
        AcpGoalUpdate::Updated {
            thread_id,
            snapshot,
        } => {
            let goal_val = build_session_goal_meta_value(thread_id, snapshot);
            let current = dp
                .read_session_meta_fields_map(workspace_id, session_id)
                .ok()
                .flatten()
                .and_then(|m| m.get("latestGoal").cloned());
            if crate::conversation_parity::goal_meta_changed(current.as_ref(), &goal_val) {
                let mut fields = BTreeMap::new();
                fields.insert("latestGoal".to_string(), goal_val.clone());
                if dp
                    .update_loro_session_meta_fields(workspace_id, session_id, &fields)
                    .is_ok()
                    && let Some(sink) = push_sink
                {
                    sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
                }
            }
            let fallback_id = format!("goal-{thread_id}-{now_ms}");
            let ts = chrono::DateTime::from_timestamp_millis(now_ms as i64)
                .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_default();
            crate::conversation_parity::upsert_goal_in_history(
                dp,
                push_sink,
                workspace_id,
                session_id,
                &goal_val,
                None,
                &fallback_id,
                &ts,
            );
        }
        AcpGoalUpdate::Cleared { thread_id } => {
            let Ok(Some(meta_fields)) = dp.read_session_meta_fields_map(workspace_id, session_id)
            else {
                return;
            };
            let Some(mut current) = meta_fields.get("latestGoal").cloned() else {
                return;
            };
            let Some(obj) = current.as_object_mut() else {
                return;
            };
            let current_thread = obj.get("threadId").and_then(Value::as_str);
            if current_thread.is_some_and(|t| t != thread_id) {
                return;
            }
            if obj.get("status").and_then(Value::as_str) == Some("cleared") {
                return;
            }
            obj.insert("status".to_string(), json!("cleared"));
            obj.insert("updatedAt".to_string(), json!(now_ms));
            let mut fields = BTreeMap::new();
            fields.insert("latestGoal".to_string(), current);
            if dp
                .update_loro_session_meta_fields(workspace_id, session_id, &fields)
                .is_ok()
                && let Some(sink) = push_sink
            {
                sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
            }
            crate::conversation_parity::clear_goal_in_history(
                dp,
                push_sink,
                workspace_id,
                session_id,
                thread_id,
                now_ms,
            );
        }
    }
}

/// Dispatches a prompt that carries a [`AcpGoalPromptControl`] action using the
/// agent's advertised prompt transport (`promptMeta` or legacy `slashCommand`).
pub(crate) fn send_goal_prompt_to_port(
    port: &Arc<dyn AcpSessionPort>,
    control: &AcpGoalPromptControl,
    fallback_blocks: &[AcpPromptBlock],
) -> PortResult<()> {
    let cap = port.goal_capability();
    let transport =
        resolve_goal_action_transport(cap.as_ref(), &control.action, GoalTransportContext::Prompt);
    match transport {
        Some(GoalActionTransport::PromptMeta) => {
            // V2 includes both `ai.lody/goal_control` and `lody.goalControl`, which V1 and V2
            // agents both understand cleanly.
            let meta = build_goal_prompt_meta(AcpProtocolVersion::V2, control);
            port.send_prompt_blocks_with_meta(fallback_blocks, Some(&meta))
        }
        Some(GoalActionTransport::SlashCommand) => {
            let slash = build_goal_slash_command_text(control);
            port.send_prompt_blocks(&[AcpPromptBlock::Text { text: slash }])
        }
        Some(GoalActionTransport::Request) | None => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!(
                "[ACP_GOAL_UNSUPPORTED] Agent cannot run goal action {} inside a prompt",
                control.action
            ),
        )),
    }
}

/// Executes a `session/goal` Machine RPC request.
pub(crate) fn control_session_goal_rpc(
    runtime: &DaemonRuntime,
    request: SessionGoalRequest,
) -> PortResult<SessionGoalOutcome> {
    let sid = request.session_id.0.clone();
    let action = request.action.trim().to_string();
    let respond = |disposition: SessionGoalDisposition, error: Option<String>| {
        SessionGoalOutcome::with_disposition(sid.clone(), action.clone(), disposition, error)
    };

    if !VALID_GOAL_ACTIONS.contains(&action.as_str()) {
        return Ok(respond(
            SessionGoalDisposition::Error,
            Some(format!("Unsupported goal action '{action}'")),
        ));
    }

    let Some(dp) = runtime.data_plane.as_ref() else {
        return Ok(respond(
            SessionGoalDisposition::Unsupported,
            Some("Local data plane is unavailable".to_string()),
        ));
    };
    let Some(runner) = runtime.loro_runner.as_ref() else {
        return Ok(respond(
            SessionGoalDisposition::Unsupported,
            Some("Session runner is unavailable".to_string()),
        ));
    };

    let meta_fields = match dp.read_session_meta_fields_map(&request.workspace_id, &sid)? {
        Some(fields) => fields,
        None => {
            return Ok(respond(
                SessionGoalDisposition::Error,
                Some(format!("Session {sid} has no metadata")),
            ));
        }
    };
    if meta_fields.get("isDeleted").and_then(Value::as_bool) == Some(true) {
        return Ok(respond(
            SessionGoalDisposition::Error,
            Some(format!("Session {sid} was deleted")),
        ));
    }
    let owner_machine = meta_fields
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !owner_machine.is_empty() && owner_machine != runtime.deps.machine_id.0 {
        return Ok(respond(
            SessionGoalDisposition::Error,
            Some("Goal access verification denied: session belongs to another machine".to_string()),
        ));
    }
    if meta_fields.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Ok(respond(
            SessionGoalDisposition::Error,
            Some(format!("Session {sid} is archived")),
        ));
    }

    // If a live ACP session port is already attached, check if out-of-band `_lody/session/goal`
    // control applies (e.g. `pause` / `clear` while a goal prompt holds the prompt slot).
    if let Some(live_port) = runner.live_warm_acp_port(&request.workspace_id, &sid) {
        let cap = live_port.goal_capability();
        match resolve_goal_action_transport(cap.as_ref(), &action, GoalTransportContext::Control) {
            None => {
                return Ok(respond(
                    SessionGoalDisposition::Unsupported,
                    Some(format!("Agent does not support goal {action}")),
                ));
            }
            Some(GoalActionTransport::Request) => {
                let res = live_port.control_goal(&action);
                return match res {
                    Ok(control_result) => {
                        let now_ms = runtime.deps.clock.now_epoch_ms().as_u64();
                        let update = match control_result.goal {
                            Some(snapshot) => AcpGoalUpdate::Updated {
                                thread_id: live_port.acp_session_id().to_string(),
                                snapshot,
                            },
                            None => AcpGoalUpdate::Cleared {
                                thread_id: live_port.acp_session_id().to_string(),
                            },
                        };
                        let push_sink = runtime.push_sink_slot.read().clone();
                        persist_goal_update(
                            dp,
                            push_sink.as_ref(),
                            &request.workspace_id,
                            &sid,
                            &update,
                            now_ms,
                        );
                        Ok(respond(SessionGoalDisposition::Applied, None))
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            session_id = %sid,
                            action = %action,
                            error = %err,
                            "goal out-of-band control request failed"
                        );
                        Ok(respond(SessionGoalDisposition::Error, Some(err.message)))
                    }
                };
            }
            Some(GoalActionTransport::PromptMeta | GoalActionTransport::SlashCommand) => {
                // Fall through to queue a goal turn carrying prompt metadata or slash bridge.
            }
        }
    }

    let turn_id = format!("goal:{action}:{}", runtime.deps.ids.next_uuid());
    let control = AcpGoalPromptControl {
        action: action.clone(),
        objective: request.objective,
    };
    runner.register_goal_prompt_control(&turn_id, control);

    let pending_turn = LoroPendingUserTurn {
        turn_id: turn_id.clone(),
        user_id: Some(request.user_id),
        prompt: GOAL_CONTINUATION_PROMPT.to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: meta_fields
            .get("cliType")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        agent_type: meta_fields
            .get("agentType")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };

    match runner.offer_rpc_turn_with_verification(
        &request.workspace_id,
        &sid,
        pending_turn,
        None,
        OfferAuthority::Local,
    ) {
        Ok(disp) if disp == "not-owned" => {
            runner.take_goal_prompt_control(&turn_id);
            Ok(respond(
                SessionGoalDisposition::Error,
                Some("Session is not owned by this machine".to_string()),
            ))
        }
        Ok(_) => Ok(respond(SessionGoalDisposition::Queued, None)),
        Err(err) => {
            runner.take_goal_prompt_control(&turn_id);
            lody_telemetry::tracing::debug!(
                session_id = %sid,
                action = %action,
                error = %err,
                "failed to queue goal turn"
            );
            Ok(respond(SessionGoalDisposition::Error, Some(err.message)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        AcpGoalCapability, AcpGoalControlResult, DataPlaneDelta, DataPlaneSyncResult,
        PermissionDecision, SteerVerdict,
    };
    use parking_lot::Mutex;

    #[derive(Default)]
    struct GoalMetaPlane {
        meta: Mutex<BTreeMap<(String, String), BTreeMap<String, Value>>>,
    }

    impl DataPlaneSyncPort for GoalMetaPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_fields_map(
            &self,
            ws: &WorkspaceId,
            sid: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            Ok(self
                .meta
                .lock()
                .get(&(ws.0.clone(), sid.to_string()))
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect()))
        }
        fn update_loro_session_meta_fields(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            let mut guard = self.meta.lock();
            let entry = guard.entry((ws.0.clone(), sid.to_string())).or_default();
            for (k, v) in fields {
                entry.insert(k.clone(), v.clone());
            }
            Ok(())
        }
    }

    struct RecordingGoalPort {
        cap: Option<AcpGoalCapability>,
        control_calls: Mutex<Vec<String>>,
        prompt_calls: Mutex<Vec<(Vec<AcpPromptBlock>, Option<Value>)>>,
    }

    impl AcpSessionPort for RecordingGoalPort {
        fn acp_session_id(&self) -> &str {
            "acp-goal-1"
        }
        fn goal_capability(&self) -> Option<AcpGoalCapability> {
            self.cap.clone()
        }
        fn control_goal(&self, action: &str) -> PortResult<AcpGoalControlResult> {
            self.control_calls.lock().push(action.to_string());
            if action == "pause" {
                Ok(AcpGoalControlResult {
                    goal: Some(AcpGoalSnapshot {
                        objective: "Ship B3".to_string(),
                        status: "paused".to_string(),
                        token_budget: Some(10_000),
                        tokens_used: Some(1_200),
                        time_used_seconds: Some(75),
                        created_at_epoch_seconds: Some(1_700_000_000),
                        updated_at_epoch_seconds: Some(1_700_000_075),
                    }),
                })
            } else {
                Ok(AcpGoalControlResult { goal: None })
            }
        }
        fn send_prompt(&self, text: &str) -> PortResult<()> {
            self.send_prompt_blocks_with_meta(
                &[AcpPromptBlock::Text {
                    text: text.to_string(),
                }],
                None,
            )
        }
        fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
            self.send_prompt_blocks_with_meta(blocks, None)
        }
        fn send_prompt_blocks_with_meta(
            &self,
            blocks: &[AcpPromptBlock],
            meta: Option<&Value>,
        ) -> PortResult<()> {
            self.prompt_calls
                .lock()
                .push((blocks.to_vec(), meta.cloned()));
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    fn full_goal_cap() -> AcpGoalCapability {
        AcpGoalCapability {
            version: 1,
            actions: vec![
                "set".to_string(),
                "pause".to_string(),
                "resume".to_string(),
                "clear".to_string(),
            ],
            control_actions: Some(vec!["pause".to_string(), "clear".to_string()]),
            prompt_actions: Some(vec![
                "set".to_string(),
                "pause".to_string(),
                "resume".to_string(),
                "clear".to_string(),
            ]),
        }
    }

    #[test]
    fn persists_goal_updates_and_clears_with_strict_session_isolation() {
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(GoalMetaPlane::default());
        let ws = WorkspaceId("ws-1".to_string());

        let snap = AcpGoalSnapshot {
            objective: "Keep shipping".to_string(),
            status: "active".to_string(),
            token_budget: Some(10_000),
            tokens_used: Some(4_200),
            time_used_seconds: Some(210),
            created_at_epoch_seconds: Some(1_700_000_000),
            updated_at_epoch_seconds: Some(1_700_000_210),
        };
        persist_goal_update(
            &dp,
            None,
            &ws,
            "sess-primary",
            &AcpGoalUpdate::Updated {
                thread_id: "acp-primary".to_string(),
                snapshot: snap,
            },
            1_700_000_210_000,
        );

        let primary = dp
            .read_session_meta_fields_map(&ws, "sess-primary")
            .expect("read primary")
            .expect("primary exists");
        assert_eq!(primary["latestGoal"]["type"], json!("goal"));
        assert_eq!(primary["latestGoal"]["threadId"], json!("acp-primary"));
        assert_eq!(primary["latestGoal"]["objective"], json!("Keep shipping"));
        assert_eq!(primary["latestGoal"]["status"], json!("active"));
        assert_eq!(primary["latestGoal"]["tokenBudget"], json!(10_000));
        assert_eq!(primary["latestGoal"]["tokensUsed"], json!(4_200));
        assert_eq!(primary["latestGoal"]["timeUsedSeconds"], json!(210));

        // Independent session has no goal state.
        assert!(
            dp.read_session_meta_fields_map(&ws, "sess-secondary")
                .expect("read secondary")
                .is_none()
        );

        // Clearing keeps objective & threadId with status = "cleared".
        persist_goal_update(
            &dp,
            None,
            &ws,
            "sess-primary",
            &AcpGoalUpdate::Cleared {
                thread_id: "acp-primary".to_string(),
            },
            1_700_000_300_000,
        );
        let cleared = dp
            .read_session_meta_fields_map(&ws, "sess-primary")
            .expect("read cleared")
            .expect("primary exists");
        assert_eq!(cleared["latestGoal"]["status"], json!("cleared"));
        assert_eq!(cleared["latestGoal"]["objective"], json!("Keep shipping"));
        assert_eq!(
            cleared["latestGoal"]["updatedAt"],
            json!(1_700_000_300_000u64)
        );
    }

    #[test]
    fn dispatches_resume_and_set_via_prompt_meta_and_supports_legacy_slash_fallback() {
        let port_concrete = Arc::new(RecordingGoalPort {
            cap: Some(full_goal_cap()),
            control_calls: Mutex::new(Vec::new()),
            prompt_calls: Mutex::new(Vec::new()),
        });
        let port: Arc<dyn AcpSessionPort> = port_concrete.clone();
        let fallback = vec![AcpPromptBlock::Text {
            text: GOAL_CONTINUATION_PROMPT.to_string(),
        }];

        send_goal_prompt_to_port(
            &port,
            &AcpGoalPromptControl {
                action: "resume".to_string(),
                objective: None,
            },
            &fallback,
        )
        .expect("resume via prompt meta");

        send_goal_prompt_to_port(
            &port,
            &AcpGoalPromptControl {
                action: "set".to_string(),
                objective: Some("Deliver goal control".to_string()),
            },
            &fallback,
        )
        .expect("set via prompt meta");

        let calls = port_concrete.prompt_calls.lock();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[0].1.as_ref().expect("meta")["lody"]["goalControl"],
            json!({ "version": 1, "action": "resume" })
        );
        assert_eq!(
            calls[1].1.as_ref().expect("meta")["lody"]["goalControl"],
            json!({ "version": 1, "action": "set", "objective": "Deliver goal control" })
        );

        // Legacy runtime without promptActions/controlActions falls back to `/goal ...`.
        let legacy_concrete = Arc::new(RecordingGoalPort {
            cap: Some(AcpGoalCapability {
                version: 1,
                actions: vec!["resume".to_string()],
                control_actions: None,
                prompt_actions: None,
            }),
            control_calls: Mutex::new(Vec::new()),
            prompt_calls: Mutex::new(Vec::new()),
        });
        let legacy_port: Arc<dyn AcpSessionPort> = legacy_concrete.clone();
        send_goal_prompt_to_port(
            &legacy_port,
            &AcpGoalPromptControl {
                action: "resume".to_string(),
                objective: None,
            },
            &fallback,
        )
        .expect("legacy slash");
        let legacy_calls = legacy_concrete.prompt_calls.lock();
        assert_eq!(legacy_calls.len(), 1);
        assert_eq!(
            legacy_calls[0].0,
            vec![AcpPromptBlock::Text {
                text: "/goal resume".to_string()
            }]
        );
        assert!(legacy_calls[0].1.is_none());
    }
}
