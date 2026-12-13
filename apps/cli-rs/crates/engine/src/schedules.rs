use crate::hub::{LoroEngineHub, flock_key, map_v2_err, value_to_wire, wire_to_value};
use lody_ports::{
    ClockPort, MachineId, PortError, PortErrorKind, PortResult, ScheduleDestination,
    ScheduleEditPatch, ScheduleListResult, ScheduleMisfirePolicy, ScheduleOverlapPolicy,
    ScheduleProposalInput, ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort,
    ScheduleRetryPolicy, ScheduleRunAuthority, ScheduleRunExpectation, ScheduleSummary, SessionId,
    TsExecutableSchedule, UserId, WorkspaceId, validate_schedule_identifier,
    validate_schedule_prompt, validate_schedule_rule, validate_schedule_title,
};

#[path = "ts_schedule_exec.rs"]
mod ts_schedule_exec;
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, PathSeg};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RepoError, RoomKey, RpcResult};
use loro_repo_types::{FlockOp, TxId, WirePatch, WirePath, WritePrecondition};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
pub(super) fn ts_execution_eligible(
    row: &TsScheduleRegistryRow,
    doc: &ParsedTsScheduleDoc,
    doc_val: &Value,
) -> bool {
    ts_schedule_exec::ts_execution_eligible(row, doc, doc_val)
}

pub(super) fn verify_pure_local_ts_origin(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    author: &UserId,
) -> PortResult<()> {
    ts_schedule_exec::verify_pure_local_ts_origin(hub, workspace_id, author)
}

pub(super) const MAX_SCHEDULE_DATE_MS: i64 = 8_640_000_000_000_000;

pub struct EngineScheduleRepo {
    pub(super) hub: Arc<LoroEngineHub>,
    pub(super) clock: Option<Arc<dyn ClockPort>>,
}

pub(super) fn schedule_registry_room(workspace_id: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:sr", workspace_id.0))
}

pub(super) fn schedule_doc_room(schedule_id: &str) -> RoomKey {
    RoomKey::doc(format!("schedule-{schedule_id}"))
}

fn deterministic_proposal_id(
    workspace_id: &WorkspaceId,
    invoking_session_id: &SessionId,
    request_id: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"lody/schedule-proposal/v1\0");
    hasher.update(workspace_id.0.as_bytes());
    hasher.update(b"\0");
    hasher.update(invoking_session_id.0.as_bytes());
    hasher.update(b"\0");
    hasher.update(request_id.as_bytes());
    format!("prop_{}", &hex::encode(hasher.finalize())[..16])
}

impl EngineScheduleRepo {
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self { hub, clock: None }
    }

    pub fn with_clock(mut self, clock: Arc<dyn ClockPort>) -> Self {
        self.clock = Some(clock);
        self
    }

    pub fn upsert_schedule(&self, record: &ScheduleRecord) -> PortResult<()> {
        let registry = schedule_registry_room(&record.workspace_id);
        let val = serde_json::to_value(record)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.hub.flock_put(
            &record.workspace_id,
            &registry,
            &["schedule", &record.schedule_id],
            &val,
        )?;
        let doc_room = schedule_doc_room(&record.schedule_id);
        let roots = BTreeMap::from([("definition".to_string(), DocRootContainerKind::Map)]);
        self.hub
            .ensure_room(&record.workspace_id, &doc_room, roots.clone())?;
        let wire = value_to_wire(&val)?;
        let patch = JsonPatch::from(vec![JsonOp::Set {
            path: JsonPath::from(vec![PathSeg::Key("definition".to_string())]),
            value: wire.0,
        }]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: record.workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: roots,
            doc_schema: None,
        })?);
        Ok(())
    }

    pub fn is_tombstoned(&self, workspace_id: &WorkspaceId, schedule_id: &str) -> PortResult<bool> {
        let registry = schedule_registry_room(workspace_id);
        Ok(self
            .hub
            .flock_get_optional(workspace_id, &registry, &["tombstone", schedule_id])?
            .is_some())
    }

    pub(super) fn is_activation_import_fenced(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        activation_id: &str,
    ) -> PortResult<bool> {
        let doc_room_id = format!("schedule-{schedule_id}");
        let Some(fence) = self.hub.flock_get_optional(
            workspace_id,
            &RoomKey::meta(),
            &["m", &doc_room_id, "importFence"],
        )?
        else {
            return Ok(false);
        };
        Ok(
            fence.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
                && fence.get("activationId").and_then(Value::as_str) == Some(activation_id),
        )
    }

    pub(super) fn flock_get_with_tx(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
    ) -> PortResult<Option<(TxId, Value)>> {
        match self.hub.engine().execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            key: flock_key(key),
        }) {
            Ok(RpcResult::FlockValue {
                room_tx_id,
                found,
                value,
                ..
            }) => {
                if found {
                    Ok(Some((room_tx_id, wire_to_value(&value)?)))
                } else {
                    Ok(None)
                }
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get",
            )),
            Err(RepoError::RoomNotFound(_)) => Ok(None),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub(super) fn doc_read_with_tx(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<Option<(TxId, Value)>> {
        match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            path: WirePath(JsonPath::default()),
        }) {
            Ok(RpcResult::DocSnapshot {
                room_tx_id, value, ..
            }) => Ok(Some((room_tx_id, wire_to_value(&value)?))),
            Ok(_) => Ok(None),
            Err(RepoError::RoomNotFound(_)) => Ok(None),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    fn resolve_schedule_record(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        flock_val: &Value,
        scope: ScheduleScope,
    ) -> PortResult<Option<ScheduleRecord>> {
        // Existing Rust-written records serialize the full `ScheduleRecord` directly in Flock.
        if let Ok(mut rec) = serde_json::from_value::<ScheduleRecord>(flock_val.clone()) {
            if rec.schedule_id != key_id || &rec.workspace_id != workspace_id {
                return Ok(None);
            }
            if !self.rust_doc_matches_record(workspace_id, key_id, &rec)? {
                return Ok(None);
            }
            if matches!(scope, ScheduleScope::Managed)
                && self.is_activation_import_fenced(workspace_id, key_id, &rec.activation_id)?
            {
                rec.enabled = false;
            }
            return Ok(Some(rec));
        }

        // Keep TS-published definitions out of `Managed` execution until host
        // ownership, workspace/E2EE authorization, cloud sync gating, and full
        // execution fields (project, agent options, MCP, scheduledMessage) are wired.
        if matches!(scope, ScheduleScope::Managed) {
            return Ok(None);
        }
        let Some(row) = parse_ts_registry_row(key_id, flock_val) else {
            return Ok(None);
        };
        let Some((_, doc_val)) = self.doc_read_with_tx(workspace_id, &schedule_doc_room(key_id))?
        else {
            return Ok(None);
        };
        let Some(doc) = parse_ts_schedule_doc(key_id, &doc_val) else {
            return Ok(None);
        };
        if !ts_doc_matches_registry_row(&row, &doc) {
            return Ok(None);
        }
        Ok(Some(doc.into_schedule_record(workspace_id, &row)))
    }

    pub(super) fn rust_doc_matches_record(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        rec: &ScheduleRecord,
    ) -> PortResult<bool> {
        let Some((_, doc_val)) =
            self.doc_read_with_tx(workspace_id, &schedule_doc_room(schedule_id))?
        else {
            return Ok(true);
        };
        let Some(def_val) = doc_val.get("definition") else {
            return Ok(true);
        };
        let Ok(doc_rec) = serde_json::from_value::<ScheduleRecord>(def_val.clone()) else {
            return Ok(true);
        };
        Ok(doc_rec.schedule_id == rec.schedule_id
            && doc_rec.workspace_id == rec.workspace_id
            && doc_rec.enabled == rec.enabled
            && doc_rec.activation_id == rec.activation_id
            && doc_rec.definition_fingerprint == rec.definition_fingerprint)
    }

    pub(super) fn put_schedule_row_cas(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        expected_prev_row: &Value,
        next_row: &Value,
        mut expected_room_tx_id: TxId,
    ) -> PortResult<()> {
        let registry = schedule_registry_room(workspace_id);
        let wire = value_to_wire(next_row)?;
        for attempt in 0..3 {
            if self.is_tombstoned(workspace_id, schedule_id)? {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule '{schedule_id}' not found"),
                ));
            }
            match self.hub.execute(ClientRequest::FlockBatch {
                namespace: workspace_id.0.clone(),
                room: registry.clone(),
                ops: vec![FlockOp::Put {
                    key: flock_key(&["schedule", schedule_id]),
                    value: wire.clone(),
                }],
                precondition: Some(WritePrecondition::Cas {
                    expected_room_tx_id,
                }),
                writer: None,
            }) {
                Ok(_) => return Ok(()),
                Err(err) if err.kind == PortErrorKind::Conflict && attempt < 2 => {
                    let Some((fresh_tx_id, fresh_val)) = self.flock_get_with_tx(
                        workspace_id,
                        &registry,
                        &["schedule", schedule_id],
                    )?
                    else {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("schedule '{schedule_id}' not found"),
                        ));
                    };
                    if !json_values_canonically_equal(&fresh_val, expected_prev_row) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "schedule changed concurrently while pausing; retry pause",
                        ));
                    }
                    expected_room_tx_id = fresh_tx_id;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "schedule changed concurrently while pausing; retry pause",
        ))
    }
}

