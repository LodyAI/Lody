#![forbid(unsafe_code)]

//! Server-side orchestration helpers for Phase 3E canonical read views
//! (`Query::{WorkspaceCatalog, MachineFlock, Schedules, Bots}`) and all 29
//! canonical §3.5 domain mutation commands.
//!
//! Pure projection, redaction, sorting, and windowing live in
//! `lody_mobile_projection::workspace_views`. Domain writes delegate directly
//! to the existing owner-checked, CAS-protected `next/` handlers without
//! duplicating storage logic.

use crate::router::AppServerState;
use lody_app::{AppQuery, AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::{
    Error as NextError, MachineId, Message, Position, Revision, RowDetail, SessionId, TurnId,
    WorkspaceId,
};
use lody_app_protocol::workspace_commands::{
    AgentDeleteParams, AgentDeleteResult, AgentRenameParams, AgentRenameResult,
    AgentSelectSessionModelParams, AgentSelectSessionModelResult, AutomationCancelParams,
    AutomationCancelResult, AutomationConfigureParams, AutomationConfigureResult,
    CatalogCreateParams, CatalogCreateResult, CatalogDeleteParams, CatalogDeleteResult,
    CatalogEntityKind, CatalogUpdateParams, CatalogUpdateResult, NavigationMoveSectionParams,
    NavigationMoveSessionParams, ProjectAddParams, ProjectAddResult, ProjectArchiveParams,
    ProjectEnableParams, ProjectRemoveParams, ProjectRemoveResult, ProjectStopParams,
    ProviderAuthenticateParams, ProviderAuthenticateResult, ProviderInstallParams,
    ProviderInstallResult, ProviderProbeParams, ProviderProbeResult, ScheduleRunParams,
    ScheduleRunResult, ScheduleSaveParams, ScheduleSaveResult, SessionBatchItemOutcome,
    SessionBatchOp, SessionBatchParams, SessionBatchResult, SessionCreateParams,
    SessionCreateResult, SessionCreateTabParams, SessionDeleteParams, SessionNewChildParams,
    SessionRenameParams, SessionRenameResult, SessionSetArchivedParams, SessionSetArchivedResult,
    SessionSetPinnedParams, SessionSetPinnedResult, SettingsChangeParams, SettingsChangeResult,
};
use lody_app_protocol::{
    METHOD_AGENT_DELETE, METHOD_AGENT_RENAME, METHOD_AGENT_SELECT_SESSION_MODEL,
    METHOD_AUTOMATION_CANCEL, METHOD_AUTOMATION_CONFIGURE, METHOD_CATALOG_CREATE,
    METHOD_CATALOG_DELETE, METHOD_CATALOG_UPDATE, METHOD_NAVIGATION_MOVE_SECTION,
    METHOD_NAVIGATION_MOVE_SESSION, METHOD_PROJECT_ADD, METHOD_PROJECT_ARCHIVE,
    METHOD_PROJECT_ENABLE, METHOD_PROJECT_REMOVE, METHOD_PROJECT_STOP,
    METHOD_PROVIDER_AUTHENTICATE, METHOD_PROVIDER_INSTALL, METHOD_PROVIDER_PROBE,
    METHOD_SCHEDULE_RUN, METHOD_SCHEDULE_SAVE, METHOD_SESSION_BATCH, METHOD_SESSION_CREATE,
    METHOD_SESSION_CREATE_TAB, METHOD_SESSION_DELETE, METHOD_SESSION_NEW_CHILD,
    METHOD_SESSION_RENAME, METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_PINNED,
    METHOD_SETTINGS_CHANGE,
};
use lody_engine::LoroEngineHub;
use lody_mobile_projection::workspace_views::{
    machine_flock_row_id, project_bot_row, project_machine_flock_rows, project_schedule_row,
    project_workspace_catalog_rows, slice_window, sort_schedule_rows, stable_row_version,
    workspace_catalog_row_id,
};
use lody_ports::PortErrorKind;
use loro_repo_client::loro_repo_types::RoomKey;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_SCAN_ROWS: usize = 512;
const MAX_SCAN_BYTES: usize = 512 * 1024;
const MAX_MANAGE_BATCH_CHUNK: usize = 20;
const MAX_BOT_PAGE_LIMIT: usize = 50;

const WORKSPACE_CATALOG_PREFIXES: &[&str] =
    &["pinSection", "mcpServer", "agentRole", "bot", "project"];

const DEFAULT_MACHINE_FLOCK_FAMILIES: &[&str] =
    lody_app_protocol::workspace_commands::MACHINE_FLOCK_ALLOWED_FAMILIES;

/// Pre-projected row emitted back to `next/source.rs` for `Frame` wrapping.
pub(crate) struct ProjectedViewRow {
    pub(crate) message: Message,
}

/// Snapshot of a `Query::{WorkspaceCatalog, MachineFlock, Schedules, Bots}` read.
pub(crate) struct ProjectedViewFrame {
    pub(crate) revision: u64,
    pub(crate) rows: Vec<ProjectedViewRow>,
    pub(crate) partial: bool,
}

/// Existing `next/` domain handler targeted by a planned canonical command step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WorkspaceDomain {
    Manage,
    Preferences,
    Schedule,
    Automation,
    Agents,
    Provider,
    Catalog,
    Projects,
    ProjectDialog,
}

/// One typed call dispatched by `next/source.rs` into an existing `Host` method.
pub(crate) enum StepAction {
    Call {
        domain: WorkspaceDomain,
        payload: Value,
    },
    CreateSession {
        session_id: SessionId,
        title: String,
        project_id: String,
        agent_config_id: String,
    },
    Done(Value),
}

/// Context passed into `plan_command` and `advance_command`.
pub(crate) struct CommandContext {
    pub(crate) ws: WorkspaceId,
    pub(crate) machine_id: String,
    pub(crate) session_revision: Option<u64>,
    pub(crate) schedule_record: Option<ScheduleMetaSnapshot>,
}

/// Minimal schedule metadata snapshot used for optimistic revision checks and results.
#[derive(Clone, Debug)]
pub(crate) struct ScheduleMetaSnapshot {
    pub(crate) content_revision: u64,
    pub(crate) activation_id: String,
    pub(crate) definition_fingerprint: String,
    pub(crate) last_content_activity_id: Option<String>,
}

