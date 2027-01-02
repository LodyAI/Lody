//! Bounded local schedule management for the experimental Desktop Next adapter.
//!
//! Uses `DaemonRuntime`'s typed `AppQuery` / `AppCommand` handlers and local
//! owner-checked schedule definition / versioned-edit wrappers under the
//! verified human owner (`LocalHost`, `invoking_session_id = None`).
//! `get` projects a lossless, secret-free, path-free `SafeScheduleDraft` from
//! the stored `schedule-<id>` definition (never fabricating a partial draft),
//! and `edit` validates replay-first idempotency plus `ScheduleEditExpectation`
//! before reusing the engine's `doc_tx_id`/`flock_tx_id` CAS writes.

use std::sync::Arc;

use lody_app::{AppCommand, AppQuery, AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::{Error, check_size};
use lody_ports::data_plane::{
    ScheduleDefinitionView, ScheduleEditExpectation, ScheduleListResult, ScheduleRecord,
    ScheduleSummary,
};
use lody_ports::{PortError, PortErrorKind, validate_schedule_identifier};
use lody_runtime::DaemonRuntime;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{Host, Owner, parse, wire};

const DEFAULT_LIST_LIMIT: usize = 20;
const MAX_LIST_LIMIT: u16 = 50;
const MAX_LIST_OFFSET: u32 = 100_000;
const MAX_FILTER_QUERY_BYTES: usize = 128;
const MAX_DRAFT_BYTES: u32 = 48 * 1024;
const MAX_RETRY_ATTEMPTS: i64 = 5;
const MAX_RETRY_AGE_MS: i64 = 86_400_000;
const MAX_PROMPT_BYTES: usize = 32 * 1024;

const ALLOWED_DRAFT_KEYS: &[&str] = &[
    "title",
    "machineId",
    "trigger",
    "misfirePolicy",
    "overlapPolicy",
    "retryPolicy",
    "agent",
    "project",
    "mcpServerIds",
    "destination",
    "prompt",
];

const KNOWN_DEFINITION_META_KEYS: &[&str] = &[
    "scheduleId",
    "messageVersion",
    "ownerId",
    "enabled",
    "activationId",
    "activeFrom",
    "createdAt",
    "createdBy",
    "updatedAt",
    "updatedBy",
    "protocolVersion",
];

const ALLOWED_AGENT_KEYS: &[&str] = &[
    "agentConfigId",
    "agentRole",
    "modeId",
    "modelId",
    "configOptionValues",
    "memory",
];

const SENSITIVE_KEY_MARKERS: &[&str] = &[
    "token",
    "secret",
    "password",
    "apikey",
    "api_key",
    "auth",
    "cookie",
    "credential",
    "privatekey",
    "private_key",
];

const RAW_PATH_KEYS: &[&str] = &[
    "path",
    "cwd",
    "repopath",
    "repo_path",
    "rootpath",
    "root_path",
    "sourcepath",
    "source_path",
];

/// Immutable version marker derived from the stored schedule definition and registry row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ScheduleVersion {
    pub content_revision: u64,
    pub activation_id: String,
    pub definition_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_content_activity_id: Option<String>,
}

impl ScheduleVersion {
    fn from_view(view: &ScheduleDefinitionView) -> Self {
        Self {
            content_revision: view.record.content_revision,
            activation_id: view.record.activation_id.clone(),
            definition_fingerprint: view.record.definition_fingerprint.clone(),
            last_content_activity_id: view.last_content_activity_id.clone(),
        }
    }

    fn to_expectation(&self) -> ScheduleEditExpectation {
        ScheduleEditExpectation {
            activation_id: self.activation_id.clone(),
            definition_fingerprint: self.definition_fingerprint.clone(),
            last_content_activity_id: self.last_content_activity_id.clone(),
        }
    }