pub(super) struct TsScheduleRegistryRow {
    pub(super) schedule_id: String,
    pub(super) title: String,
    pub(super) owner_id: String,
    pub(super) machine_id: String,
    pub(super) enabled: bool,
    pub(super) activation_id: String,
    pub(super) active_from: i64,
    pub(super) trigger: Value,
    pub(super) destination: ScheduleDestination,
    pub(super) agent_config_id: String,
    pub(super) definition_fingerprint: String,
    pub(super) elevated_permissions: bool,
    pub(super) created_at: Option<i64>,
    pub(super) updated_at: Option<i64>,
    pub(super) scheduled_message: Option<bool>,
    pub(super) project_kind: Option<String>,
    pub(super) project_key: Option<String>,
}

impl TsScheduleRegistryRow {
    fn into_schedule_summary(self) -> ScheduleSummary {
        ScheduleSummary {
            schedule_id: self.schedule_id,
            title: self.title,
            owner_id: UserId(self.owner_id),
            machine_id: MachineId(self.machine_id),
            enabled: self.enabled,
            activation_id: self.activation_id,
            active_from: self.active_from,
            trigger: self.trigger,
            destination: self.destination,
            agent_config_id: self.agent_config_id,
            definition_fingerprint: self.definition_fingerprint,
            elevated_permissions: self.elevated_permissions,
            created_at: self.created_at,
            updated_at: self.updated_at,
            scheduled_message: self.scheduled_message,
            project_kind: self.project_kind,
            project_key: self.project_key,
        }
    }
}

fn rust_record_to_summary(rec: ScheduleRecord) -> ScheduleSummary {
    ScheduleSummary {
        schedule_id: rec.schedule_id,
        title: rec.title,
        owner_id: rec.author_user_id,
        machine_id: rec.machine_id,
        enabled: rec.enabled,
        activation_id: rec.activation_id,
        active_from: rec.active_from,
        trigger: rec.rule,
        destination: rec.destination,
        agent_config_id: rec.adapter_id,
        definition_fingerprint: rec.definition_fingerprint,
        elevated_permissions: false,
        created_at: None,
        updated_at: None,
        scheduled_message: None,
        project_kind: None,
        project_key: None,
    }
}

pub(super) fn json_values_canonically_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(ba), Value::Bool(bb)) => ba == bb,
        (Value::String(sa), Value::String(sb)) => sa == sb,
        (Value::Number(_), Value::Number(_)) => {
            if let (Some(ia), Some(ib)) = (json_as_i64(a), json_as_i64(b)) {
                ia == ib
            } else if let (Some(ua), Some(ub)) = (a.as_u64(), b.as_u64()) {
                ua == ub
            } else if let (Some(fa), Some(fb)) = (a.as_f64(), b.as_f64()) {
                fa == fb
            } else {
                false
            }
        }
        (Value::Array(aa), Value::Array(ab)) => {
            aa.len() == ab.len()
                && aa
                    .iter()
                    .zip(ab.iter())
                    .all(|(va, vb)| json_values_canonically_equal(va, vb))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa.iter().all(|(k, va)| {
                    ob.get(k)
                        .is_some_and(|vb| json_values_canonically_equal(va, vb))
                })
        }
        _ => false,
    }
}

pub(super) fn write_canonical_json(val: &Value, out: &mut String) -> Result<(), serde_json::Error> {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(_) => {
            if let Some(i) = json_as_i64(val) {
                out.push_str(&i.to_string());
            } else if let Some(u) = val.as_u64() {
                out.push_str(&u.to_string());
            } else {
                out.push_str(&serde_json::to_string(val)?);
            }
        }
        Value::String(_) => out.push_str(&serde_json::to_string(val)?),
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (idx, (key, entry_val)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key)?);
                out.push(':');
                write_canonical_json(entry_val, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

pub(super) fn ts_definition_fingerprint(
    def_obj: &Map<String, Value>,
    doc_prompt: &str,
    message_payload: Option<&Value>,
) -> Option<String> {
    let mut execution = Map::new();
    for (k, v) in def_obj {
        if matches!(
            k.as_str(),
            "title" | "createdAt" | "updatedAt" | "createdBy"
        ) || v.is_null()
        {
            continue;
        }
        execution.insert(k.clone(), v.clone());
    }
    if !execution.contains_key("destination") {
        execution.insert("destination".to_string(), json!({ "kind": "new_session" }));
    }
    let mut digest_obj = Map::new();
    digest_obj.insert("definition".to_string(), Value::Object(execution));
    digest_obj.insert("prompt".to_string(), Value::String(doc_prompt.to_string()));
    if let Some(msg) = message_payload {
        digest_obj.insert("message".to_string(), msg.clone());
    }
    let mut canonical = String::new();
    if write_canonical_json(&Value::Object(digest_obj), &mut canonical).is_err() {
        return None;
    }
    Some(hex::encode(Sha256::digest(canonical.as_bytes())))
}

pub(super) fn non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str).filter(|s| !s.is_empty())
}

