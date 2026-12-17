//! Wave `S5-A` collaboration & discovery RPC handlers:
//! `parentConversationCandidates`, `mentionCatalog`, `promptShortcuts`,
//! `conversationMarkdown`, `conversationShareMessages`, `sessionSharing`,
//! `sessionAutomation`, `sessionPreview`, `sessionWorkspacePath`, `unlinkPullRequest`.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flate2::read::GzDecoder;
use std::collections::BTreeSet;
use std::io::Read;

use lody_core::SessionSharePublishRequest;
use lody_mobile_projection::{
    CatalogLabels, ConversationMarkdownParams, ConversationMarkdownResult,
    ConversationShareMessage, ConversationShareMessageRole, ConversationShareMessagesParams,
    ConversationShareMessagesResult, DiffBase, DiffResult, DiffSide, DiffSideKind,
    DirectoryListing, DirectoryListingEntry, DirectoryListingEntryType, FileChunk, FileContent,
    FileContentKind, FileDiffParams, ListDirParams, MentionCatalog, MentionCatalogCategory,
    MentionCatalogItem, MentionCatalogItemKind, MentionCatalogParams,
    ParentConversationCandidatesParams, ParentConversationCandidatesResult,
    PromptShortcutIndexEntry, PromptShortcutsParams, PromptShortcutsResult, ReadFileChunkParams,
    ReadFileParams, SessionAutomationParams, SessionPreviewAction, SessionPreviewParams,
    SessionSharingAction, SessionSharingCandidateItem, SessionSharingParams, SessionSharingResult,
    SessionWorkspacePathParams, SessionWorkspacePathResult, TurnDiffParams,
    UnlinkPullRequestParams, WorkspaceChanges, WorkspaceChangesFileItem, WorkspaceChangesFileKind,
    WorkspaceChangesParams, compute_parent_conversation_candidates, merge_workspace_catalog,
    present_message_text, resolve_session_workspace_path, validate_relative_file_path,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::ReadMode;
use serde_json::{Value, json};

use super::{
    S3_S4_CAS_RETRIES, batch_session_meta_cas, best_effort_feature_rpc,
    load_session_meta_fields_cas, read_machine_acp_capability, read_mode, read_session_doc_root,
    resolve_s1_ctx, resolve_s2_ctx, session::load_merged_history, validate_non_empty_session_id,
};
use super::{decode_params, encode_result};
use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::error::map_client_err;
use crate::rooms::{
    flock_key, flock_put, json_from_wire_value, machine_flock_id, session_doc, session_doc_id,
    wire_value_from_json,
};
use crate::runtime::LodyClientRuntime;

fn shortcut_index_flock_id(ws: &WorkspaceId) -> String {
    format!("{}:shortcut-index", ws.0)
}

fn shortcut_body_doc_id(ws: &WorkspaceId, body_doc_id: &str) -> String {
    if body_doc_id.starts_with(&format!("{}:", ws.0)) {
        body_doc_id.to_string()
    } else {
        format!("{}:shortcut:{body_doc_id}", ws.0)
    }
}

fn capability_matches_filter(cap: &Value, p: &MentionCatalogParams) -> bool {
    let cli_ok = p
        .cli_type
        .as_deref()
        .is_none_or(|cli| cap.get("cliType").and_then(Value::as_str) == Some(cli));
    let agent_ok = p
        .agent_type
        .as_deref()
        .is_none_or(|agent| cap.get("agentType").and_then(Value::as_str) == Some(agent));
    cli_ok && agent_ok
}

async fn resolve_available_commands(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    p: &MentionCatalogParams,
) -> Vec<Value> {
    if let Some(sid) = p
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Ok(ns) = runtime.open_namespace(ws).await
    {
        let doc = session_doc(&ns, &SessionId(sid.to_string()));
        if let Ok((_, root)) = read_session_doc_root(&doc, read_mode(runtime)).await
            && let Some(cmds) = root
                .get("acpRuntimeConfig")
                .and_then(|cfg| cfg.get("availableCommands"))
                .and_then(Value::as_array)
        {
            return cmds.clone();
        }
    }

    let Some(mid) = p
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };

    if let Some(cfg_id) = p
        .agent_config_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(cap) = read_machine_acp_capability(runtime, ws, mid, cfg_id, None).await
            && capability_matches_filter(&cap, p)
        {
            return cap
                .get("availableCommands")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
        }
        return Vec::new();
    }

    let mf_room = loro_repo_client::loro_repo_types::RoomKey::flock(machine_flock_id(
        ws,
        &MachineId(mid.to_string()),
    ));
    let Ok(scan) = scan_flock_room_all(runtime.repo_client(), ws, mf_room).await else {
        return Vec::new();
    };
    let rows = map_to_flock_rows(&scan.rows);
    let mut best: Option<(f64, Vec<Value>)> = None;
    for row in rows {
        if row.key.first().and_then(Value::as_str) != Some("acpCapability") {
            continue;
        }
        let Some(cap) = row.value.as_ref() else {
            continue;
        };
        if !capability_matches_filter(cap, p) {
            continue;
        }
        let Some(cmds) = cap.get("availableCommands").and_then(Value::as_array) else {
            continue;
        };
        let fetched_at = cap.get("fetchedAt").and_then(Value::as_f64).unwrap_or(0.0);
        if best
            .as_ref()
            .is_none_or(|(prev_at, _)| fetched_at >= *prev_at)
        {
            best = Some((fetched_at, cmds.clone()));
        }
    }
    best.map(|(_, cmds)| cmds).unwrap_or_default()
}

