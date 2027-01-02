//! Drives queue handoff at the owning daemon. RPC and the normal Session drain
//! share the same durable claim. No client receipt is needed to finish a claim.
use super::{DataPlaneRoom, LoroSessionRunner, PortResult, WorkspaceId, WorkspaceSecurityMode};
use crate::{
    DaemonRuntime,
    kernel_action_exec::{InputCallDenied, SessionSlot},
};
use lody_ports::{
    LoroPendingUserTurn, LoroSessionDocMutation, PortError, PortErrorKind, VerifiedPrincipal,
    input_queue::{
        DeliveryVerdict, QueueCommand, QueueContext, QueueProgress, QueueReceipt, QueueRequest,
        QueueStep,
    },
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

impl DaemonRuntime {
    pub(crate) fn session_queue_operation(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        let request: QueueRequest = serde_json::from_value(params)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "Invalid queue request"))?;
        if !matches!(
            caller,
            VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::ConnectedMember { .. }
        ) || caller
            .effective_user_id()
            .is_none_or(|id| id.0 != request.user_id)
            || request.machine_id != self.deps.machine_id.0
            || request.user_id.trim().is_empty()
            || request.session_id.trim().is_empty()
            || !matches!(
                self.resolve_workspace_mode(ws)?,
                WorkspaceSecurityMode::Plaintext
            )
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Queue operation outside owner scope",
            ));
        }
        self.ensure_connected_member_plaintext_workspace(caller, ws)?;
        if let QueueCommand::Dispatch {
            input_id,
            body,
            expected_turn_id: Some(_),
            ..
        } = &request.command
        {
            lody_app::enforce_command_policy(
                caller,
                &lody_app::AppCommand::SteerTurn {
                    workspace_id: ws.clone(),
                    session_id: lody_ports::SessionId(request.session_id.clone()),
                    turn_id: lody_ports::TurnId(input_id.clone()),
                    prompt: body.acp_session_config["prompt"]
                        .as_str()
                        .unwrap_or_default()
                        .into(),
                },
            )?;
        }
        let runner = self
            .loro_runner
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("sessionQueueOperations"))?;
        self.block_on_sync("Queue runner unavailable", async {
            let receipt = runner.decide_queue_operation(ws, &request).await?;
            Ok(json!({
                "type": "session/queue-operation_response",
                "sessionId": request.session_id,
                "receipt": receipt
            }))
        })
    }
}

type PendingHandoffKey = (String, String, String);

/// A handoff that is waiting for the session lock. It only clears the marker it
/// set itself: once released, the marker may belong to a newer waiter.
struct PendingHandoff {
    pending: Arc<parking_lot::Mutex<std::collections::BTreeSet<PendingHandoffKey>>>,
    key: PendingHandoffKey,
    held: bool,
}

impl PendingHandoff {
    fn held(
        pending: &Arc<parking_lot::Mutex<std::collections::BTreeSet<PendingHandoffKey>>>,
        key: PendingHandoffKey,
    ) -> Self {
        Self {
            pending: Arc::clone(pending),
            key,
            held: true,
        }
    }

    fn release(&mut self) {
        if std::mem::take(&mut self.held) {
            self.pending.lock().remove(&self.key);
        }
    }

    fn try_hold(&mut self) -> bool {
        self.held = self.pending.lock().insert(self.key.clone());
        self.held
    }
}

impl Drop for PendingHandoff {
    fn drop(&mut self) {
        self.release();
    }
}

impl LoroSessionRunner {
    pub(crate) fn queue_step(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        user: &str,
        step: QueueStep<'_>,
    ) -> PortResult<QueueProgress> {
        if self.shutdown_token.is_cancelled()
            || !matches!(
                crate::cloud_mounts::resolve_workspace_mode(self.deps.engine.as_ref(), ws)?,
                WorkspaceSecurityMode::Plaintext
            )
        {
            return Err(PortError::capability_unavailable("sessionQueueOperations"));
        }
        self.data_plane.session_input_queue(
            &QueueContext {
                workspace_id: ws,
                session_id: sid,
                user_id: user,
                machine_id: &self.deps.machine_id.0,
                now_ms: self.deps.clock.now_epoch_ms().as_u64(),
                timestamp: &self.deps.clock.now_iso_utc(),
            },
            step,
        )
    }

