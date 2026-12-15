//! Wave `S5-A` Code Collab remote file & diff RPC handlers:
//! `listDir`, `readFile`, `readFileChunk`, `fileDiff`, `workspaceChanges`, `turnDiff`.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flate2::read::GzDecoder;
use lody_mobile_projection::{
    DiffBase, DiffResult, DiffSide, DiffSideKind, DirectoryListing, DirectoryListingEntry,
    DirectoryListingEntryType, FileChunk, FileContent, FileContentKind, FileDiffParams,
    ListDirParams, ReadFileChunkParams, ReadFileParams, TurnDiffParams, WorkspaceChanges,
    WorkspaceChangesFileItem, WorkspaceChangesFileKind, WorkspaceChangesParams,
    validate_relative_file_path,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use serde_json::{Value, json};
use std::io::Read;

use super::{decode_params, encode_result};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::rooms::machine_flock_id;
use crate::runtime::LodyClientRuntime;
use crate::runtime_s3_s4::{load_session_meta_fields_cas, resolve_s1_ctx};

const READ_FILE_MAX_BYTES: usize = 5 * 1024 * 1024;
const LIST_DIR_LIMIT: usize = 2000;

struct ResolvedFileTarget {
    workspace_id: WorkspaceId,
    machine_id: String,
    owner_session_id: String,
    local_project_id: Option<String>,
    e2ee_intent: Option<String>,
}

async fn resolve_file_target(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    session_id: &str,
) -> PortResult<ResolvedFileTarget> {
    let (ws, _ns, _coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    drop(runtime.enforce_workspace_gate(&ws).await?);

    let trimmed_sid = session_id.trim();
    if trimmed_sid.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: sessionId must not be empty",
        ));
    }
    let sid = SessionId(trimmed_sid.to_string());
    let (_tx_id, fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let machine_id = fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("session_machine_missing: {trimmed_sid}"),
            )
        })?
        .to_string();
    let owner_session_id = fields
        .get("parentSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed_sid)
        .to_string();
    let local_project_id = fields.get("project").and_then(|p| {
        if p.get("kind").and_then(Value::as_str) == Some("local") {
            p.get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        }
    });

    let (_, _, coord) = crate::runtime_s3_s4::resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let presence = coord.machine_presence();
    if presence.state == lody_mobile_projection::MachinePresenceState::Live
        && !presence.online_machine_ids.contains(&machine_id)
    {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("machine_offline: machine '{machine_id}' is offline"),
        ));
    }

    let e2ee_intent = if runtime.is_workspace_e2ee(&ws) {
        Some("e2ee".to_string())
    } else {
        None
    };

    Ok(ResolvedFileTarget {
        workspace_id: ws,
        machine_id,
        owner_session_id,
        local_project_id,
        e2ee_intent,
    })
}

async fn forward_file_rpc(
    runtime: &LodyClientRuntime,
    target: &ResolvedFileTarget,
    rpc_method: &str,
    payload: Value,
) -> PortResult<Value> {
    let Some(rpc) = runtime.host_bridge_ref().remote_machine_rpc() else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "upstream_unavailable: remote_machine_rpc is not configured for workspace",
        ));
    };
    let req_id = crate::runtime_s1::random_uuid_v4();
    let reply = rpc
        .send_feature_rpc(
            &target.workspace_id,
            &MachineId(target.machine_id.clone()),
            &req_id,
            rpc_method,
            payload,
            target.e2ee_intent.clone(),
        )
        .await?;
    Ok(reply.result)
}

async fn read_machine_protocol_capability(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    cap_name: &str,
) -> u64 {
    let scan = match scan_flock_room_all(
        runtime.repo_client(),
        ws,
        loro_repo_client::loro_repo_types::RoomKey::flock(machine_flock_id(
            ws,
            &MachineId(machine_id.to_string()),
        )),
    )
    .await
    {
        Ok(s) => s,
        Err(_) => return 0,
    };
    for (_canon, (key, val)) in scan.rows {
        if key.len() == 2
            && key[0].as_str() == Some("protocolCapabilities")
            && key[1].as_str() == Some(cap_name)
        {
            return val.as_u64().unwrap_or(0);
        }
        if key.len() == 1
            && key[0].as_str() == Some("protocolCapabilities")
            && let Some(v) = val.get(cap_name).and_then(Value::as_u64)
        {
            return v;
        }
    }
    0
}

