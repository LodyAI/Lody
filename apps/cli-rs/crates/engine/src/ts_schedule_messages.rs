use super::ts_schedule_validation::schedule_agent_has_role;
use super::{
    EngineScheduleRepo, MAX_SCHEDULE_DATE_MS, json_as_i64, json_as_u64,
    json_values_canonically_equal, non_empty_str, parse_ts_registry_row, parse_ts_schedule_doc,
    parse_ts_scheduled_message_prompt, schedule_doc_room, schedule_registry_room,
    trimmed_non_empty_str, ts_doc_matches_registry_row, verify_plaintext_ts_origin,
};
use crate::hub::{flock_key, map_v2_err, value_to_wire};
use chrono::DateTime;
use lody_ports::{
    PortError, PortErrorKind, PortResult, SESSION_FILE_MAX_COUNT, SESSION_FILE_MAX_SIZE_BYTES,
    SESSION_IMAGE_MAX_COUNT, SESSION_IMAGE_MAX_SIZE_BYTES, ScheduleDestination, TsManualRunRequest,
    UserId, WorkspaceId, validate_schedule_identifier, validate_schedule_prompt,
};
use loro_repo_engine::{ClientRequest, RpcResult};
use loro_repo_types::{FlockOp, WritePrecondition};
use serde_json::{Map, Value, json};

const ALLOWED_MESSAGE_KEYS: &[&str] = &[
    "inputBlocks",
    "mcpServerIds",
    "agentRoleId",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "rolePromptPrefix",
];

fn is_valid_input_block(block: &Value, image_count: &mut usize, file_count: &mut usize) -> bool {
    let Some(obj) = block.as_object() else {
        return false;
    };
    let Some(kind) = obj.get("type").and_then(Value::as_str) else {
        return false;
    };
    match kind {
        "text" => {
            if !obj.get("text").is_some_and(Value::is_string) {
                return false;
            }
            if let Some(spans) = obj.get("spans")
                && !spans.is_array()
            {
                return false;
            }
            obj.keys()
                .all(|k| matches!(k.as_str(), "type" | "text" | "spans"))
        }
        "image" => {
            *image_count += 1;
            let Some(image_id) = non_empty_str(obj.get("imageId")) else {
                return false;
            };
            let Some(size_bytes) = obj.get("sizeBytes").and_then(json_as_u64) else {
                return false;
            };
            if non_empty_str(obj.get("mimeType")).is_none()
                || size_bytes == 0
                || size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES
            {
                return false;
            }
            if obj.get("transport").and_then(Value::as_str) == Some("local") {
                let has_mid = non_empty_str(obj.get("machineId")).is_some();
                let local_id = non_empty_str(obj.get("localImageId"));
                if !has_mid || local_id != Some(image_id) || obj.contains_key("encryption") {
                    return false;
                }
            }
            !(obj.get("localImageId").is_some_and(|v| !v.is_null())
                && non_empty_str(obj.get("machineId")).is_none())
        }
        "file" => {
            *file_count += 1;
            if non_empty_str(obj.get("fileId")).is_none()
                || non_empty_str(obj.get("fileName")).is_none()
                || non_empty_str(obj.get("mimeType")).is_none()
                || non_empty_str(obj.get("sha256")).is_none()
                || !obj.get("textPreview").is_some_and(Value::is_boolean)
                || !obj.get("uploadedAt").is_some_and(Value::is_number)
            {
                return false;
            }
            let Some(size_bytes) = obj.get("sizeBytes").and_then(json_as_u64) else {
                return false;
            };
            if size_bytes > SESSION_FILE_MAX_SIZE_BYTES {
                return false;
            }
            match obj.get("transport").and_then(Value::as_str) {
                Some("local") => non_empty_str(obj.get("machineId")).is_some(),
                Some("r2") => true,
                _ => false,
            }
        }
        "local_attachment" => {
            let Some(att_kind) = obj.get("kind").and_then(Value::as_str) else {
                return false;
            };
            match att_kind {
                "image" => *image_count += 1,
                "file" => *file_count += 1,
                _ => return false,
            }
            trimmed_non_empty_str(obj.get("machineId")).is_some()
                && trimmed_non_empty_str(obj.get("path")).is_some()
                && trimmed_non_empty_str(obj.get("fileName")).is_some()
                && trimmed_non_empty_str(obj.get("mimeType")).is_some()
                && obj.get("sizeBytes").and_then(json_as_u64).is_some()
        }
        "comment_reference" => {
            matches!(
                obj.get("source").and_then(Value::as_str),
                Some("lody" | "github")
            ) && obj.get("path").is_some_and(Value::is_string)
                && obj.get("lineNumber").and_then(json_as_i64).is_some()
                && matches!(
                    obj.get("side").and_then(Value::as_str),
                    Some("additions" | "deletions")
                )
                && obj.get("commentBody").is_some_and(Value::is_string)
                && obj.get("authorName").is_some_and(Value::is_string)
        }
        "visual_annotation_reference" => {
            obj.get("source").and_then(Value::as_str) == Some("visual_annotation")
                && obj.get("commentId").is_some_and(Value::is_string)
                && obj.get("body").is_some_and(Value::is_string)
                && obj.get("anchor").is_some_and(Value::is_object)
        }
        _ => false,
    }
}

