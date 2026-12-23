use crate::hub::{LoroEngineHub, map_v2_err, value_to_wire, wire_to_value};
use crate::session_loro::{
    list_session_meta_snapshots_paged, meta_fields_to_snapshot, read_session_meta_fields,
    resolve_session_pull_request_links, write_session_meta_entry,
};
use lody_ports::{
    DataPlaneRoom, EnginePort, EpochKeyMaterial, LocalProjectId, MachineId, MachineSignTurnRequest,
    MachineSignedTurnIntent, PortError, PortErrorKind, PortResult, QueuedDraftItem,
    SessionDocAutomationTurnProbe, SessionId, SessionMetaSnapshot, SessionRunStatus, TurnId,
    WorkspaceId, WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncOutcome, WorkspaceSecurityMode,
};
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, JsonValue, PathSeg};
use loro_repo_engine::{
    ClientRequest, DocRootContainerKind, RemoteConfig, RepoError, RoomKey, RpcResult,
};
use loro_repo_types::{WirePatch, WirePath};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

/// Upper-layer ECDSA-P384 `ExecutionIntentV2` authority injected into [`RepoEngineClient`].
pub trait ExecutionIntentAuthority: Send + Sync {
    fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent>;

    fn sign_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<String>;

    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        stored_record: &Value,
    ) -> PortResult<bool>;
}

pub struct RepoEngineClient {
    hub: Arc<LoroEngineHub>,
    socket_path: Option<PathBuf>,
    intent_authority: Option<Arc<dyn ExecutionIntentAuthority>>,
}

fn session_doc_room(session_id: &SessionId) -> RoomKey {
    RoomKey::doc(format!("session-{}", session_id.0))
}

fn schedule_doc_room(schedule_id: &str) -> RoomKey {
    RoomKey::doc(format!("schedule-{schedule_id}"))
}

fn session_root_containers() -> BTreeMap<String, DocRootContainerKind> {
    BTreeMap::from([
        ("mq".to_string(), DocRootContainerKind::MovableList),
        ("meta".to_string(), DocRootContainerKind::Map),
    ])
}

impl RepoEngineClient {
    pub fn new(hub: Arc<LoroEngineHub>) -> Self {
        Self {
            hub,
            socket_path: None,
            intent_authority: None,
        }
    }

    pub fn with_socket_path(mut self, socket_path: Option<PathBuf>) -> Self {
        self.socket_path = socket_path;
        self
    }

    pub fn with_intent_authority(mut self, authority: Arc<dyn ExecutionIntentAuthority>) -> Self {
        self.intent_authority = Some(authority);
        self
    }

    pub fn hub(&self) -> &Arc<LoroEngineHub> {
        &self.hub
    }

    pub fn socket_path(&self) -> Option<&PathBuf> {
        self.socket_path.as_ref()
    }

    pub fn enqueue_draft(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        draft: &QueuedDraftItem,
    ) -> PortResult<()> {
        let room = session_doc_room(session_id);
        self.hub
            .ensure_room(workspace_id, &room, session_root_containers())?;
        let current = self.read_session_mq(workspace_id, &room)?;
        let item_val = serde_json::to_value(draft)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let wire_item = value_to_wire(&item_val)?;
        let patch = JsonPatch::from(vec![JsonOp::ArrSplice {
            path: JsonPath::from(vec![PathSeg::Key("mq".to_string())]),
            at: current.len(),
            del: 0,
            items: vec![wire_item.0],
        }]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: session_root_containers(),
            doc_schema: None,
        })?);
        self.hub.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{}", session_id.0),
            },
        );
        Ok(())
    }

    pub fn record_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<()> {
        let Some(authority) = &self.intent_authority else {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        };
        let e2ee_intent = authority.sign_schedule_authorization(
            workspace_id,
            schedule_id,
            definition_fingerprint,
            target_machine_id,
            message_id,
        )?;
        let record = json!({
            "scheduleId": schedule_id,
            "definitionFingerprint": definition_fingerprint,
            "kind": "definition",
            "targetMachineId": target_machine_id,
            "messageId": message_id,
            "e2eeIntent": e2ee_intent,
        });
        let room = schedule_doc_room(schedule_id);
        let roots = BTreeMap::from([(
            "scheduleAuthorizations".to_string(),
            DocRootContainerKind::Map,
        )]);
        self.hub.ensure_room(workspace_id, &room, roots.clone())?;
        let wire = value_to_wire(&record)?;
        let patch = JsonPatch::from(vec![JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("scheduleAuthorizations".to_string()),
                PathSeg::Key(definition_fingerprint.to_string()),
            ]),
            value: wire.0,
        }]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: roots,
            doc_schema: None,
        })?);
        Ok(())
    }

    fn read_session_mq(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<Vec<QueuedDraftItem>> {
        match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            path: WirePath(JsonPath::from(vec![PathSeg::Key("mq".to_string())])),
        }) {
            Ok(RpcResult::DocSnapshot { value, .. }) => {
                let sv = wire_to_value(&value)?;
                match sv {
                    Value::Array(items) => {
                        let mut out = Vec::with_capacity(items.len());
                        for item in items {
                            if let Ok(parsed) = serde_json::from_value::<QueuedDraftItem>(item) {
                                out.push(parsed);
                            }
                        }
                        Ok(out)
                    }
                    _ => Ok(Vec::new()),
                }
            }
            Ok(_) => Ok(Vec::new()),
            Err(RepoError::RoomNotFound(_)) => Ok(Vec::new()),
            Err(err) => Err(map_v2_err(err)),
        }
    }
}

