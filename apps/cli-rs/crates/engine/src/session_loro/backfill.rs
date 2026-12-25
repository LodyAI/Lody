//! In-place Loro CRDT and Roost JSON mutations for attachment backfill
//! (`FlipLocalFileToR2` and `PromoteLocalImageToR2`).
//!
//! Loro mutations edit only the matching fields on existing containers so
//! sibling streaming text/tool containers and concurrent peer appends survive
//! merges intact.

use super::{json_to_loro_value, loro_to_json};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro::{LoroDoc, LoroList, LoroMap, ValueOrContainer};
use serde_json::{Value, json};

fn map_err(e: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Internal, e.to_string())
}

fn flip_local_file_obj(
    obj: &mut serde_json::Map<String, Value>,
    file_id: &str,
    relay_file_id: &str,
    machine_id: &str,
    encryption: Option<&Value>,
) -> bool {
    if obj.get("type").and_then(Value::as_str) != Some("file")
        || obj.get("fileId").and_then(Value::as_str) != Some(file_id)
        || obj.get("transport").and_then(Value::as_str) != Some("local")
    {
        return false;
    }
    if let Some(mid) = obj.get("machineId").and_then(Value::as_str)
        && !mid.is_empty()
        && mid != machine_id
    {
        return false;
    }
    obj.insert("fileId".to_string(), json!(relay_file_id));
    obj.insert("transport".to_string(), json!("r2"));
    obj.remove("machineId");
    if let Some(enc) = encryption {
        obj.insert("encryption".to_string(), enc.clone());
    }
    true
}

fn flip_local_file_in_blocks(
    blocks: &mut [Value],
    file_id: &str,
    relay_file_id: &str,
    machine_id: &str,
    encryption: Option<&Value>,
) -> bool {
    let mut changed = false;
    for item in blocks.iter_mut() {
        if let Some(obj) = item.as_object_mut()
            && flip_local_file_obj(obj, file_id, relay_file_id, machine_id, encryption)
        {
            changed = true;
        }
    }
    changed
}

/// Flips matching local-transport `file` blocks in `entry.items` ONLY
/// (matching TS `file-backfilled`; never modifies `inputConfig`).
pub(super) fn flip_local_file_in_entry(
    entry: &mut Value,
    file_id: &str,
    relay_file_id: &str,
    machine_id: &str,
    encryption: Option<&Value>,
) -> bool {
    entry
        .get_mut("items")
        .and_then(Value::as_array_mut)
        .is_some_and(|items| {
            flip_local_file_in_blocks(items, file_id, relay_file_id, machine_id, encryption)
        })
}

fn flip_local_file_in_loro_map(
    im: &LoroMap,
    file_id: &str,
    relay_file_id: &str,
    machine_id: &str,
    encryption: Option<&Value>,
) -> PortResult<bool> {
    let snap = loro_to_json(&im.get_deep_value());
    let Some(obj) = snap.as_object() else {
        return Ok(false);
    };
    if obj.get("type").and_then(Value::as_str) != Some("file")
        || obj.get("fileId").and_then(Value::as_str) != Some(file_id)
        || obj.get("transport").and_then(Value::as_str) != Some("local")
    {
        return Ok(false);
    }
    if let Some(mid) = obj.get("machineId").and_then(Value::as_str)
        && !mid.is_empty()
        && mid != machine_id
    {
        return Ok(false);
    }
    im.insert("fileId", relay_file_id).map_err(map_err)?;
    im.insert("transport", "r2").map_err(map_err)?;
    im.delete("machineId").map_err(map_err)?;
    if let Some(enc) = encryption {
        im.insert("encryption", json_to_loro_value(enc))
            .map_err(map_err)?;
    }
    Ok(true)
}