pub(super) async fn handle_parent_conversation_candidates(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ParentConversationCandidatesParams =
        decode_params("parentConversationCandidates", params)?;
    let (_ws, _ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let catalog = merge_workspace_catalog(
        &snap.meta_rows,
        &snap.machine_rows,
        &snap.workspace_rows,
        &[],
        &CatalogLabels::default(),
    );
    let ids = compute_parent_conversation_candidates(&p.session_id, &catalog.sessions);
    encode_result(
        "parentConversationCandidates",
        ParentConversationCandidatesResult { ids },
    )
}

pub(super) async fn handle_mention_catalog(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: MentionCatalogParams = decode_params("mentionCatalog", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));

    match p.category {
        MentionCatalogCategory::Session => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let catalog = merge_workspace_catalog(
                &snap.meta_rows,
                &snap.machine_rows,
                &snap.workspace_rows,
                &[],
                &CatalogLabels::default(),
            );
            let mut items: Vec<MentionCatalogItem> = catalog
                .sessions
                .iter()
                .filter(|s| !s.archived && s.parent_session_id.is_none())
                .map(|s| MentionCatalogItem {
                    path: s.id.clone(),
                    name: if s.title.trim().is_empty() {
                        s.id.clone()
                    } else {
                        s.title.clone()
                    },
                    kind: MentionCatalogItemKind::Session,
                    subtitle: s.project_id.clone(),
                    insert_text: Some(format!("@session:{}", s.id)),
                    role_name: None,
                    emoji: None,
                    revision: None,
                })
                .collect();
            items.sort_by(|a, b| a.name.cmp(&b.name));
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Role => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let mut items: Vec<MentionCatalogItem> = snap
                .workspace_rows
                .iter()
                .filter_map(|row| {
                    let [family, id] = row.key.as_slice() else {
                        return None;
                    };
                    if family.as_str() != Some("agentRole") {
                        return None;
                    }
                    let id = id.as_str()?;
                    let role = row.value.as_ref()?;
                    let name = role
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .to_string();
                    let desc = role
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let emoji = role
                        .get("emoji")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    Some(MentionCatalogItem {
                        path: id.to_string(),
                        name: name.clone(),
                        kind: MentionCatalogItemKind::Role,
                        subtitle: desc,
                        insert_text: Some(format!("@{name}")),
                        role_name: Some(name),
                        emoji,
                        revision: None,
                    })
                })
                .collect();
            items.sort_by(|a, b| a.name.cmp(&b.name));
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Pr | MentionCatalogCategory::Issue => {
            let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
            let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
            let catalog = merge_workspace_catalog(
                &snap.meta_rows,
                &snap.machine_rows,
                &snap.workspace_rows,
                &[],
                &CatalogLabels::default(),
            );
            let mut seen = BTreeSet::new();
            let mut items = Vec::new();
            for s in &catalog.sessions {
                for pr in &s.pull_requests {
                    if seen.insert(pr.url.clone()) {
                        items.push(MentionCatalogItem {
                            path: pr.url.clone(),
                            name: format!("{}#{}", pr.repository, pr.number),
                            kind: MentionCatalogItemKind::Pr,
                            subtitle: pr.status.clone(),
                            insert_text: Some(pr.url.clone()),
                            role_name: None,
                            emoji: None,
                            revision: None,
                        });
                    }
                }
            }
            encode_result(
                "mentionCatalog",
                MentionCatalog {
                    items,
                    truncated: false,
                    incomplete: false,
                },
            )
        }
        MentionCatalogCategory::Cmd => {
            let list = handle_prompt_shortcuts(
                runtime,
                Some(ws.clone()),
                json!({
                    "action":"list","workspaceId":ws.0,"userId":p.user_id
                }),
            )
            .await?;
            let mut seen_insert_texts = BTreeSet::new();
            let mut items: Vec<Value> = list["entries"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|entry| {
                    let scope = &entry["scope"];
                    scope["project"]["machineId"]
                        .as_str()
                        .is_none_or(|id| Some(id) == p.machine_id.as_deref())
                        && scope["machineId"]
                            .as_str()
                            .is_none_or(|id| Some(id) == p.machine_id.as_deref())
                        && scope["providerKey"]
                            .as_str()
                            .is_none_or(|id| Some(id) == p.agent_config_id.as_deref())
                        && (scope["project"].is_null()
                            || scope["project"]["id"]
                                .as_str()
                                .or_else(|| scope["project"]["repository"].as_str())
                                .is_some_and(|id| Some(id) == p.project_id.as_deref()))
                })
                .filter_map(|entry| {
                    let slug = entry["slug"].as_str().map(str::trim).unwrap_or_default();
                    if slug.is_empty() {
                        return None;
                    }
                    let insert_text = format!("/shortcut:{slug}");
                    seen_insert_texts.insert(insert_text.clone());
                    Some(json!({
                        "kind": "cmd",
                        "path": entry["id"],
                        "name": entry["name"],
                        "subtitle": entry["description"].as_str().unwrap_or_default(),
                        "insertText": insert_text,
                        "emoji": entry["emoji"],
                        "revision": entry["revision"],
                    }))
                })
                .collect();

            for cmd in resolve_available_commands(runtime, &ws, &p).await {
                let Some(raw_name) = cmd.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let clean_name = raw_name.trim().trim_start_matches('/');
                if clean_name.is_empty() {
                    continue;
                }
                let insert_text = format!("/{clean_name}");
                if !seen_insert_texts.insert(insert_text.clone()) {
                    continue;
                }
                let subtitle = cmd
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                items.push(json!({
                    "kind": "cmd",
                    "path": insert_text,
                    "name": clean_name,
                    "subtitle": subtitle,
                    "insertText": insert_text,
                }));
            }
            Ok(json!({"items":items,"incomplete":false,"truncated":false}))
        }
        MentionCatalogCategory::File | MentionCatalogCategory::Skill => {
            let (Some(mid), Some(pid)) = (p.machine_id, p.project_id) else {
                return Ok(json!({"items":[],"incomplete":true,"truncated":false}));
            };
            let skills = matches!(p.category, MentionCatalogCategory::Skill);
            let mut req = json!({"machineId":mid,"workspaceId":ws.0,"localProjectId":pid,"requestedByUserId":p.user_id});
            if skills {
                req["type"] = json!("local-project/list-skills");
                req["skillDirs"] = json!([]);
            } else {
                req["type"] = json!("local-project/list-files");
            }
            let reply = best_effort_feature_rpc(
                runtime,
                &ws,
                &mid,
                "local-project/control",
                json!({"request":req}),
            )
            .await?;
            let mut items = Vec::new();
            let mut truncated = reply["truncated"].as_bool().unwrap_or(false);
            if skills {
                for group in reply["groups"].as_array().into_iter().flatten() {
                    truncated |= group["truncated"].as_bool().unwrap_or(false);
                    for skill in group["skills"].as_array().into_iter().flatten() {
                        items.push(json!({"path":skill["relativePath"],"name":skill["name"],"kind":"skill","subtitle":skill["description"].as_str().unwrap_or_default()}));
                    }
                }
            } else {
                for path in reply["paths"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    items.push(json!({"path":path,"name":path.rsplit('/').next(),"kind":"file","subtitle":path}));
                }
            }
            Ok(json!({"items":items,"incomplete":false,"truncated":truncated}))
        }
    }
}

