use super::manifest::sha256_hex;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{ExportBundle, Flock, FormatConfig, ScanOptions};
use lody_ports::{
    BundleRoomClass, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind,
    PortResult, WorkspaceBundleGap, WorkspaceBundleImportCounts, WorkspaceBundleImportOutcome,
    WorkspaceBundlePlan, WorkspaceBundlePlanRoom, WorkspaceBundleRoomModel, WorkspaceId,
    WorkspaceSecurityMode, bundle_codec_traits, classify_bundle_room,
};
use loro::{LoroDoc, LoroValue, ValueOrContainer, VersionVector};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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

enum ValidatedLegacyPayload {
    Loro {
        data_base64: String,
        vv: VersionVector,
        label_hint: Option<String>,
    },
    Flock {
        bundle: ExportBundle,
    },
}

struct ValidatedLegacyEntry {
    id: String,
    kind: String,
    counted: bool,
    machine: bool,
    model: WorkspaceBundleRoomModel,
    codec: &'static str,
    room: DataPlaneRoom,
    payload: ValidatedLegacyPayload,
}

struct PlannedMergeWrite {
    rank: u8,
    room: DataPlaneRoom,
    delta: DataPlaneDelta,
    should_write: bool,
}

fn loro_vv_covers(target: &VersionVector, source: &VersionVector) -> bool {
    source
        .iter()
        .all(|(peer, &counter)| target.get(peer).copied().unwrap_or(0) >= counter)
}

fn loro_vv_shares_peer(target: &VersionVector, source: &VersionVector) -> bool {
    source
        .iter()
        .any(|(peer, &counter)| counter > 0 && target.get(peer).copied().unwrap_or(0) > 0)
}

fn meta_row_doc_id(key: &[Value]) -> Option<&str> {
    let family = key.first()?.as_str()?;
    if matches!(family, "e" | "m" | "ef" | "efx") {
        key.get(1)?.as_str()
    } else {
        None
    }
}

fn open_flock_from_bundle(bundle: Option<&ExportBundle>, peer_id: &str) -> PortResult<Flock> {
    let mut flock = Flock::create(FormatConfig::v1(), peer_id)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if let Some(bundle) = bundle
        && !bundle.entries.is_empty()
    {
        flock.import_json(bundle.clone()).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid legacy flock bundle: {e}"),
            )
        })?;
    }
    Ok(flock)
}

fn scan_live_flock_rows(flock: &mut Flock) -> PortResult<BTreeMap<String, Value>> {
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
        out.insert(encoded, val);
    }
    Ok(out)
}

fn diff_flock(before: &mut Flock, after: &mut Flock) -> PortResult<RowChanges> {
    let a = scan_live_flock_rows(before)?;
    let b = scan_live_flock_rows(after)?;
    let mut keys = BTreeSet::new();
    keys.extend(a.keys().cloned());
    keys.extend(b.keys().cloned());
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut deleted = 0usize;
    for key in keys {
        let was = a.get(&key);
        let now = b.get(&key);
        if was == now {
            continue;
        }
        match (was, now) {
            (None, Some(_)) => added += 1,
            (Some(_), None) => deleted += 1,
            (Some(_), Some(_)) => updated += 1,
            (None, None) => {}
        }
    }
    Ok(RowChanges {
        added,
        updated,
        deleted,
    })
}

fn flock_meta_field_str(meta: &mut Flock, doc_id: &str, field: &str) -> Option<String> {
    let val = meta
        .get(vec![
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
        })?;
    let trimmed = val.as_str()?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn resolve_legacy_room_label(
    room_id: &str,
    meta: &mut Flock,
    title_hint: Option<&str>,
    source_workspace_id: &str,
) -> Option<String> {
    if let Some(title) = title_hint {
        return Some(title.to_string());
    }
    if let Some(title) = flock_meta_field_str(meta, room_id, "title") {
        return Some(title);
    }
    if let Some(name) = flock_meta_field_str(meta, room_id, "name") {
        return Some(name);
    }
    if let Some(sid) = room_id.strip_prefix("preview-comment-") {
        let session_doc = format!("session-{sid}");
        if let Some(title) = flock_meta_field_str(meta, &session_doc, "title") {
            return Some(title);
        }
    }
    let machine_id = room_id
        .strip_prefix("machine-")
        .or_else(|| room_id.strip_prefix(&format!("{source_workspace_id}:mf:")));
    if let Some(mid) = machine_id {
        let machine_doc = format!("machine-{mid}");
        return flock_meta_field_str(meta, &machine_doc, "name");
    }
    None
}

fn parse_legacy_root(
    raw_bytes: &[u8],
    workspace_id: &WorkspaceId,
) -> PortResult<(String, Vec<Value>)> {
    let parsed: Value = serde_json::from_slice(raw_bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid bundle JSON: {e}"),
        )
    })?;
    let Some(root) = parsed.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid legacy bundle: expected JSON object",
        ));
    };
    let format_version = root
        .get("formatVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if format_version != 1 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported bundle formatVersion {format_version}"),
        ));
    }

    let source_workspace_id = root
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "legacy workspace bundle missing source workspaceId",
            )
        })?
        .to_string();
    // Legacy formatVersion:1 JSON bundles contain raw deltas without ID rewrites or
    // execution fences, so cross-workspace transfers must be refused before any reads/writes.
    if source_workspace_id != workspace_id.0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "legacy formatVersion: 1 bundle only supports same-workspace restore; cannot import workspace '{source_workspace_id}' into '{}'",
                workspace_id.0
            ),
        ));
    }

    if let Some(machine_val) = root.get("machineId")
        && !machine_val.is_null()
        && machine_val
            .as_str()
            .map(str::trim)
            .is_none_or(str::is_empty)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "legacy bundle has invalid machineId",
        ));
    }
    if let Some(exported_val) = root.get("exportedAtMs")
        && !exported_val.is_null()
        && exported_val.as_u64().is_none()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "legacy bundle has invalid exportedAtMs",
        ));
    }

    let raw_rooms = root
        .get("rooms")
        .and_then(Value::as_array)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "bundle missing rooms array"))?;

    Ok((source_workspace_id, raw_rooms.clone()))
}

