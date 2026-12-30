//! The Session owner alone mutates these roots. Old clients can still see and write
//! mq, but no mq deletion or edit can consume a host-owned revision.
//! Each call holds the same lock as promotion, cancellation and history replacement.
//! A decision and its replay protection are one RepoEngine commit. Only a later
//! step may write history, so there is always a recoverable source on restart.

use super::{
    DrainList,
    admission::{Admission, pending_input},
    commit_session_doc_delta, find_history_entry_map, json_to_loro_value, load_session_doc,
    loro_to_json, needs_full_read, parse_meta_session_info,
    queue::EDITING_LEASE_MS,
    read_session_meta_fields,
    roost::{QueueLookup, roost_append_raw_entry_locked, roost_find_queued_entry},
    write::{append_user_turn_to_loro_history, user_turn_entry},
};
use crate::hub::LoroEngineHub;
use lody_ports::{
    PortError, PortErrorKind, PortResult,
    input_queue::{
        QueueBody, QueueCommand, QueueContext, QueueProgress, QueueReceipt, QueueRequest,
        QueueStep, source_input_id,
    },
};
use loro::{LoroDoc, LoroList, ValueOrContainer};
use loro_repo_engine::RoomKey;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

mod delivery;
pub(super) use delivery::filter_pending;

const ROWS: &str = "inputQueue";
const RECEIPTS: &str = "inputQueueReceipts";
pub(super) const SUBMISSIONS: &str = "inputSubmissions";
const HEADS: &str = "inputQueueHeads";

pub(super) fn reserved(doc: &LoroDoc, id: &str) -> bool {
    let original = source_input_id(id);
    doc.get_map(HEADS).get(original).is_some()
}

// A late legacy copy can neither take over this revision nor block its recovery.
// A separate live legacy draft still retains its existing queue order.
fn legacy_precedes(doc: &LoroDoc, meta: &Value) -> bool {
    let mq = doc.get_movable_list("mq");
    (0..mq.len()).any(|i| {
        let Some(raw) = mq.get(i) else { return true };
        let row = loro_to_json(&raw.get_deep_value());
        row["paused"] != true
            && row["userTurnId"].as_str().is_none_or(|id| {
                !reserved(doc, id.trim()) && !super::admission::owned_marker(meta, id.trim())
            })
    })
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    workspace_id: String,
    session_id: String,
    machine_id: String,
    user_id: String,
    roost: bool,
    input_id: String,
    revision_id: String,
    timestamp: String,
    body: QueueBody,
    paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lease: Option<Lease>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claim: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    id: String,
    started_at: u64,
}

impl Row {
    fn fingerprint(&self) -> PortResult<String> {
        fingerprint(&(
            &self.workspace_id,
            &self.session_id,
            &self.machine_id,
            &self.user_id,
            self.roost,
            &self.input_id,
            &self.revision_id,
            &self.timestamp,
            &self.body,
            self.paused,
        ))
    }

    fn remaining(&self, now: u64) -> Option<u64> {
        let lease = self.lease.as_ref()?;
        let left = EDITING_LEASE_MS.saturating_sub(now.saturating_sub(lease.started_at));
        (left > 0).then_some(left)
    }

    fn lease_id(&self) -> Option<&str> {
        self.lease.as_ref().map(|lease| lease.id.as_str())
    }

    fn destination(&self) -> String {
        if self.paused {
            format!("queue-resend:{}", self.input_id)
        } else {
            self.input_id.clone()
        }
    }
}

fn invalid() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "Invalid queue operation")
}
fn conflict() -> PortError {
    PortError::new(
        PortErrorKind::Conflict,
        "Queue recovery evidence does not match",
    )
}
fn forbidden() -> PortError {
    PortError::new(
        PortErrorKind::Forbidden,
        "Queue owner is no longer authorized",
    )
}
fn storage_error<E: std::fmt::Display>(e: E) -> PortError {
    PortError::new(PortErrorKind::Internal, e.to_string())
}
fn decode<T: DeserializeOwned>(item: ValueOrContainer) -> PortResult<T> {
    serde_json::from_value(loro_to_json(&item.get_deep_value())).map_err(|_| conflict())
}
fn encode<T: Serialize>(value: &T) -> PortResult<loro::LoroValue> {
    Ok(json_to_loro_value(
        &serde_json::to_value(value).map_err(|_| invalid())?,
    ))
}

fn fingerprint(value: &impl Serialize) -> PortResult<String> {
    let mut wire = serde_json::to_value(value).map_err(|_| invalid())?;
    wire.sort_all_objects();
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(&wire).map_err(|_| invalid())?,
    )))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b":_-.".contains(&ch))
}

/// Version one accepts human plaintext input and uploaded references only.
/// The executable prompt may contain a Role prefix. It is independent of task.
fn validate_body(body: &QueueBody) -> PortResult<()> {
    use lody_ports::{
        SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES, SESSION_IMAGE_MAX_COUNT,
        SESSION_IMAGE_MAX_SIZE_BYTES, SessionImageMime,
    };
    let cfg = &body.acp_session_config;
    let config = cfg.as_object().ok_or_else(invalid)?;
    if config.keys().any(|k| {
        !matches!(
            k.as_str(),
            "prompt"
                | "inputBlocks"
                | "agentConfigId"
                | "cliType"
                | "agentType"
                | "modeId"
                | "modelId"
                | "configOptionValues"
                | "memory"
                | "mcpServerIds"
                | "agentRoleId"
                | "agentRoleRevision"
                | "agentRoleSnapshot"
                | "issuePRMentions"
                | "resume"
                | "chainDepth"
                | "taskToolsEnabled"
        )
    }) || cfg.get("chainDepth").is_some_and(|v| v.as_u64() != Some(0))
        || cfg.get("mcpServerIds").is_some_and(|v| {
            v.as_array()
                .is_none_or(|ids| ids.iter().any(|id| !id.is_string()))
        })
        || cfg.get("taskToolsEnabled").is_some_and(|v| !v.is_boolean())
        || cfg.get("configOptionValues").is_some_and(|v| {
            v.as_object()
                .is_none_or(|m| m.values().any(|v| !v.is_string() && !v.is_boolean()))
        })
    {
        return Err(invalid());
    }
    let prompt = cfg["prompt"].as_str().ok_or_else(invalid)?;
    let mut images = 0;
    let mut files = 0;
    if let Some(blocks) = cfg.get("inputBlocks") {
        for block in blocks.as_array().ok_or_else(invalid)? {
            let fields = block.as_object().ok_or_else(invalid)?;
            let required = |key: &str| block[key].as_str().is_some_and(|s| !s.trim().is_empty());
            let valid = match block["type"].as_str() {
                Some("text") => {
                    block["text"].is_string()
                        && block.get("spans").is_none_or(Value::is_array)
                        && fields
                            .keys()
                            .all(|k| matches!(k.as_str(), "type" | "text" | "spans"))
                }
                Some("image") => {
                    images += 1;
                    images <= SESSION_IMAGE_MAX_COUNT
                        && required("imageId")
                        && block["mimeType"]
                            .as_str()
                            .is_some_and(|mime| SessionImageMime::ALL_MIMES.contains(&mime))
                        && block["sizeBytes"]
                            .as_u64()
                            .is_some_and(|n| n > 0 && n <= SESSION_IMAGE_MAX_SIZE_BYTES)
                        && block.get("transport").is_none_or(|v| v == "r2")
                        && fields.keys().all(|k| {
                            matches!(
                                k.as_str(),
                                "type"
                                    | "imageId"
                                    | "transport"
                                    | "mimeType"
                                    | "fileName"
                                    | "sizeBytes"
                                    | "width"
                                    | "height"
                                    | "storageSessionId"
                            )
                        })
                }
                Some("file") => {
                    files += 1;
                    files <= SESSION_FILE_MAX_COUNT
                        && required("fileId")
                        && required("fileName")
                        && required("mimeType")
                        && required("sha256")
                        && block["textPreview"].is_boolean()
                        && block["sizeBytes"]
                            .as_u64()
                            .is_some_and(|n| n <= SESSION_FILE_MAX_SIZE_BYTES)
                        && block["transport"] == "r2"
                        && block["uploadedAt"].is_number()
                        && fields.keys().all(|k| {
                            matches!(
                                k.as_str(),
                                "type"
                                    | "fileId"
                                    | "fileName"
                                    | "mimeType"
                                    | "sizeBytes"
                                    | "sha256"
                                    | "textPreview"
                                    | "transport"
                                    | "uploadedAt"
                                    | "storageSessionId"
                            )
                        })
                }
                _ => false,
            };
            if !valid
                || block
                    .get("storageSessionId")
                    .is_some_and(|_| !required("storageSessionId"))
            {
                return Err(invalid());
            }
        }
    }
    if prompt.trim().is_empty() && files == 0 && images == 0 {
        return Err(invalid());
    }
    Ok(())
}

fn read_rows(list: &LoroList, ctx: &QueueContext<'_>, roost: bool) -> PortResult<Vec<Row>> {
    let mut seen = BTreeSet::new();
    let mut rows = Vec::with_capacity(list.len());
    for i in 0..list.len() {
        let row: Row = decode(list.get(i).ok_or_else(conflict)?)?;
        if row.workspace_id != ctx.workspace_id.0
            || row.session_id != ctx.session_id
            || row.machine_id != ctx.machine_id
            || row.user_id != ctx.user_id
            || row.roost != roost
        {
            return Err(forbidden());
        }
        if !seen.insert(row.input_id.clone()) {
            return Err(conflict());
        }
        rows.push(row);
    }
    Ok(rows)
}

fn replace(list: &LoroList, index: usize, row: &Row) -> PortResult<()> {
    list.delete(index, 1).map_err(storage_error)?;
    list.insert(index, encode(row)?).map_err(storage_error)
}

fn read_receipt(doc: &LoroDoc, id: &str) -> PortResult<Option<QueueReceipt>> {
    let receipt: Option<QueueReceipt> = doc.get_map(RECEIPTS).get(id).map(decode).transpose()?;
    if receipt.as_ref().is_some_and(|r| r.operation_id != id) {
        return Err(conflict());
    }
    Ok(receipt)
}