    fn validate(&self) -> Result<(), Error> {
        if self.activation_id.trim().is_empty()
            || self.activation_id.len() > 128
            || self.definition_fingerprint.trim().is_empty()
            || self.definition_fingerprint.len() > 256
            || self
                .last_content_activity_id
                .as_deref()
                .is_some_and(|id| id.trim().is_empty() || id.len() > 128)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SafeScheduleMisfirePolicy {
    kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SafeScheduleRetryPolicy {
    dispatch_max_attempts: i64,
    dispatch_max_age_ms: i64,
}

/// Secret-free, path-free, lossless draft shape shared by `get` and `create`/`edit`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SafeScheduleDraft {
    title: String,
    machine_id: String,
    trigger: Value,
    misfire_policy: SafeScheduleMisfirePolicy,
    overlap_policy: String,
    retry_policy: SafeScheduleRetryPolicy,
    agent: Map<String, Value>,
    destination: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mcp_server_ids: Option<Vec<String>>,
    prompt: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum ScheduleRequest {
    List {
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        limit: Option<u16>,
        #[serde(default)]
        offset: Option<u32>,
    },
    Get {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
    },
    Create {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        draft: Value,
    },
    Edit {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "expectedVersion")]
        expected_version: ScheduleVersion,
        draft: Value,
    },
    Pause {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Resume {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Run {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    Delete {
        #[serde(rename = "scheduleId")]
        schedule_id: String,
    },
}

enum ValidatedOp {
    List {
        query: Option<String>,
        limit: usize,
        offset: usize,
    },
    Get {
        schedule_id: String,
    },
    Create {
        schedule_id: String,
        request_id: String,
        draft: Value,
    },
    Edit {
        schedule_id: String,
        request_id: String,
        expected_version: ScheduleVersion,
        draft: Value,
    },
    Pause {
        schedule_id: String,
        request_id: String,
    },
    Resume {
        schedule_id: String,
        request_id: String,
    },
    Run {
        schedule_id: String,
        request_id: String,
    },
    Delete {
        schedule_id: String,
    },
}

impl Host {
    /// Executes one owner-scoped local schedule operation (`nextSchedule`).
    pub(super) async fn schedule(&self, request: Value) -> Result<Value, Error> {
        let op = parse_and_validate(request, &self.owner)?;
        self.verify().await?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let response = execute_schedule_op(&runtime, &caller, &self.owner, op).await?;
        self.verify().await?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|current| !Arc::ptr_eq(&runtime, &current))
        {
            return Err(Error::Busy);
        }
        wire(response)
    }
}

fn parse_and_validate(request: Value, owner: &Owner) -> Result<ValidatedOp, Error> {
    let parsed: ScheduleRequest = parse(request)?;
    match parsed {
        ScheduleRequest::List {
            query,
            limit,
            offset,
        } => {
            let filter = match query {
                None => None,
                Some(raw) => {
                    if raw.len() > MAX_FILTER_QUERY_BYTES || raw.contains('\0') {
                        return Err(Error::InvalidRequest);
                    }
                    let trimmed = raw.trim();
                    (!trimmed.is_empty()).then(|| trimmed.to_owned())
                }
            };
            let page_limit = match limit {
                None => DEFAULT_LIST_LIMIT,
                Some(n) if (1..=MAX_LIST_LIMIT).contains(&n) => usize::from(n),
                Some(_) => return Err(Error::InvalidRequest),
            };
            let page_offset = match offset {
                None => 0,
                Some(n) if n <= MAX_LIST_OFFSET => n as usize,
                Some(_) => return Err(Error::InvalidRequest),
            };
            Ok(ValidatedOp::List {
                query: filter,
                limit: page_limit,
                offset: page_offset,
            })
        }
        ScheduleRequest::Get { schedule_id } => Ok(ValidatedOp::Get {
            schedule_id: valid_id("scheduleId", &schedule_id)?,
        }),
        ScheduleRequest::Create {
            schedule_id,
            request_id,
            draft,
        } => {
            let schedule_id = valid_id("scheduleId", &schedule_id)?;
            let request_id = valid_id("requestId", &request_id)?;
            let safe = validate_draft_envelope(&draft, owner)?;
            let draft_val = serde_json::to_value(safe).map_err(|_| Error::InvalidRequest)?;
            Ok(ValidatedOp::Create {
                schedule_id,
                request_id,
                draft: draft_val,
            })
        }
        ScheduleRequest::Edit {
            schedule_id,
            request_id,
            expected_version,
            draft,
        } => {
            let schedule_id = valid_id("scheduleId", &schedule_id)?;
            let request_id = valid_id("requestId", &request_id)?;
            expected_version.validate()?;
            let safe = validate_draft_envelope(&draft, owner)?;
            let draft_val = serde_json::to_value(safe).map_err(|_| Error::InvalidRequest)?;
            Ok(ValidatedOp::Edit {
                schedule_id,
                request_id,
                expected_version,
                draft: draft_val,
            })
        }
        ScheduleRequest::Pause {
            schedule_id,
            request_id,
        } => Ok(ValidatedOp::Pause {
            schedule_id: valid_id("scheduleId", &schedule_id)?,
            request_id: valid_id("requestId", &request_id)?,
        }),
        ScheduleRequest::Resume {
            schedule_id,
            request_id,
        } => Ok(ValidatedOp::Resume {
            schedule_id: valid_id("scheduleId", &schedule_id)?,
            request_id: valid_id("requestId", &request_id)?,
        }),
        ScheduleRequest::Run {
            schedule_id,
            request_id,
        } => Ok(ValidatedOp::Run {
            schedule_id: valid_id("scheduleId", &schedule_id)?,
            request_id: valid_id("requestId", &request_id)?,
        }),
        ScheduleRequest::Delete { schedule_id } => Ok(ValidatedOp::Delete {
            schedule_id: valid_id("scheduleId", &schedule_id)?,
        }),
    }
}

fn valid_id(label: &str, raw: &str) -> Result<String, Error> {
    validate_schedule_identifier(label, raw).map_err(|_| Error::InvalidRequest)
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_KEY_MARKERS.iter().any(|m| lower.contains(m))
}

fn contains_raw_path_key(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            let lower = k.to_ascii_lowercase();
            RAW_PATH_KEYS.contains(&lower.as_str()) || contains_raw_path_key(v)
        }),
        Value::Array(items) => items.iter().any(contains_raw_path_key),
        _ => false,
    }
}