fn validate_and_decode_loro_update(
    room_id: &str,
    data_base64: &str,
) -> PortResult<(VersionVector, Option<String>)> {
    if data_base64.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{room_id}' has empty doc-update payload"),
        ));
    }
    let bytes = STANDARD.decode(data_base64).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{room_id}' has invalid base64 doc-update: {e}"),
        )
    })?;
    if bytes.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{room_id}' decoded to empty doc-update bytes"),
        ));
    }
    let doc = LoroDoc::new();
    drop(doc.import(&bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{room_id}' has invalid Loro payload: {e}"),
        )
    })?);
    let label_hint = match doc.get_map("definition").get("title") {
        Some(ValueOrContainer::Value(LoroValue::String(title))) => {
            let trimmed = title.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => None,
    };
    Ok((doc.oplog_vv(), label_hint))
}

fn validate_and_decode_flock_bundle(room_id: &str, bundle_val: Value) -> PortResult<ExportBundle> {
    let parsed: ExportBundle = serde_json::from_value(bundle_val).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{room_id}' has invalid flock-json bundle: {e}"),
        )
    })?;
    if parsed.version != 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "legacy room '{room_id}' has unsupported flock bundle version {}",
                parsed.version
            ),
        ));
    }
    for encoded in parsed.entries.keys() {
        let key: Value = serde_json::from_str(encoded).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{room_id}' has invalid flock key JSON: {e}"),
            )
        })?;
        if !key.is_array() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{room_id}' has non-array flock key"),
            ));
        }
    }
    let mut check = Flock::create(FormatConfig::v1(), "legacy-validate")
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if !parsed.entries.is_empty() {
        check.import_json(parsed.clone()).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{room_id}' failed flock validation: {e}"),
            )
        })?;
    }
    Ok(parsed)
}

fn validate_legacy_entry(
    entry: &Value,
    source_workspace_id: &str,
    seen_ids: &mut BTreeSet<String>,
) -> PortResult<ValidatedLegacyEntry> {
    let Some(obj) = entry.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "legacy bundle room entry must be an object",
        ));
    };
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "legacy bundle room missing id")
        })?
        .to_string();
    if !seen_ids.insert(id.clone()) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("duplicate room '{id}' in legacy bundle"),
        ));
    }

    let (model, codec) = match classify_bundle_room(&id, source_workspace_id) {
        BundleRoomClass::Room { model, codec, .. } => (model, codec),
        BundleRoomClass::Excluded | BundleRoomClass::Unknown => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported legacy bundle room '{id}'"),
            ));
        }
    };
    let traits = bundle_codec_traits(codec).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("unknown bundle codec '{codec}'"),
        )
    })?;

    let kind = if let Some(raw_kind) = obj.get("kind").filter(|v| !v.is_null()) {
        let Some(kind_str) = raw_kind.as_str() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{id}' has non-string kind"),
            ));
        };
        let valid_kind = if model == WorkspaceBundleRoomModel::Meta {
            matches!(kind_str, "catalog" | "other")
        } else {
            kind_str == traits.kind
        };
        if !valid_kind {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{id}' kind '{kind_str}' mismatches room type"),
            ));
        }
        kind_str.to_string()
    } else if model == WorkspaceBundleRoomModel::Meta {
        "catalog".to_string()
    } else {
        traits.kind.to_string()
    };

    let raw_room = obj.get("room").ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{id}' missing room descriptor"),
        )
    })?;
    let room: DataPlaneRoom = serde_json::from_value(raw_room.clone()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{id}' has invalid room descriptor: {e}"),
        )
    })?;

    let raw_payload = obj.get("payload").ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{id}' missing payload"),
        )
    })?;
    let delta: DataPlaneDelta = serde_json::from_value(raw_payload.clone()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("legacy room '{id}' has invalid payload: {e}"),
        )
    })?;

    let payload = match (model, &room, delta) {
        (
            WorkspaceBundleRoomModel::Meta,
            DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson { bundle },
        ) => ValidatedLegacyPayload::Flock {
            bundle: validate_and_decode_flock_bundle(&id, bundle)?,
        },
        (
            WorkspaceBundleRoomModel::Flock,
            DataPlaneRoom::FlockDoc { flock_doc_id },
            DataPlaneDelta::FlockJson { bundle },
        ) if flock_doc_id == &id => ValidatedLegacyPayload::Flock {
            bundle: validate_and_decode_flock_bundle(&id, bundle)?,
        },
        (
            WorkspaceBundleRoomModel::Loro,
            DataPlaneRoom::Doc { doc_id },
            DataPlaneDelta::DocUpdate { data_base64 },
        ) if doc_id == &id => {
            let (vv, label_hint) = validate_and_decode_loro_update(&id, &data_base64)?;
            ValidatedLegacyPayload::Loro {
                data_base64,
                vv,
                label_hint,
            }
        }
        _ => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("legacy room '{id}' descriptor and payload do not match"),
            ));
        }
    };

    Ok(ValidatedLegacyEntry {
        id,
        kind,
        counted: traits.counted,
        machine: traits.machine,
        model,
        codec,
        room,
        payload,
    })
}

fn export_target_flock_bundle(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
) -> PortResult<Option<ExportBundle>> {
    let sync = dp.export_room_delta(workspace_id, room, None)?;
    match sync.payload {
        None => Ok(None),
        Some(DataPlaneDelta::FlockJson { bundle }) => {
            let parsed: ExportBundle = serde_json::from_value(bundle).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("failed to decode target flock bundle: {e}"),
                )
            })?;
            Ok(Some(parsed))
        }
        Some(DataPlaneDelta::DocUpdate { .. } | DataPlaneDelta::FlockBinary { .. }) => {
            Err(PortError::new(
                PortErrorKind::Internal,
                "expected Flock export for metadata or catalog room",
            ))
        }
    }
}

