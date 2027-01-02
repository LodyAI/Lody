//! Session input protocol v1. The caller persists a prepared request before
//! dispatch or enqueue. A missing reply never selects a second transport or a new target.
use std::collections::BTreeMap;

use lody_mobile_projection::{
    RetryPendingInputState as State, SendTurnParams,
    session_input::{Receipt, host_queue, revision},
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    input_queue::{QueueBody, QueueCommand, QueueRequest, destination_id, identifier},
};
use loro_repo_client::Namespace;
use loro_repo_client::loro_repo_types::RoomKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::roost_access::{
    assert_roost_write_allowed, find_roost_turn_by_id, is_roost_session, machine_fields_from_rows,
    read_session_doc_root_strict, roost_read_sync,
};
use super::turns_helpers::is_encrypted_workspace;
use super::{
    best_effort_feature_rpc, load_session_meta_fields_cas, read_machine_rows, require_user_id,
    require_writable,
};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::runtime::LodyClientRuntime;

fn changed() -> PortError {
    PortError::new(PortErrorKind::Conflict, "input_owner_changed")
}
fn unconfirmed() -> PortError {
    PortError::new(PortErrorKind::Conflict, "queue_unconfirmed")
}

#[derive(PartialEq, Eq)]
struct Owner {
    workspace: WorkspaceId,
    session: SessionId,
    machine: String,
    user: String,
    roost: bool,
    owns_input: bool,
}

fn sorted(mut value: Value) -> PortResult<String> {
    value.sort_all_objects();
    serde_json::to_string(&value).map_err(|_| unconfirmed())
}

pub(super) fn offered(root: &Value, input: &str) -> bool {
    ["inputQueueOffers", "inputQueueHeads"]
        .iter()
        .any(|key| root[*key].get(input).is_some())
}

fn legacy(root: &Value, input: &str) -> bool {
    root.get("history")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .is_some_and(|entries| {
            entries
                .iter()
                .any(|e| e.get("id").unwrap_or(&serde_json::Value::Null) == input)
        })
        || root
            .get("mq")
            .unwrap_or(&serde_json::Value::Null)
            .as_array()
            .is_some_and(|rows| {
                rows.iter()
                    .any(|r| r.get("userTurnId").unwrap_or(&serde_json::Value::Null) == input)
            })
        || root
            .get("humanInputReceipts")
            .unwrap_or(&serde_json::Value::Null)
            .get(input)
            .is_some()
}