fn parse_safe_draft(
    raw: &Value,
    expected_machine: &str,
) -> Result<SafeScheduleDraft, &'static str> {
    let obj = raw.as_object().ok_or("invalidDefinition")?;
    for key in obj.keys() {
        if !ALLOWED_DRAFT_KEYS.contains(&key.as_str()) {
            return Err("unsupportedHiddenFields");
        }
    }
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 200)
        .ok_or("invalidDefinition")?
        .to_owned();
    let machine_id = obj
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("invalidDefinition")?
        .to_owned();
    if machine_id != expected_machine {
        return Err("foreignMachine");
    }
    let trigger = obj
        .get("trigger")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or("invalidDefinition")?;
    let misfire_kind = obj
        .get("misfirePolicy")
        .and_then(Value::as_object)
        .filter(|m| m.len() == 1)
        .and_then(|m| m.get("kind"))
        .and_then(Value::as_str)
        .filter(|k| matches!(*k, "skip" | "run_once"))
        .ok_or("invalidDefinition")?
        .to_owned();
    let overlap_policy = obj
        .get("overlapPolicy")
        .and_then(Value::as_str)
        .filter(|k| matches!(*k, "skip" | "queue_one"))
        .ok_or("invalidDefinition")?
        .to_owned();
    let retry_obj = obj
        .get("retryPolicy")
        .and_then(Value::as_object)
        .filter(|m| m.len() == 2)
        .ok_or("invalidDefinition")?;
    let dispatch_max_attempts = retry_obj
        .get("dispatchMaxAttempts")
        .and_then(Value::as_i64)
        .filter(|n| (1..=MAX_RETRY_ATTEMPTS).contains(n))
        .ok_or("invalidDefinition")?;
    let dispatch_max_age_ms = retry_obj
        .get("dispatchMaxAgeMs")
        .and_then(Value::as_i64)
        .filter(|n| (1..=MAX_RETRY_AGE_MS).contains(n))
        .ok_or("invalidDefinition")?;

    let agent_obj = obj
        .get("agent")
        .and_then(Value::as_object)
        .ok_or("invalidDefinition")?;
    for key in agent_obj.keys() {
        if !ALLOWED_AGENT_KEYS.contains(&key.as_str()) {
            return Err("unsupportedHiddenFields");
        }
    }
    let agent_id = agent_obj
        .get("agentConfigId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("invalidDefinition")?;
    if let Some(opts) = agent_obj.get("configOptionValues") {
        let map = opts.as_object().ok_or("invalidDefinition")?;
        for (k, v) in map {
            if is_sensitive_key(k) {
                return Err("sensitiveFieldsPresent");
            }
            let valid_val =
                matches!(v, Value::Bool(_)) || matches!(v, Value::String(s) if s.len() <= 1024);
            if !valid_val {
                return Err("invalidDefinition");
            }
        }
    }
    if let Some(mem) = agent_obj.get("memory")
        && contains_raw_path_key(mem)
    {
        return Err("sensitiveFieldsPresent");
    }
    let mut safe_agent = agent_obj.clone();
    safe_agent.insert(
        "agentConfigId".to_owned(),
        Value::String(agent_id.to_owned()),
    );

    let destination = match obj.get("destination") {
        None | Some(Value::Null) => json!({ "kind": "new_session" }),
        Some(v) if v.is_object() => v.clone(),
        _ => return Err("invalidDefinition"),
    };

    let project = match obj.get("project") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let p = val.as_object().ok_or("invalidDefinition")?;
            if contains_raw_path_key(val) {
                return Err("sensitiveFieldsPresent");
            }
            match p.get("kind").and_then(Value::as_str) {
                Some("local")
                    if p.len() == 2
                        && p.get("localProjectId")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty()) =>
                {
                    Some(val.clone())
                }
                Some("github")
                    if p.get("repoFullName")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                        && p.keys()
                            .all(|k| matches!(k.as_str(), "kind" | "repoFullName" | "branch")) =>
                {
                    Some(val.clone())
                }
                _ => return Err("unsupportedHiddenFields"),
            }
        }
    };

    let mcp_server_ids = match obj.get("mcpServerIds") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let arr = val.as_array().ok_or("invalidDefinition")?;
            let mut ids = Vec::with_capacity(arr.len());
            for entry in arr {
                let s = entry
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .ok_or("invalidDefinition")?;
                ids.push(s.to_owned());
            }
            Some(ids)
        }
    };

    let prompt = obj
        .get("prompt")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.len() <= MAX_PROMPT_BYTES)
        .ok_or("invalidDefinition")?
        .to_owned();

    Ok(SafeScheduleDraft {
        title,
        machine_id,
        trigger,
        misfire_policy: SafeScheduleMisfirePolicy { kind: misfire_kind },
        overlap_policy,
        retry_policy: SafeScheduleRetryPolicy {
            dispatch_max_attempts,
            dispatch_max_age_ms,
        },
        agent: safe_agent,
        destination,
        project,
        mcp_server_ids,
        prompt,
    })
}

