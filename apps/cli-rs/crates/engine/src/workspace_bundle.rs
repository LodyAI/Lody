mod node_data;
mod roost_import;
mod workspace_move;

use crate::data_plane::build_flock_import_request;
use crate::hub::{LoroEngineHub, map_v2_err};
use crate::session_loro::{RoostExportRead, loro_to_json, roost_export_visible_entries};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{ExportBundle, Flock, FormatConfig, ScanOptions};
use lody_ports::attachments::is_safe_session_file_segment;
use lody_ports::{
    BUNDLE_META_ROOM_ID, BUNDLE_ROOST_ROOM_PREFIX, BundleRoomClass, DataPlaneRoom, PortError,
    PortErrorKind, PortResult, WorkspaceBundleApplyRoomRequest, WorkspaceBundleAttachmentRef,
    WorkspaceBundleEngineExport, WorkspaceBundleExportRoom, WorkspaceBundleGap,
    WorkspaceBundleImportPlanRequest, WorkspaceBundleImportPlanResult, WorkspaceBundlePlan,
    WorkspaceBundlePlanRoom, WorkspaceBundlePlannedRoom, WorkspaceBundleRoomModel, WorkspaceId,
    WorkspaceSecurityMode, bundle_codec_traits, classify_bundle_room, map_bundle_room_id,
};
use loro::{
    ContainerTrait, LoroDoc, LoroValue, ValueOrContainer, VersionVector as LoroVersionVector,
};
use loro_repo_engine::{ClientRequest, RepoError, RoomKey, RpcResult};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

type FlockKeyPredicate<'a> = &'a dyn Fn(&[Value]) -> bool;
type FlockKeyMapper<'a> = &'a dyn Fn(&[Value]) -> Vec<Value>;

#[derive(Default)]
struct FlockRowPolicy<'a> {
    skip: Option<FlockKeyPredicate<'a>>,
    map_key: Option<FlockKeyMapper<'a>>,
}

#[derive(Debug, Clone, Copy, Default)]
struct RowChanges {
    added: usize,
    updated: usize,
    deleted: usize,
}

impl RowChanges {
    fn is_unchanged(self) -> bool {
        self.added + self.updated + self.deleted == 0
    }
}

fn format_key_element(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub(crate) fn open_flock_from_bytes(bytes: Option<&[u8]>, peer_id: &str) -> PortResult<Flock> {
    match bytes {
        Some(raw) if !raw.is_empty() => Flock::strict_from_file(raw.to_vec().into(), peer_id)
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid flock bundle bytes: {e}"),
                )
            }),
        _ => Flock::create(FormatConfig::v1(), peer_id)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string())),
    }
}

fn export_flock_file_bytes(flock: &mut Flock) -> PortResult<Vec<u8>> {
    flock
        .export_file_bytes()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn filter_flock_export_bundle(
    bytes: &[u8],
    peer_id: &str,
    policy: &FlockRowPolicy<'_>,
) -> PortResult<ExportBundle> {
    let mut source = open_flock_from_bytes(Some(bytes), peer_id)?;
    let bundle = source.export_json(None, None, None);
    if policy.skip.is_none() && policy.map_key.is_none() {
        return Ok(bundle);
    }
    let mut entries = BTreeMap::new();
    for (encoded, record) in bundle.entries {
        let key: Vec<Value> = serde_json::from_str(&encoded).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid flock key JSON: {e}"),
            )
        })?;
        if let Some(skip) = policy.skip
            && skip(&key)
        {
            continue;
        }
        let target_encoded = if let Some(map_key) = policy.map_key {
            serde_json::to_string(&map_key(&key))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        } else {
            encoded
        };
        entries.insert(target_encoded, record);
    }
    Ok(ExportBundle {
        version: bundle.version,
        entries,
    })
}

fn merge_flock_bytes_detached(
    target: &mut Flock,
    bytes: &[u8],
    peer_id: &str,
    policy: &FlockRowPolicy<'_>,
) -> PortResult<()> {
    if policy.skip.is_none() && policy.map_key.is_none() {
        if bytes.is_empty() {
            return Ok(());
        }
        return target.import_file(bytes.to_vec().into()).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("flock import_file failed: {e}"),
            )
        });
    }
    let filtered = filter_flock_export_bundle(bytes, peer_id, policy)?;
    if filtered.entries.is_empty() {
        return Ok(());
    }
    target.import_json(filtered).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("flock import_json failed: {e}"),
        )
    })
}

