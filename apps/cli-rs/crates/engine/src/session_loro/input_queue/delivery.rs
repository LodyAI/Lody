//! Execution records for both direct input and queue promotion. The operation
//! survives removal of the source. Only the owner can advance it. A request
//! for an ordinary follow-up is a per-input activation, never a pointer rewind.
use super::*;
use lody_ports::{
    LoroPendingUserTurn, WorkspaceId,
    input_queue::{DeliveryPhase, DeliveryVerdict, InputDelivery},
};

const RUNS: &str = "inputExecutions";
const POLICY: &str = "inputCancellationPolicy";

// Status, read markers and assistant output can change after publication.
// Bind the actual user input and its provenance to this owner's scope.
fn history_fingerprint(
    ctx: &QueueContext<'_>,
    roost: bool,
    entry: &Value,
    r: &QueueReceipt,
) -> PortResult<String> {
    fingerprint(&(
        (
            &ctx.workspace_id.0,
            ctx.session_id,
            ctx.machine_id,
            ctx.user_id,
            roost,
        ),
        (
            &r.operation_id,
            &r.action,
            &r.input_id,
            &r.destination_id,
            &r.revision_id,
            &r.source_fingerprint,
            &r.fingerprint,
            &r.expected_turn_id,
        ),
        (
            &entry["role"],
            &entry["id"],
            &entry["userId"],
            &entry["timestamp"],
            &entry["author"],
            &entry["derivedFrom"],
            &entry["queueRevisionId"],
            &entry["inputConfig"],
            &entry["items"],
        ),
    ))
}

pub(super) fn publish(
    ctx: &QueueContext<'_>,
    roost: bool,
    entry: &Value,
    r: &QueueReceipt,
) -> PortResult<InputDelivery> {
    Ok(InputDelivery {
        phase: if r.is_steer() {
            DeliveryPhase::Steering
        } else {
            DeliveryPhase::Ready
        },
        history_fingerprint: history_fingerprint(ctx, roost, entry, r)?,
        execution_id: None,
        generation: None,
        terminal: None,
    })
}

fn exact(
    doc: &LoroDoc,
    ctx: &QueueContext<'_>,
    roost: bool,
    entry: &Value,
    id: &str,
) -> PortResult<QueueReceipt> {
    let source = super::source_input_id(id);
    let r = head(doc, source)?.ok_or_else(conflict)?;
    let delivery = r.delivery.as_ref().ok_or_else(conflict)?;
    let revision = r.revision_id.as_deref().ok_or_else(conflict)?;
    let op: String = decode(
        doc.get_map("inputQueueClaims")
            .get(revision)
            .ok_or_else(conflict)?,
    )?;
    if r.state != "queue_consumed"
        || r.operation_id != op
        || r.input_id.as_deref() != Some(source)
        || r.destination_id.as_deref() != Some(id)
        || entry["id"] != id
        || entry["role"] != "user"
        || entry["userId"] != ctx.user_id
        || entry["queueRevisionId"] != revision
        || delivery.history_fingerprint != history_fingerprint(ctx, roost, entry, &r)?
    {
        return Err(conflict());
    }
    Ok(r)
}

fn ordinary_copy(entry: &Value, r: &QueueReceipt) -> bool {
    if r.is_steer() {
        // This durable decision is also the ordinary activation. The
        // original pending_apply row alone can never authorize it.
        r.outcome.as_deref() == Some("not-applied") && entry["status"] == "pending_apply"
    } else {
        r.outcome.is_none() && entry["status"] == "prepared"
    }
}

fn ready(entry: &Value, r: &QueueReceipt) -> bool {
    r.delivery
        .as_ref()
        .is_some_and(|d| d.phase == DeliveryPhase::Ready && d.terminal.is_none())
        && ordinary_copy(entry, r)
}