fn validate_draft_envelope(draft: &Value, owner: &Owner) -> Result<SafeScheduleDraft, Error> {
    check_size(draft, MAX_DRAFT_BYTES)?;
    match parse_safe_draft(draft, &owner.machine.0) {
        Ok(safe) => Ok(safe),
        Err("foreignMachine") => Err(Error::Unauthorized),
        Err(_) => Err(Error::InvalidRequest),
    }
}

/// Projects a full schedule definition into a safe, lossless `SafeScheduleDraft`.
/// Rejects definitions containing `message` payloads, unknown hidden keys,
/// sensitive option keys, or raw filesystem paths rather than dropping fields.
fn project_safe_editable_draft(
    record: &ScheduleRecord,
    full_def: Option<(&Value, bool)>,
) -> (bool, Option<&'static str>, Option<SafeScheduleDraft>) {
    let Some((definition, has_message)) = full_def else {
        return (false, Some("fullDefinitionUnavailable"), None);
    };
    if has_message {
        return (false, Some("messageScheduleReadOnly"), None);
    }
    let Some(def_obj) = definition.as_object() else {
        return (false, Some("invalidDefinition"), None);
    };
    if def_obj.keys().any(|k| {
        !ALLOWED_DRAFT_KEYS.contains(&k.as_str())
            && !KNOWN_DEFINITION_META_KEYS.contains(&k.as_str())
    }) {
        return (false, Some("unsupportedHiddenFields"), None);
    }
    let mut candidate = Map::new();
    for key in ALLOWED_DRAFT_KEYS {
        if *key == "prompt" {
            candidate.insert(
                "prompt".to_owned(),
                Value::String(record.prompt_text.clone()),
            );
        } else if let Some(val) = def_obj.get(*key).filter(|v| !v.is_null()) {
            candidate.insert((*key).to_owned(), val.clone());
        }
    }
    match parse_safe_draft(&Value::Object(candidate), &record.machine_id.0) {
        Ok(draft) => (true, None, Some(draft)),
        Err(reason) => (false, Some(reason), None),
    }
}

