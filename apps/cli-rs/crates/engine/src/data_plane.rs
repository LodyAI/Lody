use crate::hub::{LoroEngineHub, flock_key, map_v2_err, value_to_wire};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{ExportBundle, Flock, Hlc, VersionVector as FlockVersionVector};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
    LocalMachineRegistration, PortError, PortErrorKind, PortResult, WorkspaceId,
    encode_uri_component,
};
use loro::awareness::EphemeralStore;
use loro::{ExportMode, LoroDoc, LoroValue, VersionVector as LoroVersionVector};
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use loro_repo_types::FlockOp;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

const LODY_PRESENCE_TTL_MS: i64 = 90_000;

fn default_machine_protocol_capabilities() -> Value {
    json!({
        "machineIdentityRestore": 1,
        "codeCollabAllChangesScope": 1,
        "codeCollabDiffBlobs": 1,
        "sessionLiveActivity": 1,
        "machineDiskStatus": 1,
        "managedDaemonUpdates": 1,
        "sessionInputWithdraw": 1,
        "sessionInputAcceptance": 1,
        "sessionInputDispatch": 1,
        "sessionHistory": 5,
        "sessionHistoryIncremental": 2,
        "sessionHistorySubscription": 1,
        "sessionCancelPolicy": 1,
        "projectFolderSelection": 1,
        "projectFileRoots": 1,
        "localProjectBranchListing": 1,
        "localProjectCreateDirectory": 1,
        "localProjectRemoval": 1,
        "localProjectFileSearch": 1,
        "localProjectSkillsFingerprint": 1,
        "localFileResources": 1,
        "sessionDirectoryListing": 1,
        "schedules": 4,
        "terminalNotifications": 1,
        "sessionCollaborationControl": 1,
        "acpCapabilityRefreshCache": 1,
        "acpModelOptionsRead": 1,
        "acpProtocolAuthentication": 2,
        "acpAuthenticationInteractions": 2,
        "acpAuthenticationMethodSelection": 1,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireFlockHlc {
    physical_time: i64,
    logical_counter: i64,
}

fn encode_flock_vv(vv: &FlockVersionVector) -> PortResult<String> {
    let mut wire = BTreeMap::new();
    for (peer, hlc) in vv {
        wire.insert(
            peer.clone(),
            WireFlockHlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    serde_json::to_string(&wire).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn decode_flock_vv(raw: Option<&str>) -> Option<FlockVersionVector> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed: BTreeMap<String, WireFlockHlc> = serde_json::from_str(text).ok()?;
    let mut out = FlockVersionVector::new();
    for (peer, hlc) in parsed {
        out.insert(
            peer,
            Hlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    Some(out)
}

fn room_key_for(room: &DataPlaneRoom) -> RoomKey {
    match room {
        DataPlaneRoom::Meta => RoomKey::meta(),
        DataPlaneRoom::Doc { doc_id } => RoomKey::doc(doc_id.clone()),
        DataPlaneRoom::FlockDoc { flock_doc_id } => RoomKey::flock(flock_doc_id.clone()),
    }
}

impl LoroEngineHub {
    fn load_doc_replica(&self, workspace_id: &WorkspaceId, room: &RoomKey) -> PortResult<LoroDoc> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let res = self
            .engine()
            .execute(ClientRequest::LoroExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            })
            .map_err(map_v2_err)?;
        let RpcResult::RawBytes { bytes_b64, .. } = res else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for loro_export_raw",
            ));
        };
        let doc = LoroDoc::new();
        if !bytes_b64.is_empty() {
            let bytes = STANDARD
                .decode(&bytes_b64)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if !bytes.is_empty() {
                doc.import(&bytes)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        Ok(doc)
    }

    fn load_flock_replica(&self, workspace_id: &WorkspaceId, room: &RoomKey) -> PortResult<Flock> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let res = self
            .engine()
            .execute(ClientRequest::FlockExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            })
            .map_err(map_v2_err)?;
        let RpcResult::RawBytes { bytes_b64, .. } = res else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_export_raw",
            ));
        };
        if bytes_b64.is_empty() {
            return Flock::create_v2_native(self.machine_id().0.clone())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()));
        }
        let bytes = STANDARD
            .decode(&bytes_b64)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if bytes.is_empty() {
            return Flock::create_v2_native(self.machine_id().0.clone())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()));
        }
        Flock::strict_from_file(bytes.into(), self.machine_id().0.clone())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    }
}