async fn meta_protocol_capability(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    cap_name: &str,
) -> u64 {
    if let Ok(scan) = scan_flock_room_all(
        runtime.repo_client(),
        ws,
        loro_repo_client::loro_repo_types::RoomKey::meta(),
    )
    .await
    {
        let rows = map_to_flock_rows(&scan.rows);
        let room = format!("machine-{machine_id}");
        let fields = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
        if let Some(v) = fields
            .get("protocolCapabilities")
            .and_then(|caps| caps.get(cap_name))
            .and_then(Value::as_u64)
        {
            return v;
        }
    }
    read_machine_protocol_capability(runtime, ws, machine_id, cap_name).await
}

fn split_request_path(path: &str) -> Value {
    if let Some(rest) = path.strip_prefix('@')
        && let Some((root_id, sub)) = rest.split_once('/')
        && !root_id.is_empty()
    {
        return json!({
            "path": format!("/{sub}"),
            "rootId": root_id,
        });
    }
    json!({ "path": path })
}

fn decode_encoded_text(val: &Value) -> PortResult<String> {
    match val.get("encoding").and_then(Value::as_str) {
        Some("plain") | Some("utf8-plain") => Ok(val["text"].as_str().unwrap_or("").to_string()),
        Some("base64") => {
            let b64 = val["data"].as_str().unwrap_or("");
            let bytes = STANDARD.decode(b64).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("base64 decode error: {err}"),
                )
            })?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
        Some("gzip-base64") | Some("utf8-gzip-base64") => {
            let b64 = val["data"].as_str().unwrap_or("");
            let compressed = STANDARD.decode(b64).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("base64 decode error: {err}"),
                )
            })?;
            let mut decoder = GzDecoder::new(compressed.as_slice());
            let mut out = String::new();
            decoder.read_to_string(&mut out).map_err(|err| {
                PortError::new(PortErrorKind::Internal, format!("gzip decode error: {err}"))
            })?;
            Ok(out)
        }
        Some(other) => Err(PortError::new(
            PortErrorKind::Internal,
            format!("unsupported EncodedText encoding '{other}'"),
        )),
        None => Ok(String::new()),
    }
}

fn decode_diff_side(snapshot: &Value) -> PortResult<DiffSide> {
    match snapshot.get("kind").and_then(Value::as_str) {
        Some("text") => Ok(DiffSide {
            kind: DiffSideKind::Text,
            text: Some(decode_encoded_text(&snapshot["text"])?),
        }),
        Some("missing") => Ok(DiffSide {
            kind: DiffSideKind::Missing,
            text: Some(String::new()),
        }),
        Some("binary") => Ok(DiffSide {
            kind: DiffSideKind::Binary,
            text: None,
        }),
        Some("too_large") => Ok(DiffSide {
            kind: DiffSideKind::TooLarge,
            text: None,
        }),
        _ => Ok(DiffSide {
            kind: DiffSideKind::Missing,
            text: None,
        }),
    }
}

fn parse_sorted_entries(raw: &Value) -> Vec<DirectoryListingEntry> {
    let mut entries: Vec<DirectoryListingEntry> = raw
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let name = item.get("name").and_then(Value::as_str)?.to_string();
                    let kind = match item.get("type").and_then(Value::as_str)? {
                        "directory" => DirectoryListingEntryType::Directory,
                        "file" => DirectoryListingEntryType::File,
                        _ => return None,
                    };
                    Some(DirectoryListingEntry {
                        name,
                        entry_type: kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    entries.sort_by(|a, b| match (a.entry_type, b.entry_type) {
        (DirectoryListingEntryType::Directory, DirectoryListingEntryType::File) => {
            std::cmp::Ordering::Less
        }
        (DirectoryListingEntryType::File, DirectoryListingEntryType::Directory) => {
            std::cmp::Ordering::Greater
        }
        _ => a
            .name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name)),
    });
    entries
}

