//! Copies a local workspace into a cloud workspace and uploads the copy.
//! The rules are in `specs/local-workspaces.zh.md`.

use std::sync::Arc;

use lody_ports::{
    DataPlanePushSink, RoostSyncScope, WorkspaceMove, WorkspaceMovePort, WorkspaceMoveProgress,
    encode_uri_component,
};
use sha2::{Digest, Sha256};

use super::*;
use crate::roost_transport::{self, roost_import_remote_frames};
use crate::schedules;

const UPLOAD_TIMEOUT_MS: u64 = 120_000;
const ROOST_COPY_BATCH_BYTES: usize = 4 * 1024 * 1024;

impl LoroEngineHub {
    /// Rooms listed in Meta and their codecs: conversations first, the newest at the top.
    fn rooms_to_move(&self, source: &WorkspaceId) -> PortResult<Vec<(String, &'static str)>> {
        let bytes = self.export_flock_bytes_or_empty(source, &RoomKey::meta())?;
        let mut meta = open_flock_from_bytes(Some(&bytes), &self.machine_id().0)?;
        let mut rooms = Vec::new();
        for (key, value) in scan_live_flock_rows(&mut meta)?.into_values() {
            if let [Value::String(family), Value::String(id)] = key.as_slice()
                && matches!(family.as_str(), "e" | "ef")
                && value == Value::Bool(true)
                && let BundleRoomClass::Room { codec, .. } = classify_bundle_room(id, &source.0)
            {
                let created = flock_meta_field_str(&mut meta, id, "createdAt").unwrap_or_default();
                rooms.push((codec == "session/v1", created, id.clone(), codec));
            }
        }
        rooms.sort_unstable_by(|a, b| b.cmp(a));
        Ok(rooms
            .into_iter()
            .map(|(_, _, id, codec)| (id, codec))
            .collect())
    }

