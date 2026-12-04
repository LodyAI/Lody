use crate::hub::{LoroEngineHub, map_v2_err};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{ExportBundle, Flock, Hlc, VersionVector as FlockVersionVector};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, PortError,
    PortErrorKind, PortResult, WorkspaceId,
};
use loro::{ExportMode, LoroDoc, VersionVector as LoroVersionVector};
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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
                let _ = self
                    .engine()
                    .execute(ClientRequest::LoroImportRaw {
                        namespace: workspace_id.0.clone(),
                        room: key.clone(),
                        bytes_b64: data_base64,
                        writer: None,
                    })
                    .map_err(map_v2_err)?;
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
                    let _ = self
                        .engine()
                        .execute(ClientRequest::ImportRoomState {
                            namespace: workspace_id.0.clone(),
                            room: key.clone(),
                            snapshot_b64: Some(STANDARD.encode(file_bytes)),
                            updates_b64: Vec::new(),
                            enqueue_outbox: true,
                            writer: None,
                        })
                        .map_err(map_v2_err)?;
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
}
