use crate::DaemonRuntime;
use lody_app::AppResponse;
use lody_kernel::{KernelScheduleTrigger, validate_trigger};
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, ScheduleProposalInput,
    ScheduleProposalOutcome, SessionId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
    validate_schedule_identifier, validate_schedule_prompt, validate_schedule_rule,
    validate_schedule_title,
};
use serde_json::{Map, Value, json};

pub(crate) fn ensure_human_schedule_action(
    caller: &VerifiedPrincipal,
    invoking_session_id: Option<&SessionId>,
) -> PortResult<()> {
    if matches!(caller, VerifiedPrincipal::AgentSession { .. }) || invoking_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedule enablement requires a human action",
        ));
    }
    if !caller.has_local_host_authority() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Schedule enablement requires a local host principal",
        ));
    }
    Ok(())
}

fn validate_draft_trigger(draft: &Value) -> PortResult<()> {
    let Some(trigger_val) = draft.get("trigger") else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "draft.trigger is required",
        ));
    };
    let parsed: KernelScheduleTrigger =
        serde_json::from_value(trigger_val.clone()).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid schedule trigger: {e}"),
            )
        })?;
    validate_trigger(&parsed).map_err(|e| PortError::new(PortErrorKind::InvalidInput, e))
}

impl DaemonRuntime {
    fn notify_schedule_change(&self, workspace_id: &WorkspaceId) {
        if let Some(wake) = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.supervisor_wake().cloned())
        {
            wake.notify_one();
        }
    }

    pub(crate) async fn handle_create_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        let Some(local_uid) =
            crate::ts_schedule_runner::verify_pure_local_ts_workspace_owner(self, &workspace_id)
        else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "creating TS schedules is unavailable outside pure-local plaintext workspaces",
            ));
        };
        if local_uid != author.0 {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Schedules can run only on a machine owned by the creator",
            ));
        }
        self.deps.schedule_repo.create_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        )?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_edit_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
        draft: Value,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        validate_draft_trigger(&draft)?;
        self.deps.schedule_repo.edit_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
            &draft,
        )?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_resume_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
        request_id: String,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        if matches!(
            self.resolve_workspace_mode(&workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. } | WorkspaceSecurityMode::Unknown)
        ) {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        let owner_ok =
            crate::ts_schedule_runner::verify_pure_local_ts_workspace_owner(self, &workspace_id);
        if owner_ok.as_deref() != Some(author.0.as_str()) {
            if let Some(existing) = self
                .deps
                .schedule_repo
                .get_schedule(&workspace_id, &valid_sched)?
                && existing.author_user_id != author
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "only the Schedule owner can resume it",
                ));
            }
            if owner_ok.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Schedules can run only on a machine owned by the creator",
                ));
            }
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "resuming TS schedules is unavailable outside pure-local plaintext workspaces",
            ));
        }
        let _changed = self.deps.schedule_repo.resume_schedule(
            &workspace_id,
            &author,
            &valid_sched,
            &valid_req,
        )?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    pub(crate) async fn handle_delete_schedule(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        invoking_session_id: Option<SessionId>,
        schedule_id: String,
    ) -> PortResult<AppResponse> {
        ensure_human_schedule_action(caller, invoking_session_id.as_ref())?;
        let author = self
            .authorize_schedule_caller(caller, &workspace_id, None)
            .await?;
        let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
        self.deps
            .schedule_repo
            .delete_schedule(&workspace_id, &author, &valid_sched)?;
        self.notify_schedule_change(&workspace_id);
        Ok(AppResponse::ScheduleMutated {
            schedule_id: valid_sched,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_propose_schedule_with_options(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        invoking_session_id: &SessionId,
        request_id: String,
        title: String,
        prompt_text: String,
        rule: Value,
        destination: Option<Value>,
        target: Option<Value>,
    ) -> PortResult<ScheduleProposalOutcome> {
        let author = self
            .authorize_schedule_caller(caller, workspace_id, Some(invoking_session_id))
            .await?;
        let valid_req = validate_schedule_identifier("requestId", &request_id)?;
        let valid_title = validate_schedule_title(&title)?;
        validate_schedule_prompt(&prompt_text)?;
        validate_schedule_rule(&rule)?;
        let normalized_destination = match destination {
            None | Some(Value::Null) => None,
            Some(raw) => Some(validate_proposal_destination(&raw)?),
        };
        let normalized_target = match target {
            None | Some(Value::Null) => None,
            Some(raw) => Some(validate_proposal_target(&raw)?),
        };

        let outcome = self
            .deps
            .schedule_repo
            .propose_schedule(&ScheduleProposalInput {
                workspace_id: workspace_id.clone(),
                invoking_session_id: invoking_session_id.clone(),
                author: author.clone(),
                request_id: valid_req.clone(),
                title: valid_title.clone(),
                prompt_text: prompt_text.clone(),
                rule: rule.clone(),
            })?;

        if (normalized_destination.is_some() || normalized_target.is_some())
            && let Some(dp) = self
                .data_plane_slot
                .read()
                .clone()
                .or_else(|| self.data_plane.clone())
        {
            let registry_room = DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:sr", workspace_id.0),
            };
            let existing = dp.flock_get_value(
                workspace_id,
                &registry_room,
                &["proposal", &outcome.proposal_id],
            )?;
            let mut card = match existing {
                Some(Value::Object(map)) => map,
                _ => {
                    let mut map = Map::new();
                    map.insert("kind".into(), json!("schedule_proposal"));
                    map.insert("proposalId".into(), json!(outcome.proposal_id));
                    map.insert("workspaceId".into(), json!(workspace_id.0));
                    map.insert("invokingSessionId".into(), json!(invoking_session_id.0));
                    map.insert("authorUserId".into(), json!(author.0));
                    map.insert("requestId".into(), json!(valid_req));
                    map.insert("title".into(), json!(valid_title));
                    map.insert("promptText".into(), json!(prompt_text));
                    map.insert("rule".into(), rule);
                    map.insert("status".into(), json!(outcome.status));
                    map
                }
            };
            let mut changed = false;
            if let Some(dest) = normalized_destination
                && !card.contains_key("destination")
            {
                card.insert("destination".into(), dest);
                changed = true;
            }
            if let Some(tgt) = normalized_target
                && !card.contains_key("target")
            {
                card.insert("target".into(), tgt);
                changed = true;
            }
            if changed {
                let card_val = Value::Object(card);
                dp.flock_put_batch(
                    workspace_id,
                    &registry_room,
                    &[(&["proposal", &outcome.proposal_id], &card_val)],
                )?;
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(&workspace_id.0, registry_room);
                }
            }
        }

        Ok(outcome)
    }
}