async fn shortcut_entries(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<Vec<Value>> {
    let scan = scan_flock_room_all(
        runtime.repo_client(),
        ws,
        loro_repo_client::loro_repo_types::RoomKey::flock(shortcut_index_flock_id(ws)),
    )
    .await?;
    let mut deleted = BTreeSet::new();
    let mut entries = std::collections::BTreeMap::new();
    for (_, (key, mut row)) in scan.rows {
        let [Value::String(kind), Value::String(id)] = key.as_slice() else {
            continue;
        };
        match kind.as_str() {
            "deletedPromptShortcut" | "deleted" if !row.is_null() => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if row["kind"] == "deleted" => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if row["kind"] == "active" => {
                entries.insert(id.clone(), row["entry"].take());
            }
            // Preserve previously saved mobile-only entries until they are migrated.
            "entry" => {
                entries.entry(id.clone()).or_insert(row);
            }
            _ => {}
        }
    }
    let mut entries = entries
        .into_iter()
        .filter_map(|(id, entry)| {
            (!deleted.contains(&id)
                && entry["id"] == id
                && entry["workspaceId"] == ws.0
                && ["slug", "revision", "bodyDocId", "name"]
                    .iter()
                    .all(|field| entry[field].as_str().is_some_and(|v| !v.is_empty())))
            .then_some(entry)
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| a["slug"].as_str().cmp(&b["slug"].as_str()));
    Ok(entries)
}

async fn read_shortcut(
    ns: &loro_repo_client::Namespace,
    ws: &WorkspaceId,
    id: &str,
    revision: &str,
    body: &str,
    mode: ReadMode,
) -> PortResult<Value> {
    let doc = ns.doc(shortcut_body_doc_id(ws, body), None);
    let (_, root) = read_session_doc_root(&doc, mode).await?;
    let shortcut = if let Some(revisions) = root["revisions"].as_object() {
        // A concurrent save must not silently substitute another revision.
        let conflict = || PortError::new(PortErrorKind::Conflict, "shortcut_revision_conflict");
        let mut pending = vec![revision];
        let mut seen = BTreeSet::new();
        while let Some(key) = pending.pop() {
            if !seen.insert(key) {
                continue;
            }
            let parents = revisions
                .get(key)
                .and_then(|r| r["parents"].as_array())
                .ok_or_else(conflict)?;
            for parent in parents {
                let parent = parent.as_str().ok_or_else(conflict)?;
                if parent == revision {
                    return Err(conflict());
                }
                pending.push(parent);
            }
        }
        if seen.len() != revisions.len() {
            return Err(conflict());
        }
        &root["contents"][revision]
    } else {
        &root
    };
    if shortcut["workspaceId"] != ws.0 || shortcut["id"] != id || shortcut["revision"] != revision {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "shortcut_revision_unavailable",
        ));
    }
    Ok(json!({"action":"read","shortcut":shortcut}))
}