/// Stateful adapter translating one canonical §3.5 RPC into 1..N existing `Host` calls.
pub(crate) enum CommandPlan {
    Single {
        method: &'static str,
        domain: WorkspaceDomain,
        payload: Value,
        meta: CommandMeta,
    },
    CreateSession {
        session_id: SessionId,
        title: String,
        project_id: String,
        agent_config_id: String,
    },
    BatchChunks {
        op: SessionBatchOp,
        chunks: Vec<Vec<SessionId>>,
        index: usize,
        outcomes: Vec<SessionBatchItemOutcome>,
    },
    ScheduleSave {
        params: ScheduleSaveParams,
        saved: bool,
    },
    AutomationConfigure {
        params: AutomationConfigureParams,
        phase: u8,
    },
    AutomationCancel {
        params: AutomationCancelParams,
        phase: u8,
    },
    ProjectRemove {
        project_id: String,
        phase: u8,
    },
    AgentSelectModel {
        params: AgentSelectSessionModelParams,
        phase: u8,
    },
    AgentLookupThenMutate {
        is_delete: bool,
        agent_config_id: String,
        name: Option<String>,
        expected_revision: Option<u64>,
        phase: u8,
    },
}

/// Small metadata carried from `plan_command` to `finalize_single`.
#[derive(Default)]
pub(crate) struct CommandMeta {
    pub(crate) session_id: Option<SessionId>,
    pub(crate) title: Option<String>,
    pub(crate) archived: Option<bool>,
    pub(crate) pinned: Option<bool>,
    pub(crate) scope: Option<String>,
    pub(crate) target_id: Option<String>,
    pub(crate) schedule_id: Option<String>,
    pub(crate) request_id: Option<String>,
    pub(crate) agent_config_id: Option<String>,
    pub(crate) catalog_kind: Option<CatalogEntityKind>,
    pub(crate) catalog_id: Option<String>,
    pub(crate) version_hint: Option<String>,
}

fn parse_validated<T: DeserializeOwned>(params: Value) -> Result<T, NextError> {
    serde_json::from_value(params).map_err(|_| NextError::InvalidRequest)
}

fn require_ws(actual: &WorkspaceId, expected: &WorkspaceId) -> Result<(), NextError> {
    if actual != expected {
        return Err(NextError::Unauthorized);
    }
    Ok(())
}

