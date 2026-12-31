#![forbid(unsafe_code)]

//! Validation and planning for canonical §3.5 workspace mutation commands.

use super::{
    CommandContext, CommandMeta, CommandPlan, MAX_MANAGE_BATCH_CHUNK, WorkspaceDomain,
};
use lody_app_protocol::next::{Error as NextError, MachineId, SessionId, WorkspaceId};
use lody_app_protocol::workspace_commands::{
    AgentDeleteParams, AgentRenameParams, AgentSelectSessionModelParams, AutomationCancelParams,
    AutomationConfigureParams, CatalogCreateParams, CatalogDeleteParams, CatalogEntityKind,
    CatalogUpdateParams, ProjectAddParams, ProjectArchiveParams, ProjectEnableParams,
    ProjectRemoveParams, ProjectStopParams, ProviderAuthenticateParams, ProviderInstallParams,
    ProviderProbeParams, ScheduleRunParams, ScheduleSaveParams, SessionBatchOp,
    SessionBatchParams, SessionCreateParams, SessionCreateTabParams, SessionDeleteParams,
    SessionNewChildParams, SessionRenameParams, SessionSetArchivedParams, SessionSetPinnedParams,
    SettingsChangeParams,
};
use lody_app_protocol::{
    METHOD_AGENT_DELETE, METHOD_AGENT_RENAME, METHOD_AGENT_SELECT_SESSION_MODEL,
    METHOD_AUTOMATION_CANCEL, METHOD_AUTOMATION_CONFIGURE, METHOD_CATALOG_CREATE,
    METHOD_CATALOG_DELETE, METHOD_CATALOG_UPDATE, METHOD_PROJECT_ADD, METHOD_PROJECT_ARCHIVE,
    METHOD_PROJECT_ENABLE, METHOD_PROJECT_REMOVE, METHOD_PROJECT_STOP,
    METHOD_PROVIDER_AUTHENTICATE, METHOD_PROVIDER_INSTALL, METHOD_PROVIDER_PROBE,
    METHOD_SCHEDULE_RUN, METHOD_SCHEDULE_SAVE, METHOD_SESSION_BATCH, METHOD_SESSION_CREATE,
    METHOD_SESSION_CREATE_TAB, METHOD_SESSION_DELETE, METHOD_SESSION_NEW_CHILD,
    METHOD_SESSION_RENAME, METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_PINNED,
    METHOD_SETTINGS_CHANGE,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use uuid::Uuid;

pub(super) fn parse_validated<T: DeserializeOwned>(params: Value) -> Result<T, NextError> {
    serde_json::from_value(params).map_err(|_| NextError::InvalidRequest)
}

pub(super) fn require_ws(actual: &WorkspaceId, expected: &WorkspaceId) -> Result<(), NextError> {
    if actual != expected {
        return Err(NextError::Unauthorized);
    }
    Ok(())
}

pub(super) fn require_machine(actual: &MachineId, expected: &str) -> Result<(), NextError> {
    if actual.0 != expected {
        return Err(NextError::Unauthorized);
    }
    Ok(())
}

fn check_expected_rev(expected: Option<u64>, actual: Option<u64>) -> Result<(), NextError> {
    if let Some(exp) = expected {
        let cur = actual.ok_or(NextError::Stale)?;
        if cur != exp {
            return Err(NextError::Stale);
        }
    }
    Ok(())
}

pub(super) fn to_value<T: serde::Serialize>(val: &T) -> Result<Value, NextError> {
    serde_json::to_value(val).map_err(|_| NextError::Unconfirmed)
}

fn map_catalog_kind(kind: CatalogEntityKind) -> Result<&'static str, NextError> {
    match kind {
        CatalogEntityKind::Mcp => Ok("mcp"),
        CatalogEntityKind::Role => Ok("role"),
        CatalogEntityKind::Shortcut => Ok("shortcut"),
        CatalogEntityKind::PinSection
        | CatalogEntityKind::ProjectGroup
        | CatalogEntityKind::GitCommitIdentity => Err(NextError::Unsupported),
    }
}

