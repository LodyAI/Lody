use super::{find_history_entry_map, json_to_loro_value, roost_update_entry_by_id_locked};
use crate::hub::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro::{LoroList, ValueOrContainer};
use parking_lot::MutexGuard;
use serde_json::Value;

fn map_loro_err<E: std::fmt::Display>(err: E) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

/// Replaces only the `fileDiff` field on an existing Loro assistant entry in place,
/// leaving `items` and all streaming containers inside it untouched.
pub(in crate::session_loro) fn set_assistant_file_diff_in_loro(
    history: &LoroList,
    assistant_id: &str,
    file_diff: &[Value],
) -> PortResult<()> {
    if file_diff.is_empty() {
        return Ok(());
    }
    let Some(map) = find_history_entry_map(history, assistant_id) else {
        return Ok(());
    };
    let list = match map.get("fileDiff") {
        Some(ValueOrContainer::Container(c)) => match c.into_list() {
            Ok(existing) => {
                existing.clear().map_err(map_loro_err)?;
                existing
            }
            Err(_) => map
                .insert_container("fileDiff", LoroList::new())
                .map_err(map_loro_err)?,
        },
        _ => map
            .insert_container("fileDiff", LoroList::new())
            .map_err(map_loro_err)?,
    };
    for item in file_diff {
        list.push(json_to_loro_value(item)).map_err(map_loro_err)?;
    }
    Ok(())
}

/// Updates only `fileDiff` on an existing encrypted Roost assistant entry.
pub(in crate::session_loro) fn set_assistant_file_diff_in_roost(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    assistant_id: &str,
    file_diff: &[Value],
    doc_guard: &MutexGuard<'_, ()>,
) -> PortResult<()> {
    if file_diff.is_empty() {
        return Ok(());
    }
    let next = Value::Array(file_diff.to_vec());
    let _updated = roost_update_entry_by_id_locked(
        hub,
        workspace_id,
        session_id,
        assistant_id,
        |found| {
            let Some(obj) = found.as_object_mut() else {
                return false;
            };
            if obj.get("fileDiff") == Some(&next) {
                return false;
            }
            obj.insert("fileDiff".to_string(), next.clone());
            true
        },
        doc_guard,
    )?;
    Ok(())
}