fn map_schedule_read_error(err: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Read, port_op,
    };
    port_op("schedule.read", Read, StaleOnNotFound, err)
}
fn map_schedule_write_error(err: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Write, port_op,
    };
    port_op("schedule.write", Write, StaleOnNotFound, err)
}

fn filter_owned_page(
    result: ScheduleListResult,
    owner: &Owner,
) -> (Vec<ScheduleSummary>, usize, Option<usize>) {
    let raw_count = result.schedules.len();
    let owned: Vec<ScheduleSummary> = result
        .schedules
        .into_iter()
        .filter(|summary| summary.owner_id == owner.user && summary.machine_id.0 == owner.machine.0)
        .collect();
    let dropped = raw_count.saturating_sub(owned.len());
    let matched = result.matched.saturating_sub(dropped);
    (owned, matched, result.next_offset)
}

fn ensure_owned_record(record: &ScheduleRecord, owner: &Owner) -> Result<(), Error> {
    if record.workspace_id.0 != owner.ws.0
        || record.author_user_id != owner.user
        || record.machine_id.0 != owner.machine.0
    {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

async fn load_owned_schedule(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    owner: &Owner,
    schedule_id: &str,
) -> Result<Option<ScheduleRecord>, Error> {
    let response = runtime
        .query_async(
            caller,
            AppQuery::GetSchedule {
                workspace_id: owner.ws.clone(),
                invoking_session_id: None,
                schedule_id: schedule_id.to_owned(),
            },
        )
        .await
        .map_err(map_schedule_read_error)?;
    let AppResponse::ScheduleRead { schedule } = response else {
        return Err(Error::Unconfirmed);
    };
    if let Some(ref record) = schedule {
        ensure_owned_record(record, owner)?;
    }
    Ok(schedule)
}

async fn load_owned_definition(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    owner: &Owner,
    schedule_id: &str,
) -> Result<Option<ScheduleDefinitionView>, Error> {
    let view = runtime
        .get_local_schedule_definition(caller, owner.ws.clone(), schedule_id.to_owned())
        .await
        .map_err(map_schedule_read_error)?;
    if let Some(ref inner) = view {
        ensure_owned_record(&inner.record, owner)?;
    }
    Ok(view)
}

async fn execute_schedule_op(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    owner: &Owner,
    op: ValidatedOp,
) -> Result<Value, Error> {
    match op {
        ValidatedOp::List {
            query,
            limit,
            offset,
        } => {
            let response = runtime
                .query_async(
                    caller,
                    AppQuery::ListSchedules {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        filter_query: query,
                        limit,
                        offset,
                    },
                )
                .await
                .map_err(map_schedule_read_error)?;
            let AppResponse::SchedulesListed { result } = response else {
                return Err(Error::Unconfirmed);
            };
            let (items, matched, next_offset) = filter_owned_page(result, owner);
            let mut body = json!({
                "op": "list",
                "items": items,
                "matched": matched,
            });
            if let Some(next) = next_offset
                && let Some(obj) = body.as_object_mut()
            {
                obj.insert("nextOffset".to_owned(), json!(next));
            }
            Ok(body)
        }
        ValidatedOp::Get { schedule_id } => {
            let view = load_owned_definition(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let version = ScheduleVersion::from_view(&view);
            let (editable, reason, draft) = project_safe_editable_draft(
                &view.record,
                Some((&view.definition, view.has_message)),
            );
            let mut body = json!({
                "op": "get",
                "schedule": view.record,
                "version": version,
                "editable": editable,
            });
            if let Some(obj) = body.as_object_mut() {
                if let Some(r) = reason {
                    obj.insert("editUnavailableReason".to_owned(), json!(r));
                }
                if let Some(d) = draft {
                    obj.insert(
                        "draft".to_owned(),
                        serde_json::to_value(d).map_err(|_| Error::Unconfirmed)?,
                    );
                }
            }
            Ok(body)
        }
        ValidatedOp::Create {
            schedule_id,
            request_id,
            draft,
        } => {
            drop(load_owned_schedule(runtime, caller, owner, &schedule_id).await?);
            let response = runtime
                .execute_async(
                    caller,
                    AppCommand::CreateSchedule {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        schedule_id: schedule_id.clone(),
                        request_id: request_id.clone(),
                        draft,
                    },
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                AppResponse::ScheduleMutated { schedule_id: saved } => Ok(json!({
                    "op": "create",
                    "scheduleId": saved,
                    "requestId": request_id,
                    "status": "saved",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
        ValidatedOp::Edit {
            schedule_id,
            request_id,
            expected_version,
            draft,
        } => {
            let view = load_owned_definition(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let (editable, _, _) = project_safe_editable_draft(
                &view.record,
                Some((&view.definition, view.has_message)),
            );
            if !editable {
                return Err(Error::Unsupported);
            }
            // Delegate replay-first idempotency, immutable version check, and
            // CAS writes to the engine inside `edit_schedule_impl`.
            let response = runtime
                .edit_local_schedule_expected(
                    caller,
                    owner.ws.clone(),
                    schedule_id,
                    request_id.clone(),
                    draft,
                    expected_version.to_expectation(),
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                AppResponse::ScheduleMutated { schedule_id: saved } => Ok(json!({
                    "op": "edit",
                    "scheduleId": saved,
                    "requestId": request_id,
                    "status": "saved",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
        ValidatedOp::Pause {
            schedule_id,
            request_id,
        } => {
            load_owned_schedule(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let response = runtime
                .execute_async(
                    caller,
                    AppCommand::PauseSchedule {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        schedule_id: schedule_id.clone(),
                        request_id: request_id.clone(),
                    },
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                AppResponse::SchedulePaused {
                    schedule_id: paused_id,
                    changed,
                } => Ok(json!({
                    "op": "pause",
                    "scheduleId": paused_id,
                    "requestId": request_id,
                    "changed": changed,
                    "status": "paused",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
        ValidatedOp::Resume {
            schedule_id,
            request_id,
        } => {
            load_owned_schedule(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let response = runtime
                .execute_async(
                    caller,
                    AppCommand::ResumeSchedule {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        schedule_id: schedule_id.clone(),
                        request_id: request_id.clone(),
                    },
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                AppResponse::ScheduleMutated {
                    schedule_id: resumed_id,
                } => Ok(json!({
                    "op": "resume",
                    "scheduleId": resumed_id,
                    "requestId": request_id,
                    "status": "resumed",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
        ValidatedOp::Run {
            schedule_id,
            request_id,
        } => {
            load_owned_schedule(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let response = runtime
                .execute_async(
                    caller,
                    AppCommand::RunSchedule {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        schedule_id: schedule_id.clone(),
                        request_id: request_id.clone(),
                    },
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                // `RunSchedule` only persists the manual-run intent in `:sr`; it
                // never proves the scheduled Turn has started or completed.
                AppResponse::ScheduleMutated {
                    schedule_id: run_id,
                } => Ok(json!({
                    "op": "run",
                    "scheduleId": run_id,
                    "requestId": request_id,
                    "status": "requested",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
        ValidatedOp::Delete { schedule_id } => {
            load_owned_schedule(runtime, caller, owner, &schedule_id)
                .await?
                .ok_or(Error::Stale)?;
            let response = runtime
                .execute_async(
                    caller,
                    AppCommand::DeleteSchedule {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        schedule_id: schedule_id.clone(),
                    },
                )
                .await
                .map_err(map_schedule_write_error)?;
            match response {
                AppResponse::ScheduleMutated {
                    schedule_id: deleted_id,
                } => Ok(json!({
                    "op": "delete",
                    "scheduleId": deleted_id,
                    "status": "deleted",
                })),
                _ => Err(Error::Unconfirmed),
            }
        }
    }
}

#[cfg(test)]
#[path = "schedule_tests.rs"]
mod tests;