pub(super) fn trimmed_non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn json_as_i64(val: &Value) -> Option<i64> {
    if let Some(i) = val.as_i64() {
        Some(i)
    } else if let Some(u) = val.as_u64() {
        i64::try_from(u).ok()
    } else {
        let f = val.as_f64()?;
        if !f.is_finite()
            || f.fract() != 0.0
            || f < (i64::MIN as f64)
            || f > 9_007_199_254_740_991.0
        {
            return None;
        }
        Some(f as i64)
    }
}

pub(super) fn json_as_u64(val: &Value) -> Option<u64> {
    if let Some(u) = val.as_u64() {
        Some(u)
    } else if let Some(i) = val.as_i64() {
        u64::try_from(i).ok()
    } else {
        let f = val.as_f64()?;
        if !f.is_finite() || f.fract() != 0.0 || f < 0.0 || f > 9_007_199_254_740_991.0 {
            return None;
        }
        Some(f as u64)
    }
}

fn validate_ts_trigger(val: &Value) -> Option<&Value> {
    validate_schedule_rule(val).ok()?;
    let obj = val.as_object()?;
    match obj.get("kind").and_then(Value::as_str)? {
        "manual" => Some(val),
        "once" => {
            trimmed_non_empty_str(obj.get("at"))?;
            Some(val)
        }
        "interval" => {
            let every_ms = obj.get("everyMs").and_then(json_as_i64)?;
            if every_ms < 60_000 {
                return None;
            }
            trimmed_non_empty_str(obj.get("anchorAt"))?;
            Some(val)
        }
        "cron" => {
            trimmed_non_empty_str(obj.get("expression"))?;
            trimmed_non_empty_str(obj.get("timeZone"))?;
            Some(val)
        }
        _ => None,
    }
}

fn parse_ts_destination(val: Option<&Value>) -> Option<ScheduleDestination> {
    match val {
        // Older TS schedule documents predate `destination` and default to `new_session`.
        None | Some(Value::Null) => Some(ScheduleDestination::NewSession),
        Some(Value::Object(obj)) => match obj.get("kind").and_then(Value::as_str)? {
            "new_session" => Some(ScheduleDestination::NewSession),
            "own_session" => {
                let epoch = obj.get("epoch").and_then(json_as_u64)?;
                Some(ScheduleDestination::OwnSession { epoch })
            }
            "existing_session" => {
                let session_id = non_empty_str(obj.get("sessionId"))?;
                Some(ScheduleDestination::ExistingSession {
                    session_id: SessionId(session_id.to_string()),
                })
            }
            _ => None,
        },
        _ => None,
    }
}

fn parse_ts_misfire_policy(val: Option<&Value>) -> Option<ScheduleMisfirePolicy> {
    let kind = match val? {
        Value::Object(obj) => obj.get("kind").and_then(Value::as_str)?,
        Value::String(s) => s.as_str(),
        _ => return None,
    };
    match kind {
        "skip" => Some(ScheduleMisfirePolicy::Skip),
        "run_once" => Some(ScheduleMisfirePolicy::RunOnce),
        _ => None,
    }
}

fn parse_ts_overlap_policy(val: Option<&Value>) -> Option<ScheduleOverlapPolicy> {
    match val.and_then(Value::as_str)? {
        "skip" => Some(ScheduleOverlapPolicy::Skip),
        "queue_one" => Some(ScheduleOverlapPolicy::QueueOne),
        _ => None,
    }
}

fn parse_ts_retry_policy(val: Option<&Value>) -> Option<ScheduleRetryPolicy> {
    let obj = val.and_then(Value::as_object)?;
    let max_attempts = obj
        .get("dispatchMaxAttempts")
        .or_else(|| obj.get("maxAttempts"))
        .and_then(json_as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)?;
    let dispatch_max_age_ms = obj
        .get("dispatchMaxAgeMs")
        .and_then(json_as_i64)
        .filter(|&v| v >= 1)?;
    Some(ScheduleRetryPolicy {
        max_attempts,
        dispatch_max_age_ms,
    })
}

pub(super) fn parse_ts_scheduled_message_prompt(payload: &Value) -> Option<String> {
    let obj = payload.as_object()?;
    let blocks = obj
        .get("inputBlocks")
        .and_then(Value::as_array)
        .filter(|b| !b.is_empty())?;
    let mut has_content = false;
    let mut text_parts = Vec::new();
    for block in blocks {
        let block_obj = block.as_object()?;
        let kind = non_empty_str(block_obj.get("type"))?;
        if kind == "text" {
            let text = block_obj.get("text").and_then(Value::as_str)?;
            if !text.trim().is_empty() {
                has_content = true;
            }
            text_parts.push(text);
        } else {
            has_content = true;
        }
    }
    has_content.then(|| text_parts.join("\n"))
}

pub(super) fn parse_ts_registry_row(key_id: &str, val: &Value) -> Option<TsScheduleRegistryRow> {
    let obj = val.as_object()?;
    let schedule_id = non_empty_str(obj.get("scheduleId"))?;
    if schedule_id != key_id {
        return None;
    }
    let owner_id = non_empty_str(obj.get("ownerId"))?;
    let machine_id = non_empty_str(obj.get("machineId"))?;
    let title = trimmed_non_empty_str(obj.get("title"))?;
    let enabled = obj.get("enabled").and_then(Value::as_bool)?;
    let activation_id = non_empty_str(obj.get("activationId"))?;
    let active_from = obj
        .get("activeFrom")
        .and_then(json_as_i64)
        .filter(|v| *v >= 0)?;
    let trigger = validate_ts_trigger(obj.get("trigger")?)?.clone();
    let destination = parse_ts_destination(obj.get("destination"))?;
    let agent_config_id = non_empty_str(obj.get("agentConfigId"))?;
    let definition_fingerprint = non_empty_str(obj.get("definitionFingerprint"))?;
    Some(TsScheduleRegistryRow {
        schedule_id: schedule_id.to_string(),
        title: title.to_string(),
        owner_id: owner_id.to_string(),
        machine_id: machine_id.to_string(),
        enabled,
        activation_id: activation_id.to_string(),
        active_from,
        trigger,
        destination,
        agent_config_id: agent_config_id.to_string(),
        definition_fingerprint: definition_fingerprint.to_string(),
        elevated_permissions: obj
            .get("elevatedPermissions")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        created_at: obj.get("createdAt").and_then(json_as_i64),
        updated_at: obj.get("updatedAt").and_then(json_as_i64),
        scheduled_message: obj
            .get("scheduledMessage")
            .and_then(Value::as_bool)
            .filter(|v| *v),
        project_kind: non_empty_str(obj.get("projectKind")).map(str::to_owned),
        project_key: non_empty_str(obj.get("projectKey")).map(str::to_owned),
    })
}