pub(super) async fn handle_list_dir(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ListDirParams = decode_params("listDir", params)?;
    let rel = validate_relative_file_path(&p.relative_path, true).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            e.detail.unwrap_or_else(|| e.code.as_str().to_string()),
        )
    })?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    let target = resolve_file_target(runtime, Some(ws.clone()), &p.session_id).await?;

    let supports_session_dir =
        meta_protocol_capability(runtime, &ws, &target.machine_id, "sessionDirectoryListing").await
            >= 1;

    if supports_session_dir {
        let resp = forward_file_rpc(
            runtime,
            &target,
            "file/list-dir",
            json!({
                "v": 3,
                "sessionId": p.session_id,
                "ownerSessionId": target.owner_session_id,
                "path": rel.as_str(),
                "limit": LIST_DIR_LIMIT,
            }),
        )
        .await?;
        if resp.get("status").and_then(Value::as_str) == Some("ok") {
            return encode_result(
                "listDir",
                DirectoryListing {
                    entries: parse_sorted_entries(&resp["entries"]),
                    truncated: resp["truncated"].as_bool().unwrap_or(false),
                },
            );
        }
        let code = resp.get("code").and_then(Value::as_str).unwrap_or("");
        if code != "unsupported_protocol" {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                if code.is_empty() {
                    "invalid_directory".to_string()
                } else {
                    code.to_string()
                },
            ));
        }
    }

    if let Some(ref local_project_id) = target.local_project_id {
        let resp = forward_file_rpc(
            runtime,
            &target,
            "local-project/control",
            json!({"request":{
                "type": "local-project/list-dir",
                "machineId": target.machine_id,
                "workspaceId": ws.0,
                "localProjectId": local_project_id,
                "relativePath": rel,
                "requestedByUserId": p.user_id,
                "limit": LIST_DIR_LIMIT,
            }}),
        )
        .await?;
        return encode_result(
            "listDir",
            DirectoryListing {
                entries: parse_sorted_entries(&resp["entries"]),
                truncated: resp["truncated"].as_bool().unwrap_or(false),
            },
        );
    }

    // Fallback: directly issue `file/list-dir` even when capability advertisement is absent.
    let resp = forward_file_rpc(
        runtime,
        &target,
        "file/list-dir",
        json!({
            "v": 3,
            "sessionId": p.session_id,
            "ownerSessionId": target.owner_session_id,
            "path": rel.as_str(),
            "limit": LIST_DIR_LIMIT,
        }),
    )
    .await?;
    if resp.get("status").and_then(Value::as_str) == Some("ok") {
        encode_result(
            "listDir",
            DirectoryListing {
                entries: parse_sorted_entries(&resp["entries"]),
                truncated: resp["truncated"].as_bool().unwrap_or(false),
            },
        )
    } else {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            resp.get("code")
                .and_then(Value::as_str)
                .unwrap_or("project_unavailable")
                .to_string(),
        ))
    }
}

