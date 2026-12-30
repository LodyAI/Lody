//! Read the Session owner's decision independently of history order. These are
//! public document fields. The mobile client is never a writer of owner state.
use crate::RetryPendingInputState as State;
use lody_ports::input_queue::{DeliveryPhase as Phase, InputDelivery, QueueReceipt, identifier};
use serde::Deserialize;
use serde_json::{Map, Value, json};

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn revision(value: &str) -> bool {
    value.strip_prefix("qr1:").is_some_and(digest)
}

/// A protocol receipt validated at the mobile read boundary.
pub struct Receipt(QueueReceipt);

impl std::ops::Deref for Receipt {
    type Target = QueueReceipt;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Receipt {
    /// Match SessionQueueReceiptSchema. A malformed receipt is not evidence
    /// of either success or non-delivery.
    pub fn read(raw: &Value) -> Option<Self> {
        if raw.as_object()?.values().any(Value::is_null)
            || raw
                .get("delivery")
                .and_then(Value::as_object)
                .is_some_and(|fields| fields.values().any(Value::is_null))
        {
            return None;
        }
        let r = Self(QueueReceipt::deserialize(raw).ok()?);
        r.valid().then_some(r)
    }

    pub fn lookup(doc: &Value, op: &str) -> Option<Self> {
        Self::read(doc.get("inputQueueReceipts")?.get(op)?).filter(|r| r.operation_id == op)
    }

    fn valid_delivery(&self, d: &InputDelivery) -> bool {
        if !digest(&d.history_fingerprint)
            || d.terminal.as_deref().is_some_and(|s| {
                !matches!(s, "handled" | "failed" | "canceled")
                    || !matches!(d.phase, Phase::Ready | Phase::Submitting | Phase::Applied)
                    || d.phase == Phase::Ready && s == "handled"
            })
        {
            return false;
        }
        let execution = d.execution_id.as_deref();
        let guide = self.is_steer();
        if d.generation.is_some() {
            let (Some(exec), Some(target)) = (execution, self.expected_turn_id.as_deref()) else {
                return false;
            };
            if !guide
                || !identifier(exec)
                || !(exec == target || exec.strip_prefix("assistant-") == Some(target))
                || d.phase == Phase::Submitting
            {
                return false;
            }
        } else if let Some(exec) = execution
            && (!identifier(exec)
                || exec.strip_prefix("assistant-") != self.destination_id.as_deref()
                || !matches!(d.phase, Phase::Submitting | Phase::Unknown))
        {
            return false;
        }
        let result = self.outcome.as_deref();
        let promoted = guide.then_some("not-applied");
        match d.phase {
            Phase::Ready => execution.is_none() && result == promoted,
            Phase::Submitting => execution.is_some() && result == promoted,
            Phase::Steering => guide && result == Some("submitting"),
            Phase::Applied => guide && result == Some("applied") && d.generation.is_some(),
            Phase::Preserved => guide && result == Some("preserved"),
            Phase::Unknown => {
                execution.is_some()
                    && if d.generation.is_some() {
                        guide && result == Some("delivery-unknown")
                    } else {
                        result == promoted
                    }
            }
        }
    }

    fn valid(&self) -> bool {
        let action = self.action.as_str();
        let input = self.input_id.as_deref();
        let rev = self.revision_id.as_deref();
        let dest = self.destination_id.as_deref();
        let target = self.expected_turn_id.as_deref();
        let outcome = self.outcome.as_deref();
        let source = self.source_fingerprint.is_some();
        let consuming = matches!(
            action,
            "dispatch" | "steer" | "send" | "automatic" | "interrupt"
        );
        if !identifier(&self.operation_id)
            || !digest(&self.fingerprint)
            || [input, dest, target]
                .into_iter()
                .flatten()
                .any(|id| !identifier(id))
            || [rev, self.source_revision_id.as_deref()]
                .into_iter()
                .flatten()
                .any(|v| !revision(v))
            || self
                .source_fingerprint
                .as_deref()
                .is_some_and(|f| !digest(f))
            || outcome == Some("")
            || (self.state == "queue_consumed") != self.delivery.is_some()
            || self
                .delivery
                .as_ref()
                .is_some_and(|d| !self.valid_delivery(d))
            || !consuming
                && !matches!(
                    action,
                    "enqueue"
                        | "resolveEnqueue"
                        | "lock"
                        | "unlock"
                        | "save"
                        | "remove"
                        | "reorder"
                        | "pause"
                )
        {
            return false;
        }
        if self.state == "rejected" {
            return outcome.is_some();
        }
        let minted = rev.and_then(|s| s.strip_prefix("qr1:")) == Some(&self.fingerprint);
        if self.state == "accepted" {
            return match action {
                "reorder" => true,
                "resolveEnqueue" => {
                    input.is_some() && matches!(outcome, Some("recorded" | "not_saved"))
                }
                _ if input.is_none() || rev.is_none() => false,
                "enqueue" | "pause" => minted && source,
                "save" => {
                    source
                        && self.source_revision_id.is_some()
                        && (minted || rev == self.source_revision_id.as_deref())
                }
                "remove" => source,
                "lock" | "unlock" => true,
                _ => false,
            };
        }
        let dispatch = action == "dispatch";
        if dispatch
            && (input != dest || self.operation_id.strip_prefix("dispatch:") != input || !minted)
        {
            return false;
        }
        consuming
            && matches!(
                self.state.as_str(),
                "claimed" | "history_accepted" | "request_published" | "queue_consumed"
            )
            && input.is_some()
            && dest.is_some()
            && rev.is_some()
            && source
            && (dispatch || matches!(action, "steer" | "interrupt") == target.is_some())
            && (outcome.is_none() || self.is_steer() && self.state == "queue_consumed")
    }

    /// A storage acknowledgement does not establish application or settlement.
    pub fn decision(&self) -> State {
        if self.state == "rejected" {
            return State::Pending;
        }
        if let Some(d) = &self.delivery {
            if d.terminal.is_some() {
                return State::Settled;
            }
            if d.phase == Phase::Unknown {
                return if d.generation.is_some() {
                    State::SteerUnknown
                } else {
                    State::DeliveryUnknown
                };
            }
        }
        if !self.is_steer() {
            return State::Accepted;
        }
        match self.outcome.as_deref() {
            Some("applied") => State::SteerApplied,
            Some("not-applied") => State::SteerWaiting,
            Some("preserved") => State::SteerRejected,
            Some("delivery-unknown") => State::SteerUnknown,
            _ => State::SteerConfirming,
        }
    }

    /// Resolve the history row through the claim for that revision and the
    /// head for its original input. Reissued paused drafts change destination.
    pub fn evidence(doc: &Value, id: &str, rev: &str) -> Option<Self> {
        let op = doc.get("inputQueueClaims")?.get(rev)?.as_str()?;
        let r = Self::lookup(doc, op)?;
        if r.delivery.is_none()
            || r.destination_id.as_deref() != Some(id)
            || r.revision_id.as_deref() != Some(rev)
            || doc
                .get("inputQueueHeads")?
                .get(r.input_id.as_deref()?)?
                .as_str()?
                != op
        {
            return None;
        }
        Some(r)
    }
}

pub(crate) fn project(doc: &Value, id: &str, entry: &mut Map<String, Value>) {
    let Some(rev) = entry.get("inputRevision").and_then(Value::as_str) else {
        return;
    };
    let receipt = Receipt::evidence(doc, id, rev);
    entry.remove("delivery");
    entry.insert("delivered".into(), Value::Bool(false));
    let Some(r) = receipt else { return };
    let Some(d) = &r.delivery else { return };
    entry.insert("inputResult".into(), json!(r.decision()));
    if r.is_steer() {
        entry.insert("inputTarget".into(), json!(r.expected_turn_id));
        if d.terminal.is_none() {
            let label = match r.decision() {
                State::SteerApplied => "accepted",
                State::SteerUnknown | State::DeliveryUnknown => "unknown",
                State::SteerRejected => "rejected",
                State::SteerWaiting => "waiting",
                _ => "confirming",
            };
            entry.insert("delivery".into(), json!(label));
        }
    }
    if let Some(status) = d
        .terminal
        .as_deref()
        .or_else(|| (d.phase == Phase::Unknown).then_some("delivery_unknown"))
    {
        entry.insert("status".into(), json!(status));
    }
    entry.insert(
        "delivered".into(),
        Value::Bool(d.phase == Phase::Applied || d.terminal.is_some()),
    );
}

/// Keep host rows out of the legacy movable list. Claimed direct sends
/// have no queue UI. Claimed queued sends remain visible but unavailable.
pub fn host_queue(doc: &Value) -> impl Iterator<Item = Value> + '_ {
    doc.get("inputQueue")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = row.get("inputId")?.as_str()?;
            let rev = row.get("revisionId")?.as_str()?;
            let body = row.get("body")?;
            let mut item = Map::new();
            if !identifier(id) || !revision(rev) || !body.get("acpSessionConfig")?.is_object() {
                return None;
            }
            for k in ["sessionId", "machineId", "userId", "workspaceId"] {
                let value = row[k].as_str()?.trim();
                if value.is_empty() {
                    return None;
                }
                item.insert(k.into(), json!(value));
            }
            if let Some(c) = row.get("claim") {
                let op = c.as_str()?;
                if !identifier(op) || op.strip_prefix("dispatch:") == Some(id) {
                    return None;
                }
                item.insert("claim".into(), c.clone());
            }
            if let Some(lease) = row.get("lease") {
                if !identifier(lease["id"].as_str()?) {
                    return None;
                }
                item.insert("isEditing".into(), json!(true));
                item.insert(
                    "editingStartedAt".into(),
                    json!(lease["startedAt"].as_u64()?),
                );
            }
            if let Some(v) = body.get("userName") {
                item.insert("userName".into(), json!(v.as_str()?));
            }
            item.insert("timestamp".into(), json!(row["timestamp"].as_str()?));
            item.insert("paused".into(), json!(row["paused"].as_bool()?));
            item.insert("userTurnId".into(), json!(id));
            item.insert("$cid".into(), json!(rev));
            item.insert("$queueRevision".into(), json!(&rev[4..]));
            item.insert("task".into(), json!(body["task"].as_str()?));
            item.insert("acpSessionConfig".into(), body["acpSessionConfig"].clone());
            Some(Value::Object(item))
        })
}