pub(super) async fn handle_prompt_shortcuts(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: PromptShortcutsParams = decode_params("promptShortcuts", params)?;
    let ws = match &p {
        PromptShortcutsParams::List { workspace_id, .. }
        | PromptShortcutsParams::Read { workspace_id, .. }
        | PromptShortcutsParams::Select { workspace_id, .. }
        | PromptShortcutsParams::Save { workspace_id, .. } => {
            effective_workspace.unwrap_or_else(|| WorkspaceId(workspace_id.clone()))
        }
    };
    let ns = runtime.open_namespace(&ws).await?;
    let idx_flock = ns.flock(shortcut_index_flock_id(&ws));

    match p {
        PromptShortcutsParams::List { .. } => {
            let entries = shortcut_entries(runtime, &ws).await?;
            Ok(json!({"action":"list","entries":entries}))
        }
        PromptShortcutsParams::Read { entry, .. } => {
            read_shortcut(
                &ns,
                &ws,
                &entry.id,
                &entry.revision,
                &entry.body_doc_id,
                read_mode(runtime),
            )
            .await
        }
        PromptShortcutsParams::Select { id, .. } => {
            let entry = shortcut_entries(runtime, &ws)
                .await?
                .into_iter()
                .find(|entry| entry["id"] == id)
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "shortcut_not_found"))?;
            read_shortcut(
                &ns,
                &ws,
                &id,
                entry["revision"].as_str().unwrap_or_default(),
                entry["bodyDocId"].as_str().unwrap_or_default(),
                read_mode(runtime),
            )
            .await
        }
        PromptShortcutsParams::Save {
            workspace_id,
            entry,
            value,
            body_doc_id,
            ..
        } => {
            let mut next_value = *value;
            if next_value.workspace_id.is_empty() {
                next_value.workspace_id = workspace_id.clone();
            }
            let resolved_body = if body_doc_id.trim().is_empty() {
                format!("{}:shortcut:{}", ws.0, next_value.id)
            } else {
                shortcut_body_doc_id(&ws, &body_doc_id)
            };
            let doc = ns.doc(resolved_body.clone(), None);
            let val_json = serde_json::to_value(&next_value).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("serialize shortcut: {e}"))
            })?;
            let patch = wire_value_from_json(&val_json)?;
            let mut ops = Vec::new();
            if let Some(obj) = val_json.as_object() {
                for (k, v) in obj {
                    ops.push(json!({ "op": "replace", "path": [k], "value": v }));
                }
            }
            drop(patch);
            // Set doc fields cleanly via patch add/replace at root keys.
            let add_ops: Vec<Value> = val_json
                .as_object()
                .map(|m| {
                    m.iter()
                        .map(|(k, v)| json!({ "op": "add", "path": [k], "value": v }))
                        .collect()
                })
                .unwrap_or_default();
            if let Ok(wp) = crate::rooms::wire_patch_from_ops(Value::Array(add_ops)) {
                doc.apply_patch(wp.0, None).await.map_err(map_client_err)?;
            }

            let saved_entry = entry.unwrap_or(PromptShortcutIndexEntry {
                v: next_value.v,
                id: next_value.id.clone(),
                workspace_id,
                owner_user_id: next_value.owner_user_id.clone(),
                name: next_value.name.clone(),
                emoji: next_value.emoji.clone(),
                slug: next_value.slug.clone(),
                description: next_value.description.clone(),
                scope: next_value.scope.clone(),
                revision: next_value.revision.clone(),
                created_at: next_value.created_at,
                updated_at: next_value.updated_at,
                body_doc_id: resolved_body,
                dependency_summary: next_value
                    .mentions
                    .iter()
                    .map(|m| m.target.clone())
                    .collect(),
            });
            let entry_json = serde_json::to_value(&saved_entry).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("serialize shortcut entry: {e}"),
                )
            })?;
            idx_flock
                .batch(
                    vec![flock_put(&["entry", &saved_entry.id], &entry_json)?],
                    None,
                )
                .await
                .map_err(map_client_err)?;
            encode_result(
                "promptShortcuts",
                PromptShortcutsResult::Save { entry: saved_entry },
            )
        }
    }
}

