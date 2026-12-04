use crate::hub::{LoroEngineHub, map_v2_err, value_to_wire, wire_to_value};
use crate::intent::{
    E2EE_INTENT_KIND_MACHINE_INPUT, E2EE_INTENT_KIND_SCHEDULE_DECLARATION, ExecutionIntentInput,
    canonical_schedule_digest, canonical_turn_content_digest, hex_decode_exact, hex_encode,
    sign_execution_intent, verify_execution_intent,
};
use lody_ports::{
    EnginePort, EpochKeyMaterial, LocalProjectId, LoroMetaSessionInfo, MachineId,
    MachineSignTurnRequest, MachineSignedTurnIntent, PortError, PortErrorKind, PortResult,
    QueuedDraftItem, SessionId, SessionMetaSnapshot, SessionRunStatus, TurnId, UserId, WorkspaceId,
    WorkspaceRemoteSyncConfig, WorkspaceRemoteSyncOutcome, WorkspaceSecurityMode,
};
use loro_json_patch::{JsonOp, JsonPatch, JsonPath, JsonValue, PathSeg};
use loro_repo_engine::{
    ClientRequest, DocRootContainerKind, RemoteConfig, RoomKey, RpcResult, V2Error,
};
use loro_repo_types::{WirePatch, WirePath};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

pub struct RepoEngineClient {
    hub: Arc<LoroEngineHub>,
    socket_path: Option<PathBuf>,
}

fn session_doc_room(session_id: &SessionId) -> RoomKey {
    RoomKey::doc(format!("session-{}", session_id.0))
}

fn schedule_doc_room(schedule_id: &str) -> RoomKey {
    RoomKey::doc(format!("schedule-{schedule_id}"))
}