fn scan_live_flock_rows(flock: &mut Flock) -> PortResult<BTreeMap<String, (Vec<Value>, Value)>> {
    let rows = flock
        .try_scan(ScanOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut out = BTreeMap::new();
    for row in rows {
        if !row.live {
            continue;
        }
        let Some(val) = row.value else {
            continue;
        };
        let encoded = serde_json::to_string(&row.key)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        out.insert(encoded, (row.key, val));
    }
    Ok(out)
}

fn diff_flock(before: &mut Flock, after: &mut Flock) -> PortResult<RowChanges> {
    let a = scan_live_flock_rows(before)?;
    let b = scan_live_flock_rows(after)?;
    let mut keys = BTreeSet::new();
    keys.extend(a.keys().cloned());
    keys.extend(b.keys().cloned());
    let mut changes = RowChanges::default();
    for key in keys {
        let was = a.get(&key).map(|(_, v)| v);
        let now = b.get(&key).map(|(_, v)| v);
        if was == now {
            continue;
        }
        match (was, now) {
            (None, Some(_)) => changes.added += 1,
            (Some(_), None) => changes.deleted += 1,
            (Some(_), Some(_)) => changes.updated += 1,
            (None, None) => {}
        }
    }
    Ok(changes)
}

fn authorize_flock_changes(
    codec: &str,
    before: &mut Flock,
    after: &mut Flock,
    actor_user_id: &str,
    machine_owner_user_id: Option<&str>,
) -> PortResult<Option<String>> {
    let rows = scan_live_flock_rows(before)?;
    for (_, (key, before_val)) in rows {
        let after_val = after.get(key.clone());
        if after_val.as_ref() == Some(&before_val) {
            continue;
        }
        let family = key.first().and_then(Value::as_str).unwrap_or("");
        if codec == "workspace-catalog/v1" && family == "agentRole" {
            let owner = before_val.get("ownerUserId").and_then(Value::as_str);
            if owner != Some(actor_user_id) {
                let id_label = key.get(1).map(format_key_element).unwrap_or_default();
                return Ok(Some(format!(
                    "Changes another member's Agent Role {id_label}"
                )));
            }
        } else if codec == "schedule-registry/v1" && family == "schedule" {
            let owner = before_val.get("ownerId").and_then(Value::as_str);
            if owner != Some(actor_user_id) {
                let id_label = key.get(1).map(format_key_element).unwrap_or_default();
                return Ok(Some(format!(
                    "Changes another member's schedule {id_label}"
                )));
            }
        } else if codec == "machine-catalog/v1" && machine_owner_user_id != Some(actor_user_id) {
            return Ok(Some(
                "Changes a machine the importer does not own".to_string(),
            ));
        }
    }
    Ok(None)
}

fn meta_row_doc_id(key: &[Value]) -> Option<&str> {
    let family = key.first()?.as_str()?;
    if matches!(family, "e" | "m" | "ef" | "efx") {
        key.get(1)?.as_str()
    } else {
        None
    }
}

fn map_meta_key(key: &[Value], source_workspace_id: &str, target_workspace_id: &str) -> Vec<Value> {
    let family = key.first().and_then(Value::as_str);
    if matches!(family, Some("ef" | "efx"))
        && let Some(Value::String(room_id)) = key.get(1)
    {
        let mut mapped = Vec::with_capacity(key.len());
        mapped.push(key[0].clone());
        mapped.push(Value::String(map_bundle_room_id(
            room_id,
            source_workspace_id,
            target_workspace_id,
        )));
        mapped.extend(key[2..].iter().cloned());
        return mapped;
    }
    key.to_vec()
}

/// Meta rows withheld from import: target-owned `["workspace", "securityMode"]`,
/// rows for explicitly withheld rooms, and on cross-workspace import, rows for
/// machine-scoped rooms.
fn skip_meta_row(
    key: &[Value],
    withheld: &BTreeSet<&str>,
    cross_workspace: bool,
    source_workspace_id: &str,
) -> bool {
    if key.len() == 2
        && key[0].as_str() == Some("workspace")
        && key[1].as_str() == Some("securityMode")
    {
        return true;
    }
    let Some(doc_id) = meta_row_doc_id(key) else {
        return false;
    };
    withheld.contains(doc_id)
        || (cross_workspace
            && matches!(
                classify_bundle_room(doc_id, source_workspace_id),
                BundleRoomClass::Room { codec, .. }
                    if bundle_codec_traits(codec).is_some_and(|t| t.machine)
            ))
}

fn cross_workspace_row_withheld(codec: &str, key: &[Value]) -> bool {
    codec == "schedule-registry/v1"
        && !matches!(
            key.first().and_then(Value::as_str),
            Some("schedule" | "tombstone")
        )
}

fn loro_vv_covers(target: &LoroVersionVector, source: &LoroVersionVector) -> bool {
    source
        .iter()
        .all(|(peer, &counter)| target.get(peer).copied().unwrap_or(0) >= counter)
}

fn loro_vv_shares_peer(target: &LoroVersionVector, source: &LoroVersionVector) -> bool {
    source
        .iter()
        .any(|(peer, &counter)| counter > 0 && target.get(peer).copied().unwrap_or(0) > 0)
}

fn collect_attachment_items_from_array(
    entries: &[Value],
    default_session_id: &str,
    out: &mut Vec<WorkspaceBundleAttachmentRef>,
) {
    for entry in entries {
        let item_lists = [
            entry.get("items").and_then(Value::as_array),
            entry
                .get("inputConfig")
                .and_then(|c| c.get("inputBlocks"))
                .and_then(Value::as_array),
        ];
        for items in item_lists.into_iter().flatten() {
            for item in items {
                let Some(item_type) = item.get("type").and_then(Value::as_str) else {
                    continue;
                };
                if item_type == "image" || item_type == "image_group" {
                    out.push(WorkspaceBundleAttachmentRef::Image);
                    continue;
                }
                if item_type != "file" {
                    continue;
                }
                let Some(file_id) = item
                    .get("fileId")
                    .and_then(Value::as_str)
                    .filter(|id| is_safe_session_file_segment(id))
                else {
                    continue;
                };
                let storage_session_id = item
                    .get("storageSessionId")
                    .and_then(Value::as_str)
                    .filter(|sid| is_safe_session_file_segment(sid))
                    .unwrap_or(default_session_id);
                if !is_safe_session_file_segment(storage_session_id) {
                    continue;
                }
                let transport = item
                    .get("transport")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                out.push(WorkspaceBundleAttachmentRef::File {
                    transport,
                    file_id: file_id.to_string(),
                    storage_session_id: storage_session_id.to_string(),
                    sha256: item
                        .get("sha256")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    file_name: item
                        .get("fileName")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    mime_type: item
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                });
            }
        }
    }
}

fn inspect_session_attachments(
    doc: &LoroDoc,
    session_id: &str,
) -> Vec<WorkspaceBundleAttachmentRef> {
    let root = loro_to_json(&doc.get_deep_value());
    let mut out = Vec::new();
    if let Some(history) = root.get("history").and_then(Value::as_array) {
        collect_attachment_items_from_array(history, session_id, &mut out);
    }
    out
}

fn flock_meta_field_str(meta: &mut Flock, doc_id: &str, field: &str) -> Option<String> {
    let val = flock_meta_field_value(meta, doc_id, field)?;
    let trimmed = val.as_str()?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn flock_meta_field_value(meta: &mut Flock, doc_id: &str, field: &str) -> Option<Value> {
    meta.get(vec![
        Value::String("m".to_string()),
        Value::String(doc_id.to_string()),
        Value::String(field.to_string()),
    ])
    .or_else(|| {
        meta.get(vec![
            Value::String("m".to_string()),
            Value::String(doc_id.to_string()),
        ])
        .and_then(|obj| obj.get(field).cloned())
    })
}

fn resolve_room_label(
    room_id: &str,
    meta: &mut Flock,
    titles: &BTreeMap<String, String>,
    source_workspace_id: &str,
) -> Option<String> {
    let doc_id = room_id
        .strip_prefix(BUNDLE_ROOST_ROOM_PREFIX)
        .unwrap_or(room_id);
    if let Some(title) = titles.get(doc_id) {
        return Some(title.clone());
    }
    if let Some(title) = flock_meta_field_str(meta, doc_id, "title") {
        return Some(title);
    }
    if let Some(name) = flock_meta_field_str(meta, doc_id, "name") {
        return Some(name);
    }
    if let Some(sid) = doc_id.strip_prefix("preview-comment-") {
        let session_doc = format!("session-{sid}");
        if let Some(title) = flock_meta_field_str(meta, &session_doc, "title") {
            return Some(title);
        }
    }
    let machine_id = doc_id
        .strip_prefix("machine-")
        .or_else(|| doc_id.strip_prefix(&format!("{source_workspace_id}:mf:")));
    if let Some(mid) = machine_id {
        let machine_doc = format!("machine-{mid}");
        return flock_meta_field_str(meta, &machine_doc, "name");
    }
    None
}

fn machine_owner_user_id(
    target_meta: &mut Flock,
    codec: &str,
    target_room_id: &str,
    target_workspace_id: &str,
) -> Option<String> {
    if codec != "machine-catalog/v1" {
        return None;
    }
    let machine_id = target_room_id.strip_prefix(&format!("{target_workspace_id}:mf:"))?;
    let machine_doc = format!("machine-{machine_id}");
    flock_meta_field_str(target_meta, &machine_doc, "ownerUserId")
}

fn build_session_import_fence(
    doc: &LoroDoc,
    source_meta: &mut Flock,
    source_room_id: &str,
    target_workspace_id: &str,
    actor_user_id: &str,
) -> Value {
    let mut turn_ids = BTreeSet::new();
    let mut queue_item_ids = BTreeSet::new();

    let root = loro_to_json(&doc.get_deep_value());
    if let Some(history) = root.get("history").and_then(Value::as_array) {
        for turn in history {
            if turn.get("role").and_then(Value::as_str) == Some("user")
                && let Some(id) = turn.get("id").and_then(Value::as_str)
                && !id.is_empty()
            {
                turn_ids.insert(id.to_string());
            }
        }
    }

    let mq = doc.get_movable_list("mq");
    for idx in 0..mq.len() {
        let Some(ValueOrContainer::Container(container)) = mq.get(idx) else {
            continue;
        };
        let Ok(item_map) = container.into_map() else {
            continue;
        };
        queue_item_ids.insert(item_map.id().to_string());
        if let Some(ValueOrContainer::Value(LoroValue::String(user_turn_id))) =
            item_map.get("userTurnId")
            && !user_turn_id.is_empty()
        {
            turn_ids.insert(user_turn_id.to_string());
        }
    }

    for field in ["latestUserMsgId", "processingUserMsgId"] {
        if let Some(Value::String(id)) = flock_meta_field_value(source_meta, source_room_id, field)
            && !id.is_empty()
        {
            turn_ids.insert(id);
        }
    }
    for field in ["steerTurnStatuses", "queuePromotionLedger"] {
        if let Some(Value::Object(map)) = flock_meta_field_value(source_meta, source_room_id, field)
        {
            for (id, record) in map {
                turn_ids.insert(id);
                if let Some(user_turn_id) = record.get("userTurnId").and_then(Value::as_str) {
                    turn_ids.insert(user_turn_id.to_string());
                }
            }
        }
    }

    let mut obj = serde_json::Map::new();
    obj.insert("workspaceId".to_string(), json!(target_workspace_id));
    obj.insert(
        "turnIds".to_string(),
        Value::Array(turn_ids.into_iter().map(Value::String).collect()),
    );
    obj.insert(
        "queueItemIds".to_string(),
        Value::Array(queue_item_ids.into_iter().map(Value::String).collect()),
    );
    if !actor_user_id.trim().is_empty() {
        obj.insert("importedBy".to_string(), json!(actor_user_id));
    }
    Value::Object(obj)
}

fn build_schedule_import_fence(doc: &LoroDoc, target_workspace_id: &str) -> Option<Value> {
    let def = doc.get_map("definition");
    let Some(ValueOrContainer::Value(LoroValue::String(activation_id))) = def.get("activationId")
    else {
        return None;
    };
    Some(json!({
        "workspaceId": target_workspace_id,
        "activationId": activation_id.as_str(),
    }))
}

fn merge_import_fence(previous: Option<&Value>, next: Value) -> Value {
    let Some(next_turn_ids) = next.get("turnIds").and_then(Value::as_array) else {
        return next;
    };
    let Some(prev_obj) = previous.and_then(Value::as_object) else {
        return next;
    };
    if prev_obj.get("workspaceId").and_then(Value::as_str)
        != next.get("workspaceId").and_then(Value::as_str)
    {
        return next;
    }

    let union_strings = |prev_key: &str, next_arr: &[Value]| -> Value {
        let mut set = BTreeSet::new();
        if let Some(arr) = prev_obj.get(prev_key).and_then(Value::as_array) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    set.insert(s.to_string());
                }
            }
        }
        for item in next_arr {
            if let Some(s) = item.as_str() {
                set.insert(s.to_string());
            }
        }
        Value::Array(set.into_iter().map(Value::String).collect())
    };

    let next_queue_ids = next
        .get("queueItemIds")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut merged = next
        .as_object()
        .cloned()
        .unwrap_or_else(serde_json::Map::new);
    merged.insert(
        "turnIds".to_string(),
        union_strings("turnIds", next_turn_ids),
    );
    merged.insert(
        "queueItemIds".to_string(),
        union_strings("queueItemIds", next_queue_ids),
    );
    Value::Object(merged)
}

fn room_write_rank(model: WorkspaceBundleRoomModel) -> u8 {
    match model {
        WorkspaceBundleRoomModel::Loro => 0,
        WorkspaceBundleRoomModel::Flock => 1,
        WorkspaceBundleRoomModel::Meta => 2,
        WorkspaceBundleRoomModel::Roost => 3,
    }
}