pub(super) async fn handle_conversation_markdown(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ConversationMarkdownParams = decode_params("conversationMarkdown", params)?;
    let (ws, ns, coord) = resolve_s2_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let doc = session_doc(&ns, &sid);
    let (_doc_tx, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
    let history = load_merged_history(&coord, &sid, &root_val).unwrap_or_default();

    let mut sliced = Vec::new();
    for entry in history {
        let eid = entry.get("id").and_then(Value::as_str);
        sliced.push(entry.clone());
        if let Some(ref target) = p.through_message_id
            && eid == Some(target.as_str())
        {
            break;
        }
    }
    if sliced.is_empty() {
        return encode_result("conversationMarkdown", ConversationMarkdownResult::Empty {});
    }

    let mut md = String::new();
    if let Some(title) = meta_fields
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        md.push_str(&format!("# {title}\n\n"));
    }
    for entry in &sliced {
        let role = entry.get("role").and_then(Value::as_str).unwrap_or("user");
        let label = p
            .participants
            .get(role)
            .map(String::as_str)
            .unwrap_or(if role == "user" { "User" } else { "Assistant" });
        let content_items = entry
            .get("items")
            .and_then(Value::as_array)
            .or_else(|| entry.get("content").and_then(Value::as_array));
        let text = entry
            .get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                content_items.map(|arr| {
                    arr.iter()
                        .filter_map(|it| it.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            })
            .unwrap_or_default();
        let (cleaned, _refs, _err) = present_message_text(&text, None);
        md.push_str(&format!("## {label}\n\n{cleaned}\n\n"));
    }
    if let Some(last) = sliced.last()
        && last.get("role").and_then(Value::as_str) == Some("assistant")
        && last.get("finished").and_then(Value::as_bool) != Some(true)
        && !p.incomplete_notice.is_empty()
    {
        md.push_str(&format!("> {}\n", p.incomplete_notice));
    }
    let estimated_tokens = ((md.len() as f64) / 4.0).ceil();
    encode_result(
        "conversationMarkdown",
        ConversationMarkdownResult::Ready {
            markdown: md,
            estimated_tokens,
            over_budget: estimated_tokens > 100_000.0,
            tool_calls_collapsed: false,
            thinking_truncated: false,
            terminal_trimmed: false,
            tool_results_truncated: 0.0,
        },
    )
}

/// Shareable prose of a history entry: its `text` items (a user turn falls back to its
/// prompt). Thoughts, tool calls and attachments are not shared.
fn share_entry_text(entry: &Value) -> String {
    let parts: Vec<&str> = entry
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .filter(|t| !t.trim().is_empty())
        .collect();
    if !parts.is_empty() {
        return parts.join("\n\n");
    }
    ["/inputConfig/prompt", "/text"]
        .iter()
        .find_map(|ptr| entry.pointer(ptr).and_then(Value::as_str))
        .unwrap_or_default()
        .to_string()
}

pub(super) async fn handle_conversation_share_messages(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ConversationShareMessagesParams = decode_params("conversationShareMessages", params)?;
    let (ws, ns, coord) = resolve_s2_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, meta_fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let doc = session_doc(&ns, &sid);
    let (_doc_tx, root_val) = read_session_doc_root(&doc, read_mode(runtime)).await?;
    let history = load_merged_history(&coord, &sid, &root_val).unwrap_or_default();

    // Inputs still waiting in the queue have not happened in the conversation yet.
    let queued: std::collections::HashSet<&str> = root_val
        .get("mq")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("userTurnId").and_then(Value::as_str))
        .collect();
    let mut messages = Vec::new();
    for (idx, entry) in history.iter().enumerate() {
        let role = match entry.get("role").and_then(Value::as_str) {
            Some("assistant") => ConversationShareMessageRole::Assistant,
            Some("user") => ConversationShareMessageRole::User,
            _ => continue,
        };
        let turn_key = match role {
            ConversationShareMessageRole::User => entry.get("id"),
            ConversationShareMessageRole::Assistant => entry.get("userTurnId"),
        };
        if turn_key
            .and_then(Value::as_str)
            .is_some_and(|id| queued.contains(id))
        {
            continue;
        }
        let text = share_entry_text(entry);
        let estimated_tokens = ((text.len() as f64) / 4.0).ceil();
        messages.push(ConversationShareMessage {
            id: entry["id"]
                .as_str()
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("msg-{idx}")),
            role,
            text,
            references: None,
            estimated_tokens,
            model_name: ["/modelInfo/name", "/modelInfo/modelId", "/modelName"]
                .iter()
                .find_map(|ptr| entry.pointer(ptr).and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            user_turn_id: entry["userTurnId"].as_str().map(ToOwned::to_owned),
        });
    }
    if messages.is_empty() {
        return encode_result(
            "conversationShareMessages",
            ConversationShareMessagesResult::Empty {},
        );
    }

    encode_result(
        "conversationShareMessages",
        ConversationShareMessagesResult::Ready {
            title: meta_fields
                .get("title")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            created_at: meta_fields
                .get("createdAt")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cli_type: meta_fields
                .get("cliType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_type: meta_fields
                .get("agentType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_name: None,
            messages,
        },
    )
}

pub(super) async fn handle_session_sharing(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionSharingParams = decode_params("sessionSharing", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    if runtime.is_workspace_e2ee(&ws) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_sharing_disabled",
        ));
    }
    if matches!(p.action, SessionSharingAction::Close) {
        return encode_result("sessionSharing", SessionSharingResult::Closed {});
    }

    let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
    let catalog = merge_workspace_catalog(
        &snap.meta_rows,
        &snap.machine_rows,
        &snap.workspace_rows,
        &[],
        &CatalogLabels::default(),
    );
    let candidates: Vec<SessionSharingCandidateItem> = catalog
        .sessions
        .iter()
        .filter(|s| {
            !s.archived
                && (s.id == p.session_id || s.parent_session_id.as_deref() == Some(&p.session_id))
        })
        .map(|s| SessionSharingCandidateItem {
            id: s.id.clone(),
            title: s.title.clone(),
        })
        .collect();
    let target_title = catalog
        .sessions
        .iter()
        .find(|s| s.id == p.session_id)
        .map(|s| s.title.clone())
        .filter(|t| !t.trim().is_empty());
    let existing_share_id = snap
        .meta_rows
        .iter()
        .find(|r| {
            r.key.first().and_then(Value::as_str) == Some("m")
                && r.key.get(1).and_then(Value::as_str)
                    == Some(session_doc_id(&SessionId(p.session_id.clone())).as_str())
                && r.key.get(2).and_then(Value::as_str) == Some("shareId")
        })
        .and_then(|r| r.value.as_ref().and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let existing_share_url = snap
        .meta_rows
        .iter()
        .find(|r| {
            r.key.first().and_then(Value::as_str) == Some("m")
                && r.key.get(1).and_then(Value::as_str)
                    == Some(session_doc_id(&SessionId(p.session_id.clone())).as_str())
                && r.key.get(2).and_then(Value::as_str) == Some("shareUrl")
        })
        .and_then(|r| r.value.as_ref().and_then(Value::as_str))
        .map(ToOwned::to_owned);
    let sharing_port = runtime
        .control_backend()
        .session_sharing()
        .ok_or_else(|| PortError::capability_unavailable("session_sharing"))?;

    match p.action {
        SessionSharingAction::Read
        | SessionSharingAction::Reset
        | SessionSharingAction::Discard => {
            let entry = existing_share_id.as_ref().map(|sid| {
                json!({
                    "shareId": sid,
                    "shareUrl": existing_share_url.clone().unwrap_or_else(|| format!("https://lody.ai/share/{sid}")),
                })
            });
            let url = existing_share_url
                .or_else(|| existing_share_id.map(|sid| format!("https://lody.ai/share/{sid}")));
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry,
                    url,
                    candidates,
                    selected: p.selected.unwrap_or_else(|| vec![p.session_id]),
                    pending: false,
                },
            )
        }
        SessionSharingAction::Publish => {
            let selected = p.selected.unwrap_or_else(|| vec![p.session_id.clone()]);
            let record = sharing_port
                .publish_session_share(&SessionSharePublishRequest {
                    workspace_id: ws,
                    session_id: SessionId(p.session_id),
                    title: target_title,
                    expires_at_epoch_ms: None,
                })
                .await?;
            let url = Some(record.share_url.clone());
            let entry = match serde_json::to_value(&record) {
                Ok(val) => Some(val),
                Err(err) => {
                    drop(err);
                    None
                }
            };
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry,
                    url,
                    candidates,
                    selected,
                    pending: false,
                },
            )
        }
        SessionSharingAction::Revoke => {
            if let Some(sid) = existing_share_id {
                sharing_port.revoke_session_share(&ws, &sid).await?;
            }
            encode_result(
                "sessionSharing",
                SessionSharingResult::State {
                    entry: None,
                    url: None,
                    candidates,
                    selected: Vec::new(),
                    pending: false,
                },
            )
        }
        SessionSharingAction::Close => {
            encode_result("sessionSharing", SessionSharingResult::Closed {})
        }
    }
}