fn put_receipt(doc: &LoroDoc, receipt: &QueueReceipt) -> PortResult<()> {
    doc.get_map(RECEIPTS)
        .insert(&receipt.operation_id, encode(receipt)?)
        .map_err(storage_error)
}

fn head(doc: &LoroDoc, input_id: &str) -> PortResult<Option<QueueReceipt>> {
    let Some(op) = doc.get_map(HEADS).get(input_id) else {
        return Ok(None);
    };
    let key: String = decode(op)?;
    read_receipt(doc, &key)?.map(Some).ok_or_else(conflict)
}

fn bind_head(doc: &LoroDoc, row: &Row, receipt: &mut QueueReceipt) -> PortResult<()> {
    receipt.source_fingerprint = Some(row.fingerprint()?);
    doc.get_map(HEADS)
        .insert(&row.input_id, receipt.operation_id.as_str())
        .map_err(storage_error)
}

fn prove_owner(hub: &LoroEngineHub, ctx: &QueueContext<'_>) -> PortResult<Value> {
    let fields =
        read_session_meta_fields(hub, ctx.workspace_id, ctx.session_id)?.ok_or_else(forbidden)?;
    let info = parse_meta_session_info(ctx.session_id, &fields);
    if ctx.machine_id != hub.machine_id().0
        || info.machine_id != ctx.machine_id
        || info.owner_user_id.as_deref() != Some(ctx.user_id)
        || info.is_archived
        || info.is_deleted
        || fields.get("deletedAt").is_some_and(|v| !v.is_null())
        || fields
            .get("importFence")
            .is_some_and(|v| v["workspaceId"] == ctx.workspace_id.0)
    {
        return Err(forbidden());
    }
    Ok(Value::Object(fields))
}

fn history(
    hub: &LoroEngineHub,
    ctx: &QueueContext<'_>,
    doc: &LoroDoc,
    roost: bool,
    id: &str,
) -> PortResult<Option<Value>> {
    if roost {
        return roost_find_queued_entry(
            hub,
            ctx.workspace_id,
            ctx.session_id,
            id,
            QueueLookup::InputOrReply,
        );
    }
    Ok(find_history_entry_map(&doc.get_list("history"), id)
        .map(|entry| loro_to_json(&entry.get_deep_value())))
}

fn accepted(op: &str, action: &str, fingerprint: String) -> QueueReceipt {
    QueueReceipt {
        operation_id: op.into(),
        action: action.into(),
        state: "accepted".into(),
        fingerprint,
        source_fingerprint: None,
        input_id: None,
        revision_id: None,
        source_revision_id: None,
        destination_id: None,
        expected_turn_id: None,
        outcome: None,
        delivery: None,
    }
}

fn deny(mut decision: QueueReceipt, reason: &str) -> QueueReceipt {
    decision.state = "rejected".into();
    decision.outcome = Some(reason.into());
    decision
}

fn decision_progress(receipt: QueueReceipt, changed: bool) -> QueueProgress {
    QueueProgress {
        receipt: Some(receipt),
        changed,
        ..Default::default()
    }
}

struct Queue<'a> {
    hub: &'a LoroEngineHub,
    ctx: &'a QueueContext<'a>,
    doc: &'a LoroDoc,
    meta: &'a Value,
    list: LoroList,
    rows: Vec<Row>,
    roost: bool,
}

impl Queue<'_> {
    fn candidate(&self, request: &QueueRequest) -> PortResult<QueueReceipt> {
        let ctx = self.ctx;
        if request.machine_id != ctx.machine_id
            || request.user_id != ctx.user_id
            || request.session_id != ctx.session_id
        {
            return Err(forbidden());
        }
        if !valid_id(&request.operation_id)
            || request.operation_id.starts_with("auto:")
            || request.operation_id.starts_with("pause:")
            || (request.operation_id.starts_with("dispatch:")
                != matches!(request.command, QueueCommand::Dispatch { .. }))
        {
            return Err(invalid());
        }
        let digest = fingerprint(&(&ctx.workspace_id.0, self.roost, request))?;
        let action = serde_json::to_value(&request.command).map_err(|_| invalid())?;
        let candidate = accepted(
            &request.operation_id,
            action["action"].as_str().ok_or_else(invalid)?,
            digest,
        );
        Ok(candidate)
    }

    fn decide(
        &mut self,
        request: &QueueRequest,
        interrupt_target_matches: bool,
        inspect_only: bool,
    ) -> PortResult<QueueProgress> {
        let candidate = self.candidate(request)?;
        if let Some(prior) = read_receipt(self.doc, &request.operation_id)? {
            return Ok(decision_progress(
                if prior.fingerprint == candidate.fingerprint {
                    prior
                } else {
                    deny(candidate, "operation_conflict")
                },
                false,
            ));
        }
        // A late proof may still carry this very operation. Do not mint
        // another decision (even a negative receipt) from the partial view.
        if let QueueCommand::Dispatch { input_id, .. }
        | QueueCommand::Enqueue { input_id, .. }
        | QueueCommand::ResolveEnqueue { input_id } = &request.command
            && super::admission::owned_marker(self.meta, input_id)
            && head(self.doc, input_id)?.is_none()
        {
            return Err(conflict());
        }
        if inspect_only {
            return Ok(QueueProgress::default());
        }
        let receipt = self.evaluate(&request.command, candidate, interrupt_target_matches)?;
        put_receipt(self.doc, &receipt)?;
        Ok(decision_progress(receipt, true))
    }

    fn evaluate(
        &mut self,
        command: &QueueCommand,
        mut result: QueueReceipt,
        interrupt_target_matches: bool,
    ) -> PortResult<QueueReceipt> {
        let ctx = self.ctx;
        match command {
            QueueCommand::Enqueue { input_id, body }
            | QueueCommand::Dispatch { input_id, body, .. } => {
                validate_body(body)?;
                let direct = matches!(command, QueueCommand::Dispatch { .. });
                if let QueueCommand::Dispatch {
                    history_backend,
                    expected_turn_id,
                    ..
                } = command
                {
                    if history_backend != if self.roost { "roost" } else { "loro" }
                        || result.operation_id != format!("dispatch:{input_id}")
                        || expected_turn_id
                            .as_ref()
                            .is_some_and(|id| !valid_id(id) || id == input_id)
                    {
                        return Err(invalid());
                    }
                    result.expected_turn_id = expected_turn_id.clone();
                }
                if !valid_id(input_id)
                    || ["queue-resend:", "inbox-", "automation:", "schedule:"]
                        .iter()
                        .any(|prefix| input_id.starts_with(prefix))
                {
                    return Err(invalid());
                }
                result.input_id = Some(input_id.clone());
                if head(self.doc, input_id)?.is_some()
                    || Admission::new(self.meta, &ctx.workspace_id.0).retired(input_id)
                    || history(self.hub, ctx, self.doc, self.roost, input_id)?.is_some()
                {
                    return Ok(deny(result, "input_conflict"));
                }
                if !direct && !self.doc.get_movable_list("mq").is_empty() {
                    return Ok(deny(result, "legacy_queue"));
                }
                let row = Row {
                    workspace_id: ctx.workspace_id.0.clone(),
                    session_id: ctx.session_id.into(),
                    machine_id: ctx.machine_id.into(),
                    roost: self.roost,
                    user_id: ctx.user_id.into(),
                    input_id: input_id.clone(),
                    revision_id: format!("qr1:{}", result.fingerprint),
                    timestamp: ctx.timestamp.into(),
                    body: body.clone(),
                    paused: false,
                    lease: None,
                    claim: None,
                };
                result.revision_id = Some(row.revision_id.clone());
                // A crash immediately after acceptance must still leave a startup
                // wake-up. The marker alone never admits an input.
                if !self.meta["messageQueueUpdatedAt"].is_number() {
                    super::update_loro_session_meta_fields(
                        self.hub,
                        ctx.workspace_id,
                        ctx.session_id,
                        &std::collections::BTreeMap::from([(
                            "messageQueueUpdatedAt".into(),
                            json!(ctx.now_ms),
                        )]),
                    )?;
                }
                if direct {
                    // No editable interval. A lost storage ACK must leave either
                    // zero effects or a recoverable claim with its exact body.
                    if self.meta["steerTurnStatuses"].get(input_id).is_some() {
                        return Ok(deny(result, "destination_conflict"));
                    }
                    self.list.push(encode(&row)?).map_err(storage_error)?;
                    self.rows.push(row);
                    return self.claim(self.rows.len() - 1, result);
                }
                self.list.push(encode(&row)?).map_err(storage_error)?;
                bind_head(self.doc, &row, &mut result)?;
                return Ok(result);
            }
            QueueCommand::ResolveEnqueue { input_id } => {
                // The caller lost the ACK. Stream absence alone cannot rule
                // out a late RPC. Serialize the resolution with acceptance and
                // reserve an unaccepted ID before allowing an explicit new send.
                if !valid_id(input_id) {
                    return Err(invalid());
                }
                result.input_id = Some(input_id.clone());
                if let Some(prior) = head(self.doc, input_id)? {
                    if prior.action == "resolveEnqueue" {
                        result.outcome = prior.outcome;
                    } else {
                        result.revision_id = prior.revision_id;
                        result.destination_id = prior.destination_id;
                        result.outcome = Some("recorded".into());
                    }
                } else if Admission::new(self.meta, &ctx.workspace_id.0).retired(input_id)
                    || history(self.hub, ctx, self.doc, self.roost, input_id)?.is_some()
                    || !self.doc.get_movable_list("mq").is_empty()
                {
                    return Ok(deny(result, "input_conflict"));
                } else {
                    self.doc
                        .get_map(HEADS)
                        .insert(input_id, result.operation_id.as_str())
                        .map_err(storage_error)?;
                    result.outcome = Some("not_saved".into());
                }
                return Ok(result);
            }
            QueueCommand::Reorder { expected, ordered } => {
                let order: Vec<_> = self
                    .rows
                    .iter()
                    .map(|row| row.revision_id.as_str())
                    .collect();
                if expected != &order
                    || ordered.len() != expected.len()
                    || ordered.iter().collect::<BTreeSet<_>>()
                        != expected.iter().collect::<BTreeSet<_>>()
                    || self
                        .rows
                        .iter()
                        .any(|r| r.claim.is_some() || r.remaining(ctx.now_ms).is_some())
                {
                    return Ok(deny(result, "order_changed"));
                }
                if expected != ordered {
                    self.list
                        .delete(0, self.rows.len())
                        .map_err(storage_error)?;
                    for id in ordered {
                        let row = self
                            .rows
                            .iter()
                            .find(|row| &row.revision_id == id)
                            .ok_or_else(conflict)?;
                        self.list.push(encode(row)?).map_err(storage_error)?;
                    }
                }
                return Ok(result);
            }
            _ => {}
        }
        let revision = match command {
            QueueCommand::Lock { revision_id, .. }
            | QueueCommand::Unlock { revision_id, .. }
            | QueueCommand::Save { revision_id, .. }
            | QueueCommand::Remove { revision_id, .. }
            | QueueCommand::Send { revision_id }
            | QueueCommand::Steer { revision_id, .. }
            | QueueCommand::Interrupt { revision_id, .. } => revision_id,
            _ => return Err(invalid()),
        };
        if revision.strip_prefix("qr1:").is_none_or(|value| {
            value.len() != 64
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        }) {
            return Err(invalid());
        }
        result.revision_id = Some(revision.clone());
        if let QueueCommand::Steer {
            expected_turn_id, ..
        }
        | QueueCommand::Interrupt {
            expected_turn_id, ..
        } = command
        {
            if !valid_id(expected_turn_id) {
                return Err(invalid());
            }
            result.expected_turn_id = Some(expected_turn_id.clone());
        }
        let Some(i) = self.rows.iter().position(|r| &r.revision_id == revision) else {
            if let Some(op) = self.doc.get_map("inputQueueClaims").get(revision) {
                let prior: String = decode(op)?;
                let winner = read_receipt(self.doc, &prior)?.ok_or_else(conflict)?;
                result.destination_id = winner.destination_id;
                return Ok(deny(result, "claimed"));
            }
            return Ok(deny(result, "revision_changed"));
        };
        if matches!(command, QueueCommand::Interrupt { .. })
            && !self.rows[i].paused
            && (self.rows[..i].iter().any(|row| !row.paused)
                || legacy_precedes(self.doc, self.meta))
        {
            return Ok(deny(result, "order_changed"));
        }
        let row = &mut self.rows[i];
        result.input_id = Some(row.input_id.clone());
        if row.claim.is_some() {
            result.destination_id = Some(row.destination());
            return Ok(deny(result, "claimed"));
        }
        let locked = row.remaining(ctx.now_ms).is_some();
        match command {
            QueueCommand::Lock { lease_id, .. } => {
                if !valid_id(lease_id) {
                    return Err(invalid());
                }
                if locked && row.lease_id() != Some(lease_id) {
                    return Ok(deny(result, "locked"));
                }
                row.lease = Some(Lease {
                    id: lease_id.clone(),
                    started_at: ctx.now_ms,
                });
            }
            QueueCommand::Unlock { lease_id, .. } | QueueCommand::Save { lease_id, .. } => {
                if row.lease_id() != Some(lease_id) {
                    return Ok(deny(result, "lease_changed"));
                }
                if let QueueCommand::Save { body, .. } = command {
                    validate_body(body)?;
                    result.source_revision_id = Some(row.revision_id.clone());
                    if body.task != row.body.task
                        || body.acp_session_config != row.body.acp_session_config
                    {
                        if body.acp_session_config.get("mcpServerIds")
                            != row.body.acp_session_config.get("mcpServerIds")
                        {
                            return Ok(deny(result, "configuration_changed"));
                        }
                        row.body = body.clone();
                        row.revision_id = format!("qr1:{}", result.fingerprint);
                        result.revision_id = Some(row.revision_id.clone());
                        bind_head(self.doc, row, &mut result)?;
                    } else {
                        result.source_fingerprint = Some(row.fingerprint()?);
                    }
                }
                row.lease = None;
            }
            QueueCommand::Remove { lease_id, .. } => {
                if (locked || lease_id.is_some()) && row.lease_id() != lease_id.as_deref() {
                    return Ok(deny(result, "locked"));
                }
                bind_head(self.doc, row, &mut result)?;
                self.list.delete(i, 1).map_err(storage_error)?;
                return Ok(result);
            }
            QueueCommand::Send { .. }
            | QueueCommand::Steer { .. }
            | QueueCommand::Interrupt { .. } => {
                if locked {
                    return Ok(deny(result, "locked"));
                }
                if matches!(command, QueueCommand::Interrupt { .. }) && !interrupt_target_matches {
                    return Ok(deny(result, "stale_turn"));
                }
                return self.claim(i, result);
            }
            _ => return Err(invalid()),
        }
        replace(&self.list, i, row)?;
        Ok(result)
    }

    fn claim(&mut self, i: usize, mut receipt: QueueReceipt) -> PortResult<QueueReceipt> {
        let ctx = self.ctx;
        let row = &self.rows[i];
        let destination = row.destination();
        if receipt.action != "dispatch" && self.rows.iter().any(|r| r.claim.is_some()) {
            return Ok(deny(receipt, "busy"));
        }
        let gate = Admission::new(self.meta, &ctx.workspace_id.0);
        if receipt.action != "dispatch"
            && (gate.retired(&destination)
                || self.meta["steerTurnStatuses"].get(&destination).is_some()
                || history(self.hub, ctx, self.doc, self.roost, &destination)?.is_some())
        {
            return Ok(deny(receipt, "destination_conflict"));
        }
        let row = &mut self.rows[i];
        row.claim = Some(receipt.operation_id.clone());
        row.lease = None;
        receipt.state = "claimed".into();
        receipt.input_id = Some(row.input_id.clone());
        receipt.revision_id = Some(row.revision_id.clone());
        receipt.destination_id = Some(destination.clone());
        self.doc
            .get_map("inputQueueClaims")
            .insert(&row.revision_id, receipt.operation_id.as_str())
            .map_err(storage_error)?;
        bind_head(self.doc, row, &mut receipt)?;
        self.doc
            .get_map("humanInputReceipts")
            .insert(
                &destination,
                json_to_loro_value(&json!({"userId": row.user_id})),
            )
            .map_err(storage_error)?;
        replace(&self.list, i, row)?;
        Ok(receipt)
    }
}

