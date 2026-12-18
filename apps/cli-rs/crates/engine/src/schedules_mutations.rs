use crate::hub::{flock_key, map_v2_err, value_to_wire};
use crate::schedules::ts_schedule_validation::{
    is_valid_agent_role_snapshot, schedule_agent_has_role,
};
use crate::schedules::{
    EngineScheduleRepo, MAX_SCHEDULE_DATE_MS, ParsedTsScheduleDoc, TsScheduleRegistryRow,
    json_as_i64, json_as_u64, json_values_canonically_equal, non_empty_str, parse_ts_registry_row,
    parse_ts_schedule_doc, parse_ts_scheduled_message_prompt, schedule_doc_room,
    schedule_registry_room, trimmed_non_empty_str, ts_definition_fingerprint,
    ts_doc_matches_registry_row, verify_plaintext_ts_origin, write_canonical_json,
};
use crate::session_read::read_session_meta_fields_map;
use chrono::{DateTime, SecondsFormat, Utc};
use lody_ports::{
    ErrorCode, PortError, PortErrorKind, PortResult, ScheduleDestination, SessionId, UserId,
    WorkspaceId, validate_schedule_identifier, validate_schedule_prompt, validate_schedule_rule,
    validate_schedule_title,
};
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, PathSeg};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RoomKey, RpcResult};
use loro_repo_types::{FlockOp, WirePatch, WritePrecondition};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const SCHEDULE_RETRY_MAX_ATTEMPTS: i64 = 5;
const SCHEDULE_RETRY_MAX_AGE_MS: i64 = 86_400_000;

fn schedule_doc_root_containers() -> BTreeMap<String, DocRootContainerKind> {
    BTreeMap::from([
        ("definition".to_string(), DocRootContainerKind::Map),
        ("prompt".to_string(), DocRootContainerKind::Text),
        ("message".to_string(), DocRootContainerKind::Map),
        ("timeline".to_string(), DocRootContainerKind::List),
    ])
}

fn ensure_only_keys(obj: &Map<String, Value>, allowed: &[&str], context: &str) -> PortResult<()> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unexpected key '{key}' in {context}"),
            ));
        }
    }
    Ok(())
}

fn normalize_iso_instant(raw: &str, field: &str) -> PortResult<(String, i64)> {
    let dt = DateTime::parse_from_rfc3339(raw).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be a valid RFC-3339 timestamp with offset"),
        )
    })?;
    let utc = dt.with_timezone(&Utc);
    let ms = utc.timestamp_millis();
    if !(0..=MAX_SCHEDULE_DATE_MS).contains(&ms) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} timestamp out of range"),
        ));
    }
    Ok((utc.to_rfc3339_opts(SecondsFormat::Millis, true), ms))
}

fn is_sensitive_acp_config_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

fn is_warning_permission_value(val: &str) -> bool {
    matches!(
        val,
        "agent-full-access"
            | "danger-full-access"
            | "dontAsk"
            | "bypassPermissions"
            | "yolo"
            | "always-approve"
    )
}

fn schedule_uses_elevated_permissions(agent: &Map<String, Value>) -> bool {
    if agent
        .get("modeId")
        .and_then(Value::as_str)
        .is_some_and(is_warning_permission_value)
    {
        return true;
    }
    agent
        .get("configOptionValues")
        .and_then(Value::as_object)
        .is_some_and(|opts| {
            opts.values()
                .filter_map(Value::as_str)
                .any(is_warning_permission_value)
        })
}

fn normalize_mcp_server_ids(val: &Value, context: &str) -> PortResult<Vec<String>> {
    let arr = val.as_array().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} must be an array"),
        )
    })?;
    if arr.len() > 100 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{context} supports at most 100 servers"),
        ));
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for entry in arr {
        let s = entry.as_str().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("{context} entries must be strings"),
            )
        })?;
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("{context} entries must be 1..=128 characters"),
            ));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

fn schedule_own_session_id(schedule_id: &str, epoch: u64) -> PortResult<SessionId> {
    let payload = json!(["lody.schedule.v1", "own-session", schedule_id, epoch]);
    let mut canonical = String::new();
    write_canonical_json(&payload, &mut canonical)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut chars: Vec<char> = hex::encode(Sha256::digest(canonical.as_bytes()))[..32]
        .chars()
        .collect();
    chars[12] = '8';
    let nibble = u8::from_str_radix(&chars[16].to_string(), 16).unwrap_or(0);
    chars[16] = char::from_digit(u32::from((nibble & 3) | 8), 16).unwrap_or('8');
    let hex: String = chars.into_iter().collect();
    Ok(SessionId(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )))
}

#[derive(Default)]
struct ParsedProjectRef {
    value: Option<Value>,
    kind: Option<String>,
    key: Option<String>,
    local_project_id: Option<String>,
}

struct ParsedScheduleDraft {
    title: String,
    machine_id: String,
    trigger: Value,
    once_at_ms: Option<i64>,
    misfire_policy: Value,
    overlap_policy: String,
    agent: Map<String, Value>,
    agent_config_id: String,
    project: Option<Value>,
    project_kind: Option<String>,
    project_key: Option<String>,
    local_project_id: Option<String>,
    mcp_server_ids: Option<Vec<String>>,
    destination: Value,
    destination_kind: ScheduleDestination,
    retry_policy: Value,
    prompt: String,
    message_payload: Option<Value>,
    elevated_permissions: bool,
}