impl LoroEngineHub {
    pub(crate) fn require_bundle_export_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let state = self.workspace_e2ee_lifecycle_state(workspace_id);
        match state.mode {
            WorkspaceSecurityMode::Plaintext => Ok(()),
            WorkspaceSecurityMode::Encrypted { .. } => {
                if state.receiving_held {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "encrypted workspace is locked or receiving is held; unlock it on this machine before exporting",
                    ));
                }
                if state.installed_epochs.is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "encrypted workspace is locked (no epoch keys installed); unlock it on this machine before exporting",
                    ));
                }
                Ok(())
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace security mode is unknown; refusing bundle export",
            )),
        }
    }

    pub(crate) fn require_bundle_import_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let state = self.workspace_e2ee_lifecycle_state(workspace_id);
        match state.mode {
            WorkspaceSecurityMode::Plaintext => Ok(()),
            WorkspaceSecurityMode::Encrypted { .. } => {
                if state.receiving_held {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "encrypted workspace is locked or receiving is held; unlock it on this machine before importing",
                    ));
                }
                if state.sealing_held {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "encrypted workspace writes are held (sealing held); unlock it with write access before importing",
                    ));
                }
                if state.active_write_epoch.is_none() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "encrypted workspace is locked (no active write epoch key); unlock it on this machine before importing",
                    ));
                }
                Ok(())
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace security mode is unknown; refusing bundle import",
            )),
        }
    }

    fn export_raw_bytes_if_exists(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        is_flock: bool,
    ) -> PortResult<Option<Vec<u8>>> {
        let req = if is_flock {
            ClientRequest::FlockExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            }
        } else {
            ClientRequest::LoroExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            }
        };
        match self.engine().execute(req) {
            Ok(RpcResult::RawBytes { bytes_b64, .. }) => {
                if bytes_b64.is_empty() {
                    return Ok(None);
                }
                let bytes = STANDARD
                    .decode(&bytes_b64)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                if bytes.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(bytes))
                }
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for raw room export",
            )),
            Err(RepoError::RoomNotFound(_)) => Ok(None),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub(crate) fn export_flock_bytes_or_empty(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<Vec<u8>> {
        if let Some(bytes) = self.export_raw_bytes_if_exists(workspace_id, room, true)? {
            return Ok(bytes);
        }
        let mut empty = Flock::create(FormatConfig::v1(), self.machine_id().0.clone())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        export_flock_file_bytes(&mut empty)
    }

    pub(crate) fn import_flock_bundle_into_engine(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        bundle: ExportBundle,
    ) -> PortResult<()> {
        self.apply_flock_bundle(workspace_id, room, bundle, true)
    }

    // Reopening an existing local installation is not a new user write.
    fn apply_flock_bundle(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        bundle: ExportBundle,
        enqueue_outbox: bool,
    ) -> PortResult<()> {
        if bundle.entries.is_empty() {
            return Ok(());
        }
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let entry_count = bundle.entries.len();
        let (req, _delta_vv, compact_len) =
            build_flock_import_request(&workspace_id.0, room, bundle, enqueue_outbox)?;
        let should_compact = entry_count >= 32 || compact_len >= 128 * 1024;
        drop(self.execute(req)?);
        if should_compact {
            lody_telemetry::ResultObserveExt::log_warn_if_err(
                self.engine().execute(ClientRequest::CompactRoom {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    writer: None,
                }),
                "engine.compact_large_flock_bundle_import",
            );
        }
        Ok(())
    }

    pub(crate) fn list_workspace_bundle_sync_rooms_impl(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<DataPlaneRoom>> {
        self.require_bundle_export_ready(workspace_id)?;
        let meta_bytes = self.export_flock_bytes_or_empty(workspace_id, &RoomKey::meta())?;
        let mut meta_flock = open_flock_from_bytes(Some(&meta_bytes), &self.machine_id().0)?;
        let live_meta = scan_live_flock_rows(&mut meta_flock)?;
        let mut rooms = Vec::new();
        for (key, val) in live_meta.values() {
            if key.len() != 2 || val.as_bool() != Some(true) {
                continue;
            }
            let Some(family) = key.first().and_then(Value::as_str) else {
                continue;
            };
            let Some(room_id) = key.get(1).and_then(Value::as_str) else {
                continue;
            };
            match (family, classify_bundle_room(room_id, &workspace_id.0)) {
                (
                    "e",
                    BundleRoomClass::Room {
                        model: WorkspaceBundleRoomModel::Loro,
                        ..
                    },
                ) => rooms.push(DataPlaneRoom::Doc {
                    doc_id: room_id.to_string(),
                }),
                (
                    "ef",
                    BundleRoomClass::Room {
                        model: WorkspaceBundleRoomModel::Flock,
                        ..
                    },
                ) => rooms.push(DataPlaneRoom::FlockDoc {
                    flock_doc_id: room_id.to_string(),
                }),
                _ => {}
            }
        }
        Ok(rooms)
    }

    pub(crate) fn export_workspace_bundle_rooms_impl(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceBundleEngineExport> {
        self.require_bundle_export_ready(workspace_id)?;

        let meta_bytes = self.export_flock_bytes_or_empty(workspace_id, &RoomKey::meta())?;
        let mut meta_flock = open_flock_from_bytes(Some(&meta_bytes), &self.machine_id().0)?;
        let live_meta = scan_live_flock_rows(&mut meta_flock)?;
        let raw_meta_bundle = meta_flock.export_json(None, None, None);

        let mut known_doc_ids = BTreeSet::new();
        let mut known_flock_ids = BTreeSet::new();
        for encoded_key in raw_meta_bundle.entries.keys() {
            if let Ok(key) = serde_json::from_str::<Vec<Value>>(encoded_key)
                && key.len() == 2
                && let Some(room_id) = key.get(1).and_then(Value::as_str)
            {
                match key.first().and_then(Value::as_str) {
                    Some("e") => {
                        known_doc_ids.insert(room_id.to_string());
                    }
                    Some("ef") => {
                        known_flock_ids.insert(room_id.to_string());
                    }
                    _ => {}
                }
            }
        }

        let mut active_docs = BTreeSet::new();
        let mut active_flocks = BTreeSet::new();
        let mut history_backends: BTreeMap<String, String> = BTreeMap::new();
        let mut known_machine_ids = BTreeSet::from([self.machine_id().0.clone()]);

        for (key, val) in live_meta.values() {
            let family = key.first().and_then(Value::as_str);
            if family == Some("e")
                && key.len() == 2
                && let Some(doc_id) = key.get(1).and_then(Value::as_str)
                && val.as_bool() == Some(true)
            {
                active_docs.insert(doc_id.to_string());
                if let Some(mid) = doc_id.strip_prefix("machine-")
                    && !mid.is_empty()
                {
                    known_machine_ids.insert(mid.to_string());
                }
            } else if family == Some("ef")
                && key.len() == 2
                && let Some(flock_id) = key.get(1).and_then(Value::as_str)
                && val.as_bool() == Some(true)
            {
                active_flocks.insert(flock_id.to_string());
            } else if family == Some("m")
                && let Some(doc_id) = key.get(1).and_then(Value::as_str)
            {
                if let Some(mid) = doc_id.strip_prefix("machine-")
                    && !mid.is_empty()
                {
                    known_machine_ids.insert(mid.to_string());
                }
                if key.len() == 3
                    && key.get(2).and_then(Value::as_str) == Some("historyBackend")
                    && let Some(backend) = val.as_str()
                {
                    history_backends.insert(doc_id.to_string(), backend.to_string());
                } else if key.len() == 2
                    && let Some(backend) = val.get("historyBackend").and_then(Value::as_str)
                {
                    history_backends
                        .entry(doc_id.to_string())
                        .or_insert_with(|| backend.to_string());
                }
            }
        }

        let mut rooms = Vec::new();
        let mut gaps = Vec::new();

        rooms.push(WorkspaceBundleExportRoom {
            id: BUNDLE_META_ROOM_ID.to_string(),
            model: WorkspaceBundleRoomModel::Meta,
            codec: "meta/v1".to_string(),
            encoding: "flock-file/v1".to_string(),
            bytes: meta_bytes,
            session_attachments: Vec::new(),
        });

        for doc_id in active_docs {
            match classify_bundle_room(&doc_id, &workspace_id.0) {
                BundleRoomClass::Excluded => continue,
                BundleRoomClass::Unknown => {
                    gaps.push(WorkspaceBundleGap {
                        id: doc_id,
                        kind: "unknown".to_string(),
                        reason: "Unknown document kind".to_string(),
                    });
                    continue;
                }
                BundleRoomClass::Room { model, .. } if model != WorkspaceBundleRoomModel::Loro => {
                    gaps.push(WorkspaceBundleGap {
                        id: doc_id,
                        kind: "unknown".to_string(),
                        reason: "Unknown document kind".to_string(),
                    });
                    continue;
                }
                BundleRoomClass::Room {
                    model,
                    codec,
                    encoding,
                } => {
                    let mut session_room_idx: Option<usize> = None;
                    if let Some(raw_bytes) = self.export_raw_bytes_if_exists(
                        workspace_id,
                        &RoomKey::doc(doc_id.clone()),
                        false,
                    )? {
                        let doc = LoroDoc::new();
                        doc.import(&raw_bytes).map_err(|e| {
                            PortError::new(
                                PortErrorKind::Internal,
                                format!("failed to decode exported LoroDoc {doc_id}: {e}"),
                            )
                        })?;
                        if !doc.oplog_vv().is_empty() {
                            let session_attachments = if codec == "session/v1"
                                && let Some(session_id) = doc_id.strip_prefix("session-")
                            {
                                inspect_session_attachments(&doc, session_id)
                            } else {
                                Vec::new()
                            };
                            rooms.push(WorkspaceBundleExportRoom {
                                id: doc_id.clone(),
                                model,
                                codec: codec.to_string(),
                                encoding: encoding.to_string(),
                                bytes: raw_bytes,
                                session_attachments,
                            });
                            session_room_idx = Some(rooms.len() - 1);
                        }
                    }
                    if codec == "session/v1"
                        && history_backends.get(&doc_id).map(String::as_str) == Some("roost")
                        && let Some(session_id) = doc_id.strip_prefix("session-")
                    {
                        match roost_export_visible_entries(self, workspace_id, session_id) {
                            RoostExportRead::Entries(entries) => {
                                let mut roost_attachments = Vec::new();
                                collect_attachment_items_from_array(
                                    &entries,
                                    session_id,
                                    &mut roost_attachments,
                                );
                                if !roost_attachments.is_empty() {
                                    if let Some(idx) = session_room_idx {
                                        rooms[idx].session_attachments.extend(roost_attachments);
                                    } else {
                                        let mut images = 0usize;
                                        for att in roost_attachments {
                                            match att {
                                                WorkspaceBundleAttachmentRef::Image => images += 1,
                                                WorkspaceBundleAttachmentRef::File {
                                                    transport,
                                                    file_id,
                                                    storage_session_id,
                                                    ..
                                                } => {
                                                    let blob_ref = format!(
                                                        "session-file:{storage_session_id}/{file_id}"
                                                    );
                                                    let reason = if transport != "local" {
                                                        "Relay-hosted files are not copied into bundles yet"
                                                    } else {
                                                        "Local file attachments in Roost turns are not copied without a session/v1 room"
                                                    };
                                                    gaps.push(WorkspaceBundleGap {
                                                        id: blob_ref,
                                                        kind: "attachment".to_string(),
                                                        reason: reason.to_string(),
                                                    });
                                                }
                                            }
                                        }
                                        if images > 0 {
                                            gaps.push(WorkspaceBundleGap {
                                                id: doc_id.clone(),
                                                kind: "images".to_string(),
                                                reason: format!(
                                                    "{images} image reference(s) are not copied into bundles yet"
                                                ),
                                            });
                                        }
                                    }
                                }
                                let bytes = serde_json::to_vec(&entries).map_err(|e| {
                                    PortError::new(PortErrorKind::Internal, e.to_string())
                                })?;
                                rooms.push(WorkspaceBundleExportRoom {
                                    id: format!("{BUNDLE_ROOST_ROOM_PREFIX}{doc_id}"),
                                    model: WorkspaceBundleRoomModel::Roost,
                                    codec: "roost-turns/v1".to_string(),
                                    encoding: "json/v1".to_string(),
                                    bytes,
                                    session_attachments: Vec::new(),
                                });
                            }
                            RoostExportRead::Gap { reason } => {
                                gaps.push(WorkspaceBundleGap {
                                    id: doc_id,
                                    kind: "roost".to_string(),
                                    reason,
                                });
                            }
                        }
                    }
                }
            }
        }

        for flock_id in active_flocks {
            match classify_bundle_room(&flock_id, &workspace_id.0) {
                BundleRoomClass::Excluded => continue,
                BundleRoomClass::Unknown => {
                    gaps.push(WorkspaceBundleGap {
                        id: flock_id,
                        kind: "unknown".to_string(),
                        reason: "Unknown Flock document".to_string(),
                    });
                    continue;
                }
                BundleRoomClass::Room { model, .. } if model != WorkspaceBundleRoomModel::Flock => {
                    gaps.push(WorkspaceBundleGap {
                        id: flock_id,
                        kind: "unknown".to_string(),
                        reason: "Unknown Flock document".to_string(),
                    });
                    continue;
                }
                BundleRoomClass::Room {
                    model,
                    codec,
                    encoding,
                } => {
                    let bytes = self.export_flock_bytes_or_empty(
                        workspace_id,
                        &RoomKey::flock(flock_id.clone()),
                    )?;
                    rooms.push(WorkspaceBundleExportRoom {
                        id: flock_id,
                        model,
                        codec: codec.to_string(),
                        encoding: encoding.to_string(),
                        bytes,
                        session_attachments: Vec::new(),
                    });
                }
            }
        }

        // Report non-empty local rooms written directly by Rust subsystems without Meta e/ef rows
        // as gaps instead of silently omitting them or mutating shared Meta.
        let sr_id = format!("{}:sr", workspace_id.0);
        let mut probed_flocks = vec![
            (format!("{}:wf:workspace", workspace_id.0), "catalog"),
            (sr_id.clone(), "schedules"),
            (format!("{}:ti", workspace_id.0), "other"),
        ];
        for mid in known_machine_ids {
            probed_flocks.push((format!("{}:mf:{mid}", workspace_id.0), "machines"));
        }
        let mut schedule_doc_candidates = BTreeSet::new();
        for (flock_id, kind_label) in probed_flocks {
            let is_sr = flock_id == sr_id;
            let Some(raw_bytes) = self.export_raw_bytes_if_exists(
                workspace_id,
                &RoomKey::flock(flock_id.clone()),
                true,
            )?
            else {
                continue;
            };
            let mut flock = open_flock_from_bytes(Some(&raw_bytes), &self.machine_id().0)?;
            let flock_bundle = flock.export_json(None, None, None);
            if is_sr {
                for (key, _) in scan_live_flock_rows(&mut flock)?.into_values() {
                    if key.first().and_then(Value::as_str) == Some("schedule")
                        && key.len() == 2
                        && let Some(sid) = key.get(1).and_then(Value::as_str)
                        && !sid.is_empty()
                    {
                        schedule_doc_candidates.insert(format!("schedule-{sid}"));
                    }
                }
            }
            if !known_flock_ids.contains(&flock_id) && !flock_bundle.entries.is_empty() {
                gaps.push(WorkspaceBundleGap {
                    id: flock_id,
                    kind: kind_label.to_string(),
                    reason: "Room exists in local engine without a Meta existence record (ef); not exported"
                        .to_string(),
                });
            }
        }

        for sched_doc_id in schedule_doc_candidates {
            if known_doc_ids.contains(&sched_doc_id) {
                continue;
            }
            let Some(raw_bytes) = self.export_raw_bytes_if_exists(
                workspace_id,
                &RoomKey::doc(sched_doc_id.clone()),
                false,
            )?
            else {
                continue;
            };
            let doc = LoroDoc::new();
            doc.import(&raw_bytes).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("failed to decode unregistered LoroDoc {sched_doc_id}: {e}"),
                )
            })?;
            if !doc.oplog_vv().is_empty() {
                gaps.push(WorkspaceBundleGap {
                    id: sched_doc_id,
                    kind: "schedules".to_string(),
                    reason: "Schedule document exists in local engine without a Meta existence record (e); not exported"
                        .to_string(),
                });
            }
        }

        Ok(WorkspaceBundleEngineExport { rooms, gaps })
    }

    pub(crate) fn plan_workspace_bundle_import_impl(
        &self,
        workspace_id: &WorkspaceId,
        request: &WorkspaceBundleImportPlanRequest,
    ) -> PortResult<WorkspaceBundleImportPlanResult> {
        self.require_bundle_import_ready(workspace_id)?;

        let meta_entry = request
            .rooms
            .iter()
            .find(|room| room.id == BUNDLE_META_ROOM_ID)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "Bundle has no workspace metadata",
                )
            })?;

        let source_ws = &request.source_workspace_id;
        let target_ws = &workspace_id.0;
        let cross_workspace = source_ws != target_ws;
        let peer_id = self.machine_id().0.clone();

        let target_meta_bytes = self.export_flock_bytes_or_empty(workspace_id, &RoomKey::meta())?;
        let mut target_meta = open_flock_from_bytes(Some(&target_meta_bytes), &peer_id)?;
        let mut provisional = open_flock_from_bytes(Some(&target_meta_bytes), &peer_id)?;

        let no_withheld = BTreeSet::new();
        let skip_provisional =
            |key: &[Value]| skip_meta_row(key, &no_withheld, cross_workspace, source_ws);
        let map_provisional = |key: &[Value]| map_meta_key(key, source_ws, target_ws);
        let provisional_policy = FlockRowPolicy {
            skip: Some(&skip_provisional),
            map_key: cross_workspace.then_some(&map_provisional as &dyn Fn(&[Value]) -> Vec<Value>),
        };
        merge_flock_bytes_detached(
            &mut provisional,
            &meta_entry.bytes,
            &peer_id,
            &provisional_policy,
        )?;

        let mut seen_room_ids = BTreeSet::new();
        for entry in &request.rooms {
            if !seen_room_ids.insert(entry.id.as_str()) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Duplicate room id in bundle: {}", entry.id),
                ));
            }
        }

        let mut titles = BTreeMap::new();
        let mut planned_rooms = Vec::new();
        let gaps = request.gaps.clone();
        let session_docs_by_id: BTreeMap<String, &[u8]> = request
            .rooms
            .iter()
            .filter(|room| {
                room.model == WorkspaceBundleRoomModel::Loro && room.codec == "session/v1"
            })
            .map(|room| {
                (
                    map_bundle_room_id(&room.id, source_ws, target_ws),
                    room.bytes.as_slice(),
                )
            })
            .collect();

        for entry in &request.rooms {
            if entry.model == WorkspaceBundleRoomModel::Meta {
                continue;
            }
            let traits = bundle_codec_traits(&entry.codec).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("Unknown bundle codec: {}", entry.codec),
                )
            })?;
            let is_roost = entry.model == WorkspaceBundleRoomModel::Roost;
            let target_id = if is_roost {
                let Some(doc_id) = entry.id.strip_prefix(BUNDLE_ROOST_ROOM_PREFIX) else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Invalid Roost room id: {}", entry.id),
                    ));
                };
                if !doc_id.starts_with("session-") || doc_id.len() <= "session-".len() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Invalid Roost room id: {}", entry.id),
                    ));
                }
                doc_id.to_string()
            } else {
                map_bundle_room_id(&entry.id, source_ws, target_ws)
            };

            let make_room =
                |action: &str,
                 state: Option<&str>,
                 reason: Option<&str>,
                 detail: Option<String>| WorkspaceBundlePlannedRoom {
                    plan: WorkspaceBundlePlanRoom {
                        id: entry.id.clone(),
                        kind: traits.kind.to_string(),
                        counted: traits.counted,
                        action: action.to_string(),
                        state: state.map(str::to_string),
                        reason: reason.map(str::to_string),
                        detail,
                        label: None,
                    },
                    target_id: target_id.clone(),
                    model: entry.model,
                    codec: entry.codec.clone(),
                };

            if cross_workspace && traits.machine {
                planned_rooms.push(make_room("skip", None, Some("machine-room"), None));
                continue;
            }

            let existence_key = if entry.model == WorkspaceBundleRoomModel::Flock {
                "ef"
            } else {
                "e"
            };
            let exists_in_provisional = provisional
                .get(vec![
                    Value::String(existence_key.to_string()),
                    Value::String(target_id.clone()),
                ])
                .and_then(|v| v.as_bool())
                == Some(true);
            if !exists_in_provisional {
                planned_rooms.push(make_room("skip", None, Some("deleted-in-target"), None));
                continue;
            }

            let is_resumed_roost = is_roost && request.resume_roost_room_ids.contains(&entry.id);
            if is_roost
                && !is_resumed_roost
                && (target_meta
                    .get(vec![
                        Value::String("e".to_string()),
                        Value::String(target_id.clone()),
                    ])
                    .and_then(|v| v.as_bool())
                    == Some(true)
                    || roost_import::target_session_doc_has_history(
                        self,
                        workspace_id,
                        &target_id,
                    )?)
            {
                planned_rooms.push(make_room("skip", None, Some("roost-exists"), None));
                continue;
            }

            if is_roost {
                drop(roost_import::parse_and_validate_roost_turns(
                    &entry.id,
                    &entry.bytes,
                )?);
                if let Some(session_bytes) = session_docs_by_id.get(&target_id)
                    && roost_import::bundled_session_doc_has_history(&target_id, session_bytes)?
                {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!(
                            "bundle session '{}' contains non-empty Loro history alongside {}",
                            target_id, entry.id
                        ),
                    ));
                }
                planned_rooms.push(make_room("merge", Some("new"), None, None));
                continue;
            }

            if entry.model == WorkspaceBundleRoomModel::Loro {
                let incoming = LoroDoc::new();
                incoming.import(&entry.bytes).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid Loro room {}: {e}", entry.id),
                    )
                })?;
                if let Some(ValueOrContainer::Value(LoroValue::String(def_title))) =
                    incoming.get_map("definition").get("title")
                {
                    let trimmed = def_title.trim();
                    if !trimmed.is_empty() {
                        titles.insert(entry.id.clone(), trimmed.to_string());
                    }
                }
                let current_doc = LoroDoc::new();
                if let Some(target_bytes) = self.export_raw_bytes_if_exists(
                    workspace_id,
                    &RoomKey::doc(target_id.clone()),
                    false,
                )? {
                    current_doc.import(&target_bytes).map_err(|e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("failed to decode target LoroDoc {target_id}: {e}"),
                        )
                    })?;
                }
                let target_vv = current_doc.oplog_vv();
                let source_vv = incoming.oplog_vv();
                if target_vv.is_empty() {
                    planned_rooms.push(make_room("merge", Some("new"), None, None));
                } else if !loro_vv_shares_peer(&target_vv, &source_vv) {
                    planned_rooms.push(make_room("skip", None, Some("unrelated-same-id"), None));
                } else {
                    let state = if loro_vv_covers(&target_vv, &source_vv) {
                        "unchanged"
                    } else {
                        "merge"
                    };
                    planned_rooms.push(make_room("merge", Some(state), None, None));
                }
                continue;
            }

            // Flock room planning
            let target_bytes = self.export_raw_bytes_if_exists(
                workspace_id,
                &RoomKey::flock(target_id.clone()),
                true,
            )?;
            let mut current = open_flock_from_bytes(target_bytes.as_deref(), &peer_id)?;
            let mut merged = open_flock_from_bytes(target_bytes.as_deref(), &peer_id)?;
            let skip_flock = |key: &[Value]| -> bool {
                cross_workspace && cross_workspace_row_withheld(&entry.codec, key)
            };
            let flock_policy = FlockRowPolicy {
                skip: cross_workspace.then_some(&skip_flock as &dyn Fn(&[Value]) -> bool),
                map_key: None,
            };
            merge_flock_bytes_detached(&mut merged, &entry.bytes, &peer_id, &flock_policy)?;
            let rows = diff_flock(&mut current, &mut merged)?;
            let machine_owner =
                machine_owner_user_id(&mut target_meta, &entry.codec, &target_id, target_ws);
            if let Some(violation) = authorize_flock_changes(
                &entry.codec,
                &mut current,
                &mut merged,
                &request.actor_user_id,
                machine_owner.as_deref(),
            )? {
                planned_rooms.push(make_room(
                    "skip",
                    None,
                    Some("unauthorized"),
                    Some(violation),
                ));
                continue;
            }
            let state = if current.is_empty() {
                "new"
            } else if rows.is_unchanged() {
                "unchanged"
            } else {
                "merge"
            };
            planned_rooms.push(make_room("merge", Some(state), None, None));
        }

        let mut source_meta = open_flock_from_bytes(Some(&meta_entry.bytes), &peer_id)?;
        for room in &mut planned_rooms {
            let label = resolve_room_label(&room.plan.id, &mut source_meta, &titles, source_ws)
                .or_else(|| {
                    resolve_room_label(&room.plan.id, &mut provisional, &titles, source_ws)
                });
            room.plan.label = label;
        }

        let merged_session_doc_ids: BTreeSet<&str> = planned_rooms
            .iter()
            .filter(|room| {
                room.model == WorkspaceBundleRoomModel::Loro
                    && room.codec == "session/v1"
                    && room.plan.action == "merge"
            })
            .map(|room| room.target_id.as_str())
            .collect();
        let mut withheld_meta_set = BTreeSet::new();
        for room in &planned_rooms {
            if room.plan.action == "skip"
                && room.plan.reason.as_deref() != Some("deleted-in-target")
            {
                withheld_meta_set.insert(room.plan.id.clone());
                if room.model == WorkspaceBundleRoomModel::Roost
                    && room.plan.reason.as_deref() == Some("roost-exists")
                    && (!merged_session_doc_ids.contains(room.target_id.as_str())
                        || flock_meta_field_str(
                            &mut target_meta,
                            &room.target_id,
                            "historyBackend",
                        )
                        .as_deref()
                            == Some("loro"))
                {
                    withheld_meta_set.insert(room.target_id.clone());
                }
            }
        }
        let withheld_meta_ids: Vec<String> = withheld_meta_set.into_iter().collect();
        let withheld_set: BTreeSet<&str> = withheld_meta_ids.iter().map(String::as_str).collect();

        let mut merged_meta = open_flock_from_bytes(Some(&target_meta_bytes), &peer_id)?;
        let skip_final_meta =
            |key: &[Value]| skip_meta_row(key, &withheld_set, cross_workspace, source_ws);
        let final_meta_policy = FlockRowPolicy {
            skip: Some(&skip_final_meta),
            map_key: cross_workspace.then_some(&map_provisional as &dyn Fn(&[Value]) -> Vec<Value>),
        };
        merge_flock_bytes_detached(
            &mut merged_meta,
            &meta_entry.bytes,
            &peer_id,
            &final_meta_policy,
        )?;
        let meta_rows = diff_flock(&mut target_meta, &mut merged_meta)?;
        let meta_state = if meta_rows.is_unchanged() {
            "unchanged"
        } else {
            "merge"
        };
        planned_rooms.push(WorkspaceBundlePlannedRoom {
            plan: WorkspaceBundlePlanRoom {
                id: meta_entry.id.clone(),
                kind: "other".to_string(),
                counted: false,
                action: "merge".to_string(),
                state: Some(meta_state.to_string()),
                reason: None,
                detail: None,
                label: None,
            },
            target_id: meta_entry.id.clone(),
            model: WorkspaceBundleRoomModel::Meta,
            codec: meta_entry.codec.clone(),
        });

        planned_rooms.sort_by_key(|room| room_write_rank(room.model));
        let rooms = planned_rooms.iter().map(|room| room.plan.clone()).collect();

        Ok(WorkspaceBundleImportPlanResult {
            plan: WorkspaceBundlePlan {
                digest: request.digest.clone(),
                source_workspace_id: source_ws.clone(),
                target_workspace_id: target_ws.clone(),
                gaps,
                rooms,
            },
            ordered_rooms: planned_rooms,
            withheld_meta_ids,
        })
    }

    pub(crate) fn apply_workspace_bundle_room_impl(
        &self,
        workspace_id: &WorkspaceId,
        request: &WorkspaceBundleApplyRoomRequest<'_>,
    ) -> PortResult<()> {
        self.require_bundle_import_ready(workspace_id)?;

        let target_ws = &workspace_id.0;
        let cross_workspace = request.source_workspace_id != target_ws;
        let peer_id = self.machine_id().0.clone();

        match request.model {
            WorkspaceBundleRoomModel::Meta => {
                let withheld_set: BTreeSet<&str> = request
                    .withheld_meta_ids
                    .iter()
                    .map(String::as_str)
                    .collect();
                let skip_meta = |key: &[Value]| {
                    skip_meta_row(
                        key,
                        &withheld_set,
                        cross_workspace,
                        request.source_workspace_id,
                    )
                };
                let map_meta =
                    |key: &[Value]| map_meta_key(key, request.source_workspace_id, target_ws);
                let policy = FlockRowPolicy {
                    skip: Some(&skip_meta),
                    map_key: cross_workspace
                        .then_some(&map_meta as &dyn Fn(&[Value]) -> Vec<Value>),
                };
                let bundle = filter_flock_export_bundle(request.bytes, &peer_id, &policy)?;
                self.import_flock_bundle_into_engine(workspace_id, &RoomKey::meta(), bundle)?;
                self.notify_push_sink(target_ws, DataPlaneRoom::Meta);
                Ok(())
            }
            WorkspaceBundleRoomModel::Loro => {
                let room = RoomKey::doc(request.target_id.to_string());
                self.ensure_room(workspace_id, &room, BTreeMap::new())?;
                if !request.bytes.is_empty() {
                    drop(self.execute(ClientRequest::LoroImportRaw {
                        namespace: target_ws.clone(),
                        room,
                        bytes_b64: STANDARD.encode(request.bytes),
                        writer: None,
                    })?);
                }
                let needs_fence = cross_workspace && request.state != Some("unchanged");
                if needs_fence {
                    let incoming = LoroDoc::new();
                    incoming.import(request.bytes).map_err(|e| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("invalid Loro room {}: {e}", request.source_room_id),
                        )
                    })?;
                    let next_fence = match request.codec {
                        "schedule/v1" => build_schedule_import_fence(&incoming, target_ws),
                        "session/v1" => {
                            let mut source_meta =
                                open_flock_from_bytes(Some(request.source_meta_bytes), &peer_id)?;
                            Some(build_session_import_fence(
                                &incoming,
                                &mut source_meta,
                                request.source_room_id,
                                target_ws,
                                request.actor_user_id,
                            ))
                        }
                        _ => None,
                    };
                    if let Some(fence) = next_fence {
                        let meta_room = RoomKey::meta();
                        let previous = self.flock_get_optional(
                            workspace_id,
                            &meta_room,
                            &["m", request.target_id, "importFence"],
                        )?;
                        let merged = merge_import_fence(previous.as_ref(), fence);
                        self.flock_put(
                            workspace_id,
                            &meta_room,
                            &["m", request.target_id, "importFence"],
                            &merged,
                        )?;
                        self.notify_push_sink(target_ws, DataPlaneRoom::Meta);
                    }
                }
                self.notify_push_sink(
                    target_ws,
                    DataPlaneRoom::Doc {
                        doc_id: request.target_id.to_string(),
                    },
                );
                Ok(())
            }
            WorkspaceBundleRoomModel::Flock => {
                let room = RoomKey::flock(request.target_id.to_string());
                let skip_flock = |key: &[Value]| -> bool {
                    cross_workspace && cross_workspace_row_withheld(request.codec, key)
                };
                let policy = FlockRowPolicy {
                    skip: cross_workspace.then_some(&skip_flock as &dyn Fn(&[Value]) -> bool),
                    map_key: None,
                };
                let bundle = filter_flock_export_bundle(request.bytes, &peer_id, &policy)?;
                self.import_flock_bundle_into_engine(workspace_id, &room, bundle)?;
                self.notify_push_sink(
                    target_ws,
                    DataPlaneRoom::FlockDoc {
                        flock_doc_id: request.target_id.to_string(),
                    },
                );
                Ok(())
            }
            WorkspaceBundleRoomModel::Roost => {
                roost_import::apply_roost_turns_import(self, workspace_id, request)?;
                self.notify_push_sink(
                    target_ws,
                    DataPlaneRoom::Doc {
                        doc_id: request.target_id.to_string(),
                    },
                );
                self.notify_push_sink(target_ws, DataPlaneRoom::Meta);
                Ok(())
            }
        }
    }

    pub(crate) fn write_workspace_bundle_receipt_impl(
        &self,
        workspace_id: &WorkspaceId,
        source_workspace_id: &str,
        digest: &str,
        actor_user_id: &str,
        imported_at: &str,
    ) -> PortResult<()> {
        self.require_bundle_import_ready(workspace_id)?;
        let wf_id = format!("{}:wf:workspace", workspace_id.0);
        let meta_room = RoomKey::meta();
        if self
            .flock_get_optional(workspace_id, &meta_room, &["ef", &wf_id])?
            .is_none()
        {
            self.flock_put(workspace_id, &meta_room, &["ef", &wf_id], &json!(true))?;
            self.notify_push_sink(&workspace_id.0, DataPlaneRoom::Meta);
        }
        let wf_room = RoomKey::flock(wf_id.clone());
        if self
            .flock_get_optional(workspace_id, &wf_room, &["importReceipt", digest])?
            .is_none()
        {
            self.flock_put(
                workspace_id,
                &wf_room,
                &["importReceipt", digest],
                &json!({
                    "actorUserId": actor_user_id,
                    "sourceWorkspaceId": source_workspace_id,
                    "digest": digest,
                    "importedAt": imported_at,
                }),
            )?;
            self.notify_push_sink(
                &workspace_id.0,
                DataPlaneRoom::FlockDoc {
                    flock_doc_id: wf_id,
                },
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneRoom, MachineId, WorkspaceBundleImportRoomInput};
    use loro::{LoroList, LoroMap};
    use std::sync::Arc;

    #[test]
    fn inspects_session_attachments_and_builds_session_and_schedule_import_fences() {
        let doc = LoroDoc::new();
        let history = doc.get_list("history");
        let u1 = history.push_container(LoroMap::new()).expect("push u1");
        u1.insert("id", "turn-u1").expect("id");
        u1.insert("role", "user").expect("role");
        let items = u1
            .insert_container("items", LoroList::new())
            .expect("items");
        let file_item = items.push_container(LoroMap::new()).expect("file");
        file_item.insert("type", "file").expect("type");
        file_item.insert("transport", "local").expect("transport");
        file_item.insert("fileId", "f_1").expect("fileId");
        file_item.insert("fileName", "spec.md").expect("fileName");
        let img_item = items.push_container(LoroMap::new()).expect("img");
        img_item.insert("type", "image").expect("type");

        let mq = doc.get_movable_list("mq");
        let queued = mq.insert_container(0, LoroMap::new()).expect("mq item");
        queued.insert("userTurnId", "turn-q1").expect("userTurnId");
        doc.commit();

        let attachments = inspect_session_attachments(&doc, "s1");
        assert_eq!(attachments.len(), 2);
        assert!(matches!(
            &attachments[0],
            WorkspaceBundleAttachmentRef::File {
                transport,
                file_id,
                storage_session_id,
                ..
            } if transport == "local" && file_id == "f_1" && storage_session_id == "s1"
        ));
        assert!(matches!(
            &attachments[1],
            WorkspaceBundleAttachmentRef::Image
        ));

        let mut source_meta = Flock::create(FormatConfig::v1(), "peer-src").expect("flock");
        source_meta
            .put(
                vec![
                    Value::String("m".into()),
                    Value::String("session-s1".into()),
                    Value::String("latestUserMsgId".into()),
                ],
                json!("turn-latest"),
                Some(100),
            )
            .expect("put");
        let fence =
            build_session_import_fence(&doc, &mut source_meta, "session-s1", "ws_b", "admin-1");
        assert_eq!(fence["workspaceId"], "ws_b");
        assert_eq!(fence["importedBy"], "admin-1");
        let turn_ids: BTreeSet<String> = fence["turnIds"]
            .as_array()
            .expect("turnIds")
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        assert_eq!(
            turn_ids,
            BTreeSet::from([
                "turn-u1".to_string(),
                "turn-q1".to_string(),
                "turn-latest".to_string(),
            ])
        );
        assert_eq!(fence["queueItemIds"].as_array().expect("mq ids").len(), 1);

        let sched_doc = LoroDoc::new();
        sched_doc
            .get_map("definition")
            .insert("activationId", "act-42")
            .expect("act");
        sched_doc.commit();
        let sched_fence = build_schedule_import_fence(&sched_doc, "ws_b").expect("sched fence");
        assert_eq!(
            sched_fence,
            json!({ "workspaceId": "ws_b", "activationId": "act-42" })
        );
    }

    #[test]
    fn cross_workspace_schedule_registry_withholds_runtime_rows_and_preserves_clocks() {
        let hub = LoroEngineHub::in_memory(MachineId("m-eng".to_string()));
        let ws_a = WorkspaceId("ws_a".to_string());
        let ws_b = WorkspaceId("ws_b".to_string());

        let mut meta = Flock::create(FormatConfig::v1(), "p-meta").expect("meta");
        meta.put(
            vec![Value::String("ef".into()), Value::String("ws_a:sr".into())],
            json!(true),
            Some(100),
        )
        .expect("put ef");
        let meta_bytes = meta.export_file_bytes().expect("meta bytes");

        let mut sr = Flock::create(FormatConfig::v1(), "p-sr").expect("sr");
        sr.put(
            vec![Value::String("schedule".into()), Value::String("x".into())],
            json!({"on": true}),
            Some(200),
        )
        .expect("put sched");
        sr.put(
            vec![
                Value::String("runtime".into()),
                Value::String("x".into()),
                Value::String("m1".into()),
            ],
            json!({"next": 1}),
            Some(201),
        )
        .expect("put runtime");
        let sr_bytes = sr.export_file_bytes().expect("sr bytes");

        let plan_res = hub
            .plan_workspace_bundle_import_impl(
                &ws_b,
                &WorkspaceBundleImportPlanRequest {
                    digest: "0".repeat(64),
                    source_workspace_id: ws_a.0.clone(),
                    actor_user_id: "owner-1".to_string(),
                    rooms: vec![
                        WorkspaceBundleImportRoomInput {
                            id: "meta".to_string(),
                            model: WorkspaceBundleRoomModel::Meta,
                            codec: "meta/v1".to_string(),
                            encoding: "flock-file/v1".to_string(),
                            bytes: meta_bytes.clone(),
                        },
                        WorkspaceBundleImportRoomInput {
                            id: "ws_a:sr".to_string(),
                            model: WorkspaceBundleRoomModel::Flock,
                            codec: "schedule-registry/v1".to_string(),
                            encoding: "flock-file/v1".to_string(),
                            bytes: sr_bytes.clone(),
                        },
                    ],
                    gaps: Vec::new(),
                    resume_roost_room_ids: BTreeSet::new(),
                },
            )
            .expect("plan");
        let sr_plan = plan_res
            .ordered_rooms
            .iter()
            .find(|r| r.plan.id == "ws_a:sr")
            .expect("sr plan");
        assert_eq!(sr_plan.target_id, "ws_b:sr");
        assert_eq!(sr_plan.plan.action, "merge");

        hub.apply_workspace_bundle_room_impl(
            &ws_b,
            &WorkspaceBundleApplyRoomRequest {
                source_room_id: "ws_a:sr",
                target_id: "ws_b:sr",
                model: WorkspaceBundleRoomModel::Flock,
                codec: "schedule-registry/v1",
                state: Some("new"),
                bytes: &sr_bytes,
                source_workspace_id: "ws_a",
                source_meta_bytes: &meta_bytes,
                withheld_meta_ids: &plan_res.withheld_meta_ids,
                actor_user_id: "owner-1",
            },
        )
        .expect("apply sr");

        let dp: &dyn lody_ports::DataPlaneSyncPort = hub.as_ref();
        let target_sr = DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_b:sr".to_string(),
        };
        assert_eq!(
            dp.flock_get_value(&ws_b, &target_sr, &["schedule", "x"])
                .expect("read sched"),
            Some(json!({"on": true}))
        );
        assert_eq!(
            dp.flock_get_value(&ws_b, &target_sr, &["runtime", "x", "m1"])
                .expect("read runtime"),
            None
        );
    }

    #[test]
    fn export_reports_unregistered_schedule_and_machine_rooms_as_gaps_without_mutating_meta() {
        use crate::FlockProjectStore;
        use lody_ports::ProjectStorePort;

        let dir = tempfile::TempDir::new().expect("tmp");
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-sched".to_string()))
            .expect("open hub");
        let ws = WorkspaceId("local".to_string());
        hub.flock_put(
            &ws,
            &crate::schedules::schedule_registry_room(&ws),
            &["schedule", "daily_check"],
            &json!({ "scheduleId": "daily_check", "title": "Daily Check" }),
        )
        .expect("seed schedule row");
        let doc_roots = std::collections::BTreeMap::from([(
            "definition".to_string(),
            loro_repo_engine::DocRootContainerKind::Map,
        )]);
        let doc_room = crate::schedules::schedule_doc_room("daily_check");
        hub.ensure_room(&ws, &doc_room, doc_roots.clone())
            .expect("seed schedule doc room");
        let wire =
            crate::hub::value_to_wire(&json!({ "scheduleId": "daily_check" })).expect("wire");
        drop(
            hub.execute(ClientRequest::DocApplyPatch {
                namespace: ws.0.clone(),
                room: doc_room,
                patch: loro_repo_types::WirePatch(loro_json_patch::JsonPatch::from(vec![
                    loro_json_patch::JsonOp::Set {
                        path: loro_json_patch::JsonPath::from(vec![loro_json_patch::PathSeg::Key(
                            "definition".to_string(),
                        )]),
                        value: wire.0,
                    },
                ])),
                writer: None,
                precondition: None,
                root_containers: doc_roots,
                doc_schema: None,
            })
            .expect("seed schedule doc"),
        );

        let proj_store = FlockProjectStore::new(Arc::clone(&hub), ws.clone());
        let proj_dir = dir.path().join("repo-proj");
        std::fs::create_dir_all(&proj_dir).expect("mkdir");
        proj_store
            .register_project("proj-a", &proj_dir)
            .expect("register project");

        // Confirm Meta has no ef/e rows before export.
        assert!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["ef", "local:sr"])
                .expect("meta")
                .is_none()
        );
        assert!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "schedule-daily_check"])
                .expect("meta")
                .is_none()
        );

        let exported = hub
            .export_workspace_bundle_rooms_impl(&ws)
            .expect("export rooms");

        // Must never silently drop unregistered schedule registry, schedule doc, or machine catalog.
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "local:sr" && g.kind == "schedules"),
            "missing local:sr gap: {:?}",
            exported.gaps
        );
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "schedule-daily_check" && g.kind == "schedules"),
            "missing schedule-daily_check gap: {:?}",
            exported.gaps
        );
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "local:mf:m-sched" && g.kind == "machines"),
            "missing local:mf:m-sched gap: {:?}",
            exported.gaps
        );

        // Must never mutate shared Meta during export.
        assert!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["ef", "local:sr"])
                .expect("meta after")
                .is_none()
        );
        assert!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "schedule-daily_check"])
                .expect("meta after")
                .is_none()
        );
    }

    #[test]
    fn export_roost_distinguishes_missing_empty_incomplete_corrupt_and_multipage_histories() {
        use crate::session_loro::{roost_append_raw_entry, roost_upsert_raw_entry};
        use lody_ports::DataPlaneSyncPort;
        use loro_repo_engine::RoomKind;
        use loro_repo_types::RoostQuery;

        let dir = tempfile::TempDir::new().expect("tmp");
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-roost".to_string()))
            .expect("open hub");
        let ws = WorkspaceId("ws_roost".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        // Register 5 Roost sessions in Meta (without creating LoroDocs for them):
        // 1. missing: Meta says roost, no RoostStream room exists -> gap
        // 2. empty: Meta says roost, RoostStream exists with 0 turns -> [] room, no gap
        // 3. incomplete: Meta says roost, RoostStream has seq=0 + seq=2 (missing seq=1) -> gap
        // 4. corrupt: Meta says roost, RoostStream has malformed rawEntry / lodyHistory -> gap
        // 5. multipage: Meta says roost, RoostStream has 265 turns + an edited turn -> full array
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-missing"], &json!(true)),
                (&["m", "session-missing", "historyBackend"], &json!("roost")),
                (&["e", "session-empty"], &json!(true)),
                (&["m", "session-empty", "historyBackend"], &json!("roost")),
                (&["e", "session-incomplete"], &json!(true)),
                (
                    &["m", "session-incomplete", "historyBackend"],
                    &json!("roost"),
                ),
                (&["e", "session-corrupt"], &json!(true)),
                (&["m", "session-corrupt", "historyBackend"], &json!("roost")),
                (&["e", "session-lodyenv"], &json!(true)),
                (&["m", "session-lodyenv", "historyBackend"], &json!("roost")),
                (&["e", "session-multipage"], &json!(true)),
                (
                    &["m", "session-multipage", "historyBackend"],
                    &json!("roost"),
                ),
            ],
        )
        .expect("seed meta");

        let roost_room =
            |session: &str| RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{session}", ws.0));
        // 2. Genuine empty Roost stream (room exists, 0 turns).
        let empty_room = roost_room("empty");
        hub.ensure_room(&ws, &empty_room, BTreeMap::new())
            .expect("ensure empty roost stream");

        // 3. Real incomplete Roost turn via ImportRoomState (seq=0 and seq=2 without seq=1).
        let src_dir = tempfile::TempDir::new().expect("src");
        let src_hub = LoroEngineHub::open_dir(src_dir.path(), MachineId("m-src".to_string()))
            .expect("open src hub");
        let src_room = roost_room("incomplete");
        src_hub
            .ensure_room(&ws, &src_room, BTreeMap::new())
            .expect("ensure src stream");
        let owner_b64 = src_hub.roost_owner_b64().to_string();
        let RpcResult::RoostTurn { turn_id_hex, .. } = src_hub
            .execute(ClientRequest::RoostCreateTurn {
                namespace: ws.0.clone(),
                room: src_room.clone(),
                owner_b64: owner_b64.clone(),
                create_key_b64: None,
                content: crate::hub::value_to_wire(&json!({
                    "rawEntry": {
                        "id": "u-inc",
                        "role": "user",
                        "timestamp": "2026-11-19T00:00:00.000Z",
                        "items": [{"type": "text", "text": "v0"}]
                    }
                }))
                .expect("wire"),
                writer: None,
            })
            .expect("create turn")
        else {
            panic!("expected RoostTurn");
        };
        for (seq, status) in [(1u64, "seen"), (2u64, "handled")] {
            drop(
                src_hub
                    .execute(ClientRequest::RoostEditTurn {
                        namespace: ws.0.clone(),
                        room: src_room.clone(),
                        owner_b64: owner_b64.clone(),
                        turn_id_hex: turn_id_hex.clone(),
                        expected_next_seq: seq,
                        ops: vec![loro_repo_engine::RoostWriteOp::Set {
                            path: vec!["rawEntry".to_string(), "status".to_string()],
                            value: crate::hub::value_to_wire(&json!(status)).expect("wire"),
                        }],
                        writer: None,
                    })
                    .expect("edit turn"),
            );
        }
        let export_seq = |from: &str| -> String {
            let RpcResult::DocSnapshot { value, .. } = src_hub
                .engine()
                .execute(ClientRequest::RoostRead {
                    namespace: ws.0.clone(),
                    room: src_room.clone(),
                    query: RoostQuery::ExportUpdates {
                        turn_id: turn_id_hex.clone(),
                        from: from.to_string(),
                        limit: 1,
                    },
                })
                .expect("export update")
            else {
                panic!("expected DocSnapshot");
            };
            let v = crate::hub::wire_to_value(&value).expect("decode");
            v.pointer("/data/batch_b64")
                .and_then(Value::as_str)
                .expect("batch_b64")
                .to_string()
        };
        let b0 = export_seq("0");
        let b2 = export_seq("2");
        hub.ensure_room(&ws, &src_room, BTreeMap::new())
            .expect("ensure target incomplete stream");
        drop(
            hub.execute(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: src_room,
                snapshot_b64: None,
                updates_b64: vec![b0, b2],
                enqueue_outbox: false,
                writer: None,
            })
            .expect("import out-of-order updates"),
        );

        // 4. Corrupt rawEntry and unsupported lodyHistory envelope.
        let corrupt_room = roost_room("corrupt");
        hub.ensure_room(&ws, &corrupt_room, BTreeMap::new())
            .expect("ensure corrupt");
        drop(
            hub.execute(ClientRequest::RoostCreateTurn {
                namespace: ws.0.clone(),
                room: corrupt_room,
                owner_b64: hub.roost_owner_b64().to_string(),
                create_key_b64: None,
                content: crate::hub::value_to_wire(&json!({ "rawEntry": "not-an-object" }))
                    .expect("wire"),
                writer: None,
            })
            .expect("create corrupt turn"),
        );
        let env_room = roost_room("lodyenv");
        hub.ensure_room(&ws, &env_room, BTreeMap::new())
            .expect("ensure lodyenv");
        drop(
            hub.execute(ClientRequest::RoostCreateTurn {
                namespace: ws.0.clone(),
                room: env_room,
                owner_b64: hub.roost_owner_b64().to_string(),
                create_key_b64: None,
                content: crate::hub::value_to_wire(&json!({
                    "lodyHistory": { "version": "1", "kind": "message", "businessId": "u1" },
                    "content": { "id": "u1", "role": "user" }
                }))
                .expect("wire"),
                writer: None,
            })
            .expect("create env turn"),
        );

        // 5. Multi-page (>256) valid Roost history with an in-place edit.
        let total = 265usize;
        for i in 0..total {
            roost_append_raw_entry(
                &hub,
                &ws,
                "multipage",
                &json!({
                    "id": format!("turn-{i:04}"),
                    "role": if i % 2 == 0 { "user" } else { "assistant" },
                    "timestamp": "2026-11-19T00:00:00.000Z",
                    "items": [{"type": "text", "text": format!("msg {i}")}],
                }),
            )
            .expect("append turn");
        }
        roost_upsert_raw_entry(
            &hub,
            &ws,
            "multipage",
            &json!({
                "id": "turn-0005",
                "role": "assistant",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [{"type": "text", "text": "edited msg 5"}],
            }),
        )
        .expect("edit turn 5");

        let exported = hub
            .export_workspace_bundle_rooms_impl(&ws)
            .expect("export rooms");

        // Verify gaps for missing, incomplete, corrupt, and unsupported envelope.
        for bad in [
            "session-missing",
            "session-incomplete",
            "session-corrupt",
            "session-lodyenv",
        ] {
            assert!(
                exported
                    .gaps
                    .iter()
                    .any(|g| g.id == bad && g.kind == "roost"),
                "expected roost gap for {bad}, got {:?}",
                exported.gaps
            );
            let bad_roost_id = format!("roost:{bad}");
            assert!(
                !exported.rooms.iter().any(|r| r.id == bad_roost_id),
                "must never emit {bad_roost_id} when incomplete/corrupt/missing"
            );
        }

        // Verify genuine empty Roost history emits [] with no roost gap.
        assert!(
            !exported
                .gaps
                .iter()
                .any(|g| g.id == "session-empty" && g.kind == "roost")
        );
        let empty_export = exported
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-empty")
            .expect("empty roost room");
        assert_eq!(empty_export.model, WorkspaceBundleRoomModel::Roost);
        assert_eq!(empty_export.codec, "roost-turns/v1");
        assert_eq!(empty_export.encoding, "json/v1");
        let empty_parsed: Vec<Value> = serde_json::from_slice(&empty_export.bytes).expect("json");
        assert!(empty_parsed.is_empty());

        // Verify multi-page Roost history exports all 265 turns in chronological order with edit applied.
        assert!(
            !exported
                .gaps
                .iter()
                .any(|g| g.id == "session-multipage" && g.kind == "roost")
        );
        let multi_export = exported
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-multipage")
            .expect("multipage roost room");
        assert_eq!(multi_export.model, WorkspaceBundleRoomModel::Roost);
        assert_eq!(multi_export.codec, "roost-turns/v1");
        assert_eq!(multi_export.encoding, "json/v1");
        let turns: Vec<Value> = serde_json::from_slice(&multi_export.bytes).expect("turns json");
        assert_eq!(turns.len(), total);
        assert_eq!(turns[0]["id"], "turn-0000");
        assert_eq!(turns[5]["id"], "turn-0005");
        assert_eq!(turns[5]["items"][0]["text"], "edited msg 5");
        assert_eq!(turns[total - 1]["id"], format!("turn-{:04}", total - 1));
    }

    #[test]
    fn export_roost_rejects_kernel_upsert_and_missing_schema_fields_and_tracks_attachments() {
        use crate::RoostHistoryStore;
        use crate::session_loro::roost_append_raw_entry;
        use lody_ports::{
            DataPlaneDelta, DataPlaneSyncPort, HistoryPort, HistoryTurnRecord, SessionId, TurnId,
            UserId,
        };

        let dir = tempfile::TempDir::new().expect("tmp");
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-roost-k".to_string()))
            .expect("open hub");
        let ws = WorkspaceId("ws_k".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-kernel"], &json!(true)),
                (&["m", "session-kernel", "historyBackend"], &json!("roost")),
                (&["e", "session-no-ts"], &json!(true)),
                (&["m", "session-no-ts", "historyBackend"], &json!("roost")),
                (&["e", "session-att-only"], &json!(true)),
                (
                    &["m", "session-att-only", "historyBackend"],
                    &json!("roost"),
                ),
                (&["e", "session-att-doc"], &json!(true)),
                (&["m", "session-att-doc", "historyBackend"], &json!("roost")),
            ],
        )
        .expect("seed meta");

        // 1. Valid user turn overwritten by RoostHistoryStore::upsert_turn_record on same turn_id.
        roost_append_raw_entry(
            &hub,
            &ws,
            "kernel",
            &json!({
                "id": "u1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [{ "type": "text", "text": "hi" }],
            }),
        )
        .expect("append valid u1");
        let history_store = RoostHistoryStore::new(Arc::clone(&hub));
        history_store
            .upsert_turn_record(
                &ws,
                &SessionId("kernel".to_string()),
                &HistoryTurnRecord {
                    turn_id: TurnId("u1".to_string()),
                    author_user_id: Some(UserId("u-actor".to_string())),
                    user_prompt: "hi".to_string(),
                    assistant_blocks: Vec::new(),
                    outcome: None,
                },
            )
            .expect("kernel upsert_turn_record");

        // 2. Multi-turn session where one row lacks timestamp -> whole session becomes a gap.
        roost_append_raw_entry(
            &hub,
            &ws,
            "no-ts",
            &json!({
                "id": "u-ok",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [{ "type": "text", "text": "ok" }],
            }),
        )
        .expect("append valid row");
        roost_append_raw_entry(
            &hub,
            &ws,
            "no-ts",
            &json!({
                "id": "a-missing-ts",
                "role": "assistant",
                "items": [{ "type": "text", "text": "missing timestamp" }],
            }),
        )
        .expect("append missing-ts row");

        // 3. Roost-only session (no session/v1 LoroDoc) with local, r2, and image references.
        roost_append_raw_entry(
            &hub,
            &ws,
            "att-only",
            &json!({
                "id": "u-att-1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [
                    { "type": "file", "transport": "local", "fileId": "f-local" },
                    { "type": "file", "transport": "r2", "fileId": "f-r2" },
                    { "type": "image" }
                ],
            }),
        )
        .expect("append att-only turn");

        // 4. Roost session WITH session/v1 LoroDoc and attachments in Roost turns.
        let doc = LoroDoc::new();
        doc.get_map("session")
            .insert("id", "att-doc")
            .expect("set session id");
        doc.commit();
        dp.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-att-doc".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(
                    doc.export(loro::ExportMode::Snapshot)
                        .expect("export snapshot"),
                ),
            },
        )
        .expect("seed session-att-doc");
        roost_append_raw_entry(
            &hub,
            &ws,
            "att-doc",
            &json!({
                "id": "u-att-2",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "items": [
                    { "type": "file", "transport": "local", "fileId": "f-doc-local" },
                    { "type": "file", "transport": "r2", "fileId": "f-doc-r2" },
                    { "type": "image_group" }
                ],
            }),
        )
        .expect("append att-doc turn");

        let exported = hub
            .export_workspace_bundle_rooms_impl(&ws)
            .expect("export rooms");

        for bad in ["session-kernel", "session-no-ts"] {
            assert!(
                exported
                    .gaps
                    .iter()
                    .any(|g| g.id == bad && g.kind == "roost"),
                "expected roost gap for {bad}: {:?}",
                exported.gaps
            );
            assert!(
                !exported
                    .rooms
                    .iter()
                    .any(|r| r.id == format!("roost:{bad}")),
                "must not emit roost:{bad}"
            );
        }

        // Roost-only attachments must surface as gaps rather than silently disappearing.
        assert!(
            exported
                .rooms
                .iter()
                .any(|r| r.id == "roost:session-att-only")
        );
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "session-file:att-only/f-local" && g.kind == "attachment")
        );
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "session-file:att-only/f-r2" && g.kind == "attachment")
        );
        assert!(
            exported
                .gaps
                .iter()
                .any(|g| g.id == "session-att-only" && g.kind == "images")
        );

        // Session with session/v1 doc merges Roost attachment refs into session/v1 for runtime blob handling.
        let doc_room = exported
            .rooms
            .iter()
            .find(|r| r.id == "session-att-doc")
            .expect("session-att-doc room");
        assert_eq!(doc_room.session_attachments.len(), 3);
        assert!(
            exported
                .rooms
                .iter()
                .any(|r| r.id == "roost:session-att-doc")
        );
    }

    #[test]
    fn encrypted_bundle_import_marks_rooms_encrypted_and_outbox_unsealed() {
        use lody_ports::EpochKeyMaterial;
        use loro_repo_types::RemoteConfig;

        let dir = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("ws_enc_outbox".into());
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-enc".into())).expect("hub");
        hub.configure_workspace_e2ee(&ws, [0x12u8; 32], [0x34u8; 32], &[])
            .expect("configure e2ee");
        hub.install_epoch_keys(
            &ws,
            &[EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0x56u8; 32],
            }],
        )
        .expect("install epoch");
        hub.set_workspace_receive_hold(&ws, false)
            .expect("release recv");
        hub.set_workspace_sealing_state(&ws, Some(1), false)
            .expect("enable sealing");
        hub.execute(loro_repo_engine::ClientRequest::ConfigureRemote {
            namespace: ws.0.clone(),
            remote: RemoteConfig {
                remote_id: "r_enc".into(),
                base_url: "https://streams.invalid".into(),
                encrypted: true,
                bucket: None,
                space: None,
                snapshot_zstd: false,
                paused: false,
                auth_token: None,
                routes: Vec::new(),
                shard_urls: None,
                aad_domain: None,
            },
        })
        .expect("configure encrypted remote");

        let doc = LoroDoc::new();
        let history = doc.get_list("history");
        let turn = history.push_container(LoroMap::new()).expect("turn");
        turn.insert("role", "user").expect("role");
        turn.insert("id", "u-secret").expect("id");
        turn.insert("text", "top secret payload").expect("text");
        doc.commit();
        let doc_bytes = doc.export(loro::ExportMode::Snapshot).expect("snapshot");

        hub.apply_workspace_bundle_room_impl(
            &ws,
            &WorkspaceBundleApplyRoomRequest {
                source_workspace_id: "ws_other",
                source_room_id: "session-sec1",
                target_id: "session-sec1",
                model: WorkspaceBundleRoomModel::Loro,
                codec: "session/v1",
                state: Some("new"),
                bytes: &doc_bytes,
                source_meta_bytes: &[],
                actor_user_id: "owner-1",
                withheld_meta_ids: &[],
            },
        )
        .expect("apply encrypted room");

        let db_path = dir
            .path()
            .join("loro")
            .join("namespaces")
            .join(format!("ns_{}.sqlite3", hex::encode(ws.0.as_bytes())));
        let conn = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open db ro");
        let room_enc: i32 = conn
            .query_row(
                "SELECT encryption FROM v2_rooms WHERE room_id = 'session-sec1'",
                [],
                |row| row.get(0),
            )
            .expect("room encryption");
        assert_eq!(room_enc, 1, "imported room must be marked Encrypted");
        let seal_states: Vec<i32> = conn
            .prepare("SELECT seal_state FROM v2_sync_outbox WHERE room_id = 'session-sec1'")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("collect");
        assert!(
            !seal_states.is_empty(),
            "expected outbox rows for imported room"
        );
        assert!(
            seal_states.iter().all(|&s| s == 1),
            "all outbox rows for encrypted room must be Unsealed (1), got {seal_states:?}"
        );
    }
}