impl Queue<'_> {
    fn advance(
        &mut self,
        automatic: bool,
        guard: &parking_lot::MutexGuard<'_, ()>,
    ) -> PortResult<QueueProgress> {
        // A running prompt can hold the next ordinary activation. A Steer
        // aimed at that prompt cannot wait for it to end.
        let mut first = None;
        for (i, row) in self.rows.iter().enumerate() {
            if let Some(op) = &row.claim {
                first.get_or_insert(i);
                if read_receipt(self.doc, op)?
                    .as_ref()
                    .is_some_and(delivery::is_steer)
                {
                    return self.resume(i, guard);
                }
            }
        }
        if let Some(i) = first {
            return self.resume(i, guard);
        }
        if !automatic
            || self.meta["queuePaused"] == true
            || self.active_pointer()?.is_some()
            || legacy_precedes(self.doc, self.meta)
        {
            return Ok(QueueProgress::default());
        }
        let Some(i) = self.rows.iter().position(|row| !row.paused) else {
            return Ok(QueueProgress::default());
        };
        let row = &self.rows[i];
        if let Some(left) = row.remaining(self.ctx.now_ms) {
            return Ok(QueueProgress {
                lease_remaining_ms: Some(left),
                ..Default::default()
            });
        }
        let op = format!("auto:{}", row.revision_id);
        if read_receipt(self.doc, &op)?.is_some() {
            return Ok(QueueProgress::default());
        }
        let candidate = accepted(&op, "automatic", fingerprint(&op)?);
        let receipt = self.claim(i, candidate)?;
        put_receipt(self.doc, &receipt)?;
        Ok(decision_progress(receipt, true))
    }

    fn verify_claim(&self, row: &Row, receipt: &QueueReceipt) -> PortResult<()> {
        let op: String = decode(
            self.doc
                .get_map("inputQueueClaims")
                .get(&row.revision_id)
                .ok_or_else(conflict)?,
        )?;
        if op != receipt.operation_id || receipt.outcome.is_some() {
            return Err(conflict());
        }
        let revision_id = row.revision_id.clone();
        let command = match (receipt.action.as_str(), receipt.expected_turn_id.clone()) {
            ("automatic", None)
                if op == format!("auto:{revision_id}")
                    && receipt.fingerprint == fingerprint(&op)? =>
            {
                return Ok(());
            }
            ("dispatch", expected_turn_id)
                if revision_id == format!("qr1:{}", receipt.fingerprint) && !row.paused =>
            {
                QueueCommand::Dispatch {
                    input_id: row.input_id.clone(),
                    body: row.body.clone(),
                    history_backend: if row.roost { "roost" } else { "loro" }.into(),
                    expected_turn_id,
                }
            }
            ("send", None) => QueueCommand::Send { revision_id },
            ("steer", Some(expected_turn_id)) => QueueCommand::Steer {
                revision_id,
                expected_turn_id,
            },
            ("interrupt", Some(expected_turn_id)) => QueueCommand::Interrupt {
                revision_id,
                expected_turn_id,
            },
            _ => return Err(conflict()),
        };
        let request = QueueRequest {
            session_id: row.session_id.clone(),
            user_id: row.user_id.clone(),
            machine_id: row.machine_id.clone(),
            operation_id: op,
            command,
        };
        if receipt.fingerprint != fingerprint(&(&row.workspace_id, row.roost, request))? {
            return Err(conflict());
        }
        Ok(())
    }

    fn resume(
        &self,
        i: usize,
        guard: &parking_lot::MutexGuard<'_, ()>,
    ) -> PortResult<QueueProgress> {
        let row = &self.rows[i];
        let ctx = self.ctx;
        let id = row.destination();
        let claim = row.claim.as_deref().ok_or_else(conflict)?;
        let mut receipt = read_receipt(self.doc, claim)?.ok_or_else(conflict)?;
        if receipt.input_id.as_ref() != Some(&row.input_id)
            || receipt.revision_id.as_ref() != Some(&row.revision_id)
            || receipt.destination_id.as_ref() != Some(&id)
            || receipt.operation_id != claim
        {
            return Err(conflict());
        }
        self.verify_claim(row, &receipt)?;
        let is_steer = delivery::is_steer(&receipt);
        let task = &row.body.task;
        let cfg = &row.body.acp_session_config;
        let status = if is_steer {
            "pending_apply"
        } else {
            "prepared"
        };
        // task is a queue preview. Preserve the ordered blocks, including
        // quote/mention spans, instead of synthesizing text from that preview.
        let items = cfg["inputBlocks"]
            .as_array()
            .filter(|blocks| !blocks.is_empty())
            .map(Vec::as_slice);
        let mut entry = user_turn_entry(
            &id,
            &row.user_id,
            None,
            status,
            task,
            items,
            cfg,
            &row.timestamp,
            None,
            None,
        );
        entry["queueRevisionId"] = json!(row.revision_id);
        // The Roost append and the control checkpoint can fail independently.
        // A matching ID alone does not prove the stored user input is ours.
        let existing = history(self.hub, ctx, self.doc, self.roost, &id)?;
        let activated = !is_steer
            && self.meta["queueActivation"]["operationId"] == claim
            && self.meta["queueActivation"]["revisionId"] == row.revision_id
            && self.meta["queueActivation"]["inputId"] == id;
        if let Some(saved) = &existing {
            if !(activated && saved["role"] == "assistant")
                && ([
                    "role",
                    "id",
                    "userId",
                    "inputConfig",
                    "timestamp",
                    "items",
                    "queueRevisionId",
                ]
                .iter()
                .any(|k| saved[*k] != entry[*k])
                    || (!activated && saved["status"] != status))
            {
                return Err(conflict());
            }
        } else if receipt.state != "claimed" || activated {
            return Err(conflict());
        }
        let mut progress = QueueProgress::default();
        match receipt.state.as_str() {
            "claimed" => {
                if existing.is_none() {
                    if self.roost {
                        roost_append_raw_entry_locked(
                            self.hub,
                            ctx.workspace_id,
                            ctx.session_id,
                            &entry,
                            guard,
                        )?;
                    } else {
                        let (inserted, _) = append_user_turn_to_loro_history(
                            &self.doc.get_list("history"),
                            &id,
                            &row.user_id,
                            None,
                            status,
                            task,
                            items,
                            cfg,
                            &row.timestamp,
                            None,
                            None,
                        )?;
                        if !inserted {
                            return Err(conflict());
                        }
                        find_history_entry_map(&self.doc.get_list("history"), &id)
                            .ok_or_else(conflict)?
                            .insert("queueRevisionId", row.revision_id.as_str())
                            .map_err(storage_error)?;
                    }
                }
                receipt.state = "history_accepted".into();
            }
            "history_accepted" => {
                if !is_steer && !activated {
                    let gate = Admission::new(self.meta, &ctx.workspace_id.0);
                    // Publishing a second queue activation must not erase the
                    // only evidence for an earlier prepared row, even after
                    // another writer has moved the ordinary latest pointer.
                    let previous = &self.meta["queueActivation"];
                    if let Some(prior) = previous["inputId"].as_str()
                        && prior != id
                        && !gate.retired(prior)
                        && !self.closed_input(prior)?
                        && history(self.hub, ctx, self.doc, self.roost, prior)?.is_some_and(
                            |entry| {
                                entry["role"] == "user"
                                    && entry["status"] == "prepared"
                                    && entry["queueRevisionId"] == previous["revisionId"]
                            },
                        )
                    {
                        return Ok(decision_progress(receipt, false));
                    }
                    if gate.retired(&id)
                        || self.active_pointer()?.is_some_and(|pending| pending != id)
                        || !super::meta_io::publish_queue_activation(
                            self.hub,
                            ctx,
                            self.meta,
                            &id,
                            claim,
                            &row.revision_id,
                        )?
                    {
                        return Ok(decision_progress(receipt, false));
                    }
                }
                // For Steer this exact receipt is the discoverable request. It
                // already binds the immutable history ID and expected turn.
                receipt.state = "request_published".into();
            }
            "request_published" => {
                if is_steer {
                    if receipt.expected_turn_id.is_none() {
                        return Err(conflict());
                    }
                    // A crash after the fence is ambiguous. Never issue a second
                    // call because an RPC reply or settlement disappeared.
                    receipt.outcome = Some("submitting".into());
                    self.track_submission(&receipt.operation_id)?;
                    progress.steer = Some(pending_input(&entry, &id, status));
                } else if !activated {
                    return Err(conflict());
                }
                self.list.delete(i, 1).map_err(storage_error)?;
                receipt.state = "queue_consumed".into();
                receipt.delivery = Some(delivery::publish(ctx, self.roost, &entry, &receipt)?);
            }
            _ => return Err(conflict()),
        }
        put_receipt(self.doc, &receipt)?;
        progress.receipt = Some(receipt);
        progress.changed = true;
        Ok(progress)
    }

    fn pause(&mut self) -> PortResult<QueueProgress> {
        let mut progress = QueueProgress::default();
        for (i, row) in self.rows.iter_mut().enumerate() {
            if !row.paused && row.claim.is_none() {
                row.paused = true;
                // An offer observed before Stop must never start the reissue.
                let op = format!("pause:{}", row.revision_id);
                let mut paused = accepted(&op, "pause", fingerprint(&op)?);
                paused.source_revision_id = Some(row.revision_id.clone());
                row.revision_id = format!("qr1:{}", paused.fingerprint);
                paused.input_id = Some(row.input_id.clone());
                paused.revision_id = Some(row.revision_id.clone());
                bind_head(self.doc, row, &mut paused)?;
                put_receipt(self.doc, &paused)?;
                row.lease = None;
                replace(&self.list, i, row)?;
                progress.changed = true;
            }
        }
        Ok(progress)
    }
}