impl ParsedScheduleDraft {
    fn parse(draft: &Value) -> PortResult<Self> {
        let obj = draft.as_object().ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft must be a JSON object")
        })?;
        ensure_only_keys(
            obj,
            &[
                "title",
                "machineId",
                "trigger",
                "misfirePolicy",
                "overlapPolicy",
                "agent",
                "project",
                "mcpServerIds",
                "destination",
                "retryPolicy",
                "prompt",
                "message",
                "messageVersion",
            ],
            "draft",
        )?;

        let title_raw = obj.get("title").and_then(Value::as_str).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.title is required")
        })?;
        let title = validate_schedule_title(title_raw)?;

        let machine_id = non_empty_str(obj.get("machineId"))
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "draft.machineId is required")
            })?
            .to_string();

        let (trigger, trigger_kind, once_at_ms) = Self::parse_trigger(obj.get("trigger"))?;
        let misfire_policy = Self::parse_misfire_policy(obj.get("misfirePolicy"))?;
        let overlap_policy = match obj.get("overlapPolicy").and_then(Value::as_str) {
            Some("skip") => "skip".to_string(),
            Some("queue_one") => "queue_one".to_string(),
            _ => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "draft.overlapPolicy must be 'skip' or 'queue_one'",
                ));
            }
        };
        let (agent, agent_config_id) = Self::parse_agent(obj.get("agent"))?;
        let (destination, destination_kind) = Self::parse_destination(obj.get("destination"))?;
        let ParsedProjectRef {
            value: project,
            kind: project_kind,
            key: project_key,
            local_project_id,
        } = Self::parse_project(obj.get("project"), &destination_kind)?;
        let mcp_server_ids = match obj.get("mcpServerIds") {
            None => None,
            Some(v) => Some(normalize_mcp_server_ids(v, "draft.mcpServerIds")?),
        };
        let retry_policy = Self::parse_retry_policy(obj.get("retryPolicy"))?;

        let prompt = obj
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "draft.prompt is required"))?
            .to_string();
        if prompt.len() > 32_768 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Schedule prompt must be at most 32 KiB",
            ));
        }

        let message_payload = match obj.get("message") {
            None => {
                if obj.contains_key("messageVersion") {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "draft.messageVersion requires draft.message",
                    ));
                }
                validate_schedule_prompt(&prompt)?;
                None
            }
            Some(msg_val) => {
                if let Some(mv) = obj.get("messageVersion")
                    && mv.as_i64() != Some(1)
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "draft.messageVersion must be 1",
                    ));
                }
                if mcp_server_ids.is_some() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Scheduled messages store MCP selection in the message payload",
                    ));
                }
                if schedule_agent_has_role(&agent) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Scheduled messages store Agent Role selection in the message payload",
                    ));
                }
                if trigger_kind != "once"
                    || !matches!(
                        destination_kind,
                        ScheduleDestination::ExistingSession { .. }
                    )
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Scheduled messages require a one-time trigger and an existing chat",
                    ));
                }
                let normalized_msg = Self::parse_scheduled_message(msg_val)?;
                let derived_prompt = parse_ts_scheduled_message_prompt(&normalized_msg)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "Scheduled message must contain content",
                        )
                    })?;
                if prompt != derived_prompt {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Scheduled message text does not match its payload",
                    ));
                }
                if !derived_prompt.trim().is_empty() {
                    validate_schedule_prompt(&derived_prompt)?;
                }
                Some(normalized_msg)
            }
        };

        let elevated_permissions = schedule_uses_elevated_permissions(&agent);

        Ok(Self {
            title,
            machine_id,
            trigger,
            once_at_ms,
            misfire_policy,
            overlap_policy,
            agent,
            agent_config_id,
            project,
            project_kind,
            project_key,
            local_project_id,
            mcp_server_ids,
            destination,
            destination_kind,
            retry_policy,
            prompt,
            message_payload,
            elevated_permissions,
        })
    }

    fn parse_trigger(raw: Option<&Value>) -> PortResult<(Value, String, Option<i64>)> {
        let trigger_val = raw.ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.trigger is required")
        })?;
        validate_schedule_rule(trigger_val)?;
        let obj = trigger_val.as_object().ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.trigger must be object")
        })?;
        let kind = obj.get("kind").and_then(Value::as_str).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.trigger.kind required")
        })?;
        match kind {
            "manual" => {
                ensure_only_keys(obj, &["kind"], "trigger")?;
                Ok((json!({ "kind": "manual" }), "manual".to_string(), None))
            }
            "once" => {
                ensure_only_keys(obj, &["kind", "at"], "trigger")?;
                let at_raw = trimmed_non_empty_str(obj.get("at")).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "trigger.at is required")
                })?;
                let (at_iso, at_ms) = normalize_iso_instant(at_raw, "trigger.at")?;
                Ok((
                    json!({ "kind": "once", "at": at_iso }),
                    "once".to_string(),
                    Some(at_ms),
                ))
            }
            "interval" => {
                ensure_only_keys(obj, &["kind", "everyMs", "anchorAt"], "trigger")?;
                let every_ms = obj
                    .get("everyMs")
                    .and_then(json_as_i64)
                    .filter(|v| *v >= 60_000)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "trigger.everyMs must be >= 60000",
                        )
                    })?;
                let anchor_raw = trimmed_non_empty_str(obj.get("anchorAt")).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "trigger.anchorAt is required")
                })?;
                let (anchor_iso, _) = normalize_iso_instant(anchor_raw, "trigger.anchorAt")?;
                Ok((
                    json!({ "kind": "interval", "everyMs": every_ms, "anchorAt": anchor_iso }),
                    "interval".to_string(),
                    None,
                ))
            }
            "cron" => {
                ensure_only_keys(obj, &["kind", "expression", "timeZone"], "trigger")?;
                let expression = trimmed_non_empty_str(obj.get("expression"))
                    .filter(|s| s.len() <= 256)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "trigger.expression must be 1..=256 characters",
                        )
                    })?;
                let time_zone = non_empty_str(obj.get("timeZone"))
                    .filter(|s| s.len() <= 100)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "trigger.timeZone must be 1..=100 characters",
                        )
                    })?;
                Ok((
                    json!({ "kind": "cron", "expression": expression, "timeZone": time_zone }),
                    "cron".to_string(),
                    None,
                ))
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported trigger.kind",
            )),
        }
    }

    fn parse_misfire_policy(raw: Option<&Value>) -> PortResult<Value> {
        let obj = raw.and_then(Value::as_object).ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "draft.misfirePolicy is required",
            )
        })?;
        ensure_only_keys(obj, &["kind"], "misfirePolicy")?;
        match obj.get("kind").and_then(Value::as_str) {
            Some("skip") => Ok(json!({ "kind": "skip" })),
            Some("run_once") => Ok(json!({ "kind": "run_once" })),
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "misfirePolicy.kind must be 'skip' or 'run_once'",
            )),
        }
    }

    fn parse_retry_policy(raw: Option<&Value>) -> PortResult<Value> {
        let obj = raw.and_then(Value::as_object).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.retryPolicy is required")
        })?;
        ensure_only_keys(
            obj,
            &["dispatchMaxAttempts", "dispatchMaxAgeMs"],
            "retryPolicy",
        )?;
        let attempts = obj
            .get("dispatchMaxAttempts")
            .and_then(json_as_i64)
            .filter(|v| (1..=SCHEDULE_RETRY_MAX_ATTEMPTS).contains(v))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "retryPolicy.dispatchMaxAttempts must be 1..=5",
                )
            })?;
        let max_age_ms = obj
            .get("dispatchMaxAgeMs")
            .and_then(json_as_i64)
            .filter(|v| (1..=SCHEDULE_RETRY_MAX_AGE_MS).contains(v))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "retryPolicy.dispatchMaxAgeMs must be 1..=86400000",
                )
            })?;
        Ok(json!({
            "dispatchMaxAttempts": attempts,
            "dispatchMaxAgeMs": max_age_ms,
        }))
    }

    fn parse_destination(raw: Option<&Value>) -> PortResult<(Value, ScheduleDestination)> {
        let Some(val) = raw else {
            return Ok((
                json!({ "kind": "new_session" }),
                ScheduleDestination::NewSession,
            ));
        };
        let obj = val.as_object().ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "destination must be object")
        })?;
        match obj.get("kind").and_then(Value::as_str) {
            Some("new_session") => {
                ensure_only_keys(obj, &["kind"], "destination")?;
                Ok((
                    json!({ "kind": "new_session" }),
                    ScheduleDestination::NewSession,
                ))
            }
            Some("own_session") => {
                ensure_only_keys(obj, &["kind", "epoch"], "destination")?;
                let epoch = obj.get("epoch").and_then(json_as_u64).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "destination.epoch must be a non-negative integer",
                    )
                })?;
                Ok((
                    json!({ "kind": "own_session", "epoch": epoch }),
                    ScheduleDestination::OwnSession { epoch },
                ))
            }
            Some("existing_session") => {
                ensure_only_keys(obj, &["kind", "sessionId"], "destination")?;
                let sid = non_empty_str(obj.get("sessionId")).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "destination.sessionId is required",
                    )
                })?;
                Ok((
                    json!({ "kind": "existing_session", "sessionId": sid }),
                    ScheduleDestination::ExistingSession {
                        session_id: SessionId(sid.to_string()),
                    },
                ))
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported destination.kind",
            )),
        }
    }

    fn parse_agent(raw: Option<&Value>) -> PortResult<(Map<String, Value>, String)> {
        let obj = raw.and_then(Value::as_object).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "draft.agent is required")
        })?;
        ensure_only_keys(
            obj,
            &[
                "memory",
                "agentConfigId",
                "modeId",
                "modelId",
                "configOptionValues",
                "agentRoleId",
                "agentRoleRevision",
                "agentRoleSnapshot",
                "rolePromptPrefix",
            ],
            "agent",
        )?;
        let agent_config_id = non_empty_str(obj.get("agentConfigId"))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent.agentConfigId is required",
                )
            })?
            .to_string();
        let mut normalized = Map::new();
        normalized.insert(
            "agentConfigId".to_string(),
            Value::String(agent_config_id.clone()),
        );
        if let Some(mem_val) = obj.get("memory") {
            let mem_obj = mem_val.as_object().ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "agent.memory must be object")
            })?;
            ensure_only_keys(mem_obj, &["providerId", "memoryId"], "agent.memory")?;
            let provider_id = trimmed_non_empty_str(mem_obj.get("providerId"))
                .filter(|s| s.len() <= 100)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent.memory.providerId is invalid",
                    )
                })?;
            let memory_id = trimmed_non_empty_str(mem_obj.get("memoryId"))
                .filter(|s| s.len() <= 200)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent.memory.memoryId is invalid",
                    )
                })?;
            normalized.insert(
                "memory".to_string(),
                json!({ "providerId": provider_id, "memoryId": memory_id }),
            );
        }
        for key in ["modeId", "modelId"] {
            if let Some(val) = obj.get(key) {
                let s = val.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("agent.{key} must be a non-empty string"),
                    )
                })?;
                normalized.insert(key.to_string(), Value::String(s.to_string()));
            }
        }
        if let Some(opts_val) = obj.get("configOptionValues") {
            let opts = opts_val.as_object().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent.configOptionValues must be object",
                )
            })?;
            if opts.len() > 50 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Too many config options",
                ));
            }
            let mut norm_opts = Map::new();
            for (k, v) in opts {
                if k.is_empty() || k.len() > 100 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Config option id must be 1..=100 characters",
                    ));
                }
                if is_sensitive_acp_config_id(k) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Credentials belong in the Agent configuration",
                    ));
                }
                match v {
                    Value::Bool(b) => {
                        norm_opts.insert(k.clone(), Value::Bool(*b));
                    }
                    Value::String(s) if s.len() <= 1024 => {
                        norm_opts.insert(k.clone(), Value::String(s.clone()));
                    }
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Config option value must be a boolean or string <= 1024 chars",
                        ));
                    }
                }
            }
            normalized.insert("configOptionValues".to_string(), Value::Object(norm_opts));
        }
        if let Some(role_id_val) = obj.get("agentRoleId") {
            let role_id = trimmed_non_empty_str(Some(role_id_val))
                .filter(|s| s.len() <= 128)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent.agentRoleId must be a non-empty string <= 128 chars",
                    )
                })?;
            normalized.insert(
                "agentRoleId".to_string(),
                Value::String(role_id.to_string()),
            );
        } else if obj.contains_key("agentRoleRevision")
            || obj.contains_key("agentRoleSnapshot")
            || obj.contains_key("rolePromptPrefix")
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Agent Role metadata requires agentRoleId",
            ));
        }
        if let Some(rev_val) = obj.get("agentRoleRevision") {
            let rev = json_as_u64(rev_val).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent.agentRoleRevision must be a non-negative integer",
                )
            })?;
            normalized.insert("agentRoleRevision".to_string(), json!(rev));
        }
        if let Some(snap_val) = obj.get("agentRoleSnapshot") {
            if !is_valid_agent_role_snapshot(snap_val) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agent.agentRoleSnapshot is invalid",
                ));
            }
            normalized.insert("agentRoleSnapshot".to_string(), snap_val.clone());
        }
        if let Some(prefix_val) = obj.get("rolePromptPrefix") {
            let prefix = prefix_val
                .as_str()
                .filter(|s| s.len() <= 32_768)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "agent.rolePromptPrefix must be a string <= 32768 chars",
                    )
                })?;
            normalized.insert(
                "rolePromptPrefix".to_string(),
                Value::String(prefix.to_string()),
            );
        }
        Ok((normalized, agent_config_id))
    }

    fn parse_project(
        raw: Option<&Value>,
        destination: &ScheduleDestination,
    ) -> PortResult<ParsedProjectRef> {
        let Some(val) = raw else {
            return Ok(ParsedProjectRef::default());
        };
        if !matches!(destination, ScheduleDestination::NewSession) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "A schedule that sends into a chat has no project",
            ));
        }
        let obj = val
            .as_object()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "project must be object"))?;
        match obj.get("kind").and_then(Value::as_str) {
            Some("github") => {
                ensure_only_keys(obj, &["kind", "repoFullName", "branch"], "project")?;
                let repo = obj
                    .get("repoFullName")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "project.repoFullName is required",
                        )
                    })?;
                let branch = trimmed_non_empty_str(obj.get("branch")).ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "project.branch is required")
                })?;
                Ok(ParsedProjectRef {
                    value: Some(
                        json!({ "kind": "github", "repoFullName": repo, "branch": branch }),
                    ),
                    kind: Some("github".to_string()),
                    key: Some(repo.to_string()),
                    local_project_id: None,
                })
            }
            Some("local") => {
                ensure_only_keys(
                    obj,
                    &[
                        "kind",
                        "localProjectId",
                        "branch",
                        "githubRepoFullName",
                        "useWorktree",
                    ],
                    "project",
                )?;
                let lpid = non_empty_str(obj.get("localProjectId")).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "project.localProjectId is required",
                    )
                })?;
                let mut norm = Map::new();
                norm.insert("kind".to_string(), Value::String("local".to_string()));
                norm.insert(
                    "localProjectId".to_string(),
                    Value::String(lpid.to_string()),
                );
                for key in ["branch", "githubRepoFullName"] {
                    if let Some(v) = obj.get(key) {
                        let s = v
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                PortError::new(
                                    PortErrorKind::InvalidInput,
                                    format!("project.{key} must be non-empty string"),
                                )
                            })?;
                        norm.insert(key.to_string(), Value::String(s.to_string()));
                    }
                }
                if let Some(v) = obj.get("useWorktree") {
                    let b = v.as_bool().ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "project.useWorktree must be boolean",
                        )
                    })?;
                    norm.insert("useWorktree".to_string(), Value::Bool(b));
                }
                Ok(ParsedProjectRef {
                    value: Some(Value::Object(norm)),
                    kind: Some("local".to_string()),
                    key: Some(lpid.to_string()),
                    local_project_id: Some(lpid.to_string()),
                })
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported project.kind",
            )),
        }
    }

    fn parse_scheduled_message(raw: &Value) -> PortResult<Value> {
        let obj = raw
            .as_object()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "message must be object"))?;
        ensure_only_keys(
            obj,
            &[
                "inputBlocks",
                "mcpServerIds",
                "agentRoleId",
                "agentRoleRevision",
                "agentRoleSnapshot",
                "rolePromptPrefix",
            ],
            "message",
        )?;
        let mut out = obj.clone();
        if let Some(mcp_val) = obj.get("mcpServerIds") {
            let ids = normalize_mcp_server_ids(mcp_val, "message.mcpServerIds")?;
            out.insert("mcpServerIds".to_string(), json!(ids));
        }
        if let Some(prefix_val) = obj.get("rolePromptPrefix") {
            let prefix = prefix_val.as_str().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "message.rolePromptPrefix must be a string",
                )
            })?;
            if prefix.len() > 32_768 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "message.rolePromptPrefix exceeds 32768 characters",
                ));
            }
        }
        let result = Value::Object(out);
        if !crate::schedules::ts_schedule_messages::is_valid_scheduled_message_payload(&result) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Scheduled message payload is invalid",
            ));
        }
        Ok(result)
    }

    fn build_definition_map(
        &self,
        schedule_id: &str,
        owner_id: &UserId,
        enabled: bool,
        activation_id: &str,
        timestamps: (i64, i64, &str),
        now_ms: i64,
    ) -> Map<String, Value> {
        let (active_from, created_at, created_by) = timestamps;
        let mut def = Map::new();
        def.insert(
            "scheduleId".to_string(),
            Value::String(schedule_id.to_string()),
        );
        if self.message_payload.is_some() {
            def.insert("messageVersion".to_string(), json!(1));
        }
        def.insert("title".to_string(), Value::String(self.title.clone()));
        def.insert("ownerId".to_string(), Value::String(owner_id.0.clone()));
        def.insert(
            "machineId".to_string(),
            Value::String(self.machine_id.clone()),
        );
        def.insert("enabled".to_string(), Value::Bool(enabled));
        def.insert(
            "activationId".to_string(),
            Value::String(activation_id.to_string()),
        );
        def.insert("activeFrom".to_string(), json!(active_from));
        def.insert("trigger".to_string(), self.trigger.clone());
        def.insert("misfirePolicy".to_string(), self.misfire_policy.clone());
        def.insert(
            "overlapPolicy".to_string(),
            Value::String(self.overlap_policy.clone()),
        );
        def.insert("agent".to_string(), Value::Object(self.agent.clone()));
        if let Some(proj) = &self.project {
            def.insert("project".to_string(), proj.clone());
        }
        if let Some(mcp_ids) = &self.mcp_server_ids {
            def.insert("mcpServerIds".to_string(), json!(mcp_ids));
        }
        def.insert("destination".to_string(), self.destination.clone());
        def.insert("retryPolicy".to_string(), self.retry_policy.clone());
        def.insert("createdAt".to_string(), json!(created_at));
        def.insert("updatedAt".to_string(), json!(now_ms));
        def.insert(
            "createdBy".to_string(),
            Value::String(created_by.to_string()),
        );
        def
    }

    fn build_registry_row(
        &self,
        schedule_id: &str,
        owner_id: &UserId,
        enabled: bool,
        activation_id: &str,
        timestamps: (i64, i64, i64),
        definition_fingerprint: &str,
    ) -> Value {
        let (active_from, created_at, updated_at) = timestamps;
        let mut row = Map::new();
        row.insert(
            "scheduleId".to_string(),
            Value::String(schedule_id.to_string()),
        );
        row.insert("title".to_string(), Value::String(self.title.clone()));
        row.insert("ownerId".to_string(), Value::String(owner_id.0.clone()));
        row.insert(
            "machineId".to_string(),
            Value::String(self.machine_id.clone()),
        );
        row.insert("enabled".to_string(), Value::Bool(enabled));
        row.insert(
            "activationId".to_string(),
            Value::String(activation_id.to_string()),
        );
        row.insert("activeFrom".to_string(), json!(active_from));
        row.insert("trigger".to_string(), self.trigger.clone());
        row.insert("destination".to_string(), self.destination.clone());
        row.insert(
            "agentConfigId".to_string(),
            Value::String(self.agent_config_id.clone()),
        );
        let role_source = self
            .message_payload
            .as_ref()
            .and_then(Value::as_object)
            .unwrap_or(&self.agent);
        if let Some(role_id) = trimmed_non_empty_str(role_source.get("agentRoleId")) {
            row.insert(
                "agentRoleId".to_string(),
                Value::String(role_id.to_string()),
            );
        }
        if let Some(snapshot) = role_source
            .get("agentRoleSnapshot")
            .filter(|v| v.is_object())
        {
            row.insert("agentRoleSnapshot".to_string(), snapshot.clone());
        }
        if let Some(kind) = &self.project_kind {
            row.insert("projectKind".to_string(), Value::String(kind.clone()));
        }
        if let Some(key) = &self.project_key {
            row.insert("projectKey".to_string(), Value::String(key.clone()));
        }
        row.insert("createdAt".to_string(), json!(created_at));
        row.insert("updatedAt".to_string(), json!(updated_at));
        if self.message_payload.is_some() {
            row.insert("scheduledMessage".to_string(), Value::Bool(true));
        }
        row.insert(
            "elevatedPermissions".to_string(),
            Value::Bool(self.elevated_permissions),
        );
        row.insert(
            "definitionFingerprint".to_string(),
            Value::String(definition_fingerprint.to_string()),
        );
        Value::Object(row)
    }

    fn canonical_draft_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("title".to_string(), Value::String(self.title.clone()));
        obj.insert(
            "machineId".to_string(),
            Value::String(self.machine_id.clone()),
        );
        obj.insert("trigger".to_string(), self.trigger.clone());
        obj.insert("misfirePolicy".to_string(), self.misfire_policy.clone());
        obj.insert(
            "overlapPolicy".to_string(),
            Value::String(self.overlap_policy.clone()),
        );
        obj.insert("agent".to_string(), Value::Object(self.agent.clone()));
        if let Some(proj) = &self.project {
            obj.insert("project".to_string(), proj.clone());
        }
        if let Some(mcp_ids) = &self.mcp_server_ids {
            obj.insert("mcpServerIds".to_string(), json!(mcp_ids));
        }
        obj.insert("destination".to_string(), self.destination.clone());
        obj.insert("retryPolicy".to_string(), self.retry_policy.clone());
        obj.insert("prompt".to_string(), Value::String(self.prompt.clone()));
        if let Some(msg) = &self.message_payload {
            obj.insert("message".to_string(), msg.clone());
        }
        Value::Object(obj)
    }
}