fn read_target_doc_vv(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    entry: &ValidatedLegacyEntry,
    target_meta_has_row: bool,
) -> PortResult<VersionVector> {
    let exists_on_target = if let Some(sid) = entry.id.strip_prefix("session-") {
        target_meta_has_row
            || dp
                .read_session_doc_snapshot_fields(workspace_id, sid)?
                .is_some()
    } else {
        true
    };
    if !exists_on_target {
        return Ok(VersionVector::default());
    }
    let sync = dp.export_room_delta(workspace_id, &entry.room, None)?;
    let Some(payload) = sync.payload else {
        return Ok(VersionVector::default());
    };
    let DataPlaneDelta::DocUpdate { data_base64 } = payload else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("expected DocUpdate export for target room '{}'", entry.id),
        ));
    };
    if data_base64.is_empty() {
        return Ok(VersionVector::default());
    }
    let bytes = STANDARD.decode(&data_base64).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!(
                "failed to decode target Loro base64 for '{}': {e}",
                entry.id
            ),
        )
    })?;
    if bytes.is_empty() {
        return Ok(VersionVector::default());
    }
    let doc = LoroDoc::new();
    drop(doc.import(&bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to decode target Loro doc '{}': {e}", entry.id),
        )
    })?);
    Ok(doc.oplog_vv())
}

fn flock_peer_of_clock(clock: &str) -> Option<&str> {
    clock.split(',').nth(2).filter(|peer| !peer.is_empty())
}

fn flock_bundle_has_doc_rows(bundle: &ExportBundle, doc_id: &str) -> bool {
    bundle.entries.keys().any(|encoded| {
        let Ok(key) = serde_json::from_str::<Vec<Value>>(encoded) else {
            return false;
        };
        meta_row_doc_id(&key) == Some(doc_id)
    })
}

fn flock_doc_peers(bundle: &ExportBundle, doc_id: &str) -> BTreeSet<String> {
    let mut peers = BTreeSet::new();
    for (encoded, record) in &bundle.entries {
        let Ok(key) = serde_json::from_str::<Vec<Value>>(encoded) else {
            continue;
        };
        if meta_row_doc_id(&key) == Some(doc_id)
            && let Some(peer) = flock_peer_of_clock(&record.c)
        {
            peers.insert(peer.to_string());
        }
    }
    peers
}

fn collect_incoming_meta_session_ids(bundle: &ExportBundle) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for encoded in bundle.entries.keys() {
        let Ok(key) = serde_json::from_str::<Vec<Value>>(encoded) else {
            continue;
        };
        if let Some(doc_id) = meta_row_doc_id(&key)
            && doc_id.starts_with("session-")
        {
            ids.insert(doc_id.to_string());
        }
    }
    ids
}

fn filter_meta_bundle(
    bundle: &ExportBundle,
    withheld_ids: &BTreeSet<String>,
) -> PortResult<ExportBundle> {
    if withheld_ids.is_empty() {
        return Ok(bundle.clone());
    }
    let mut entries = BTreeMap::new();
    for (encoded, record) in &bundle.entries {
        let key: Vec<Value> = serde_json::from_str(encoded).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("invalid flock key JSON: {e}"),
            )
        })?;
        if meta_row_doc_id(&key).is_some_and(|doc_id| withheld_ids.contains(doc_id)) {
            continue;
        }
        entries.insert(encoded.clone(), record.clone());
    }
    Ok(ExportBundle {
        version: bundle.version,
        entries,
    })
}

fn ensure_no_unsupported_roost_meta(
    incoming_meta: &ExportBundle,
    target_meta: &mut Flock,
) -> PortResult<()> {
    for doc_id in collect_incoming_meta_session_ids(incoming_meta) {
        let incoming_is_roost = flock_bundle_is_roost_session(incoming_meta, &doc_id);
        if !incoming_is_roost {
            continue;
        }
        let target_exists = target_meta
            .get(vec![
                Value::String("e".to_string()),
                Value::String(doc_id.clone()),
            ])
            .is_some();
        if !target_exists {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!(
                    "cannot import legacy bundle: Roost session '{doc_id}' is not supported by legacy JSON format"
                ),
            ));
        }
    }
    Ok(())
}

fn flock_bundle_is_roost_session(bundle: &ExportBundle, doc_id: &str) -> bool {
    bundle.entries.iter().any(|(encoded, record)| {
        let Ok(key) = serde_json::from_str::<Vec<Value>>(encoded) else {
            return false;
        };
        if record.d.as_ref().and_then(Value::as_str) != Some("roost") {
            return false;
        }
        matches!(
            key.as_slice(),
            [Value::String(f), Value::String(id), Value::String(field)]
                if f == "m" && id == doc_id && field == "historyBackend"
        ) || matches!(
            key.as_slice(),
            [Value::String(f), Value::String(id)]
                if f == "m" && id == doc_id
        )
    })
}