pub(super) struct TsTimelineEntry {
    pub(super) id: String,
    pub(super) kind: String,
    pub(super) actor_id: String,
    pub(super) requester_session_id: Option<String>,
}

pub(super) struct ParsedTsScheduleDoc {
    pub(super) definition_obj: Map<String, Value>,
    pub(super) schedule_id: String,
    pub(super) owner_id: String,
    pub(super) machine_id: String,
    pub(super) title: String,
    pub(super) enabled: bool,
    pub(super) activation_id: String,
    pub(super) active_from: i64,
    pub(super) trigger: Value,
    pub(super) misfire_policy: ScheduleMisfirePolicy,
    pub(super) overlap_policy: ScheduleOverlapPolicy,
    pub(super) destination: ScheduleDestination,
    pub(super) retry_policy: ScheduleRetryPolicy,
    pub(super) adapter_id: String,
    pub(super) prompt_text: String,
    pub(super) message_payload: Option<Value>,
    pub(super) timeline_len: usize,
    pub(super) timeline: Vec<TsTimelineEntry>,
    pub(super) content_revision: u64,
    pub(super) updated_at: Option<i64>,
    pub(super) computed_fingerprint: String,
}

impl ParsedTsScheduleDoc {
    fn into_schedule_record(
        self,
        workspace_id: &WorkspaceId,
        row: &TsScheduleRegistryRow,
    ) -> ScheduleRecord {
        let session_id = match &self.destination {
            ScheduleDestination::ExistingSession { session_id } => Some(session_id.clone()),
            ScheduleDestination::NewSession | ScheduleDestination::OwnSession { .. } => None,
        };
        ScheduleRecord {
            schedule_id: self.schedule_id,
            workspace_id: workspace_id.clone(),
            session_id,
            author_user_id: UserId(self.owner_id),
            machine_id: MachineId(self.machine_id),
            title: self.title,
            rule: self.trigger,
            prompt_text: self.prompt_text,
            enabled: row.enabled && self.enabled,
            activation_id: self.activation_id,
            active_from: self.active_from,
            misfire_policy: self.misfire_policy,
            overlap_policy: self.overlap_policy,
            destination: self.destination,
            retry_policy: self.retry_policy,
            adapter_id: self.adapter_id,
            definition_fingerprint: row.definition_fingerprint.clone(),
            content_revision: self.content_revision,
        }
    }
}

pub(super) fn parse_ts_schedule_doc(
    schedule_id: &str,
    doc_val: &Value,
) -> Option<ParsedTsScheduleDoc> {
    let doc_obj = doc_val.as_object()?;
    let def_obj = doc_obj.get("definition").and_then(Value::as_object)?;
    if non_empty_str(def_obj.get("scheduleId"))? != schedule_id {
        return None;
    }
    let owner_id = non_empty_str(def_obj.get("ownerId"))?;
    let machine_id = non_empty_str(def_obj.get("machineId"))?;
    let title = trimmed_non_empty_str(def_obj.get("title"))?;
    let def_enabled = def_obj.get("enabled").and_then(Value::as_bool)?;
    let activation_id = non_empty_str(def_obj.get("activationId"))?;
    let active_from = def_obj
        .get("activeFrom")
        .and_then(json_as_i64)
        .filter(|v| *v >= 0)?;
    let trigger = validate_ts_trigger(def_obj.get("trigger")?)?.clone();
    let misfire_policy = parse_ts_misfire_policy(def_obj.get("misfirePolicy"))?;
    let overlap_policy = parse_ts_overlap_policy(def_obj.get("overlapPolicy"))?;
    let destination = parse_ts_destination(def_obj.get("destination"))?;
    let retry_policy = parse_ts_retry_policy(def_obj.get("retryPolicy"))?;
    let adapter_id = def_obj
        .get("agent")
        .and_then(Value::as_object)
        .and_then(|agent| non_empty_str(agent.get("agentConfigId")))?;

    let message_version = match def_obj.get("messageVersion") {
        None | Some(Value::Null) => None,
        Some(v) => match json_as_u64(v) {
            Some(1) => Some(1_u64),
            _ => return None,
        },
    };
    let raw_payload = doc_obj
        .get("message")
        .and_then(Value::as_object)
        .and_then(|m| m.get("payload"))
        .filter(|v| !v.is_null());
    let prompt_text = if let Some(payload) = raw_payload {
        if def_obj.get("mcpServerIds").is_some_and(|v| !v.is_null()) {
            return None;
        }
        if trigger.get("kind").and_then(Value::as_str) != Some("once")
            || !matches!(destination, ScheduleDestination::ExistingSession { .. })
        {
            return None;
        }
        let derived = parse_ts_scheduled_message_prompt(payload)?;
        if let Some(doc_prompt) = doc_obj.get("prompt").and_then(Value::as_str)
            && doc_prompt != derived
        {
            return None;
        }
        derived
    } else if message_version == Some(1) {
        return None;
    } else {
        // Catalog reads follow TS `ScheduleRepository.read()` / LoroText semantics;
        // native writes and future TS execution eligibility enforce prompt bounds separately.
        match doc_obj.get("prompt") {
            Some(Value::String(s)) => s.clone(),
            None | Some(Value::Null) => String::new(),
            _ => return None,
        }
    };

    let timeline_arr = doc_obj
        .get("timeline")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let timeline_len = timeline_arr.len();
    let content_writes = timeline_arr
        .iter()
        .filter(|entry| {
            matches!(
                entry.get("kind").and_then(Value::as_str),
                Some("created" | "edited")
            )
        })
        .count() as u64;
    let content_revision = if content_writes > 0 {
        content_writes
    } else {
        timeline_len as u64
    };
    let timeline = timeline_arr
        .iter()
        .filter_map(|entry| {
            let obj = entry.as_object()?;
            Some(TsTimelineEntry {
                id: non_empty_str(obj.get("id"))?.to_string(),
                kind: non_empty_str(obj.get("kind"))?.to_string(),
                actor_id: non_empty_str(obj.get("actorId"))?.to_string(),
                requester_session_id: non_empty_str(obj.get("requesterSessionId"))
                    .map(str::to_string),
            })
        })
        .collect();

    let computed_fingerprint = ts_definition_fingerprint(def_obj, &prompt_text, raw_payload)?;
    let updated_at = def_obj.get("updatedAt").and_then(json_as_i64);

    Some(ParsedTsScheduleDoc {
        definition_obj: def_obj.clone(),
        schedule_id: schedule_id.to_string(),
        owner_id: owner_id.to_string(),
        machine_id: machine_id.to_string(),
        title: title.to_string(),
        enabled: def_enabled,
        activation_id: activation_id.to_string(),
        active_from,
        trigger,
        misfire_policy,
        overlap_policy,
        destination,
        retry_policy,
        adapter_id: adapter_id.to_string(),
        prompt_text,
        message_payload: raw_payload.cloned(),
        timeline_len,
        timeline,
        content_revision,
        updated_at,
        computed_fingerprint,
    })
}