fn validate_proposal_destination(raw: &Value) -> PortResult<Value> {
    let Some(obj) = raw.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "destination must be an object",
        ));
    };
    let kind = obj.get("kind").and_then(Value::as_str).ok_or_else(|| {
        PortError::new(PortErrorKind::InvalidInput, "destination.kind is required")
    })?;
    match kind {
        "new_session" | "own_session" => {
            if obj.len() != 1 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("destination.{kind} does not accept extra fields"),
                ));
            }
            Ok(json!({ "kind": kind }))
        }
        "existing_session" => {
            for key in obj.keys() {
                if !matches!(key.as_str(), "kind" | "sessionId") {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Unrecognized key in destination: '{key}'"),
                    ));
                }
            }
            let session_id = obj
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "destination.sessionId is required for existing_session",
                    )
                })?;
            Ok(json!({ "kind": "existing_session", "sessionId": session_id }))
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Invalid destination.kind '{other}': expected new_session, own_session, or existing_session"
            ),
        )),
    }
}

fn validate_proposal_target(raw: &Value) -> PortResult<Value> {
    let Some(obj) = raw.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "target must be an object",
        ));
    };
    let mut out = Map::new();
    for (key, val) in obj {
        match key.as_str() {
            "agentConfigId" | "agentRoleId" | "machineId" | "projectId" => {
                let s = val.as_str().filter(|s| !s.is_empty()).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("target.{key} must be a non-empty string"),
                    )
                })?;
                out.insert(key.clone(), json!(s));
            }
            "project" => {
                if !val.is_object() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "target.project must be an object",
                    ));
                }
                out.insert("project".into(), val.clone());
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Unrecognized key in target: '{other}'"),
                ));
            }
        }
    }
    Ok(Value::Object(out))
}