pub(super) fn map_batch_op(op: SessionBatchOp) -> Result<Value, NextError> {
    match op {
        SessionBatchOp::Archive => Ok(json!({ "kind": "archive", "archived": true })),
        SessionBatchOp::Unarchive => Ok(json!({ "kind": "archive", "archived": false })),
        SessionBatchOp::Pin => Ok(json!({ "kind": "pin", "pinned": true })),
        SessionBatchOp::Unpin => Ok(json!({ "kind": "pin", "pinned": false })),
        SessionBatchOp::MarkRead => Ok(json!({ "kind": "markRead" })),
        SessionBatchOp::MarkUnread => Ok(json!({ "kind": "markUnread" })),
        SessionBatchOp::Delete => Err(NextError::Unsupported),
    }
}

fn parse_provider_key(raw: &str) -> Result<&'static str, NextError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "codex" => Ok("codex"),
        "kimi" => Ok("kimi"),
        "grok" => Ok("grok"),
        _ => Err(NextError::Unsupported),
    }
}

fn build_pref_scope(scope: &str, target_id: Option<&str>) -> Result<Value, NextError> {
    match scope {
        "host" if target_id.is_none() => Ok(json!({ "kind": "host" })),
        "workspace" if target_id.is_none() => Ok(json!({ "kind": "workspace" })),
        "machine" if target_id.is_none() => Ok(json!({ "kind": "machine" })),
        "project" => {
            let pid = target_id.ok_or(NextError::InvalidRequest)?;
            Ok(json!({ "kind": "project", "projectId": pid }))
        }
        "session" => {
            let sid = target_id.ok_or(NextError::InvalidRequest)?;
            Ok(json!({ "kind": "session", "sessionId": sid }))
        }
        _ => Err(NextError::InvalidRequest),
    }
}

fn extract_catalog_create_payload(params: &CatalogCreateParams) -> Result<Value, NextError> {
    let kind = map_catalog_kind(params.kind)?;
    if kind != "role" {
        return Err(NextError::Unsupported);
    }
    let mut fields = Map::new();
    let mut targets: Option<Value> = None;
    for (k, v) in &params.fields {
        if k == "targets" {
            targets = Some(v.clone());
        } else {
            fields.insert(k.clone(), v.clone());
        }
    }
    let targets = targets.unwrap_or_else(|| json!([]));
    Ok(json!({
        "action": "create",
        "kind": kind,
        "id": params.id,
        "fields": Value::Object(fields),
        "targets": targets,
    }))
}

pub(super) fn mutation_operation_id(seed: &str) -> String {
    if Uuid::parse_str(seed).is_ok() {
        return seed.to_owned();
    }
    Uuid::new_v4().to_string()
}

/// Optional target session ID for pre-checking `expected_revision` before planning.
pub(crate) fn target_session_for_precheck(method: &str, params: &Value) -> Option<SessionId> {
    if matches!(
        method,
        METHOD_SESSION_RENAME | METHOD_SESSION_SET_ARCHIVED | METHOD_SESSION_SET_PINNED
    ) {
        return params
            .get("sessionId")
            .and_then(Value::as_str)
            .map(|s| SessionId(s.to_owned()));
    }
    None
}