fn require_machine(actual: &MachineId, expected: &str) -> Result<(), NextError> {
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

fn to_value<T: serde::Serialize>(val: &T) -> Result<Value, NextError> {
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

fn map_batch_op(op: SessionBatchOp) -> Result<Value, NextError> {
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

fn mutation_operation_id(seed: &str) -> String {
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
            Err(NextError::Unsupported)
        }
        METHOD_SESSION_NEW_CHILD => {
            let p: SessionNewChildParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Err(NextError::Unsupported)
        }
        METHOD_NAVIGATION_MOVE_SESSION => {
            let p: NavigationMoveSessionParams = parse_validated(params)?;
            p.validate()?;
            require_ws(&p.workspace_id, &ctx.ws)?;
            Err(NextError::Unsupported)
        }
        METHOD_NAVIGATION_MOVE_SECTION => {
            let p: NavigationMoveSectionParams = parse_validated(params)?;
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

/// Computes the next `Host` call (or final JSON result) for `plan`.
pub(crate) fn step_plan(
    plan: &mut CommandPlan,
    prev_reply: Option<Value>,
    ctx: &CommandContext,
) -> Result<StepAction, NextError> {
    match plan {
        CommandPlan::CreateSession {
            session_id,
            title,
            project_id,
            agent_config_id,
        } => {
            if prev_reply.is_some() {
                return Ok(StepAction::Done(to_value(&SessionCreateResult {
                    session_id: session_id.clone(),
                    created: true,
                })?));
            }
            Ok(StepAction::CreateSession {
                session_id: session_id.clone(),
                title: title.clone(),
                project_id: project_id.clone(),
                agent_config_id: agent_config_id.clone(),
            })
        }
        CommandPlan::Single {
            method,
            domain,
            payload,
            meta,
        } => {
            let Some(reply) = prev_reply else {
                return Ok(StepAction::Call {
                    domain: *domain,
                    payload: payload.clone(),
                });
            };
            Ok(StepAction::Done(finalize_single(
                method,
                reply,
                meta,
                ctx.session_revision.unwrap_or(0),
            )?))
        }
        CommandPlan::BatchChunks {
            op,
            chunks,
            index,
            outcomes,
        } => {
            if let Some(reply) = prev_reply {
                let rows = reply
                    .get("results")
                    .and_then(Value::as_array)
                    .ok_or(NextError::Unconfirmed)?;
                for row in rows {
                    let sid = row
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or(NextError::Unconfirmed)?;
                    let applied = row.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    let error_code = row.get("error").and_then(|e| {
                        e.as_str()
                            .map(ToOwned::to_owned)
                            .or_else(|| serde_json::to_string(e).ok())
                    });
                    outcomes.push(SessionBatchItemOutcome {
                        session_id: SessionId(sid.to_owned()),
                        applied,
                        error_code,
                    });
                }
            }
            if let Some(chunk) = chunks.get(*index) {
                *index = index.saturating_add(1);
                let operation = map_batch_op(*op)?;
                return Ok(StepAction::Call {
                    domain: WorkspaceDomain::Manage,
                    payload: json!({
                        "action": "batch",
                        "sessionIds": chunk,
                        "operation": operation,
                    }),
                });
            }
            Ok(StepAction::Done(to_value(&SessionBatchResult {
                op: *op,
                outcomes: std::mem::take(outcomes),
            })?))
        }
        CommandPlan::ScheduleSave { params, saved } => {
            if !*saved {
                *saved = true;
                let draft: Map<String, Value> = params.draft.clone().into_iter().collect();
                let is_edit = params.expected_content_revision.is_some()
                    || params.expected_activation_id.is_some();
                let payload = if is_edit {
                    let snap = ctx.schedule_record.as_ref().ok_or(NextError::Stale)?;
                    let mut version = json!({
                        "contentRevision": snap.content_revision,
                        "activationId": snap.activation_id,
                        "definitionFingerprint": snap.definition_fingerprint,
                    });
                    if let (Some(obj), Some(act)) =
                        (version.as_object_mut(), &snap.last_content_activity_id)
                    {
                        obj.insert("lastContentActivityId".to_owned(), json!(act));
                    }
                    json!({
                        "op": "edit",
                        "scheduleId": params.schedule_id,
                        "requestId": params.request_id,
                        "expectedVersion": version,
                        "draft": Value::Object(draft),
                    })
                } else {
                    json!({
                        "op": "create",
                        "scheduleId": params.schedule_id,
                        "requestId": params.request_id,
                        "draft": Value::Object(draft),
                    })
                };
                return Ok(StepAction::Call {
                    domain: WorkspaceDomain::Schedule,
                    payload,
                });
            }
            let (content_revision, activation_id) = match &ctx.schedule_record {
                Some(snap) => (snap.content_revision, snap.activation_id.clone()),
                None => (
                    params
                        .expected_content_revision
                        .unwrap_or(0)
                        .saturating_add(1),
                    params
                        .expected_activation_id
                        .clone()
                        .unwrap_or_else(|| params.request_id.clone()),
                ),
            };
            Ok(StepAction::Done(to_value(&ScheduleSaveResult {
                schedule_id: params.schedule_id.clone(),
                content_revision,
                activation_id,
                saved: true,
            })?))
        }
        CommandPlan::AutomationConfigure { params, phase } => match (*phase, prev_reply) {
            (0, None) => {
                *phase = 1;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Automation,
                    payload: json!({
                        "op": "settings",
                        "sessionId": params.session_id,
                    }),
                })
            }
            (1, Some(reply)) => {
                let current_enabled = reply
                    .pointer(&format!("/settings/{}", params.option_key))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let current_rev = reply
                    .pointer(&format!("/revisions/{}", params.option_key))
                    .and_then(Value::as_u64)
                    .ok_or(NextError::Unconfirmed)?;
                if let Some(exp) = params.expected_revision
                    && exp != current_rev
                {
                    return Err(NextError::Stale);
                }
                let desired = params.value.as_bool().ok_or(NextError::InvalidRequest)?;
                if desired == current_enabled {
                    return Ok(StepAction::Done(to_value(&AutomationConfigureResult {
                        session_id: params.session_id.clone(),
                        option_key: params.option_key.clone(),
                        revision: current_rev,
                    })?));
                }
                *phase = 2;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Automation,
                    payload: json!({
                        "op": "configure",
                        "sessionId": params.session_id,
                        "key": params.option_key,
                        "expected": current_enabled,
                        "enabled": desired,
                        "expectedRevision": current_rev,
                    }),
                })
            }
            (2, Some(reply)) => {
                let revision = reply
                    .pointer(&format!("/revisions/{}", params.option_key))
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| params.expected_revision.unwrap_or(0).saturating_add(1));
                Ok(StepAction::Done(to_value(&AutomationConfigureResult {
                    session_id: params.session_id.clone(),
                    option_key: params.option_key.clone(),
                    revision,
                })?))
            }
            _ => Err(NextError::Unconfirmed),
        },
        CommandPlan::AutomationCancel { params, phase } => match (*phase, prev_reply) {
            (0, None) => {
                *phase = 1;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Automation,
                    payload: json!({
                        "op": "show",
                        "itemId": params.wait_id,
                    }),
                })
            }
            (1, Some(reply)) => {
                let item = reply.get("item").ok_or(NextError::Stale)?;
                let sid = item
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or(NextError::Unconfirmed)?;
                if let Some(ref requested_sid) = params.session_id
                    && requested_sid.0 != sid
                {
                    return Err(NextError::Unauthorized);
                }
                let state = item
                    .get("state")
                    .and_then(Value::as_str)
                    .ok_or(NextError::Unconfirmed)?;
                let updated_at = item
                    .get("updatedAt")
                    .and_then(Value::as_i64)
                    .ok_or(NextError::Unconfirmed)?;
                let mut payload = json!({
                    "op": "cancel",
                    "itemId": params.wait_id,
                    "sessionId": sid,
                    "expectedState": state,
                    "expectedUpdatedAt": updated_at,
                });
                if let (Some(obj), Some(inv_id)) = (
                    payload.as_object_mut(),
                    item.get("invocationId").and_then(Value::as_str),
                ) {
                    obj.insert("expectedInvocationId".to_owned(), json!(inv_id));
                }
                *phase = 2;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Automation,
                    payload,
                })
            }
            (2, Some(_)) => Ok(StepAction::Done(to_value(&AutomationCancelResult {
                wait_id: params.wait_id.clone(),
                canceled: true,
            })?)),
            _ => Err(NextError::Unconfirmed),
        },
        CommandPlan::ProjectRemove { project_id, phase } => match (*phase, prev_reply) {
            (0, None) => {
                *phase = 1;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Projects,
                    payload: json!({
                        "action": "preflightRemove",
                        "projectId": project_id,
                    }),
                })
            }
            (1, Some(reply)) => {
                let token = reply
                    .get("confirmToken")
                    .and_then(Value::as_str)
                    .ok_or(NextError::Unconfirmed)?;
                *phase = 2;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Projects,
                    payload: json!({
                        "action": "remove",
                        "projectId": project_id,
                        "confirmToken": token,
                    }),
                })
            }
            (2, Some(_)) => {
                let id = serde_json::from_value(Value::String(project_id.clone()))
                    .map_err(|_| NextError::Unconfirmed)?;
                Ok(StepAction::Done(to_value(&ProjectRemoveResult {
                    project_id: id,
                    removed: true,
                })?))
            }
            _ => Err(NextError::Unconfirmed),
        },
        CommandPlan::AgentLookupThenMutate {
            is_delete,
            agent_config_id,
            name,
            expected_revision,
            phase,
        } => match (*phase, prev_reply) {
            (0, None) => {
                if let Some(rev) = *expected_revision {
                    *phase = 2;
                    return Ok(StepAction::Call {
                        domain: WorkspaceDomain::Agents,
                        payload: build_agent_mutation_payload(
                            *is_delete,
                            agent_config_id,
                            name.as_deref(),
                            rev,
                        )?,
                    });
                }
                *phase = 1;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Agents,
                    payload: json!({ "action": "list", "limit": 50 }),
                })
            }
            (1, Some(reply)) => {
                let rev = reply
                    .get("items")
                    .and_then(Value::as_array)
                    .and_then(|items| {
                        items.iter().find(|it| {
                            it.get("id").and_then(Value::as_str) == Some(agent_config_id.as_str())
                        })
                    })
                    .and_then(|it| it.get("revision").and_then(Value::as_u64))
                    .ok_or(NextError::Stale)?;
                *expected_revision = Some(rev);
                *phase = 2;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Agents,
                    payload: build_agent_mutation_payload(
                        *is_delete,
                        agent_config_id,
                        name.as_deref(),
                        rev,
                    )?,
                })
            }
            (2, Some(reply)) => {
                if *is_delete {
                    Ok(StepAction::Done(to_value(&AgentDeleteResult {
                        agent_config_id: agent_config_id.clone(),
                        deleted: true,
                    })?))
                } else {
                    let rev = reply
                        .get("revision")
                        .and_then(Value::as_u64)
                        .unwrap_or_else(|| expected_revision.unwrap_or(0).saturating_add(1));
                    Ok(StepAction::Done(to_value(&AgentRenameResult {
                        agent_config_id: agent_config_id.clone(),
                        name: name.clone().unwrap_or_default(),
                        revision: rev,
                    })?))
                }
            }
            _ => Err(NextError::Unconfirmed),
        },
        CommandPlan::AgentSelectModel { params, phase } => match (*phase, prev_reply) {
            (0, None) => {
                *phase = 1;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Agents,
                    payload: json!({
                        "action": "list",
                        "sessionId": params.session_id,
                        "limit": 50,
                    }),
                })
            }
            (1, Some(reply)) => {
                let target_id = params
                    .run_config
                    .agent_config_id
                    .as_deref()
                    .or_else(|| reply.get("currentAgentId").and_then(Value::as_str))
                    .ok_or(NextError::InvalidRequest)?;
                let selection_token = reply
                    .get("items")
                    .and_then(Value::as_array)
                    .and_then(|items| {
                        items
                            .iter()
                            .find(|it| it.get("id").and_then(Value::as_str) == Some(target_id))
                    })
                    .and_then(|it| it.get("selectionToken").and_then(Value::as_str))
                    .ok_or(NextError::Stale)?;
                let mut payload = Map::new();
                payload.insert("action".to_owned(), json!("selectSessionModel"));
                payload.insert("sessionId".to_owned(), json!(params.session_id));
                payload.insert("expectedSelection".to_owned(), json!(selection_token));
                if let Some(ref cfg_id) = params.run_config.agent_config_id {
                    payload.insert("agentConfigId".to_owned(), json!(cfg_id));
                }
                if let Some(ref model_id) = params.run_config.model_id {
                    payload.insert("modelId".to_owned(), json!(model_id));
                }
                if let Some(ref mode_id) = params.run_config.mode_id {
                    payload.insert("modeId".to_owned(), json!(mode_id));
                }
                if !params.run_config.config_option_values.is_empty() {
                    payload.insert(
                        "configOptionValues".to_owned(),
                        to_value(&params.run_config.config_option_values)?,
                    );
                }
                *phase = 2;
                Ok(StepAction::Call {
                    domain: WorkspaceDomain::Agents,
                    payload: Value::Object(payload),
                })
            }
            (2, Some(reply)) => Ok(StepAction::Done(to_value(
                &AgentSelectSessionModelResult {
                    session_id: params.session_id.clone(),
                    agent_config_id: reply
                        .get("agentConfigId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                        .or_else(|| params.run_config.agent_config_id.clone()),
                    model_id: params.run_config.model_id.clone(),
                    mode_id: params.run_config.mode_id.clone(),
                },
            )?)),
            _ => Err(NextError::Unconfirmed),
        },
    }
}