impl Owner {
    fn backend(&self) -> &'static str {
        if self.roost { "roost" } else { "loro" }
    }
    fn marker(&self) -> Value {
        json!({"machineId":self.machine,"userId":self.user,"sessionId":self.session.0,
            "workspaceId":self.workspace.0,"backend":self.backend()})
    }
    fn matches(&self, row: &Value) -> bool {
        row.get("machineId").unwrap_or(&serde_json::Value::Null) == &self.machine
            && row.get("userId").unwrap_or(&serde_json::Value::Null) == &self.user
            && row.get("sessionId").unwrap_or(&serde_json::Value::Null) == &self.session.0
            && row.get("workspaceId").unwrap_or(&serde_json::Value::Null) == &self.workspace.0
    }
    // Re-read machine and account scope on every invocation. A cached offer
    // remains binding even if the capability disappears during an upgrade.
    async fn resolve(
        runtime: &LodyClientRuntime,
        ws: &WorkspaceId,
        sid: &SessionId,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<Option<Self>> {
        if !matches!(
            runtime.e2ee_engine().workspace_security_mode(ws),
            lody_ports::WorkspaceSecurityMode::Plaintext
        ) {
            return Ok(None);
        }
        let Some(machine) = super::trimmed_str(fields.get("machineId")) else {
            return Ok(None);
        };
        let rows = map_to_flock_rows(
            &scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta())
                .await?
                .rows,
        );
        let catalog = machine_fields_from_rows(&rows, &machine);
        if !rows.is_empty() && catalog.is_none() {
            return Ok(None);
        }
        let local = read_machine_rows(runtime, ws, &machine)
            .await
            .and_then(|r| machine_fields_from_rows(&r, &machine));
        let caps = local
            .as_ref()
            .and_then(|f| f.get("protocolCapabilities"))
            .or_else(|| catalog.as_ref()?.get("protocolCapabilities"));
        let supported = |key: &str| {
            caps.and_then(|c| c.get(key))
                .and_then(Value::as_u64)
                .is_some_and(|v| (1..=9_007_199_254_740_991).contains(&v))
        };
        if !supported("sessionQueueOperations") {
            return Ok(None);
        }
        let user = super::require_user_id(runtime, None).await?;
        if fields.get("userId").and_then(Value::as_str) != Some(user.as_str()) {
            return Ok(None);
        }
        if fields.get("isArchived") == Some(&Value::Bool(true)) {
            return Err(changed());
        }
        Ok(Some(Self {
            workspace: ws.clone(),
            session: sid.clone(),
            machine,
            user,
            roost: is_roost_session(fields),
            owns_input: supported("sessionInputOwnership"),
        }))
    }
    fn request(&self, operation_id: String, command: QueueCommand) -> QueueRequest {
        QueueRequest {
            operation_id,
            command,
            session_id: self.session.0.clone(),
            user_id: self.user.clone(),
            machine_id: self.machine.clone(),
        }
    }
    fn fingerprint(&self, req: &QueueRequest) -> PortResult<String> {
        Ok(hex::encode(Sha256::digest(
            sorted(json!([self.workspace.0, self.roost, req]))?.as_bytes(),
        )))
    }
    fn prepare(
        &self,
        input: &str,
        target: Option<&str>,
        body: QueueBody,
        enqueue: bool,
    ) -> PortResult<Value> {
        let input_id = input.to_owned();
        let (action, command) = if enqueue {
            if target.is_some() {
                return Err(changed());
            }
            ("enqueue", QueueCommand::Enqueue { input_id, body })
        } else {
            (
                "dispatch",
                QueueCommand::Dispatch {
                    input_id,
                    body,
                    history_backend: self.backend().to_owned(),
                    expected_turn_id: target.map(String::from),
                },
            )
        };
        let op = format!("{action}:{input}");
        if !identifier(input) || !identifier(&op) || target.is_some_and(|v| !identifier(v)) {
            return Err(changed());
        }
        let req = self.request(op, command);
        let mut value = json!(req);
        crate::util::json_set(&mut value, "workspaceId", json!(self.workspace.0))?;
        Ok(
            json!({"id":input,"state":"prepared","ownedRequest":sorted(value)?,
            "ownedRevision":format!("qr1:{}",self.fingerprint(&req)?)}),
        )
    }
    fn read_input(
        &self,
        raw: &Value,
        input: &str,
        target: Option<&str>,
        revision: Option<&str>,
    ) -> PortResult<QueueRequest> {
        let mut value: Value =
            serde_json::from_str(raw.as_str().ok_or_else(changed)?).map_err(|_| changed())?;
        if !self.matches(&value) {
            return Err(changed());
        }
        value
            .as_object_mut()
            .ok_or_else(changed)?
            .remove("workspaceId");
        let req: QueueRequest = serde_json::from_value(value.clone()).map_err(|_| changed())?;
        let (action, input_id, body) = match &req.command {
            QueueCommand::Dispatch {
                input_id,
                body,
                history_backend,
                expected_turn_id,
            } if history_backend == self.backend() && expected_turn_id.as_deref() == target => {
                ("dispatch", input_id, body)
            }
            QueueCommand::Enqueue { input_id, body } if target.is_none() => {
                ("enqueue", input_id, body)
            }
            _ => return Err(changed()),
        };
        if value != json!(req)
            || req.operation_id != format!("{action}:{input}")
            || !identifier(&req.operation_id)
            || !identifier(input)
            || target.is_some_and(|v| !identifier(v))
            || input_id != input
            || !body.acp_session_config.is_object()
            || revision.and_then(|v| v.strip_prefix("qr1:"))
                != Some(self.fingerprint(&req)?.as_str())
        {
            return Err(changed());
        }
        Ok(req)
    }

    fn check(&self, req: &QueueRequest, r: &Receipt) -> PortResult<()> {
        if r.operation_id != req.operation_id
            || json!(req.command).get("action").and_then(Value::as_str) != Some(r.action.as_str())
            || r.fingerprint != self.fingerprint(req)?
        {
            return Err(unconfirmed());
        }
        if r.state == "rejected" {
            return Ok(());
        }
        let valid = match &req.command {
            QueueCommand::Dispatch {
                input_id,
                expected_turn_id,
                ..
            } => {
                r.input_id.as_ref() == Some(input_id)
                    && r.expected_turn_id == *expected_turn_id
                    && r.revision_id.is_some()
            }
            QueueCommand::Enqueue { input_id, .. } | QueueCommand::ResolveEnqueue { input_id } => {
                r.input_id.as_ref() == Some(input_id) && r.state == "accepted"
            }
            QueueCommand::Save { revision_id, .. } => {
                r.state == "accepted"
                    && r.revision_id.is_some()
                    && r.source_revision_id.as_ref() == Some(revision_id)
            }
            QueueCommand::Steer {
                revision_id,
                expected_turn_id,
            }
            | QueueCommand::Interrupt {
                revision_id,
                expected_turn_id,
            } => {
                r.revision_id.as_ref() == Some(revision_id)
                    && r.expected_turn_id.as_ref() == Some(expected_turn_id)
            }
            QueueCommand::Lock { revision_id, .. }
            | QueueCommand::Unlock { revision_id, .. }
            | QueueCommand::Remove { revision_id, .. }
            | QueueCommand::Send { revision_id } => r.revision_id.as_ref() == Some(revision_id),
            QueueCommand::Reorder { .. } => r.state == "accepted",
        };
        if valid { Ok(()) } else { Err(unconfirmed()) }
    }
    async fn store(&self, runtime: &LodyClientRuntime, req: &QueueRequest) -> PortResult<Receipt> {
        let ws = &self.workspace;
        let sid = &self.session;
        if self.roost {
            let (_, meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
            assert_roost_write_allowed(runtime, ws, &meta, None).await?;
        }
        let (_, meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let current = Self::resolve(runtime, ws, sid, &meta)
            .await?
            .ok_or_else(changed)?;
        require_writable(runtime, ws)?;
        if current != *self
            || is_encrypted_workspace(runtime, ws)
            || (matches!(req.command, QueueCommand::Dispatch { .. }) && !self.owns_input)
        {
            return Err(changed());
        }
        let reply = best_effort_feature_rpc(
            runtime,
            ws,
            &self.machine,
            "session/queue-operation",
            json!(req),
        )
        .await?;
        if reply.get("type").unwrap_or(&serde_json::Value::Null)
            != "session/queue-operation_response"
            || reply.get("sessionId").unwrap_or(&serde_json::Value::Null) != &self.session.0
        {
            return Err(unconfirmed());
        }
        let receipt = Receipt::read(reply.get("receipt").unwrap_or(&serde_json::Value::Null))
            .ok_or_else(unconfirmed)?;
        self.check(req, &receipt)?;
        Ok(receipt)
    }
}

fn unknown(id: &str) -> Value {
    json!({"id":id,"state":"unknown","reason":"queue_unconfirmed"})
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn dispatch(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    meta: &BTreeMap<String, Value>,
    params: &SendTurnParams,
    input: &str,
    raw: &Value,
) -> PortResult<Value> {
    let owner = Owner::resolve(runtime, ws, sid, meta)
        .await?
        .ok_or_else(changed)?;
    if params.id.as_deref() != Some(input)
        || params.machine_id != owner.machine
        || params.user_id.as_ref().is_some_and(|u| *u != owner.user)
    {
        return Err(changed());
    }
    let target = params.steer_target.as_deref();
    let req = owner.read_input(raw, input, target, params.owned_revision.as_deref())?;
    // The owner fences a duplicate by operation ID and body before execution.
    let Ok(receipt) = owner.store(runtime, &req).await else {
        return Ok(unknown(input));
    };
    if receipt.state == "rejected" {
        return Ok(unknown(input));
    }
    Ok(if receipt.action == "enqueue" {
        json!({"id":input,"state":"queued","revisionId":receipt.revision_id})
    } else if target.is_some() {
        json!({"id":input,"state":"uploaded","awaitingGuide":true})
    } else {
        json!({"id":input,"state":"accepted","rpcAccepted":true})
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn offer(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    meta: &BTreeMap<String, Value>,
    root: &Value,
    params: &SendTurnParams,
    input: &str,
    machine: &str,
    user: &str,
    active_target: Option<&str>,
    roost: &[lody_mobile_projection::RawRoostTurn],
    options: &lody_mobile_projection::RoostProjectionOptions,
    body: QueueBody,
) -> PortResult<Option<Value>> {
    if offered(root, input)
        || root
            .get("history")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|entries| {
                entries.iter().any(|e| {
                    e.get("id").unwrap_or(&serde_json::Value::Null) == input
                        && e.get("queueRevisionId").is_some()
                })
            })
    {
        return Ok(Some(unknown(input)));
    }
    let legacy_pending = root
        .get("mq")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|q| !q.is_empty());
    let owned_pending = root
        .get("inputQueue")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|q| !q.is_empty());
    if legacy(root, input) {
        return Ok(None);
    }
    let Some(owner) = Owner::resolve(runtime, ws, sid, meta).await? else {
        return Ok(owned_pending
            .then(|| json!({"id":input,"state":"not_sent","reason":"queue_owner_unavailable"})));
    };
    if owner.machine != machine || owner.user != user {
        return Err(changed());
    }
    let history = root
        .get("history")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let remote = lody_mobile_projection::roost_history::reconstruct_roost_entries_with_options(
        roost, options,
    );
    if remote.iter().any(|e| {
        e.get("id").unwrap_or(&serde_json::Value::Null) == input
            && e.get("queueRevisionId").is_some()
    }) {
        return Ok(Some(unknown(input)));
    }
    if remote
        .iter()
        .any(|e| e.get("id").unwrap_or(&serde_json::Value::Null) == input)
    {
        return Ok(None);
    }
    let target = params
        .steer_target
        .as_deref()
        .or(active_target)
        .filter(|_| params.guide == Some(true) && params.switch_agent_config_id.is_none());
    let queued = active_target.is_none()
        && (params.queue == Some(true)
            || legacy_pending
            || owned_pending
            || root
                .get("meta")
                .and_then(|v| v.get("queuePaused"))
                .unwrap_or(&serde_json::Value::Null)
                == true
            || super::turns_helpers::entries_have_in_flight(history, Some(input))
            || super::turns_helpers::entries_have_in_flight(&remote, Some(input)));
    let direct = owner.owns_input
        && (!queued || target.is_some())
        && (params.guide != Some(true) || target.is_some());
    if direct || (queued && !legacy_pending && target.is_none()) {
        return owner.prepare(input, target, body, !direct).map(Some);
    }
    if owned_pending && active_target.is_none() {
        return Err(changed());
    }
    Ok(None)
}

pub(super) fn bound(params: &Value) -> bool {
    params.get("readOnly").unwrap_or(&serde_json::Value::Null) == true
        || params
            .get("repairDispatch")
            .unwrap_or(&serde_json::Value::Null)
            == true
        || [
            "ownedRequest",
            "ownedRevision",
            "steerTarget",
            "queueSourceCid",
            "queueSourceId",
            "queueSourceRevision",
            "queueOperationId",
        ]
        .iter()
        .any(|k| !params[*k].is_null())
}

fn pending() -> Value {
    json!({"state":"pending"})
}

impl Owner {
    // Missing *both* records means an identical operation may be stored.
    // Any disagreement, including a malformed receipt, means inspect only.
    fn inspect_input(&self, root: &Value, req: &QueueRequest, input: &str) -> Option<State> {
        let op = req.operation_id.as_str();
        if root
            .get("inputQueueReceipts")
            .unwrap_or(&serde_json::Value::Null)
            .get(op)
            .is_none()
        {
            return offered(root, input).then_some(State::Pending);
        }
        let Some(receipt) = Receipt::lookup(root, op) else {
            return Some(State::Pending);
        };
        if self.check(req, &receipt).is_err() || receipt.state == "rejected" {
            return Some(State::Pending);
        }
        if receipt.action == "enqueue" {
            return Some(self.enqueue_state(root, input, &receipt));
        }
        if root
            .get("inputQueueHeads")
            .and_then(|h| h.get(input))
            .unwrap_or(&Value::Null)
            != op
            || !receipt.revision_id.as_ref().is_some_and(|rev| {
                root.get("inputQueueClaims")
                    .and_then(|c| c.get(rev))
                    .unwrap_or(&Value::Null)
                    == op
            })
        {
            return Some(State::Pending);
        }
        Some(receipt.decision())
    }

    fn unclaimed(&self, root: &Value, input: &str, rev: &str) -> bool {
        host_queue(root).any(|row| {
            row.get("userTurnId").unwrap_or(&serde_json::Value::Null) == input
                && row.get("$cid").unwrap_or(&Value::Null) == rev
                && row.get("claim").is_none_or(serde_json::Value::is_null)
                && self.matches(&row)
        })
    }

    fn enqueue_state(&self, root: &Value, input: &str, r: &Receipt) -> State {
        let Some(rev) = r.revision_id.as_deref() else {
            return State::Pending;
        };
        if root
            .get("inputQueueHeads")
            .and_then(|h| h.get(input))
            .unwrap_or(&Value::Null)
            == &r.operation_id
            && self.unclaimed(root, input, rev)
        {
            return State::Queued;
        }
        if Receipt::evidence(root, input, rev)
            .is_some_and(|r| r.input_id.as_deref() == Some(input) && r.decision() == State::Settled)
        {
            return State::Settled;
        }
        State::Pending
    }

    fn inspect_transfer(
        &self,
        root: &Value,
        options: &Value,
        id: &str,
        entry: Option<&Value>,
    ) -> Option<State> {
        let rev = options.get("queueSourceCid").and_then(Value::as_str)?;
        let input = options.get("queueSourceId").and_then(Value::as_str)?;
        let target = match options.get("steerTarget").unwrap_or(&Value::Null) {
            Value::Null => None,
            value => Some(value.as_str()?),
        };
        if !revision(rev)
            || rev.get(4..).is_none_or(|suffix| {
                options.get("queueSourceRevision").and_then(Value::as_str) != Some(suffix)
            })
            || (id != input && id != destination_id(input, true))
        {
            return None;
        }
        if root
            .get("inputQueueClaims")
            .and_then(|c| c.get(rev))
            .is_none()
        {
            if entry.is_some() {
                return None;
            }
            let r = Receipt::lookup(
                root,
                options.get("queueOperationId").and_then(Value::as_str)?,
            )?;
            if r.state != "rejected"
                || r.revision_id.as_deref() != Some(rev)
                || r.action != if target.is_some() { "steer" } else { "send" }
                || r.expected_turn_id.as_deref() != target
                || r.input_id.as_ref().is_some_and(|v| v != input)
                || !matches!(
                    r.outcome.as_deref(),
                    Some("locked" | "busy" | "revision_changed")
                )
            {
                return None;
            }
            let head = Receipt::lookup(
                root,
                root.get("inputQueueHeads")
                    .and_then(|h| h.get(input))
                    .and_then(Value::as_str)?,
            )?;
            if head.state == "accepted"
                && head.input_id.as_deref() == Some(input)
                && matches!(head.action.as_str(), "enqueue" | "save" | "pause")
                && head.revision_id.as_deref() == Some(rev)
                && self.unclaimed(root, input, rev)
            {
                return Some(State::Queued);
            }
            return None;
        }
        let r = Receipt::evidence(root, id, rev)?;
        let row = entry?;
        if r.input_id.as_deref() != Some(input)
            || row.get("role").unwrap_or(&Value::Null) != "user"
            || row.get("userId").unwrap_or(&Value::Null) != &self.user
            || row.get("id").unwrap_or(&Value::Null) != id
            || row.get("queueRevisionId").unwrap_or(&Value::Null) != rev
            || host_queue(root).any(|item| item.get("$cid").unwrap_or(&Value::Null) == rev)
        {
            return None;
        }
        let decision = r.decision();
        match r.action.as_str() {
            // A losing Send can retire the revision, but cannot claim a live Steer.
            "steer" if target.is_none() => (decision == State::Settled).then_some(decision),
            "steer" if r.expected_turn_id.as_deref() == target => Some(decision),
            "automatic" | "send" | "interrupt" => Some(decision),
            _ => None,
        }
    }

    async fn inspect_legacy_offer(
        &self,
        runtime: &LodyClientRuntime,
        root: &Value,
        input: &str,
        entry: Option<&Value>,
        read_only: bool,
    ) -> Value {
        if root
            .get("inputQueueOffers")
            .and_then(|o| o.get(input))
            .unwrap_or(&Value::Null)
            != &self.marker()
        {
            return pending();
        }
        // Compatibility only: an old marker is not a recoverable command.
        if let Some(r) = Receipt::lookup(root, &format!("enqueue:{input}")) {
            if r.action != "enqueue"
                || r.state != "accepted"
                || r.input_id.as_deref() != Some(input)
            {
                return pending();
            }
            let state = self.enqueue_state(root, input, &r);
            if state == State::Pending
                || entry.is_some_and(|e| {
                    state != State::Settled
                        || e.get("id").unwrap_or(&serde_json::Value::Null) != input
                        || e.get("userId").unwrap_or(&serde_json::Value::Null) != &self.user
                        || e.get("role").unwrap_or(&serde_json::Value::Null) != "user"
                        || e.get("queueRevisionId").and_then(serde_json::Value::as_str)
                            != r.revision_id.as_deref()
                })
            {
                return pending();
            }
            return json!({"state":state,"revisionId":r.revision_id});
        }
        if entry.is_some()
            || host_queue(root)
                .any(|row| row.get("userTurnId").unwrap_or(&serde_json::Value::Null) == input)
        {
            return pending();
        }
        if !read_only {
            let req = self.request(
                format!("resolve:{input}"),
                QueueCommand::ResolveEnqueue {
                    input_id: input.to_owned(),
                },
            );
            if let Ok(r) = self.store(runtime, &req).await
                && r.state == "accepted"
                && r.outcome.as_deref() == Some("not_saved")
            {
                return json!({"state":"terminal"});
            }
        }
        pending()
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn inspect(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    meta: &BTreeMap<String, Value>,
    input: &str,
    options: &Value,
    root: &Value,
) -> PortResult<Option<Value>> {
    let bound = bound(options);
    if is_encrypted_workspace(runtime, ws) {
        return Ok(bound.then(pending));
    }
    if !bound && !offered(root, input) {
        let versioned = root
            .get("history")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|rows| {
                rows.iter().any(|v| {
                    v.get("id").unwrap_or(&serde_json::Value::Null) == input
                        && v.get("queueRevisionId").is_some()
                })
            });
        return Ok(versioned.then(pending));
    }
    let user = require_user_id(runtime, None).await?;
    if meta.get("userId").and_then(Value::as_str) != Some(user.as_str()) {
        return Ok(Some(pending()));
    }
    let current = Owner::resolve(runtime, ws, sid, meta).await?;
    // Capability loss prevents writes. It does not erase earlier ownership.
    let writable = current.is_some();
    let owner = current.unwrap_or(Owner {
        workspace: ws.clone(),
        session: sid.clone(),
        machine: super::trimmed_str(meta.get("machineId")).ok_or_else(changed)?,
        user,
        roost: is_roost_session(meta),
        owns_input: false,
    });
    let read_only =
        options.get("readOnly").unwrap_or(&serde_json::Value::Null) == true || !writable;
    let target = options
        .get("steerTarget")
        .and_then(serde_json::Value::as_str);
    if !options
        .get("ownedRequest")
        .is_none_or(serde_json::Value::is_null)
        || !options
            .get("ownedRevision")
            .is_none_or(serde_json::Value::is_null)
    {
        if !options
            .get("queueSourceCid")
            .is_none_or(serde_json::Value::is_null)
        {
            return Ok(Some(pending()));
        }
        let req = owner.read_input(
            options
                .get("ownedRequest")
                .unwrap_or(&serde_json::Value::Null),
            input,
            target,
            options
                .get("ownedRevision")
                .and_then(serde_json::Value::as_str),
        )?;
        let enqueue = matches!(req.command, QueueCommand::Enqueue { .. });
        if let Some(state) = owner.inspect_input(root, &req, input) {
            return Ok(Some(
                if enqueue && matches!(state, State::Queued | State::Settled) {
                    json!({"state":state,"revisionId":options.get("ownedRevision").unwrap_or(&serde_json::Value::Null)})
                } else {
                    json!({"state":state})
                },
            ));
        }
        if !read_only
            && (enqueue || owner.owns_input)
            && !legacy(root, input)
            && let Ok(receipt) = owner.store(runtime, &req).await
            && receipt.state != "rejected"
        {
            return Ok(Some(if enqueue {
                json!({"state":"queued","revisionId":receipt.revision_id})
            } else {
                json!({"state":if target.is_some(){"steer_confirming"}else{"accepted"}})
            }));
        }
        return Ok(Some(pending()));
    }
    let entry = if owner.roost {
        find_roost_turn_by_id(
            ns,
            ws,
            sid,
            input,
            roost_read_sync(runtime, ws),
            false,
            None,
        )
        .await
        .map_err(|_| unconfirmed())?
        .map(|e| e.entry)
    } else {
        root.get("history")
            .unwrap_or(&serde_json::Value::Null)
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|v| v.get("id").unwrap_or(&serde_json::Value::Null) == input)
            })
            .cloned()
    };
    if !options
        .get("queueSourceCid")
        .is_none_or(serde_json::Value::is_null)
        || !options
            .get("queueSourceId")
            .is_none_or(serde_json::Value::is_null)
        || !options
            .get("queueSourceRevision")
            .is_none_or(serde_json::Value::is_null)
    {
        let state = owner
            .inspect_transfer(root, options, input, entry.as_ref())
            .unwrap_or(State::Pending);
        return Ok(Some(json!({"state":state})));
    }
    if offered(root, input) {
        return Ok(Some(
            owner
                .inspect_legacy_offer(runtime, root, input, entry.as_ref(), read_only)
                .await,
        ));
    }
    if let Some(e) = entry
        && e.get("role").unwrap_or(&serde_json::Value::Null) == "user"
        && e.get("userId").unwrap_or(&serde_json::Value::Null) == &owner.user
        && e.get("queueRevisionId").is_none()
        && matches!(
            e.get("status").and_then(serde_json::Value::as_str),
            Some("handled" | "failed" | "canceled")
        )
    {
        return Ok(Some(json!({"state":"settled"})));
    }
    Ok(Some(pending()))
}

