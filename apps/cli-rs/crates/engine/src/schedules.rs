use crate::hub::{LoroEngineHub, value_to_wire, wire_to_value};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, ScheduleDestination, ScheduleEditPatch,
    ScheduleListResult, ScheduleMisfirePolicy, ScheduleOverlapPolicy, ScheduleProposalInput,
    ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort, ScheduleRetryPolicy,
    ScheduleSummary, SessionId, UserId, WorkspaceId, validate_schedule_identifier,
    validate_schedule_prompt, validate_schedule_rule, validate_schedule_title,
};
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, PathSeg};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RepoError, RoomKey, RpcResult};
use loro_repo_types::{WirePatch, WirePath};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub struct EngineScheduleRepo {
    hub: Arc<LoroEngineHub>,
}

fn schedule_registry_room(workspace_id: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:sr", workspace_id.0))
}

fn schedule_doc_room(schedule_id: &str) -> RoomKey {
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
        Self { hub }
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

    fn resolve_schedule_record(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        flock_val: &Value,
        scope: ScheduleScope,
    ) -> PortResult<Option<ScheduleRecord>> {
        // Existing Rust-written records serialize the full `ScheduleRecord` directly in Flock.
        if let Ok(rec) = serde_json::from_value::<ScheduleRecord>(flock_val.clone()) {
            if rec.schedule_id == key_id && &rec.workspace_id == workspace_id {
                return Ok(Some(rec));
            }
            return Ok(None);
        }

        if matches!(scope, ScheduleScope::Managed) {
            return Ok(None);
        }
        let Some(row) = parse_ts_registry_row(key_id, flock_val) else {
            return Ok(None);
        };
        self.read_ts_schedule_doc(workspace_id, key_id, &row)
    }

    fn read_ts_schedule_doc(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        row: &TsScheduleRegistryRow,
    ) -> PortResult<Option<ScheduleRecord>> {
        let doc_room = schedule_doc_room(schedule_id);
        let doc_val = match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room: doc_room,
            path: WirePath(JsonPath::default()),
        }) {
            Ok(RpcResult::DocSnapshot { value, .. }) => wire_to_value(&value)?,
            Ok(_) => return Ok(None),
            Err(RepoError::RoomNotFound(_)) => return Ok(None),
            Err(err) => return Err(crate::hub::map_v2_err(err)),
        };
        Ok(parse_ts_schedule_doc(
            workspace_id,
            schedule_id,
            row,
            &doc_val,
        ))
    }
}

struct TsScheduleRegistryRow {
    owner_id: String,
    enabled: bool,
    definition_fingerprint: String,
}