fn build_agent_mutation_payload(
    is_delete: bool,
    agent_config_id: &str,
    name: Option<&str>,
    expected_revision: u64,
) -> Result<Value, NextError> {
    let op_id = mutation_operation_id(agent_config_id);
    if is_delete {
        Ok(json!({
            "action": "delete",
            "operationId": op_id,
            "configId": agent_config_id,
            "expectedRevision": expected_revision,
        }))
    } else {
        let label = name.ok_or(NextError::InvalidRequest)?;
        Ok(json!({
            "action": "rename",
            "operationId": op_id,
            "configId": agent_config_id,
            "expectedRevision": expected_revision,
            "name": label,
        }))
    }
}

fn finalize_single(
    method: &str,
    reply: Value,
    meta: &CommandMeta,
    session_revision: u64,
) -> Result<Value, NextError> {
    match method {
        METHOD_SESSION_RENAME => to_value(&SessionRenameResult {
            session_id: meta.session_id.clone().ok_or(NextError::Unconfirmed)?,
            title: meta.title.clone().unwrap_or_default(),
            revision: session_revision,
        }),
        METHOD_SESSION_SET_ARCHIVED => to_value(&SessionSetArchivedResult {
            session_id: meta.session_id.clone().ok_or(NextError::Unconfirmed)?,
            archived: meta.archived.unwrap_or(false),
            revision: session_revision,
        }),
        METHOD_SESSION_SET_PINNED => to_value(&SessionSetPinnedResult {
            session_id: meta.session_id.clone().ok_or(NextError::Unconfirmed)?,
            pinned: meta.pinned.unwrap_or(false),
            pin_section_id: None,
            revision: session_revision,
        }),
        METHOD_SETTINGS_CHANGE => {
            let version = reply
                .get("items")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|it| it.get("version").and_then(Value::as_str))
                .map(ToOwned::to_owned)
                .or_else(|| meta.version_hint.clone())
                .unwrap_or_default();
            to_value(&SettingsChangeResult {
                scope: meta.scope.clone().unwrap_or_default(),
                target_id: meta.target_id.clone(),
                version,
                applied: true,
            })
        }
        METHOD_SCHEDULE_RUN => {
            let run_id = reply
                .get("runId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| meta.request_id.clone())
                .unwrap_or_default();
            to_value(&ScheduleRunResult {
                schedule_id: meta.schedule_id.clone().unwrap_or_default(),
                run_id,
                accepted: true,
            })
        }
        METHOD_PROVIDER_INSTALL => {
            let success = reply
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let stage = if success { "installed" } else { "failed" }.to_owned();
            to_value(&ProviderInstallResult {
                job_id: meta.request_id.clone().unwrap_or_default(),
                stage,
            })
        }
        METHOD_PROVIDER_PROBE => {
            let success = reply
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let auth_required = reply
                .get("authRequired")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let stage = if !success {
                "failed"
            } else if auth_required {
                "awaitingAuth"
            } else {
                "ready"
            }
            .to_owned();
            let version = reply
                .get("sourceVersion")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            to_value(&ProviderProbeResult {
                agent_config_id: meta.agent_config_id.clone().unwrap_or_default(),
                stage,
                version,
            })
        }
        METHOD_PROVIDER_AUTHENTICATE => {
            let attempt_id = reply
                .get("ticket")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .or_else(|| meta.request_id.clone())
                .unwrap_or_default();
            to_value(&ProviderAuthenticateResult {
                attempt_id,
                stage: "starting".to_owned(),
            })
        }
        METHOD_CATALOG_CREATE => {
            let version = reply
                .get("item")
                .and_then(|it| it.get("version").and_then(Value::as_str))
                .or_else(|| reply.get("version").and_then(Value::as_str))
                .unwrap_or_default()
                .to_owned();
            to_value(&CatalogCreateResult {
                kind: meta.catalog_kind.ok_or(NextError::Unconfirmed)?,
                id: meta.catalog_id.clone().unwrap_or_default(),
                version,
            })
        }
        METHOD_CATALOG_UPDATE => {
            let version = reply
                .get("item")
                .and_then(|it| it.get("version").and_then(Value::as_str))
                .or_else(|| reply.get("version").and_then(Value::as_str))
                .map(ToOwned::to_owned)
                .or_else(|| meta.version_hint.clone())
                .unwrap_or_default();
            to_value(&CatalogUpdateResult {
                kind: meta.catalog_kind.ok_or(NextError::Unconfirmed)?,
                id: meta.catalog_id.clone().unwrap_or_default(),
                version,
            })
        }
        METHOD_CATALOG_DELETE => to_value(&CatalogDeleteResult {
            kind: meta.catalog_kind.ok_or(NextError::Unconfirmed)?,
            id: meta.catalog_id.clone().unwrap_or_default(),
            deleted: true,
        }),
        METHOD_PROJECT_ADD => {
            let raw_id = reply
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or(NextError::Unconfirmed)?;
            let project_id = serde_json::from_value(Value::String(raw_id.to_owned()))
                .map_err(|_| NextError::Unconfirmed)?;
            to_value(&ProjectAddResult {
                project_id,
                added: true,
            })
        }
        _ => Err(NextError::Unsupported),
    }
}

