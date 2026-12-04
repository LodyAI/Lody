use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    WorkspaceBundleExportSummary, WorkspaceBundleImportCounts, WorkspaceBundleImportOutcome,
    WorkspaceBundlePlan, WorkspaceBundlePlanRoom, WorkspaceBundlePort, WorkspaceId,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) struct LocalWorkspaceBundleService {
    machine_id: String,
    data_plane: RwLock<Option<Arc<dyn DataPlaneSyncPort>>>,
}

impl LocalWorkspaceBundleService {
    pub(crate) fn new(machine_id: String) -> Self {
        Self {
            machine_id,
            data_plane: RwLock::new(None),
        }
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write().expect("bundle dp lock") = Some(data_plane);
    }

    fn require_dp(&self) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane
            .read()
            .expect("bundle dp lock")
            .clone()
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "local data plane is not attached to runtime",
                )
            })
    }
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

fn classify_room_kind(room_id: &str) -> &'static str {
    if room_id == "meta" {
        "catalog"
    } else if room_id.starts_with("session-") {
        "conversations"
    } else if room_id.starts_with("schedule-") {
        "schedules"
    } else if room_id.starts_with("machine-") || room_id.contains(":mf:") {
        "machines"
    } else {
        "other"
    }
}

impl WorkspaceBundlePort for LocalWorkspaceBundleService {
    fn export_bundle(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        if !out_path.is_absolute() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "export output path must be absolute",
            ));
        }
        let dp = self.require_dp()?;
        let mut exported_rooms = Vec::new();

        let meta_sync = dp.export_room_delta(workspace_id, &DataPlaneRoom::Meta, None)?;
        if let Some(payload) = meta_sync.payload {
            exported_rooms.push(json!({
                "id": "meta",
                "kind": "catalog",
                "room": DataPlaneRoom::Meta,
                "payload": payload,
            }));
        }

        let sessions = dp
            .list_machine_sessions_needing_dispatch(workspace_id, &self.machine_id)
            .unwrap_or_default();
        for info in sessions {
            let doc_id = format!("session-{}", info.session_id);
            let room = DataPlaneRoom::Doc {
                doc_id: doc_id.clone(),
            };
            if let Ok(sync) = dp.export_room_delta(workspace_id, &room, None)
                && let Some(payload) = sync.payload
            {
                exported_rooms.push(json!({
                    "id": doc_id,
                    "kind": "conversations",
                    "room": room,
                    "payload": payload,
                }));
            }
        }

        let bundle_doc = json!({
            "formatVersion": 1,
            "workspaceId": workspace_id.0,
            "machineId": self.machine_id,
            "exportedAtMs": current_epoch_ms(),
            "rooms": exported_rooms,
        });
        let raw_bytes = serde_json::to_vec_pretty(&bundle_doc)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let digest = sha256_hex(&raw_bytes);

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        }
        let tmp_path = out_path.with_extension(format!("lodybundle.{}.tmp", current_epoch_ms()));
        fs::write(&tmp_path, &raw_bytes)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
        }
        if let Err(err) = fs::rename(&tmp_path, out_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(PortError::new(PortErrorKind::Unavailable, err.to_string()));
        }

        let canonical = fs::canonicalize(out_path).unwrap_or_else(|_| out_path.to_path_buf());
        Ok(WorkspaceBundleExportSummary {
            file: canonical.to_string_lossy().into_owned(),
            rooms: exported_rooms.len(),
            blobs: 0,
            gaps: Vec::new(),
            digest,
        })
    }

    fn import_bundle(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
    ) -> PortResult<WorkspaceBundleImportOutcome> {
        if !file_path.is_absolute() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "import file path must be absolute",
            ));
        }
        let raw_bytes = fs::read(file_path)
            .map_err(|e| PortError::new(PortErrorKind::NotFound, format!("cannot read bundle: {e}")))?;
        let digest = sha256_hex(&raw_bytes);
        let parsed: Value = serde_json::from_slice(&raw_bytes)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, format!("invalid bundle JSON: {e}")))?;
        let format_version = parsed
            .get("formatVersion")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if format_version != 1 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported bundle formatVersion {format_version}"),
            ));
        }
        let source_workspace_id = parsed
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let raw_rooms = parsed
            .get("rooms")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "bundle missing rooms array")
            })?;

        let mut plan_rooms = Vec::with_capacity(raw_rooms.len());
        let mut to_import: Vec<(DataPlaneRoom, DataPlaneDelta)> = Vec::new();
        let mut skipped = 0usize;

        for entry in raw_rooms {
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let kind = entry
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or_else(|| classify_room_kind(&id))
                .to_string();
            if kind == "machines" {
                skipped += 1;
                plan_rooms.push(WorkspaceBundlePlanRoom {
                    id,
                    kind,
                    counted: false,
                    action: "skip".to_string(),
                    state: None,
                    reason: Some("machine-room".to_string()),
                    detail: None,
                    label: None,
                });
                continue;
            }
            let room_opt = entry
                .get("room")
                .and_then(|r| serde_json::from_value::<DataPlaneRoom>(r.clone()).ok());
            let payload_opt = entry
                .get("payload")
                .and_then(|p| serde_json::from_value::<DataPlaneDelta>(p.clone()).ok());
            if let (Some(room), Some(delta)) = (room_opt, payload_opt) {
                plan_rooms.push(WorkspaceBundlePlanRoom {
                    id,
                    kind,
                    counted: true,
                    action: "merge".to_string(),
                    state: Some("merge".to_string()),
                    reason: None,
                    detail: None,
                    label: None,
                });
                to_import.push((room, delta));
            } else {
                skipped += 1;
                plan_rooms.push(WorkspaceBundlePlanRoom {
                    id,
                    kind,
                    counted: false,
                    action: "skip".to_string(),
                    state: None,
                    reason: Some("unrelated-same-id".to_string()),
                    detail: None,
                    label: None,
                });
            }
        }

        let plan = WorkspaceBundlePlan {
            digest,
            source_workspace_id,
            target_workspace_id: workspace_id.0.clone(),
            gaps: Vec::new(),
            rooms: plan_rooms,
        };

        if dry_run {
            return Ok(WorkspaceBundleImportOutcome {
                plan,
                result: None,
                upload_pending: Vec::new(),
            });
        }

        let dp = self.require_dp()?;
        let mut imported = 0usize;
        for (room, delta) in to_import {
            dp.import_room_delta(workspace_id, &room, delta)?;
            imported += 1;
        }
        Ok(WorkspaceBundleImportOutcome {
            plan,
            result: Some(WorkspaceBundleImportCounts {
                imported,
                skipped,
                resumed: 0,
            }),
            upload_pending: Vec::new(),
        })
    }
}