pub(crate) fn is_valid_scheduled_message_payload(payload: &Value) -> bool {
    let Some(obj) = payload.as_object() else {
        return false;
    };
    if !obj
        .keys()
        .all(|k| ALLOWED_MESSAGE_KEYS.contains(&k.as_str()))
    {
        return false;
    }
    let Some(blocks) = obj.get("inputBlocks").and_then(Value::as_array) else {
        return false;
    };
    if blocks.is_empty() {
        return false;
    }
    let mut image_count = 0usize;
    let mut file_count = 0usize;
    let mut has_content = false;
    for block in blocks {
        if !is_valid_input_block(block, &mut image_count, &mut file_count) {
            return false;
        }
        let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "text"
            || block
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
        {
            has_content = true;
        }
    }
    if !has_content || image_count > SESSION_IMAGE_MAX_COUNT || file_count > SESSION_FILE_MAX_COUNT
    {
        return false;
    }
    if let Some(mcp_val) = obj.get("mcpServerIds") {
        let Some(arr) = mcp_val.as_array() else {
            return false;
        };
        if arr.len() > 100
            || arr.iter().any(|entry| {
                entry
                    .as_str()
                    .map(str::trim)
                    .is_none_or(|s| s.is_empty() || s.len() > 128)
            })
        {
            return false;
        }
    }
    if let Some(prefix_val) = obj.get("rolePromptPrefix")
        && prefix_val.as_str().is_none_or(|s| s.len() > 32_768)
    {
        return false;
    }
    if let Some(role_id) = obj.get("agentRoleId")
        && !role_id.is_null()
        && non_empty_str(Some(role_id)).is_none()
    {
        return false;
    }
    if let Some(role_rev) = obj.get("agentRoleRevision")
        && json_as_u64(role_rev).is_none()
    {
        return false;
    }
    if let Some(snapshot) = obj.get("agentRoleSnapshot")
        && !snapshot.is_object()
    {
        return false;
    }
    true
}

pub(super) fn is_safe_destination(
    def_obj: &Map<String, Value>,
    parsed_dest: &ScheduleDestination,
) -> bool {
    match def_obj.get("destination") {
        None => matches!(parsed_dest, ScheduleDestination::NewSession),
        Some(Value::Object(obj)) => match obj.get("kind").and_then(Value::as_str) {
            Some("new_session") => {
                obj.len() == 1 && matches!(parsed_dest, ScheduleDestination::NewSession)
            }
            Some("own_session") => {
                obj.len() == 2
                    && obj.get("epoch").and_then(json_as_u64).is_some_and(|epoch| {
                        *parsed_dest == ScheduleDestination::OwnSession { epoch }
                    })
            }
            Some("existing_session") => {
                obj.len() == 2 && non_empty_str(obj.get("sessionId")).is_some_and(|sid| {
                    matches!(
                        parsed_dest,
                        ScheduleDestination::ExistingSession { session_id } if session_id.0 == sid
                    )
                })
            }
            _ => false,
        },
        _ => false,
    }
}