/// Maps a `PortErrorKind` from local Flock/engine reads to canonical `NextError`.
fn map_flock_err(err_kind: PortErrorKind) -> NextError {
    match err_kind {
        PortErrorKind::Forbidden => NextError::Unauthorized,
        PortErrorKind::InvalidInput => NextError::InvalidRequest,
        PortErrorKind::Unavailable | PortErrorKind::Conflict => NextError::Busy,
        _ => NextError::Unconfirmed,
    }
}

fn scan_room_prefixes(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    prefixes: &[&[&str]],
) -> Result<Vec<(Vec<String>, Value)>, NextError> {
    let mut rows = Vec::new();
    let mut remaining_rows = MAX_SCAN_ROWS;
    let mut remaining_bytes = MAX_SCAN_BYTES;
    for prefix in prefixes {
        if remaining_rows == 0 || remaining_bytes == 0 {
            break;
        }
        let batch = match hub.flock_scan_prefix_bounded(
            ws,
            room,
            prefix,
            remaining_rows,
            remaining_bytes,
        ) {
            Ok(batch) => batch,
            Err(err) if err.kind == PortErrorKind::NotFound => continue,
            Err(err) => return Err(map_flock_err(err.kind)),
        };
        for (k, v) in batch {
            let approx_bytes = serde_json::to_vec(&v).map(|b| b.len()).unwrap_or(0);
            remaining_rows = remaining_rows.saturating_sub(1);
            remaining_bytes = remaining_bytes.saturating_sub(approx_bytes);
            rows.push((k, v));
            if remaining_rows == 0 || remaining_bytes == 0 {
                break;
            }
        }
    }
    Ok(rows)
}

/// Shared context passed into canonical workspace view capture helpers.
pub(crate) struct ViewCaptureCtx<'a> {
    pub(crate) server: &'a Arc<AppServerState>,
    pub(crate) ws: &'a WorkspaceId,
    pub(crate) user_id: &'a str,
    pub(crate) machine_id: &'a str,
    pub(crate) meta_rev: u64,
    pub(crate) at: &'a Position,
    pub(crate) limit: usize,
    pub(crate) cancel: &'a CancellationToken,
}

/// Captures `Query::WorkspaceCatalog` from `{ws}:wf:workspace`.
pub(crate) async fn capture_workspace_catalog(
    ctx: &ViewCaptureCtx<'_>,
) -> Result<ProjectedViewFrame, NextError> {
    let hub = ctx
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let (ws_c, user_c, machine_c, at_c, cancel_c, meta_rev, limit) = (
        ctx.ws.clone(),
        ctx.user_id.to_owned(),
        ctx.machine_id.to_owned(),
        ctx.at.clone(),
        ctx.cancel.clone(),
        ctx.meta_rev,
        ctx.limit,
    );
    tokio::task::spawn_blocking(move || {
        if cancel_c.is_cancelled() {
            return Err(NextError::Closed);
        }
        let room = RoomKey::flock(format!("{}:wf:workspace", ws_c.0));
        let mut prefixes: Vec<Vec<&str>> = WORKSPACE_CATALOG_PREFIXES
            .iter()
            .map(|p| vec![*p])
            .collect();
        prefixes.push(vec!["gitId", user_c.as_str()]);
        let prefix_refs: Vec<&[&str]> = prefixes.iter().map(Vec::as_slice).collect();
        let raw = scan_room_prefixes(&hub, &ws_c, &room, &prefix_refs)?;
        let projected =
            project_workspace_catalog_rows(&raw, &ws_c.0, &user_c, &machine_c, meta_rev);
        let (window, partial) = slice_window(projected, &at_c, limit);
        let rows = window
            .into_iter()
            .map(|entry| {
                let id = workspace_catalog_row_id(&entry);
                let ver = Revision(stable_row_version(meta_rev, meta_rev, &id));
                ProjectedViewRow {
                    message: Message {
                        id: TurnId(id),
                        version: ver,
                        body: String::new(),
                        detail: Some(RowDetail::WorkspaceCatalog(Box::new(entry))),
                    },
                }
            })
            .collect();
        Ok(ProjectedViewFrame {
            revision: meta_rev,
            rows,
            partial,
        })
    })
    .await
    .map_err(|_| NextError::Unconfirmed)?
}