/// Flips matching local-transport `file` blocks in `history[*].items` IN PLACE.
pub(super) fn flip_local_file_in_loro_history(
    history: &LoroList,
    file_id: &str,
    relay_file_id: &str,
    machine_id: &str,
    encryption: Option<&Value>,
) -> PortResult<bool> {
    let mut flipped = false;
    for idx in 0..history.len() {
        let Some(ValueOrContainer::Container(c)) = history.get(idx) else {
            continue;
        };
        let Ok(entry_map) = c.into_map() else {
            continue;
        };
        match entry_map.get("items") {
            Some(ValueOrContainer::Container(items_c)) => {
                let Ok(items_list) = items_c.into_list() else {
                    continue;
                };
                for i in 0..items_list.len() {
                    match items_list.get(i) {
                        Some(ValueOrContainer::Container(item_c)) => {
                            if let Ok(im) = item_c.into_map()
                                && flip_local_file_in_loro_map(
                                    &im,
                                    file_id,
                                    relay_file_id,
                                    machine_id,
                                    encryption,
                                )?
                            {
                                flipped = true;
                            }
                        }
                        Some(ValueOrContainer::Value(v)) => {
                            let mut val = loro_to_json(&v);
                            if val.as_object_mut().is_some_and(|obj| {
                                flip_local_file_obj(
                                    obj,
                                    file_id,
                                    relay_file_id,
                                    machine_id,
                                    encryption,
                                )
                            }) {
                                items_list.delete(i, 1).map_err(map_err)?;
                                items_list
                                    .insert(i, json_to_loro_value(&val))
                                    .map_err(map_err)?;
                                flipped = true;
                            }
                        }
                        None => {}
                    }
                }
            }
            Some(ValueOrContainer::Value(v)) => {
                let mut val = loro_to_json(&v);
                if val.as_array_mut().is_some_and(|arr| {
                    flip_local_file_in_blocks(arr, file_id, relay_file_id, machine_id, encryption)
                }) {
                    entry_map
                        .insert("items", json_to_loro_value(&val))
                        .map_err(map_err)?;
                    flipped = true;
                }
            }
            None => {}
        }
    }
    Ok(flipped)
}