fn filter_pending_with_ctx(
    doc: &LoroDoc,
    ctx: &QueueContext<'_>,
    machine_id: &str,
    meta: &Value,
    gate: &Admission<'_>,
    entry: &Value,
    id: &str,
) -> Option<LoroPendingUserTurn> {
    if !entry["queueRevisionId"].is_string() {
        let status = gate.ready_status(entry, id)?;
        return (!reserved(doc, id)).then(|| pending_input(entry, id, status));
    }
    if !matches!(entry["status"].as_str(), Some("prepared" | "pending_apply"))
        || gate.retired(id)
        || meta["machineId"] != machine_id
        || ctx.user_id.is_empty()
    {
        return None;
    }
    let r = exact(doc, ctx, meta["historyBackend"] == "roost", entry, id).ok()?;
    ready(entry, &r).then(|| pending_input(entry, id, lody_ports::input_queue::OWNED_INPUT_READY))
}

pub(in crate::session_loro) fn filter_pending_entry(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    doc: &LoroDoc,
    meta: &Value,
    entry: &Value,
    id: &str,
) -> Option<LoroPendingUserTurn> {
    let gate = Admission::new(meta, &ws.0);
    if doc.get_map(HEADS).is_empty() {
        return Some(pending_input(entry, id, gate.ready_status(entry, id)?));
    }
    let machine = hub.machine_id();
    let ctx = QueueContext {
        workspace_id: ws,
        session_id: sid,
        machine_id: &machine.0,
        user_id: meta["userId"].as_str().unwrap_or_default(),
        now_ms: 0,
        timestamp: "",
    };
    filter_pending_with_ctx(doc, &ctx, &machine.0, meta, &gate, entry, id)
}