pub(super) fn ts_doc_matches_registry_row(
    row: &TsScheduleRegistryRow,
    doc: &ParsedTsScheduleDoc,
) -> bool {
    row.owner_id == doc.owner_id
        && row.machine_id == doc.machine_id
        && row.title == doc.title
        && row.enabled == doc.enabled
        && row.activation_id == doc.activation_id
        && row.active_from == doc.active_from
        && json_values_canonically_equal(&row.trigger, &doc.trigger)
        && row.destination == doc.destination
        && row.agent_config_id == doc.adapter_id
        && row.scheduled_message.unwrap_or(false) == doc.message_payload.is_some()
        && row.definition_fingerprint == doc.computed_fingerprint
}

// The TS document is the source of truth for the full message, import
// fence and activation. A display projection cannot be written back or run.
#[derive(Clone, Copy)]
enum ScheduleScope {
    Catalog,
    Managed,
}

impl EngineScheduleRepo {
    pub(super) fn now_pause_timestamp_ms(&self, min_floor_ms: i64) -> i64 {
        let clock_ms = self
            .clock
            .as_ref()
            .and_then(|c| i64::try_from(c.now_epoch_ms().as_u64()).ok())
            .unwrap_or(0);
        clock_ms
            .max(min_floor_ms.saturating_add(1))
            .min(MAX_SCHEDULE_DATE_MS)
    }

    fn pause_rust_record(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        author: &UserId,
        flock_tx_id: TxId,
        flock_val: &Value,
        mut rec: ScheduleRecord,
    ) -> PortResult<bool> {
        if rec.schedule_id != schedule_id || &rec.workspace_id != workspace_id {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        }
        if &rec.author_user_id != author {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can pause it",
            ));
        }
        if !self.rust_doc_matches_record(workspace_id, schedule_id, &rec)? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary and definition are out of sync; wait for sync and retry",
            ));
        }
        if !rec.enabled {
            return Ok(false);
        }
        rec.enabled = false;
        rec.content_revision = rec.content_revision.saturating_add(1);
        let next_val = serde_json::to_value(&rec)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let doc_room = schedule_doc_room(schedule_id);
        let roots = BTreeMap::from([("definition".to_string(), DocRootContainerKind::Map)]);
        let doc_precondition = match self.doc_read_with_tx(workspace_id, &doc_room)? {
            Some((doc_tx_id, _)) => Some(WritePrecondition::Cas {
                expected_room_tx_id: doc_tx_id,
            }),
            None => {
                self.hub
                    .ensure_room(workspace_id, &doc_room, roots.clone())?;
                None
            }
        };
        let wire = value_to_wire(&next_val)?;
        let patch = JsonPatch::from(vec![JsonOp::Set {
            path: JsonPath::from(vec![PathSeg::Key("definition".to_string())]),
            value: wire.0,
        }]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(patch),
            writer: None,
            precondition: doc_precondition,
            root_containers: roots,
            doc_schema: None,
        })?);
        self.put_schedule_row_cas(workspace_id, schedule_id, flock_val, &next_val, flock_tx_id)?;
        Ok(true)
    }

    fn pause_ts_schedule(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: Option<&SessionId>,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        (flock_tx_id, flock_val): (TxId, &Value),
    ) -> PortResult<bool> {
        let Some(row) = parse_ts_registry_row(schedule_id, flock_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary record is invalid",
            ));
        };
        if row.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can pause it",
            ));
        }
        let doc_room = schedule_doc_room(schedule_id);
        let Some((doc_tx_id, doc_val)) = self.doc_read_with_tx(workspace_id, &doc_room)? else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule definition is still syncing and cannot be paused yet",
            ));
        };
        let Some(doc) = parse_ts_schedule_doc(schedule_id, &doc_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule definition document is incomplete or unsupported for pause",
            ));
        };
        if doc.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can pause it",
            ));
        }
        let requester_sid = invoking_session_id.map(|s| s.0.as_str());
        if let Some(prior) = doc.timeline.iter().find(|entry| entry.id == request_id) {
            if prior.kind != "paused"
                || prior.actor_id != author.0
                || prior.requester_session_id.as_deref() != requester_sid
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Idempotency key conflict",
                ));
            }
            if !ts_doc_matches_registry_row(&row, &doc) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            }
            if row.enabled {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule was resumed after this pause request",
                ));
            }
            return Ok(false);
        }
        let half_written_resume = if !ts_doc_matches_registry_row(&row, &doc) {
            if self
                .prepare_incomplete_resume_row_value(
                    workspace_id,
                    author,
                    &row,
                    &doc,
                    flock_val,
                    &doc_val,
                )?
                .is_none()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            }
            true
        } else {
            false
        };
        if !row.enabled && !half_written_resume {
            return Ok(false);
        }

        let now_ms = self.now_pause_timestamp_ms(
            doc.updated_at
                .or(row.updated_at)
                .unwrap_or(0)
                .max(doc.active_from),
        );
        let mut next_def = doc.definition_obj.clone();
        next_def.insert("enabled".to_string(), Value::Bool(false));
        next_def.insert(
            "activationId".to_string(),
            Value::String(request_id.to_string()),
        );
        next_def.insert("updatedAt".to_string(), json!(now_ms));

        let new_fp =
            ts_definition_fingerprint(&next_def, &doc.prompt_text, doc.message_payload.as_ref())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "failed to digest paused schedule definition",
                    )
                })?;

        let mut next_row_obj = flock_val
            .as_object()
            .cloned()
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "expected row object"))?;
        next_row_obj.insert("enabled".to_string(), Value::Bool(false));
        next_row_obj.insert(
            "activationId".to_string(),
            Value::String(request_id.to_string()),
        );
        next_row_obj.insert("activeFrom".to_string(), json!(doc.active_from));
        next_row_obj.insert("updatedAt".to_string(), json!(now_ms));
        next_row_obj.insert("definitionFingerprint".to_string(), Value::String(new_fp));
        let next_row_val = Value::Object(next_row_obj);

        let mut activity = Map::new();
        activity.insert("id".to_string(), Value::String(request_id.to_string()));
        activity.insert("kind".to_string(), Value::String("paused".to_string()));
        activity.insert("actorId".to_string(), Value::String(author.0.clone()));
        activity.insert("createdAt".to_string(), json!(now_ms));
        if let Some(sid) = requester_sid {
            activity.insert(
                "requesterSessionId".to_string(),
                Value::String(sid.to_string()),
            );
        }

        let roots = BTreeMap::from([
            ("definition".to_string(), DocRootContainerKind::Map),
            ("timeline".to_string(), DocRootContainerKind::List),
        ]);
        let patch = JsonPatch::from(vec![
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("enabled".to_string()),
                ]),
                value: value_to_wire(&Value::Bool(false))?.0,
            },
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("activationId".to_string()),
                ]),
                value: value_to_wire(&Value::String(request_id.to_string()))?.0,
            },
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("updatedAt".to_string()),
                ]),
                value: value_to_wire(&json!(now_ms))?.0,
            },
            JsonOp::ArrSplice {
                path: JsonPath::from(vec![PathSeg::Key("timeline".to_string())]),
                at: doc.timeline_len,
                del: 0,
                items: vec![value_to_wire(&Value::Object(activity))?.0],
            },
        ]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(patch),
            writer: None,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: doc_tx_id,
            }),
            root_containers: roots,
            doc_schema: None,
        })?);
        self.put_schedule_row_cas(
            workspace_id,
            schedule_id,
            flock_val,
            &next_row_val,
            flock_tx_id,
        )?;
        Ok(true)
    }

    fn scan_records<T>(
        &self,
        scope: ScheduleScope,
        workspace_id: &WorkspaceId,
        mut project: impl FnMut(ScheduleRecord, &Value) -> Option<T>,
    ) -> PortResult<BTreeMap<String, T>> {
        let registry = schedule_registry_room(workspace_id);
        let tombstoned: BTreeSet<String> = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["tombstone"])?
            .into_iter()
            .filter_map(|(key, _)| (key.len() == 2).then(|| key[1].clone()))
            .collect();
        let rows = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["schedule"])?;
        let mut records = BTreeMap::new();
        for (key, val) in rows {
            if key.len() != 2 || key[0] != "schedule" || key[1].is_empty() {
                continue;
            }
            let key_id = &key[1];
            if tombstoned.contains(key_id) || records.contains_key(key_id) {
                continue;
            }
            if let Some(rec) = self.resolve_schedule_record(workspace_id, key_id, &val, scope)?
                && let Some(row) = project(rec, &val)
            {
                records.insert(key_id.clone(), row);
            }
        }
        Ok(records)
    }

    fn list_records(
        &self,
        scope: ScheduleScope,
        workspace_id: &WorkspaceId,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        let needle = query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_ascii_lowercase);
        let records = self.scan_records(scope, workspace_id, |rec, _| {
            if let Some(ref q) = needle {
                let matched = rec.schedule_id.to_ascii_lowercase().contains(q)
                    || rec.title.to_ascii_lowercase().contains(q)
                    || rec.prompt_text.to_ascii_lowercase().contains(q);
                if !matched {
                    return None;
                }
            }
            Some(rec)
        })?;
        let capped_limit = limit.clamp(1, 200);
        Ok(records
            .into_values()
            .skip(offset)
            .take(capped_limit)
            .collect())
    }

    fn get_record(
        &self,
        scope: ScheduleScope,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<ScheduleRecord>> {
        if self.is_tombstoned(workspace_id, schedule_id)? {
            return Ok(None);
        }
        let registry = schedule_registry_room(workspace_id);
        let Some(val) =
            self.hub
                .flock_get_optional(workspace_id, &registry, &["schedule", schedule_id])?
        else {
            return Ok(None);
        };
        self.resolve_schedule_record(workspace_id, schedule_id, &val, scope)
    }
}

