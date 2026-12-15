use super::{
    EngineScheduleRepo, MAX_SCHEDULE_DATE_MS, ParsedTsScheduleDoc, TsScheduleRegistryRow,
    json_as_i64, json_as_u64, non_empty_str, parse_ts_registry_row, parse_ts_schedule_doc,
    schedule_doc_room, schedule_registry_room, trimmed_non_empty_str, ts_doc_matches_registry_row,
};
use crate::hub::LoroEngineHub;
use chrono::DateTime;
use lody_ports::{
    PURE_LOCAL_FORBIDDEN_FILES, PortError, PortErrorKind, PortResult, ScheduleDestination,
    TsExecutableSchedule, UserId, WorkspaceId, WorkspaceSecurityMode, has_e2ee_catalog_evidence,
    pure_local_catalog_owner, validate_schedule_identifier, validate_schedule_prompt,
};
use loro_repo_engine::RoomKey;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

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
    "project",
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

fn is_valid_five_field_cron_expression(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return false;
    }
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    if !fields.iter().all(|field| {
        !field.is_empty()
            && field
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'*' | b',' | b'/' | b'-'))
    }) {
        return false;
    }
    let mut stripped = trimmed.to_ascii_uppercase();
    for token in [
        "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC", "SUN",
        "MON", "TUE", "WED", "THU", "FRI", "SAT",
    ] {
        stripped = stripped.replace(token, "");
    }
    !stripped
        .bytes()
        .any(|b| matches!(b, b'L' | b'W' | b'?' | b'#' | b'@' | b'+'))
}

fn is_safe_timed_trigger(val: Option<&Value>) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("interval") => {
            obj.len() == 3
                && obj
                    .get("everyMs")
                    .and_then(json_as_i64)
                    .is_some_and(|ms| ms >= 60_000)
                && obj
                    .get("anchorAt")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|dt| dt.timestamp_millis().abs() <= MAX_SCHEDULE_DATE_MS)
        }
        Some("once") => {
            obj.len() == 2
                && obj
                    .get("at")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .is_some_and(|dt| dt.timestamp_millis().abs() <= MAX_SCHEDULE_DATE_MS)
        }
        Some("cron") => {
            obj.len() == 3
                && obj
                    .get("expression")
                    .and_then(Value::as_str)
                    .is_some_and(is_valid_five_field_cron_expression)
                && trimmed_non_empty_str(obj.get("timeZone")).is_some_and(|tz| tz.len() <= 100)
        }
        _ => false,
    }
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn read_pure_local_owner(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    if PURE_LOCAL_FORBIDDEN_FILES
        .iter()
        .any(|f| data_dir.join(f).try_exists().unwrap_or(true))
    {
        return None;
    }
    let identity = read_json_file(&data_dir.join("local-identity.json"))?;
    let catalog = read_json_file(&data_dir.join("workspace-catalog.json"))?;
    pure_local_catalog_owner(&identity, &catalog, workspace_id, machine_id)
}

fn is_safe_workspace_segment(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn has_local_e2ee_workspace_marker(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    auth_user_id: &str,
    machine_id: &str,
) -> bool {
    if data_dir
        .join("workspace-catalog.json.e2ee-invalid")
        .try_exists()
        .unwrap_or(true)
    {
        return true;
    }
    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    match std::fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(catalog) => {
                let Some(uid) = catalog.pointer("/identity/userId").and_then(Value::as_str) else {
                    return true;
                };
                let Some(mid) = catalog
                    .pointer("/machine/machineId")
                    .and_then(Value::as_str)
                else {
                    return true;
                };
                let Some(items) = catalog.get("workspaces").and_then(Value::as_array) else {
                    return true;
                };
                if uid == auth_user_id
                    && mid == machine_id
                    && items.iter().any(|ws| {
                        ws.get("workspaceId").and_then(Value::as_str)
                            == Some(workspace_id.0.as_str())
                    })
                {
                    return true;
                }
            }
            Err(_) => return true,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return true,
    }
    if !is_safe_workspace_segment(&workspace_id.0) {
        return true;
    }
    let user_hash = hex::encode(Sha256::digest(auth_user_id.as_bytes()));
    data_dir
        .join("e2ee")
        .join(user_hash)
        .join(&workspace_id.0)
        .join("binding.json")
        .try_exists()
        .unwrap_or(true)
}

fn read_connected_plaintext_owner(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    if workspace_id.0 == "local" || workspace_id.0.starts_with("lw_") {
        return None;
    }
    let credentials_doc = read_json_file(&data_dir.join("credentials.json"))?;
    credentials_doc
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if let Some(cred_mid) = credentials_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && cred_mid != machine_id
    {
        return None;
    }
    let cred_uid = credentials_doc
        .pointer("/user/id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let catalog_doc = read_json_file(&data_dir.join("workspace-catalog.json"))?;
    let catalog_uid = catalog_doc
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "local-host" && !s.starts_with("local:"))?;
    if catalog_uid == format!("svc_ws_{}", workspace_id.0) {
        return None;
    }
    if let Some(cuid) = cred_uid
        && cuid != catalog_uid
    {
        return None;
    }
    if let Some(catalog_mid) = catalog_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        && catalog_mid != machine_id
    {
        return None;
    }
    if catalog_doc
        .get("e2ee")
        .and_then(Value::as_object)
        .is_some_and(|map| map.get(&workspace_id.0).is_some_and(|val| !val.is_null()))
    {
        return None;
    }
    let workspaces = catalog_doc.get("workspaces").and_then(Value::as_array)?;
    let mut matched = false;
    for ws in workspaces {
        if ws.get("workspaceId").and_then(Value::as_str) != Some(workspace_id.0.as_str()) {
            continue;
        }
        let state = ws.get("state").and_then(Value::as_str).unwrap_or("");
        let slug = ws.get("slug").and_then(Value::as_str);
        if state != "active"
            || slug == Some("local")
            || has_e2ee_catalog_evidence(ws)
            || ws.get("encrypted").and_then(Value::as_bool) == Some(true)
            || ws.get("locked").and_then(Value::as_bool) == Some(true)
            || ws.get("cryptoOrgId").is_some_and(|v| !v.is_null())
            || ws.get("activation").is_some_and(|v| !v.is_null())
        {
            return None;
        }
        match ws.get("contentMode") {
            None | Some(Value::Null) => {}
            Some(Value::String(mode)) if mode == "plaintext" => {}
            _ => return None,
        }
        matched = true;
    }
    if !matched {
        return None;
    }
    if has_local_e2ee_workspace_marker(data_dir, workspace_id, catalog_uid, machine_id) {
        return None;
    }
    Some(catalog_uid.to_string())
}

