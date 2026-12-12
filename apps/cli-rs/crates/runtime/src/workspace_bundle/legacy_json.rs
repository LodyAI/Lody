use super::manifest::sha256_hex;
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    WorkspaceBundleImportCounts, WorkspaceBundleImportOutcome, WorkspaceBundlePlan,
    WorkspaceBundlePlanRoom, WorkspaceId,
};
use serde_json::Value;

fn classify_legacy_room_kind(room_id: &str) -> &'static str {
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

/// Reads and imports legacy Rust `formatVersion: 1` JSON workspace bundles.
pub(crate) fn import_legacy_json_bundle(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    raw_bytes: &[u8],
    dry_run: bool,
) -> PortResult<WorkspaceBundleImportOutcome> {
    let digest = sha256_hex(raw_bytes);
    let parsed: Value = serde_json::from_slice(raw_bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid bundle JSON: {e}"),
        )
    })?;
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
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "bundle missing rooms array"))?;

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
            .unwrap_or_else(|| classify_legacy_room_kind(&id))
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

    let mut imported = 0usize;
    for (room, delta) in to_import {
        drop(dp.import_room_delta(workspace_id, &room, delta)?);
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
