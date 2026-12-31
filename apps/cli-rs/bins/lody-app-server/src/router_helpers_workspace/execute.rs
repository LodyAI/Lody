#![forbid(unsafe_code)]

//! Step execution and finalization for canonical §3.5 workspace mutation commands.

use super::navigation::{execute_move_section, execute_move_session};
use super::plan::{
    map_batch_op, mutation_operation_id, plan_command, target_schedule_for_precheck,
    target_session_for_precheck, to_value,
};
use super::views::load_schedule_meta;
use super::{CommandContext, CommandMeta, CommandPlan, StepAction, WorkspaceDomain};
use lody_app_protocol::next::{Error as NextError, SessionId};
use lody_app_protocol::workspace_commands::{
    AgentDeleteResult, AgentRenameResult, AgentSelectSessionModelResult, AutomationCancelResult,
    AutomationConfigureResult, CatalogCreateResult, CatalogDeleteResult, CatalogUpdateResult,
    ProjectAddResult, ProjectRemoveResult, ProviderAuthenticateResult, ProviderInstallResult,
    ProviderProbeResult, ScheduleRunResult, ScheduleSaveResult, SessionBatchItemOutcome,
    SessionBatchResult, SessionCreateResult, SessionCreateTabResult, SessionRenameResult,
    SessionSetArchivedResult, SessionSetPinnedResult, SettingsChangeResult,
};
use lody_app_protocol::{
    METHOD_CATALOG_CREATE, METHOD_CATALOG_DELETE, METHOD_CATALOG_UPDATE,
    METHOD_NAVIGATION_MOVE_SECTION, METHOD_NAVIGATION_MOVE_SESSION, METHOD_PROJECT_ADD,
    METHOD_PROVIDER_AUTHENTICATE, METHOD_PROVIDER_INSTALL, METHOD_PROVIDER_PROBE,
    METHOD_SCHEDULE_RUN, METHOD_SESSION_CREATE_TAB, METHOD_SESSION_RENAME,
    METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_PINNED, METHOD_SETTINGS_CHANGE,
};
use serde_json::{Map, Value, json};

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
        METHOD_SESSION_CREATE_TAB => to_value(&SessionCreateTabResult {
            parent_session_id: meta.session_id.clone().ok_or(NextError::Unconfirmed)?,
            tab_session_id: meta.tab_session_id.clone().ok_or(NextError::Unconfirmed)?,
            created: true,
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

pub(crate) async fn run_workspace_command(
    next: &crate::next::Connection,
    method: &str,
    params: Value,
) -> Result<Value, NextError> {
    let host = next.current_host().ok_or(NextError::Closed)?;
    host.verify().await?;
    if method == METHOD_NAVIGATION_MOVE_SECTION {
        return execute_move_section(&host, params).await;
    }
    if method == METHOD_NAVIGATION_MOVE_SESSION {
        return execute_move_session(&host, params).await;
    }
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