fn meta_info_to_snapshot(
    workspace_id: &WorkspaceId,
    info: LoroMetaSessionInfo,
) -> SessionMetaSnapshot {
    let status = if info.is_archived {
        SessionRunStatus::Archived
    } else {
        SessionRunStatus::Idle
    };
    SessionMetaSnapshot {
        workspace_id: workspace_id.clone(),
        session_id: SessionId(info.session_id.clone()),
        root_session_id: SessionId(info.session_id),
        owner_user_id: UserId(
            info.owner_user_id
                .unwrap_or_else(|| "local-host".to_string()),
        ),
        owner_machine_id: MachineId(info.machine_id),
        deleted: false,
        local_project_id: info.local_project_id.map(LocalProjectId),
        base_branch: None,
        title: None,
        status,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: info.agent_config_id,
        agent_config_fingerprint: None,
        latest_user_msg_id: info.latest_user_msg_id.map(TurnId),
        last_handled_user_msg_id: info.last_handled_user_msg_id.map(TurnId),
        linked_pull_requests: Vec::new(),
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
        }
    }

    pub fn with_socket_path(mut self, socket_path: Option<PathBuf>) -> Self {
        self.socket_path = socket_path;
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
        let _ = self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: session_root_containers(),
            doc_schema: None,
        })?;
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
        let Some((signing_key, genesis)) = self.hub.workspace_signing_key(workspace_id) else {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        };
        let digest = canonical_schedule_digest(definition_fingerprint);
        let sig = sign_execution_intent(
            &signing_key,
            &ExecutionIntentInput {
                kind: E2EE_INTENT_KIND_SCHEDULE_DECLARATION,
                genesis: &genesis,
                workspace_id: &workspace_id.0,
                target_machine_id,
                scope: schedule_id,
                message_id,
                content_digest: &digest,
            },
        )?;
        let signer_hex = hex_encode(signing_key.verifying_key().as_bytes());
        let record = json!({
            "scheduleId": schedule_id,
            "definitionFingerprint": definition_fingerprint,
            "targetMachineId": target_machine_id,
            "messageId": message_id,
            "signerPubkeyHex": signer_hex,
            "signatureHex": hex_encode(&sig),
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
        let _ = self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: roots,
            doc_schema: None,
        })?;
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
            Err(V2Error::RoomNotFound(_)) => Ok(Vec::new()),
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
        if let Some(val) = self.hub.flock_get_optional(
            workspace_id,
            &RoomKey::meta(),
            &["session", &session_id.0],
        )? {
            let meta = serde_json::from_value::<SessionMetaSnapshot>(val)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            return Ok(Some(meta));
        }
        let Some(info) =
            crate::session_loro::read_session_meta_entry(&self.hub, workspace_id, &session_id.0)?
        else {
            return Ok(None);
        };
        Ok(Some(meta_info_to_snapshot(workspace_id, info)))
    }

    fn list_session_metas(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<SessionMetaSnapshot>> {
        let rows = self
            .hub
            .flock_scan_prefix(workspace_id, &RoomKey::meta(), &["session"])?;
        let mut by_id = std::collections::BTreeMap::new();
        for (_k, val) in rows {
            if let Ok(meta) = serde_json::from_value::<SessionMetaSnapshot>(val) {
                by_id.insert(meta.session_id.0.clone(), meta);
            }
        }
        let meta_room = RoomKey::meta();
        if let Ok(existence_rows) = self.hub.flock_scan_prefix(workspace_id, &meta_room, &["e"]) {
            for (key, val) in existence_rows {
                if key.len() == 2
                    && let Some(sid) = key[1].strip_prefix("session-")
                    && val.as_bool() == Some(true)
                    && !by_id.contains_key(sid)
                    && let Ok(Some(info)) =
                        crate::session_loro::read_session_meta_entry(&self.hub, workspace_id, sid)
                {
                    by_id.insert(sid.to_string(), meta_info_to_snapshot(workspace_id, info));
                }
            }
        }
        Ok(by_id.into_values().collect())
    }

    fn upsert_session_meta(&self, meta: &SessionMetaSnapshot) -> PortResult<()> {
        let val = serde_json::to_value(meta)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        self.hub.flock_put(
            &meta.workspace_id,
            &RoomKey::meta(),
            &["session", &meta.session_id.0],
            &val,
        )
    }

    fn promote_next_queued_draft(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Option<QueuedDraftItem>> {
        let room = session_doc_room(session_id);
        let items = self.read_session_mq(workspace_id, &room)?;
        let Some(first) = items.into_iter().next() else {
            return Ok(None);
        };
        let patch = JsonPatch::from(vec![JsonOp::ArrSplice {
            path: JsonPath::from(vec![PathSeg::Key("mq".to_string())]),
            at: 0,
            del: 1,
            items: Vec::new(),
        }]);
        let _ = self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: session_root_containers(),
            doc_schema: None,
        })?;
        Ok(Some(first))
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
        let _ = self.hub.execute(ClientRequest::DocApplyPatch {
            namespace: workspace_id.0.clone(),
            room,
            patch: WirePatch(patch),
            writer: None,
            precondition: None,
            root_containers: session_root_containers(),
            doc_schema: None,
        })?;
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
        let Some((signing_key, genesis)) = self.hub.workspace_signing_key(&request.workspace_id)
        else {
            return Err(PortError::capability_unavailable("e2eeMachineInputSigning"));
        };
        let digest = canonical_turn_content_digest(request);
        let sig = sign_execution_intent(
            &signing_key,
            &ExecutionIntentInput {
                kind: E2EE_INTENT_KIND_MACHINE_INPUT,
                genesis: &genesis,
                workspace_id: &request.workspace_id.0,
                target_machine_id: &request.target_machine_id.0,
                scope: &request.session_id.0,
                message_id: &request.turn_id.0,
                content_digest: &digest,
            },
        )?;
        Ok(MachineSignedTurnIntent {
            signature_hex: hex_encode(&sig),
            signer_device_id: hex_encode(signing_key.verifying_key().as_bytes()),
        })
    }

    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
    ) -> PortResult<bool> {
        let Some(e2ee) = self.hub.workspace_e2ee_state(workspace_id) else {
            return Err(PortError::capability_unavailable(
                "e2eeScheduleAuthorization",
            ));
        };
        let room = schedule_doc_room(schedule_id);
        let snap = match self.hub.engine().execute(ClientRequest::DocRead {
            namespace: workspace_id.0.clone(),
            room,
            path: WirePath(JsonPath::from(vec![PathSeg::Key(
                "scheduleAuthorizations".to_string(),
            )])),
        }) {
            Ok(RpcResult::DocSnapshot { value, .. }) => wire_to_value(&value)?,
            Ok(_) | Err(V2Error::RoomNotFound(_)) => return Ok(false),
            Err(err) => return Err(map_v2_err(err)),
        };
        let Some(obj) = snap
            .as_object()
            .and_then(|map| map.get(definition_fingerprint))
            .and_then(Value::as_object)
        else {
            return Ok(false);
        };
        let Some(signer_hex) = obj.get("signerPubkeyHex").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(sig_hex) = obj.get("signatureHex").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(target_machine_id) = obj.get("targetMachineId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(message_id) = obj.get("messageId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Ok(pubkey) = hex_decode_exact::<32>(signer_hex) else {
            return Ok(false);
        };
        if !self
            .hub
            .keyring()
            .is_writer_admitted(&workspace_id.0, &pubkey)
            && !e2ee.admitted_pubkeys.contains(&pubkey)
        {
            return Ok(false);
        }
        let Ok(sig) = hex_decode_exact::<64>(sig_hex) else {
            return Ok(false);
        };
        let digest = canonical_schedule_digest(definition_fingerprint);
        verify_execution_intent(
            &pubkey,
            &sig,
            &ExecutionIntentInput {
                kind: E2EE_INTENT_KIND_SCHEDULE_DECLARATION,
                genesis: &e2ee.genesis,
                workspace_id: &workspace_id.0,
                target_machine_id,
                scope: schedule_id,
                message_id,
                content_digest: &digest,
            },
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
            bucket: None,
            space: None,
            snapshot_zstd: true,
            paused: false,
            auth_token: Some(config.auth_token.clone()),
            routes: Vec::new(),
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
}