    fn cloud(&self) -> PortResult<Arc<dyn DataPlanePushSink>> {
        self.push_sink()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "cloud sync is not running"))
    }

    /// Waits until everything `room` holds locally is on the server.
    fn upload(&self, workspace: &WorkspaceId, room: DataPlaneRoom) -> PortResult<()> {
        self.cloud()?
            .push_room_blocking(&workspace.0, room, UPLOAD_TIMEOUT_MS)
    }

    fn move_document(
        &self,
        request: &WorkspaceMove,
        id: &str,
        progress: &mut dyn WorkspaceMoveProgress,
    ) -> PortResult<bool> {
        let Some(bytes) =
            self.export_raw_bytes_if_exists(&request.source, &RoomKey::doc(id), false)?
        else {
            return Ok(false);
        };
        let digest = hex::encode(Sha256::digest(&bytes));
        if progress.uploaded(id).as_deref() == Some(digest.as_str()) {
            return Ok(false);
        }
        let target_id = request.target_room_id(id);
        self.import_document(&request.target, &target_id, &bytes)?;
        self.upload(&request.target, DataPlaneRoom::Doc { doc_id: target_id })?;
        progress.set_uploaded(id, digest)?;
        Ok(true)
    }

    pub(super) fn import_document(
        &self,
        workspace: &WorkspaceId,
        id: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        let room = RoomKey::doc(id);
        self.ensure_room(workspace, &room, BTreeMap::new())?;
        drop(self.execute(ClientRequest::LoroImportRaw {
            namespace: workspace.0.clone(),
            room,
            bytes_b64: STANDARD.encode(bytes),
            writer: None,
        })?);
        Ok(())
    }

    fn move_roost_history(
        &self,
        request: &WorkspaceMove,
        session_id: &str,
        progress: &mut dyn WorkspaceMoveProgress,
    ) -> PortResult<bool> {
        let key = format!("{BUNDLE_ROOST_ROOM_PREFIX}{session_id}");
        let from = progress
            .uploaded(&key)
            .and_then(|cursor| cursor.parse().ok())
            .unwrap_or(0);
        let scope = match self.workspace_security_mode(&request.target) {
            WorkspaceSecurityMode::Encrypted { .. } => RoostSyncScope::Encrypted(&request.target),
            _ => RoostSyncScope::Plaintext(&request.target),
        };
        let mut cursor = from;
        let mut copied = false;
        loop {
            let batch = roost_transport::roost_export_all_frames(
                self,
                &request.source,
                session_id,
                cursor,
                ROOST_COPY_BATCH_BYTES,
            )?;
            if !batch.frames.is_empty() {
                roost_import_remote_frames(self, scope, session_id, &batch.frames)?;
                copied = true;
            }
            cursor = batch.next_cursor;
            if !batch.has_more {
                break;
            }
        }
        if !copied {
            return Ok(false);
        }
        roost_transport::roost_mark_history_as_local(self, scope, session_id)?;
        let session_id = session_id.to_string();
        self.upload(&request.target, DataPlaneRoom::RoostStream { session_id })?;
        progress.set_uploaded(&key, cursor.to_string())?;
        Ok(true)
    }

    /// Copies a schedule for the account and switches it off: in an encrypted workspace only a
    /// definition signed by its owner may run, which takes the user to switch it on again.
    fn move_schedule(&self, request: &WorkspaceMove, schedule_id: &str) -> PortResult<()> {
        let id = format!("schedule-{schedule_id}");
        let read_row = |workspace: &WorkspaceId| {
            self.flock_get_optional(
                workspace,
                &schedules::schedule_registry_room(workspace),
                &["schedule", schedule_id],
            )
        };
        let Some(Value::Object(mut row)) = read_row(&request.source)? else {
            return Ok(());
        };
        if read_row(&request.target)?.is_some() {
            return Ok(());
        }
        let Some(bytes) =
            self.export_raw_bytes_if_exists(&request.source, &RoomKey::doc(id.as_str()), false)?
        else {
            return Ok(());
        };
        let doc = LoroDoc::new();
        let edit_failed = |err: String| PortError::new(PortErrorKind::Internal, err);
        doc.import(&bytes)
            .map_err(|err| edit_failed(err.to_string()))?;
        let definition = doc.get_map("definition");
        definition
            .insert("ownerId", request.target_owner.as_str())
            .and_then(|()| definition.insert("enabled", false))
            .map_err(|err| edit_failed(err.to_string()))?;
        doc.commit();
        let parsed =
            schedules::parse_ts_schedule_doc(schedule_id, &loro_to_json(&doc.get_deep_value()))
                .ok_or_else(|| edit_failed(format!("schedule {schedule_id} cannot be read")))?;
        let snapshot = doc
            .export(loro::ExportMode::Snapshot)
            .map_err(|err| edit_failed(err.to_string()))?;
        self.import_document(&request.target, &id, &snapshot)?;
        row.insert("ownerId".into(), request.target_owner.clone().into());
        row.insert("enabled".into(), false.into());
        row.insert(
            "definitionFingerprint".into(),
            parsed.computed_fingerprint.into(),
        );
        self.flock_put(
            &request.target,
            &schedules::schedule_registry_room(&request.target),
            &["schedule", schedule_id],
            &Value::Object(row),
        )?;
        self.upload(&request.target, DataPlaneRoom::Doc { doc_id: id })
    }

    /// Copies Flock rows with their clocks, naming the account instead of the local owner.
    fn move_rows(
        &self,
        request: &WorkspaceMove,
        room: &RoomKey,
        target_room: &RoomKey,
        skip: &dyn Fn(&[Value]) -> bool,
    ) -> PortResult<()> {
        let bytes = self.export_flock_bytes_or_empty(&request.source, room)?;
        let map_key = |key: &[Value]| {
            let mut key = map_meta_key(key, &request.source.0, &request.target.0);
            if meta_row_doc_id(&key).is_some()
                && let Some(Value::String(id)) = key.get_mut(1)
            {
                *id = request.target_room_id(id);
            }
            key
        };
        let policy = FlockRowPolicy {
            skip: Some(skip),
            map_key: Some(&map_key),
        };
        let mut bundle = filter_flock_export_bundle(&bytes, &self.machine_id().0, &policy)?;
        for value in bundle.entries.values_mut().filter_map(|row| row.d.as_mut()) {
            rename_user(value, &request.source_owner, &request.target_owner);
        }
        self.import_flock_bundle_into_engine(&request.target, target_room, bundle)
    }

    fn move_agents(&self, request: &WorkspaceMove) -> PortResult<()> {
        let agents = self.owner_list_agent_configs(&request.source)?;
        for config in agents.into_iter().flatten() {
            let id = config["id"].as_str().unwrap_or_default();
            if self
                .owner_read(&request.target, id, false)?
                .flatten()
                .is_some()
            {
                continue;
            }
            let digest = hex::encode(Sha256::digest(format!("move:{}:{id}", request.source.0)));
            let operation = format!(
                "{}-{}-4{}-8{}-{}",
                &digest[..8],
                &digest[8..12],
                &digest[12..15],
                &digest[15..18],
                &digest[18..30]
            );
            let saved = self.control_agents(
                &request.target,
                json!({
                    "action": "save",
                    "operationId": operation,
                    "expectedRevision": null,
                    "config": config,
                }),
            )?;
            if saved["ok"] != true {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("Agent {id} could not be moved: {saved}"),
                ));
            }
        }
        Ok(())
    }
}