pub(super) fn is_safe_trigger_with_manual(
    val: Option<&Value>,
    is_valid_cron: impl FnOnce(&str) -> bool,
) -> bool {
    let Some(obj) = val.and_then(Value::as_object) else {
        return false;
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("manual") => obj.len() == 1,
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
                    .is_some_and(is_valid_cron)
                && trimmed_non_empty_str(obj.get("timeZone")).is_some_and(|tz| tz.len() <= 100)
        }
        _ => false,
    }
}

pub(super) fn is_safe_message_state(
    scheduled_message: Option<bool>,
    def_obj: &Map<String, Value>,
    doc_val: &Value,
    prompt_text: &str,
    message_payload: Option<&Value>,
    destination: &ScheduleDestination,
) -> bool {
    match message_payload {
        Some(payload) => {
            if scheduled_message != Some(true) {
                return false;
            }
            if def_obj.get("messageVersion").and_then(json_as_u64) != Some(1) {
                return false;
            }
            if def_obj
                .get("trigger")
                .and_then(|t| t.get("kind"))
                .and_then(Value::as_str)
                != Some("once")
                || !matches!(destination, ScheduleDestination::ExistingSession { .. })
                || def_obj.get("mcpServerIds").is_some()
                || def_obj
                    .get("agent")
                    .and_then(Value::as_object)
                    .is_some_and(schedule_agent_has_role)
                || def_obj.get("project").is_some()
            {
                return false;
            }
            if !is_valid_scheduled_message_payload(payload) {
                return false;
            }
            let Some(derived) = parse_ts_scheduled_message_prompt(payload) else {
                return false;
            };
            if derived != prompt_text {
                return false;
            }
            if !derived.trim().is_empty() && validate_schedule_prompt(&derived).is_err() {
                return false;
            }
            true
        }
        None => {
            scheduled_message.is_none()
                && !def_obj.contains_key("messageVersion")
                && !doc_val.get("message").is_some_and(|v| match v {
                    Value::Null => false,
                    Value::Object(map) => !map.values().all(Value::is_null),
                    _ => true,
                })
                && validate_schedule_prompt(prompt_text).is_ok()
        }
    }
}

impl EngineScheduleRepo {
    pub(super) fn request_run_impl(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        manual_run_id: &str,
    ) -> PortResult<()> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let manual_run_id = validate_schedule_identifier("requestId", manual_run_id)?;
        if !self.hub.is_ordinary_workspace(workspace_id) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        if self.is_tombstoned(workspace_id, &schedule_id)? {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        }