pub(super) async fn handle_session_automation(
    _runtime: &LodyClientRuntime,
    _effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let _: SessionAutomationParams = decode_params("sessionAutomation", params)?;
    // session/automation-control requires a target-verified operation proof and response key.
    Err(PortError::new(
        PortErrorKind::CapabilityUnavailable,
        "unsupported_method: sessionAutomation",
    ))
}

pub(super) async fn handle_session_preview(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionPreviewParams = decode_params("sessionPreview", params)?;
    let (ws, _ns, _coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
    let machine_id = fields
        .get("machineId")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "session_not_ready"))?;
    let action = p.action.unwrap_or(SessionPreviewAction::Status);
    let mut payload = json!({"sessionId":p.session_id,"requestedByUserId":p.user_id});
    let method = match action {
        // The mobile DTO has no user-approved target. Do not fabricate consent.
        SessionPreviewAction::Create => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "unsupported_method: sessionPreview.create",
            ));
        }
        SessionPreviewAction::Status => "session/preview-status",
        SessionPreviewAction::Revoke => {
            if let Some(stop) = p.stop_process {
                payload["stopProcess"] = json!(stop);
            }
            "session/preview-revoke"
        }
    };
    best_effort_feature_rpc(runtime, &ws, machine_id, method, payload).await
}