/// Reads and imports legacy Rust `formatVersion: 1` JSON workspace bundles.
pub(crate) fn import_legacy_json_bundle(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    raw_bytes: &[u8],
    dry_run: bool,
) -> PortResult<WorkspaceBundleImportOutcome> {
    if dp.workspace_bundle_security_mode(workspace_id)? != WorkspaceSecurityMode::Plaintext {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "workspace bundle import is only supported for plaintext workspaces in Rust daemon yet",
        ));
    }

    let digest = sha256_hex(raw_bytes);
    let (source_workspace_id, raw_rooms) = parse_legacy_root(raw_bytes, workspace_id)?;

    // Validate all room schemas, IDs, descriptors, and binary/CRDT payloads before any target reads or writes.
    let mut seen_ids = BTreeSet::new();
    let mut validated_entries = Vec::with_capacity(raw_rooms.len());
    for raw_entry in &raw_rooms {
        validated_entries.push(validate_legacy_entry(
            raw_entry,
            &source_workspace_id,
            &mut seen_ids,
        )?);
    }

    let incoming_meta_idx = validated_entries
        .iter()
        .position(|entry| entry.model == WorkspaceBundleRoomModel::Meta);
    let incoming_meta_bundle =
        incoming_meta_idx.and_then(|idx| match &validated_entries[idx].payload {
            ValidatedLegacyPayload::Flock { bundle } => Some(bundle),
            ValidatedLegacyPayload::Loro { .. } => None,
        });

    let target_meta_bundle = export_target_flock_bundle(dp, workspace_id, &DataPlaneRoom::Meta)?;
    let mut target_meta = open_flock_from_bundle(target_meta_bundle.as_ref(), "legacy-target")?;
    if let Some(meta_bundle) = incoming_meta_bundle {
        ensure_no_unsupported_roost_meta(meta_bundle, &mut target_meta)?;
    }

    let mut provisional_meta =
        open_flock_from_bundle(target_meta_bundle.as_ref(), "legacy-provisional")?;
    if let Some(meta_bundle) = incoming_meta_bundle
        && !meta_bundle.entries.is_empty()
    {
        provisional_meta
            .import_json(meta_bundle.clone())
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("legacy meta room failed merge preflight: {e}"),
                )
            })?;
    }

    let mut plan_rooms = Vec::with_capacity(validated_entries.len());
    let mut planned_writes = Vec::with_capacity(validated_entries.len());
    let mut withheld_meta_ids = BTreeSet::new();
    let mut gaps = Vec::new();
    let mut skipped = 0usize;
    let room_ids_in_bundle: BTreeSet<String> = validated_entries
        .iter()
        .map(|entry| entry.id.clone())
        .collect();

    for entry in &validated_entries {
        if entry.model == WorkspaceBundleRoomModel::Meta {
            continue;
        }
        let label_hint = match &entry.payload {
            ValidatedLegacyPayload::Loro { label_hint, .. } => label_hint.as_deref(),
            ValidatedLegacyPayload::Flock { .. } => None,
        };
        let label = resolve_legacy_room_label(
            &entry.id,
            &mut provisional_meta,
            label_hint,
            &source_workspace_id,
        );

        if entry.machine {
            skipped += 1;
            withheld_meta_ids.insert(entry.id.clone());
            plan_rooms.push(WorkspaceBundlePlanRoom {
                id: entry.id.clone(),
                kind: entry.kind.clone(),
                counted: false,
                action: "skip".to_string(),
                state: None,
                reason: Some("machine-room".to_string()),
                detail: None,
                label,
            });
            continue;
        }

        let existence_key = if entry.model == WorkspaceBundleRoomModel::Flock {
            "ef"
        } else {
            "e"
        };
        let provisional_flag = provisional_meta
            .get(vec![
                Value::String(existence_key.to_string()),
                Value::String(entry.id.clone()),
            ])
            .and_then(|v| v.as_bool());
        let deleted_in_target = if incoming_meta_bundle.is_some() {
            provisional_flag != Some(true)
        } else {
            provisional_flag == Some(false)
        };
        if deleted_in_target {
            skipped += 1;
            plan_rooms.push(WorkspaceBundlePlanRoom {
                id: entry.id.clone(),
                kind: entry.kind.clone(),
                counted: entry.counted,
                action: "skip".to_string(),
                state: None,
                reason: Some("deleted-in-target".to_string()),
                detail: None,
                label,
            });
            continue;
        }

        if entry.codec == "session/v1"
            && flock_meta_field_str(&mut target_meta, &entry.id, "historyBackend").as_deref()
                == Some("roost")
        {
            skipped += 1;
            withheld_meta_ids.insert(entry.id.clone());
            plan_rooms.push(WorkspaceBundlePlanRoom {
                id: entry.id.clone(),
                kind: entry.kind.clone(),
                counted: entry.counted,
                action: "skip".to_string(),
                state: None,
                reason: Some("roost-exists".to_string()),
                detail: None,
                label,
            });
            continue;
        }

        match &entry.payload {
            ValidatedLegacyPayload::Loro {
                data_base64,
                vv: incoming_vv,
                ..
            } => {
                let target_meta_has_row = target_meta
                    .get(vec![
                        Value::String("e".to_string()),
                        Value::String(entry.id.clone()),
                    ])
                    .is_some();
                let target_vv = read_target_doc_vv(dp, workspace_id, entry, target_meta_has_row)?;
                if target_vv.is_empty() {
                    plan_rooms.push(WorkspaceBundlePlanRoom {
                        id: entry.id.clone(),
                        kind: entry.kind.clone(),
                        counted: entry.counted,
                        action: "merge".to_string(),
                        state: Some("new".to_string()),
                        reason: None,
                        detail: None,
                        label,
                    });
                    planned_writes.push(PlannedMergeWrite {
                        rank: 0,
                        room: entry.room.clone(),
                        delta: DataPlaneDelta::DocUpdate {
                            data_base64: data_base64.clone(),
                        },
                        should_write: true,
                    });
                } else if !loro_vv_shares_peer(&target_vv, incoming_vv) {
                    skipped += 1;
                    withheld_meta_ids.insert(entry.id.clone());
                    plan_rooms.push(WorkspaceBundlePlanRoom {
                        id: entry.id.clone(),
                        kind: entry.kind.clone(),
                        counted: entry.counted,
                        action: "skip".to_string(),
                        state: None,
                        reason: Some("unrelated-same-id".to_string()),
                        detail: None,
                        label,
                    });
                } else {
                    let unchanged = loro_vv_covers(&target_vv, incoming_vv);
                    plan_rooms.push(WorkspaceBundlePlanRoom {
                        id: entry.id.clone(),
                        kind: entry.kind.clone(),
                        counted: entry.counted,
                        action: "merge".to_string(),
                        state: Some(if unchanged { "unchanged" } else { "merge" }.to_string()),
                        reason: None,
                        detail: None,
                        label,
                    });
                    planned_writes.push(PlannedMergeWrite {
                        rank: 0,
                        room: entry.room.clone(),
                        delta: DataPlaneDelta::DocUpdate {
                            data_base64: data_base64.clone(),
                        },
                        should_write: !unchanged,
                    });
                }
            }
            ValidatedLegacyPayload::Flock { bundle } => {
                let target_catalog_bundle =
                    export_target_flock_bundle(dp, workspace_id, &entry.room)?;
                let mut current =
                    open_flock_from_bundle(target_catalog_bundle.as_ref(), "legacy-flock-cur")?;
                let mut merged =
                    open_flock_from_bundle(target_catalog_bundle.as_ref(), "legacy-flock-merged")?;
                if !bundle.entries.is_empty() {
                    merged.import_json(bundle.clone()).map_err(|e| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!(
                                "legacy room '{}' failed flock merge preflight: {e}",
                                entry.id
                            ),
                        )
                    })?;
                }
                let changes = diff_flock(&mut current, &mut merged)?;
                let state = if current.is_empty() && !changes.is_unchanged() {
                    "new"
                } else if changes.is_unchanged() {
                    "unchanged"
                } else {
                    "merge"
                };
                plan_rooms.push(WorkspaceBundlePlanRoom {
                    id: entry.id.clone(),
                    kind: entry.kind.clone(),
                    counted: entry.counted,
                    action: "merge".to_string(),
                    state: Some(state.to_string()),
                    reason: None,
                    detail: None,
                    label,
                });
                let bundle_json = serde_json::to_value(bundle)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                planned_writes.push(PlannedMergeWrite {
                    rank: 1,
                    room: entry.room.clone(),
                    delta: DataPlaneDelta::FlockJson {
                        bundle: bundle_json,
                    },
                    should_write: !changes.is_unchanged(),
                });
            }
        }
    }

    // Protect existing target sessions referenced only in Meta when the bundle omitted their session room.
    if let Some(meta_bundle) = incoming_meta_bundle {
        for doc_id in collect_incoming_meta_session_ids(meta_bundle) {
            if room_ids_in_bundle.contains(&doc_id) || withheld_meta_ids.contains(&doc_id) {
                continue;
            }
            let Some(sid) = doc_id.strip_prefix("session-") else {
                continue;
            };
            let target_has_meta_rows = target_meta_bundle
                .as_ref()
                .is_some_and(|b| flock_bundle_has_doc_rows(b, &doc_id));
            let target_has_doc = dp
                .read_session_doc_snapshot_fields(workspace_id, sid)?
                .is_some();
            if !(target_has_meta_rows || target_has_doc) {
                continue;
            }
            let target_peers = target_meta_bundle
                .as_ref()
                .map(|b| flock_doc_peers(b, &doc_id))
                .unwrap_or_default();
            let incoming_peers = flock_doc_peers(meta_bundle, &doc_id);
            let shares_peer = incoming_peers
                .iter()
                .any(|peer| target_peers.contains(peer));
            if !shares_peer {
                withheld_meta_ids.insert(doc_id.clone());
                gaps.push(WorkspaceBundleGap {
                    id: doc_id,
                    kind: "conversations".to_string(),
                    reason: "unrelated-same-id: session already exists in target with unrelated origin; meta rows withheld".to_string(),
                });
            }
        }
    }

    if let Some(idx) = incoming_meta_idx {
        let meta_entry = &validated_entries[idx];
        let meta_bundle = incoming_meta_bundle.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "missing validated meta flock bundle",
            )
        })?;
        let filtered_meta = filter_meta_bundle(meta_bundle, &withheld_meta_ids)?;
        let mut merged_meta =
            open_flock_from_bundle(target_meta_bundle.as_ref(), "legacy-meta-merged")?;
        if !filtered_meta.entries.is_empty() {
            merged_meta
                .import_json(filtered_meta.clone())
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("filtered legacy meta failed merge preflight: {e}"),
                    )
                })?;
        }
        let changes = diff_flock(&mut target_meta, &mut merged_meta)?;
        let meta_state = if target_meta.is_empty() && !changes.is_unchanged() {
            "new"
        } else if changes.is_unchanged() {
            "unchanged"
        } else {
            "merge"
        };
        plan_rooms.push(WorkspaceBundlePlanRoom {
            id: meta_entry.id.clone(),
            kind: meta_entry.kind.clone(),
            counted: meta_entry.counted,
            action: "merge".to_string(),
            state: Some(meta_state.to_string()),
            reason: None,
            detail: None,
            label: None,
        });
        let filtered_json = serde_json::to_value(&filtered_meta)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        planned_writes.push(PlannedMergeWrite {
            rank: 2,
            room: DataPlaneRoom::Meta,
            delta: DataPlaneDelta::FlockJson {
                bundle: filtered_json,
            },
            should_write: !filtered_meta.entries.is_empty() && !changes.is_unchanged(),
        });
    }

    let plan = WorkspaceBundlePlan {
        digest,
        source_workspace_id,
        target_workspace_id: workspace_id.0.clone(),
        gaps,
        rooms: plan_rooms,
    };

    if dry_run {
        return Ok(WorkspaceBundleImportOutcome {
            plan,
            result: None,
            upload_pending: Vec::new(),
        });
    }

    // Write bodies first, then catalogs, then Meta last.
    planned_writes.sort_by_key(|write| write.rank);
    let mut imported = 0usize;
    for write in planned_writes {
        if write.should_write {
            drop(dp.import_room_delta(workspace_id, &write.room, write.delta)?);
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace_bundle::LocalWorkspaceBundleService;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        EnginePort as _, LoroSessionDocMutation, MachineId, SessionId, SessionMetaSnapshot,
        SessionRunStatus, UserId, VirtualClock, WorkspaceBundlePort,
    };
    use serde_json::json;
    use std::fs;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn setup_hub_and_service(
        dir: &std::path::Path,
        machine_id: &str,
    ) -> (Arc<LoroEngineHub>, LocalWorkspaceBundleService) {
        let hub = LoroEngineHub::open_dir(dir, MachineId(machine_id.to_string())).expect("hub");
        let svc = LocalWorkspaceBundleService::new(
            machine_id.to_string(),
            Arc::new(VirtualClock::default()),
        );
        svc.attach_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        svc.set_data_dir(dir.to_path_buf());
        (hub, svc)
    }

    fn seed_queued_input(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
        task: &str,
    ) {
        let doc = LoroDoc::new();
        let draft = doc
            .get_movable_list("mq")
            .push_container(loro::LoroMap::new())
            .expect("queue row");
        draft.insert("userTurnId", turn_id).expect("turn id");
        draft.insert("userId", "owner-1").expect("author");
        draft.insert("task", task).expect("prompt");
        doc.commit();
        hub.import_room_delta(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD
                    .encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
            },
        )
        .expect("seed queued item");
    }

    fn seed_session_with_queue_and_history(
        hub: &Arc<LoroEngineHub>,
        ws: &WorkspaceId,
        sid: &str,
        title: &str,
        history_prompt: &str,
        queued_prompt: Option<&str>,
    ) {
        let repo = RepoEngineClient::new(Arc::clone(hub));
        let session_id = SessionId(sid.to_string());
        repo.upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: session_id.clone(),
            root_session_id: session_id,
            owner_user_id: UserId("owner-1".to_string()),
            owner_machine_id: MachineId(hub.machine_id().0.clone()),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: Some(title.to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: if queued_prompt.is_some() { 1 } else { 0 },
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("upsert meta");

        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let turn_id = format!("u-{sid}-1");
        seed_queued_input(hub, ws, sid, &turn_id, history_prompt);
        dp.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: turn_id.clone(),
                timestamp: "2026-11-19T00:00:00.000Z".to_string(),
                now_ms: Some(1_795_046_400_000),
            },
        )
        .expect("promote");
        dp.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: format!("a-{sid}-1"),
                user_turn_id: turn_id,
                timestamp: "2026-11-19T00:00:01.000Z".to_string(),
                started_at: 1_732_000_001_000,
                model_info: None,
            },
        )
        .expect("assistant");
        if let Some(pending_text) = queued_prompt {
            let queued_turn_id = format!("u-{sid}-queued");
            seed_queued_input(hub, ws, sid, &queued_turn_id, pending_text);
        }
    }

    fn export_legacy_json_v1(
        hub: &Arc<LoroEngineHub>,
        ws: &WorkspaceId,
        session_ids: &[&str],
    ) -> Value {
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let mut rooms = Vec::new();
        let meta_sync = dp
            .export_room_delta(ws, &DataPlaneRoom::Meta, None)
            .expect("export meta");
        if let Some(payload) = meta_sync.payload {
            rooms.push(json!({
                "id": "meta",
                "kind": "catalog",
                "room": DataPlaneRoom::Meta,
                "payload": payload,
            }));
        }
        for sid in session_ids {
            let doc_id = format!("session-{sid}");
            let room = DataPlaneRoom::Doc {
                doc_id: doc_id.clone(),
            };
            if let Some(payload) = dp
                .export_room_delta(ws, &room, None)
                .expect("export session")
                .payload
            {
                rooms.push(json!({
                    "id": doc_id,
                    "kind": "conversations",
                    "room": room,
                    "payload": payload,
                }));
            }
        }
        json!({
            "formatVersion": 1,
            "workspaceId": ws.0,
            "machineId": hub.machine_id().0,
            "exportedAtMs": 1_732_000_000_000u64,
            "rooms": rooms,
        })
    }

    #[test]
    fn rejects_missing_empty_and_mismatched_workspace_in_both_dry_run_and_import() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, _) = setup_hub_and_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_hub_and_service(dst_dir.path(), "m-dst");
        let ws_src = WorkspaceId("ws_src".to_string());
        let ws_dst = WorkspaceId("ws_dst".to_string());

        seed_session_with_queue_and_history(
            &src_hub,
            &ws_src,
            "s-cross",
            "Cross Session",
            "hello",
            Some("stale queued input"),
        );
        let legacy_val = export_legacy_json_v1(&src_hub, &ws_src, &["s-cross"]);

        // 1. Cross-workspace transfer must be refused identically in dryRun and real import.
        let cross_path = out_dir.path().join("cross.json");
        fs::write(&cross_path, serde_json::to_vec(&legacy_val).expect("json")).expect("write");
        for dry_run in [true, false] {
            let err = dst_svc
                .import_bundle(&ws_dst, &cross_path, dry_run)
                .expect_err("cross-workspace legacy import must be rejected");
            assert_eq!(err.kind, PortErrorKind::InvalidInput);
        }

        // 2. Missing or empty workspaceId (unknown origin) must be refused identically.
        for bad_ws in [None, Some(""), Some("   ")] {
            let mut unknown_val = legacy_val.clone();
            let obj = unknown_val.as_object_mut().expect("obj");
            match bad_ws {
                None => {
                    obj.remove("workspaceId");
                }
                Some(s) => {
                    obj.insert("workspaceId".to_string(), json!(s));
                }
            }
            let bad_path = out_dir.path().join("unknown.json");
            fs::write(&bad_path, serde_json::to_vec(&unknown_val).expect("json")).expect("write");
            for dry_run in [true, false] {
                let err = dst_svc
                    .import_bundle(&ws_dst, &bad_path, dry_run)
                    .expect_err("missing/empty workspaceId must be rejected");
                assert_eq!(err.kind, PortErrorKind::InvalidInput);
            }
        }

        // Verify target workspace was never touched.
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        assert!(
            dst_dp
                .read_session_meta_entry(&ws_dst, "s-cross")
                .expect("read")
                .is_none()
        );
        assert!(
            dst_dp
                .read_session_doc_snapshot_fields(&ws_dst, "s-cross")
                .expect("read doc")
                .is_none()
        );
    }

    #[test]
    fn validates_all_legacy_entries_before_any_write() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, _) = setup_hub_and_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_hub_and_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("local".to_string());

        seed_session_with_queue_and_history(&src_hub, &ws, "s-ok", "Valid Session", "hi", None);
        let base_bundle = export_legacy_json_v1(&src_hub, &ws, &["s-ok"]);

        let bad_entries = [
            json!({
                "id": "session-bad-loro",
                "kind": "conversations",
                "room": { "scope": "doc", "docId": "session-bad-loro" },
                "payload": { "kind": "doc-update", "dataBase64": "bm90LXZhbGlkLWxvcm8=" }
            }),
            json!({
                "id": "session-mismatch-room",
                "kind": "conversations",
                "room": { "scope": "doc", "docId": "session-other" },
                "payload": { "kind": "doc-update", "dataBase64": "AAAA" }
            }),
            json!({
                "id": "session-spoof-machine-kind",
                "kind": "machines",
                "room": { "scope": "doc", "docId": "session-spoof-machine-kind" },
                "payload": { "kind": "doc-update", "dataBase64": "AAAA" }
            }),
            json!({
                "id": "roost:session-r1",
                "kind": "conversations",
                "room": { "scope": "doc", "docId": "roost:session-r1" },
                "payload": { "kind": "doc-update", "dataBase64": "AAAA" }
            }),
            json!({
                "id": "session-s-ok",
                "kind": "conversations",
                "room": { "scope": "meta" },
                "payload": { "kind": "flock-json", "bundle": { "version": 0, "entries": {} } }
            }),
        ];

        for (idx, bad_entry) in bad_entries.into_iter().enumerate() {
            let mut bundle = base_bundle.clone();
            bundle["rooms"]
                .as_array_mut()
                .expect("rooms")
                .push(bad_entry);
            let bad_path = out_dir.path().join(format!("bad-{idx}.json"));
            fs::write(&bad_path, serde_json::to_vec(&bundle).expect("json")).expect("write");

            for dry_run in [true, false] {
                let err = dst_svc
                    .import_bundle(&ws, &bad_path, dry_run)
                    .expect_err("malformed trailing entry must fail before writing earlier rooms");
                assert_eq!(err.kind, PortErrorKind::InvalidInput);
            }
        }

        // Neither meta nor s-ok may have been written to target.
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        assert!(
            dst_dp
                .read_session_meta_entry(&ws, "s-ok")
                .expect("read meta")
                .is_none()
        );
        assert!(
            dst_dp
                .read_session_doc_snapshot_fields(&ws, "s-ok")
                .expect("read doc")
                .is_none()
        );
    }

    #[test]
    fn skips_unrelated_same_id_collision_and_deleted_in_target_without_overwriting() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, _) = setup_hub_and_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_hub_and_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("local".to_string());

        // Source and target both independently created session-s1 in workspace "local".
        seed_session_with_queue_and_history(
            &src_hub,
            &ws,
            "s1",
            "Bundle S1",
            "bundle message",
            Some("bundle queued"),
        );
        seed_session_with_queue_and_history(
            &src_hub,
            &ws,
            "s2",
            "Bundle S2",
            "resurrect attempt",
            None,
        );
        seed_session_with_queue_and_history(&src_hub, &ws, "s3", "New S3", "restore me", None);

        seed_session_with_queue_and_history(
            &dst_hub,
            &ws,
            "s1",
            "Target S1",
            "target original",
            None,
        );

        // Mark session-s2 deleted in target Meta with a higher HLC timestamp.
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let mut del_flock = Flock::create(FormatConfig::v1(), "dst-deleter").expect("flock");
        del_flock
            .put(
                vec![Value::String("e".into()), Value::String("s2".into())],
                json!(false),
                Some(9_999_999_999_999),
            )
            .expect("put placeholder");
        del_flock
            .put(
                vec![
                    Value::String("e".into()),
                    Value::String("session-s2".into()),
                ],
                json!(false),
                Some(9_999_999_999_999),
            )
            .expect("delete s2");
        dst_dp
            .import_room_delta(
                &ws,
                &DataPlaneRoom::Meta,
                DataPlaneDelta::FlockJson {
                    bundle: serde_json::to_value(del_flock.export_json(None, None, None))
                        .expect("json"),
                },
            )
            .expect("seed s2 deletion");

        let legacy_path = out_dir.path().join("same-id.json");
        let legacy_val = export_legacy_json_v1(&src_hub, &ws, &["s1", "s2", "s3"]);
        fs::write(&legacy_path, serde_json::to_vec(&legacy_val).expect("json")).expect("write");

        let dry = dst_svc
            .import_bundle(&ws, &legacy_path, true)
            .expect("dryRun");
        let real = dst_svc
            .import_bundle(&ws, &legacy_path, false)
            .expect("real import");
        assert_eq!(dry.plan, real.plan);

        let s1_plan = real
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s1")
            .expect("s1");
        assert_eq!(s1_plan.action, "skip");
        assert_eq!(s1_plan.reason.as_deref(), Some("unrelated-same-id"));

        let s2_plan = real
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s2")
            .expect("s2");
        assert_eq!(s2_plan.action, "skip");
        assert_eq!(s2_plan.reason.as_deref(), Some("deleted-in-target"));

        let s3_plan = real
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s3")
            .expect("s3");
        assert_eq!(s3_plan.action, "merge");
        assert_eq!(s3_plan.state.as_deref(), Some("new"));

        let counts = real.result.expect("counts");
        assert_eq!(counts.skipped, 2);
        assert_eq!(counts.imported, 2);

        // Verify target s1 title & history were NOT overwritten, s2 stays deleted, s3 restored.
        assert_eq!(
            dst_dp
                .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-s1", "title"])
                .expect("title"),
            Some(json!("Target S1"))
        );
        let s1_doc = dst_dp
            .read_session_doc_snapshot_fields(&ws, "s1")
            .expect("s1 doc")
            .expect("present");
        assert_eq!(s1_doc.queued_count, 0);
        assert!(
            dst_dp
                .read_session_meta_entry(&ws, "s2")
                .expect("s2 meta")
                .is_none()
        );
        assert!(
            dst_dp
                .read_session_doc_snapshot_fields(&ws, "s2")
                .expect("s2 doc")
                .is_none()
        );
        assert_eq!(
            dst_dp
                .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-s3", "title"])
                .expect("s3 title"),
            Some(json!("New S3"))
        );
    }

    #[test]
    fn same_workspace_restore_is_idempotent_and_withholds_meta_only_same_id_conflict() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let other_dir = TempDir::new().expect("other");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, _) = setup_hub_and_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_hub_and_service(dst_dir.path(), "m-dst");
        let (other_hub, _) = setup_hub_and_service(other_dir.path(), "m-other");
        let ws = WorkspaceId("ws_restore".to_string());

        seed_session_with_queue_and_history(
            &src_hub,
            &ws,
            "s-rec",
            "Recovered Session",
            "first turn",
            None,
        );
        let restore_path = out_dir.path().join("restore.json");
        let restore_val = export_legacy_json_v1(&src_hub, &ws, &["s-rec"]);
        fs::write(
            &restore_path,
            serde_json::to_vec(&restore_val).expect("json"),
        )
        .expect("write");

        // 1. First import restores session and metadata.
        let first_dry = dst_svc
            .import_bundle(&ws, &restore_path, true)
            .expect("first dryRun");
        assert_eq!(
            first_dry
                .plan
                .rooms
                .iter()
                .find(|r| r.id == "session-s-rec")
                .and_then(|r| r.state.as_deref()),
            Some("new")
        );
        let first_real = dst_svc
            .import_bundle(&ws, &restore_path, false)
            .expect("first import");
        assert_eq!(first_real.result.expect("counts").imported, 2);

        // 2. Second import reports unchanged and remains idempotent.
        let second_dry = dst_svc
            .import_bundle(&ws, &restore_path, true)
            .expect("second dryRun");
        let second_real = dst_svc
            .import_bundle(&ws, &restore_path, false)
            .expect("second import");
        assert_eq!(second_dry.plan, second_real.plan);
        for room in &second_real.plan.rooms {
            assert_eq!(room.action, "merge");
            assert_eq!(room.state.as_deref(), Some("unchanged"));
        }

        // 3. A meta-only bundle from an unrelated peer for "session-s-rec" must not overwrite its title.
        seed_session_with_queue_and_history(
            &other_hub,
            &ws,
            "s-rec",
            "Hijacked Legacy Title",
            "other turn",
            None,
        );
        let meta_only_val = export_legacy_json_v1(&other_hub, &ws, &[]);
        let meta_only_path = out_dir.path().join("meta-only-conflict.json");
        fs::write(
            &meta_only_path,
            serde_json::to_vec(&meta_only_val).expect("json"),
        )
        .expect("write");

        let conflict_dry = dst_svc
            .import_bundle(&ws, &meta_only_path, true)
            .expect("meta-only dryRun");
        let conflict_real = dst_svc
            .import_bundle(&ws, &meta_only_path, false)
            .expect("meta-only real");
        assert_eq!(conflict_dry.plan, conflict_real.plan);
        assert!(
            conflict_real
                .plan
                .gaps
                .iter()
                .any(|g| { g.id == "session-s-rec" && g.reason.contains("unrelated-same-id") })
        );
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        assert_eq!(
            dst_dp
                .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-s-rec", "title"])
                .expect("title"),
            Some(json!("Recovered Session"))
        );
    }

    #[test]
    fn skips_machine_rooms_after_validation_and_protects_roost_sessions() {
        let dir = TempDir::new().expect("dir");
        let out_dir = TempDir::new().expect("out");
        let (hub, svc) = setup_hub_and_service(dir.path(), "m-1");
        let ws = WorkspaceId("ws_misc".to_string());

        // Seed existing Roost session in target Meta.
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-r1"], &json!(true)),
                (&["m", "session-r1", "historyBackend"], &json!("roost")),
                (&["m", "session-r1", "title"], &json!("Target Roost")),
            ],
        )
        .expect("seed roost meta");

        let doc = LoroDoc::new();
        doc.get_text("note").insert(0, "ok").expect("insert");
        let bytes = doc.export(loro::ExportMode::Snapshot).expect("export");
        let doc_b64 = STANDARD.encode(bytes);

        let bundle_val = json!({
            "formatVersion": 1,
            "workspaceId": "ws_misc",
            "machineId": "m-old",
            "exportedAtMs": 1000,
            "rooms": [
                {
                    "id": "machine-m-old",
                    "kind": "machines",
                    "room": { "scope": "doc", "docId": "machine-m-old" },
                    "payload": { "kind": "doc-update", "dataBase64": doc_b64 }
                },
                {
                    "id": "session-r1",
                    "kind": "conversations",
                    "room": { "scope": "doc", "docId": "session-r1" },
                    "payload": { "kind": "doc-update", "dataBase64": doc_b64 }
                }
            ]
        });
        let path = out_dir.path().join("misc.json");
        fs::write(&path, serde_json::to_vec(&bundle_val).expect("json")).expect("write");

        let dry = svc.import_bundle(&ws, &path, true).expect("dryRun");
        let real = svc.import_bundle(&ws, &path, false).expect("real");
        assert_eq!(dry.plan, real.plan);
        assert_eq!(real.result.expect("counts").skipped, 2);
        assert_eq!(
            real.plan
                .rooms
                .iter()
                .find(|r| r.id == "machine-m-old")
                .and_then(|r| r.reason.as_deref()),
            Some("machine-room")
        );
        assert_eq!(
            real.plan
                .rooms
                .iter()
                .find(|r| r.id == "session-r1")
                .and_then(|r| r.reason.as_deref()),
            Some("roost-exists")
        );
    }
}