fn promote_local_image_obj(
    obj: &mut serde_json::Map<String, Value>,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> bool {
    if obj.get("transport").and_then(Value::as_str) != Some("local")
        || obj.get("localImageId").and_then(Value::as_str) != Some(local_image_id)
        || obj.get("machineId").and_then(Value::as_str) != Some(machine_id)
    {
        return false;
    }
    obj.insert("imageId".to_string(), json!(image_id));
    obj.insert("transport".to_string(), json!("r2"));
    obj.insert("sizeBytes".to_string(), json!(size_bytes));
    if let Some(w) = width {
        obj.insert("width".to_string(), json!(w));
    }
    if let Some(h) = height {
        obj.insert("height".to_string(), json!(h));
    }
    true
}

fn promote_local_image_in_blocks(
    blocks: &mut [Value],
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> bool {
    let mut changed = false;
    for item in blocks.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("image") => {
                if promote_local_image_obj(
                    obj,
                    local_image_id,
                    machine_id,
                    image_id,
                    size_bytes,
                    width,
                    height,
                ) {
                    changed = true;
                }
            }
            Some("image_group") => {
                if let Some(images) = obj.get_mut("images").and_then(Value::as_array_mut) {
                    for img in images.iter_mut() {
                        if let Some(img_obj) = img.as_object_mut()
                            && promote_local_image_obj(
                                img_obj,
                                local_image_id,
                                machine_id,
                                image_id,
                                size_bytes,
                                width,
                                height,
                            )
                        {
                            changed = true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    changed
}

pub(super) fn promote_local_image_in_entry(
    entry: &mut Value,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> bool {
    let mut changed = false;
    if let Some(items) = entry.get_mut("items").and_then(Value::as_array_mut)
        && promote_local_image_in_blocks(
            items,
            local_image_id,
            machine_id,
            image_id,
            size_bytes,
            width,
            height,
        )
    {
        changed = true;
    }
    if let Some(blocks) = entry
        .pointer_mut("/inputConfig/inputBlocks")
        .and_then(Value::as_array_mut)
        && promote_local_image_in_blocks(
            blocks,
            local_image_id,
            machine_id,
            image_id,
            size_bytes,
            width,
            height,
        )
    {
        changed = true;
    }
    changed
}

fn promote_local_image_in_loro_map(
    im: &LoroMap,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> PortResult<bool> {
    let snap = loro_to_json(&im.get_deep_value());
    let Some(obj) = snap.as_object() else {
        return Ok(false);
    };
    if obj.get("transport").and_then(Value::as_str) != Some("local")
        || obj.get("localImageId").and_then(Value::as_str) != Some(local_image_id)
        || obj.get("machineId").and_then(Value::as_str) != Some(machine_id)
    {
        return Ok(false);
    }
    im.insert("imageId", image_id).map_err(map_err)?;
    im.insert("transport", "r2").map_err(map_err)?;
    im.insert("sizeBytes", size_bytes as i64).map_err(map_err)?;
    if let Some(w) = width {
        im.insert("width", i64::from(w)).map_err(map_err)?;
    }
    if let Some(h) = height {
        im.insert("height", i64::from(h)).map_err(map_err)?;
    }
    Ok(true)
}

fn promote_local_image_in_loro_list(
    list: &LoroList,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> PortResult<bool> {
    let mut promoted = false;
    for i in 0..list.len() {
        match list.get(i) {
            Some(ValueOrContainer::Container(item_c)) => {
                let Ok(im) = item_c.into_map() else {
                    continue;
                };
                let snap = loro_to_json(&im.get_deep_value());
                match snap.get("type").and_then(Value::as_str) {
                    Some("image") => {
                        if promote_local_image_in_loro_map(
                            &im,
                            local_image_id,
                            machine_id,
                            image_id,
                            size_bytes,
                            width,
                            height,
                        )? {
                            promoted = true;
                        }
                    }
                    Some("image_group") => match im.get("images") {
                        Some(ValueOrContainer::Container(imgs_c)) => {
                            if let Ok(imgs_list) = imgs_c.into_list() {
                                for j in 0..imgs_list.len() {
                                    match imgs_list.get(j) {
                                        Some(ValueOrContainer::Container(img_c)) => {
                                            if let Ok(img_m) = img_c.into_map()
                                                && promote_local_image_in_loro_map(
                                                    &img_m,
                                                    local_image_id,
                                                    machine_id,
                                                    image_id,
                                                    size_bytes,
                                                    width,
                                                    height,
                                                )?
                                            {
                                                promoted = true;
                                            }
                                        }
                                        Some(ValueOrContainer::Value(v)) => {
                                            let mut val = loro_to_json(&v);
                                            if val.as_object_mut().is_some_and(|obj| {
                                                promote_local_image_obj(
                                                    obj,
                                                    local_image_id,
                                                    machine_id,
                                                    image_id,
                                                    size_bytes,
                                                    width,
                                                    height,
                                                )
                                            }) {
                                                imgs_list.delete(j, 1).map_err(map_err)?;
                                                imgs_list
                                                    .insert(j, json_to_loro_value(&val))
                                                    .map_err(map_err)?;
                                                promoted = true;
                                            }
                                        }
                                        None => {}
                                    }
                                }
                            }
                        }
                        Some(ValueOrContainer::Value(v)) => {
                            let mut val = loro_to_json(&v);
                            if let Some(arr) = val.as_array_mut() {
                                let mut any = false;
                                for img in arr.iter_mut() {
                                    if img.as_object_mut().is_some_and(|obj| {
                                        promote_local_image_obj(
                                            obj,
                                            local_image_id,
                                            machine_id,
                                            image_id,
                                            size_bytes,
                                            width,
                                            height,
                                        )
                                    }) {
                                        any = true;
                                    }
                                }
                                if any {
                                    im.insert("images", json_to_loro_value(&val))
                                        .map_err(map_err)?;
                                    promoted = true;
                                }
                            }
                        }
                        None => {}
                    },
                    _ => {}
                }
            }
            Some(ValueOrContainer::Value(v)) => {
                let mut val = loro_to_json(&v);
                let mut slice = [val];
                let changed = promote_local_image_in_blocks(
                    &mut slice,
                    local_image_id,
                    machine_id,
                    image_id,
                    size_bytes,
                    width,
                    height,
                );
                val = slice.into_iter().next().unwrap_or(Value::Null);
                if changed {
                    list.delete(i, 1).map_err(map_err)?;
                    list.insert(i, json_to_loro_value(&val)).map_err(map_err)?;
                    promoted = true;
                }
            }
            None => {}
        }
    }
    Ok(promoted)
}

#[allow(clippy::too_many_arguments)]
fn promote_local_image_in_config_field(
    parent: &LoroMap,
    field: &str,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> PortResult<bool> {
    match parent.get(field) {
        Some(ValueOrContainer::Container(cfg_c)) => {
            let Ok(cfg_map) = cfg_c.into_map() else {
                return Ok(false);
            };
            match cfg_map.get("inputBlocks") {
                Some(ValueOrContainer::Container(blocks_c)) => {
                    if let Ok(blocks_list) = blocks_c.into_list() {
                        return promote_local_image_in_loro_list(
                            &blocks_list,
                            local_image_id,
                            machine_id,
                            image_id,
                            size_bytes,
                            width,
                            height,
                        );
                    }
                    Ok(false)
                }
                Some(ValueOrContainer::Value(v)) => {
                    let mut val = loro_to_json(&v);
                    if val.as_array_mut().is_some_and(|arr| {
                        promote_local_image_in_blocks(
                            arr,
                            local_image_id,
                            machine_id,
                            image_id,
                            size_bytes,
                            width,
                            height,
                        )
                    }) {
                        cfg_map
                            .insert("inputBlocks", json_to_loro_value(&val))
                            .map_err(map_err)?;
                        return Ok(true);
                    }
                    Ok(false)
                }
                None => Ok(false),
            }
        }
        Some(ValueOrContainer::Value(v)) => {
            let mut cfg = loro_to_json(&v);
            let changed = cfg
                .get_mut("inputBlocks")
                .and_then(Value::as_array_mut)
                .is_some_and(|arr| {
                    promote_local_image_in_blocks(
                        arr,
                        local_image_id,
                        machine_id,
                        image_id,
                        size_bytes,
                        width,
                        height,
                    )
                });
            if changed {
                parent
                    .insert(field, json_to_loro_value(&cfg))
                    .map_err(map_err)?;
            }
            Ok(changed)
        }
        None => Ok(false),
    }
}

/// Promotes matching local-transport `image` blocks IN PLACE across
/// `history[*].items`, `history[*].inputConfig.inputBlocks`, and `mq[*].acpSessionConfig.inputBlocks`.
#[allow(clippy::too_many_arguments)]
pub(super) fn promote_local_image_in_loro_doc(
    doc: &LoroDoc,
    history: &LoroList,
    local_image_id: &str,
    machine_id: &str,
    image_id: &str,
    size_bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
) -> PortResult<bool> {
    let mut promoted = false;
    for idx in 0..history.len() {
        let Some(ValueOrContainer::Container(c)) = history.get(idx) else {
            continue;
        };
        let Ok(entry_map) = c.into_map() else {
            continue;
        };
        match entry_map.get("items") {
            Some(ValueOrContainer::Container(items_c)) => {
                if let Ok(items_list) = items_c.into_list()
                    && promote_local_image_in_loro_list(
                        &items_list,
                        local_image_id,
                        machine_id,
                        image_id,
                        size_bytes,
                        width,
                        height,
                    )?
                {
                    promoted = true;
                }
            }
            Some(ValueOrContainer::Value(v)) => {
                let mut val = loro_to_json(&v);
                if val.as_array_mut().is_some_and(|arr| {
                    promote_local_image_in_blocks(
                        arr,
                        local_image_id,
                        machine_id,
                        image_id,
                        size_bytes,
                        width,
                        height,
                    )
                }) {
                    entry_map
                        .insert("items", json_to_loro_value(&val))
                        .map_err(map_err)?;
                    promoted = true;
                }
            }
            None => {}
        }
        if promote_local_image_in_config_field(
            &entry_map,
            "inputConfig",
            local_image_id,
            machine_id,
            image_id,
            size_bytes,
            width,
            height,
        )? {
            promoted = true;
        }
    }

    let mq = doc.get_movable_list("mq");
    for idx in 0..mq.len() {
        match mq.get(idx) {
            Some(ValueOrContainer::Container(c)) => {
                if let Ok(row_map) = c.into_map()
                    && promote_local_image_in_config_field(
                        &row_map,
                        "acpSessionConfig",
                        local_image_id,
                        machine_id,
                        image_id,
                        size_bytes,
                        width,
                        height,
                    )?
                {
                    promoted = true;
                }
            }
            Some(ValueOrContainer::Value(v)) => {
                let mut row = loro_to_json(&v);
                let changed = row
                    .pointer_mut("/acpSessionConfig/inputBlocks")
                    .and_then(Value::as_array_mut)
                    .is_some_and(|blocks| {
                        promote_local_image_in_blocks(
                            blocks,
                            local_image_id,
                            machine_id,
                            image_id,
                            size_bytes,
                            width,
                            height,
                        )
                    });
                if changed {
                    mq.set(idx, json_to_loro_value(&row)).map_err(map_err)?;
                    promoted = true;
                }
            }
            None => {}
        }
    }
    Ok(promoted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LoroEngineHub;
    use crate::session_loro::{
        append_streaming_text_item, commit_session_doc_delta, load_session_doc,
        mutate_loro_session_doc,
    };
    use lody_ports::{LoroSessionDocMutation, MachineId, WorkspaceId};
    use loro::ExportMode;

    #[test]
    fn flip_local_file_preserves_loro_containers_ignores_input_config_and_merges_concurrent_append()
    {
        let hub = LoroEngineHub::in_memory(MachineId("m-1".into()));
        let ws = WorkspaceId("ws-cloud".into());
        let sid = "sess-crdt";

        let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load doc");
        let before = doc.oplog_vv();
        let history = doc.get_list("history");
        let entry = history.push_container(LoroMap::new()).expect("entry map");
        entry.insert("id", "turn-1").expect("id");
        entry.insert("role", "assistant").expect("role");
        // Streaming text container + local file container inside LoroList `items`.
        append_streaming_text_item(&entry, "text", "hello ").expect("text item");
        let items = entry
            .get("items")
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_list().ok())
            .expect("items list container");
        let file_map = items.push_container(LoroMap::new()).expect("file map");
        file_map.insert("type", "file").expect("type");
        file_map.insert("fileId", "local-f1").expect("fileId");
        file_map.insert("transport", "local").expect("transport");
        file_map.insert("machineId", "m-1").expect("machineId");
        // Put the same fileId in inputConfig to verify FlipLocalFileToR2 does NOT touch it.
        entry
            .insert(
                "inputConfig",
                json_to_loro_value(&json!({
                    "inputBlocks": [{
                        "type": "file",
                        "fileId": "local-f1",
                        "transport": "local",
                        "machineId": "m-1"
                    }]
                })),
            )
            .expect("inputConfig");
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");

        // Fork a peer doc before the flip and append a concurrent item on the peer.
        let peer_doc = LoroDoc::new();
        let snap = doc.export(ExportMode::Snapshot).expect("export");
        peer_doc.import(&snap).expect("import");
        let peer_entry = peer_doc
            .get_list("history")
            .get(0)
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_map().ok())
            .expect("peer entry");
        append_streaming_text_item(&peer_entry, "thought", "concurrent peer thought")
            .expect("peer append");
        let peer_update = peer_doc
            .export(ExportMode::updates(&doc.oplog_vv()))
            .expect("peer update");

        // Run FlipLocalFileToR2 on hub.
        let res = mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::FlipLocalFileToR2 {
                file_id: "local-f1".into(),
                relay_file_id: "relay-f1".into(),
                machine_id: "m-1".into(),
                encryption: Some(json!({ "v": 1, "parts": ["relay-f1"] })),
            },
            None,
        )
        .expect("mutate");
        assert_eq!(res.as_deref(), Some("flipped"));

        // Reload doc and verify `items` and sibling text item are STILL Loro containers!
        let (_, reloaded) = load_session_doc(&hub, &ws, sid).expect("reload");
        let reloaded_entry = reloaded
            .get_list("history")
            .get(0)
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_map().ok())
            .expect("reloaded entry");
        let reloaded_items = reloaded_entry
            .get("items")
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_list().ok())
            .expect("items must remain a LoroList container");
        let sibling_text = reloaded_items
            .get(0)
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_map().ok())
            .expect("sibling text item must remain a LoroMap container");
        assert!(
            matches!(
                sibling_text.get("text"),
                Some(ValueOrContainer::Container(_))
            ),
            "streaming text field must remain a LoroText container"
        );

        // Merge peer's concurrent append and confirm BOTH the r2 flip and the peer thought survive.
        reloaded.import(&peer_update).expect("merge peer");
        let merged = loro_to_json(&reloaded_entry.get_deep_value());
        let merged_items = merged["items"].as_array().expect("items array");
        assert!(
            merged_items.iter().any(|it| it["type"] == "file"
                && it["fileId"] == "relay-f1"
                && it["transport"] == "r2"
                && it.get("machineId").is_none()
                && it["encryption"]["v"] == 1),
            "flipped file must survive merge: {merged_items:?}"
        );
        assert!(
            merged_items
                .iter()
                .any(|it| it["type"] == "thought" && it["text"] == "concurrent peer thought"),
            "concurrent peer append must survive merge: {merged_items:?}"
        );
        // inputConfig must remain untouched by file-backfilled.
        assert_eq!(
            merged["inputConfig"]["inputBlocks"][0]["transport"],
            "local"
        );
        assert_eq!(
            merged["inputConfig"]["inputBlocks"][0]["fileId"],
            "local-f1"
        );
    }

    #[test]
    fn promote_local_image_preserves_loro_containers_and_updates_mq() {
        let hub = LoroEngineHub::in_memory(MachineId("m-1".into()));
        let ws = WorkspaceId("ws-cloud".into());
        let sid = "sess-img-crdt";

        let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load doc");
        let before = doc.oplog_vv();
        let history = doc.get_list("history");
        let entry = history.push_container(LoroMap::new()).expect("entry");
        entry.insert("id", "u-1").expect("id");
        entry.insert("role", "user").expect("role");
        let items = entry
            .insert_container("items", LoroList::new())
            .expect("items");
        let img = items.push_container(LoroMap::new()).expect("img");
        img.insert("type", "image").expect("type");
        img.insert("imageId", "local-img-1").expect("imageId");
        img.insert("localImageId", "local-img-1")
            .expect("localImageId");
        img.insert("transport", "local").expect("transport");
        img.insert("machineId", "m-1").expect("machineId");

        let mq = doc.get_movable_list("mq");
        mq.push(json_to_loro_value(&json!({
            "task": "queued",
            "acpSessionConfig": {
                "inputBlocks": [{
                    "type": "image",
                    "imageId": "local-img-1",
                    "localImageId": "local-img-1",
                    "transport": "local",
                    "machineId": "m-1"
                }]
            }
        })))
        .expect("push mq");
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");

        let res = mutate_loro_session_doc(
            &hub,
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::PromoteLocalImageToR2 {
                local_image_id: "local-img-1".into(),
                machine_id: "m-1".into(),
                image_id: "relay-img-1".into(),
                size_bytes: 42,
                width: Some(100),
                height: Some(200),
            },
            None,
        )
        .expect("promote");
        assert_eq!(res.as_deref(), Some("promoted"));

        let (_, reloaded) = load_session_doc(&hub, &ws, sid).expect("reload");
        let reloaded_entry = reloaded
            .get_list("history")
            .get(0)
            .and_then(|v| v.into_container().ok())
            .and_then(|c| c.into_map().ok())
            .expect("entry");
        assert!(matches!(
            reloaded_entry.get("items"),
            Some(ValueOrContainer::Container(_))
        ));
        let entry_json = loro_to_json(&reloaded_entry.get_deep_value());
        assert_eq!(entry_json["items"][0]["transport"], "r2");
        assert_eq!(entry_json["items"][0]["imageId"], "relay-img-1");
        assert_eq!(entry_json["items"][0]["width"], 100);

        let mq_json = loro_to_json(&reloaded.get_movable_list("mq").get_deep_value());
        assert_eq!(
            mq_json[0]["acpSessionConfig"]["inputBlocks"][0]["transport"],
            "r2"
        );
        assert_eq!(
            mq_json[0]["acpSessionConfig"]["inputBlocks"][0]["imageId"],
            "relay-img-1"
        );
    }
}