pub(super) async fn handle_session_workspace_path(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionWorkspacePathParams = decode_params("sessionWorkspacePath", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let scan = scan_flock_room_all(
        runtime.repo_client(),
        &ws,
        loro_repo_client::loro_repo_types::RoomKey::meta(),
    )
    .await?;
    let rows = map_to_flock_rows(&scan.rows);
    let room = session_doc_id(&sid);
    if !lody_mobile_projection::session_present(&rows, &room) {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("session_not_found: {}", p.session_id),
        ));
    }
    let meta = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
    let machine_id = meta
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project = meta.get("project");
    let local_id = project
        .filter(|pr| pr.get("kind").and_then(Value::as_str) == Some("local"))
        .and_then(|pr| pr.get("localProjectId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut dotlody_path: Option<String> = None;
    let mut local_root: Option<String> = None;
    let mut legacy_ws_path: Option<String> = None;

    if let Some(mid) = machine_id {
        let machine_meta =
            lody_mobile_projection::doc_fields_from_meta(&rows, &format!("machine-{mid}"));
        legacy_ws_path = machine_meta
            .get("workspacePaths")
            .and_then(|wp| wp.get(&p.session_id))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let ns = runtime.open_namespace(&ws).await?;
        let mf = ns.flock(machine_flock_id(&ws, &MachineId(mid.to_string())));
        if let Ok(dp) = mf
            .get(flock_key(&["dotlodyPath"]), ReadMode::LocalOnly)
            .await
            && dp.found
            && let Ok(v) =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(dp.value))
        {
            dotlody_path = v.as_str().map(ToOwned::to_owned);
        }
        if let Some(lid) = local_id
            && let Ok(lp) = mf
                .get(flock_key(&["localProject", lid]), ReadMode::LocalOnly)
                .await
            && lp.found
            && let Ok(v) =
                json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(lp.value))
        {
            local_root = v["rootPath"].as_str().map(ToOwned::to_owned);
        }
    }

    let repo_full = project
        .and_then(|pr| {
            if pr.get("kind").and_then(Value::as_str) == Some("github") {
                pr.get("repoFullName").and_then(Value::as_str)
            } else {
                pr.get("githubRepoFullName").and_then(Value::as_str)
            }
        })
        .or_else(|| meta.get("repoFullName").and_then(Value::as_str));

    let path = resolve_session_workspace_path(
        &p.session_id,
        meta.get("parentSessionId").and_then(Value::as_str),
        meta.get("isWorktree").and_then(Value::as_bool) == Some(true),
        dotlody_path.as_deref(),
        local_root.as_deref(),
        repo_full,
        legacy_ws_path.as_deref(),
    );
    encode_result("sessionWorkspacePath", SessionWorkspacePathResult { path })
}