/// Captures `Query::MachineFlock` from `{ws}:mf:{machine_id}`.
pub(crate) async fn capture_machine_flock(
    ctx: &ViewCaptureCtx<'_>,
    requested_machine_id: &MachineId,
    families: Option<&[String]>,
) -> Result<ProjectedViewFrame, NextError> {
    if requested_machine_id.0 != ctx.machine_id {
        return Err(NextError::Unauthorized);
    }
    let hub = ctx
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let (ws_c, machine_c, families_c, at_c, cancel_c, meta_rev, limit) = (
        ctx.ws.clone(),
        requested_machine_id.clone(),
        families.map(|f| f.to_vec()),
        ctx.at.clone(),
        ctx.cancel.clone(),
        ctx.meta_rev,
        ctx.limit,
    );
    tokio::task::spawn_blocking(move || {
        if cancel_c.is_cancelled() {
            return Err(NextError::Closed);
        }
        let room = RoomKey::flock(format!("{}:mf:{}", ws_c.0, machine_c.0));
        let fam_storage: Vec<String> = match &families_c {
            Some(list) => list.clone(),
            None => DEFAULT_MACHINE_FLOCK_FAMILIES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        };
        let prefix_vecs: Vec<Vec<&str>> = fam_storage.iter().map(|s| vec![s.as_str()]).collect();
        let prefix_refs: Vec<&[&str]> = prefix_vecs.iter().map(Vec::as_slice).collect();
        let raw = scan_room_prefixes(&hub, &ws_c, &room, &prefix_refs)?;
        let projected =
            project_machine_flock_rows(&raw, &machine_c, families_c.as_deref(), meta_rev);
        let (window, partial) = slice_window(projected, &at_c, limit);
        let rows = window
            .into_iter()
            .map(|entry| {
                let id = machine_flock_row_id(&entry);
                let ver = Revision(stable_row_version(meta_rev, meta_rev, &id));
                ProjectedViewRow {
                    message: Message {
                        id: TurnId(id),
                        version: ver,
                        body: String::new(),
                        detail: Some(RowDetail::MachineFlock(Box::new(entry))),
                    },
                }
            })
            .collect();
        Ok(ProjectedViewFrame {
            revision: meta_rev,
            rows,
            partial,
        })
    })
    .await
    .map_err(|_| NextError::Unconfirmed)?
}

/// Captures `Query::Schedules` from `DaemonRuntime` (`AppQuery::ListSchedules`).
pub(crate) async fn capture_schedules(
    ctx: &ViewCaptureCtx<'_>,
    caller: &VerifiedPrincipal,
) -> Result<ProjectedViewFrame, NextError> {
    let runtime = ctx
        .server
        .agent_subsystem
        .active_runtime()
        .ok_or(NextError::Busy)?;
    let response = runtime
        .query_async(
            caller,
            AppQuery::ListSchedules {
                workspace_id: ctx.ws.clone(),
                invoking_session_id: None,
                filter_query: None,
                limit: 128,
                offset: 0,
            },
        )
        .await
        .map_err(|err| map_flock_err(err.kind))?;
    let AppResponse::SchedulesListed { result } = response else {
        return Err(NextError::Unconfirmed);
    };
    let mut rows_out = Vec::new();
    for summary in result.schedules {
        if summary.owner_id.0 != ctx.user_id || summary.machine_id.0 != ctx.machine_id {
            continue;
        }
        let val = serde_json::to_value(&summary).map_err(|_| NextError::Unconfirmed)?;
        if let Some(row) = project_schedule_row(&val) {
            rows_out.push(row);
        }
    }
    let sorted = sort_schedule_rows(rows_out);
    let (window, partial) = slice_window(sorted, ctx.at, ctx.limit);
    let rows = window
        .into_iter()
        .map(|schedule| {
            let id = schedule.schedule_id.clone();
            let ver = Revision(stable_row_version(
                ctx.meta_rev,
                schedule.content_revision,
                &id,
            ));
            ProjectedViewRow {
                message: Message {
                    id: TurnId(id),
                    version: ver,
                    body: String::new(),
                    detail: Some(RowDetail::Schedule(Box::new(schedule))),
                },
            }
        })
        .collect();
    Ok(ProjectedViewFrame {
        revision: ctx.meta_rev,
        rows,
        partial,
    })
}

/// Converts paginated JSON replies from `next/bots.rs` into `ProjectedViewFrame`.
pub(crate) fn finalize_bots_frame(
    items: Vec<Value>,
    meta_rev: u64,
    at: &Position,
    limit: usize,
) -> ProjectedViewFrame {
    let projected: Vec<_> = items.iter().filter_map(project_bot_row).collect();
    let (window, partial) = slice_window(projected, at, limit);
    let rows = window
        .into_iter()
        .map(|bot| {
            let id = bot.id.clone();
            let ver = Revision(stable_row_version(meta_rev, bot.revision, &id));
            ProjectedViewRow {
                message: Message {
                    id: TurnId(id),
                    version: ver,
                    body: String::new(),
                    detail: Some(RowDetail::Bot(Box::new(bot))),
                },
            }
        })
        .collect();
    ProjectedViewFrame {
        revision: meta_rev,
        rows,
        partial,
    }
}

/// Builds the next bounded `next/bots.rs` list query payload.
pub(crate) fn bots_page_request(after: Option<&str>, remaining: usize) -> Value {
    let lim = remaining.clamp(1, MAX_BOT_PAGE_LIMIT);
    match after {
        Some(cursor) => json!({ "action": "list", "after": cursor, "limit": lim }),
        None => json!({ "action": "list", "limit": lim }),
    }
}

/// Loads `ScheduleMetaSnapshot` for optimistic revision checks and `schedule/save` results.
pub(crate) async fn load_schedule_meta(
    server: &Arc<AppServerState>,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    user_id: &str,
    machine_id: &str,
    schedule_id: &str,
) -> Result<Option<ScheduleMetaSnapshot>, NextError> {
    let runtime = server
        .agent_subsystem
        .active_runtime()
        .ok_or(NextError::Busy)?;
    let view = runtime
        .get_local_schedule_definition(caller, ws.clone(), schedule_id.to_owned())
        .await
        .map_err(|err| match err.kind {
            PortErrorKind::NotFound => NextError::Stale,
            PortErrorKind::Forbidden => NextError::Unauthorized,
            other => map_flock_err(other),
        })?;
    let Some(view) = view else {
        return Ok(None);
    };
    if view.record.workspace_id != *ws
        || view.record.author_user_id.0 != user_id
        || view.record.machine_id.0 != machine_id
    {
        return Err(NextError::Unauthorized);
    }
    Ok(Some(ScheduleMetaSnapshot {
        content_revision: view.record.content_revision,
        activation_id: view.record.activation_id,
        definition_fingerprint: view.record.definition_fingerprint,
        last_content_activity_id: view.last_content_activity_id,
    }))
}