    // Attachment and config preparation, or waiting for a blocking worker,
    // can outlive this Session's owner. Check in that worker, after the last
    // await. Never hold the slot lock while reading storage or calling ACP.
    pub(super) fn input_call_guard(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        slot: &std::sync::Arc<parking_lot::Mutex<super::SessionSlot>>,
        input_id: &str,
        generation: Option<u64>,
    ) -> impl FnOnce() -> Result<(), InputCallDenied> + Send + 'static {
        let runner = self.clone();
        let ws = ws.clone();
        let sid = sid.to_owned();
        let input_id = input_id.to_owned();
        let slot = slot.clone();
        let owner = slot.lock().input_owner.clone();
        move || {
            let Some((execution_id, user)) = owner.as_ref() else {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid,
                    turn_id = %input_id,
                    reason = "missing_input_owner",
                    step = "input_guard_denied",
                    "turn_dispatch_step"
                );
                return Err(InputCallDenied::Unverified);
            };
            let check = match runner.queue_step(
                &ws,
                &sid,
                user,
                QueueStep::VerifySubmission {
                    input_id: &input_id,
                    execution_id,
                    generation,
                },
            ) {
                Ok(check) => check,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws.0,
                        session_id = %sid,
                        turn_id = %input_id,
                        execution_id = %execution_id,
                        error = %err,
                        reason = "verify_submission_error",
                        step = "input_guard_denied",
                        "turn_dispatch_step"
                    );
                    return Err(InputCallDenied::Unverified);
                }
            };
            let s = slot.lock();
            if check.receipt.is_none()
                || runner.shutdown_token.is_cancelled()
                || s.ownership_lost
                || s.stopping
                || s.input_owner != owner
                || s.active_assistant_id.as_ref() != Some(execution_id)
                || !matches!(&s.state.phase, lody_kernel::SessionPhase::Running(r)
                    if generation.is_none_or(|g| r.generation.0 == g))
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid,
                    turn_id = %input_id,
                    execution_id = %execution_id,
                    has_receipt = check.receipt.is_some(),
                    shutdown = runner.shutdown_token.is_cancelled(),
                    ownership_lost = s.ownership_lost,
                    stopping = s.stopping,
                    owner_changed = s.input_owner != owner,
                    assistant_changed = s.active_assistant_id.as_ref() != Some(execution_id),
                    phase = s.state.phase.name(),
                    reason = "slot_or_receipt_mismatch",
                    step = "input_guard_denied",
                    "turn_dispatch_step"
                );
                return Err(InputCallDenied::Unverified);
            }
            if check.submission_canceled || s.turn_cancel.is_cancelled() || s.state.is_cancelling()
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid,
                    turn_id = %input_id,
                    submission_canceled = check.submission_canceled,
                    turn_cancel = s.turn_cancel.is_cancelled(),
                    phase_cancelling = s.state.is_cancelling(),
                    reason = "canceled",
                    step = "input_guard_denied",
                    "turn_dispatch_step"
                );
                return Err(InputCallDenied::Canceled);
            }
            Ok(())
        }
    }

    pub(crate) fn reserved_input(
        &self,
        ws: &WorkspaceId,
        meta: &lody_ports::LoroMetaSessionInfo,
        id: &str,
    ) -> PortResult<bool> {
        // Meta can predate a concurrent first claim. Its queue timestamp is
        // a wake-up hint, never proof that a legacy call owns this ID.
        if self.is_workspace_encrypted(ws)
            || meta.machine_id != self.deps.machine_id.0
            || meta.is_archived
            || meta.is_deleted
        {
            return Ok(false);
        }
        let Some(user) = meta.owner_user_id.as_deref() else {
            return Ok(false);
        };
        Ok(self
            .queue_step(
                ws,
                &meta.session_id,
                user,
                QueueStep::Lookup { input_id: id },
            )?
            .receipt
            .is_some())
    }

    pub(crate) async fn decide_queue_operation(
        &self,
        ws: &WorkspaceId,
        request: &QueueRequest,
    ) -> PortResult<QueueReceipt> {
        let sid = request.session_id.as_str();
        let user = request.user_id.as_str();
        // A claim cannot start during a history rewrite. Never hold this
        // session's provider lock for an independent enqueue, lease or edit.
        let claiming = matches!(
            request.command,
            QueueCommand::Dispatch { .. }
                | QueueCommand::Send { .. }
                | QueueCommand::Steer { .. }
                | QueueCommand::Interrupt { .. }
        );
        let guard = if claiming {
            // A drain can still own this guard after publishing a decision.
            // Serialize dependent consumers so even a late request reads the
            // winner. Stop, other Sessions and non-consuming edits never wait.
            let lock = self.steer_lock_for(ws, sid);
            if let Ok(guard) = lock.clone().try_lock_owned() {
                Some(guard)
            } else {
                if let Some(previous) = self
                    .queue_step(ws, sid, user, QueueStep::Inspect { request })?
                    .receipt
                {
                    return Ok(previous);
                }
                tokio::select! {
                    () = self.shutdown_token.cancelled() => return Err(PortError::capability_unavailable("sessionQueueOperations")),
                    guard = tokio::time::timeout(self.cancel_drain_timeout, lock.lock_owned()) =>
                        Some(guard.map_err(|_|PortError::new(PortErrorKind::Unavailable,"Input owner busy"))?),
                }
            }
        } else {
            None
        };
        // Persist a stale Interrupt as a rejection too. Replaying the request
        // cannot make it eligible when a different assistant becomes active.
        let interrupt_target_matches = match &request.command {
            QueueCommand::Interrupt {
                expected_turn_id, ..
            } => self.existing_targets(ws, sid).into_iter().any(|(_, slot)| {
                let guard = slot.lock();
                !guard.ownership_lost
                    && super::active_turn_id(&guard.state).is_some_and(|turn| {
                        super::roost_steer::expected_turn_matches_active(
                            Some(expected_turn_id),
                            turn,
                            guard.active_assistant_id.as_deref(),
                        )
                    })
            }),
            _ => false,
        };
        let decide = || QueueStep::Decide {
            request,
            interrupt_target_matches,
        };
        let progress = self.queue_step(ws, sid, user, decide())?;
        let receipt = progress
            .receipt
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Missing queue decision"))?;
        if receipt.state == "rejected"
            || matches!(request.command, QueueCommand::ResolveEnqueue { .. })
        {
            return Ok(receipt);
        }
        if matches!(
            request.command,
            QueueCommand::Enqueue { .. } | QueueCommand::Dispatch { .. }
        ) {
            self.notify_room(&ws.0, DataPlaneRoom::Meta);
        }
        if progress.changed
            && let QueueCommand::Interrupt {
                expected_turn_id, ..
            } = &request.command
        {
            // Cancellation is tied to the selected turn even if the receipt is lost.
            self.apply_cancel_event_targeted(
                ws,
                sid,
                Some(expected_turn_id),
                false,
                Some(request.operation_id.clone()),
                false,
            )
            .await;
        }
        if matches!(
            receipt.state.as_str(),
            "claimed" | "history_accepted" | "request_published"
        ) && let Some(guard) = guard
        {
            // The caller may disappear as soon as the storage decision commits.
            // Own the wake-up independently, including while a prompt is running.
            self.start_handoff(ws, sid, user, Some(guard));
        } else {
            if progress.changed && matches!(request.command, QueueCommand::Enqueue { .. }) {
                self.unpause_session_inbox(ws, sid);
            }
            self.schedule_session_drain(ws.clone(), sid.into());
        }
        Ok(receipt)
    }

    // The ordinary drain is occupied until the running prompt settles.
    // A document notification must also be able to wake a claimed Steer.
    pub(super) fn wake_active_handoff(
        &self,
        ws: &WorkspaceId,
        meta: &lody_ports::LoroMetaSessionInfo,
    ) {
        if let Some(user) = meta.owner_user_id.as_deref()
            && self.observed_active_turn_id(ws, &meta.session_id).is_some()
            && !self.is_workspace_encrypted(ws)
        {
            self.start_handoff(ws, &meta.session_id, user, None);
        }
    }

    fn start_handoff(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        user: &str,
        mut initial: Option<tokio::sync::OwnedMutexGuard<()>>,
    ) {
        // Coalesce notifications while waiting, not while reading the document.
        // A wake racing the final read must get another chance after unlock.
        let key = (ws.0.clone(), sid.to_owned(), user.to_owned());
        if !self.pending_handoffs.lock().insert(key.clone()) {
            return;
        }
        let runner = self.clone();
        let ws = ws.clone();
        let mut pending = PendingHandoff::held(&self.pending_handoffs, key.clone());
        self.spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
            let (_, sid, user) = &key;
            let lock = runner.steer_lock_for(&ws, sid);
            loop {
                let guard = match initial.take() {
                    Some(guard) => guard,
                    None => tokio::select! {
                        () = runner.shutdown_token.cancelled() => return,
                        guard = lock.clone().lock_owned() => guard,
                    },
                };
                pending.release();
                match runner.drive_queue(&ws, sid, user, false, guard).await {
                    Err(err) => {
                        lody_telemetry::tracing::warn!(kind=?err.kind, session_id=sid, "input handoff deferred");
                        break;
                    }
                    Ok(false) => break,
                    Ok(true) => {}
                }
                // One sync can deliver multiple claims. Yield the lock between
                // inputs so an edit or a competing wake gets a fair turn.
                if runner.observed_active_turn_id(&ws, sid).is_none()
                    || !pending.try_hold()
                {
                    break;
                }
            }
            runner.schedule_session_drain(ws, sid.clone());
        });
    }

    pub(super) fn pause_owned_queue(&self, ws: &WorkspaceId, sid: &str) {
        if let Ok(Some(info)) = self.data_plane.read_session_meta_entry(ws, sid)
            && let Some(user) = info.owner_user_id
            && info.message_queue_updated_at.is_some()
            && !self.is_workspace_encrypted(ws)
        {
            self.queue_step(ws, sid, &user, QueueStep::Pause)
                .log_warn_if_err("queue.pause");
        }
    }

    fn check_queue_after_lease(&self, ws: &WorkspaceId, sid: &str, remaining_ms: u64) {
        let key = (ws.0.clone(), sid.to_string());
        let token = CancellationToken::new();
        if let Some(previous) = self
            .queue_lease_checks
            .lock()
            .insert(key.clone(), token.clone())
        {
            previous.cancel();
        }
        let runner = self.clone();
        self.spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
            tokio::select! {
                ()=runner.shutdown_token.cancelled()=>return,
                ()=token.cancelled()=>return,
                ()=tokio::time::sleep(Duration::from_millis(remaining_ms))=>{}
            }
            let mut checks = runner.queue_lease_checks.lock();
            if token.is_cancelled() {
                return;
            }
            checks.remove(&key);
            drop(checks);
            runner.schedule_session_drain(WorkspaceId(key.0), key.1);
        });
    }

    pub(super) async fn promote_first_queued(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        expected_user_turn_id: Option<&str>,
    ) -> PortResult<bool> {
        {
            let guard = slot.lock();
            if guard.ownership_lost || guard.state.is_archived() {
                return Ok(false);
            }
        }
        let Some(fresh_meta) = self
            .lookup_owned_session_meta(workspace_id, session_id)
            .await?
        else {
            return Ok(false);
        };
        if fresh_meta.is_archived || fresh_meta.is_deleted {
            return Ok(false);
        }
        if expected_user_turn_id.is_none()
            && fresh_meta.message_queue_updated_at.is_some()
            && let Some(user) = fresh_meta.owner_user_id.as_deref()
            && self
                .advance_owned_queue(workspace_id, session_id, user, true)
                .await?
        {
            return Ok(true);
        }
        super::promote_first_queued_loro(
            &self.deps,
            &self.data_plane,
            &self.push_sink,
            &self.roost_mutated,
            workspace_id,
            session_id,
            is_roost,
            slot,
            expected_user_turn_id,
        )
        .await
    }

    pub(super) async fn lookup_owned_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        crate::kernel_action_exec::dp_lookup_owned_session_meta(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
            self.deps.machine_id.0.clone(),
        )
        .await
    }

    pub(super) async fn advance_owned_queue(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        user: &str,
        automatic: bool,
    ) -> PortResult<bool> {
        if self.is_workspace_encrypted(ws) {
            return Ok(false);
        }
        let Ok(guard) = self.steer_lock_for(ws, sid).try_lock_owned() else {
            // Edit & Resend can already hold this lease. Never queue Stop
            // behind it, or lose the only wake-up when the lease is busy.
            self.check_queue_after_lease(ws, sid, 1000);
            return Ok(false);
        };
        match self.drive_queue(ws, sid, user, automatic, guard).await {
            Ok(advanced) => Ok(advanced),
            Err(err) => {
                lody_telemetry::tracing::warn!(kind=?err.kind,session_id=sid,"queue handoff deferred");
                match err.kind {
                    PortErrorKind::Internal
                    | PortErrorKind::Unavailable
                    | PortErrorKind::Timeout => Err(err),
                    // Retrying cannot fix these. Ordinary promotion still gets its turn, so one
                    // bad claim does not hold every later message.
                    PortErrorKind::InvalidInput
                    | PortErrorKind::Unauthorized
                    | PortErrorKind::Forbidden
                    | PortErrorKind::NotFound
                    | PortErrorKind::Conflict
                    | PortErrorKind::CapabilityUnavailable
                    | PortErrorKind::EntitlementReadOnly => Ok(false),
                }
            }
        }
    }

    async fn drive_queue(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        user: &str,
        automatic: bool,
        guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> PortResult<bool> {
        for _ in 0..4 {
            let progress = self.queue_step(ws, sid, user, QueueStep::Advance { automatic })?;
            if let Some(left) = progress.lease_remaining_ms {
                self.check_queue_after_lease(ws, sid, left);
            }
            let Some(receipt) = progress.receipt else {
                return Ok(false);
            };
            if !progress.changed || receipt.state == "rejected" {
                return Ok(false);
            }
            let Some(meta) = self.lookup_owned_session_meta(ws, sid).await? else {
                return Ok(false);
            };
            if meta.owner_user_id.as_deref() != Some(user) || meta.is_deleted || meta.is_archived {
                return Ok(false);
            }
            let roost = meta.history_backend.as_deref() == Some("roost");
            if roost && receipt.state == "history_accepted" {
                if let Some(notify) = self.roost_mutated.read().clone() {
                    notify(ws, sid);
                }
                self.notify_room(
                    &ws.0,
                    DataPlaneRoom::RoostStream {
                        session_id: sid.to_owned(),
                    },
                );
            }
            if receipt.state == "request_published" {
                self.notify_room(&ws.0, DataPlaneRoom::Meta);
            }
            if let Some(turn) = progress.steer {
                self.submit_owned_steer(ws, sid, user, &receipt, &turn, &meta)
                    .await?;
                drop(guard);
                return Ok(true);
            }
            if receipt.state == "queue_consumed" {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn submit_owned_steer(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        user: &str,
        receipt: &QueueReceipt,
        turn: &LoroPendingUserTurn,
        meta: &lody_ports::LoroMetaSessionInfo,
    ) -> PortResult<()> {
        use lody_kernel::SessionPhase;
        use lody_ports::SteerVerdict;
        let target = receipt
            .expected_turn_id
            .as_deref()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "Missing steer target"))?;
        let operation_id = &receipt.operation_id;
        let settle = |attempt, verdict| {
            self.queue_step(
                ws,
                sid,
                user,
                QueueStep::Settle {
                    operation_id,
                    attempt,
                    verdict,
                },
            )
        };
        let Some((_, slot)) = self.existing_targets(ws, sid).into_iter().next() else {
            settle(None, DeliveryVerdict::NotApplied)?;
            return Ok(());
        };
        let snapshot = {
            let s = slot.lock();
            if s.stopping || s.ownership_lost || s.state.is_archived() {
                Err(DeliveryVerdict::Preserve)
            } else {
                s.steer_target(Some(target))
                    .zip(s.active_assistant_id.as_ref())
                    .map(|(r, id)| (id.clone(), r.generation.0, s.steer_config_mutex.clone()))
                    .ok_or(DeliveryVerdict::NotApplied)
            }
        };
        let (execution_id, generation, provider_gate) = match snapshot {
            Ok(active) => active,
            Err(verdict) => {
                settle(None, verdict)?;
                return Ok(());
            }
        };
        // The acknowledged ACP Steer surface accepts text only. Never
        // strip an attachment to fit it. Ordinary execution can carry it.
        if turn
            .input_blocks
            .iter()
            .any(|item| matches!(item["type"].as_str(), Some("image" | "file")))
            || self
                .prepare_steer_config_for_slot(ws, sid, Some(target), turn, Some(meta))
                .await
                .is_err()
        {
            settle(None, DeliveryVerdict::NotApplied)?;
            return Ok(());
        }
        // Settling waits for this provider lease with its own deadline and
        // retires the handle if it cannot drain. Never steer a reused handle.
        let _provider = provider_gate.lock().await;
        let bound = self.queue_step(
            ws,
            sid,
            user,
            QueueStep::BindSteer {
                operation_id,
                execution_id: &execution_id,
                generation,
            },
        )?;
        if !bound.changed
            || bound.receipt.as_ref().and_then(|r| r.outcome.as_deref()) != Some("submitting")
        {
            return Ok(());
        }
        let attempt = (execution_id.as_str(), generation);
        let invocation = super::roost_steer::steer_invocation(turn, user, false);
        let result = self
            .steer_session_targeted(ws, sid, invocation, Some(target), None, None, Some(attempt))
            .await;
        let verdict = match result {
            Ok(SteerVerdict::Applied) => DeliveryVerdict::Applied,
            Ok(SteerVerdict::NotApplied) => DeliveryVerdict::NotApplied,
            Err(err) if matches!(err.kind, PortErrorKind::NotFound | PortErrorKind::Conflict) => {
                DeliveryVerdict::NotApplied
            }
            Err(_) | Ok(SteerVerdict::Unknown) => DeliveryVerdict::Unknown,
        };
        let proof = settle(Some(attempt), verdict)?;
        if !proof.changed {
            return Ok(());
        }
        let status = match verdict {
            DeliveryVerdict::Applied => {
                let mut s = slot.lock();
                if !s.ownership_lost
                    && s.active_assistant_id.as_ref() == Some(&execution_id)
                    && matches!(&s.state.phase,SessionPhase::Running(r) if r.generation.0 == generation)
                {
                    s.active_turn_config
                        .get_or_insert_default()
                        .merge_steer(turn);
                }
                // The execution receipt projects application. A legacy
                // daemon would dispatch a processing row as a fresh prompt.
                let Some(terminal) = proof
                    .receipt
                    .as_ref()
                    .and_then(|r| r.delivery.as_ref()?.terminal.as_deref())
                else {
                    return Ok(());
                };
                terminal
            }
            DeliveryVerdict::Unknown => "delivery_unknown",
            DeliveryVerdict::NotApplied | DeliveryVerdict::Preserve => return Ok(()),
        };
        drop(_provider);
        let roost = meta.history_backend.as_deref() == Some("roost");
        self.data_plane.mutate_loro_session_doc(
            ws,
            sid,
            roost,
            &LoroSessionDocMutation::SetUserTurnStatusIfPendingApply {
                turn_id: turn.turn_id.clone(),
                status: status.into(),
            },
        )?;
        self.notify_room(
            &ws.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
        );
        Ok(())
    }

    pub(super) fn finish_owned_execution(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        slot: &std::sync::Arc<parking_lot::Mutex<super::SessionSlot>>,
        assistant_id: &str,
        status: &str,
    ) {
        // Keep legacy prompts off the ownership path. An extra Meta read at
        // settlement could consume the ownership transition needed by the drain.
        let user = {
            let guard = slot.lock();
            let Some((id, user)) = &guard.input_owner else {
                return;
            };
            if guard.ownership_lost || id != assistant_id {
                return;
            }
            user.clone()
        };
        self.queue_step(
            ws,
            sid,
            &user,
            QueueStep::Finish {
                execution_id: assistant_id,
                status,
            },
        )
        .log_warn_if_err("input.finish");
    }

    pub(crate) fn record_input_cancel(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        target: &str,
        preserve: bool,
    ) -> PortResult<()> {
        if !self.is_workspace_encrypted(ws)
            && let Some(info) = self.data_plane.read_session_meta_entry(ws, sid)?
            && let Some(user) = info.owner_user_id
            && info.machine_id == self.deps.machine_id.0
            && !info.is_archived
            && !info.is_deleted
        {
            self.queue_step(ws, sid, &user, QueueStep::Cancel { target, preserve })?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod pending_handoff_tests {
    use super::*;

    #[test]
    fn a_finished_handoff_keeps_the_marker_of_a_newer_waiter() {
        let pending = Arc::new(parking_lot::Mutex::new(std::collections::BTreeSet::new()));
        let key = ("ws".to_owned(), "s".to_owned(), "u".to_owned());

        assert!(pending.lock().insert(key.clone()));
        let mut first = PendingHandoff::held(&pending, key.clone());
        first.release();
        assert!(
            pending.lock().insert(key.clone()),
            "a newer waiter can queue"
        );
        let second = PendingHandoff::held(&pending, key.clone());
        assert!(!first.try_hold());
        drop(first);
        assert!(pending.lock().contains(&key));

        drop(second);
        assert!(pending.lock().is_empty());
    }
}