fn previous_draft_from_doc(doc: &ParsedTsScheduleDoc) -> Value {
    let mut obj = Map::new();
    for key in [
        "title",
        "machineId",
        "trigger",
        "misfirePolicy",
        "overlapPolicy",
        "agent",
        "project",
        "mcpServerIds",
        "retryPolicy",
    ] {
        if let Some(v) = doc.definition_obj.get(key)
            && !v.is_null()
        {
            obj.insert(key.to_string(), v.clone());
        }
    }
    let destination = doc
        .definition_obj
        .get("destination")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!({ "kind": "new_session" }));
    obj.insert("destination".to_string(), destination);
    obj.insert("prompt".to_string(), Value::String(doc.prompt_text.clone()));
    if let Some(msg) = &doc.message_payload {
        obj.insert("message".to_string(), msg.clone());
    }
    Value::Object(obj)
}

fn build_post_edit_ts_doc_value(
    prior_doc_val: &Value,
    prior_doc: &ParsedTsScheduleDoc,
    def_map: &Map<String, Value>,
    prompt: &str,
    message_payload: Option<&Value>,
    activity: &Value,
) -> Value {
    let mut next_def = prior_doc.definition_obj.clone();
    for (k, v) in def_map {
        next_def.insert(k.clone(), v.clone());
    }
    for opt_key in ["project", "mcpServerIds", "messageVersion"] {
        if !def_map.contains_key(opt_key) {
            next_def.remove(opt_key);
        }
    }

    let mut next_doc = prior_doc_val.as_object().cloned().unwrap_or_default();
    next_doc.insert("definition".to_string(), Value::Object(next_def));
    next_doc.insert("prompt".to_string(), Value::String(prompt.to_string()));
    match message_payload {
        Some(payload) => {
            let mut msg_obj = next_doc
                .get("message")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            msg_obj.insert("payload".to_string(), payload.clone());
            next_doc.insert("message".to_string(), Value::Object(msg_obj));
        }
        None if prior_doc.message_payload.is_some() => {
            if let Some(msg_obj) = next_doc.get_mut("message").and_then(Value::as_object_mut) {
                msg_obj.remove("payload");
            }
        }
        None => {}
    }

    let mut timeline = next_doc
        .get("timeline")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    timeline.push(activity.clone());
    next_doc.insert("timeline".to_string(), Value::Array(timeline));
    Value::Object(next_doc)
}