impl EnginePort for RepoEngineClient {
    fn is_connected(&self) -> bool {
        true
    }

    fn read_workspace_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        Ok(self.hub.workspace_security_mode(workspace_id))
    }

    fn read_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<SessionMetaSnapshot>> {
        let Some(fields) = read_session_meta_fields(&self.hub, workspace_id, &session_id.0)? else {
            return Ok(None);
        };
        Ok(Some(meta_fields_to_snapshot(
            workspace_id,
            &session_id.0,
            &fields,
        )))
    }

    fn read_project_group_local_projects(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        machine_id: &MachineId,
    ) -> PortResult<Vec<LocalProjectId>> {
        crate::project_group_scope::local_projects(&self.hub, workspace_id, session_id, machine_id)
    }

    fn read_effective_linked_pull_requests(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<Vec<lody_ports::SessionPullRequestLink>>> {
        let Some(fields) = read_session_meta_fields(&self.hub, workspace_id, &session_id.0)? else {
            return Ok(None);
        };
        let own = resolve_session_pull_request_links(&fields);
        if !own.is_empty() {
            return Ok(Some(own));
        }
        let Some(parent) = fields
            .get("parentSessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|parent| !parent.is_empty())
        else {
            return Ok(Some(Vec::new()));
        };
        let Some(parent_fields) = read_session_meta_fields(&self.hub, workspace_id, parent)? else {
            return Ok(None);
        };
        Ok(Some(resolve_session_pull_request_links(&parent_fields)))
    }

    fn list_session_metas(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<SessionMetaSnapshot>> {
        list_session_meta_snapshots_paged(&self.hub, workspace_id)
    }

    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
        let mut fields = BTreeMap::new();
        fields.insert("id".to_string(), Value::String(meta.session_id.0.clone()));
        fields.insert(
            "machineId".to_string(),
            Value::String(meta.owner_machine_id.0.clone()),
        );
        fields.insert(
            "userId".to_string(),
            Value::String(meta.owner_user_id.0.clone()),
        );
        fields.insert(
            "rootSessionId".to_string(),
            Value::String(meta.root_session_id.0.clone()),
        );
        if let Some(pid) = &meta.local_project_id {
            let mut project_obj = match read_session_meta_fields(
                &self.hub,
                &meta.workspace_id,
                &meta.session_id.0,
            )? {
                Some(existing) => existing
                    .get("project")
                    .and_then(Value::as_object)
                    .filter(|obj| {
                        obj.get("localProjectId")
                            .or_else(|| obj.get("id"))
                            .and_then(Value::as_str)
                            == Some(pid.0.as_str())
                    })
                    .cloned()
                    .unwrap_or_default(),
                None => serde_json::Map::new(),
            };
            project_obj
                .entry("kind".to_string())
                .or_insert_with(|| Value::String("local".to_string()));
            project_obj.insert("localProjectId".to_string(), Value::String(pid.0.clone()));
            fields.insert("project".to_string(), Value::Object(project_obj));
        }
        fields.insert(
            "baseBranch".to_string(),
            meta.base_branch
                .as_deref()
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null),
        );
        fields.insert(
            "title".to_string(),
            meta.title
                .as_deref()
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null),
        );
        let status_type = match meta.status {
            SessionRunStatus::Idle => "idle",
            SessionRunStatus::Preparing => "preparing",
            SessionRunStatus::Running => "running",
            SessionRunStatus::Settling => "settling",
            SessionRunStatus::Archived => "archived",
        };
        fields.insert("status".to_string(), json!({ "type": status_type }));
        fields.insert(
            "isArchived".to_string(),
            Value::Bool(matches!(meta.status, SessionRunStatus::Archived)),
        );
        fields.insert("queuePaused".to_string(), Value::Bool(meta.queue_paused));
        fields.insert("queuedCount".to_string(), json!(meta.queued_count));
        fields.insert(
            "agentConfigId".to_string(),
            meta.agent_config_id
                .as_deref()
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null),
        );
        fields.insert(
            "agentConfigFingerprint".to_string(),
            meta.agent_config_fingerprint
                .as_deref()
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null),
        );
        fields.insert(
            "latestUserMsgId".to_string(),
            meta.latest_user_msg_id
                .as_ref()
                .map(|id| Value::String(id.0.clone()))
                .unwrap_or(Value::Null),
        );
        fields.insert(
            "lastHandledUserMsgId".to_string(),
            meta.last_handled_user_msg_id
                .as_ref()
                .map(|id| Value::String(id.0.clone()))
                .unwrap_or(Value::Null),
        );
        fields.insert(
            "pullRequests".to_string(),
            serde_json::to_value(&meta.linked_pull_requests)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        );
        write_session_meta_entry(
            &self.hub,
            &meta.workspace_id,
            &meta.session_id.0,
            !meta.deleted,
            &fields,
        )?;
        self.hub
            .notify_push_sink(&meta.workspace_id.0, DataPlaneRoom::Meta);
        Ok(())
    }

    fn promote_next_queued_draft(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        Err(PortError::capability_unavailable("promoteNextQueuedDraft"))
    }

    fn is_message_queue_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<bool> {
        if self
            .read_session_meta(workspace_id, session_id)?
            .is_some_and(|meta| meta.queue_paused)
        {
            return Ok(true);
        }
        let room = session_doc_room(session_id);
        match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room,
            path: WirePath(JsonPath::from(vec![
                PathSeg::Key("meta".to_string()),
                PathSeg::Key("queuePaused".to_string()),
            ])),
        }) {
            Ok(RpcResult::DocSnapshot { value, .. }) => {
                Ok(wire_to_value(&value)?.as_bool() == Some(true))
            }
            Ok(_) | Err(RepoError::RoomNotFound(_) | RepoError::InvalidPatch(_)) => Ok(false),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    fn set_message_queue_paused(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        paused: bool,
    ) -> PortResult<()> {
        let room = session_doc_room(session_id);
        self.hub
            .ensure_room(workspace_id, &room, session_root_containers())?;
        let patch = JsonPatch::from(vec![JsonOp::Set {
            path: JsonPath::from(vec![
                PathSeg::Key("meta".to_string()),
                PathSeg::Key("queuePaused".to_string()),
            ]),
            value: JsonValue::Bool(paused),
        }]);
        drop(self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: session_root_containers(),
            doc_schema: None,
        })?);
        self.hub.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{}", session_id.0),
            },
        );
        if let Some(mut meta) = self.read_session_meta(workspace_id, session_id)? {
            meta.queue_paused = paused;
            self.upsert_session_meta(&meta)?;
        }
        Ok(())
    }

    fn install_workspace_epoch_keys(
        &self,
        workspace_id: &WorkspaceId,
        keys: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        self.hub.install_epoch_keys(workspace_id, keys)
    }

    fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent> {
        let Some(authority) = &self.intent_authority else {
            return Err(PortError::capability_unavailable("e2eeMachineInputSigning"));
        };
        authority.sign_machine_turn_intent(request)
    }

    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
    ) -> PortResult<bool> {
        if self.hub.workspace_e2ee_state(workspace_id).is_none() {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        }
        let room = schedule_doc_room(schedule_id);
        let snap = match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room,
            path: WirePath(JsonPath::from(vec![PathSeg::Key(
                "scheduleAuthorizations".to_string(),
            )])),
        }) {
            Ok(RpcResult::DocSnapshot { value, .. }) => wire_to_value(&value)?,
            Ok(_) | Err(RepoError::RoomNotFound(_)) => return Ok(false),
            Err(err) => return Err(map_v2_err(err)),
        };
        let Some(record) = snap
            .as_object()
            .and_then(|map| map.get(definition_fingerprint))
        else {
            return Ok(false);
        };
        // Reject legacy v1 records (signerPubkeyHex / signatureHex without e2eeIntent) strictly.
        if record
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        {
            return Ok(false);
        }
        let Some(authority) = &self.intent_authority else {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        };
        authority.verify_schedule_authorization(
            workspace_id,
            schedule_id,
            definition_fingerprint,
            record,
        )
    }

    fn configure_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        config: &WorkspaceRemoteSyncConfig,
    ) -> PortResult<()> {
        let remote = RemoteConfig {
            remote_id: config.remote_id.clone(),
            base_url: config.sync_url.clone(),
            encrypted: config.encrypted,
            bucket: Some(crate::lody_routes::LODY_STREAMS_BUCKET_ID.to_string()),
            space: None,
            snapshot_zstd: true,
            paused: false,
            auth_token: Some(config.auth_token.clone()),
            routes: crate::lody_routes::lody_workspace_routes(&workspace_id.0),
            shard_urls: None,
            aad_domain: config.aad_domain.clone(),
        };
        self.hub.configure_remote(workspace_id, remote)
    }

    fn sync_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        remote_id: &str,
    ) -> PortResult<WorkspaceRemoteSyncOutcome> {
        self.hub.sync_remote(workspace_id, remote_id)
    }

    fn remove_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        remote_id: &str,
    ) -> PortResult<()> {
        self.hub.remove_remote(workspace_id, remote_id)
    }

    fn probe_session_doc_automation_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        receipt_id: &str,
        turn_id: &TurnId,
    ) -> PortResult<Option<SessionDocAutomationTurnProbe>> {
        crate::session_read::probe_session_doc_automation_turn(
            &self.hub,
            workspace_id,
            &session_id.0,
            receipt_id,
            &turn_id.0,
        )
    }
}