fn non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn trimmed_non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn json_as_i64(val: &Value) -> Option<i64> {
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

fn json_as_u64(val: &Value) -> Option<u64> {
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

fn parse_ts_scheduled_message_prompt(payload: &Value) -> Option<String> {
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

fn parse_ts_registry_row(key_id: &str, val: &Value) -> Option<TsScheduleRegistryRow> {
    let obj = val.as_object()?;
    let schedule_id = non_empty_str(obj.get("scheduleId"))?;
    if schedule_id != key_id {
        return None;
    }
    let owner_id = non_empty_str(obj.get("ownerId"))?;
    let _machine_id = non_empty_str(obj.get("machineId"))?;
    let _title = trimmed_non_empty_str(obj.get("title"))?;
    let enabled = obj.get("enabled").and_then(Value::as_bool)?;
    let _activation_id = non_empty_str(obj.get("activationId"))?;
    let _active_from = obj
        .get("activeFrom")
        .and_then(json_as_i64)
        .filter(|v| *v >= 0)?;
    let _trigger = validate_ts_trigger(obj.get("trigger")?)?;
    let _destination = parse_ts_destination(obj.get("destination"))?;
    let _agent_config_id = non_empty_str(obj.get("agentConfigId"))?;
    let definition_fingerprint = non_empty_str(obj.get("definitionFingerprint"))?;
    Some(TsScheduleRegistryRow {
        owner_id: owner_id.to_string(),
        enabled,
        definition_fingerprint: definition_fingerprint.to_string(),
    })
}

fn parse_ts_schedule_doc(
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    row: &TsScheduleRegistryRow,
    doc_val: &Value,
) -> Option<ScheduleRecord> {
    let doc_obj = doc_val.as_object()?;
    let def_obj = doc_obj.get("definition").and_then(Value::as_object)?;
    if non_empty_str(def_obj.get("scheduleId"))? != schedule_id {
        return None;
    }
    let owner_id = non_empty_str(def_obj.get("ownerId"))?;
    if owner_id != row.owner_id {
        return None;
    }
    let machine_id = non_empty_str(def_obj.get("machineId"))?;
    let title = trimmed_non_empty_str(def_obj.get("title"))?;
    let def_enabled = def_obj.get("enabled").and_then(Value::as_bool)?;
    let activation_id = non_empty_str(def_obj.get("activationId"))?;
    let active_from = def_obj
        .get("activeFrom")
        .and_then(json_as_i64)
        .filter(|v| *v >= 0)?;
    let rule = validate_ts_trigger(def_obj.get("trigger")?)?.clone();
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
        parse_ts_scheduled_message_prompt(payload)?
    } else if message_version == Some(1) {
        return None;
    } else {
        match doc_obj.get("prompt") {
            Some(Value::String(s)) => s.clone(),
            None | Some(Value::Null) => String::new(),
            _ => return None,
        }
    };

    let content_revision = doc_obj
        .get("timeline")
        .and_then(Value::as_array)
        .map(|entries| {
            let content_writes = entries
                .iter()
                .filter(|entry| {
                    matches!(
                        entry.get("kind").and_then(Value::as_str),
                        Some("created" | "edited")
                    )
                })
                .count() as u64;
            if content_writes > 0 {
                content_writes
            } else {
                entries.len() as u64
            }
        })
        .unwrap_or(0);

    let session_id = match &destination {
        ScheduleDestination::ExistingSession { session_id } => Some(session_id.clone()),
        ScheduleDestination::NewSession | ScheduleDestination::OwnSession { .. } => None,
    };

    Some(ScheduleRecord {
        schedule_id: schedule_id.to_string(),
        workspace_id: workspace_id.clone(),
        session_id,
        author_user_id: UserId(owner_id.to_string()),
        machine_id: MachineId(machine_id.to_string()),
        title: title.to_string(),
        rule,
        prompt_text,
        // Preserve disabled/import guard if either the registry index or doc disables execution.
        enabled: row.enabled && def_enabled,
        activation_id: activation_id.to_string(),
        active_from,
        misfire_policy,
        overlap_policy,
        destination,
        retry_policy,
        adapter_id: adapter_id.to_string(),
        definition_fingerprint: row.definition_fingerprint.clone(),
        content_revision,
    })
}

// The TS document is the source of truth for the full message, import
// fence and activation. A display projection cannot be written back or run.
#[derive(Clone, Copy)]
enum ScheduleScope {
    Catalog,
    Managed,
}

impl EngineScheduleRepo {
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
        let rows = self.scan_records(ScheduleScope::Catalog, workspace_id, |rec, index| {
            if needle
                .as_ref()
                .is_some_and(|q| !rec.title.to_lowercase().contains(q))
            {
                return None;
            }
            // Use validated document fields, retaining TS-only metadata from the index.
            Some(ScheduleSummary {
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
                elevated_permissions: index
                    .get("elevatedPermissions")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                created_at: index.get("createdAt").and_then(json_as_i64),
                updated_at: index.get("updatedAt").and_then(json_as_i64),
                scheduled_message: index
                    .get("scheduledMessage")
                    .and_then(Value::as_bool)
                    .filter(|v| *v),
                project_kind: non_empty_str(index.get("projectKind")).map(str::to_owned),
                project_key: non_empty_str(index.get("projectKey")).map(str::to_owned),
            })
        })?;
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
        _invoking_session_id: Option<&SessionId>,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
    ) -> PortResult<bool> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        drop(validate_schedule_identifier("requestId", request_id)?);
        let Some(mut record) = self.get_schedule(workspace_id, &schedule_id)? else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        };
        if &record.author_user_id != author {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can pause it",
            ));
        }
        if !record.enabled {
            return Ok(false);
        }
        if self
            .get_managed_schedule(workspace_id, &schedule_id)?
            .is_none()
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "This schedule can only be changed by the daemon that manages its definition",
            ));
        }
        record.enabled = false;
        record.content_revision = record.content_revision.saturating_add(1);
        self.upsert_schedule(&record)?;
        Ok(true)
    }
}