fn build_resumed_row_value(
    flock_val: &Value,
    activation_id: &str,
    active_from: i64,
    updated_at: i64,
    definition_fingerprint: &str,
) -> PortResult<Value> {
    let mut next_row_obj = flock_val
        .as_object()
        .cloned()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "expected row object"))?;
    next_row_obj.insert("enabled".to_string(), Value::Bool(true));
    next_row_obj.insert(
        "activationId".to_string(),
        Value::String(activation_id.to_string()),
    );
    next_row_obj.insert("activeFrom".to_string(), json!(active_from));
    next_row_obj.insert("updatedAt".to_string(), json!(updated_at));
    next_row_obj.insert(
        "definitionFingerprint".to_string(),
        Value::String(definition_fingerprint.to_string()),
    );
    Ok(Value::Object(next_row_obj))
}

pub(super) fn is_incomplete_resume_doc_state(
    row: &TsScheduleRegistryRow,
    doc: &ParsedTsScheduleDoc,
) -> Option<i64> {
    let doc_updated_at = doc.updated_at?;
    let is_match = doc.enabled
        && !doc.activation_id.is_empty()
        && doc.timeline.last().is_some_and(|entry| {
            entry.id == doc.activation_id
                && entry.kind == "resumed"
                && entry.actor_id == doc.owner_id
                && entry.requester_session_id.is_none()
        })
        && !row.enabled
        && row.activation_id != doc.activation_id
        && row.owner_id == doc.owner_id
        && row.machine_id == doc.machine_id
        && row.agent_config_id == doc.adapter_id
        && row.destination == doc.destination
        && json_values_canonically_equal(&row.trigger, &doc.trigger)
        && row.scheduled_message.unwrap_or(false) == doc.message_payload.is_some()
        && row.title == doc.title
        && row.active_from < doc.active_from
        && row.updated_at.is_none_or(|r_upd| r_upd < doc_updated_at);
    is_match.then_some(doc_updated_at)
}

fn is_ts_subset_eligible(schedule_id: &str, row_val: &Value, doc_val: &Value) -> bool {
    parse_ts_registry_row(schedule_id, row_val)
        .zip(parse_ts_schedule_doc(schedule_id, doc_val))
        .is_some_and(|(parsed_row, parsed_doc)| {
            crate::schedules::ts_execution_eligible(&parsed_row, &parsed_doc, doc_val)
        })
}

fn is_valid_local_agent_entry(cfg: &Value, machine_id: &str, agent_config_id: &str) -> bool {
    non_empty_str(cfg.get("machineId")) == Some(machine_id)
        && cfg.get("needsReview").and_then(Value::as_bool) != Some(true)
        && cfg
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(|id| id == agent_config_id)
        && non_empty_str(cfg.get("cliType")).is_some()
}

fn ts_required_protocol_version(
    has_message: bool,
    has_mcp_servers: bool,
    has_agent_role: bool,
) -> i64 {
    if has_agent_role {
        5
    } else if has_mcp_servers {
        4
    } else if has_message {
        3
    } else {
        2
    }
}