impl WorkspaceMovePort for LoroEngineHub {
    fn move_conversations(
        &self,
        request: &WorkspaceMove,
        progress: &mut dyn WorkspaceMoveProgress,
    ) -> PortResult<usize> {
        self.require_bundle_import_ready(&request.target)?;
        let mut moved = 0;
        for (id, codec) in self.rooms_to_move(&request.source)? {
            let session_id = id.strip_prefix("session-");
            let changed = match codec {
                "session/v1" => {
                    let document = self.move_document(request, &id, progress)?;
                    let sid = session_id.unwrap_or_default();
                    self.move_roost_history(request, sid, progress)? || document
                }
                "session-comment/v1" | "preview-comment/v1" | "task/v1" | "today/v1" => {
                    self.move_document(request, &id, progress)?
                }
                _ => false,
            };
            moved += usize::from(changed);
        }
        Ok(moved)
    }

    fn check_target(&self, target: &WorkspaceId) -> PortResult<()> {
        self.require_bundle_import_ready(target)?;
        // An upload with nothing to send would not ask the server.
        self.cloud()?.sync_bundle_room_for_read_blocking(
            &target.0,
            DataPlaneRoom::Meta,
            UPLOAD_TIMEOUT_MS,
        )
    }

    fn move_catalog(&self, request: &WorkspaceMove) -> PortResult<()> {
        self.require_bundle_import_ready(&request.target)?;
        let (source, target) = (&request.source, &request.target);
        let registry = schedules::schedule_registry_room(source);
        let schedules = self.flock_scan_prefix(source, &registry, &["schedule"])?;
        for id in schedules.iter().filter_map(|(key, _)| key.get(1)) {
            self.move_schedule(request, id)?;
        }
        let flock = |workspace: &WorkspaceId, suffix: &str| format!("{}:{suffix}", workspace.0);
        for suffix in ["wf:workspace", "ti"] {
            let (from, to) = (flock(source, suffix), flock(target, suffix));
            self.move_rows(request, &RoomKey::flock(from), &RoomKey::flock(to), &|_| {
                false
            })?;
        }
        let machine = format!("mf:{}", self.machine_id().0);
        self.move_rows(
            request,
            &RoomKey::flock(flock(source, &machine)),
            &RoomKey::flock(flock(target, &machine)),
            &|key| key.first().and_then(Value::as_str) != Some("localProject"),
        )?;
        self.move_agents(request)?;
        let none = BTreeSet::new();
        self.move_rows(request, &RoomKey::meta(), &RoomKey::meta(), &|key| {
            skip_meta_row(key, &none, true, &source.0)
        })?;
        for suffix in ["wf:workspace", "ti", "sr", machine.as_str()] {
            let flock_doc_id = flock(target, suffix);
            self.upload(target, DataPlaneRoom::FlockDoc { flock_doc_id })?;
        }
        // Meta makes the conversations visible, so it goes last.
        self.upload(target, DataPlaneRoom::Meta)
    }
}

fn rename_user(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(text) if text == from => *text = to.to_string(),
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| rename_user(item, from, to)),
        Value::Object(fields) => fields
            .values_mut()
            .for_each(|field| rename_user(field, from, to)),
        _ => {}
    }
}

/// Today notes are the only rooms named after a user.
trait TargetRoomId {
    fn target_room_id(&self, id: &str) -> String;
}

impl TargetRoomId for WorkspaceMove {
    fn target_room_id(&self, id: &str) -> String {
        let own = format!("today-{}-", encode_uri_component(&self.source_owner));
        id.strip_prefix(&own).map_or_else(
            || id.to_string(),
            |date| format!("today-{}-{date}", encode_uri_component(&self.target_owner)),
        )
    }
}
