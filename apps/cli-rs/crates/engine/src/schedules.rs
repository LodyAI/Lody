use crate::hub::{LoroEngineHub, value_to_wire};
use crate::intent::hex_encode;
use lody_ports::{
    PortError, PortErrorKind, PortResult, ScheduleEditPatch, ScheduleProposalInput,
    ScheduleProposalOutcome, ScheduleRecord, ScheduleRepoPort, SessionId, UserId, WorkspaceId,
    validate_schedule_identifier, validate_schedule_prompt, validate_schedule_rule,
    validate_schedule_title,
};
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, PathSeg};
use loro_repo_engine::{ClientRequest, DocRootContainerKind, RoomKey};
use loro_repo_types::WirePatch;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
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
    format!("prop_{}", &hex_encode(&hasher.finalize())[..16])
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
        let _ = self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: record.workspace_id.0.clone(),
            room: doc_room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: roots,
            doc_schema: None,
        })?;
        Ok(())
    }

    pub fn is_tombstoned(&self, workspace_id: &WorkspaceId, schedule_id: &str) -> PortResult<bool> {
        let registry = schedule_registry_room(workspace_id);
        Ok(self
            .hub
            .flock_get_optional(workspace_id, &registry, &["tombstone", schedule_id])?
            .is_some())
    }
}

impl ScheduleRepoPort for EngineScheduleRepo {
    fn list_schedules(
        &self,
        workspace_id: &WorkspaceId,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> PortResult<Vec<ScheduleRecord>> {
        let registry = schedule_registry_room(workspace_id);
        let rows = self
            .hub
            .flock_scan_prefix(workspace_id, &registry, &["schedule"])?;
        let needle = query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_ascii_lowercase);
        let mut records = Vec::new();
        for (_key, val) in rows {
            let Ok(rec) = serde_json::from_value::<ScheduleRecord>(val) else {
                continue;
            };
            if self.is_tombstoned(workspace_id, &rec.schedule_id)? {
                continue;
            }
            if let Some(ref q) = needle {
                let matched = rec.schedule_id.to_ascii_lowercase().contains(q)
                    || rec.title.to_ascii_lowercase().contains(q)
                    || rec.prompt_text.to_ascii_lowercase().contains(q);
                if !matched {
                    continue;
                }
            }
            records.push(rec);
        }
        records.sort_by(|a, b| a.schedule_id.cmp(&b.schedule_id));
        let capped_limit = limit.clamp(1, 200);
        Ok(records
            .into_iter()
            .skip(offset)
            .take(capped_limit)
            .collect())
    }

    fn get_schedule(
        &self,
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
        let rec = serde_json::from_value::<ScheduleRecord>(val)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(Some(rec))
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
            let _ = validate_schedule_title(title)?;
        }
        if let Some(ref prompt) = patch.prompt_text {
            validate_schedule_prompt(prompt)?;
        }
        if let Some(ref rule) = patch.rule {
            validate_schedule_rule(rule)?;
        }
        let Some(existing) = self.get_schedule(workspace_id, &schedule_id)? else {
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
        let _ = validate_schedule_identifier("requestId", request_id)?;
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
        record.enabled = false;
        record.content_revision = record.content_revision.saturating_add(1);
        self.upsert_schedule(&record)?;
        Ok(true)
    }
}