pub(super) fn verify_plaintext_ts_origin(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    author: &UserId,
) -> PortResult<()> {
    if !hub.is_ordinary_workspace(workspace_id) {
        return Err(PortError::capability_unavailable(
            "e2eeScheduleAuthorization",
        ));
    }
    let unavailable = || {
        PortError::new(
            PortErrorKind::Unavailable,
            "local TS schedule mutations require a plaintext workspace owned by this machine",
        )
    };
    let data_dir = hub
        .data_dir()
        .and_then(Path::parent)
        .ok_or_else(unavailable)?;
    let expected_uid = if workspace_id.0.starts_with("lw_") {
        read_pure_local_owner(data_dir, workspace_id, &hub.machine_id().0)
    } else {
        read_connected_plaintext_owner(data_dir, workspace_id, &hub.machine_id().0)
    }
    .ok_or_else(unavailable)?;

    let meta_room = RoomKey::meta();
    if let Some(mode_val) =
        hub.flock_get_optional(workspace_id, &meta_room, &["workspace", "securityMode"])?
    {
        let mode =
            serde_json::from_value::<WorkspaceSecurityMode>(mode_val).map_err(|_| unavailable())?;
        if mode != WorkspaceSecurityMode::Plaintext {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
    }

    let machine_room_id = format!("machine-{}", hub.machine_id().0);
    if hub
        .flock_get_optional(workspace_id, &meta_room, &["e", &machine_room_id])?
        .and_then(|v| v.as_bool())
        == Some(false)
    {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Target machine is deleted",
        ));
    }

    let rows = hub.flock_scan_prefix(workspace_id, &meta_room, &["m", &machine_room_id])?;
    let mut fields = Map::new();
    for (key, val) in rows {
        if key.len() == 2
            && let Some(obj) = val.as_object()
        {
            fields.extend(obj.clone());
        } else if key.len() >= 3 {
            fields.insert(key[2].clone(), val);
        }
    }
    if fields.get("deletedAt").is_some_and(|v| !v.is_null()) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Target machine is deleted",
        ));
    }
    if let Some(host_type) = fields.get("hostType")
        && host_type.as_str() != Some("user")
    {
        return Err(unavailable());
    }
    let meta_owner = non_empty_str(fields.get("ownerUserId")).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "local machine owner is not registered",
        )
    })?;
    if meta_owner != expected_uid || author.0 != expected_uid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedules can run only on a machine owned by the creator",
        ));
    }

    Ok(())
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

fn is_safe_project_ref(row: &TsScheduleRegistryRow, val: Option<&Value>) -> bool {
    let Some(project_val) = val else {
        return row.project_kind.is_none() && row.project_key.is_none();
    };
    let Some(obj) = project_val.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) != Some("local") {
        return false;
    }
    const ALLOWED_LOCAL_PROJECT_KEYS: &[&str] = &[
        "kind",
        "localProjectId",
        "branch",
        "githubRepoFullName",
        "useWorktree",
    ];
    if !obj
        .keys()
        .all(|k| ALLOWED_LOCAL_PROJECT_KEYS.contains(&k.as_str()))
    {
        return false;
    }
    let Some(lpid) = non_empty_str(obj.get("localProjectId")) else {
        return false;
    };
    for opt_str in ["branch", "githubRepoFullName"] {
        if let Some(v) = obj.get(opt_str)
            && trimmed_non_empty_str(Some(v)).is_none()
        {
            return false;
        }
    }
    if let Some(v) = obj.get("useWorktree")
        && !v.is_boolean()
    {
        return false;
    }
    row.project_kind.as_deref() == Some("local") && row.project_key.as_deref() == Some(lpid)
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
        || doc_val.get("message").is_some_and(|v| match v {
            Value::Null => false,
            Value::Object(map) => !map.values().all(Value::is_null),
            _ => true,
        })
    {
        return false;
    }
    if !is_safe_project_ref(row, doc.definition_obj.get("project")) {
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
    if !is_safe_timed_trigger(doc.definition_obj.get("trigger"))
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
    // Allow omitted `mcpServerIds` (default MCP resolved at run preparation) and explicit `[]`.
    // Non-empty explicit `mcpServerIds` selections are deferred to a follow-up PR.
    match doc.definition_obj.get("mcpServerIds") {
        None => true,
        Some(Value::Array(ids)) if ids.is_empty() => true,
        _ => false,
    }
}

impl EngineScheduleRepo {
    pub(super) fn resolve_ts_executable_schedule(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
        flock_val: &Value,
    ) -> PortResult<Option<TsExecutableSchedule>> {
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