/// Use the last stored copy of each input. Preserve the legacy admission
/// order, including in a mixed history. Never admit a reserved ID via a late
/// legacy copy or use an unrelated latestUserMsgId as its activation.
pub(in crate::session_loro) fn filter_pending(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    rows: &super::super::SessionRows,
    meta: &Value,
) -> Vec<LoroPendingUserTurn> {
    let doc = &rows.control;
    if doc.get_map(HEADS).is_empty() {
        return super::super::admission::dispatchable_history_inputs(&rows.history, meta, &ws.0);
    }
    let machine = hub.machine_id();
    let ctx = QueueContext {
        workspace_id: ws,
        session_id: sid,
        machine_id: &machine.0,
        user_id: meta["userId"].as_str().unwrap_or_default(),
        now_ms: 0,
        timestamp: "",
    };
    let gate = Admission::new(meta, &ws.0);
    super::super::admission::matching_inputs(&rows.history, |entry, id| {
        filter_pending_with_ctx(doc, &ctx, &machine.0, meta, &gate, entry, id)
    })
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Execution {
    operations: Vec<String>,
    generation: Option<u64>,
    terminal: Option<String>,
}

impl Queue<'_> {
    fn execution(&self, id: &str) -> PortResult<Execution> {
        self.doc
            .get_map(RUNS)
            .get(id)
            .map(decode)
            .transpose()
            .map(Option::unwrap_or_default)
    }

    fn register(&self, id: &str, generation: Option<u64>, op: &str) -> PortResult<()> {
        let mut run = self.execution(id)?;
        if run.terminal.is_some()
            || run.operations.iter().any(|member| member == op)
            || (generation.is_none() && !run.operations.is_empty())
            || (run.generation.is_some() && run.generation != generation)
        {
            return Err(conflict());
        }
        run.operations.push(op.into());
        run.generation = generation;
        self.doc
            .get_map(RUNS)
            .insert(id, encode(&run)?)
            .map_err(storage_error)
    }

    fn delivery_for(&self, id: &str) -> PortResult<(QueueReceipt, Value)> {
        let entry = history(self.hub, self.ctx, self.doc, self.roost, id)?.ok_or_else(conflict)?;
        let r = exact(self.doc, self.ctx, self.roost, &entry, id)?;
        Ok((r, entry))
    }

    fn interrupted_submission(&self, id: &str) -> PortResult<QueueReceipt> {
        if !self.roost {
            return self.delivery_for(id).map(|(r, _)| r);
        }
        let entry = roost_find_queued_entry(
            self.hub,
            self.ctx.workspace_id,
            self.ctx.session_id,
            id,
            QueueLookup::SubmittedInput,
        )?
        .ok_or_else(conflict)?;
        exact(self.doc, self.ctx, true, &entry, id)
    }

    pub(super) fn closed_input(&self, id: &str) -> PortResult<bool> {
        let source = super::source_input_id(id);
        Ok(head(self.doc, source)?.is_some_and(|r| {
            r.destination_id.as_deref() == Some(id)
                && r.delivery.is_some_and(|d| {
                    d.terminal.is_some()
                        || matches!(d.phase, DeliveryPhase::Unknown | DeliveryPhase::Preserved)
                })
        }))
    }

    pub(super) fn active_pointer(&self) -> PortResult<Option<&str>> {
        let gate = Admission::new(self.meta, &self.ctx.workspace_id.0);
        if let Some(id) = gate.pending_activation()
            && !self.closed_input(id)?
        {
            return Ok(Some(id));
        }
        Ok(None)
    }

    // The list contains only in-flight operations. It is an index, never
    // authority to submit. Idle scans need not read the full receipt history.
    pub(super) fn track_submission(&self, op: &str) -> PortResult<()> {
        self.doc
            .get_list(SUBMISSIONS)
            .push(op)
            .map_err(storage_error)
    }

    fn clear_submission(&self, op: &str) -> PortResult<()> {
        let index = self.doc.get_list(SUBMISSIONS);
        for i in (0..index.len()).rev() {
            if index
                .get(i)
                .is_some_and(|v| loro_to_json(&v.get_deep_value()) == op)
            {
                index.delete(i, 1).map_err(storage_error)?;
            }
        }
        Ok(())
    }

    fn recover_idle(&self) -> PortResult<QueueProgress> {
        let index = self.doc.get_list(SUBMISSIONS);
        let mut progress = QueueProgress::default();
        for i in (0..index.len()).rev() {
            let op: String = decode(index.get(i).ok_or_else(conflict)?)?;
            let Some(stored) = read_receipt(self.doc, &op)? else {
                continue;
            };
            let Some(id) = stored.destination_id.as_deref() else {
                continue;
            };
            let Ok(mut r) = self.interrupted_submission(id) else {
                continue;
            };
            if r.operation_id != op {
                continue;
            }
            let d = r.delivery.as_mut().ok_or_else(conflict)?;
            match d.phase {
                // No provider call can precede BindSteer. The original
                // execution is gone and the first cancellation policy wins.
                DeliveryPhase::Steering if d.execution_id.is_none() => {
                    self.decide_verdict(&op, None, DeliveryVerdict::NotApplied)?;
                }
                DeliveryPhase::Steering | DeliveryPhase::Submitting if d.terminal.is_none() => {
                    if d.phase == DeliveryPhase::Steering {
                        r.outcome = Some("delivery-unknown".into());
                    }
                    d.phase = DeliveryPhase::Unknown;
                    put_receipt(self.doc, &r)?;
                    self.clear_submission(&op)?;
                }
                _ => self.clear_submission(&op)?,
            }
            progress.changed = true;
        }
        Ok(progress)
    }

    fn submit(&self, turn: &LoroPendingUserTurn, execution_id: &str) -> PortResult<QueueProgress> {
        let id = &turn.turn_id;
        let (mut r, entry) = self.delivery_for(id)?;
        if !ready(&entry, &r)
            || Admission::new(self.meta, &self.ctx.workspace_id.0).retired(id)
            || execution_id != format!("assistant-{id}")
            || &pending_input(&entry, id, &turn.status) != turn
        {
            return Err(conflict());
        }
        if !super::super::meta_io::commit_input_meta(
            self.hub,
            self.ctx,
            self.meta,
            Default::default(),
        )? {
            return Err(conflict());
        }
        self.track_submission(&r.operation_id)?;
        self.register(execution_id, None, &r.operation_id)?;
        let d = r.delivery.as_mut().ok_or_else(conflict)?;
        d.phase = DeliveryPhase::Submitting;
        d.execution_id = Some(execution_id.into());
        put_receipt(self.doc, &r)?;
        Ok(decision_progress(r, true))
    }

    fn bind_steer(
        &self,
        op: &str,
        execution_id: &str,
        generation: u64,
    ) -> PortResult<QueueProgress> {
        let stored = read_receipt(self.doc, op)?.ok_or_else(conflict)?;
        let id = stored.destination_id.as_deref().ok_or_else(conflict)?;
        let (mut r, entry) = self.delivery_for(id)?;
        let target = r.expected_turn_id.as_deref().ok_or_else(conflict)?;
        let d = r.delivery.as_mut().ok_or_else(conflict)?;
        if r.operation_id != op
            || d.phase != DeliveryPhase::Steering
            || d.execution_id.is_some()
            || r.outcome.as_deref() != Some("submitting")
            || entry["status"] != "pending_apply"
            || (target != execution_id && execution_id.strip_prefix("assistant-") != Some(target))
            || Admission::new(self.meta, &self.ctx.workspace_id.0).retired(id)
        {
            return Err(conflict());
        }
        if self.policy(target)?.is_some() {
            return self.decide_verdict(op, None, DeliveryVerdict::NotApplied);
        }
        self.register(execution_id, Some(generation), op)?;
        d.execution_id = Some(execution_id.into());
        d.generation = Some(generation);
        put_receipt(self.doc, &r)?;
        Ok(decision_progress(r, true))
    }

    fn policy(&self, target: &str) -> PortResult<Option<bool>> {
        let key = target.strip_prefix("assistant-").unwrap_or(target);
        self.doc.get_map(POLICY).get(key).map(decode).transpose()
    }

    fn decide_verdict(
        &self,
        op: &str,
        attempt: Option<(&str, u64)>,
        verdict: DeliveryVerdict,
    ) -> PortResult<QueueProgress> {
        let mut r = read_receipt(self.doc, op)?.ok_or_else(conflict)?;
        if !r.is_steer() || r.state != "queue_consumed" {
            return Err(conflict());
        }
        let d = r.delivery.as_mut().ok_or_else(conflict)?;
        if d.phase != DeliveryPhase::Steering
            || r.outcome.as_deref() != Some("submitting")
            || d.execution_id.as_deref().zip(d.generation) != attempt
        {
            return Ok(decision_progress(r, false));
        }
        let target = r.expected_turn_id.as_deref().ok_or_else(conflict)?;
        let outcome = match verdict {
            DeliveryVerdict::Applied => {
                let (id, generation) = attempt.ok_or_else(conflict)?;
                let run = self.execution(id)?;
                if run.generation != Some(generation) || !run.operations.contains(&r.operation_id) {
                    return Err(conflict());
                }
                d.terminal = run.terminal;
                d.phase = DeliveryPhase::Applied;
                "applied"
            }
            DeliveryVerdict::Unknown => {
                d.phase = DeliveryPhase::Unknown;
                "delivery-unknown"
            }
            DeliveryVerdict::NotApplied if self.policy(target)? != Some(true) => {
                let id = r.destination_id.as_deref().ok_or_else(conflict)?;
                let (proof, entry) = self.delivery_for(id)?;
                if proof.operation_id != op
                    || entry["status"] != "pending_apply"
                    || Admission::new(self.meta, &self.ctx.workspace_id.0).retired(id)
                {
                    return Err(conflict());
                }
                d.phase = DeliveryPhase::Ready;
                d.execution_id = None;
                d.generation = None;
                "not-applied"
            }
            DeliveryVerdict::NotApplied | DeliveryVerdict::Preserve => {
                d.phase = DeliveryPhase::Preserved;
                "preserved"
            }
        };
        self.clear_submission(op)?;
        r.outcome = Some(outcome.into());
        put_receipt(self.doc, &r)?;
        Ok(decision_progress(r, true))
    }

    fn finish(&self, id: &str, status: &str) -> PortResult<QueueProgress> {
        if !matches!(status, "handled" | "failed" | "canceled") {
            return Err(invalid());
        }
        let mut run = self.execution(id)?;
        if run.terminal.is_some() {
            return Ok(QueueProgress::default());
        }
        if run.operations.is_empty() {
            // Stop or a start failure can close the selected input before
            // Submit. Preserve that fact: there was no external call to bind.
            let Some(input_id) = id.strip_prefix("assistant-") else {
                return Err(conflict());
            };
            if status == "handled" {
                return Ok(QueueProgress::default());
            }
            let (mut r, entry) = self.delivery_for(input_id)?;
            let d = r.delivery.as_mut().ok_or_else(conflict)?;
            if d.phase != DeliveryPhase::Ready
                || d.execution_id.is_some()
                || d.terminal.is_some()
                || !(matches!(entry["status"].as_str(), Some("prepared" | "pending_apply"))
                    || entry["status"] == status)
            {
                return Ok(QueueProgress::default());
            }
            d.terminal = Some(status.into());
            put_receipt(self.doc, &r)?;
            return Ok(decision_progress(r, true));
        }
        for op in &run.operations {
            let mut r = read_receipt(self.doc, op)?.ok_or_else(conflict)?;
            let d = r.delivery.as_mut().ok_or_else(conflict)?;
            // A refused Steer may now be executing independently. Only the
            // input's own accepted execution can supply its terminal status.
            if d.execution_id.as_deref() != Some(id)
                || d.terminal.is_some()
                || !matches!(d.phase, DeliveryPhase::Submitting | DeliveryPhase::Applied)
            {
                continue;
            }
            self.clear_submission(op)?;
            d.terminal = Some(status.into());
            put_receipt(self.doc, &r)?;
        }
        // A provider verdict can be delayed until after the terminal record.
        run.terminal = Some(status.into());
        self.doc
            .get_map(RUNS)
            .insert(id, encode(&run)?)
            .map_err(storage_error)?;
        Ok(QueueProgress {
            changed: true,
            ..Default::default()
        })
    }

    pub(super) fn delivery_step(&self, step: QueueStep<'_>) -> PortResult<QueueProgress> {
        match step {
            QueueStep::Recover => self.recover_idle(),
            QueueStep::VerifySubmission {
                input_id,
                execution_id,
                generation,
            } => {
                let (r, entry) = self.delivery_for(input_id)?;
                let d = r.delivery.as_ref().ok_or_else(conflict)?;
                let run = self.execution(execution_id)?;
                let matches_attempt = match generation {
                    Some(_) => {
                        d.phase == DeliveryPhase::Steering
                            && run.generation == generation
                            && r.is_steer()
                            && r.outcome.as_deref() == Some("submitting")
                            && entry["status"] == "pending_apply"
                    }
                    None => d.phase == DeliveryPhase::Submitting && ordinary_copy(&entry, &r),
                };
                if !matches_attempt
                    || d.execution_id.as_deref() != Some(execution_id)
                    || d.generation != generation
                    || d.terminal.is_some()
                    || run.terminal.is_some()
                    || !run.operations.contains(&r.operation_id)
                {
                    return Err(conflict());
                }
                Ok(QueueProgress {
                    submission_canceled: self.policy(execution_id)?.is_some(),
                    ..decision_progress(r, false)
                })
            }
            QueueStep::Submit { turn, execution_id } => self.submit(turn, execution_id),
            QueueStep::BindSteer {
                operation_id,
                execution_id,
                generation,
            } => self.bind_steer(operation_id, execution_id, generation),
            QueueStep::Settle {
                operation_id,
                attempt,
                verdict,
            } => self.decide_verdict(operation_id, attempt, verdict),
            QueueStep::Finish {
                execution_id,
                status,
            } => self.finish(execution_id, status),
            QueueStep::Cancel { target, preserve } => {
                if self.policy(target)?.is_some() {
                    return Ok(QueueProgress::default());
                }
                let key = target.strip_prefix("assistant-").unwrap_or(target);
                self.doc
                    .get_map(POLICY)
                    .insert(key, preserve)
                    .map_err(storage_error)?;
                Ok(QueueProgress {
                    changed: true,
                    ..Default::default()
                })
            }
            _ => Err(invalid()),
        }
    }
}