pub(super) async fn handle_read_file(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ReadFileParams = decode_params("readFile", params)?;
    let validated_path = validate_relative_file_path(&p.path, false).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            e.detail.unwrap_or_else(|| e.code.as_str().to_string()),
        )
    })?;
    let target = resolve_file_target(runtime, effective_workspace, &p.session_id).await?;
    let mut rpc_params = split_request_path(&validated_path);
    if let Some(obj) = rpc_params.as_object_mut() {
        obj.insert("v".to_string(), json!(3));
        obj.insert("sessionId".to_string(), json!(p.session_id));
        obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
        obj.insert("maxBytes".to_string(), json!(READ_FILE_MAX_BYTES));
    }
    let resp = forward_file_rpc(runtime, &target, "file/preview", rpc_params).await?;
    let status = resp.get("status").and_then(Value::as_str).unwrap_or("");
    let resp_path = resp
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(&validated_path)
        .to_string();

    if status != "ok" {
        return encode_result(
            "readFile",
            FileContent::Error {
                path: resp_path,
                code: resp["code"].as_str().unwrap_or("read_failed").to_string(),
                message: resp["message"].as_str().map(ToOwned::to_owned),
            },
        );
    }

    let bytes = resp["sizeBytes"].as_u64().unwrap_or(0) as usize;
    let kind_str = resp.get("kind").and_then(Value::as_str).unwrap_or("text");
    if kind_str == "binary" {
        return encode_result(
            "readFile",
            FileContent::Ok {
                path: resp_path,
                kind: FileContentKind::Binary,
                text: None,
                base64: resp["content"]["data"].as_str().map(ToOwned::to_owned),
                mime_type: resp["mimeType"].as_str().map(ToOwned::to_owned),
                bytes,
            },
        );
    }
    let text = decode_encoded_text(&resp["content"])?;
    encode_result(
        "readFile",
        FileContent::Ok {
            path: resp_path,
            kind: FileContentKind::Text,
            text: Some(text),
            base64: None,
            mime_type: resp["mimeType"].as_str().map(ToOwned::to_owned),
            bytes,
        },
    )
}

pub(super) async fn handle_read_file_chunk(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ReadFileChunkParams = decode_params("readFileChunk", params)?;
    let validated_path = validate_relative_file_path(&p.path, false).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            e.detail.unwrap_or_else(|| e.code.as_str().to_string()),
        )
    })?;
    let target = resolve_file_target(runtime, effective_workspace, &p.session_id).await?;
    let file_dl = meta_protocol_capability(
        runtime,
        &target.workspace_id,
        &target.machine_id,
        "fileDownload",
    )
    .await;
    if file_dl == 0 && runtime.host_bridge_ref().remote_machine_rpc().is_none() {
        return encode_result(
            "readFileChunk",
            FileChunk::Error {
                path: validated_path,
                code: "unsupported_protocol".to_string(),
            },
        );
    }

    let mut rpc_params = split_request_path(&validated_path);
    if let Some(obj) = rpc_params.as_object_mut() {
        obj.insert("sessionId".to_string(), json!(p.session_id));
        obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
        obj.insert("offset".to_string(), json!(p.offset));
        if let Some(rev) = p.revision {
            obj.insert("revision".to_string(), json!(rev));
        }
    }
    let resp = forward_file_rpc(runtime, &target, "file/download-chunk", rpc_params).await?;
    if resp.get("status").and_then(Value::as_str) != Some("ok") {
        return encode_result(
            "readFileChunk",
            FileChunk::Error {
                path: validated_path,
                code: resp["code"].as_str().unwrap_or("read_failed").to_string(),
            },
        );
    }
    encode_result(
        "readFileChunk",
        FileChunk::Ok {
            path: resp["path"].as_str().unwrap_or(&validated_path).to_string(),
            revision: resp["revision"].as_str().unwrap_or("").to_string(),
            size_bytes: resp["sizeBytes"].as_u64().unwrap_or(0),
            offset: resp["offset"].as_u64().unwrap_or(p.offset),
            data: resp["data"].as_str().unwrap_or("").to_string(),
        },
    )
}

pub(super) async fn handle_file_diff(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: FileDiffParams = decode_params("fileDiff", params)?;
    let validated_path = validate_relative_file_path(&p.path, false).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            e.detail.unwrap_or_else(|| e.code.as_str().to_string()),
        )
    })?;
    let target = resolve_file_target(runtime, effective_workspace, &p.session_id).await?;
    let mut rpc_params = split_request_path(&validated_path);
    if let Some(obj) = rpc_params.as_object_mut() {
        obj.insert("sessionId".to_string(), json!(p.session_id));
        obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
        if let Some(scope) = p.scope {
            obj.insert("scope".to_string(), json!(scope));
        }
    }
    let resp = forward_file_rpc(
        runtime,
        &target,
        "code-collab/open-current-diff",
        rpc_params,
    )
    .await?;
    to_diff_result(&resp, DiffBase::Current, &validated_path)
}

