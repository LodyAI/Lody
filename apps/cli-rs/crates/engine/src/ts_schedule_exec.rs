use super::{
    EngineScheduleRepo, MAX_SCHEDULE_DATE_MS, ParsedTsScheduleDoc, TsScheduleRegistryRow,
    json_as_i64, json_as_u64, non_empty_str, parse_ts_registry_row, parse_ts_schedule_doc,
    schedule_doc_room, schedule_registry_room, ts_doc_matches_registry_row,
};
use lody_ports::{
    PortResult, ScheduleDestination, ScheduleRecord, TsExecutableSchedule, WorkspaceId,
    validate_schedule_identifier, validate_schedule_prompt,
};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const ALLOWED_DEF_KEYS: &[&str] = &[
    "scheduleId",
    "title",
    "ownerId",
    "machineId",
    "enabled",
    "activationId",
    "activeFrom",
    "trigger",
    "misfirePolicy",
    "overlapPolicy",
    "agent",
    "mcpServerIds",
    "destination",
    "retryPolicy",
    "createdAt",
    "updatedAt",
    "createdBy",
];

fn is_valid_ts_timestamp(val: Option<&Value>) -> bool {
    val.and_then(json_as_i64)
        .is_some_and(|v| (0..=MAX_SCHEDULE_DATE_MS).contains(&v))
}

fn is_safe_interval_trigger(val: Option<&Value>) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    obj.len() == 3
        && obj.get("kind").and_then(Value::as_str) == Some("interval")
        && obj
            .get("everyMs")
            .and_then(json_as_i64)
            .is_some_and(|ms| ms >= 60_000)
        && obj
            .get("anchorAt")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
}

fn is_safe_new_session_destination(def_obj: &Map<String, Value>) -> bool {
    match def_obj.get("destination") {
        None => true,
        Some(Value::Object(obj)) => {
            obj.len() == 1 && obj.get("kind").and_then(Value::as_str) == Some("new_session")
        }
        _ => false,
    }
}

fn is_safe_agent_only_config_id(val: Option<&Value>) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    obj.len() == 1 && non_empty_str(obj.get("agentConfigId")).is_some()
}

fn is_safe_misfire_policy(val: Option<&Value>) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    obj.len() == 1
        && matches!(
            obj.get("kind").and_then(Value::as_str),
            Some("skip" | "run_once")
        )
}

fn is_safe_retry_policy(val: Option<&Value>) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    obj.len() == 2
        && obj
            .get("dispatchMaxAttempts")
            .and_then(json_as_u64)
            .is_some_and(|v| (1..=5).contains(&v))
        && obj
            .get("dispatchMaxAgeMs")
            .and_then(json_as_i64)
            .is_some_and(|v| (1..=86_400_000).contains(&v))
}

pub(super) fn ts_execution_eligible(
    row: &TsScheduleRegistryRow,
    doc: &ParsedTsScheduleDoc,
    doc_val: &Value,
) -> bool {
    if !row.enabled || !doc.enabled || row.elevated_permissions {
        return false;
    }
    if !ts_doc_matches_registry_row(row, doc) {
        return false;
    }
    if row.scheduled_message.is_some()
        || doc.message_payload.is_some()
        || doc.definition_obj.contains_key("messageVersion")
        || doc_val.get("message").is_some_and(|v| !v.is_null())
    {
        return false;
    }
    if row.project_kind.is_some()
        || row.project_key.is_some()
        || doc.definition_obj.contains_key("project")
    {
        return false;
    }
    if validate_schedule_identifier("scheduleId", &doc.schedule_id).is_err()
        || validate_schedule_identifier("activationId", &doc.activation_id).is_err()
        || validate_schedule_prompt(&doc.prompt_text).is_err()
    {
        return false;
    }
    if !doc
        .definition_obj
        .keys()
        .all(|k| ALLOWED_DEF_KEYS.contains(&k.as_str()))
        || doc.definition_obj.values().any(Value::is_null)
    {
        return false;
    }
    if !is_valid_ts_timestamp(doc.definition_obj.get("activeFrom"))
        || !is_valid_ts_timestamp(doc.definition_obj.get("createdAt"))
        || !is_valid_ts_timestamp(doc.definition_obj.get("updatedAt"))
        || non_empty_str(doc.definition_obj.get("createdBy")).is_none()
    {
        return false;
    }
    if !is_safe_interval_trigger(doc.definition_obj.get("trigger"))
        || !is_safe_new_session_destination(&doc.definition_obj)
        || doc.destination != ScheduleDestination::NewSession
        || !is_safe_agent_only_config_id(doc.definition_obj.get("agent"))
        || !is_safe_misfire_policy(doc.definition_obj.get("misfirePolicy"))
        || !matches!(
            doc.definition_obj
                .get("overlapPolicy")
                .and_then(Value::as_str),
            Some("skip" | "queue_one")
        )
        || !is_safe_retry_policy(doc.definition_obj.get("retryPolicy"))
    {
        return false;
    }
    // `mcpServerIds` must be explicitly `[]`. Omitted means "inherit default MCP",
    // which requires confirming the MCP catalog baseline and stays fail-closed.
    matches!(
        doc.definition_obj.get("mcpServerIds"),
        Some(Value::Array(ids)) if ids.is_empty()
    )
}

impl EngineScheduleRepo {
    pub(super) fn resolve_ts_executable_schedule(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        flock_val: &Value,
    ) -> PortResult<Option<TsExecutableSchedule>> {
        if serde_json::from_value::<ScheduleRecord>(flock_val.clone()).is_ok() {
            return Ok(None);
        }
        let Some(row) = parse_ts_registry_row(key_id, flock_val) else {
            return Ok(None);
        };
        if self.is_activation_import_fenced(workspace_id, key_id, &row.activation_id)? {
            return Ok(None);
        }
        let Some((_, doc_val)) = self.doc_read_with_tx(workspace_id, &schedule_doc_room(key_id))?
        else {
            return Ok(None);
        };
        let Some(doc) = parse_ts_schedule_doc(key_id, &doc_val) else {
            return Ok(None);
        };
        if !ts_execution_eligible(&row, &doc, &doc_val) {
            return Ok(None);
        }
        let raw_definition = Value::Object(doc.definition_obj.clone());
        let record = doc.into_schedule_record(workspace_id, &row);
        Ok(Some(TsExecutableSchedule {
            record,
            raw_definition,
        }))
    }

    pub(super) fn list_ts_executable_schedules_impl(
        &self,
        workspace_id: &WorkspaceId,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<TsExecutableSchedule>> {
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
        let mut out = BTreeMap::new();
        for (key, val) in rows {
            if key.len() != 2 || key[0] != "schedule" || key[1].is_empty() {
                continue;
            }
            let key_id = &key[1];
            if tombstoned.contains(key_id) || out.contains_key(key_id) {
                continue;
            }
            if let Some(item) = self.resolve_ts_executable_schedule(workspace_id, key_id, &val)? {
                out.insert(key_id.clone(), item);
            }
        }
        let capped_limit = limit.clamp(1, 200);
        Ok(out.into_values().skip(offset).take(capped_limit).collect())
    }

    pub(super) fn get_ts_executable_schedule_impl(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
    ) -> PortResult<Option<TsExecutableSchedule>> {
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
        self.resolve_ts_executable_schedule(workspace_id, schedule_id, &val)
    }
}