pub(super) async fn handle_unlink_pull_request(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: UnlinkPullRequestParams = decode_params("unlinkPullRequest", params)?;
    let (ws, ns, coord) = resolve_s1_ctx(
        runtime,
        Some(effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()))),
    )
    .await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let target_url = p.url.trim();
    if target_url.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: url must not be empty",
        ));
    }
    let doc_id = session_doc_id(&sid);
    let link_field = github_pull_request_key(target_url).map(|key| format!("prLink:{key}"));

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, &ws, &sid).await?;
        let mut ops = Vec::new();
        // The `prLink:` record is what the catalog and discovery honour; a newer
        // timestamp than the previous record keeps a skewed clock from losing.
        if let Some(field) = &link_field {
            let previous = fields
                .get(field)
                .and_then(|r| r.get("t"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            #[allow(clippy::cast_precision_loss)]
            let now = runtime.clock().now_epoch_ms().as_u64() as f64;
            ops.push(
                loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                    &doc_id,
                    field,
                    wire_value_from_json(
                        &json!({ "k": "u", "o": "u", "t": now.max(previous + 1.0) }),
                    )?,
                ),
            );
        }
        if let Some(links) = fields.get("prLinks").and_then(Value::as_array) {
            let filtered: Vec<Value> = links
                .iter()
                .filter(|item| item.get("url").and_then(Value::as_str) != Some(target_url))
                .cloned()
                .collect();
            if filtered.len() != links.len() {
                ops.push(
                    loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                        &doc_id,
                        "prLinks",
                        wire_value_from_json(&Value::Array(filtered))?,
                    ),
                );
            }
        }
        if fields.get("prUrl").and_then(Value::as_str) == Some(target_url) {
            ops.push(
                loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                    &doc_id,
                    "prUrl",
                    wire_value_from_json(&Value::Null)?,
                ),
            );
            ops.push(
                loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field(
                    &doc_id,
                    "prNumber",
                    wire_value_from_json(&Value::Null)?,
                ),
            );
        }
        if ops.is_empty() {
            return Ok(json!({}));
        }
        match batch_session_meta_cas(&ns, room_tx_id, ops).await? {
            Ok(_) => {
                coord.flush_after_mutation().await?;
                return Ok(json!({}));
            }
            Err(()) => continue,
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "unlinkPullRequest exceeded CAS retry budget",
    ))
}

/// Case-folded canonical `https://github.com/{owner}/{repo}/pull/{n}`, the `prLink:` key.
fn github_pull_request_key(raw: &str) -> Option<String> {
    let rest = raw.trim();
    let rest = rest
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &rest[8..])?;
    let (host, path) = rest.split_once('/')?;
    if !host.split(':').next()?.eq_ignore_ascii_case("github.com") {
        return None;
    }
    let path = path.split(['?', '#']).next()?.trim_end_matches('/');
    let segs: Vec<&str> = path.split('/').collect();
    let [owner, repo, "pull", number] = segs.as_slice() else {
        return None;
    };
    let number: u64 = number
        .chars()
        .all(|c| c.is_ascii_digit())
        .then(|| number.parse().ok())
        .flatten()
        .filter(|n| *n > 0)?;
    (!owner.is_empty() && !repo.is_empty() && *repo != "." && *repo != "..")
        .then(|| format!("https://github.com/{owner}/{repo}/pull/{number}").to_ascii_lowercase())
}

const READ_FILE_MAX_BYTES: usize = 5 * 1024 * 1024;
const LIST_DIR_LIMIT: usize = 2000;

struct ResolvedFileTarget {
    workspace_id: WorkspaceId,
    machine_id: String,
    owner_session_id: String,
    local_project_id: Option<String>,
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

    let (_, _, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let presence = coord.machine_presence();
    if presence.state == lody_mobile_projection::MachinePresenceState::Live
        && !presence.online_machine_ids.contains(&machine_id)
    {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("machine_offline: machine '{machine_id}' is offline"),
        ));
    }

    Ok(ResolvedFileTarget {
        workspace_id: ws,
        machine_id,
        owner_session_id,
        local_project_id,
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
    let req_id = crate::util::random_uuid_v4()?;
    let reply = rpc
        .send_feature_rpc(
            &target.workspace_id,
            &MachineId(target.machine_id.clone()),
            &req_id,
            rpc_method,
            payload,
            // The encrypted transport signs write-lane methods itself.
            None,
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
