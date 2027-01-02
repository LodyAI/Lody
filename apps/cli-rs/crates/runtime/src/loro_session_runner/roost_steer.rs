use super::{LoroSessionRunner, OfferAuthority};
use crate::kernel_action_exec::{
    InputCallDenied, LoroActionStep, SessionSlot, execute_or_classify_loro_action,
};
use lody_app::SessionSteerRpcOutcome;
use lody_kernel::{
    FrozenTurnInvocation, KernelEvent, SessionPhase, SteerFlightState, SteerOutcome,
    TurnSourceKind, turn_id_matches_target,
};
use lody_ports::{
    AcpPromptBlock, DataPlaneRoom, LoroMetaSessionInfo, LoroPendingUserTurn, PortError,
    PortErrorKind, PortResult, SteerVerdict, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use tokio::sync::Mutex as AsyncMutex;

enum SlotSteerSnapshot {
    IdleOrAbsent,
    Preparing {
        turn_id: String,
        assistant_id: Option<String>,
    },
    Running {
        turn_id: String,
        assistant_id: Option<String>,
        cancelling: bool,
        interrupt_cancel: bool,
        warm_alive: bool,
    },
}

enum RoostHistorySteerState {
    AwaitingHistory,
    PendingApply { updated_entry: Value },
    AlreadyPending,
    DeliveryUnknown,
    AlreadySettled,
}

impl SessionSlot {
    /// Read the target under the same slot lock used to reserve a Steer.
    pub(super) fn steer_target(
        &self,
        expected: Option<&str>,
    ) -> Option<&lody_kernel::RunningTurnState> {
        let SessionPhase::Running(turn) = &self.state.phase else {
            return None;
        };
        (!self.stopping
            && !self.ownership_lost
            && !turn.cancelling
            && !self.turn_cancel.is_cancelled()
            && expected_turn_matches_active(
                expected,
                &turn.invocation.turn_id,
                self.active_assistant_id.as_deref(),
            ))
        .then_some(turn)
    }
}

fn steer_fingerprint(turn: &LoroPendingUserTurn) -> String {
    // RPC parsing has removed the transport timestamp and resolved the sender.
    let mut input = json!(turn);
    if input["inputBlocks"] == json!([{"type":"text","text":turn.prompt}]) {
        input["inputBlocks"] = json!([]);
    }
    input.sort_all_objects();
    hex::encode(Sha256::digest(input.to_string()))
}

pub(super) fn steer_invocation(
    turn: &LoroPendingUserTurn,
    requester: &str,
    signed_intent_verified: bool,
) -> FrozenTurnInvocation {
    FrozenTurnInvocation {
        turn_id: turn.turn_id.clone(),
        requester_user_id: requester.to_owned(),
        prompt_text: turn.prompt.clone(),
        source: TurnSourceKind::Human,
        adapter_id: "default".into(),
        mcp_selection_digest: "default".into(),
        signed_intent_verified,
        from_inbox: false,
    }
}

impl LoroSessionRunner {
    pub(crate) async fn steer_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        invocation: FrozenTurnInvocation,
    ) -> PortResult<SteerVerdict> {
        self.steer_session_targeted(workspace_id, session_id, invocation, None, None, None, None)
            .await
    }

    async fn resolve_steer_prompt_blocks(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: Option<&LoroMetaSessionInfo>,
        turn: &LoroPendingUserTurn,
    ) -> PortResult<Option<Vec<AcpPromptBlock>>> {
        if turn.input_blocks.is_empty() {
            return Ok(None);
        }
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);
        let cwd = self
            .existing_targets(workspace_id, session_id)
            .into_iter()
            .next()
            .and_then(|(_, slot)| slot.lock().warm.as_ref().map(|w| w.cwd.clone()))
            .unwrap_or_else(|| self.deps.default_cwd.clone());
        let e2ee_ctrl = self.local_e2ee_control.read().clone();
        let materialized = crate::attachments::materialize_turn_async(
            self.deps.clone(),
            self.attachments.clone(),
            e2ee_ctrl,
            workspace_id,
            session_id,
            &cwd,
            turn,
            workspace_encrypted,
        )
        .await;
        let effective_turn = &materialized.turn;
        let machine_owner_user_id = if workspace_encrypted
            || !effective_turn
                .input_blocks
                .iter()
                .any(|b| matches!(b["type"].as_str(), Some("local_attachment" | "image")))
        {
            None
        } else if let Some(meta_info) = meta {
            let dp = Arc::clone(&self.data_plane);
            let ws = workspace_id.clone();
            let key = format!("machine-{}", meta_info.machine_id);
            tokio::task::spawn_blocking(move || {
                dp.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &key, "ownerUserId"])
            })
            .await
            .warn_on_err("loro_runner.steer_attachment_owner_join")
            .and_then(|r| r.warn_on_err("loro_runner.steer_attachment_owner"))
            .flatten()
            .and_then(|v| v.as_str().map(ToOwned::to_owned))
        } else {
            None
        };
        let trust_port = self
            .e2ee_gateway
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .map(|gateway| gateway.trust_port());
        let prompt_owner_id: Option<String> = self
            .deps
            .backend
            .as_ref()
            .filter(|_| !lody_ports::is_local_workspace_id(&workspace_id.0))
            .and_then(|b| b.control_plane().cached_authenticated_user_id())
            .map(|u| u.0);
        let decorations = crate::prompt_provenance::resolve_turn_prompt_decorations(
            &self.data_plane,
            &self.deps.engine,
            &self.human_speakers,
            trust_port.as_ref(),
            workspace_id,
            session_id,
            &effective_turn.turn_id,
            &self.deps.machine_id.0,
            prompt_owner_id.as_deref(),
            workspace_encrypted,
        );
        let blocks = crate::loro_prompt_blocks::build_loro_prompt_blocks_with_decorations(
            &self.attachments,
            workspace_id,
            session_id,
            effective_turn,
            workspace_encrypted,
            machine_owner_user_id.as_deref(),
            &materialized.trusted_local_paths,
            &decorations,
        )
        .await?;
        let has_non_text = blocks
            .iter()
            .any(|b| !matches!(b, AcpPromptBlock::Text { .. }));
        let plain_same_text = matches!(
            blocks.as_slice(),
            [AcpPromptBlock::Text { text }] if text.trim() == turn.prompt.trim()
        );
        if has_non_text || !plain_same_text {
            Ok(Some(blocks))
        } else {
            Ok(None)
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one call carries the whole frozen steer request"
    )]
    pub(super) async fn steer_session_targeted(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        invocation: FrozenTurnInvocation,
        expected: Option<&str>,
        config: Option<&LoroPendingUserTurn>,
        prompt_blocks: Option<Vec<AcpPromptBlock>>,
        owned_attempt: Option<(&str, u64)>,
    ) -> PortResult<SteerVerdict> {
        let targets = self.existing_targets(workspace_id, session_id);
        let Some((_, slot)) = targets.into_iter().next() else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "session not active",
            ));
        };
        let (actions, port) = {
            let mut guard = slot.lock();
            // Session state may change while the peer obtains and verifies its proof.
            // Test the active turn and reserve the steer in the same critical section.
            if expected.is_some() || owned_attempt.is_some() {
                let Some(turn) = guard.steer_target(expected) else {
                    return Ok(SteerVerdict::NotApplied);
                };
                if let Some((execution, generation)) = owned_attempt {
                    if guard.active_assistant_id.as_deref() != Some(execution)
                        || turn.generation.0 != generation
                    {
                        return Ok(SteerVerdict::NotApplied);
                    }
                    // A legacy prompt can absorb its first owned input mid-run.
                    guard.input_owner =
                        Some((execution.to_owned(), invocation.requester_user_id.clone()));
                }
            }
            let port = guard.warm.as_ref().map(|w| Arc::clone(&w.port));
            let actions = self.step_locked(
                &mut guard,
                session_id,
                KernelEvent::RequestSteer { invocation },
                "request_steer",
            );
            (actions, port)
        };
        let is_roost = slot.lock().is_roost;
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        let mut pending_prompt_blocks = prompt_blocks;
        let mut verdict = SteerVerdict::NotApplied;
        let mut receipt = Ok(());
        for action in actions {
            match execute_or_classify_loro_action(&sink, &self.deps.clock, None, false, action)
                .await
            {
                LoroActionStep::SteerRejected { reason } => {
                    let kind = match reason {
                        "session_not_running" | "session_cancelling" => PortErrorKind::NotFound,
                        _ => PortErrorKind::Conflict,
                    };
                    return Err(PortError::new(kind, reason));
                }
                LoroActionStep::SendAgentSteer {
                    generation,
                    steer_turn_id,
                    prompt_text,
                } => {
                    // Reserve before calling the Agent. A failed write must release
                    // the kernel's pending replacement without offering any input.
                    let record = owned_attempt.is_none()
                        && (is_roost
                            || (config.is_some() && !self.is_workspace_encrypted(workspace_id)));
                    if record && port.is_some() {
                        receipt = self
                            .record_steer_attempt_started(
                                workspace_id,
                                session_id,
                                &steer_turn_id,
                                expected,
                                config,
                            )
                            .await;
                    }
                    let res = match &port {
                        Some(p) if receipt.is_ok() => {
                            let p_clone = Arc::clone(p);
                            let prompt = prompt_text.clone();
                            let blocks = pending_prompt_blocks.take();
                            let guard = owned_attempt.map(|(_, generation)| {
                                self.input_call_guard(
                                    workspace_id,
                                    session_id,
                                    &slot,
                                    &steer_turn_id,
                                    Some(generation),
                                )
                            });
                            let out = tokio::task::spawn_blocking(move || {
                                if let Some(check) = guard
                                    && let Err(reason) = check()
                                {
                                    return Ok(match reason {
                                        InputCallDenied::Canceled => SteerVerdict::NotApplied,
                                        InputCallDenied::Unverified => SteerVerdict::Unknown,
                                    });
                                }
                                match blocks {
                                    Some(blocks) => p_clone.steer_blocks(&blocks),
                                    None => p_clone.steer(&prompt),
                                }
                            })
                            .await
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                            if record && matches!(out, Ok(SteerVerdict::NotApplied)) {
                                receipt = self
                                    .settle_declined_steer(
                                        workspace_id,
                                        session_id,
                                        &steer_turn_id,
                                        is_roost,
                                    )
                                    .await;
                            }
                            out
                        }
                        _ => Ok(SteerVerdict::NotApplied),
                    };
                    let (v, outcome) = match res {
                        Ok(SteerVerdict::Applied) => (SteerVerdict::Applied, SteerOutcome::Applied),
                        Ok(SteerVerdict::NotApplied) => {
                            (SteerVerdict::NotApplied, SteerOutcome::NotApplied)
                        }
                        Ok(SteerVerdict::Unknown) | Err(_) => {
                            (SteerVerdict::Unknown, SteerOutcome::Unknown)
                        }
                    };
                    verdict = v;
                    // A delayed ACP verdict must not attach an input to the next generation.
                    {
                        let mut guard = slot.lock();
                        if guard.ownership_lost
                            || !matches!(
                                &guard.state.phase,
                                SessionPhase::Running(running)
                                    if running.generation == generation
                                        && matches!(&running.steer_flight, SteerFlightState::WaitingVerdict { replacement }
                                            if replacement.turn_id == steer_turn_id)
                            )
                        {
                            continue;
                        }
                        if outcome == SteerOutcome::Applied {
                            if let Some(turn) = config {
                                guard
                                    .active_turn_config
                                    .get_or_insert_default()
                                    .merge_steer(turn);
                            }
                            guard.absorbed_turn_ids.push(steer_turn_id.clone());
                            drop(self.step_locked(
                                &mut guard,
                                session_id,
                                KernelEvent::UserTurnBecameDurable {
                                    turn_id: steer_turn_id.clone(),
                                },
                                "steer_turn_durable",
                            ));
                        }
                        drop(self.step_locked(
                            &mut guard,
                            session_id,
                            KernelEvent::SteerVerdictReceived {
                                generation,
                                outcome,
                            },
                            "steer_verdict",
                        ));
                        if outcome == SteerOutcome::NotApplied {
                            Self::release_rejected_steer_inbox_turn_locked(
                                &mut guard,
                                &steer_turn_id,
                            );
                        }
                    }
                    if outcome == SteerOutcome::Applied && !is_roost && owned_attempt.is_none() {
                        sink.mark_applied_steer(&steer_turn_id).await;
                    }
                }
                LoroActionStep::Done
                | LoroActionStep::PrepareNewAgent { .. }
                | LoroActionStep::ReuseWarmAgent { .. }
                | LoroActionStep::RetireAgent { .. }
                | LoroActionStep::DetachAgentBackgroundCleanup { .. }
                | LoroActionStep::PublishRunningPresence { .. }
                | LoroActionStep::StartAgentPrompt { .. }
                | LoroActionStep::AppendAssistantOutput { .. }
                | LoroActionStep::AppendAssistantThought { .. }
                | LoroActionStep::PublishPermissionPrompt
                | LoroActionStep::ForwardPermissionReply { .. }
                | LoroActionStep::CancelPendingPermission { .. }
                | LoroActionStep::InterruptAgent
                | LoroActionStep::BeginSettling { .. }
                | LoroActionStep::FinalizeTurn { .. } => {}
            }
        }
        receipt?;
        Ok(verdict)
    }

    pub(crate) async fn steer_session_rpc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        turn: LoroPendingUserTurn,
        authority: &OfferAuthority,
    ) -> PortResult<SessionSteerRpcOutcome> {
        let (resolved_ws, meta) = self
            .resolve_steer_workspace_and_meta(workspace_id, session_id)
            .await?;
        let _steer_guard = self
            .steer_lock_for(&resolved_ws, session_id)
            .lock_owned()
            .await;
        if let Some(info) = meta.as_ref()
            && self.reserved_input(&resolved_ws, info, &turn.turn_id)?
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Input is already owned",
            ));
        }
        let is_roost = meta.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");
        let invocation = || {
            steer_invocation(
                &turn,
                turn.user_id.as_deref().unwrap_or("local-host"),
                *authority != OfferAuthority::Unverified,
            )
        };
        if let Some(ref info) = meta
            && (info.is_archived || info.is_deleted || info.machine_id != self.deps.machine_id.0)
        {
            return Ok(steer_rpc_outcome(false, false, "no-active-turn", None));
        }
        // A queued input can reach two devices before its history row arrives.
        // Reuse a receipt only for the same caller, payload and target.
        let tracked = meta.is_some() && !self.is_workspace_encrypted(&resolved_ws);
        if tracked {
            let fields = self.read_steer_meta(&resolved_ws, session_id).await?;
            let op_id = format!("steer:{}", turn.turn_id);
            if let Some(op) = fields
                .get("steerOperationLedger")
                .and_then(|ops| ops.get(&op_id))
                && op["phase"] != "prepared"
            {
                if op["inputFingerprint"].is_string()
                    && op["inputFingerprint"] == steer_fingerprint(&turn)
                    && op["expectedTurnId"] == expected_turn_id.unwrap_or_default()
                {
                    if op["delivery"] == "applied" {
                        return Ok(steer_rpc_outcome(true, false, "applied", None));
                    }
                    if !is_roost && op["delivery"] == "not_applied" {
                        return Ok(steer_rpc_outcome(
                            false,
                            op["status"] != "pending",
                            "no-active-turn",
                            None,
                        ));
                    }
                }
                // Older Roost records also encode ordinary fallback and Stop.
                if !is_roost || op["inputFingerprint"].is_string() {
                    return Ok(steer_rpc_outcome(false, true, "delivery-unknown", None));
                }
            }
            if !is_roost
                && fields
                    .get("steerTurnStatuses")
                    .and_then(|s| s.get(&turn.turn_id))
                    .is_some()
            {
                return Ok(steer_rpc_outcome(false, true, "delivery-unknown", None));
            }
        }
        if !is_roost {
            if let Err(reason) = self
                .prepare_steer_config_for_slot(
                    &resolved_ws,
                    session_id,
                    expected_turn_id,
                    &turn,
                    meta.as_ref(),
                )
                .await
            {
                return Ok(steer_rpc_outcome(false, false, "unsupported", Some(reason)));
            }
            let prompt_blocks = match self
                .resolve_steer_prompt_blocks(&resolved_ws, session_id, meta.as_ref(), &turn)
                .await
            {
                Ok(blocks) => blocks,
                Err(err) => {
                    return Ok(steer_rpc_outcome(
                        false,
                        false,
                        "unsupported",
                        Some(err.to_string()),
                    ));
                }
            };
            let res = self
                .steer_session_targeted(
                    &resolved_ws,
                    session_id,
                    invocation(),
                    expected_turn_id,
                    Some(&turn),
                    prompt_blocks,
                    None,
                )
                .await;
            if tracked && matches!(res, Ok(SteerVerdict::Applied)) {
                let fields = self.read_steer_meta(&resolved_ws, session_id).await?;
                self.upsert_steer_meta_status(
                    &resolved_ws,
                    session_id,
                    &fields,
                    &turn.turn_id,
                    expected_turn_id,
                    "promote",
                    Some(SteerVerdict::Applied),
                    None,
                )
                .await?;
            }
            return SessionSteerRpcOutcome::from_unowned_verdict_result(res);
        }

        let Some(meta_info) = meta else {
            return Ok(steer_rpc_outcome(false, false, "no-active-turn", None));
        };
        let slot_snapshot = self.snapshot_slot_for_steer(&resolved_ws, session_id);
        match slot_snapshot {
            SlotSteerSnapshot::IdleOrAbsent => {
                self.requeue_roost_undelivered_steer(
                    &resolved_ws,
                    session_id,
                    expected_turn_id,
                    &turn,
                    "no-active-turn",
                    authority,
                )
                .await
            }
            SlotSteerSnapshot::Preparing {
                turn_id,
                assistant_id,
            } => {
                let disposition = if expected_turn_matches_active(
                    expected_turn_id,
                    &turn_id,
                    assistant_id.as_deref(),
                ) {
                    "no-active-turn"
                } else {
                    "stale-turn"
                };
                self.requeue_roost_undelivered_steer(
                    &resolved_ws,
                    session_id,
                    expected_turn_id,
                    &turn,
                    disposition,
                    authority,
                )
                .await
            }
            SlotSteerSnapshot::Running {
                turn_id,
                assistant_id,
                cancelling,
                interrupt_cancel,
                warm_alive,
            } => {
                if turn_id == turn.turn_id {
                    return self
                        .inspect_roost_existing_steer_outcome(
                            &resolved_ws,
                            session_id,
                            &turn.turn_id,
                        )
                        .await;
                }
                if !expected_turn_matches_active(
                    expected_turn_id,
                    &turn_id,
                    assistant_id.as_deref(),
                ) {
                    return self
                        .requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "stale-turn",
                            authority,
                        )
                        .await;
                }
                if cancelling {
                    if !interrupt_cancel {
                        return self
                            .preserve_roost_canceled_steer(
                                &resolved_ws,
                                session_id,
                                expected_turn_id,
                                &turn.turn_id,
                            )
                            .await;
                    }
                    return self
                        .requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "no-active-turn",
                            authority,
                        )
                        .await;
                }
                if !warm_alive {
                    return self
                        .requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "no-active-turn",
                            authority,
                        )
                        .await;
                }

                if let Some(existing_outcome) = self
                    .check_roost_steer_already_decided(
                        &resolved_ws,
                        session_id,
                        &turn.turn_id,
                        "no-active-turn",
                    )
                    .await?
                {
                    return Ok(existing_outcome);
                }

                if let Err(reason) = self
                    .prepare_steer_config_for_slot(
                        &resolved_ws,
                        session_id,
                        expected_turn_id,
                        &turn,
                        Some(&meta_info),
                    )
                    .await
                {
                    let mut outcome = self
                        .requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "unsupported",
                            authority,
                        )
                        .await?;
                    if outcome.error.is_none() {
                        outcome.error = Some(reason);
                    }
                    return Ok(outcome);
                }

                let prompt_blocks = match self
                    .resolve_steer_prompt_blocks(&resolved_ws, session_id, Some(&meta_info), &turn)
                    .await
                {
                    Ok(blocks) => blocks,
                    Err(err) => {
                        let mut outcome = self
                            .requeue_roost_undelivered_steer(
                                &resolved_ws,
                                session_id,
                                expected_turn_id,
                                &turn,
                                "no-active-turn",
                                authority,
                            )
                            .await?;
                        if outcome.error.is_none() {
                            outcome.error = Some(err.to_string());
                        }
                        return Ok(outcome);
                    }
                };
                match self
                    .steer_session_targeted(
                        &resolved_ws,
                        session_id,
                        invocation(),
                        expected_turn_id,
                        Some(&turn),
                        prompt_blocks,
                        None,
                    )
                    .await
                {
                    Ok(SteerVerdict::Applied) => {
                        self.record_roost_steer_applied(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn.turn_id,
                        )
                        .await;
                        Ok(steer_rpc_outcome(true, false, "applied", None))
                    }
                    Ok(SteerVerdict::NotApplied) => {
                        self.requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "no-active-turn",
                            authority,
                        )
                        .await
                    }
                    Ok(SteerVerdict::Unknown) => {
                        self.record_roost_steer_delivery_unknown(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn.turn_id,
                        )
                        .await;
                        Ok(steer_rpc_outcome(false, true, "delivery-unknown", None))
                    }
                    Err(err) if err.kind == PortErrorKind::NotFound => {
                        self.requeue_roost_undelivered_steer(
                            &resolved_ws,
                            session_id,
                            expected_turn_id,
                            &turn,
                            "no-active-turn",
                            authority,
                        )
                        .await
                    }
                    Err(err) if err.kind == PortErrorKind::Conflict => {
                        if matches!(
                            err.message.as_str(),
                            "session_not_running" | "session_cancelling"
                        ) {
                            self.requeue_roost_undelivered_steer(
                                &resolved_ws,
                                session_id,
                                expected_turn_id,
                                &turn,
                                "no-active-turn",
                                authority,
                            )
                            .await
                        } else {
                            Ok(steer_rpc_outcome(false, false, "busy", Some(err.message)))
                        }
                    }
                    Err(err) => Err(err),
                }
            }
        }
    }

    async fn read_steer_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Map<String, Value>> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_owned();
        tokio::task::spawn_blocking(move || dp.read_session_meta_fields_map(&ws, &sid))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .map(Option::unwrap_or_default)
    }

    pub(super) async fn has_pending_roost_steer(
        &self,
        workspace_id: &WorkspaceId,
        info: &LoroMetaSessionInfo,
    ) -> bool {
        if info.history_backend.as_deref() != Some("roost") {
            return false;
        }
        self.read_steer_meta(workspace_id, &info.session_id)
            .await
            .is_ok_and(|fields| {
                fields
                    .get("steerTurnStatuses")
                    .and_then(Value::as_object)
                    .is_some_and(|statuses| {
                        statuses.values().any(|s| s.as_str() == Some("pending"))
                    })
            })
    }

    /// Recovers an orphaned local pre-ACP `pending_apply` turn under the execution
    /// steer lock without re-steering or modifying settled, active, or unknown turns.
    pub(crate) async fn recover_local_pre_acp_steer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: &LoroPendingUserTurn,
    ) -> PortResult<()> {
        let (resolved_ws, meta) = self
            .resolve_steer_workspace_and_meta(workspace_id, session_id)
            .await?;
        let Some(meta_info) = meta else {
            return Ok(());
        };
        if meta_info.history_backend.as_deref() != Some("roost")
            || meta_info.is_archived
            || meta_info.is_deleted
            || meta_info.machine_id != self.deps.machine_id.0
        {
            return Ok(());
        }
        let lock = self.steer_lock_for(&resolved_ws, session_id);
        let _steer_guard = lock.lock().await;
        if self.reserved_input(&resolved_ws, &meta_info, &turn.turn_id)? {
            return Ok(());
        }
        match self.snapshot_slot_for_steer(&resolved_ws, session_id) {
            SlotSteerSnapshot::Preparing { turn_id, .. }
            | SlotSteerSnapshot::Running { turn_id, .. }
                if turn_id == turn.turn_id =>
            {
                return Ok(());
            }
            SlotSteerSnapshot::IdleOrAbsent
            | SlotSteerSnapshot::Preparing { .. }
            | SlotSteerSnapshot::Running { .. } => {}
        }
        let (fields, entries) = self
            .read_roost_steer_meta_and_entries(&resolved_ws, session_id)
            .await?;
        let op_id = format!("steer:{}", turn.turn_id);
        let ledger_decided = fields
            .get("steerOperationLedger")
            .and_then(|l| l.get(&op_id))
            .filter(|op| op["phase"].as_str() != Some("prepared"));
        if ledger_decided.is_some_and(|op| {
            matches!(op["delivery"].as_str(), Some("applied" | "unknown"))
                || op["cancellationPolicy"].as_str() == Some("preserve")
        }) {
            return Ok(());
        }
        match classify_roost_history_steer(&fields, &entries, &resolved_ws, &turn.turn_id) {
            RoostHistorySteerState::PendingApply { .. }
            | RoostHistorySteerState::AlreadyPending => {
                let outcome = self
                    .requeue_roost_undelivered_steer(
                        &resolved_ws,
                        session_id,
                        None,
                        turn,
                        "no-active-turn",
                        &OfferAuthority::Unverified,
                    )
                    .await?;
                if outcome.disposition == "promotion-failed" {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        outcome
                            .error
                            .unwrap_or_else(|| "pending_apply promotion failed".to_string()),
                    ));
                }
                if outcome.applied || outcome.disposition != "no-active-turn" {
                    return Ok(());
                }
                let is_latest_user = entries
                    .iter()
                    .rev()
                    .find(|e| e["role"] == "user")
                    .and_then(|e| e["id"].as_str())
                    == Some(turn.turn_id.as_str());
                let latest_matches = fields.get("latestUserMsgId").and_then(Value::as_str)
                    == Some(turn.turn_id.as_str());
                if is_latest_user && !latest_matches {
                    let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                    let mut meta_patch = BTreeMap::new();
                    meta_patch.insert("latestUserMsgId".to_string(), json!(turn.turn_id));
                    meta_patch.insert("lastMessageAt".to_string(), json!(now_ms));
                    meta_patch.insert("lastActivityAt".to_string(), json!(now_ms));
                    let dp = Arc::clone(&self.data_plane);
                    let ws = resolved_ws.clone();
                    let sid = session_id.to_string();
                    tokio::task::spawn_blocking(move || {
                        dp.update_loro_session_meta_fields(&ws, &sid, &meta_patch)
                    })
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                    self.notify_room(&resolved_ws.0, DataPlaneRoom::Meta);
                }
            }
            RoostHistorySteerState::AwaitingHistory
            | RoostHistorySteerState::DeliveryUnknown
            | RoostHistorySteerState::AlreadySettled => {}
        }
        Ok(())
    }

    pub(crate) fn steer_lock_for(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Arc<AsyncMutex<()>> {
        let mut guard = self.steer_locks.lock();
        // Queue drains use this lock even for sessions that never Steer.
        // Only the map owns an idle lock. Holders and waiters retain an Arc.
        if guard.len() >= 64 {
            guard.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            guard
                .entry((workspace_id.0.clone(), session_id.to_string()))
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    pub(crate) async fn resolve_steer_workspace_and_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<(WorkspaceId, Option<LoroMetaSessionInfo>)> {
        let mut candidates: Vec<WorkspaceId> = Vec::new();
        let mut seen = BTreeSet::new();
        let mut push_ws = |ws: WorkspaceId| {
            if !ws.0.is_empty() && ws.0 != "*" && seen.insert(ws.0.clone()) {
                candidates.push(ws);
            }
        };
        if workspace_id.0 != "*" && !workspace_id.0.is_empty() {
            push_ws(workspace_id.clone());
        } else {
            for (ws, _) in self.existing_targets(workspace_id, session_id) {
                push_ws(ws);
            }
            for ws_id in self.known_workspace_ids() {
                push_ws(WorkspaceId(ws_id));
            }
            push_ws(WorkspaceId("local".to_string()));
        }
        let dp = Arc::clone(&self.data_plane);
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(
            move || -> PortResult<(WorkspaceId, Option<LoroMetaSessionInfo>)> {
                for ws in &candidates {
                    if let Some(meta) = dp.read_session_meta_entry(ws, &sid)? {
                        return Ok((ws.clone(), Some(meta)));
                    }
                }
                Ok((
                    candidates
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| WorkspaceId("local".to_string())),
                    None,
                ))
            },
        )
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    fn snapshot_slot_for_steer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> SlotSteerSnapshot {
        let Some((_, slot)) = self
            .existing_targets(workspace_id, session_id)
            .into_iter()
            .next()
        else {
            return SlotSteerSnapshot::IdleOrAbsent;
        };
        let guard = slot.lock();
        let assistant_id = guard.active_assistant_id.clone();
        match &guard.state.phase {
            SessionPhase::Preparing { invocation, .. } => SlotSteerSnapshot::Preparing {
                turn_id: invocation.turn_id.clone(),
                assistant_id,
            },
            SessionPhase::Running(running) => SlotSteerSnapshot::Running {
                turn_id: running.invocation.turn_id.clone(),
                assistant_id,
                cancelling: running.cancelling,
                interrupt_cancel: guard.interrupt_cancel,
                warm_alive: guard
                    .warm
                    .as_ref()
                    .is_some_and(|w| !w.exited.load(std::sync::atomic::Ordering::SeqCst)),
            },
            SessionPhase::Idle { .. } | SessionPhase::Settling { .. } | SessionPhase::Archived => {
                SlotSteerSnapshot::IdleOrAbsent
            }
        }
    }

    async fn read_roost_steer_meta_and_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<(Map<String, Value>, Vec<Value>)> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let fields = dp
                .read_session_meta_fields_map(&ws, &sid)?
                .unwrap_or_default();
            lody_telemetry::tracing::debug!(
                caller = "roost_steer::read_meta_and_entries",
                "roost_read_raw_entries caller"
            );
            let entries = dp.roost_read_raw_entries(&ws, &sid)?;
            Ok((fields, entries))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn inspect_roost_existing_steer_outcome(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_turn_id: &str,
    ) -> PortResult<SessionSteerRpcOutcome> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        let tid = user_turn_id.to_string();
        tokio::task::spawn_blocking(move || {
            inspect_roost_existing_steer_outcome_sync(dp.as_ref(), &ws, &sid, &tid)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    async fn check_roost_steer_already_decided(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_turn_id: &str,
        fallback_disposition: &'static str,
    ) -> PortResult<Option<SessionSteerRpcOutcome>> {
        let (fields, entries) = self
            .read_roost_steer_meta_and_entries(workspace_id, session_id)
            .await?;
        let op_id = format!("steer:{user_turn_id}");
        if let Some(op) = fields
            .get("steerOperationLedger")
            .and_then(|l| l.get(&op_id))
            && op["phase"].as_str() != Some("prepared")
        {
            return Ok(Some(match op["delivery"].as_str() {
                Some("applied") => steer_rpc_outcome(true, false, "applied", None),
                Some("unknown") => steer_rpc_outcome(false, true, "delivery-unknown", None),
                _ if op["cancellationPolicy"].as_str() == Some("preserve") => {
                    steer_rpc_outcome(false, true, "stale-turn", None)
                }
                _ => {
                    self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                    steer_rpc_outcome(false, true, fallback_disposition, None)
                }
            }));
        }
        match classify_roost_history_steer(&fields, &entries, workspace_id, user_turn_id) {
            RoostHistorySteerState::DeliveryUnknown => Ok(Some(steer_rpc_outcome(
                false,
                true,
                "delivery-unknown",
                None,
            ))),
            RoostHistorySteerState::AlreadySettled => Ok(Some(steer_rpc_outcome(
                false,
                true,
                fallback_disposition,
                None,
            ))),
            RoostHistorySteerState::AlreadyPending => {
                self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                Ok(Some(steer_rpc_outcome(
                    false,
                    true,
                    fallback_disposition,
                    None,
                )))
            }
            RoostHistorySteerState::AwaitingHistory
            | RoostHistorySteerState::PendingApply { .. } => Ok(None),
        }
    }

    async fn requeue_roost_undelivered_steer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        turn: &LoroPendingUserTurn,
        reject_disposition: &'static str,
        authority: &OfferAuthority,
    ) -> PortResult<SessionSteerRpcOutcome> {
        let (fields, entries) = self
            .read_roost_steer_meta_and_entries(workspace_id, session_id)
            .await?;
        let op_id = format!("steer:{}", turn.turn_id);
        if let Some(op) = fields
            .get("steerOperationLedger")
            .and_then(|l| l.get(&op_id))
            && op["phase"].as_str() != Some("prepared")
        {
            match op["delivery"].as_str() {
                Some("applied") => return Ok(steer_rpc_outcome(true, false, "applied", None)),
                Some("unknown") => {
                    return Ok(steer_rpc_outcome(false, true, "delivery-unknown", None));
                }
                _ if op["cancellationPolicy"].as_str() == Some("preserve") => {
                    return Ok(steer_rpc_outcome(false, true, "stale-turn", None));
                }
                _ => {
                    // Already promoted/settled as not_applied; only repair any untouched pending_apply row
                    // and wake drain if still awaiting execution, never resurrecting a started/terminal turn.
                    if let RoostHistorySteerState::PendingApply { updated_entry } =
                        classify_roost_history_steer(&fields, &entries, workspace_id, &turn.turn_id)
                    {
                        if let Err(err) = self
                            .persist_roost_entry_update(workspace_id, session_id, updated_entry)
                            .await
                        {
                            return Ok(steer_rpc_outcome(
                                false,
                                true,
                                "promotion-failed",
                                Some(err.to_string()),
                            ));
                        }
                        self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                    } else if matches!(
                        classify_roost_history_steer(
                            &fields,
                            &entries,
                            workspace_id,
                            &turn.turn_id
                        ),
                        RoostHistorySteerState::AlreadyPending
                    ) {
                        self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                    }
                    return Ok(steer_rpc_outcome(false, true, reject_disposition, None));
                }
            }
        }

        let hist_state =
            classify_roost_history_steer(&fields, &entries, workspace_id, &turn.turn_id);
        match hist_state {
            RoostHistorySteerState::DeliveryUnknown => {
                Ok(steer_rpc_outcome(false, true, "delivery-unknown", None))
            }
            RoostHistorySteerState::AlreadySettled => {
                Ok(steer_rpc_outcome(false, true, reject_disposition, None))
            }
            RoostHistorySteerState::AlreadyPending => {
                if let Err(err) = self
                    .upsert_steer_meta_status(
                        workspace_id,
                        session_id,
                        &fields,
                        &turn.turn_id,
                        expected_turn_id,
                        "promote",
                        Some(SteerVerdict::NotApplied),
                        None,
                    )
                    .await
                {
                    return Ok(steer_rpc_outcome(
                        false,
                        true,
                        "promotion-failed",
                        Some(err.to_string()),
                    ));
                }
                self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                Ok(steer_rpc_outcome(false, true, reject_disposition, None))
            }
            RoostHistorySteerState::PendingApply { updated_entry } => {
                if let Err(err) = self
                    .persist_roost_entry_update(workspace_id, session_id, updated_entry)
                    .await
                {
                    return Ok(steer_rpc_outcome(
                        false,
                        true,
                        "promotion-failed",
                        Some(err.to_string()),
                    ));
                }
                if let Err(err) = self
                    .upsert_steer_meta_status(
                        workspace_id,
                        session_id,
                        &fields,
                        &turn.turn_id,
                        expected_turn_id,
                        "promote",
                        Some(SteerVerdict::NotApplied),
                        None,
                    )
                    .await
                {
                    return Ok(steer_rpc_outcome(
                        false,
                        true,
                        "promotion-failed",
                        Some(err.to_string()),
                    ));
                }
                self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                Ok(steer_rpc_outcome(false, true, reject_disposition, None))
            }
            RoostHistorySteerState::AwaitingHistory => {
                if let Err(err) = self
                    .upsert_steer_meta_status(
                        workspace_id,
                        session_id,
                        &fields,
                        &turn.turn_id,
                        expected_turn_id,
                        "promote",
                        Some(SteerVerdict::NotApplied),
                        None,
                    )
                    .await
                {
                    return Ok(steer_rpc_outcome(
                        false,
                        true,
                        "promotion-failed",
                        Some(err.to_string()),
                    ));
                }
                if !turn.prompt.trim().is_empty() || !turn.input_blocks.is_empty() {
                    drop(self.offer_rpc_turn_with_verification(
                        workspace_id,
                        session_id,
                        turn.clone(),
                        None,
                        authority.clone(),
                    )?);
                } else {
                    self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
                }
                Ok(steer_rpc_outcome(false, true, reject_disposition, None))
            }
        }
    }

    async fn preserve_roost_canceled_steer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        user_turn_id: &str,
    ) -> PortResult<SessionSteerRpcOutcome> {
        let (fields, _) = self
            .read_roost_steer_meta_and_entries(workspace_id, session_id)
            .await?;
        self.upsert_steer_meta_status(
            workspace_id,
            session_id,
            &fields,
            user_turn_id,
            expected_turn_id,
            "preserve",
            Some(SteerVerdict::NotApplied),
            None,
        )
        .await
        .log_warn_if_err("roost_steer.preserve_meta");
        Ok(steer_rpc_outcome(
            false,
            true,
            "stale-turn",
            Some("The target turn was cancelled without promoting pending input".to_string()),
        ))
    }

    async fn record_steer_attempt_started(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_turn_id: &str,
        expected_turn_id: Option<&str>,
        turn: Option<&LoroPendingUserTurn>,
    ) -> PortResult<()> {
        let fields = self.read_steer_meta(workspace_id, session_id).await?;
        self.upsert_steer_meta_status(
            workspace_id,
            session_id,
            &fields,
            user_turn_id,
            expected_turn_id,
            "promote",
            None,
            turn,
        )
        .await
    }

    async fn settle_declined_steer(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_turn_id: &str,
        is_roost: bool,
    ) -> PortResult<()> {
        let mut fields = self.read_steer_meta(workspace_id, session_id).await?;
        let op_id = format!("steer:{user_turn_id}");
        let Some(op) = fields
            .get("steerOperationLedger")
            .and_then(|ops| ops.get(&op_id))
        else {
            return Ok(());
        };
        if op["phase"] != "dispatched" || op["delivery"] != "unknown" {
            return Ok(());
        }
        if !is_roost {
            // Only the Loro caller can promote the follow-up. A lost refusal
            // must not look like an activation during read-only recovery.
            return self
                .upsert_steer_meta_status(
                    workspace_id,
                    session_id,
                    &fields,
                    user_turn_id,
                    None,
                    "preserve",
                    Some(SteerVerdict::NotApplied),
                    None,
                )
                .await;
        }
        // Roost requeues under the same lock and records its own decision.
        let Some(Value::Object(mut ledger)) = fields.remove("steerOperationLedger") else {
            return Ok(());
        };
        ledger.remove(&op_id);
        let mut meta_updates = BTreeMap::new();
        if let Some(Value::Object(mut statuses)) = fields.remove("steerTurnStatuses")
            && statuses.get(user_turn_id).and_then(Value::as_str) == Some("delivery_unknown")
        {
            statuses.remove(user_turn_id);
            meta_updates.insert("steerTurnStatuses".to_string(), Value::Object(statuses));
        }
        meta_updates.insert("steerOperationLedger".to_string(), Value::Object(ledger));
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            dp.update_loro_session_meta_fields(&ws, &sid, &meta_updates)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
        Ok(())
    }

    pub(crate) async fn record_roost_steer_not_applied(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        user_turn_id: &str,
    ) {
        if let Ok(fields) = self.read_steer_meta(workspace_id, session_id).await {
            self.upsert_steer_meta_status(
                workspace_id,
                session_id,
                &fields,
                user_turn_id,
                expected_turn_id,
                "promote",
                Some(SteerVerdict::NotApplied),
                None,
            )
            .await
            .log_warn_if_err("roost_steer.mark_not_applied_meta");
        }
    }

    pub(crate) async fn record_roost_steer_applied(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        user_turn_id: &str,
    ) {
        if let Ok((fields, entries)) = self
            .read_roost_steer_meta_and_entries(workspace_id, session_id)
            .await
        {
            if let Some(mut entry) = entries
                .into_iter()
                .rev()
                .find(|e| e["role"] == "user" && e["id"].as_str() == Some(user_turn_id))
                && matches!(
                    entry["status"].as_str(),
                    Some("pending_apply" | "processing")
                )
            {
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("status".to_string(), json!("processing"));
                    obj.insert("read".to_string(), json!(true));
                    let ic = obj
                        .entry("inputConfig".to_string())
                        .or_insert_with(|| json!({}));
                    if let Some(ic_obj) = ic.as_object_mut() {
                        ic_obj.insert("_lodyDeliveryKind".to_string(), json!("steer"));
                    }
                }
                self.persist_roost_entry_update(workspace_id, session_id, entry)
                    .await
                    .log_warn_if_err("roost_steer.mark_applied_entry");
            }
            self.upsert_steer_meta_status(
                workspace_id,
                session_id,
                &fields,
                user_turn_id,
                expected_turn_id,
                "promote",
                Some(SteerVerdict::Applied),
                None,
            )
            .await
            .log_warn_if_err("roost_steer.mark_applied_meta");
        }
    }

    pub(crate) async fn record_roost_steer_delivery_unknown(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        user_turn_id: &str,
    ) {
        if let Ok((fields, entries)) = self
            .read_roost_steer_meta_and_entries(workspace_id, session_id)
            .await
        {
            if let Some(mut entry) = entries
                .into_iter()
                .rev()
                .find(|e| e["role"] == "user" && e["id"].as_str() == Some(user_turn_id))
                && matches!(
                    entry["status"].as_str(),
                    Some("pending_apply" | "processing")
                )
            {
                if let Some(obj) = entry.as_object_mut() {
                    obj.insert("status".to_string(), json!("delivery_unknown"));
                    obj.insert("read".to_string(), json!(true));
                }
                self.persist_roost_entry_update(workspace_id, session_id, entry)
                    .await
                    .log_warn_if_err("roost_steer.mark_unknown_entry");
            }
            self.upsert_steer_meta_status(
                workspace_id,
                session_id,
                &fields,
                user_turn_id,
                expected_turn_id,
                "promote",
                Some(SteerVerdict::Unknown),
                None,
            )
            .await
            .log_warn_if_err("roost_steer.mark_unknown_meta");
        }
    }

    async fn persist_roost_entry_update(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: Value,
    ) -> PortResult<()> {
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || dp.roost_upsert_raw_entry(&ws, &sid, &entry))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        if let Some(cb) = self.roost_mutated.read().clone() {
            cb(workspace_id, session_id);
        }
        self.notify_room(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn upsert_steer_meta_status(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        existing_fields: &Map<String, Value>,
        user_turn_id: &str,
        expected_turn_id: Option<&str>,
        cancellation_policy: &str,
        verdict: Option<SteerVerdict>,
        turn: Option<&LoroPendingUserTurn>,
    ) -> PortResult<()> {
        let (phase, delivery, status) = match verdict {
            None => ("dispatched", "unknown", "delivery_unknown"),
            Some(SteerVerdict::Applied) => ("submitted", "applied", "processing"),
            Some(SteerVerdict::NotApplied) => ("settled", "not_applied", "pending"),
            Some(SteerVerdict::Unknown) => ("settled", "unknown", "delivery_unknown"),
        };
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let op_id = format!("steer:{user_turn_id}");

        let mut statuses = existing_fields
            .get("steerTurnStatuses")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        // Finalization can win the race with a delayed application acknowledgement.
        let (phase, status) = match existing_fields
            .get("steerTurnStatuses")
            .and_then(|values| values[user_turn_id].as_str())
        {
            Some(done @ ("handled" | "failed" | "canceled")) => ("settled", done),
            _ => (phase, status),
        };
        if cancellation_policy == "preserve" {
            statuses.remove(user_turn_id);
        } else {
            statuses.insert(user_turn_id.to_string(), json!(status));
        }

        let mut ledger = existing_fields
            .get("steerOperationLedger")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let existing_expected = ledger
            .get(&op_id)
            .and_then(|v| v.get("expectedTurnId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let resolved_expected = expected_turn_id
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or(existing_expected)
            .unwrap_or_default();
        let mut operation = json!({
            "operationId": op_id,
            "userTurnId": user_turn_id,
            "expectedTurnId": resolved_expected,
            "cancellationPolicy": cancellation_policy,
            "phase": phase,
            "delivery": delivery,
            "status": status,
            "updatedAt": now_ms,
        });
        if let Some(turn) = turn.filter(|_| !self.is_workspace_encrypted(workspace_id)) {
            operation["inputFingerprint"] = json!(steer_fingerprint(turn));
        } else if let Some(digest) = ledger
            .get(&op_id)
            .and_then(|record| record.get("inputFingerprint"))
        {
            operation["inputFingerprint"] = digest.clone();
        }
        ledger.insert(op_id, operation);

        let mut meta_updates = BTreeMap::new();
        meta_updates.insert("steerTurnStatuses".to_string(), Value::Object(statuses));
        meta_updates.insert("steerOperationLedger".to_string(), Value::Object(ledger));

        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            dp.update_loro_session_meta_fields(&ws, &sid, &meta_updates)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
        Ok(())
    }
}

pub(super) fn clear_slot_active_assistant_id(slot: &Arc<parking_lot::Mutex<SessionSlot>>) {
    let mut guard = slot.lock();
    guard.active_assistant_id = None;
    guard.active_turn_config = None;
}

fn steer_rpc_outcome(
    applied: bool,
    recovery_owned: bool,
    disposition: &'static str,
    error: Option<String>,
) -> SessionSteerRpcOutcome {
    SessionSteerRpcOutcome {
        applied,
        recovery_owned,
        disposition,
        error,
    }
}

pub(super) fn expected_turn_matches_active(
    expected_turn_id: Option<&str>,
    active_turn_id: &str,
    active_assistant_id: Option<&str>,
) -> bool {
    let Some(exp) = expected_turn_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    turn_id_matches_target(active_turn_id, exp)
        || active_assistant_id.is_some_and(|aid| aid == exp || turn_id_matches_target(aid, exp))
}

fn classify_roost_history_steer(
    fields: &Map<String, Value>,
    entries: &[Value],
    workspace_id: &WorkspaceId,
    user_turn_id: &str,
) -> RoostHistorySteerState {
    if fields
        .get("steerTurnStatuses")
        .and_then(|m| m.get(user_turn_id))
        .and_then(Value::as_str)
        == Some("delivery_unknown")
    {
        return RoostHistorySteerState::DeliveryUnknown;
    }

    let copies: Vec<&Value> = entries
        .iter()
        .filter(|e| e["role"] == "user" && e["id"].as_str() == Some(user_turn_id))
        .collect();

    if copies
        .iter()
        .any(|c| c["status"].as_str() == Some("delivery_unknown"))
    {
        return RoostHistorySteerState::DeliveryUnknown;
    }

    let handled_by_meta = fields.get("lastHandledUserMsgId").and_then(Value::as_str)
        == Some(user_turn_id)
        || fields
            .get("settledActivationUserMsgId")
            .and_then(Value::as_str)
            == Some(user_turn_id)
        || fields
            .get("lastMissingHistoryUserMsgId")
            .and_then(Value::as_str)
            == Some(user_turn_id)
        || fields
            .get("missingHistoryUserMsgIds")
            .and_then(|m| m.get(user_turn_id))
            .and_then(Value::as_bool)
            == Some(true)
        || fields.get("lastCanceledTurn").and_then(Value::as_str) == Some(user_turn_id);
    let fenced_in_import = fields.get("importFence").is_some_and(|f| {
        f["workspaceId"].as_str() == Some(workspace_id.0.as_str())
            && f["turnIds"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(user_turn_id)))
    });
    let completed_by_assistant = entries.iter().any(|e| {
        e["role"] == "assistant"
            && e["userTurnId"].as_str() == Some(user_turn_id)
            && (e["finished"].as_bool() == Some(true) || e["endedAt"].is_number())
    });
    let vetoed_status = copies.iter().any(|c| {
        !matches!(
            c["status"].as_str(),
            Some("pending_apply" | "pending" | "seen")
        )
    });

    if handled_by_meta || fenced_in_import || completed_by_assistant || vetoed_status {
        return RoostHistorySteerState::AlreadySettled;
    }

    let Some(canonical) = copies.last().copied() else {
        return RoostHistorySteerState::AwaitingHistory;
    };
    match canonical["status"].as_str() {
        Some("pending_apply") => {
            let mut updated = canonical.clone();
            if let Some(obj) = updated.as_object_mut() {
                obj.insert("status".to_string(), json!("pending"));
                obj.insert("read".to_string(), json!(false));
            }
            RoostHistorySteerState::PendingApply {
                updated_entry: updated,
            }
        }
        Some("pending" | "seen") => RoostHistorySteerState::AlreadyPending,
        _ => RoostHistorySteerState::AlreadySettled,
    }
}

fn inspect_roost_existing_steer_outcome_sync(
    dp: &dyn lody_ports::DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    user_turn_id: &str,
) -> PortResult<SessionSteerRpcOutcome> {
    let fields = dp
        .read_session_meta_fields_map(workspace_id, session_id)?
        .unwrap_or_default();
    let op_id = format!("steer:{user_turn_id}");
    if let Some(op) = fields
        .get("steerOperationLedger")
        .and_then(|l| l.get(&op_id))
    {
        if op["delivery"].as_str() == Some("applied") {
            return Ok(steer_rpc_outcome(true, false, "applied", None));
        }
        if op["delivery"].as_str() == Some("unknown") {
            return Ok(steer_rpc_outcome(false, true, "delivery-unknown", None));
        }
        if op["cancellationPolicy"].as_str() == Some("preserve") {
            return Ok(steer_rpc_outcome(false, true, "stale-turn", None));
        }
        return Ok(steer_rpc_outcome(false, true, "no-active-turn", None));
    }
    let steered = match dp.roost_read_raw_entry(workspace_id, session_id, user_turn_id)? {
        None => false,
        Some(e) if e["role"] == "user" => {
            e["inputConfig"]["_lodyDeliveryKind"].as_str() == Some("steer")
        }
        // Preserve legacy `role == "user"` reverse scan if a non-user entry reused this id.
        Some(_) => {
            lody_telemetry::tracing::debug!(
                session_id,
                caller = "roost_steer_inspect",
                "roost_read_raw_entries caller"
            );
            dp.roost_read_raw_entries(workspace_id, session_id)?
                .iter()
                .rev()
                .find(|e| e["role"] == "user" && e["id"].as_str() == Some(user_turn_id))
                .is_some_and(|e| e["inputConfig"]["_lodyDeliveryKind"].as_str() == Some("steer"))
        }
    };
    if steered {
        Ok(steer_rpc_outcome(true, false, "applied", None))
    } else {
        Ok(steer_rpc_outcome(false, true, "no-active-turn", None))
    }
}

#[cfg(test)]
mod inspect_steer_outcome_tests {
    use super::*;
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
        LoroSessionDocMutation,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingDp {
        meta: Option<Map<String, Value>>,
        entries: Vec<Value>,
        point_calls: AtomicUsize,
        full_calls: AtomicUsize,
    }

    impl DataPlaneSyncPort for CountingDp {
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
        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            _: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<Map<String, Value>>> {
            Ok(self.meta.clone())
        }
        fn roost_read_raw_entry(
            &self,
            _: &WorkspaceId,
            _: &str,
            entry_id: &str,
        ) -> PortResult<Option<Value>> {
            self.point_calls.fetch_add(1, Ordering::SeqCst);
            Ok(self
                .entries
                .iter()
                .rev()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(entry_id))
                .cloned())
        }
        fn roost_read_raw_entries(&self, _: &WorkspaceId, _: &str) -> PortResult<Vec<Value>> {
            self.full_calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.entries.clone())
        }
    }

    #[test]
    fn ledger_hit_skips_roost_and_point_lookup_preserves_role_collision_fallback() {
        let ws = WorkspaceId("ws-steer-point".into());
        let ledger_meta = json!({
            "steerOperationLedger": { "steer:u1": { "delivery": "applied" } }
        })
        .as_object()
        .cloned();
        let dp = CountingDp {
            meta: ledger_meta,
            entries: vec![],
            point_calls: AtomicUsize::new(0),
            full_calls: AtomicUsize::new(0),
        };
        let out = inspect_roost_existing_steer_outcome_sync(&dp, &ws, "s1", "u1").unwrap();
        assert_eq!((out.applied, out.disposition), (true, "applied"));
        assert_eq!(dp.point_calls.load(Ordering::SeqCst), 0);
        assert_eq!(dp.full_calls.load(Ordering::SeqCst), 0);

        let steer_entry = json!({
            "id": "u2",
            "role": "user",
            "inputConfig": { "_lodyDeliveryKind": "steer" }
        });
        let dp = CountingDp {
            meta: None,
            entries: vec![steer_entry.clone()],
            point_calls: AtomicUsize::new(0),
            full_calls: AtomicUsize::new(0),
        };
        let out = inspect_roost_existing_steer_outcome_sync(&dp, &ws, "s1", "u2").unwrap();
        assert_eq!((out.applied, out.disposition), (true, "applied"));
        assert_eq!(dp.point_calls.load(Ordering::SeqCst), 1);
        assert_eq!(dp.full_calls.load(Ordering::SeqCst), 0);

        let dp = CountingDp {
            meta: None,
            entries: vec![steer_entry.clone()],
            point_calls: AtomicUsize::new(0),
            full_calls: AtomicUsize::new(0),
        };
        let out = inspect_roost_existing_steer_outcome_sync(&dp, &ws, "s1", "missing").unwrap();
        assert_eq!((out.applied, out.disposition), (false, "no-active-turn"));
        assert_eq!(dp.point_calls.load(Ordering::SeqCst), 1);
        assert_eq!(dp.full_calls.load(Ordering::SeqCst), 0);

        // Non-user entry reusing `u2` falls back to full reverse scan to match legacy `role == "user"`.
        let dp = CountingDp {
            meta: None,
            entries: vec![steer_entry, json!({ "id": "u2", "role": "assistant" })],
            point_calls: AtomicUsize::new(0),
            full_calls: AtomicUsize::new(0),
        };
        let out = inspect_roost_existing_steer_outcome_sync(&dp, &ws, "s1", "u2").unwrap();
        assert_eq!((out.applied, out.disposition), (true, "applied"));
        assert_eq!(dp.point_calls.load(Ordering::SeqCst), 1);
        assert_eq!(dp.full_calls.load(Ordering::SeqCst), 1);
    }
}