/// Optional schedule ID for pre-loading `ScheduleMetaSnapshot`.
pub(crate) fn target_schedule_for_precheck(method: &str, params: &Value) -> Option<String> {
    if matches!(method, METHOD_SCHEDULE_SAVE | METHOD_SCHEDULE_RUN) {
        return params
            .get("scheduleId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
    }
    None
}

/// Validates a canonical §3.5 RPC and produces its execution plan.
pub(crate) fn plan_command(
    method: &str,
    params: Value,
    ctx: &CommandContext,
) -> Result<CommandPlan, NextError> {
    match method {
        METHOD_SESSION_CREATE => {
            let p: SessionCreateParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            if p.base_branch.is_some() {
                return Err(NextError::Unsupported);
            }
            let project_id = p.project_id.ok_or(NextError::InvalidRequest)?.0;
            let agent_config_id = p.agent_config_id.ok_or(NextError::InvalidRequest)?;
            Ok(CommandPlan::CreateSession {
                session_id: p.session_id,
                title: p.title,
                project_id,
                agent_config_id,
            })
        }
        METHOD_SESSION_RENAME => {
            let p: SessionRenameParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            check_expected_rev(p.expected_revision, ctx.session_revision)?;
            let trimmed = p.title.trim().to_owned();
            Ok(CommandPlan::Single {
                method: METHOD_SESSION_RENAME,
                domain: WorkspaceDomain::Manage,
                payload: json!({
                    "action": "rename",
                    "sessionId": p.session_id,
                    "title": trimmed,
                }),
                meta: CommandMeta {
                    session_id: Some(p.session_id),
                    title: Some(trimmed),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_SESSION_SET_ARCHIVED => {
            let p: SessionSetArchivedParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            check_expected_rev(p.expected_revision, ctx.session_revision)?;
            Ok(CommandPlan::Single {
                method: METHOD_SESSION_SET_ARCHIVED,
                domain: WorkspaceDomain::Manage,
                payload: json!({
                    "action": "archive",
                    "sessionId": p.session_id,
                    "archived": p.archived,
                }),
                meta: CommandMeta {
                    session_id: Some(p.session_id),
                    archived: Some(p.archived),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_SESSION_SET_PINNED => {
            let p: SessionSetPinnedParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            if p.pin_section_id.is_some() {
                return Err(NextError::Unsupported);
            }
            check_expected_rev(p.expected_revision, ctx.session_revision)?;
            Ok(CommandPlan::Single {
                method: METHOD_SESSION_SET_PINNED,
                domain: WorkspaceDomain::Manage,
                payload: json!({
                    "action": "pin",
                    "sessionId": p.session_id,
                    "pinned": p.pinned,
                }),
                meta: CommandMeta {
                    session_id: Some(p.session_id),
                    pinned: Some(p.pinned),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_SESSION_DELETE => {
            let p: SessionDeleteParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_BATCH => {
            let p: SessionBatchParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            drop(map_batch_op(p.op)?);
            let chunks = p
                .session_ids
                .chunks(MAX_MANAGE_BATCH_CHUNK)
                .map(|c| c.to_vec())
                .collect();
            Ok(CommandPlan::BatchChunks {
                op: p.op,
                chunks,
                index: 0,
                outcomes: Vec::new(),
            })
        }
        METHOD_SESSION_CREATE_TAB => {
            let p: SessionCreateTabParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            if p.agent_config_id.is_some() {
                return Err(NextError::Unsupported);
            }
            let title = p
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("New Tab")
                .to_owned();
            Ok(CommandPlan::Single {
                method: METHOD_SESSION_CREATE_TAB,
                domain: WorkspaceDomain::Branch,
                payload: json!({
                    "op": "createTab",
                    "parentSessionId": p.parent_session_id,
                    "sessionId": p.tab_session_id,
                    "title": title,
                }),
                meta: CommandMeta {
                    session_id: Some(p.parent_session_id),
                    tab_session_id: Some(p.tab_session_id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_SESSION_NEW_CHILD => {
            let p: SessionNewChildParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Err(NextError::Unsupported)
        }
        METHOD_SETTINGS_CHANGE => {
            let p: SettingsChangeParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            let scope_json = build_pref_scope(&p.scope, p.target_id.as_deref())?;
            let changes: Vec<Value> = p
                .changes
                .into_iter()
                .map(|(key, value)| {
                    if value.is_null() {
                        let mut m = Map::new();
                        m.insert("mode".to_owned(), json!("clear"));
                        m.insert("key".to_owned(), json!(key));
                        if let Some(ref ev) = p.expected_version {
                            m.insert("expectedVersion".to_owned(), json!(ev));
                        }
                        Value::Object(m)
                    } else {
                        let mut m = Map::new();
                        m.insert("mode".to_owned(), json!("set"));
                        m.insert("key".to_owned(), json!(key));
                        m.insert("value".to_owned(), value);
                        if let Some(ref ev) = p.expected_version {
                            m.insert("expectedVersion".to_owned(), json!(ev));
                        }
                        Value::Object(m)
                    }
                })
                .collect();
            Ok(CommandPlan::Single {
                method: METHOD_SETTINGS_CHANGE,
                domain: WorkspaceDomain::Preferences,
                payload: json!({
                    "op": "change",
                    "scope": scope_json,
                    "changes": changes,
                }),
                meta: CommandMeta {
                    scope: Some(p.scope),
                    target_id: p.target_id,
                    version_hint: p.expected_version,
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_SCHEDULE_SAVE => {
            let p: ScheduleSaveParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            if let Some(exp_rev) = p.expected_content_revision {
                let snap = ctx.schedule_record.as_ref().ok_or(NextError::Stale)?;
                if snap.content_revision != exp_rev {
                    return Err(NextError::Stale);
                }
            }
            if let Some(ref exp_act) = p.expected_activation_id {
                let snap = ctx.schedule_record.as_ref().ok_or(NextError::Stale)?;
                if &snap.activation_id != exp_act {
                    return Err(NextError::Stale);
                }
            }
            Ok(CommandPlan::ScheduleSave {
                params: p,
                saved: false,
            })
        }
        METHOD_SCHEDULE_RUN => {
            let p: ScheduleRunParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            if let Some(exp_rev) = p.expected_content_revision {
                let snap = ctx.schedule_record.as_ref().ok_or(NextError::Stale)?;
                if snap.content_revision != exp_rev {
                    return Err(NextError::Stale);
                }
            }
            Ok(CommandPlan::Single {
                method: METHOD_SCHEDULE_RUN,
                domain: WorkspaceDomain::Schedule,
                payload: json!({
                    "op": "run",
                    "scheduleId": p.schedule_id,
                    "requestId": p.request_id,
                }),
                meta: CommandMeta {
                    schedule_id: Some(p.schedule_id),
                    request_id: Some(p.request_id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_AUTOMATION_CONFIGURE => {
            let p: AutomationConfigureParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            if !matches!(
                p.option_key.as_str(),
                "recoverCapacity" | "archiveAfterMerge"
            ) {
                return Err(NextError::InvalidRequest);
            }
            if !p.value.is_boolean() {
                return Err(NextError::InvalidRequest);
            }
            Ok(CommandPlan::AutomationConfigure {
                params: p,
                phase: 0,
            })
        }
        METHOD_AUTOMATION_CANCEL => {
            let p: AutomationCancelParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Ok(CommandPlan::AutomationCancel {
                params: p,
                phase: 0,
            })
        }
        METHOD_PROVIDER_INSTALL => {
            let p: ProviderInstallParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROVIDER_INSTALL,
                domain: WorkspaceDomain::Agents,
                payload: json!({
                    "action": "installBinary",
                    "agentType": p.provider_kind,
                }),
                meta: CommandMeta {
                    request_id: Some(p.request_id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_PROVIDER_PROBE => {
            let p: ProviderProbeParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROVIDER_PROBE,
                domain: WorkspaceDomain::Agents,
                payload: json!({
                    "action": "probe",
                    "configId": p.agent_config_id,
                    "force": true,
                    "readModelOptions": true,
                }),
                meta: CommandMeta {
                    agent_config_id: Some(p.agent_config_id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_PROVIDER_AUTHENTICATE => {
            let p: ProviderAuthenticateParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            let agent_type = parse_provider_key(&p.flow)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROVIDER_AUTHENTICATE,
                domain: WorkspaceDomain::Provider,
                payload: json!({
                    "action": "signIn",
                    "agentType": agent_type,
                    "configId": p.agent_config_id,
                }),
                meta: CommandMeta {
                    request_id: Some(p.request_id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_CATALOG_CREATE => {
            let p: CatalogCreateParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            let payload = extract_catalog_create_payload(&p)?;
            Ok(CommandPlan::Single {
                method: METHOD_CATALOG_CREATE,
                domain: WorkspaceDomain::Catalog,
                payload,
                meta: CommandMeta {
                    catalog_kind: Some(p.kind),
                    catalog_id: Some(p.id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_CATALOG_UPDATE => {
            let p: CatalogUpdateParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            let kind = map_catalog_kind(p.kind)?;
            let fields: Map<String, Value> = p.fields.into_iter().collect();
            Ok(CommandPlan::Single {
                method: METHOD_CATALOG_UPDATE,
                domain: WorkspaceDomain::Catalog,
                payload: json!({
                    "action": "update",
                    "kind": kind,
                    "id": p.id,
                    "expectedVersion": p.expected_version,
                    "fields": Value::Object(fields),
                }),
                meta: CommandMeta {
                    catalog_kind: Some(p.kind),
                    catalog_id: Some(p.id),
                    version_hint: Some(p.expected_version),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_CATALOG_DELETE => {
            let p: CatalogDeleteParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            let kind = map_catalog_kind(p.kind)?;
            Ok(CommandPlan::Single {
                method: METHOD_CATALOG_DELETE,
                domain: WorkspaceDomain::Catalog,
                payload: json!({
                    "action": "delete",
                    "kind": kind,
                    "id": p.id,
                    "expectedVersion": p.expected_version,
                }),
                meta: CommandMeta {
                    catalog_kind: Some(p.kind),
                    catalog_id: Some(p.id),
                    ..CommandMeta::default()
                },
            })
        }
        METHOD_PROJECT_ADD => {
            let p: ProjectAddParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            let ticket = p.selection_token.ok_or(NextError::Unsupported)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROJECT_ADD,
                domain: WorkspaceDomain::ProjectDialog,
                payload: json!({
                    "action": "addFromDialog",
                    "ticket": ticket,
                }),
                meta: CommandMeta::default(),
            })
        }
        METHOD_PROJECT_REMOVE => {
            let p: ProjectRemoveParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::ProjectRemove {
                project_id: p.project_id.0,
                phase: 0,
            })
        }
        METHOD_PROJECT_ARCHIVE => {
            let p: ProjectArchiveParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROJECT_ARCHIVE,
                domain: WorkspaceDomain::Projects,
                payload: json!({
                    "action": "archive",
                    "projectId": p.project_id.0,
                }),
                meta: CommandMeta::default(),
            })
        }
        METHOD_PROJECT_ENABLE => {
            let p: ProjectEnableParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROJECT_ENABLE,
                domain: WorkspaceDomain::Projects,
                payload: json!({
                    "action": "enable",
                    "projectId": p.project_id.0,
                }),
                meta: CommandMeta::default(),
            })
        }
        METHOD_PROJECT_STOP => {
            let p: ProjectStopParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::Single {
                method: METHOD_PROJECT_STOP,
                domain: WorkspaceDomain::Projects,
                payload: json!({
                    "action": "stop",
                    "projectId": p.project_id.0,
                }),
                meta: CommandMeta::default(),
            })
        }
        METHOD_AGENT_RENAME => {
            let p: AgentRenameParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::AgentLookupThenMutate {
                is_delete: false,
                agent_config_id: p.agent_config_id,
                name: Some(p.name.trim().to_owned()),
                expected_revision: p.expected_revision,
                phase: 0,
            })
        }
        METHOD_AGENT_DELETE => {
            let p: AgentDeleteParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            require_machine(&p.machine_id, &ctx.machine_id)?;
            Ok(CommandPlan::AgentLookupThenMutate {
                is_delete: true,
                agent_config_id: p.agent_config_id,
                name: None,
                expected_revision: p.expected_revision,
                phase: 0,
            })
        }
        METHOD_AGENT_SELECT_SESSION_MODEL => {
            let p: AgentSelectSessionModelParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Ok(CommandPlan::AgentSelectModel {
                params: p,
                phase: 0,
            })
        }
        _ => Err(NextError::Unsupported),
    }
}