        let registry = schedule_registry_room(workspace_id);
        let Some((mut flock_tx_id, flock_val)) =
            self.flock_get_with_tx(workspace_id, &registry, &["schedule", &schedule_id])?
        else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        };
        let Some(row) = parse_ts_registry_row(&schedule_id, &flock_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary record is invalid",
            ));
        };
        if row.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Only the Schedule owner can trigger it",
            ));
        }

        let doc_room = schedule_doc_room(&schedule_id);
        let Some((_, doc_val)) = self.doc_read_with_tx(workspace_id, &doc_room)? else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule definition is still syncing and cannot be triggered yet",
            ));
        };
        let Some(doc) = parse_ts_schedule_doc(&schedule_id, &doc_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule definition document is incomplete or unsupported",
            ));
        };
        if doc.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Only the Schedule owner can trigger it",
            ));
        }
        if !ts_doc_matches_registry_row(&row, &doc) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary and definition are out of sync; wait for sync and retry",
            ));
        }

        verify_plaintext_ts_origin(&self.hub, workspace_id, author)?;
        let has_agent_role = doc
            .definition_obj
            .get("agent")
            .and_then(Value::as_object)
            .is_some_and(schedule_agent_has_role);
        let min_proto = if has_agent_role {
            5
        } else if doc.definition_obj.contains_key("mcpServerIds") {
            4
        } else if doc.message_payload.is_some() {
            3
        } else {
            2
        };
        self.verify_local_machine_target(workspace_id, author, &doc.machine_id, min_proto)?;

        let now_ms = self.now_pause_timestamp_ms(0);
        let request = json!({
            "scheduleId": schedule_id,
            "actorId": author.0,
            "manualRunId": manual_run_id,
            "activationId": doc.activation_id,
            "requestedAt": now_ms,
        });

        let check_idempotent = |existing: &Value| -> PortResult<()> {
            let mut existing_cmp = existing.clone();
            if let Some(obj) = existing_cmp.as_object_mut() {
                obj.insert("requestedAt".to_string(), json!(0));
            }
            let expected_cmp = json!({
                "scheduleId": schedule_id,
                "actorId": author.0,
                "manualRunId": manual_run_id,
                "activationId": doc.activation_id,
                "requestedAt": 0,
            });
            if !json_values_canonically_equal(&existing_cmp, &expected_cmp) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Idempotency key conflict",
                ));
            }
            Ok(())
        };

        if let Some((_, existing)) = self.flock_get_with_tx(
            workspace_id,
            &registry,
            &["manual", &schedule_id, &manual_run_id],
        )? {
            return check_idempotent(&existing);
        }

        let wire = value_to_wire(&request)?;
        for attempt in 0..3 {
            if self.is_tombstoned(workspace_id, &schedule_id)? {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    format!("schedule '{schedule_id}' not found"),
                ));
            }
            match self.hub.execute(ClientRequest::FlockBatch {
                namespace: workspace_id.0.clone(),
                room: registry.clone(),
                ops: vec![FlockOp::Put {
                    key: flock_key(&["manual", &schedule_id, &manual_run_id]),
                    value: wire.clone(),
                }],
                precondition: Some(WritePrecondition::Cas {
                    expected_room_tx_id: flock_tx_id,
                }),
                writer: None,
            }) {
                Ok(_) => return Ok(()),
                Err(err) if err.kind == PortErrorKind::Conflict && attempt < 2 => {
                    if let Some((_, existing)) = self.flock_get_with_tx(
                        workspace_id,
                        &registry,
                        &["manual", &schedule_id, &manual_run_id],
                    )? {
                        return check_idempotent(&existing);
                    }
                    let fresh_tx = match self.hub.engine().execute(ClientRequest::FlockGet {
                        namespace: workspace_id.0.clone(),
                        room: registry.clone(),
                        key: flock_key(&["manual", &schedule_id, &manual_run_id]),
                    }) {
                        Ok(RpcResult::FlockValue { room_tx_id, .. }) => room_tx_id,
                        Ok(_) => {
                            return Err(PortError::new(
                                PortErrorKind::Internal,
                                "unexpected rpc result for flock_get",
                            ));
                        }
                        Err(e) => return Err(map_v2_err(e)),
                    };
                    flock_tx_id = fresh_tx;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "schedule registry changed concurrently while queueing manual run; retry",
        ))
    }

    pub(super) fn list_ts_manual_run_requests_impl(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<TsManualRunRequest>> {
        let registry = schedule_registry_room(workspace_id);
        let rows = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["manual"])?;
        let mut out = Vec::new();
        for (key, val) in rows {
            if key.len() != 3 || key[0] != "manual" {
                continue;
            }
            let Some(obj) = val.as_object() else {
                continue;
            };
            let Some(schedule_id) = non_empty_str(obj.get("scheduleId")) else {
                continue;
            };
            let Some(manual_run_id) = non_empty_str(obj.get("manualRunId")) else {
                continue;
            };
            let Some(actor_id) = non_empty_str(obj.get("actorId")) else {
                continue;
            };
            let Some(activation_id) = non_empty_str(obj.get("activationId")) else {
                continue;
            };
            let Some(requested_at) = obj.get("requestedAt").and_then(json_as_i64) else {
                continue;
            };
            if key[1] != schedule_id
                || key[2] != manual_run_id
                || requested_at < 0
                || validate_schedule_identifier("scheduleId", schedule_id).is_err()
                || validate_schedule_identifier("manualRunId", manual_run_id).is_err()
                || validate_schedule_identifier("activationId", activation_id).is_err()
            {
                continue;
            }
            out.push(TsManualRunRequest {
                schedule_id: schedule_id.to_string(),
                actor_id: actor_id.to_string(),
                manual_run_id: manual_run_id.to_string(),
                activation_id: activation_id.to_string(),
                requested_at,
            });
        }
        Ok(out)
    }
}