pub(super) async fn handle_turn_diff(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: TurnDiffParams = decode_params("turnDiff", params)?;
    let validated_path = validate_relative_file_path(&p.path, false).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            e.detail.unwrap_or_else(|| e.code.as_str().to_string()),
        )
    })?;
    let target = resolve_file_target(runtime, effective_workspace, &p.session_id).await?;
    let mut rpc_params = split_request_path(&validated_path);
    if let Some(obj) = rpc_params.as_object_mut() {
        obj.insert("sessionId".to_string(), json!(p.session_id));
        obj.insert("turnId".to_string(), json!(p.entry_id));
        obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
    }
    let resp = forward_file_rpc(runtime, &target, "code-collab/open-turn-diff", rpc_params).await?;
    to_diff_result(&resp, DiffBase::Turn, &validated_path)
}

fn to_diff_result(resp: &Value, base: DiffBase, fallback_path: &str) -> PortResult<Value> {
    let path = resp
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or(fallback_path)
        .to_string();
    if resp.get("status").and_then(Value::as_str) != Some("ok") {
        return encode_result(
            "diffResult",
            DiffResult::Unavailable {
                base,
                path,
                reason: resp["reason"].as_str().unwrap_or("unavailable").to_string(),
                message: resp["message"].as_str().map(ToOwned::to_owned),
            },
        );
    }
    encode_result(
        "diffResult",
        DiffResult::Ok {
            base,
            path,
            old: decode_diff_side(&resp["oldSnapshot"])?,
            new: decode_diff_side(&resp["newSnapshot"])?,
            add: resp.get("add").and_then(Value::as_u64),
            del: resp.get("del").and_then(Value::as_u64),
        },
    )
}

pub(super) async fn handle_workspace_changes(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: WorkspaceChangesParams = decode_params("workspaceChanges", params)?;
    let target = resolve_file_target(runtime, effective_workspace, &p.session_id).await?;
    let mut rpc_params = json!({
        "sessionId": p.session_id,
        "ownerSessionId": target.owner_session_id,
    });
    if let Some(scope) = p.scope
        && let Some(obj) = rpc_params.as_object_mut()
    {
        obj.insert("scope".to_string(), json!(scope));
    }
    let resp = forward_file_rpc(
        runtime,
        &target,
        "code-collab/open-all-changes-diff",
        rpc_params,
    )
    .await?;
    if resp.get("status").and_then(Value::as_str) != Some("ok") {
        return encode_result(
            "workspaceChanges",
            WorkspaceChanges::Unavailable {
                reason: resp["reason"].as_str().unwrap_or("unavailable").to_string(),
                message: resp["message"].as_str().map(ToOwned::to_owned),
            },
        );
    }
    let base = resp["base"].as_str().unwrap_or("HEAD").to_string();
    let mut files: Vec<WorkspaceChangesFileItem> = resp["entries"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|e| e.get("status").and_then(Value::as_str) != Some("unavailable"))
                .filter_map(|e| {
                    let path = e.get("path").and_then(Value::as_str)?.to_string();
                    let kind = if e.get("status").and_then(Value::as_str) == Some("ok") {
                        if e["oldSnapshot"]["kind"].as_str() == Some("missing") {
                            Some(WorkspaceChangesFileKind::Added)
                        } else if e["newSnapshot"]["kind"].as_str() == Some("missing") {
                            Some(WorkspaceChangesFileKind::Deleted)
                        } else {
                            Some(WorkspaceChangesFileKind::Modified)
                        }
                    } else {
                        None
                    };
                    Some(WorkspaceChangesFileItem {
                        path,
                        add: e.get("add").and_then(Value::as_u64),
                        del: e.get("del").and_then(Value::as_u64),
                        kind,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    encode_result("workspaceChanges", WorkspaceChanges::Ok { base, files })
}