pub(crate) async fn capture_interactions_frame(
    host: &crate::next::Host,
    session_id: &SessionId,
    limit: usize,
    reverse: bool,
) -> Result<crate::next::source::Frame, NextError> {
    use crate::next::source::{Frame, nav_row};
    use lody_mobile_projection::next_cursors::Anchor;
    let items = host.list_interactions_canonical(session_id).await?;
    let partial = items.len() > limit;
    let mut list: Vec<_> = items
        .into_iter()
        .take(limit)
        .map(|item| {
            let h = item.binding_token.bytes().fold(0x811c_9dc5u32, |a, b| {
                (a ^ u32::from(b)).wrapping_mul(0x0100_0193)
            });
            Message {
                id: TurnId(item.request_id.clone()),
                version: Revision(h.max(1)),
                body: String::new(),
                detail: Some(RowDetail::Interaction(Box::new(item))),
            }
        })
        .collect();
    if reverse {
        list.reverse();
    }
    let total = list.len();
    let rows = list
        .into_iter()
        .enumerate()
        .map(|(i, m)| {
            let c = (i + 1 < total).then(|| Anchor::List(m.id.0.clone()));
            if reverse {
                nav_row(m, c, None)
            } else {
                nav_row(m, None, c)
            }
        })
        .collect();
    Ok(Frame {
        revision: host.meta.revision(),
        rows,
        partial,
        continuation: None,
    })
}

pub(crate) async fn capture_workspace_view_frame(
    host: &crate::next::Host,
    query: &lody_app_protocol::next::Query,
    at: &Position,
    limit: usize,
) -> Result<crate::next::source::Frame, NextError> {
    use crate::next::source::{Frame, nav_row};
    use lody_app_protocol::next::{MAX_ROWS, Query};
    use lody_mobile_projection::next_cursors::Anchor;
    let meta_rev = host.meta.revision();
    let ctx = ViewCaptureCtx {
        server: &host.server,
        ws: &host.owner.ws,
        user_id: &host.owner.user.0,
        machine_id: &host.owner.machine.0,
        meta_rev,
        at,
        limit,
        cancel: &host.cancel,
    };
    let projected = match query {
        Query::WorkspaceCatalog { .. } => capture_workspace_catalog(&ctx).await?,
        Query::MachineFlock {
            machine_id,
            families,
            ..
        } => capture_machine_flock(&ctx, machine_id, families.as_deref()).await?,
        Query::Schedules { .. } => capture_schedules(&ctx, &host.caller()).await?,
        Query::Bots { .. } => {
            let mut items = Vec::new();
            let mut after: Option<String> = None;
            let cap = limit.clamp(1, usize::from(MAX_ROWS));
            while items.len() < cap {
                let reply = host
                    .bots(bots_page_request(
                        after.as_deref(),
                        cap.saturating_sub(items.len()),
                    ))
                    .await?;
                if let Some(arr) = reply.get("items").and_then(Value::as_array) {
                    items.extend(arr.iter().cloned());
                }
                after = reply
                    .get("next")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                if after.is_none() {
                    break;
                }
            }
            finalize_bots_frame(items, meta_rev, at, limit)
        }
        _ => return Err(NextError::InvalidRequest),
    };
    let reverse = !matches!(at, Position::Head | Position::After(_));
    let mut items = projected.rows;
    if reverse {
        items.reverse();
    }
    let total = items.len();
    let rows = items
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            let c = (i + 1 < total).then(|| Anchor::List(r.message.id.0.clone()));
            if reverse {
                nav_row(r.message, c, None)
            } else {
                nav_row(r.message, None, c)
            }
        })
        .collect();
    Ok(Frame {
        revision: projected.revision,
        rows,
        partial: projected.partial,
        continuation: None,
    })
}