impl DataPlaneSyncPort for LoroEngineHub {
    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        let key = room_key_for(room);
        match room {
            DataPlaneRoom::Doc { .. } => {
                let doc = self.load_doc_replica(workspace_id, &key)?;
                let server_vv = doc.oplog_vv();
                let server_version = Some(STANDARD.encode(server_vv.encode()));
                let have_vv = have_version
                    .and_then(|s| STANDARD.decode(s).ok())
                    .and_then(|b| LoroVersionVector::decode(&b).ok());
                let delta_bytes = match have_vv {
                    Some(ref vv) if vv == &server_vv => Vec::new(),
                    Some(ref vv) => doc
                        .export(ExportMode::updates(vv))
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
                    None if server_vv.is_empty() => Vec::new(),
                    None => doc
                        .export(ExportMode::all_updates())
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
                };
                let payload = if delta_bytes.is_empty() {
                    None
                } else {
                    Some(DataPlaneDelta::DocUpdate {
                        data_base64: STANDARD.encode(delta_bytes),
                    })
                };
                Ok(DataPlaneSyncResult {
                    server_version,
                    payload,
                })
            }
            DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                let mut replica = self.load_flock_replica(workspace_id, &key)?;
                let server_vv = replica.version();
                let server_version = Some(encode_flock_vv(&server_vv)?);
                let have_vv = decode_flock_vv(have_version);
                let bundle = replica.export_json(have_vv.as_ref(), None, None);
                let payload = if bundle.entries.is_empty() {
                    None
                } else {
                    let value = serde_json::to_value(&bundle)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    Some(DataPlaneDelta::FlockJson { bundle: value })
                };
                Ok(DataPlaneSyncResult {
                    server_version,
                    payload,
                })
            }
        }
    }

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        let key = room_key_for(room);
        self.ensure_room(workspace_id, &key, BTreeMap::new())?;
        match (room, payload) {
            (DataPlaneRoom::Doc { .. }, DataPlaneDelta::DocUpdate { data_base64 }) => {
                drop(
                    self.engine()
                        .execute(ClientRequest::LoroImportRaw {
                            namespace: workspace_id.0.clone(),
                            room: key.clone(),
                            bytes_b64: data_base64,
                            writer: None,
                        })
                        .map_err(map_v2_err)?,
                );
                let doc = self.load_doc_replica(workspace_id, &key)?;
                Ok(Some(STANDARD.encode(doc.oplog_vv().encode())))
            }
            (
                DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. },
                DataPlaneDelta::FlockJson { bundle },
            ) => {
                let parsed: ExportBundle = serde_json::from_value(bundle).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid flock-json bundle: {e}"),
                    )
                })?;
                if !parsed.entries.is_empty() {
                    let entry_count = parsed.entries.len();
                    let mut replica = self.load_flock_replica(workspace_id, &key)?;
                    replica.import_json(parsed).map_err(|e| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("flock import_json failed: {e}"),
                        )
                    })?;
                    let file_bytes = replica
                        .export_file_bytes()
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    let should_compact = entry_count >= 32 || file_bytes.len() >= 128 * 1024;
                    drop(
                        self.engine()
                            .execute(ClientRequest::ImportRoomState {
                                namespace: workspace_id.0.clone(),
                                room: key.clone(),
                                snapshot_b64: Some(STANDARD.encode(file_bytes)),
                                updates_b64: Vec::new(),
                                enqueue_outbox: true,
                                writer: None,
                            })
                            .map_err(map_v2_err)?,
                    );
                    if should_compact {
                        lody_telemetry::ResultObserveExt::log_warn_if_err(
                            self.engine().execute(ClientRequest::CompactRoom {
                                namespace: workspace_id.0.clone(),
                                room: key.clone(),
                                writer: None,
                            }),
                            "engine.compact_large_flock_import",
                        );
                    }
                    let server_vv = replica.version();
                    return Ok(Some(encode_flock_vv(&server_vv)?));
                }
                let mut replica = self.load_flock_replica(workspace_id, &key)?;
                Ok(Some(encode_flock_vv(&replica.version())?))
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "data-plane payload kind does not match room scope",
            )),
        }
    }

    fn merge_imported_delta_versions(
        &self,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        payloads: &[DataPlaneDelta],
    ) -> PortResult<Option<String>> {
        if payloads.is_empty() {
            return Ok(have_version.map(str::to_string));
        }
        match room {
            DataPlaneRoom::Doc { .. } => {
                let mut acc = have_version
                    .and_then(|s| STANDARD.decode(s).ok())
                    .and_then(|b| LoroVersionVector::decode(&b).ok())
                    .unwrap_or_default();
                let mut merged = have_version.is_some();
                for delta in payloads {
                    if let DataPlaneDelta::DocUpdate { data_base64 } = delta
                        && let Ok(bytes) = STANDARD.decode(data_base64)
                        && !bytes.is_empty()
                        && let Ok(meta) = LoroDoc::decode_import_blob_meta(&bytes, false)
                    {
                        acc.merge(&meta.partial_end_vv);
                        merged = true;
                    }
                }
                Ok(if merged {
                    Some(STANDARD.encode(acc.encode()))
                } else {
                    None
                })
            }
            DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                let mut acc = decode_flock_vv(have_version).unwrap_or_default();
                let mut merged = have_version.is_some();
                for delta in payloads {
                    if let DataPlaneDelta::FlockJson { bundle } = delta
                        && let Ok(parsed) = serde_json::from_value::<ExportBundle>(bundle.clone())
                        && !parsed.entries.is_empty()
                    {
                        let mut probe = Flock::create_v2_native("remote-vv-probe")
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                        probe.import_json(parsed).map_err(|e| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                format!("flock import_json failed: {e}"),
                            )
                        })?;
                        for (peer, hlc) in probe.version() {
                            acc.entry(peer)
                                .and_modify(|cur| {
                                    if (hlc.physical_time, hlc.logical_counter)
                                        > (cur.physical_time, cur.logical_counter)
                                    {
                                        *cur = hlc;
                                    }
                                })
                                .or_insert(hlc);
                        }
                        merged = true;
                    }
                }
                if merged {
                    Ok(Some(encode_flock_vv(&acc)?))
                } else {
                    Ok(None)
                }
            }
        }
    }

    fn register_local_machine(
        &self,
        workspace_id: &WorkspaceId,
        registration: &LocalMachineRegistration,
    ) -> PortResult<()> {
        let meta_room = RoomKey::meta();
        self.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;

        let machine_room_id = format!("machine-{}", registration.machine_id);
        let existing_name = self
            .flock_get_optional(workspace_id, &meta_room, &["m", &machine_room_id, "name"])?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());

        let existing_sessions = self
            .flock_get_optional(
                workspace_id,
                &meta_room,
                &["m", &machine_room_id, "sessions"],
            )?
            .filter(Value::is_array)
            .unwrap_or_else(|| json!([]));

        let mut fields: Vec<(&str, Value)> = vec![
            ("id", json!(registration.machine_id)),
            ("ownerUserId", json!(registration.owner_user_id)),
            ("hostType", json!("user")),
            ("cliVersion", json!(registration.cli_version)),
            ("os", json!(registration.os)),
            ("sessions", existing_sessions),
            (
                "protocolCapabilities",
                default_machine_protocol_capabilities(),
            ),
        ];
        if existing_name.is_none() {
            fields.push(("name", json!(registration.machine_name)));
        }

        let mut ops = Vec::with_capacity(fields.len() + 1);
        ops.push(FlockOp::Put {
            key: flock_key(&["e", &machine_room_id]),
            value: value_to_wire(&json!(true))?,
        });
        for (field, val) in fields {
            ops.push(FlockOp::Put {
                key: flock_key(&["m", &machine_room_id, field]),
                value: value_to_wire(&val)?,
            });
        }

        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room,
            ops,
            precondition: None,
            writer: None,
        })?);

        self.ensure_room(
            workspace_id,
            &RoomKey::doc(machine_room_id),
            BTreeMap::new(),
        )?;
        let machine_flock_id = format!("{}:mf:{}", workspace_id.0, registration.machine_id);
        self.ensure_room(
            workspace_id,
            &RoomKey::flock(machine_flock_id),
            BTreeMap::new(),
        )?;
        Ok(())
    }

    fn encode_local_machine_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        let store = EphemeralStore::new(LODY_PRESENCE_TTL_MS);
        let key = format!(
            "machine:{}:{}",
            encode_uri_component(machine_id),
            encode_uri_component(instance_id)
        );
        let mut entry = HashMap::new();
        entry.insert("kind", LoroValue::String("machine".into()));
        entry.insert("machineId", LoroValue::String(machine_id.into()));
        entry.insert("instanceId", LoroValue::String(instance_id.into()));
        entry.insert(
            "updatedAt",
            LoroValue::I64(i64::try_from(now_ms).unwrap_or(i64::MAX)),
        );
        store.set(&key, LoroValue::from(entry));
        let bytes = store.encode_all();
        if bytes.is_empty() {
            return Ok(None);
        }
        Ok(Some(STANDARD.encode(bytes)))
    }

    fn read_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        if let Some(val) =
            self.flock_get_optional(workspace_id, &machine_flock, &["agentConfig", config_id])?
            && val.is_object()
        {
            return Ok(Some(val));
        }

        let cancelled = self
            .flock_get_optional(
                workspace_id,
                &machine_flock,
                &["providerSetupCancellation", config_id],
            )?
            .is_some();
        if !cancelled
            && let Some(setup) = self.flock_get_optional(
                workspace_id,
                &machine_flock,
                &["providerSetup", config_id],
            )?
            && let Some(cfg) = setup.get("config")
            && cfg.is_object()
        {
            return Ok(Some(cfg.clone()));
        }

        let agent_room_id = format!("agent-{config_id}");
        let meta_room = RoomKey::meta();
        let active = self
            .flock_get_optional(workspace_id, &meta_room, &["e", &agent_room_id])?
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if active {
            let rows = self.flock_scan_prefix(workspace_id, &meta_room, &["m", &agent_room_id])?;
            let mut map = serde_json::Map::new();
            for (key, val) in rows {
                if key.len() == 2
                    && let Some(obj) = val.as_object()
                {
                    for (k, v) in obj {
                        map.insert(k.clone(), v.clone());
                    }
                } else if key.len() >= 3 {
                    map.insert(key[2].clone(), val);
                }
            }
            if !map.is_empty() {
                map.entry("id".to_string())
                    .or_insert_with(|| json!(config_id));
                return Ok(Some(Value::Object(map)));
            }
        }
        Ok(None)
    }

    fn write_acp_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        self.flock_put(
            workspace_id,
            &machine_flock,
            &["acpCapability", config_id],
            entry,
        )
    }

    fn write_acp_auth_methods(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        auth_methods: &Value,
    ) -> PortResult<()> {
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        let mut next = self
            .flock_get_optional(workspace_id, &machine_flock, &["acpCapability", config_id])?
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        next.insert("authMethods".to_string(), auth_methods.clone());
        self.flock_put(
            workspace_id,
            &machine_flock,
            &["acpCapability", config_id],
            &Value::Object(next),
        )
    }

    fn write_acp_model_config_options(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        source_version: &str,
        per_model: &std::collections::BTreeMap<String, Value>,
    ) -> PortResult<()> {
        if per_model.is_empty() {
            return Ok(());
        }
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        for (idx, (model_id, config_options)) in per_model.iter().enumerate() {
            if model_id.trim().is_empty() {
                continue;
            }
            let shape_id = format!("s{idx}");
            let shape_val = json!({
                "version": 1,
                "configOptions": config_options,
            });
            self.flock_put(
                workspace_id,
                &machine_flock,
                &["acpModelConfigOptionsShape", config_id, &shape_id],
                &shape_val,
            )?;
            let pointer_val = json!({
                "version": 1,
                "sourceVersion": source_version,
                "shape": shape_id,
            });
            self.flock_put(
                workspace_id,
                &machine_flock,
                &["acpModelConfigOptions", config_id, model_id],
                &pointer_val,
            )?;
        }
        Ok(())
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        crate::session_loro::list_machine_sessions_needing_dispatch(self, workspace_id, machine_id)
    }

    fn read_local_project_root(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: &str,
    ) -> PortResult<Option<std::path::PathBuf>> {
        crate::session_loro::read_local_project_root(
            self,
            workspace_id,
            machine_id,
            local_project_id,
        )
    }

    fn read_pending_loro_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<lody_ports::LoroPendingUserTurn>> {
        crate::session_loro::read_pending_loro_session_turns(self, workspace_id, session_id)
    }

    fn read_loro_session_control(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<lody_ports::LoroSessionControlSnapshot> {
        crate::session_loro::read_loro_session_control(self, workspace_id, session_id)
    }

    fn update_loro_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        crate::session_loro::update_loro_session_meta_fields(self, workspace_id, session_id, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        crate::session_loro::mutate_loro_session_doc(
            self,
            workspace_id,
            session_id,
            is_roost,
            mutation,
        )
    }

    fn drain_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<lody_ports::MachineFlockSessionCommand>> {
        crate::session_loro::drain_machine_flock_session_commands(self, workspace_id, machine_id)
    }

    fn encode_session_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        session_id: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        crate::session_loro::encode_session_presence(
            machine_id,
            instance_id,
            session_id,
            status,
            now_ms,
        )
    }

    fn read_session_meta_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        crate::session_loro::read_session_meta_entry(self, workspace_id, session_id)
    }

    fn read_loro_session_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<Value>> {
        crate::session_loro::read_loro_session_history_entries(self, workspace_id, session_id)
    }

    fn roost_read_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<Value>> {
        crate::session_loro::roost_read_raw_entries(self, workspace_id, session_id)
    }

    fn roost_append_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        crate::session_loro::roost_append_raw_entry(self, workspace_id, session_id, entry)
    }

    fn roost_upsert_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        crate::session_loro::roost_upsert_raw_entry(self, workspace_id, session_id, entry)
    }

    fn roost_replace_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entries: &[Value],
    ) -> PortResult<()> {
        crate::session_loro::roost_replace_raw_entries(self, workspace_id, session_id, entries)
    }
}