impl ScheduleRepoPort for EngineScheduleRepo {
    fn list_schedule_page(
        &self,
        workspace_id: &WorkspaceId,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> PortResult<ScheduleListResult> {
        let needle = query.map(str::to_lowercase);
        let registry = schedule_registry_room(workspace_id);
        let tombstoned: BTreeSet<String> = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["tombstone"])?
            .into_iter()
            .filter_map(|(key, _)| (key.len() == 2).then(|| key[1].clone()))
            .collect();
        let entries = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["schedule"])?;
        let mut rows = BTreeMap::new();
        for (key, val) in entries {
            if key.len() != 2 || key[0] != "schedule" || key[1].is_empty() {
                continue;
            }
            let key_id = &key[1];
            if tombstoned.contains(key_id) || rows.contains_key(key_id) {
                continue;
            }
            let summary = if let Ok(rec) = serde_json::from_value::<ScheduleRecord>(val.clone()) {
                if rec.schedule_id != *key_id || &rec.workspace_id != workspace_id {
                    continue;
                }
                rust_record_to_summary(rec)
            } else if let Some(row) = parse_ts_registry_row(key_id, &val) {
                row.into_schedule_summary()
            } else {
                continue;
            };
            if needle
                .as_ref()
                .is_some_and(|q| !summary.title.to_lowercase().contains(q))
            {
                continue;
            }
            rows.insert(key_id.clone(), summary);
        }
        let matched = rows.len();
        let limit = limit.clamp(1, 100);
        let next = offset.saturating_add(limit);
        Ok(ScheduleListResult {
            schedules: rows.into_values().skip(offset).take(limit).collect(),
            matched,
            next_offset: (next < matched).then_some(next),
        })
    }

    fn list_schedules(
        &self,
        workspace_id: &WorkspaceId,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        self.list_records(ScheduleScope::Catalog, workspace_id, query, limit, offset)
    }

    fn get_schedule(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<ScheduleRecord>> {
        self.get_record(ScheduleScope::Catalog, workspace_id, schedule_id)
    }

    fn list_managed_schedules(
        &self,
        workspace_id: &WorkspaceId,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        self.list_records(ScheduleScope::Managed, workspace_id, None, limit, offset)
    }

    fn get_managed_schedule(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<ScheduleRecord>> {
        self.get_record(ScheduleScope::Managed, workspace_id, schedule_id)
    }

    fn list_ts_executable_schedules(
        &self,
        workspace_id: &WorkspaceId,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<TsExecutableSchedule>> {
        self.list_ts_executable_schedules_impl(workspace_id, limit, offset)
    }

    fn get_ts_executable_schedule(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<TsExecutableSchedule>> {
        self.get_ts_executable_schedule_impl(workspace_id, schedule_id)
    }

    fn inspect_schedule_run_authority(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        expected: &ScheduleRunExpectation<'_>,
    ) -> PortResult<ScheduleRunAuthority> {
        let is_non_authoritative_err = |err: &PortError| {
            matches!(
                err.kind,
                PortErrorKind::Unavailable
                    | PortErrorKind::Forbidden
                    | PortErrorKind::Unauthorized
                    | PortErrorKind::CapabilityUnavailable
            )
        };

        match self.is_tombstoned(workspace_id, schedule_id) {
            Ok(true) => return Ok(ScheduleRunAuthority::Invalidated),
            Ok(false) => {}
            Err(err) if is_non_authoritative_err(&err) => {
                return Ok(ScheduleRunAuthority::Indeterminate);
            }
            Err(err) => return Err(err),
        }

        let registry = schedule_registry_room(workspace_id);
        let flock_val =
            match self
                .hub
                .flock_get_optional(workspace_id, &registry, &["schedule", schedule_id])
            {
                Ok(Some(val)) => val,
                Ok(None) => return Ok(ScheduleRunAuthority::Indeterminate),
                Err(err) if is_non_authoritative_err(&err) => {
                    return Ok(ScheduleRunAuthority::Indeterminate);
                }
                Err(err) => return Err(err),
            };

        if let Ok(mut rec) = serde_json::from_value::<ScheduleRecord>(flock_val.clone()) {
            if rec.schedule_id != schedule_id || &rec.workspace_id != workspace_id {
                return Ok(ScheduleRunAuthority::Indeterminate);
            }
            match self.rust_doc_matches_record(workspace_id, schedule_id, &rec) {
                Ok(true) => {}
                Ok(false) => return Ok(ScheduleRunAuthority::Indeterminate),
                Err(err) if is_non_authoritative_err(&err) => {
                    return Ok(ScheduleRunAuthority::Indeterminate);
                }
                Err(err) => return Err(err),
            }
            match self.is_activation_import_fenced(workspace_id, schedule_id, &rec.activation_id) {
                Ok(true) => rec.enabled = false,
                Ok(false) => {}
                Err(err) if is_non_authoritative_err(&err) => {
                    return Ok(ScheduleRunAuthority::Indeterminate);
                }
                Err(err) => return Err(err),
            }
            let active_match = rec.enabled
                && &rec.machine_id == expected.local_machine_id
                && rec.activation_id == expected.activation_id
                && rec.definition_fingerprint == expected.definition_fingerprint;
            return Ok(if active_match {
                ScheduleRunAuthority::ManagedActive(Box::new(rec))
            } else {
                ScheduleRunAuthority::Invalidated
            });
        }

        let Some(row) = parse_ts_registry_row(schedule_id, &flock_val) else {
            return Ok(ScheduleRunAuthority::Indeterminate);
        };
        if let (Some(row_upd), Some(run_upd)) = (row.updated_at, expected.definition_updated_at)
            && row_upd < run_upd
        {
            return Ok(ScheduleRunAuthority::Indeterminate);
        }
        match self.is_activation_import_fenced(workspace_id, schedule_id, &row.activation_id) {
            Ok(true) if row.activation_id == expected.activation_id => {
                return Ok(ScheduleRunAuthority::Invalidated);
            }
            Ok(_) => {}
            Err(err) if is_non_authoritative_err(&err) => {
                return Ok(ScheduleRunAuthority::Indeterminate);
            }
            Err(err) => return Err(err),
        }

        let row_matches_activation = row.machine_id == expected.local_machine_id.0
            && row.activation_id == expected.activation_id
            && row.definition_fingerprint == expected.definition_fingerprint;
        let row_allows_run = row.enabled || expected.is_manual;
        let doc_opt = match self.doc_read_with_tx(workspace_id, &schedule_doc_room(schedule_id)) {
            Ok(val) => val,
            Err(err) if is_non_authoritative_err(&err) => {
                return Ok(if !row_matches_activation || !row_allows_run {
                    ScheduleRunAuthority::Invalidated
                } else {
                    ScheduleRunAuthority::Indeterminate
                });
            }
            Err(err) => return Err(err),
        };
        if !row_matches_activation || !row_allows_run {
            return Ok(ScheduleRunAuthority::Invalidated);
        }
        if let Some((_, doc_val)) = doc_opt
            && !parse_ts_schedule_doc(schedule_id, &doc_val)
                .is_some_and(|doc| ts_doc_matches_registry_row(&row, &doc))
        {
            return Ok(ScheduleRunAuthority::Indeterminate);
        }
        Ok(ScheduleRunAuthority::Preserved)
    }

    fn propose_schedule(
        &self,
        input: &ScheduleProposalInput,
    ) -> PortResult<ScheduleProposalOutcome> {
        let request_id = validate_schedule_identifier("requestId", &input.request_id)?;
        let title = validate_schedule_title(&input.title)?;
        validate_schedule_prompt(&input.prompt_text)?;
        validate_schedule_rule(&input.rule)?;

        let registry = schedule_registry_room(&input.workspace_id);
        if let Some(existing) = self.hub.flock_get_optional(
            &input.workspace_id,
            &registry,
            &[
                "proposalByRequest",
                &input.invoking_session_id.0,
                &request_id,
            ],
        )? && let Ok(outcome) = serde_json::from_value::<ScheduleProposalOutcome>(existing)
        {
            return Ok(outcome);
        }

        let proposal_id =
            deterministic_proposal_id(&input.workspace_id, &input.invoking_session_id, &request_id);
        let outcome = ScheduleProposalOutcome {
            proposal_id: proposal_id.clone(),
            schedule_id: None,
            request_id: request_id.clone(),
            base_revision: None,
            status: "pending_confirmation".to_string(),
        };
        let card = json!({
            "kind": "schedule_proposal",
            "proposalId": proposal_id,
            "workspaceId": input.workspace_id.0,
            "invokingSessionId": input.invoking_session_id.0,
            "authorUserId": input.author.0,
            "requestId": request_id,
            "title": title,
            "promptText": input.prompt_text,
            "rule": input.rule,
            "status": "pending_confirmation",
        });
        let outcome_val = serde_json::to_value(&outcome)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.hub.flock_put(
            &input.workspace_id,
            &registry,
            &["proposal", &outcome.proposal_id],
            &card,
        )?;
        self.hub.flock_put(
            &input.workspace_id,
            &registry,
            &[
                "proposalByRequest",
                &input.invoking_session_id.0,
                &outcome.request_id,
            ],
            &outcome_val,
        )?;
        Ok(outcome)
    }

    fn propose_schedule_edit(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        patch: &ScheduleEditPatch,
    ) -> PortResult<ScheduleProposalOutcome> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let request_id = validate_schedule_identifier("requestId", request_id)?;
        if let Some(ref title) = patch.title {
            drop(validate_schedule_title(title)?);
        }
        if let Some(ref prompt) = patch.prompt_text {
            validate_schedule_prompt(prompt)?;
        }
        if let Some(ref rule) = patch.rule {
            validate_schedule_rule(rule)?;
        }
        let Some(existing) = self.get_managed_schedule(workspace_id, &schedule_id)? else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        };
        if &existing.author_user_id != author {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can propose edits",
            ));
        }

        let registry = schedule_registry_room(workspace_id);
        if let Some(prev) = self.hub.flock_get_optional(
            workspace_id,
            &registry,
            &["proposalByRequest", &invoking_session_id.0, &request_id],
        )? && let Ok(outcome) = serde_json::from_value::<ScheduleProposalOutcome>(prev)
        {
            return Ok(outcome);
        }

        let proposal_id = deterministic_proposal_id(workspace_id, invoking_session_id, &request_id);
        let outcome = ScheduleProposalOutcome {
            proposal_id: proposal_id.clone(),
            schedule_id: Some(schedule_id.clone()),
            request_id: request_id.clone(),
            base_revision: Some(existing.content_revision),
            status: "pending_confirmation".to_string(),
        };
        let card = json!({
            "kind": "schedule_edit_proposal",
            "proposalId": proposal_id,
            "workspaceId": workspace_id.0,
            "invokingSessionId": invoking_session_id.0,
            "authorUserId": author.0,
            "scheduleId": schedule_id,
            "requestId": request_id,
            "baseRevision": existing.content_revision,
            "patch": patch,
            "status": "pending_confirmation",
        });
        let outcome_val = serde_json::to_value(&outcome)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.hub.flock_put(
            workspace_id,
            &registry,
            &["proposal", &outcome.proposal_id],
            &card,
        )?;
        self.hub.flock_put(
            workspace_id,
            &registry,
            &[
                "proposalByRequest",
                &invoking_session_id.0,
                &outcome.request_id,
            ],
            &outcome_val,
        )?;
        Ok(outcome)
    }

    fn pause_schedule(
        &self,
        workspace_id: &WorkspaceId,
        invoking_session_id: Option<&SessionId>,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
    ) -> PortResult<bool> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let request_id = validate_schedule_identifier("requestId", request_id)?;
        if self.is_tombstoned(workspace_id, &schedule_id)? {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        }
        let registry = schedule_registry_room(workspace_id);
        let Some((flock_tx_id, flock_val)) =
            self.flock_get_with_tx(workspace_id, &registry, &["schedule", &schedule_id])?
        else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        };
        if let Ok(rec) = serde_json::from_value::<ScheduleRecord>(flock_val.clone()) {
            return self.pause_rust_record(
                workspace_id,
                &schedule_id,
                author,
                flock_tx_id,
                &flock_val,
                rec,
            );
        }
        self.pause_ts_schedule(
            workspace_id,
            invoking_session_id,
            author,
            &schedule_id,
            &request_id,
            (flock_tx_id, &flock_val),
        )
    }

    fn create_schedule(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        draft: &Value,
    ) -> PortResult<()> {
        self.create_schedule_impl(workspace_id, author, schedule_id, request_id, draft)
    }

    fn edit_schedule(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        draft: &Value,
    ) -> PortResult<()> {
        self.edit_schedule_impl(workspace_id, author, schedule_id, request_id, draft)
    }

    fn resume_schedule(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
    ) -> PortResult<bool> {
        self.resume_schedule_impl(workspace_id, author, schedule_id, request_id)
    }

    fn delete_schedule(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
    ) -> PortResult<()> {
        self.delete_schedule_impl(workspace_id, author, schedule_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_schedule_row_cas_retries_unrelated_bump_and_rejects_concurrent_schedule_write() {
        let temp = tempfile::tempdir().unwrap();
        let hub = LoroEngineHub::open_dir(temp.path(), MachineId("m_cas".to_string())).unwrap();
        let repo = EngineScheduleRepo::new(Arc::clone(&hub));
        let ws = WorkspaceId("ws_cas".to_string());
        let registry = schedule_registry_room(&ws);

        let initial = json!({ "scheduleId": "s1", "enabled": true, "activationId": "act_b" });
        hub.flock_put(&ws, &registry, &["schedule", "s1"], &initial)
            .unwrap();
        let (tx_before_unrelated, _) = repo
            .flock_get_with_tx(&ws, &registry, &["schedule", "s1"])
            .unwrap()
            .unwrap();

        // Concurrent write to another key bumps room tx without changing `schedule/s1`.
        hub.flock_put(
            &ws,
            &registry,
            &["schedule", "other"],
            &json!({ "scheduleId": "other" }),
        )
        .unwrap();
        let paused = json!({ "scheduleId": "s1", "enabled": false, "activationId": "req_p" });
        repo.put_schedule_row_cas(&ws, "s1", &initial, &paused, tx_before_unrelated)
            .unwrap();
        assert_eq!(
            hub.flock_get_optional(&ws, &registry, &["schedule", "s1"])
                .unwrap(),
            Some(paused.clone())
        );

        // Concurrent write to `schedule/s1` itself must be preserved and CAS must fail with Conflict.
        let (stale_tx, _) = repo
            .flock_get_with_tx(&ws, &registry, &["schedule", "s1"])
            .unwrap()
            .unwrap();
        let newer = json!({ "scheduleId": "s1", "enabled": true, "activationId": "act_c" });
        hub.flock_put(&ws, &registry, &["schedule", "s1"], &newer)
            .unwrap();
        let overwrite =
            json!({ "scheduleId": "s1", "enabled": false, "activationId": "req_stale" });
        let err = repo
            .put_schedule_row_cas(&ws, "s1", &paused, &overwrite, stale_tx)
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(
            hub.flock_get_optional(&ws, &registry, &["schedule", "s1"])
                .unwrap(),
            Some(newer)
        );
    }

    #[test]
    fn canonical_json_normalizes_integral_floats_and_matches_equal_numbers() {
        let a = json!({ "kind": "interval", "everyMs": 60_000_i64, "anchorAt": "2099-01-01T00:00:00.000Z" });
        let b = json!({ "anchorAt": "2099-01-01T00:00:00.000Z", "everyMs": 60_000.0_f64, "kind": "interval" });
        assert!(json_values_canonically_equal(&a, &b));
        let mut s_a = String::new();
        let mut s_b = String::new();
        write_canonical_json(&a, &mut s_a).unwrap();
        write_canonical_json(&b, &mut s_b).unwrap();
        assert_eq!(s_a, s_b);
        assert!(s_b.contains("\"everyMs\":60000"));
    }
}