pub(crate) async fn run_workspace_command(
    next: &crate::next::Connection,
    method: &str,
    params: Value,
) -> Result<Value, NextError> {
    let host = next.current_host().ok_or(NextError::Closed)?;
    host.verify().await?;
    let pre_sid = target_session_for_precheck(method, &params);
    let pre_sched = target_schedule_for_precheck(method, &params);
    let mut ctx = CommandContext {
        ws: host.owner.ws.clone(),
        machine_id: host.owner.machine.0.clone(),
        session_revision: pre_sid
            .as_ref()
            .and_then(|s| host.meta.session(&s.0).ok().and_then(|(r, m)| m.map(|_| r))),
        schedule_record: match &pre_sched {
            Some(id) => {
                load_schedule_meta(
                    &host.server,
                    &host.caller(),
                    &host.owner.ws,
                    &host.owner.user.0,
                    &host.owner.machine.0,
                    id,
                )
                .await?
            }
            None => None,
        },
    };
    let mut plan = Box::new(plan_command(method, params, &ctx)?);
    let mut prev: Option<Value> = None;
    for _ in 0..16u8 {
        match step_plan(&mut plan, prev.take(), &ctx)? {
            StepAction::Done(val) => {
                host.verify().await?;
                return Ok(val);
            }
            StepAction::CreateSession {
                session_id,
                title,
                project_id,
                agent_config_id,
            } => {
                let rt = host
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(NextError::Busy)?;
                let (h, sid_c) = (std::sync::Arc::clone(&host), session_id.clone());
                let sid = tokio::task::spawn_blocking(move || {
                    if h.cancel.is_cancelled() {
                        return Err(NextError::Closed);
                    }
                    rt.create_local_roost(
                        &h.caller(),
                        &h.owner.machine,
                        &h.owner.ws,
                        &title,
                        &project_id,
                        &agent_config_id,
                        &sid_c,
                    )
                    .map_err(crate::router_helpers::next_wire::port)
                })
                .await
                .map_err(|_| NextError::Unconfirmed)??;
                loop {
                    let (rev, s) = host
                        .meta
                        .session(&sid.0)
                        .map_err(crate::router_helpers::next_wire::port)?;
                    if s.is_some() {
                        break;
                    }
                    host.meta
                        .changed(rev)
                        .await
                        .map_err(crate::router_helpers::next_wire::port)?;
                }
                prev = Some(json!({ "sessionId": sid }));
            }
            StepAction::Call { domain, payload } => {
                let out = host.dispatch_workspace_domain(domain, payload).await?;
                if let Some(ref s) = pre_sid {
                    ctx.session_revision = host.meta.session(&s.0).ok().map(|(r, _)| r);
                }
                if let Some(ref id) = pre_sched
                    && domain == WorkspaceDomain::Schedule
                {
                    ctx.schedule_record = load_schedule_meta(
                        &host.server,
                        &host.caller(),
                        &host.owner.ws,
                        &host.owner.user.0,
                        &host.owner.machine.0,
                        id,
                    )
                    .await?;
                }
                prev = Some(out);
            }
        }
    }
    Err(NextError::Unconfirmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx() -> CommandContext {
        CommandContext {
            ws: WorkspaceId("lw_test".to_owned()),
            machine_id: "m-1".to_owned(),
            session_revision: Some(5),
            schedule_record: None,
        }
    }

    #[test]
    fn plan_command_rejects_cross_workspace_and_foreign_machine() {
        let ctx = test_ctx();
        let err = plan_command(
            METHOD_SESSION_RENAME,
            json!({
                "workspaceId": "lw_other",
                "sessionId": "s-1",
                "title": "Hi"
            }),
            &ctx,
        );
        assert!(matches!(err, Err(NextError::Unauthorized)));

        let err = plan_command(
            METHOD_PROJECT_REMOVE,
            json!({
                "workspaceId": "lw_test",
                "machineId": "m-foreign",
                "projectId": "p-1"
            }),
            &ctx,
        );
        assert!(matches!(err, Err(NextError::Unauthorized)));
    }

    #[test]
    fn plan_command_maps_unsupported_local_commands_honestly() {
        let ctx = test_ctx();
        for (method, payload) in [
            (
                METHOD_SESSION_DELETE,
                json!({ "workspaceId": "lw_test", "sessionId": "s-1" }),
            ),
            (
                METHOD_SESSION_CREATE_TAB,
                json!({ "workspaceId": "lw_test", "parentSessionId": "s-1", "tabSessionId": "s-2" }),
            ),
            (
                METHOD_SESSION_NEW_CHILD,
                json!({ "workspaceId": "lw_test", "parentSessionId": "s-1", "childSessionId": "s-2" }),
            ),
            (
                METHOD_NAVIGATION_MOVE_SESSION,
                json!({ "workspaceId": "lw_test", "sessionId": "s-1" }),
            ),
            (
                METHOD_NAVIGATION_MOVE_SECTION,
                json!({ "workspaceId": "lw_test", "sectionId": "sec-1" }),
            ),
            (
                METHOD_SESSION_SET_PINNED,
                json!({ "workspaceId": "lw_test", "sessionId": "s-1", "pinned": true, "pinSectionId": "sec-1" }),
            ),
            (
                METHOD_SESSION_BATCH,
                json!({ "workspaceId": "lw_test", "op": "delete", "sessionIds": ["s-1"] }),
            ),
            (
                METHOD_PROJECT_ADD,
                json!({ "workspaceId": "lw_test", "machineId": "m-1" }),
            ),
            (
                METHOD_CATALOG_CREATE,
                json!({ "workspaceId": "lw_test", "kind": "pinSection", "id": "sec-1", "fields": { "label": "Work" } }),
            ),
        ] {
            let err = plan_command(method, payload, &ctx);
            assert!(
                matches!(err, Err(NextError::Unsupported)),
                "{method} must fail with Unsupported"
            );
        }
    }

    #[test]
    fn plan_command_enforces_expected_revision_on_session_rename() {
        let ctx = test_ctx();
        let err = plan_command(
            METHOD_SESSION_RENAME,
            json!({
                "workspaceId": "lw_test",
                "sessionId": "s-1",
                "title": "New",
                "expectedRevision": 99
            }),
            &ctx,
        );
        assert!(matches!(err, Err(NextError::Stale)));
        let ok = plan_command(
            METHOD_SESSION_RENAME,
            json!({
                "workspaceId": "lw_test",
                "sessionId": "s-1",
                "title": "New",
                "expectedRevision": 5
            }),
            &ctx,
        );
        assert!(ok.is_ok());
    }

    #[test]
    fn automation_configure_and_cancel_state_machines_roundtrip() {
        let ctx = test_ctx();
        let mut cfg_plan = plan_command(
            METHOD_AUTOMATION_CONFIGURE,
            json!({
                "workspaceId": "lw_test",
                "sessionId": "s-1",
                "optionKey": "recoverCapacity",
                "value": true,
                "expectedRevision": 3
            }),
            &ctx,
        )
        .expect("plan configure");
        assert!(matches!(
            step_plan(&mut cfg_plan, None, &ctx).expect("step 0"),
            StepAction::Call {
                domain: WorkspaceDomain::Automation,
                ..
            }
        ));
        assert!(matches!(
            step_plan(
                &mut cfg_plan,
                Some(json!({ "settings": { "recoverCapacity": false }, "revisions": { "recoverCapacity": 3 } })),
                &ctx
            )
            .expect("step 1"),
            StepAction::Call { domain: WorkspaceDomain::Automation, .. }
        ));
        let StepAction::Done(out) = step_plan(
            &mut cfg_plan,
            Some(json!({ "revisions": { "recoverCapacity": 4 } })),
            &ctx,
        )
        .expect("step 2") else {
            panic!("expected Done");
        };
        assert_eq!(out["revision"], 4);

        let mut cancel_plan = plan_command(
            METHOD_AUTOMATION_CANCEL,
            json!({
                "workspaceId": "lw_test",
                "waitId": "w-1",
                "sessionId": "s-1"
            }),
            &ctx,
        )
        .expect("plan cancel");
        assert!(matches!(
            step_plan(&mut cancel_plan, None, &ctx).expect("step 0"),
            StepAction::Call {
                domain: WorkspaceDomain::Automation,
                ..
            }
        ));
        let err = step_plan(
            &mut cancel_plan,
            Some(
                json!({ "item": { "sessionId": "s-other", "state": "waiting", "updatedAt": 10 } }),
            ),
            &ctx,
        );
        assert!(matches!(err, Err(NextError::Unauthorized)));
    }
}