use super::turns_helpers::edited_queue_body;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;
use lody_mobile_projection::{ControlTurnParams, ManageMessageQueueParams as Manage};

fn rejection(reason: &str) -> Value {
    json!({"state":"rejected","reason":reason})
}
fn matched_destination(row: &Value, r: &Receipt) -> bool {
    let Some(id) = row.get("userTurnId").and_then(serde_json::Value::as_str) else {
        return false;
    };
    let destination = destination_id(
        id,
        row.get("paused").unwrap_or(&serde_json::Value::Null) == true,
    );
    r.input_id.as_deref() == Some(id) && r.destination_id.as_ref() == Some(&destination)
}
fn operation_id(params: &Value) -> PortResult<String> {
    if params
        .get("queueOperationId")
        .is_none_or(serde_json::Value::is_null)
    {
        return random_uuid_v4();
    }
    params
        .get("queueOperationId")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .filter(|s| identifier(s))
        .map(String::from)
        .ok_or_else(changed)
}
fn queue_result(r: &Receipt) -> Value {
    if r.state != "rejected" {
        return json!({"state":"ok"});
    }
    let gone = matches!(
        r.outcome.as_deref(),
        Some("revision_changed" | "claimed" | "lease_changed")
    );
    json!({"state":if gone{"gone"}else{"rejected"},"reason":r.outcome})
}
fn queue_unknown() -> Value {
    json!({"state":"unknown","reason":"queue_unconfirmed"})
}
pub(super) fn is_revision_operation(params: &Value) -> bool {
    ["queueSourceCid", "itemId"]
        .iter()
        .any(|k| params[*k].as_str().is_some_and(revision))
        || ["expectedIds", "orderedIds"].iter().any(|k| {
            params[*k]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v.as_str().is_some_and(revision)))
        })
}
#[allow(clippy::too_many_arguments)]
pub(super) async fn manage(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    meta: &BTreeMap<String, Value>,
    coordinator: &WorkspaceSessionCoordinator,
    parsed: &Manage,
    params: &Value,
) -> PortResult<Value> {
    let Some(owner) = Owner::resolve(runtime, ws, sid, meta).await? else {
        return Ok(rejection("session_owner_changed"));
    };
    let (_, root) = read_session_doc_root_strict(runtime, ns, ws, sid).await?;
    if let Manage::Reorder { ordered_ids, .. } = parsed {
        let Some(expected) = params
            .get("expectedIds")
            .unwrap_or(&serde_json::Value::Null)
            .as_array()
            .filter(|ids| !ids.is_empty())
        else {
            return Ok(rejection("order_changed"));
        };
        if root
            .get("mq")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|items| !items.is_empty())
            || !ordered_ids.iter().all(|v| revision(v))
            || !expected.iter().all(|v| v.as_str().is_some_and(revision))
        {
            return Ok(rejection("mixed_queue"));
        }
        let expected = expected
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        let req = owner.request(
            random_uuid_v4()?,
            QueueCommand::Reorder {
                expected,
                ordered: ordered_ids.clone(),
            },
        );
        return Ok(owner
            .store(runtime, &req)
            .await
            .as_ref()
            .map_or_else(|_| queue_unknown(), queue_result));
    }
    let revision_id = params
        .get("itemId")
        .unwrap_or(&serde_json::Value::Null)
        .as_str()
        .filter(|v| revision(v))
        .ok_or_else(changed)?
        .to_owned();
    let Some(row) = host_queue(&root)
        .find(|r| r.get("$cid").unwrap_or(&serde_json::Value::Null) == &revision_id)
    else {
        return Ok(json!({"state":"gone"}));
    };
    if !owner.matches(&row) {
        return Ok(rejection("session_owner_changed"));
    }
    let proposed = matches!(parsed, Manage::Lock { .. })
        .then(random_uuid_v4)
        .transpose()?;
    let lease = coordinator.queue_lease(sid, &revision_id, proposed);
    let command = match parsed {
        Manage::Remove { .. } => QueueCommand::Remove {
            revision_id: revision_id.clone(),
            lease_id: lease.clone(),
        },
        Manage::Send {
            machine_id,
            user_id,
            ..
        } => {
            if *machine_id != owner.machine
                || *user_id != owner.user
                || params
                    .get("queueSourceCid")
                    .unwrap_or(&serde_json::Value::Null)
                    != &revision_id
                || params.get("queueSourceRevision").unwrap_or(&Value::Null)
                    != row.get("$queueRevision").unwrap_or(&Value::Null)
            {
                return Ok(rejection("revision_changed"));
            }
            QueueCommand::Send {
                revision_id: revision_id.clone(),
            }
        }
        _ => {
            let Some(lease_id) = lease.clone() else {
                return Ok(rejection("lease_changed"));
            };
            match parsed {
                Manage::Lock { .. } => QueueCommand::Lock {
                    revision_id: revision_id.clone(),
                    lease_id,
                },
                Manage::Unlock { .. } => QueueCommand::Unlock {
                    revision_id: revision_id.clone(),
                    lease_id,
                },
                Manage::Save { user_id, .. } if *user_id == owner.user => {
                    let body = edited_queue_body(parsed, &row)?;
                    QueueCommand::Save {
                        revision_id: revision_id.clone(),
                        lease_id,
                        body,
                    }
                }
                _ => return Ok(rejection("session_owner_changed")),
            }
        }
    };
    // The native edit was checkpointed with this operation ID. Changing it
    // would detach the receipt from that draft on a lost or delayed reply.
    let op = match &command {
        QueueCommand::Save { lease_id, .. }
            if params
                .get("queueOperationId")
                .is_none_or(serde_json::Value::is_null) =>
        {
            format!("save:{lease_id}")
        }
        QueueCommand::Send { .. } | QueueCommand::Save { .. } => operation_id(params)?,
        _ => random_uuid_v4()?,
    };
    let req = owner.request(op, command);
    let Ok(receipt) = owner.store(runtime, &req).await else {
        return Ok(queue_unknown());
    };
    if receipt.state != "rejected"
        && receipt.input_id.as_deref() != row.get("userTurnId").and_then(serde_json::Value::as_str)
    {
        return Ok(queue_unknown());
    }
    if let Some(id) = lease
        && match parsed {
            Manage::Unlock { .. } => true,
            Manage::Lock { .. } => receipt.state == "rejected",
            Manage::Save { .. } | Manage::Remove { .. } => {
                receipt.state == "accepted" || receipt.outcome.as_deref() == Some("lease_changed")
            }
            _ => false,
        }
    {
        coordinator.release_queue_lease(sid, &revision_id, &id);
    }
    if matches!(parsed, Manage::Send { .. })
        && receipt.state != "rejected"
        && !matched_destination(&row, &receipt)
    {
        return Ok(queue_unknown());
    }
    if matches!(parsed, Manage::Save { .. }) && receipt.state == "accepted" {
        return Ok(json!({"state":"ok", "revisionId":receipt.revision_id}));
    }
    Ok(queue_result(&receipt))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn steer(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
    meta: &BTreeMap<String, Value>,
    root: &Value,
    parsed: &ControlTurnParams,
    params: &Value,
) -> PortResult<Option<Value>> {
    let id = parsed.message_id.as_deref().unwrap_or("");
    let owned =
        host_queue(root).find(|r| r.get("userTurnId").unwrap_or(&serde_json::Value::Null) == id);
    if !is_revision_operation(params) && owned.is_none() && !offered(root, id) {
        return Ok(None);
    }
    let refused = || Some(json!({"state":"not_applied","reason":"revision_changed"}));
    let Some(row) = owned else {
        return Ok(refused());
    };
    let Some(owner) = Owner::resolve(runtime, ws, sid, meta).await? else {
        return Ok(refused());
    };
    if parsed.machine_id != owner.machine
        || !owner.matches(&row)
        || row.get("$cid").unwrap_or(&Value::Null)
            != params.get("queueSourceCid").unwrap_or(&Value::Null)
        || row.get("$queueRevision").unwrap_or(&Value::Null)
            != params.get("queueSourceRevision").unwrap_or(&Value::Null)
        || !identifier(&parsed.turn_id)
    {
        return Ok(refused());
    }
    let revision_id = row
        .get("$cid")
        .and_then(Value::as_str)
        .ok_or_else(changed)?
        .to_owned();
    let expected_turn_id = parsed.turn_id.clone();
    let interrupt = parsed.interrupt == Some(true);
    let command = if interrupt {
        QueueCommand::Interrupt {
            revision_id,
            expected_turn_id,
        }
    } else {
        QueueCommand::Steer {
            revision_id,
            expected_turn_id,
        }
    };
    let req = owner.request(operation_id(params)?, command);
    let Ok(r) = owner.store(runtime, &req).await else {
        return Ok(Some(queue_unknown()));
    };
    if r.state == "rejected" {
        return Ok(Some(json!({"state":"not_applied","reason":r.outcome})));
    }
    if !matched_destination(&row, &r) {
        return Ok(Some(queue_unknown()));
    }
    if interrupt {
        return Ok(Some(json!({"state":"waiting"})));
    }
    if r.state != "queue_consumed" {
        return Ok(Some(queue_unknown()));
    }
    Ok(Some(match (r.decision(), r.outcome.as_deref()) {
        (State::SteerApplied | State::Settled, Some("applied")) => json!({"state":"applied"}),
        (State::SteerWaiting | State::Settled, Some("not-applied")) => json!({"state":"waiting"}),
        _ => queue_unknown(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_operations_are_portable_and_cannot_change_owner_or_target() {
        let v: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/shared/src/session-input-vectors.json"
        ))
        .unwrap();
        let target = Some("assistant-active");
        for roost in [false, true] {
            let owner = Owner {
                workspace: WorkspaceId("w1".into()),
                session: SessionId("s1".into()),
                machine: "m1".into(),
                user: "u1".into(),
                roost,
                owns_input: true,
            };
            let prepared = owner
                .prepare(
                    "turn",
                    None,
                    serde_json::from_value(v["request"]["command"]["body"].clone()).unwrap(),
                    true,
                )
                .unwrap();
            let rev = prepared["ownedRevision"].as_str().unwrap();
            let raw = &prepared["ownedRequest"];
            let req = owner.read_input(raw, "turn", None, Some(rev)).unwrap();
            assert!(owner.read_input(raw, "turn", target, Some(rev)).is_err());
            assert!(
                owner
                    .read_input(raw, "turn", None, v["receipt"]["revisionId"].as_str())
                    .is_err()
            );
            let cmd = json!(req.command);
            assert_eq!(cmd["body"], v["request"]["command"]["body"]);
            let op = "enqueue:turn";
            let mut root = json!({"inputQueueReceipts":{op:{
                "action":"enqueue","inputId":"turn","operationId":op,"state":"accepted",
                "revisionId":rev,"fingerprint":&rev[4..],"sourceFingerprint":"f".repeat(64)
            }}});
            let probe = |root: &Value| owner.inspect_input(root, &req, "turn");
            assert_eq!(probe(&root), Some(State::Pending));
            root["inputQueue"] = json!([{"sessionId":"s1","machineId":"m1","workspaceId":"w1","userId":"u1",
                "inputId":"turn","revisionId":rev,"body":cmd["body"],"paused":false,"timestamp":"2026-10-01"}]);
            assert_eq!(probe(&root), Some(State::Pending));
            root["inputQueueHeads"] = json!({"turn":op});
            assert_eq!(probe(&root), Some(State::Queued));
            root["inputQueue"][0]["claim"] = json!("other");
            assert_eq!(probe(&root), Some(State::Pending));
            let mut fixture = v["request"].clone();
            fixture["command"]["historyBackend"] = json!(owner.backend());
            let prepared = owner
                .prepare(
                    "turn",
                    target,
                    serde_json::from_value(fixture["command"]["body"].clone()).unwrap(),
                    false,
                )
                .unwrap();
            let revision = if roost {
                &v["roostRevision"]
            } else {
                &v["receipt"]["revisionId"]
            };
            assert_eq!(&prepared["ownedRevision"], revision);
            assert_eq!(prepared["ownedRequest"], sorted(fixture.clone()).unwrap());
            let req = owner
                .read_input(&prepared["ownedRequest"], "turn", target, revision.as_str())
                .unwrap();
            assert!(
                owner
                    .read_input(
                        &prepared["ownedRequest"],
                        "turn",
                        Some("other"),
                        revision.as_str()
                    )
                    .is_err()
            );
            for key in [
                "userId",
                "workspaceId",
                "sessionId",
                "machineId",
                "operationId",
            ] {
                let mut changed = fixture.clone();
                changed[key] = json!("different");
                assert!(
                    owner
                        .read_input(
                            &json!(changed.to_string()),
                            "turn",
                            target,
                            revision.as_str()
                        )
                        .is_err()
                );
            }
            let mut root = json!({});
            assert_eq!(owner.inspect_input(&root, &req, "turn"), None);
            let op = "dispatch:turn";
            root["inputQueueHeads"] = json!({"turn":op});
            assert_eq!(
                owner.inspect_input(&root, &req, "turn"),
                Some(State::Pending)
            );
            let mut receipt = v["receipt"].clone();
            receipt["state"] = json!("claimed");
            receipt["revisionId"] = revision.clone();
            receipt["fingerprint"] = json!(&revision.as_str().unwrap()[4..]);
            root["inputQueueReceipts"] = json!({op:receipt});
            assert_eq!(
                owner.inspect_input(&root, &req, "turn"),
                Some(State::Pending)
            );
            root["inputQueueClaims"] = json!({(revision.as_str().unwrap()):op});
            assert_eq!(
                owner.inspect_input(&root, &req, "turn"),
                Some(State::SteerConfirming)
            );
            fixture["command"]["body"]["task"] = json!("different");
            assert!(
                owner
                    .read_input(
                        &json!(fixture.to_string()),
                        "turn",
                        target,
                        revision.as_str()
                    )
                    .is_err()
            );
            let mut other = req;
            if let QueueCommand::Dispatch { body, .. } = &mut other.command {
                body.task = "different".into();
            }
            assert_eq!(
                owner.inspect_input(&root, &other, "turn"),
                Some(State::Pending)
            );
        }
    }

    #[test]
    fn queue_handoff_requires_the_claim_and_exact_destination_in_both_histories() {
        let v: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/shared/src/session-input-vectors.json"
        ))
        .unwrap();
        let mut r = v["receipt"].clone();
        let rev = r["revisionId"].as_str().unwrap().to_owned();
        r["operationId"] = json!("tap");
        r["action"] = json!("steer");
        r["outcome"] = json!("applied");
        r["destinationId"] = json!("queue-resend:turn");
        r["delivery"] = json!({"phase":"applied","generation":7,"executionId":"assistant-active","historyFingerprint":v["historyFingerprint"]});
        let root = json!({"inputQueueHeads":{"turn":"tap"},"inputQueueClaims":{(rev.clone()):"tap"},"inputQueueReceipts":{"tap":r},"inputQueue":[v["queued"]]});
        let params = json!({"queueSourceId":"turn","queueSourceCid":rev,"queueSourceRevision":&rev[4..],"steerTarget":"assistant-active"});
        let mut row = v["history"].clone();
        let id = "queue-resend:turn";
        row["id"] = json!(id);
        for roost in [false, true] {
            let owner = Owner {
                workspace: WorkspaceId("w1".into()),
                session: SessionId("s1".into()),
                machine: "m1".into(),
                user: "u1".into(),
                roost,
                owns_input: true,
            };
            let probe =
                |root: &Value, row: Option<&Value>| owner.inspect_transfer(root, &params, id, row);
            assert_eq!(probe(&root, None), None);
            assert_eq!(probe(&root, Some(&row)), Some(State::SteerApplied));
            let mut edited = row.clone();
            edited["queueRevisionId"] = v["queued"]["revisionId"].clone();
            assert_eq!(probe(&root, Some(&edited)), None);
            let mut partial = root.clone();
            partial["inputQueueHeads"]["turn"] = json!("another");
            assert_eq!(probe(&partial, Some(&row)), None);
            partial["inputQueueHeads"] = json!({});
            assert_eq!(probe(&partial, Some(&row)), None);
            let mut different = root.clone();
            different["inputQueueReceipts"]["tap"]["expectedTurnId"] = json!("successor");
            assert_eq!(probe(&different, Some(&row)), None);
            let mut missing = root.clone();
            missing["inputQueueReceipts"]["tap"]
                .as_object_mut()
                .unwrap()
                .remove("delivery");
            assert_eq!(probe(&missing, Some(&row)), None);

            let mut send = params.clone();
            send.as_object_mut().unwrap().remove("steerTarget");
            send["queueOperationId"] = json!("losing-send");
            let inspect_send = |doc: &Value| owner.inspect_transfer(doc, &send, id, Some(&row));
            assert_eq!(inspect_send(&root), None);
            let mut settled = root.clone();
            settled["inputQueueReceipts"]["tap"]["delivery"]["terminal"] = json!("handled");
            assert_eq!(inspect_send(&settled), Some(State::Settled));
            let mut other_target = params.clone();
            for target in [json!("successor"), json!(false)] {
                other_target["steerTarget"] = target;
                assert_eq!(
                    owner.inspect_transfer(&settled, &other_target, id, Some(&row)),
                    None
                );
            }
            settled["inputQueueHeads"]["turn"] = json!("newer");
            assert_eq!(inspect_send(&settled), None);
        }
    }
}