pub(crate) fn apply(
    hub: &LoroEngineHub,
    ctx: &QueueContext<'_>,
    step: QueueStep<'_>,
) -> PortResult<QueueProgress> {
    let lock = hub.session_doc_lock(ctx.workspace_id, ctx.session_id);
    let guard = lock.lock();
    let key = RoomKey::doc(format!("session-{}", ctx.session_id));
    let index = match step {
        QueueStep::Advance { .. } | QueueStep::Pause => Some(DrainList::InputQueue),
        QueueStep::Recover => Some(DrainList::InputSubmissions),
        _ => None,
    };
    if let Some(index) = index
        && !needs_full_read(hub, ctx.workspace_id, &key, index)?
    {
        return Ok(QueueProgress::default());
    }
    let meta = prove_owner(hub, ctx)?;
    let roost = meta["historyBackend"] == "roost";
    let (room, doc) = load_session_doc(hub, ctx.workspace_id, ctx.session_id)?;
    let before = doc.oplog_vv();
    let list = doc.get_list(ROWS);
    // Finishing a running execution must not depend on unrelated drafts.
    let rows = if matches!(
        step,
        QueueStep::Advance { .. } | QueueStep::Decide { .. } | QueueStep::Pause
    ) {
        read_rows(&list, ctx, roost)?
    } else {
        Vec::new()
    };
    // A partial merge, reappearing stale list entry, or a changed body under
    // a reused revision cannot authorize a fresh claim or retire another row.
    for row in &rows {
        let proof = head(&doc, &row.input_id)?.ok_or_else(conflict)?;
        if proof.revision_id.as_ref() != Some(&row.revision_id)
            || proof.input_id.as_ref() != Some(&row.input_id)
            || proof.source_fingerprint.as_ref() != Some(&row.fingerprint()?)
            || match &row.claim {
                Some(id) => {
                    proof.operation_id != *id
                        || !matches!(
                            proof.state.as_str(),
                            "claimed" | "history_accepted" | "request_published"
                        )
                }
                None => {
                    proof.state != "accepted"
                        || !matches!(proof.action.as_str(), "enqueue" | "save" | "pause")
                }
            }
        {
            return Err(conflict());
        }
    }
    let mut queue = Queue {
        hub,
        ctx,
        doc: &doc,
        meta: &meta,
        list,
        rows,
        roost,
    };
    let verifying = match step {
        QueueStep::VerifySubmission {
            input_id,
            execution_id,
            ..
        } => Some((input_id, execution_id)),
        _ => None,
    };
    let mut progress = match step {
        QueueStep::Decide {
            request,
            interrupt_target_matches,
        } => queue.decide(request, interrupt_target_matches, false)?,
        QueueStep::Inspect { request } => queue.decide(request, false, true)?,
        QueueStep::Lookup { input_id } => {
            let receipt = head(&doc, source_input_id(input_id))?;
            if receipt.is_none() && super::admission::owned_marker(&meta, input_id) {
                return Err(conflict());
            }
            QueueProgress {
                receipt,
                ..Default::default()
            }
        }
        QueueStep::Advance { automatic } => queue.advance(automatic, &guard)?,
        QueueStep::Pause => queue.pause()?,
        step => queue.delivery_step(step)?,
    };
    if progress.changed || verifying.is_some() {
        // The session may have been archived or reassigned during a Roost read.
        let fresh = prove_owner(hub, ctx)?;
        if fresh["historyBackend"] != meta["historyBackend"] {
            return Err(forbidden());
        }
        if let Some((input, execution)) = verifying {
            let gate = Admission::new(&fresh, &ctx.workspace_id.0);
            if gate.is_queued_turn_settled_by_meta(input) {
                return Err(conflict());
            }
            let target = execution.strip_prefix("assistant-").unwrap_or(execution);
            progress.submission_canceled |= fresh["lastCanceledTurn"]
                .as_str()
                .is_some_and(|id| id == input || id == target || id == execution);
        }
    }
    if progress.changed {
        commit_session_doc_delta(hub, ctx.workspace_id, &room, &doc, &before)?;
    }
    Ok(progress)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_loro::{
        read_loro_session_history_entries, roost_read_raw_entries, update_loro_session_meta_fields,
        write_session_meta_entry,
    };
    use lody_ports::{DataPlaneSyncPort, MachineId, WorkspaceId};
    use std::collections::BTreeMap;
    use std::sync::Arc;

    struct Host {
        hub: Arc<LoroEngineHub>,
        dir: tempfile::TempDir,
        ws: WorkspaceId,
        roost: bool,
        now: u64,
    }

    impl Host {
        fn new(roost: bool) -> Self {
            Self::with_base(roost, false)
        }

        fn with_base(roost: bool, base: bool) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let hub = LoroEngineHub::open_dir(dir.path(), MachineId("owner".into())).unwrap();
            let ws = WorkspaceId("ws".into());
            let fields = BTreeMap::from([
                ("machineId".to_owned(), json!("owner")),
                ("userId".to_owned(), json!("u")),
                ("isArchived".to_owned(), json!(false)),
                (
                    "historyBackend".to_owned(),
                    json!(if roost { "roost" } else { "loro" }),
                ),
            ]);
            if base {
                // iOS creates the Session as one metadata value. Later
                // changes use individual field keys in the same room.
                hub.flock_put(&ws, &RoomKey::meta(), &["e", "session-s"], &json!(true))
                    .unwrap();
                hub.flock_put(&ws, &RoomKey::meta(), &["m", "session-s"], &json!(fields))
                    .unwrap();
            } else {
                write_session_meta_entry(&hub, &ws, "s", true, &fields).unwrap();
            }
            Self {
                hub,
                dir,
                ws,
                roost,
                now: 100,
            }
        }

        fn restart(&mut self) {
            self.hub = LoroEngineHub::in_memory(MachineId("offline".into()));
            self.hub = LoroEngineHub::open_dir(self.dir.path(), MachineId("owner".into())).unwrap();
        }

        fn context(&self) -> QueueContext<'_> {
            QueueContext {
                workspace_id: &self.ws,
                session_id: "s",
                machine_id: "owner",
                user_id: "u",
                now_ms: self.now,
                timestamp: "2026-10-20T10:00:00.000Z",
            }
        }

        fn apply(&self, step: QueueStep<'_>) -> QueueProgress {
            self.hub.session_input_queue(&self.context(), step).unwrap()
        }

        fn decide(&self, id: &str, command: Value) -> QueueReceipt {
            self.apply(QueueStep::Decide { interrupt_target_matches: true, request: &serde_json::from_value(json!({
                "userId":"u","machineId":"owner","sessionId":"s","operationId":id,"command":command,
            })).unwrap() }).receipt.unwrap()
        }

        fn enqueue(&self, id: &str) -> String {
            let r = self.decide(
                &format!("enqueue:{id}"),
                json!({"action":"enqueue","inputId":id,"body":body("first","one")}),
            );
            assert_eq!(r.state, "accepted");
            r.revision_id.unwrap()
        }

        fn rows(&self) -> Vec<Row> {
            let (_, doc) = load_session_doc(&self.hub, &self.ws, "s").unwrap();
            read_rows(&doc.get_list(ROWS), &self.context(), self.roost).unwrap()
        }

        fn history(&self) -> Vec<Value> {
            if self.roost {
                roost_read_raw_entries(&self.hub, &self.ws, "s").unwrap()
            } else {
                read_loro_session_history_entries(&self.hub, &self.ws, "s").unwrap()
            }
        }

        fn advance(&self) -> QueueProgress {
            self.apply(QueueStep::Advance { automatic: true })
        }
        fn meta(&self) -> Value {
            Value::Object(
                read_session_meta_fields(&self.hub, &self.ws, "s")
                    .unwrap()
                    .unwrap(),
            )
        }
        fn set(&self, k: &str, v: Value) {
            update_loro_session_meta_fields(
                &self.hub,
                &self.ws,
                "s",
                &BTreeMap::from([(k.to_owned(), v)]),
            )
            .unwrap();
        }
    }

    impl Host {
        fn direct(&self, id: &str, target: Option<&str>) -> QueueReceipt {
            self.decide(
                &format!("dispatch:{id}"),
                json!({
                    "action":"dispatch", "inputId":id,"body":body("first","one"),
                    "expectedTurnId":target, "historyBackend":if self.roost {"roost"} else {"loro"},
                }),
            )
        }

        fn pending(&self) -> Vec<lody_ports::LoroPendingUserTurn> {
            super::super::read_pending_loro_session_turns(&self.hub, &self.ws, "s").unwrap()
        }

        fn consume(&mut self, id: &str, target: Option<&str>) {
            assert_eq!(self.direct(id, target).state, "claimed");
            for state in ["history_accepted", "request_published", "queue_consumed"] {
                self.restart();
                let progress = self.advance();
                assert_eq!(progress.receipt.unwrap().state, state);
                assert_eq!(
                    progress.steer.is_some(),
                    target.is_some() && state == "queue_consumed"
                );
            }
        }
    }

    #[test]
    fn mobile_session_base_and_field_overrides_publish_the_exact_activation() {
        for roost in [false, true] {
            let mut h = Host::with_base(roost, true);
            h.consume("a", None);
            assert_eq!(h.meta()["queueActivation"]["inputId"], "a");
            assert!(h.meta()["latestUserMsgId"].is_null());
            let pending = h.pending();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].turn_id, "a");
            let original = h.meta();
            h.set("machineId", json!("another"));
            assert!(h.pending().is_empty());
            // A fresh override must invalidate a decision made from the base.
            assert!(
                !super::super::meta_io::publish_queue_activation(
                    &h.hub,
                    &h.context(),
                    &original,
                    "b",
                    "dispatch:b",
                    "other",
                )
                .unwrap()
            );
            assert_eq!(h.meta()["queueActivation"]["inputId"], "a");
            assert!(h.meta()["latestUserMsgId"].is_null());
        }
    }

    #[test]
    fn recovery_does_not_replace_a_newer_pointer_even_after_it_settles() {
        for roost in [false, true] {
            let mut h = Host::new(roost);
            assert_eq!(h.direct("a", None).state, "claimed");
            assert_eq!(h.advance().receipt.unwrap().state, "history_accepted");
            h.set("latestUserMsgId", json!("newer"));
            h.set("lastHandledUserMsgId", json!("newer"));
            h.restart();
            assert_eq!(h.advance().receipt.unwrap().state, "request_published");
            assert!(h.pending().is_empty());
            assert!(h.advance().changed);
            assert_eq!(h.meta()["latestUserMsgId"], "newer");
            assert_eq!(h.pending().pop().unwrap().turn_id, "a");
            assert_eq!(
                super::super::admission::rpc_turn_state(&h.hub, &h.ws, "s", "a").unwrap(),
                lody_ports::RpcTurnState::Retired
            );
        }
    }

    #[test]
    fn cancel_and_start_failure_before_submission_close_only_the_selected_input() {
        for roost in [false, true] {
            for status in ["canceled", "failed"] {
                let mut h = Host::new(roost);
                h.consume("a", None);
                assert_eq!(h.pending().len(), 1);
                let finish = |status| QueueStep::Finish {
                    execution_id: "assistant-a",
                    status,
                };
                assert!(!h.apply(finish("handled")).changed);
                assert!(h.apply(finish(status)).changed);
                h.restart();
                assert!(!h.apply(finish("canceled")).changed);
                assert!(h.pending().is_empty());
                let r = h.direct("a", None).delivery.unwrap();
                assert_eq!(r.terminal.as_deref(), Some(status));
                assert_eq!(r.execution_id, None);
                h.consume("b", None);
                assert_eq!(h.pending()[0].turn_id, "b");
            }
        }
    }

    #[test]
    fn ordinary_delivery_requires_a_consumed_matching_body_and_one_exclusive_submission() {
        for roost in [false, true] {
            let mut h = Host::new(roost);
            let original = h.direct("a", None);
            assert_eq!(original.state, "claimed");
            assert_eq!(
                h.direct("a", Some("other")).outcome.as_deref(),
                Some("operation_conflict")
            );
            assert_eq!(h.decide("dispatch:a",json!({"action":"dispatch","inputId":"a",
                "historyBackend":if roost {"roost"} else {"loro"}, "body":body("first","replaced")
            })).outcome.as_deref(),Some("operation_conflict"));
            for _ in 0..2 {
                h.restart();
                assert!(h.advance().changed);
                assert!(h.pending().is_empty());
            }
            h.set("latestUserMsgId", json!("newer"));
            h.restart();
            assert!(h.advance().changed);
            h.restart();
            let mut turn = h.pending().pop().unwrap();
            let exec = "assistant-a";
            turn.prompt = "different".into();
            assert!(
                h.hub
                    .session_input_queue(
                        &h.context(),
                        QueueStep::Submit {
                            turn: &turn,
                            execution_id: exec
                        }
                    )
                    .is_err()
            );
            turn.prompt = "first".into();
            assert!(
                h.apply(QueueStep::Submit {
                    turn: &turn,
                    execution_id: exec
                })
                .changed
            );
            h.restart();
            assert!(h.pending().is_empty());
            assert!(
                h.hub
                    .session_input_queue(
                        &h.context(),
                        QueueStep::Submit {
                            turn: &turn,
                            execution_id: exec
                        }
                    )
                    .is_err()
            );
            assert_eq!(h.meta()["latestUserMsgId"], "newer");
            assert_eq!(h.history().len(), 1);
            let r = h.direct("a", None);
            assert_eq!(r.revision_id, original.revision_id);
            assert_eq!(
                r.delivery.unwrap().phase,
                lody_ports::input_queue::DeliveryPhase::Submitting
            );
        }
    }

    #[test]
    fn a_finished_reply_without_an_execution_receipt_cannot_hide_an_interrupted_submission() {
        use crate::session_loro::mutate_loro_session_doc;
        use lody_ports::{LoroSessionDocMutation, input_queue::DeliveryPhase};
        for roost in [false, true] {
            let mut h = Host::new(roost);
            h.consume("a", None);
            let turn = h.pending().pop().unwrap();
            let exec = "assistant-a";
            h.apply(QueueStep::Submit {
                turn: &turn,
                execution_id: exec,
            });
            // History can arrive before the execution result, including
            // on a separate Roost stream. It proves neither verdict.
            for mutation in [
                LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: exec.into(),
                    user_turn_id: "a".into(),
                    timestamp: h.context().timestamp.to_owned(),
                    started_at: 10,
                    model_info: None,
                },
                LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: exec.into(),
                    ended_at: 20,
                    error_text: None,
                },
            ] {
                mutate_loro_session_doc(&h.hub, &h.ws, "s", roost, &mutation, None).unwrap();
            }
            h.restart();
            assert!(
                h.history()
                    .iter()
                    .any(|row| row["userTurnId"] == "a" && row["endedAt"] == 20)
            );
            assert!(h.apply(QueueStep::Recover).changed, "roost={roost}");
            h.restart();
            let delivery = h.direct("a", None).delivery.unwrap();
            assert_eq!(delivery.phase, DeliveryPhase::Unknown);
            assert_eq!(delivery.terminal, None);
            assert!(!h.apply(QueueStep::Recover).changed);
            assert!(h.pending().is_empty());
            h.consume("b", None);
            assert_eq!(h.pending()[0].turn_id, "b");
        }
    }

    #[test]
    fn an_early_marker_never_becomes_a_new_claim_or_a_negative_receipt() {
        for roost in [false, true] {
            let h = Host::new(roost);
            h.set(
                "queueActivation",
                json!({"inputId":"queue-resend:a","operationId":"op","revisionId":"r"}),
            );
            h.set("processingOwnedInputId", json!("b"));
            for id in ["a", "b"] {
                for (operation, command) in [
                    (
                        "dispatch",
                        json!({"action":"dispatch","inputId":id,"body":body("first","one"),
                        "historyBackend": if roost {"roost"} else {"loro"}}),
                    ),
                    ("resolve", json!({"action":"resolveEnqueue","inputId":id})),
                    (
                        "enqueue",
                        json!({"action":"enqueue","inputId":id,"body":body("first","one")}),
                    ),
                ] {
                    let request: QueueRequest = serde_json::from_value(
                        json!({"userId":"u","machineId":"owner","sessionId":"s",
                        "operationId":format!("{operation}:{id}"),"command":command}),
                    )
                    .unwrap();
                    let result = h.hub.session_input_queue(
                        &h.context(),
                        QueueStep::Decide {
                            request: &request,
                            interrupt_target_matches: false,
                        },
                    );
                    assert!(result.is_err(), "unexpected {operation} decision for {id}");
                    let (_, doc) = load_session_doc(&h.hub, &h.ws, "s").unwrap();
                    assert!(read_receipt(&doc, &request.operation_id).unwrap().is_none());
                }
            }
            assert!(h.rows().is_empty());
            let (room, doc) = load_session_doc(&h.hub, &h.ws, "s").unwrap();
            let before = doc.oplog_vv();
            for id in ["a", "b", "other"] {
                doc.get_movable_list("mq")
                    .push(encode(&json!({"userTurnId":id,"task":id,"userId":"u"})).unwrap())
                    .unwrap();
            }
            commit_session_doc_delta(&h.hub, &h.ws, &room, &doc, &before).unwrap();
            assert_eq!(
                super::super::queue::promote_first_queued_message(
                    &h.hub,
                    &h.ws,
                    "s",
                    roost,
                    "legacy",
                    h.context().timestamp,
                    Some(h.now),
                    None
                )
                .unwrap()
                .as_deref(),
                Some("other")
            );
            assert_eq!(h.history().len(), 1);
            assert_eq!(h.history()[0]["id"], "other");
            let (_, doc) = load_session_doc(&h.hub, &h.ws, "s").unwrap();
            assert_eq!(doc.get_movable_list("mq").len(), 2);
        }
    }

    #[test]
    fn an_owned_marker_arriving_before_proof_excludes_only_that_legacy_copy() {
        for roost in [true, false] {
            let h = Host::new(roost);
            let append = |id: &str| {
                h.hub
                    .mutate_loro_session_doc(
                        &h.ws,
                        "s",
                        roost,
                        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                            turn_id: id.into(),
                            user_id: "u".into(),
                            status: "pending".into(),
                            author: None,
                            text: id.into(),
                            items: None,
                            input_config: json!({"prompt":id}),
                            timestamp: h.context().timestamp.into(),
                        },
                    )
                    .unwrap();
            };
            for id in ["other", "a", "b"] {
                append(id);
            }
            h.set(
                "queueActivation",
                json!({"inputId":"queue-resend:a","operationId":"op","revisionId":"r"}),
            );
            h.set("processingOwnedInputId", json!("b"));
            let turns = h.pending();
            assert_eq!(
                turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(),
                ["other"]
            );
            for id in ["a", "b"] {
                assert!(
                    h.hub
                        .session_input_queue(&h.context(), QueueStep::Lookup { input_id: id })
                        .is_err()
                );
                assert_eq!(
                    super::super::admission::rpc_turn_state(&h.hub, &h.ws, "s", id).unwrap(),
                    lody_ports::RpcTurnState::Retired
                );
            }
            let repair = |id: &str| {
                h.hub
                    .repair_user_turn_status_if_matches(
                        &h.ws,
                        "s",
                        &lody_ports::LoroUserTurnStatusRepair {
                            turn_id: id.into(),
                            target_status: "handled".into(),
                            mark_read: true,
                            expected_machine_id: "owner".into(),
                            fallback_is_roost: roost,
                            expected_row_status: Some("pending".into()),
                            exact_row_status: true,
                            expected_turn_stamp: None,
                            check_turn_stamp: false,
                        },
                    )
                    .unwrap()
                    .applied
            };
            assert!(!repair("b"));
            assert!(!repair("a"), "legacy repair retired a on roost={roost}");
            h.enqueue("queued");
            append("queue-resend:queued");
            // The Doc can arrive before the corresponding Meta wake.
            h.set("messageQueueUpdatedAt", Value::Null);
            assert_eq!(
                h.pending()
                    .iter()
                    .map(|t| t.turn_id.as_str())
                    .collect::<Vec<_>>(),
                ["other"]
            );
            assert_eq!(
                super::super::admission::rpc_turn_state(&h.hub, &h.ws, "s", "queue-resend:queued")
                    .unwrap(),
                lody_ports::RpcTurnState::Retired
            );
            assert!(!repair("queue-resend:queued"));
            append("later");
            assert!(repair("later"));
            for entry in h.history() {
                assert_eq!(
                    entry["status"],
                    if entry["id"] == "later" {
                        "handled"
                    } else {
                        "pending"
                    }
                );
            }
        }
    }

    #[test]
    fn the_last_provider_check_follows_the_execution_owner_generation_and_first_stop() {
        for roost in [false, true] {
            let mut h = Host::new(roost);
            h.consume("a", None);
            let exec = "assistant-a";
            h.apply(QueueStep::Submit {
                turn: &h.pending()[0],
                execution_id: exec,
            });
            h.consume("b", Some(exec));
            h.apply(QueueStep::BindSteer {
                operation_id: "dispatch:b",
                execution_id: exec,
                generation: 3,
            });
            let check = |input_id, generation| {
                h.hub.session_input_queue(
                    &h.context(),
                    QueueStep::VerifySubmission {
                        input_id,
                        execution_id: exec,
                        generation,
                    },
                )
            };
            assert!(check("b", Some(4)).is_err());
            assert!(check("b", None).is_err());
            assert!(check("a", Some(3)).is_err());
            for (key, value, restore) in
                [("userId", "foreign", "u"), ("machineId", "other", "owner")]
            {
                h.set(key, json!(value));
                assert!(check("a", None).is_err());
                assert!(check("b", Some(3)).is_err());
                h.set(key, json!(restore));
            }
            assert!(!check("a", None).unwrap().submission_canceled);
            assert!(!check("b", Some(3)).unwrap().submission_canceled);
            h.apply(QueueStep::Cancel {
                target: "a",
                preserve: true,
            });
            assert!(check("a", None).unwrap().submission_canceled);
            assert!(check("b", Some(3)).unwrap().submission_canceled);
            h.apply(QueueStep::Settle {
                operation_id: "dispatch:b",
                attempt: Some((exec, 3)),
                verdict: lody_ports::input_queue::DeliveryVerdict::NotApplied,
            });
            assert!(check("b", Some(3)).is_err());
            assert!(h.pending().is_empty());
            assert_eq!(
                h.direct("b", Some(exec)).outcome.as_deref(),
                Some("preserved")
            );
        }
    }

    #[test]
    fn idle_recovery_closes_submissions_without_replaying_or_blocking_a_successor() {
        use lody_ports::input_queue::{DeliveryPhase, DeliveryVerdict};
        for roost in [false, true] {
            let mut h = Host::new(roost);
            h.consume("a", None);
            let exec = "assistant-a";
            let input = h.pending().pop().unwrap();
            h.apply(QueueStep::Submit {
                turn: &input,
                execution_id: exec,
            });
            h.consume("b", Some(exec));
            h.apply(QueueStep::BindSteer {
                operation_id: "dispatch:b",
                execution_id: exec,
                generation: 3,
            });
            h.consume("c", Some(exec));
            h.restart();
            assert!(h.apply(QueueStep::Recover).changed);
            assert!(!h.apply(QueueStep::Recover).changed);
            assert!(
                !h.apply(QueueStep::Settle {
                    operation_id: "dispatch:b",
                    attempt: Some((exec, 3)),
                    verdict: DeliveryVerdict::NotApplied
                })
                .changed
            );
            h.restart();
            assert_eq!(
                h.direct("a", None).delivery.unwrap().phase,
                DeliveryPhase::Unknown
            );
            assert_eq!(
                h.direct("b", Some(exec)).outcome.as_deref(),
                Some("delivery-unknown")
            );
            assert_eq!(
                h.direct("c", Some(exec)).outcome.as_deref(),
                Some("not-applied")
            );
            assert_eq!(
                h.pending().iter().map(|t| &t.turn_id).collect::<Vec<_>>(),
                ["c"]
            );
            h.consume("d", None);
            assert_eq!(
                h.pending().iter().map(|t| &t.turn_id).collect::<Vec<_>>(),
                ["c", "d"]
            );
        }
    }

    #[test]
    fn one_run_settles_only_its_applied_steers_including_a_late_verdict() {
        use lody_ports::input_queue::DeliveryVerdict::*;
        for roost in [false, true] {
            let mut h = Host::new(roost);
            h.consume("a", None);
            let turn = h.pending().pop().unwrap();
            let exec = "assistant-a";
            h.apply(QueueStep::Submit {
                turn: &turn,
                execution_id: exec,
            });
            for id in ["b", "c", "d"] {
                h.consume(id, Some(exec));
                h.apply(QueueStep::BindSteer {
                    operation_id: &format!("dispatch:{id}"),
                    execution_id: exec,
                    generation: 7,
                });
            }
            let settle = |op, generation, verdict| QueueStep::Settle {
                operation_id: op,
                attempt: Some((exec, generation)),
                verdict,
            };
            assert!(!h.apply(settle("dispatch:b", 8, Applied)).changed);
            assert!(h.apply(settle("dispatch:b", 7, Applied)).changed);
            assert!(h.apply(settle("dispatch:c", 7, Unknown)).changed);
            assert!(
                h.apply(QueueStep::Finish {
                    execution_id: exec,
                    status: "handled"
                })
                .changed
            );
            h.restart();
            assert!(!h.apply(settle("dispatch:c", 7, NotApplied)).changed);
            assert!(h.apply(settle("dispatch:d", 7, Applied)).changed);
            assert!(
                !h.apply(QueueStep::Finish {
                    execution_id: exec,
                    status: "failed"
                })
                .changed
            );
            for id in ["a", "b", "d"] {
                let d = h.direct(id, (id != "a").then_some(exec)).delivery.unwrap();
                assert_eq!(d.execution_id.as_deref(), Some(exec));
                assert_eq!(d.terminal.as_deref(), Some("handled"));
            }
            let unknown = h.direct("c", Some(exec));
            assert_eq!(unknown.outcome.as_deref(), Some("delivery-unknown"));
            assert_eq!(unknown.delivery.unwrap().terminal, None);
            assert!(h.pending().is_empty());
        }
    }

    #[test]
    fn only_first_policy_and_proven_refusal_can_activate_a_steer_after_restart() {
        use lody_ports::input_queue::DeliveryVerdict::*;
        for roost in [false, true] {
            for preserve in [true, false] {
                let mut h = Host::new(roost);
                h.consume("b", Some("assistant-a"));
                h.restart();
                assert!(
                    h.apply(QueueStep::Cancel {
                        target: "a",
                        preserve
                    })
                    .changed
                );
                assert!(
                    !h.apply(QueueStep::Cancel {
                        target: "assistant-a",
                        preserve: !preserve
                    })
                    .changed
                );
                h.set("latestUserMsgId", json!("next"));
                let refusal = || QueueStep::Settle {
                    operation_id: "dispatch:b",
                    attempt: None,
                    verdict: NotApplied,
                };
                assert!(h.apply(refusal()).changed);
                h.restart();
                assert!(!h.apply(refusal()).changed);
                let mut pending = h.pending();
                assert_eq!(pending.len(), usize::from(!preserve));
                if let Some(turn) = pending.pop() {
                    assert_eq!(turn.turn_id, "b");
                    h.apply(QueueStep::Submit {
                        turn: &turn,
                        execution_id: "assistant-b",
                    });
                    h.restart();
                    assert!(h.pending().is_empty());
                }
                assert_eq!(h.history().len(), 1);
                assert_eq!(h.meta()["latestUserMsgId"], "next");
            }
        }
    }
    fn body(text: &str, file: &str) -> Value {
        json!({"task":text,"acpSessionConfig":{"prompt":text,"inputBlocks":[{"type":"text","text":text},
        {"type":"file","fileName":"same","fileId":file,"sha256":"test-digest","transport":"r2",
           "sizeBytes":11,"mimeType":"text/plain","textPreview":true,"uploadedAt":1}],"mcpServerIds":[]}})
    }

    #[test]
    fn corruption_cannot_change_the_destination_or_admit_incomplete_input() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            for cfg in [
                json!({"prompt":"x","customAcp":{"command":"invalid"}}),
                json!({"prompt":"x","_lodyDeliveryKind":"steer"}),
                json!({"prompt":"x","inputBlocks":[{"type":"file","fileId":"missing"}]}),
                json!({"prompt":"x","inputBlocks":[{"type":"image","imageId":"file","mimeType":"image/png","sizeBytes":1,"transport":"local"}]}),
            ] {
                let invalid:QueueRequest=serde_json::from_value(json!({
                    "machineId":"owner","userId":"u","sessionId":"s","operationId":"invalid",
                    "command":{"action":"enqueue","inputId":"a","body":{"task":"x","acpSessionConfig":cfg}}})).unwrap();
                assert!(
                    host.hub
                        .session_input_queue(
                            &host.context(),
                            QueueStep::Decide {
                                request: &invalid,
                                interrupt_target_matches: false
                            }
                        )
                        .is_err()
                );
                assert!(host.rows().is_empty());
            }
            let v = host.enqueue("a");
            let mut r = host.decide(
                "steer",
                json!({"action":"steer","revisionId":v,"expectedTurnId":"first"}),
            );
            assert_eq!(r.state, "claimed");
            let (room, doc) = load_session_doc(&host.hub, &host.ws, "s").unwrap();
            let before = doc.oplog_vv();
            r.expected_turn_id = Some("next".into());
            put_receipt(&doc, &r).unwrap();
            commit_session_doc_delta(&host.hub, &host.ws, &room, &doc, &before).unwrap();
            drop(doc);
            host.restart();
            assert!(
                host.hub
                    .session_input_queue(&host.context(), QueueStep::Advance { automatic: true })
                    .is_err()
            );
            assert!(host.history().is_empty());
            assert_eq!(host.rows()[0].revision_id, v);
        }
    }

    #[test]
    fn missing_enqueue_resolution_excludes_late_delivery_and_preserves_accepted_input() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let resolve = |id| json!({"action":"resolveEnqueue","inputId":id});
            let closed = host.decide("resolve:a", resolve("a"));
            assert_eq!(closed.outcome.as_deref(), Some("not_saved"));
            host.restart();
            let late = host.decide(
                "enqueue:a",
                json!({"action":"enqueue","inputId":"a","body":body("late","one")}),
            );
            assert_eq!(late.outcome.as_deref(), Some("input_conflict"));
            assert!(host.rows().is_empty());
            assert!(host.history().is_empty());
            let v = host.enqueue("b");
            host.restart();
            let existing = host.decide("resolve:b", resolve("b"));
            assert_eq!(existing.outcome.as_deref(), Some("recorded"));
            assert_eq!(existing.revision_id.as_ref(), Some(&v));
            assert_eq!(host.rows()[0].revision_id, v);
        }
    }

    #[test]
    fn an_offline_mq_copy_cannot_replace_or_consume_a_reserved_input() {
        for roost in [false, true] {
            let host = Host::new(roost);
            let v = host.enqueue("a");
            let (room, doc) = load_session_doc(&host.hub, &host.ws, "s").unwrap();
            let before = doc.oplog_vv();
            doc.get_movable_list("mq")
                .push(
                    encode(&json!({"userTurnId":"a","task":"offline edit","userId":"u"})).unwrap(),
                )
                .unwrap();
            commit_session_doc_delta(&host.hub, &host.ws, &room, &doc, &before).unwrap();
            let legacy = || {
                super::super::queue::promote_first_queued_message(
                    &host.hub,
                    &host.ws,
                    "s",
                    roost,
                    "legacy",
                    "2026-10-21T00:00:00Z",
                    Some(host.now),
                    None,
                )
                .unwrap()
            };
            assert!(legacy().is_none());
            assert!(host.history().is_empty());
            for _ in 0..4 {
                assert!(host.advance().changed)
            }
            assert!(legacy().is_none());
            assert_eq!(host.history().len(), 1);
            assert_eq!(host.history()[0]["queueRevisionId"], v);
            assert_eq!(host.history()[0]["inputConfig"]["prompt"], "first");
            let (_, current) = load_session_doc(&host.hub, &host.ws, "s").unwrap();
            let copy = current.get_movable_list("mq").get(0).unwrap();
            assert_eq!(loro_to_json(&copy.get_deep_value())["task"], "offline edit");
        }
    }

    #[test]
    fn conditional_reordering_removal_and_expired_leases_do_not_retarget_an_offer() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let a = host.enqueue("a");
            let b = host.enqueue("b");
            let order = json!({"action":"reorder","expected":[a,b],"ordered":[b,a]});
            let lock = |id| json!({"action":"lock","revisionId":a,"leaseId":id});
            host.decide("lock-a", lock("first"));
            assert_eq!(
                host.decide("locked", order.clone()).outcome.as_deref(),
                Some("order_changed")
            );
            host.now += EDITING_LEASE_MS;
            assert_eq!(host.decide("order", order.clone()).state, "accepted");
            assert_eq!(
                host.decide(
                    "interrupt-old-head",
                    json!({"action":"interrupt","expectedTurnId":"active","revisionId":a})
                )
                .outcome
                .as_deref(),
                Some("order_changed")
            );
            host.decide("lock-b", lock("next"));
            assert_eq!(
                host.decide(
                    "late",
                    json!({"action":"remove","revisionId":a,"leaseId":"first"})
                )
                .outcome
                .as_deref(),
                Some("locked")
            );
            host.restart();
            let remove = json!({"action":"remove","revisionId":a,"leaseId":"next"});
            assert_eq!(host.decide("remove", remove.clone()).state, "accepted");
            assert_eq!(host.decide("remove", remove).state, "accepted");
            assert_eq!(
                host.decide("stale-order", order).outcome.as_deref(),
                Some("order_changed")
            );
            assert_eq!(host.rows().len(), 1);
            assert_eq!(host.rows()[0].revision_id, b);
            assert_eq!(
                host.advance().receipt.unwrap().input_id.as_deref(),
                Some("b")
            );
        }
    }

    #[test]
    fn owner_changes_or_payload_mismatch_after_claim_preserve_the_source_without_execution() {
        for roost in [false, true] {
            let host = Host::new(roost);
            let v = host.enqueue("a");
            host.decide("claim", json!({"action":"send","revisionId":v}));
            for (key, value, restore) in
                [("userId", "foreign", "u"), ("machineId", "other", "owner")]
            {
                host.set(key, json!(value));
                assert!(
                    host.hub
                        .session_input_queue(
                            &host.context(),
                            QueueStep::Advance { automatic: true }
                        )
                        .is_err()
                );
                host.set(key, json!(restore));
            }
            let (room, doc) = load_session_doc(&host.hub, &host.ws, "s").unwrap();
            let before = doc.oplog_vv();
            let mut row = host.rows().remove(0);
            row.body.acp_session_config["inputBlocks"][1]["fileId"] = json!("changed");
            replace(&doc.get_list(ROWS), 0, &row).unwrap();
            commit_session_doc_delta(&host.hub, &host.ws, &room, &doc, &before).unwrap();
            assert!(
                host.hub
                    .session_input_queue(&host.context(), QueueStep::Advance { automatic: true })
                    .is_err()
            );
            assert!(host.history().is_empty());
            assert_eq!(host.rows()[0].revision_id, v);
            assert!(host.meta()["latestUserMsgId"].is_null());
        }
    }

    #[test]
    fn lost_checkpoints_reuse_existing_history_and_activation_without_rewinding() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let v = host.enqueue("a");
            let claim = host.advance().receipt.unwrap();
            let saved = host.advance().receipt.unwrap();
            assert_eq!(host.history()[0]["queueRevisionId"], v);
            // Discard only the control acknowledgement as though the separate
            // stream commit or the Flock write succeeded just before a crash.
            for (receipt, state) in [(&claim, "history_accepted"), (&saved, "request_published")] {
                if state == "request_published" {
                    assert_eq!(host.advance().receipt.unwrap().state, "request_published");
                    host.set("latestUserMsgId", json!("newer"));
                } else {
                    host.set("latestUserMsgId", json!("a"));
                    assert!(
                        super::super::admission::dispatchable_history_inputs(
                            &host.history(),
                            &host.meta(),
                            "ws"
                        )
                        .is_empty()
                    );
                    host.set("latestUserMsgId", Value::Null);
                }
                let (room, doc) = load_session_doc(&host.hub, &host.ws, "s").unwrap();
                let before = doc.oplog_vv();
                put_receipt(&doc, receipt).unwrap();
                commit_session_doc_delta(&host.hub, &host.ws, &room, &doc, &before).unwrap();
                host.restart();
                assert_eq!(host.advance().receipt.unwrap().state, state);
                assert_eq!(host.history().len(), 1);
                assert_eq!(host.rows().len(), 1);
            }
            assert_eq!(host.advance().receipt.unwrap().state, "queue_consumed");
            assert_eq!(host.meta()["latestUserMsgId"], "newer");
            assert!(
                super::super::admission::dispatchable_history_inputs(
                    &host.history(),
                    &host.meta(),
                    "ws"
                )
                .is_empty()
            );
            let pending = host.pending();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].turn_id, "a");
        }
    }

    #[test]
    fn a_second_claim_waits_for_the_first_activation_and_repairs_only_its_own_pointer() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let a = host.enqueue("a");
            let b = host.enqueue("b");
            for _ in 0..4 {
                assert!(host.advance().changed)
            }
            host.set("latestUserMsgId", json!("newer"));
            host.set("lastHandledUserMsgId", json!("newer"));
            assert_eq!(
                host.decide("send-b", json!({"action":"send","revisionId":b}))
                    .state,
                "claimed"
            );
            assert_eq!(host.advance().receipt.unwrap().state, "history_accepted");
            host.restart();
            assert!(!host.advance().changed);
            assert_eq!(host.meta()["queueActivation"]["revisionId"], a);
            assert_eq!(host.rows()[0].revision_id, b);
            assert!(
                super::super::admission::dispatchable_history_inputs(
                    &host.history(),
                    &host.meta(),
                    "ws"
                )
                .is_empty()
            );
            let pending = host.pending();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].turn_id, "a");
            host.set("lastHandledUserMsgId", json!("a"));
            host.set("latestUserMsgId", json!("b"));
            assert_eq!(host.advance().receipt.unwrap().state, "request_published");
            assert_eq!(host.advance().receipt.unwrap().state, "queue_consumed");
            assert_eq!(host.meta()["queueActivation"]["revisionId"], b);
            assert!(host.rows().is_empty());
        }
    }

    #[test]
    fn edits_are_distinct_across_equal_counts_reverts_and_stale_consumers() {
        for roost in [false, true] {
            let host = Host::new(roost);
            let v1 = host.enqueue("a");
            let mut v = v1.clone();
            for (i, file) in ["two", "one"].iter().enumerate() {
                let lease = format!("lease{i}");
                assert_eq!(
                    host.decide(
                        &format!("lock{i}"),
                        json!({"action":"lock","revisionId":v,"leaseId":lease})
                    )
                    .state,
                    "accepted"
                );
                assert_eq!(host.advance().lease_remaining_ms, Some(EDITING_LEASE_MS));
                let save = json!({"action":"save","revisionId":v,"leaseId":lease,"body":body("first",file)});
                let id = format!("save{i}");
                let saved = host.decide(&id, save.clone());
                assert_eq!(saved, host.decide(&id, save));
                assert_eq!(saved.state, "accepted");
                assert_eq!(saved.source_revision_id.as_ref(), Some(&v));
                assert_eq!(
                    saved.source_fingerprint.as_ref(),
                    Some(&host.rows()[0].fingerprint().unwrap())
                );
                v = saved.revision_id.unwrap();
                assert_ne!(v1, v);
                assert_eq!(
                    host.rows()[0].body.acp_session_config["inputBlocks"][1]["fileId"],
                    *file
                );
            }
            for cmd in [
                json!({"action":"remove","revisionId":v1}),
                json!({"action":"send","revisionId":v1}),
                json!({"action":"steer","revisionId":v1,"expectedTurnId":"t"}),
            ] {
                assert_eq!(
                    host.decide(cmd["action"].as_str().unwrap(), cmd.clone())
                        .outcome
                        .as_deref(),
                    Some("revision_changed")
                );
            }
            assert_eq!(host.rows()[0].revision_id, v);
            assert!(host.history().is_empty());
            let original = host.rows().remove(0);
            assert_eq!(
                host.decide("send-latest", json!({"action":"send","revisionId":v}))
                    .state,
                "claimed"
            );
            for state in ["history_accepted", "request_published", "queue_consumed"] {
                assert_eq!(host.advance().receipt.unwrap().state, state);
            }
            let landed = host.history().remove(0);
            assert_eq!(landed["inputConfig"], original.body.acp_session_config);
            assert_eq!(
                landed["items"],
                original.body.acp_session_config["inputBlocks"]
            );
        }
    }

    #[test]
    fn automatic_claim_survives_every_restart_and_retirement_cannot_republish() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let v = host.enqueue("a");
            host.decide(
                "lock",
                json!({"action":"lock","revisionId":v,"leaseId":"phone"}),
            );
            host.now += EDITING_LEASE_MS;
            for state in [
                "claimed",
                "history_accepted",
                "request_published",
                "queue_consumed",
            ] {
                let result = host.advance().receipt.unwrap();
                assert_eq!(result.state, state);
                assert_eq!(result.destination_id.as_deref(), Some("a"));
                host.restart();
                assert_eq!(host.rows().is_empty(), state == "queue_consumed");
                assert_eq!(host.history().len(), usize::from(state != "claimed"));
                if state == "claimed" {
                    for action in ["send", "steer", "save"] {
                        let cmd = match action {
                            "steer" => {
                                json!({"action":"steer","revisionId":v,"expectedTurnId":"running"})
                            }
                            "save" => {
                                json!({"action":"save","revisionId":v,"leaseId":"phone","body":body("late","other")})
                            }
                            _ => json!({"action":"send","revisionId":v}),
                        };
                        let receipt = host.decide(action, cmd);
                        assert_eq!(receipt.outcome.as_deref(), Some("claimed"));
                        assert_eq!(receipt.destination_id.as_deref(), Some("a"));
                    }
                }
                if state == "request_published" {
                    assert_eq!(host.meta()["queueActivation"]["inputId"], "a");
                    assert!(host.meta()["latestUserMsgId"].is_null());
                    host.set("latestUserMsgId", json!("newer"));
                }
            }
            assert_eq!(host.meta()["latestUserMsgId"], "newer");
            assert!(!host.advance().changed);
            assert_eq!(host.history()[0]["inputConfig"]["prompt"], "first");
            assert_eq!(
                host.decide("late-send", json!({"action":"send","revisionId":v}))
                    .destination_id
                    .as_deref(),
                Some("a")
            );
        }
    }

    #[test]
    fn paused_steer_reissue_has_one_destination_and_one_submission_fence() {
        for roost in [false, true] {
            let mut host = Host::new(roost);
            let v1 = host.enqueue("a");
            host.apply(QueueStep::Pause);
            assert!(!host.advance().changed);
            assert_eq!(
                host.decide("old", json!({"action":"send","revisionId":v1}))
                    .state,
                "rejected"
            );
            let v = host.rows()[0].revision_id.clone();
            let steer = json!({"action":"steer","revisionId":v,"expectedTurnId":"original"});
            let first = host.decide("op", steer.clone());
            assert_eq!(first.destination_id.as_deref(), Some("queue-resend:a"));
            for other in [
                json!({"action":"steer","revisionId":v,"expectedTurnId":"next"}),
                json!({"action":"send","revisionId":v}),
            ] {
                assert_eq!(
                    host.decide("op", other).outcome.as_deref(),
                    Some("operation_conflict")
                );
            }
            for _ in 0..2 {
                assert!(host.advance().steer.is_none());
                host.restart();
            }
            let submitted = host.advance();
            assert_eq!(submitted.steer.unwrap().turn_id, "queue-resend:a");
            host.restart();
            let receipt = host.decide("op", steer);
            assert_eq!(receipt.expected_turn_id.as_deref(), Some("original"));
            assert_eq!(receipt.outcome.as_deref(), Some("submitting"));
            assert_eq!(host.history().len(), 1);
            assert_eq!(host.history()[0]["status"], "pending_apply");
            assert!(host.meta()["latestUserMsgId"].is_null());
            host.set("latestUserMsgId", json!("queue-resend:a"));
            host.set("steerTurnStatuses", json!({"queue-resend:a":"pending"}));
            assert!(
                super::super::admission::dispatchable_history_inputs(
                    &host.history(),
                    &host.meta(),
                    "ws"
                )
                .is_empty()
            );
            assert!(host.advance().steer.is_none());
            assert!(host.rows().is_empty());
        }
    }
}
