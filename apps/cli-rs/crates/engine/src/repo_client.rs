use crate::hub::{LoroEngineHub, map_v2_err, value_to_wire, wire_to_value};
use crate::session_loro::{
    list_session_meta_fields, read_session_meta_fields, write_session_meta_entry,
};
use lody_ports::{
    DataPlaneRoom, EnginePort, EpochKeyMaterial, LocalProjectId, MachineId, MachineSignTurnRequest,
    MachineSignedTurnIntent, PortError, PortErrorKind, PortResult, QueuedDraftItem,
    SessionDocAutomationTurnProbe, SessionId, SessionMetaSnapshot, SessionPullRequestLink,
    SessionRunStatus, TurnId, UserId, WorkspaceId, WorkspaceRemoteSyncConfig,
    WorkspaceRemoteSyncOutcome, WorkspaceSecurityMode,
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

fn pull_request_url_key(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let (scheme, rest_with_query) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    let without_frag = rest_with_query.split(['?', '#']).next()?;
    let (host_port, path) = without_frag.split_once('/')?;
    let host_lower = host_port
        .split(':')
        .next()
        .unwrap_or(host_port)
        .to_ascii_lowercase();
    if scheme_lower == "https" && host_lower == "github.com" {
        let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() >= 3
            && segs[2] == "pull"
            && let Some(num_str) = segs.get(3)
            && let Ok(num) = num_str.parse::<u64>()
            && num > 0
            && segs[0] != "."
            && segs[0] != ".."
            && segs[1] != "."
            && segs[1] != ".."
        {
            return Some(format!(
                "https://github.com/{}/{}/pull/{num}",
                segs[0].to_ascii_lowercase(),
                segs[1].to_ascii_lowercase()
            ));
        }
    }
    if (scheme_lower == "https" || scheme_lower == "http")
        && let Some((before_mr, after_mr)) = path.split_once("/-/merge_requests/")
    {
        let num_seg = after_mr.split('/').next().unwrap_or("");
        if let Ok(num) = num_seg.parse::<u64>()
            && num > 0
        {
            let repo_segs: Vec<&str> = before_mr
                .split('/')
                .filter(|s| !s.is_empty() && *s != "." && *s != "..")
                .collect();
            if !repo_segs.is_empty() {
                return Some(format!(
                    "{scheme_lower}://{}/{}/-/merge_requests/{num}",
                    host_port.to_ascii_lowercase(),
                    repo_segs.join("/").to_ascii_lowercase()
                ));
            }
        }
    }
    None
}

fn is_pull_request_unlinked(fields: &serde_json::Map<String, Value>, url: &str) -> bool {
    let Some(key) = pull_request_url_key(url) else {
        return false;
    };
    let field_name = format!("prLink:{key}");
    let Some(obj) = fields.get(&field_name).and_then(Value::as_object) else {
        return false;
    };
    let k = obj.get("k").and_then(Value::as_str);
    let o = obj.get("o").and_then(Value::as_str);
    let t_valid = obj
        .get("t")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite);
    k == Some("u") && matches!(o, Some("s" | "u" | "a")) && t_valid
}

fn read_pull_request_lifecycle_status(
    fields: &serde_json::Map<String, Value>,
    url: &str,
) -> Option<String> {
    let key = pull_request_url_key(url)?;
    let mut best: Option<(i64, String)> = None;
    for source in ["machine", "webhook"] {
        let field_name = format!("prLifecycle:{source}:{key}");
        let Some(obj) = fields.get(&field_name).and_then(Value::as_object) else {
            continue;
        };
        let Some(s) = obj
            .get("s")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "draft" | "open" | "closed" | "merged"))
        else {
            continue;
        };
        let Some(u) = obj.get("u").and_then(Value::as_i64).filter(|u| *u > 0) else {
            continue;
        };
        if best.as_ref().is_none_or(|(best_u, _)| u > *best_u) {
            best = Some((u, s.to_string()));
        }
    }
    best.map(|(_, s)| s)
}

fn parse_pull_request_links_array(val: &Value) -> Vec<SessionPullRequestLink> {
    let Some(items) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(url) = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(status) = obj
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        out.push(SessionPullRequestLink {
            url: url.to_string(),
            status: status.to_string(),
        });
    }
    out
}

fn resolve_session_pull_request_links(
    fields: &serde_json::Map<String, Value>,
) -> Vec<SessionPullRequestLink> {
    if let Some(prs_val) = fields.get("pullRequests").filter(|v| !v.is_null()) {
        return parse_pull_request_links_array(prs_val)
            .into_iter()
            .filter(|pr| !is_pull_request_unlinked(fields, &pr.url))
            .map(|mut pr| {
                if let Some(lifecycle_status) = read_pull_request_lifecycle_status(fields, &pr.url)
                {
                    pr.status = lifecycle_status;
                }
                pr
            })
            .collect();
    }
    fields
        .get("linkedPullRequests")
        .filter(|v| !v.is_null())
        .map(parse_pull_request_links_array)
        .unwrap_or_default()
}

fn meta_fields_to_snapshot(
    workspace_id: &WorkspaceId,
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
) -> SessionMetaSnapshot {
    let str_field = |key: &str| {
        fields
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    let is_archived_field = fields.get("isArchived").and_then(Value::as_bool);
    let is_archived = is_archived_field.unwrap_or(false);
    let status = if is_archived {
        SessionRunStatus::Archived
    } else {
        match fields
            .get("status")
            .and_then(|v| v.get("type").or(Some(v)))
            .and_then(Value::as_str)
        {
            Some("preparing") => SessionRunStatus::Preparing,
            Some("running") => SessionRunStatus::Running,
            Some("settling") => SessionRunStatus::Settling,
            Some("archived") if is_archived_field != Some(false) => SessionRunStatus::Archived,
            _ => SessionRunStatus::Idle,
        }
    };
    let local_project_id = fields
        .get("project")
        .filter(|p| {
            p.get("kind")
                .or_else(|| p.get("type"))
                .and_then(Value::as_str)
                == Some("local")
        })
        .and_then(|p| p.get("localProjectId").or_else(|| p.get("id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| LocalProjectId(s.to_string()));
    let linked_pull_requests = resolve_session_pull_request_links(fields);
    let root_session_id = str_field("rootSessionId").unwrap_or_else(|| session_id.to_string());
    let queued_count = fields
        .get("queuedCount")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0);
    SessionMetaSnapshot {
        workspace_id: workspace_id.clone(),
        session_id: SessionId(session_id.to_string()),
        root_session_id: SessionId(root_session_id),
        owner_user_id: UserId(str_field("userId").unwrap_or_else(|| "local-host".to_string())),
        owner_machine_id: MachineId(str_field("machineId").unwrap_or_default()),
        deleted: false,
        local_project_id,
        base_branch: str_field("baseBranch"),
        title: str_field("title"),
        status,
        queue_paused: fields
            .get("queuePaused")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        queued_count,
        agent_config_id: str_field("agentConfigId"),
        agent_config_fingerprint: str_field("agentConfigFingerprint"),
        latest_user_msg_id: str_field("latestUserMsgId").map(TurnId),
        last_handled_user_msg_id: str_field("lastHandledUserMsgId").map(TurnId),
        linked_pull_requests,
    }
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

    fn list_session_metas(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<SessionMetaSnapshot>> {
        Ok(list_session_meta_fields(&self.hub, workspace_id)?
            .into_iter()
            .map(|(sid, fields)| meta_fields_to_snapshot(workspace_id, &sid, &fields))
            .collect())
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