impl EngineScheduleRepo {
    fn ensure_ordinary_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        if !self.hub.is_ordinary_workspace(workspace_id) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        Ok(())
    }

    fn is_cloud_machine_in_meta(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<bool> {
        let meta_room = RoomKey::meta();
        let machine_room_id = format!("machine-{machine_id}");
        if self
            .hub
            .flock_get_optional(
                workspace_id,
                &meta_room,
                &["m", &machine_room_id, "hostType"],
            )?
            .and_then(|v| v.as_str().map(|s| s == "cloud"))
            == Some(true)
        {
            return Ok(true);
        }
        Ok(self
            .hub
            .flock_get_optional(workspace_id, &meta_room, &["m", &machine_room_id])?
            .and_then(|v| {
                v.get("hostType")
                    .and_then(Value::as_str)
                    .map(|s| s == "cloud")
            })
            == Some(true))
    }

    pub(super) fn verify_local_machine_target(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        machine_id: &str,
        min_protocol: i64,
    ) -> PortResult<()> {
        let meta_room = RoomKey::meta();
        let machine_room_id = format!("machine-{machine_id}");
        let rows =
            self.hub
                .flock_scan_prefix(workspace_id, &meta_room, &["m", &machine_room_id])?;
        let mut fields = Map::new();
        for (key, val) in &rows {
            if key.len() == 2
                && let Some(obj) = val.as_object()
            {
                fields.extend(obj.clone());
            } else if key.len() >= 3 {
                fields.insert(key[2].clone(), val.clone());
            }
        }
        let is_cloud = fields.get("hostType").and_then(Value::as_str) == Some("cloud");
        if machine_id != self.hub.machine_id().0 && !is_cloud {
            return Err(PortError::with_code(
                ErrorCode::MachineIdMismatch,
                "SCHEDULE_MACHINE_MISMATCH",
            ));
        }
        if self
            .hub
            .flock_get_optional(workspace_id, &meta_room, &["e", &machine_room_id])?
            .and_then(|v| v.as_bool())
            == Some(false)
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Target machine is deleted",
            ));
        }
        if rows.is_empty() {
            return Ok(());
        }
        if fields.get("deletedAt").is_some_and(|v| !v.is_null()) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Target machine is deleted",
            ));
        }
        if is_cloud {
            if !workspace_id.0.is_empty() && author.0 == format!("svc_ws_{}", workspace_id.0) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedules must belong to a workspace member",
                ));
            }
            let caps = fields
                .get("protocolCapabilities")
                .and_then(Value::as_object);
            let managed_cloud_ver = caps
                .and_then(|c| c.get("managedCloudSchedules"))
                .and_then(json_as_i64)
                .unwrap_or(0);
            if managed_cloud_ver < 1 {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Update the target Cloud Machine to manage schedules",
                ));
            }
            match caps.and_then(|c| c.get("schedules")).and_then(json_as_i64) {
                Some(sched_ver) if sched_ver >= min_protocol.max(2) => return Ok(()),
                Some(_) => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Update the target machine CLI to manage schedules",
                    ));
                }
                None => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Update the target Cloud Machine to manage schedules",
                    ));
                }
            }
        }
        if let Some(owner) = non_empty_str(fields.get("ownerUserId"))
            && owner != author.0
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Schedules can run only on a machine owned by the creator",
            ));
        }
        if let Some(sched_ver) = fields
            .get("protocolCapabilities")
            .and_then(Value::as_object)
            .and_then(|caps| caps.get("schedules"))
            .and_then(json_as_i64)
            && sched_ver < min_protocol
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Update the target machine CLI to manage schedules",
            ));
        }
        Ok(())
    }

    fn verify_local_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        agent_config_id: &str,
    ) -> PortResult<()> {
        if machine_id == self.hub.machine_id().0 {
            match self.hub.owner_read(workspace_id, agent_config_id, false)? {
                Some(Some(cfg)) => {
                    if is_valid_local_agent_entry(&cfg, machine_id, agent_config_id) {
                        return Ok(());
                    }
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "Selected Agent is unavailable on the target machine",
                    ));
                }
                Some(None) => {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "Selected Agent is unavailable on the target machine",
                    ));
                }
                None => {}
            }
        }

        let machine_flock = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        if let Some(cfg) = self.hub.flock_get_optional(
            workspace_id,
            &machine_flock,
            &["agentConfig", agent_config_id],
        )? && is_valid_local_agent_entry(&cfg, machine_id, agent_config_id)
        {
            return Ok(());
        }

        let meta_room = RoomKey::meta();
        let doc_id = format!("agent-{agent_config_id}");
        if self
            .hub
            .flock_get_optional(workspace_id, &meta_room, &["e", &doc_id])?
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            let rows = self
                .hub
                .flock_scan_prefix(workspace_id, &meta_room, &["m", &doc_id])?;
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
            let cfg_val = Value::Object(fields);
            if is_valid_local_agent_entry(&cfg_val, machine_id, agent_config_id) {
                return Ok(());
            }
        }

        Err(PortError::new(
            PortErrorKind::NotFound,
            "Selected Agent is unavailable on the target machine",
        ))
    }

    fn verify_local_project(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: &str,
    ) -> PortResult<()> {
        let machine_flock = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        if self
            .hub
            .flock_get_optional(
                workspace_id,
                &machine_flock,
                &["localProject", local_project_id],
            )?
            .is_some()
        {
            return Ok(());
        }
        Err(PortError::new(
            PortErrorKind::NotFound,
            "Choose a Project on the target machine",
        ))
    }

    fn verify_destination_session(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        machine_id: &str,
        schedule_id: &str,
        draft: &ParsedScheduleDraft,
    ) -> PortResult<()> {
        let target_sid = match &draft.destination_kind {
            ScheduleDestination::NewSession => return Ok(()),
            ScheduleDestination::OwnSession { epoch } => {
                schedule_own_session_id(schedule_id, *epoch)?
            }
            ScheduleDestination::ExistingSession { session_id } => session_id.clone(),
        };
        let meta_room = RoomKey::meta();
        let session_room_id = format!("session-{}", target_sid.0);
        let explicitly_deleted = self
            .hub
            .flock_get_optional(workspace_id, &meta_room, &["e", &session_room_id])?
            .and_then(|v| v.as_bool())
            == Some(false);
        if explicitly_deleted {
            let msg = match draft.destination_kind {
                ScheduleDestination::ExistingSession { .. } => {
                    "Choose one of your own chats on the target machine, driven by the same Agent"
                }
                ScheduleDestination::OwnSession { .. } => {
                    "This schedule's chat uses a different Agent; start a new chat to change it"
                }
                ScheduleDestination::NewSession => unreachable!(),
            };
            return Err(PortError::new(PortErrorKind::InvalidInput, msg));
        }
        let fields = read_session_meta_fields_map(&self.hub, workspace_id, &target_sid.0)?;
        let Some(meta) = fields else {
            return match draft.destination_kind {
                ScheduleDestination::OwnSession { .. } => Ok(()),
                ScheduleDestination::ExistingSession { .. } => Err(PortError::new(
                    PortErrorKind::NotFound,
                    "Choose one of your own chats on the target machine, driven by the same Agent",
                )),
                ScheduleDestination::NewSession => Ok(()),
            };
        };
        let deleted = meta.get("deletedAt").is_some_and(|v| !v.is_null())
            || meta.get("deleted").and_then(Value::as_bool) == Some(true)
            || meta.get("isDeleted").and_then(Value::as_bool) == Some(true);
        let same_owner = non_empty_str(meta.get("userId")) == Some(author.0.as_str());
        let same_machine = non_empty_str(meta.get("machineId")) == Some(machine_id);
        let same_agent =
            non_empty_str(meta.get("agentConfigId")) == Some(draft.agent_config_id.as_str());
        if deleted || !same_owner || !same_machine || !same_agent {
            let msg = match draft.destination_kind {
                ScheduleDestination::ExistingSession { .. } => {
                    "Choose one of your own chats on the target machine, driven by the same Agent"
                }
                ScheduleDestination::OwnSession { .. } => {
                    "This schedule's chat uses a different Agent; start a new chat to change it"
                }
                ScheduleDestination::NewSession => unreachable!(),
            };
            return Err(PortError::new(PortErrorKind::InvalidInput, msg));
        }
        Ok(())
    }

    pub(super) fn preflight_draft_for_target(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        draft: &Value,
    ) -> PortResult<()> {
        drop(self.validate_draft_for_target(workspace_id, author, schedule_id, draft)?);
        Ok(())
    }

    fn validate_draft_for_target(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        draft: &Value,
    ) -> PortResult<ParsedScheduleDraft> {
        let parsed = ParsedScheduleDraft::parse(draft)?;
        let min_proto = ts_required_protocol_version(
            parsed.message_payload.is_some(),
            parsed.mcp_server_ids.is_some(),
            schedule_agent_has_role(&parsed.agent),
        );
        self.verify_local_machine_target(workspace_id, author, &parsed.machine_id, min_proto)?;
        self.verify_local_agent_config(workspace_id, &parsed.machine_id, &parsed.agent_config_id)?;
        if let Some(ref lpid) = parsed.local_project_id {
            self.verify_local_project(workspace_id, &parsed.machine_id, lpid)?;
        }
        self.verify_destination_session(
            workspace_id,
            author,
            &parsed.machine_id,
            schedule_id,
            &parsed,
        )?;
        Ok(parsed)
    }

    fn put_schedule_row_absent_cas(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        next_row: &Value,
    ) -> PortResult<()> {
        let registry = schedule_registry_room(workspace_id);
        self.hub
            .ensure_room(workspace_id, &registry, BTreeMap::new())?;
        let wire = value_to_wire(next_row)?;
        for attempt in 0..3 {
            if self.is_tombstoned(workspace_id, schedule_id)? {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Schedule was deleted",
                ));
            }
            let expected_room_tx_id = match self.hub.engine().execute(ClientRequest::FlockGet {
                namespace: workspace_id.0.clone(),
                room: registry.clone(),
                key: flock_key(&["schedule", schedule_id]),
            }) {
                Ok(RpcResult::FlockValue {
                    room_tx_id, found, ..
                }) => {
                    if found {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "Schedule id already exists",
                        ));
                    }
                    room_tx_id
                }
                Ok(_) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "unexpected rpc result for flock_get",
                    ));
                }
                Err(err) => return Err(map_v2_err(err)),
            };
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
                Err(err) if err.kind == PortErrorKind::Conflict && attempt < 2 => continue,
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "schedule registry changed concurrently while saving; retry",
        ))
    }

    pub(super) fn create_schedule_impl(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        draft: &Value,
    ) -> PortResult<()> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let request_id = validate_schedule_identifier("requestId", request_id)?;
        self.ensure_ordinary_workspace(workspace_id)?;
        let parsed = self.validate_draft_for_target(workspace_id, author, &schedule_id, draft)?;

        if self.is_tombstoned(workspace_id, &schedule_id)? {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Schedule was deleted",
            ));
        }

        let registry = schedule_registry_room(workspace_id);
        let existing_row =
            self.flock_get_with_tx(workspace_id, &registry, &["schedule", &schedule_id])?;
        let doc_room = schedule_doc_room(&schedule_id);
        let existing_doc = self.doc_read_with_tx(workspace_id, &doc_room)?;

        if let Some((_, ref doc_val)) = existing_doc {
            let Some(doc) = parse_ts_schedule_doc(&schedule_id, doc_val) else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Schedule id already exists",
                ));
            };
            let prior = doc.timeline.iter().find(|entry| entry.id == request_id);
            let is_valid_replay = prior.is_some_and(|p| {
                p.kind == "created"
                    && p.actor_id == author.0
                    && doc.owner_id == author.0
                    && json_values_canonically_equal(
                        &previous_draft_from_doc(&doc),
                        &parsed.canonical_draft_value(),
                    )
            });
            if !is_valid_replay {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    if prior.is_some() {
                        "Idempotency key conflict"
                    } else {
                        "Schedule id already exists"
                    },
                ));
            }
            if let Some((_, ref row_val)) = existing_row {
                let Some(row) = parse_ts_registry_row(&schedule_id, row_val) else {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "Schedule id already exists",
                    ));
                };
                if !ts_doc_matches_registry_row(&row, &doc) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "schedule summary and definition are out of sync; wait for sync and retry",
                    ));
                }
                return Ok(());
            }
            verify_plaintext_ts_origin(&self.hub, workspace_id, author)?;
            let created_at = doc
                .definition_obj
                .get("createdAt")
                .and_then(json_as_i64)
                .unwrap_or(doc.active_from);
            let updated_at = doc.updated_at.unwrap_or(doc.active_from);
            let next_row = parsed.build_registry_row(
                &schedule_id,
                author,
                doc.enabled,
                &doc.activation_id,
                (doc.active_from, created_at, updated_at),
                &doc.computed_fingerprint,
            );
            if !is_ts_subset_eligible(&schedule_id, &next_row, doc_val)
                || self.is_activation_import_fenced(
                    workspace_id,
                    &schedule_id,
                    &doc.activation_id,
                )?
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "creating or publishing TS schedules outside the supported local subset is unavailable until full local TS schedule execution is supported",
                ));
            }
            return self.put_schedule_row_absent_cas(workspace_id, &schedule_id, &next_row);
        }

        if existing_row.is_some() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Schedule id already exists",
            ));
        }

        verify_plaintext_ts_origin(&self.hub, workspace_id, author)?;
        let now_ms = self.now_pause_timestamp_ms(0);
        let active_from = if parsed.message_payload.is_some() {
            parsed.once_at_ms.unwrap_or(now_ms)
        } else {
            now_ms
        };
        let def_map = parsed.build_definition_map(
            &schedule_id,
            author,
            true,
            &request_id,
            (active_from, now_ms, &author.0),
            now_ms,
        );
        let fp =
            ts_definition_fingerprint(&def_map, &parsed.prompt, parsed.message_payload.as_ref())
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "failed to digest new schedule")
                })?;
        let next_row = parsed.build_registry_row(
            &schedule_id,
            author,
            true,
            &request_id,
            (active_from, now_ms, now_ms),
            &fp,
        );
        let activity = json!({
            "id": request_id,
            "kind": "created",
            "actorId": author.0,
            "createdAt": now_ms,
        });
        let mut synthesized_doc = json!({
            "definition": Value::Object(def_map.clone()),
            "prompt": parsed.prompt.clone(),
            "message": {},
            "timeline": [activity.clone()],
        });
        if let Some(ref payload) = parsed.message_payload {
            synthesized_doc["message"] = json!({ "payload": payload.clone() });
        }
        if !is_ts_subset_eligible(&schedule_id, &next_row, &synthesized_doc)
            || self.is_activation_import_fenced(workspace_id, &schedule_id, &request_id)?
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "creating TS schedules outside the supported local subset is unavailable until full local TS schedule execution is supported",
            ));
        }

        let roots = schedule_doc_root_containers();
        self.hub
            .ensure_room(workspace_id, &doc_room, roots.clone())?;
        let (initial_doc_tx, _) = self
            .doc_read_with_tx(workspace_id, &doc_room)?
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "doc room unreadable"))?;
        let mut ops = vec![
            JsonOp::Set {
                path: JsonPath::from(vec![PathSeg::Key("definition".to_string())]),
                value: value_to_wire(&Value::Object(def_map))?.0,
            },
            JsonOp::Set {
                path: JsonPath::from(vec![PathSeg::Key("prompt".to_string())]),
                value: value_to_wire(&Value::String(parsed.prompt))?.0,
            },
            JsonOp::ArrSplice {
                path: JsonPath::from(vec![PathSeg::Key("timeline".to_string())]),
                at: 0,
                del: 0,
                items: vec![value_to_wire(&activity)?.0],
            },
        ];
        if let Some(ref payload) = parsed.message_payload {
            ops.push(JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("message".to_string()),
                    PathSeg::Key("payload".to_string()),
                ]),
                value: value_to_wire(payload)?.0,
            });
        }
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(JsonPatch::from(ops)),
            writer: None,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: initial_doc_tx,
            }),
            root_containers: roots,
            doc_schema: None,
        })?);
        self.put_schedule_row_absent_cas(workspace_id, &schedule_id, &next_row)
    }

    pub(super) fn edit_schedule_impl(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
        draft: &Value,
    ) -> PortResult<()> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let request_id = validate_schedule_identifier("requestId", request_id)?;
        self.ensure_ordinary_workspace(workspace_id)?;
        let parsed = self.validate_draft_for_target(workspace_id, author, &schedule_id, draft)?;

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
        let Some(row) = parse_ts_registry_row(&schedule_id, &flock_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary record is invalid",
            ));
        };
        if row.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can change it",
            ));
        }

        let doc_room = schedule_doc_room(&schedule_id);
        let Some((doc_tx_id, doc_val)) = self.doc_read_with_tx(workspace_id, &doc_room)? else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule definition is still syncing and cannot be edited yet",
            ));
        };
        let Some(doc) = parse_ts_schedule_doc(&schedule_id, &doc_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule definition document is incomplete or unsupported for edit",
            ));
        };
        if doc.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can change it",
            ));
        }
        if doc.message_payload.is_some() && parsed.message_payload.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "A scheduled message cannot lose its payload",
            ));
        }
        if !ts_doc_matches_registry_row(&row, &doc) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary and definition are out of sync; wait for sync and retry",
            ));
        }

        if let Some(prior) = doc.timeline.iter().find(|entry| entry.id == request_id) {
            if prior.kind != "edited"
                || prior.actor_id != author.0
                || !json_values_canonically_equal(
                    &previous_draft_from_doc(&doc),
                    &parsed.canonical_draft_value(),
                )
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Idempotency key conflict",
                ));
            }
            return Ok(());
        }
        if doc.enabled
            && doc.machine_id != parsed.machine_id
            && !self.is_cloud_machine_in_meta(workspace_id, &doc.machine_id)?
            && !self.is_cloud_machine_in_meta(workspace_id, &parsed.machine_id)?
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "reassigning an enabled TS schedule to this machine is unavailable until local TS schedule execution is supported",
            ));
        }

        let created_at = doc
            .definition_obj
            .get("createdAt")
            .and_then(json_as_i64)
            .or(row.created_at)
            .unwrap_or(doc.active_from);
        let created_by = non_empty_str(doc.definition_obj.get("createdBy"))
            .unwrap_or(&doc.owner_id)
            .to_string();
        let now_ms = self.now_pause_timestamp_ms(
            doc.updated_at
                .or(row.updated_at)
                .unwrap_or(0)
                .max(doc.active_from)
                .max(created_at),
        );
        let active_from = if parsed.message_payload.is_some() {
            parsed.once_at_ms.unwrap_or(now_ms)
        } else {
            now_ms
        };
        // Preserve enabled state: editing a paused schedule must never auto-enable it.
        let preserved_enabled = doc.enabled;
        let def_map = parsed.build_definition_map(
            &schedule_id,
            author,
            preserved_enabled,
            &request_id,
            (active_from, created_at, &created_by),
            now_ms,
        );
        let new_fp =
            ts_definition_fingerprint(&def_map, &parsed.prompt, parsed.message_payload.as_ref())
                .ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "failed to digest edited schedule")
                })?;
        let next_row = parsed.build_registry_row(
            &schedule_id,
            author,
            preserved_enabled,
            &request_id,
            (active_from, created_at, now_ms),
            &new_fp,
        );
        let activity = json!({
            "id": request_id,
            "kind": "edited",
            "actorId": author.0,
            "createdAt": now_ms,
        });
        if preserved_enabled {
            let next_doc_val = build_post_edit_ts_doc_value(
                &doc_val,
                &doc,
                &def_map,
                &parsed.prompt,
                parsed.message_payload.as_ref(),
                &activity,
            );
            let still_executable = is_ts_subset_eligible(&schedule_id, &next_row, &next_doc_val);
            if !still_executable {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "editing an enabled TS schedule into a configuration this daemon cannot execute is unavailable until full local TS schedule execution is supported",
                ));
            }
        }

        let mut ops = Vec::new();
        for (k, v) in &def_map {
            ops.push(JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key(k.clone()),
                ]),
                value: value_to_wire(v)?.0,
            });
        }
        for opt_key in ["project", "mcpServerIds", "messageVersion"] {
            if !def_map.contains_key(opt_key) && doc.definition_obj.contains_key(opt_key) {
                ops.push(JsonOp::Unset {
                    path: JsonPath::from(vec![
                        PathSeg::Key("definition".to_string()),
                        PathSeg::Key(opt_key.to_string()),
                    ]),
                });
            }
        }
        ops.push(JsonOp::Set {
            path: JsonPath::from(vec![PathSeg::Key("prompt".to_string())]),
            value: value_to_wire(&Value::String(parsed.prompt.clone()))?.0,
        });
        match &parsed.message_payload {
            Some(payload) => ops.push(JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("message".to_string()),
                    PathSeg::Key("payload".to_string()),
                ]),
                value: value_to_wire(payload)?.0,
            }),
            None => {
                if doc.message_payload.is_some() {
                    ops.push(JsonOp::Unset {
                        path: JsonPath::from(vec![
                            PathSeg::Key("message".to_string()),
                            PathSeg::Key("payload".to_string()),
                        ]),
                    });
                }
            }
        }
        ops.push(JsonOp::ArrSplice {
            path: JsonPath::from(vec![PathSeg::Key("timeline".to_string())]),
            at: doc.timeline_len,
            del: 0,
            items: vec![value_to_wire(&activity)?.0],
        });

        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(JsonPatch::from(ops)),
            writer: None,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: doc_tx_id,
            }),
            root_containers: schedule_doc_root_containers(),
            doc_schema: None,
        })?);

        self.put_schedule_row_cas(
            workspace_id,
            &schedule_id,
            &flock_val,
            &next_row,
            flock_tx_id,
        )?;
        Ok(())
    }

    pub(super) fn prepare_incomplete_resume_row_value(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        row: &TsScheduleRegistryRow,
        doc: &ParsedTsScheduleDoc,
        flock_val: &Value,
        doc_val: &Value,
    ) -> PortResult<Option<Value>> {
        let Some(doc_updated_at) = is_incomplete_resume_doc_state(row, doc) else {
            return Ok(None);
        };
        let min_proto = ts_required_protocol_version(
            doc.message_payload.is_some(),
            doc.definition_obj.contains_key("mcpServerIds"),
            doc.definition_obj
                .get("agent")
                .and_then(Value::as_object)
                .is_some_and(schedule_agent_has_role),
        );
        self.verify_local_machine_target(workspace_id, author, &doc.machine_id, min_proto)?;
        verify_plaintext_ts_origin(&self.hub, workspace_id, author)?;
        self.verify_local_agent_config(workspace_id, &doc.machine_id, &doc.adapter_id)?;
        if self.is_activation_import_fenced(workspace_id, &row.schedule_id, &doc.activation_id)? {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule activation is import-fenced",
            ));
        }
        let next_row_val = build_resumed_row_value(
            flock_val,
            &doc.activation_id,
            doc.active_from,
            doc_updated_at,
            &doc.computed_fingerprint,
        )?;
        if !is_ts_subset_eligible(&row.schedule_id, &next_row_val, doc_val) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "resuming a TS schedule outside the supported local subset is unavailable until full local TS schedule execution is supported",
            ));
        }
        Ok(Some(next_row_val))
    }

    pub(super) fn resume_schedule_impl(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
        request_id: &str,
    ) -> PortResult<bool> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let request_id = validate_schedule_identifier("requestId", request_id)?;
        self.ensure_ordinary_workspace(workspace_id)?;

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

        let Some(row) = parse_ts_registry_row(&schedule_id, &flock_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule summary record is invalid",
            ));
        };
        if row.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can resume it",
            ));
        }
        let doc_room = schedule_doc_room(&schedule_id);
        let Some((doc_tx_id, doc_val)) = self.doc_read_with_tx(workspace_id, &doc_room)? else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule definition is still syncing and cannot be resumed yet",
            ));
        };
        let Some(doc) = parse_ts_schedule_doc(&schedule_id, &doc_val) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "schedule definition document is incomplete or unsupported for resume",
            ));
        };
        if doc.owner_id != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "only the Schedule owner can resume it",
            ));
        }

        let min_proto = ts_required_protocol_version(
            doc.message_payload.is_some(),
            doc.definition_obj.contains_key("mcpServerIds"),
            doc.definition_obj
                .get("agent")
                .and_then(Value::as_object)
                .is_some_and(schedule_agent_has_role),
        );
        self.verify_local_machine_target(workspace_id, author, &doc.machine_id, min_proto)?;

        if let Some(prior) = doc.timeline.iter().find(|entry| entry.id == request_id) {
            if prior.kind != "resumed"
                || prior.actor_id != author.0
                || prior.requester_session_id.is_some()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Idempotency key conflict",
                ));
            }
            if ts_doc_matches_registry_row(&row, &doc) {
                if !row.enabled {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "schedule was paused after this resume request",
                    ));
                }
                return Ok(false);
            }
            if doc.activation_id != request_id {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            }
            let Some(next_row_val) = self.prepare_incomplete_resume_row_value(
                workspace_id,
                author,
                &row,
                &doc,
                &flock_val,
                &doc_val,
            )?
            else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            };
            self.put_schedule_row_cas(
                workspace_id,
                &schedule_id,
                &flock_val,
                &next_row_val,
                flock_tx_id,
            )?;
            return Ok(true);
        }
        if !ts_doc_matches_registry_row(&row, &doc) {
            let Some(next_row_val) = self.prepare_incomplete_resume_row_value(
                workspace_id,
                author,
                &row,
                &doc,
                &flock_val,
                &doc_val,
            )?
            else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            };
            if self.is_activation_import_fenced(workspace_id, &schedule_id, &request_id)? {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "schedule activation is import-fenced",
                ));
            }
            self.put_schedule_row_cas(
                workspace_id,
                &schedule_id,
                &flock_val,
                &next_row_val,
                flock_tx_id,
            )?;
            return Ok(false);
        }
        if row.enabled {
            return Ok(false);
        }

        verify_plaintext_ts_origin(&self.hub, workspace_id, author)?;
        self.verify_local_agent_config(workspace_id, &doc.machine_id, &doc.adapter_id)?;
        if self.is_activation_import_fenced(workspace_id, &schedule_id, &request_id)? {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "schedule activation is import-fenced",
            ));
        }

        let created_at = doc
            .definition_obj
            .get("createdAt")
            .and_then(json_as_i64)
            .or(row.created_at)
            .unwrap_or(doc.active_from);
        let now_ms = self.now_pause_timestamp_ms(
            doc.updated_at
                .or(row.updated_at)
                .unwrap_or(0)
                .max(doc.active_from)
                .max(created_at),
        );
        let mut next_def = doc.definition_obj.clone();
        next_def.insert("enabled".to_string(), Value::Bool(true));
        next_def.insert(
            "activationId".to_string(),
            Value::String(request_id.clone()),
        );
        next_def.insert("activeFrom".to_string(), json!(now_ms));
        next_def.insert("updatedAt".to_string(), json!(now_ms));

        let new_fp =
            ts_definition_fingerprint(&next_def, &doc.prompt_text, doc.message_payload.as_ref())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "failed to digest resumed schedule definition",
                    )
                })?;

        let next_row_val =
            build_resumed_row_value(&flock_val, &request_id, now_ms, now_ms, &new_fp)?;

        let activity = json!({
            "id": request_id,
            "kind": "resumed",
            "actorId": author.0,
            "createdAt": now_ms,
        });
        let next_doc_val = build_post_edit_ts_doc_value(
            &doc_val,
            &doc,
            &next_def,
            &doc.prompt_text,
            doc.message_payload.as_ref(),
            &activity,
        );
        if !is_ts_subset_eligible(&schedule_id, &next_row_val, &next_doc_val) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "resuming a TS schedule outside the supported local subset is unavailable until full local TS schedule execution is supported",
            ));
        }

        let patch = JsonPatch::from(vec![
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("enabled".to_string()),
                ]),
                value: value_to_wire(&Value::Bool(true))?.0,
            },
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("activationId".to_string()),
                ]),
                value: value_to_wire(&Value::String(request_id))?.0,
            },
            JsonOp::Set {
                path: JsonPath::from(vec![
                    PathSeg::Key("definition".to_string()),
                    PathSeg::Key("activeFrom".to_string()),
                ]),
                value: value_to_wire(&json!(now_ms))?.0,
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
                items: vec![value_to_wire(&activity)?.0],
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
            root_containers: schedule_doc_root_containers(),
            doc_schema: None,
        })?);
        self.put_schedule_row_cas(
            workspace_id,
            &schedule_id,
            &flock_val,
            &next_row_val,
            flock_tx_id,
        )?;
        Ok(true)
    }

    pub(super) fn delete_schedule_impl(
        &self,
        workspace_id: &WorkspaceId,
        author: &UserId,
        schedule_id: &str,
    ) -> PortResult<()> {
        let schedule_id = validate_schedule_identifier("scheduleId", schedule_id)?;
        let registry = schedule_registry_room(workspace_id);

        if let Some((_, tomb_val)) =
            self.flock_get_with_tx(workspace_id, &registry, &["tombstone", &schedule_id])?
        {
            if non_empty_str(tomb_val.get("actorId")) != Some(author.0.as_str()) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Only the Schedule owner can delete it",
                ));
            }
            return Ok(());
        }

        let Some((mut flock_tx_id, flock_val)) =
            self.flock_get_with_tx(workspace_id, &registry, &["schedule", &schedule_id])?
        else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("schedule '{schedule_id}' not found"),
            ));
        };

        let min_floor = {
            let Some(row) = parse_ts_registry_row(&schedule_id, &flock_val) else {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary record is invalid",
                ));
            };
            if row.owner_id != author.0 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Only the Schedule owner can delete it",
                ));
            }
            let doc_room = schedule_doc_room(&schedule_id);
            let Some((_, doc_val)) = self.doc_read_with_tx(workspace_id, &doc_room)? else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "schedule definition is still syncing and cannot be deleted yet",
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
                    "Only the Schedule owner can delete it",
                ));
            }
            if !ts_doc_matches_registry_row(&row, &doc)
                && is_incomplete_resume_doc_state(&row, &doc).is_none()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "schedule summary and definition are out of sync; wait for sync and retry",
                ));
            }
            doc.updated_at
                .or(row.updated_at)
                .unwrap_or(0)
                .max(doc.active_from)
        };

        let now_ms = self.now_pause_timestamp_ms(min_floor);
        let tombstone = json!({
            "deletedAt": now_ms,
            "actorId": author.0,
        });
        let wire = value_to_wire(&tombstone)?;
        for attempt in 0..3 {
            match self.hub.execute(ClientRequest::FlockBatch {
                namespace: workspace_id.0.clone(),
                room: registry.clone(),
                ops: vec![FlockOp::Put {
                    key: flock_key(&["tombstone", &schedule_id]),
                    value: wire.clone(),
                }],
                precondition: Some(WritePrecondition::Cas {
                    expected_room_tx_id: flock_tx_id,
                }),
                writer: None,
            }) {
                Ok(_) => return Ok(()),
                Err(err) if err.kind == PortErrorKind::Conflict && attempt < 2 => {
                    if let Some((_, tomb_val)) = self.flock_get_with_tx(
                        workspace_id,
                        &registry,
                        &["tombstone", &schedule_id],
                    )? {
                        if non_empty_str(tomb_val.get("actorId")) != Some(author.0.as_str()) {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "Only the Schedule owner can delete it",
                            ));
                        }
                        return Ok(());
                    }
                    let Some((fresh_tx_id, fresh_val)) = self.flock_get_with_tx(
                        workspace_id,
                        &registry,
                        &["schedule", &schedule_id],
                    )?
                    else {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("schedule '{schedule_id}' not found"),
                        ));
                    };
                    if !json_values_canonically_equal(&fresh_val, &flock_val) {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "schedule changed concurrently while deleting; retry delete",
                        ));
                    }
                    flock_tx_id = fresh_tx_id;
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "schedule changed concurrently while deleting; retry delete",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hub::LoroEngineHub;
    use lody_ports::{MachineId, VirtualClock};
    use std::sync::Arc;

    #[test]
    fn create_persists_valid_ts_schedule_and_blocks_tombstone_resurrection() {
        use lody_ports::ScheduleRepoPort as _;

        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let mid = MachineId("m_mut_unit".to_string());
        let ws = WorkspaceId("lw_mut_unit".to_string());
        let owner = UserId("local:u_unit".to_string());
        std::fs::write(
            data_dir.join("local-identity.json"),
            json!({ "userId": owner.0 }).to_string(),
        )
        .unwrap();
        std::fs::write(
            data_dir.join("workspace-catalog.json"),
            json!({
                "identity": { "userId": owner.0 },
                "machine": { "machineId": mid.0 },
                "workspaces": [{
                    "workspaceId": ws.0,
                    "slug": "local",
                    "role": "owner",
                    "state": "active"
                }]
            })
            .to_string(),
        )
        .unwrap();
        let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
        let meta_room = RoomKey::meta();
        let m_doc = format!("machine-{}", mid.0);
        hub.flock_put(&ws, &meta_room, &["e", &m_doc], &json!(true))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", &m_doc, "ownerUserId"],
            &json!(owner.0),
        )
        .unwrap();
        let mf_room = RoomKey::flock(format!("{}:mf:{}", ws.0, mid.0));
        hub.flock_put(
            &ws,
            &mf_room,
            &["agentConfig", "agent_codex"],
            &json!({ "id": "agent_codex", "machineId": mid.0, "cliType": "codex" }),
        )
        .unwrap();
        let repo = EngineScheduleRepo::new(Arc::clone(&hub))
            .with_clock(Arc::new(VirtualClock::new(1_700_000_000_000)));
        let draft = json!({
            "title": "Local Interval Schedule",
            "machineId": mid.0,
            "trigger": {
                "kind": "interval",
                "everyMs": 60_000,
                "anchorAt": "2026-01-01T00:00:00.000Z"
            },
            "misfirePolicy": { "kind": "skip" },
            "overlapPolicy": "skip",
            "agent": { "agentConfigId": "agent_codex" },
            "mcpServerIds": [],
            "destination": { "kind": "new_session" },
            "retryPolicy": { "dispatchMaxAttempts": 1, "dispatchMaxAgeMs": 60_000 },
            "prompt": "Verified create shape"
        });
        repo.create_schedule(&ws, &owner, "s_future_1", "r_future_1", &draft)
            .unwrap();
        let rec = repo.get_schedule(&ws, "s_future_1").unwrap().unwrap();
        assert_eq!(rec.title, "Local Interval Schedule");
        assert_eq!(rec.prompt_text, "Verified create shape");
        assert_eq!(
            repo.list_ts_executable_schedules(&ws, 10, 0).unwrap().len(),
            1
        );

        // Tombstone prevents put_schedule_row_absent_cas from resurrecting deleted id.
        hub.flock_put(
            &ws,
            &schedule_registry_room(&ws),
            &["tombstone", "s_tomb_1"],
            &json!({ "deletedAt": 1_700_000_001_000_i64, "actorId": owner.0 }),
        )
        .unwrap();
        let err = repo
            .put_schedule_row_absent_cas(&ws, "s_tomb_1", &json!({ "scheduleId": "s_tomb_1" }))
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Conflict);
    }
}
