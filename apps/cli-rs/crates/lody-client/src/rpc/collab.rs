//! Wave `S5-A` collaboration & discovery RPC handlers:
//! `parentConversationCandidates`, `mentionCatalog`, `promptShortcuts`,
//! `conversationMarkdown`, `conversationShareMessages`, `sessionSharing`,
//! `sessionAutomation`, `sessionWorkspacePath`, `unlinkPullRequest`.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flate2::read::GzDecoder;
use std::collections::BTreeSet;
use std::io::Read;
use std::sync::Arc;

use crate::util::{json_get, json_set, json_str};
fn field_str<'a>(map: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}
fn meta_str<'a>(map: &'a std::collections::BTreeMap<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

use lody_core::SessionSharePublishRequest;
use lody_mobile_projection::{
    CatalogLabels, ConversationMarkdownParams, ConversationMarkdownResult,
    ConversationShareMessage, ConversationShareMessageRole, ConversationShareMessagesParams,
    ConversationShareMessagesResult, DiffBase, DiffResult, DiffSide, DiffSideKind,
    DirectoryListing, DirectoryListingEntry, DirectoryListingEntryType, FileChunk, FileContent,
    FileContentKind, FileDiffParams, FlockRow, ListDirParams, MentionCatalog,
    MentionCatalogCategory, MentionCatalogItem, MentionCatalogItemKind, MentionCatalogParams,
    ParentConversationCandidatesParams, ParentConversationCandidatesResult, PromptShortcut,
    PromptShortcutIndexEntry, PromptShortcutsParams, PromptShortcutsResult, ReadFileChunkParams,
    ReadFileParams, SessionAutomationParams, SessionSharingAction, SessionSharingCandidateItem,
    SessionSharingParams, SessionSharingResult, SessionWorkspacePathParams,
    SessionWorkspacePathResult, TurnDiffParams, UnlinkPullRequestParams, WorkspaceChanges,
    WorkspaceChangesFileItem, WorkspaceChangesFileKind, WorkspaceChangesParams,
    compute_parent_conversation_candidates, merge_workspace_catalog, present_message_text,
    resolve_session_workspace_path, validate_relative_file_path,
};
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::{Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{
    check_workspace_e2ee_read_pregate, is_doc_soft_deleted, is_roost_session,
    pregate_workspace_write, read_full_roost_history, read_session_doc_root_strict,
    roost_read_sync,
};
use super::roost_ops::map_roost_read_error;
use super::{
    S3_S4_CAS_RETRIES, batch_session_meta_cas, load_meta_docs_cas, load_session_meta_fields_cas,
    load_session_meta_fields_strict, read_machine_acp_capability, read_mode, read_session_doc_root,
    resolve_s1_ctx, resolve_s2_ctx, validate_non_empty_session_id,
};
use super::{decode_params, encode_result};
use crate::catalog_sync::{WorkspaceCatalogCoordinator, map_to_flock_rows, scan_flock_room_prefix};
use crate::error::map_client_err;
use crate::rooms::{
    flock_entry_key_strings, flock_key, flock_put, json_from_wire_value, machine_flock_id,
    session_doc, session_doc_id, wire_value_from_json, workspace_flock_id,
};
use crate::runtime::LodyClientRuntime;
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockScanQuery, RoomKey,
};

async fn load_session_and_machine_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<(String, Vec<lody_mobile_projection::FlockRow>)> {
    let room = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (s_tx, mut rows) = load_meta_docs_cas(runtime, ws, &[&room]).await?;
        if !lody_mobile_projection::session_present(&rows, &room) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("session_not_found: {}", sid.0),
            ));
        }
        let meta = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
        let Some(mid) = field_str(&meta, "machineId")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok((room, rows));
        };
        let machine_room = format!("machine-{mid}");
        let (m_tx, m_rows) = load_meta_docs_cas(runtime, ws, &[&machine_room]).await?;
        if s_tx != m_tx {
            continue;
        }
        rows.extend(m_rows);
        return Ok((room, rows));
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "session_machine_meta_load_cas_retry_exhausted",
    ))
}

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
        .is_none_or(|cli| json_str(cap, "cliType") == Some(cli));
    let agent_ok = p
        .agent_type
        .as_deref()
        .is_none_or(|agent| json_str(cap, "agentType") == Some(agent));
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
    let prefix = flock_key(&["acpCapability"]);
    let Ok(scan) = scan_flock_room_prefix(runtime.repo_client(), ws, mf_room, Some(prefix)).await
    else {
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
    let mut p: MentionCatalogParams = decode_params("mentionCatalog", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    // A composer inside a conversation names only the session; its Meta row owns
    // the machine, project and agent the catalog is scoped to.
    if let Some(sid) = p
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (_ws, _ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
        let snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
        let doc_id = session_doc_id(&SessionId(sid.to_string()));
        if !lody_mobile_projection::session_present(&snap.meta_rows, &doc_id) {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "session_unavailable",
            ));
        }
        let fields = lody_mobile_projection::doc_fields_from_meta(&snap.meta_rows, &doc_id);
        let field = |k: &str| {
            fields
                .iter()
                .find(|(key, _)| *key == k)
                .and_then(|(_, v)| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        };
        if let Some(mid) = field("machineId") {
            p.machine_id = Some(mid);
        }
        if let Some(pid) = field("projectId").filter(|p| p != "default") {
            p.project_id = Some(pid);
        }
        p.cli_type = p.cli_type.or_else(|| field("cliType"));
        p.agent_type = p.agent_type.or_else(|| field("agentType"));
        p.agent_config_id = p.agent_config_id.or_else(|| field("agentConfigId"));
    }
    let local_project_id = local_project_of(p.machine_id.as_deref(), p.project_id.as_deref());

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
                    let name = json_str(role, "name").unwrap_or(id).to_string();
                    let desc = json_str(role, "description").unwrap_or("").to_string();
                    let emoji = json_str(role, "emoji").map(ToOwned::to_owned);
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
            let mut scope = json!({ "machineId": p.machine_id });
            if let Some(local) = &local_project_id {
                json_set(
                    &mut scope,
                    "project",
                    json!({ "kind": "local", "id": local, "machineId": p.machine_id }),
                )?;
            } else if let Some(repo) = p
                .project_id
                .as_deref()
                .and_then(|id| id.strip_prefix("github:"))
            {
                json_set(
                    &mut scope,
                    "project",
                    json!({ "kind": "github", "repository": repo }),
                )?;
            }
            if let (Some(cli), Some(agent)) = (&p.cli_type, &p.agent_type) {
                json_set(&mut scope, "providerKey", json!(format!("{cli}:{agent}")))?;
            }
            let mut seen_insert_texts = BTreeSet::new();
            let mut items: Vec<Value> = json_get(&list, "entries")
                .as_array()
                .into_iter()
                .flatten()
                .filter(|entry| shortcut_in_scope(json_get(entry, "scope"), &scope))
                .filter_map(|entry| {
                    let slug = json_str(entry, "slug").map(str::trim).unwrap_or_default();
                    if slug.is_empty() {
                        return None;
                    }
                    let insert_text = format!("/shortcut:{slug}");
                    seen_insert_texts.insert(insert_text.clone());
                    Some(json!({
                        "kind": "cmd",
                        "path": json_get(entry, "id"),
                        "name": insert_text,
                        "subtitle": json_str(entry, "name").unwrap_or_default(),
                        "insertText": insert_text,
                        "revision": json_get(entry, "revision"),
                    }))
                })
                .collect();

            for cmd in resolve_available_commands(runtime, &ws, &p).await {
                let Some(clean_name) = json_str(&cmd, "name")
                    .map(|s| s.trim().trim_start_matches('/'))
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let insert_text = format!("/{clean_name}");
                if !seen_insert_texts.insert(insert_text.clone()) {
                    continue;
                }
                items.push(json!({
                    "kind": "cmd",
                    "path": insert_text,
                    "name": clean_name,
                    "subtitle": json_str(&cmd, "description").unwrap_or_default(),
                    "insertText": insert_text,
                }));
            }
            Ok(json!({"items":items,"incomplete":false,"truncated":false}))
        }
        MentionCatalogCategory::File | MentionCatalogCategory::Skill => {
            let Some(mid) = p.machine_id.clone() else {
                return Ok(json!({"items":[],"incomplete":true,"truncated":false}));
            };
            let request = |mut req: Value| {
                if let Some(obj) = req.as_object_mut() {
                    obj.insert("requestedByUserId".to_owned(), json!(p.user_id));
                }
                super::project_control(runtime, &ws, &mid, req)
            };
            if matches!(p.category, MentionCatalogCategory::File) {
                let Some(pid) = &local_project_id else {
                    return Ok(json!({"items":[],"incomplete":false,"truncated":false}));
                };
                let reply =
                    request(json!({ "type": "local-project/list-files", "localProjectId": pid }))
                        .await?;
                let items: Vec<Value> = json_get(&reply, "paths")
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|path| json!({"path":path,"name":path.rsplit('/').next(),"kind":"file","subtitle":path}))
                    .collect();
                let truncated = reply
                    .get("truncated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                return Ok(json!({"items":items,"incomplete":false,"truncated":truncated}));
            }
            let (skills, incomplete, truncated) =
                skill_mentions(runtime, &ws, &mid, &p.user_id, local_project_id.as_deref()).await?;
            let items: Vec<Value> = skills
                .iter()
                .map(|s| {
                    json!({"path":s.path,"name":s.name,"kind":"skill","subtitle":s.subtitle,
                           "insertText":format!("${}", s.token)})
                })
                .collect();
            Ok(json!({"items":items,"incomplete":incomplete,"truncated":truncated}))
        }
    }
}

/// The machine-local project id behind a catalog project id (`{machineId}:local:{id}`).
/// A bare id without a namespace is taken as already local.
fn local_project_of(machine_id: Option<&str>, project_id: Option<&str>) -> Option<String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    if pid.starts_with("github:") || pid.starts_with("group:") {
        return None;
    }
    if let Some((owner, local)) = pid.split_once(":local:") {
        return (Some(owner) == machine_id && !local.is_empty()).then(|| local.to_string());
    }
    (!pid.contains(':')).then(|| pid.to_string())
}

/// Web `resolveShortcutAvailability`: a saved project, machine or provider scope
/// lists the shortcut only where the composer matches it.
fn shortcut_in_scope(saved: &Value, scope: &Value) -> bool {
    let saved_project = json_get(saved, "project");
    if saved_project.is_object() {
        let want = json_get(scope, "project");
        let same = match json_str(saved_project, "kind") {
            Some("local") => {
                json_get(want, "kind") == "local"
                    && json_get(want, "id") == json_get(saved_project, "id")
                    && json_get(want, "machineId") == json_get(saved_project, "machineId")
            }
            Some("github") => {
                json_get(want, "kind") == "github"
                    && json_str(want, "repository").map(str::to_ascii_lowercase)
                        == json_get(saved_project, "repository")
                            .as_str()
                            .map(str::to_ascii_lowercase)
            }
            _ => false,
        };
        if !same {
            return false;
        }
    }
    if !saved.get("machineId").is_none_or(Value::is_null)
        && json_get(saved, "machineId") != json_get(scope, "machineId")
    {
        return false;
    }
    saved.get("providerKey").is_none_or(Value::is_null)
        || json_get(saved, "providerKey") == json_get(scope, "providerKey")
}

async fn shortcut_entries(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<Vec<Value>> {
    let ns = runtime.open_namespace(ws).await?;
    let rows = ns
        .flock(shortcut_index_flock_id(ws))
        .scan(FlockScanQuery::default(), read_mode(runtime))
        .await
        .map_err(map_client_err)?;
    let mut deleted = BTreeSet::new();
    let mut entries = std::collections::BTreeMap::new();
    for row in rows {
        let key = flock_entry_key_strings(&row);
        let [kind, id] = key.as_slice() else {
            continue;
        };
        let Ok(mut row) = json_from_wire_value(row.value) else {
            continue;
        };
        match kind.as_str() {
            "deletedPromptShortcut" | "deleted" if !row.is_null() => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if json_get(&row, "kind") == "deleted" => {
                deleted.insert(id.clone());
            }
            "promptShortcut" if json_get(&row, "kind") == "active" => {
                entries.insert(
                    id.clone(),
                    row.get_mut("entry").map(Value::take).unwrap_or(Value::Null),
                );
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
                && json_get(&entry, "id") == &id
                && json_get(&entry, "workspaceId") == &ws.0
                && ["slug", "revision", "bodyDocId", "name"]
                    .iter()
                    .all(|field| {
                        entry
                            .get(field)
                            .and_then(Value::as_str)
                            .is_some_and(|v| !v.is_empty())
                    }))
            .then_some(entry)
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| json_str(a, "slug").cmp(&b.get("slug").and_then(Value::as_str)));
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
    let shortcut = if let Some(revisions) = root.get("revisions").and_then(Value::as_object) {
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
                .and_then(|r| r.get("parents").and_then(Value::as_array))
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
        root.get("contents")
            .and_then(|c| c.get(revision))
            .unwrap_or(&Value::Null)
    } else {
        &root
    };
    if json_get(shortcut, "workspaceId") != &ws.0
        || json_get(shortcut, "id") != id
        || json_get(shortcut, "revision") != revision
    {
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
    if matches!(p, PromptShortcutsParams::Save { .. }) {
        pregate_workspace_write(runtime, &ws).await?;
    }
    let ns = runtime.open_namespace(&ws).await?;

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
                .find(|entry| json_get(entry, "id") == &id)
                .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "shortcut_not_found"))?;
            read_shortcut(
                &ns,
                &ws,
                &id,
                json_str(&entry, "revision").unwrap_or_default(),
                json_str(&entry, "bodyDocId").unwrap_or_default(),
                read_mode(runtime),
            )
            .await
        }
        PromptShortcutsParams::Save {
            user_id,
            entry: base,
            value,
            body_doc_id,
            ..
        } => {
            let user_id = super::require_user_id(runtime, Some(&user_id)).await?;
            save_prompt_shortcut(runtime, &ns, &ws, &user_id, base, *value, &body_doc_id).await
        }
    }
}

/// Body documents hold immutable revisions as plain values, as the WebView
/// `PromptShortcutDocument` reads them with `getMap(..).get(..)`.
fn shortcut_body_schema() -> DocSchema {
    DocSchema {
        roots: std::collections::BTreeMap::from([
            ("revisions".to_string(), DocRootContainerKind::Map),
            ("contents".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Value),
        default_array: Some(DocNodeKind::Value),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: Vec::new(),
    }
}

/// Port of `saveShortcut` in `runtime/prompt-shortcuts.ts`: the body revision is
/// written first, then the `["promptShortcut", id]` index row that publishes it.
async fn save_prompt_shortcut(
    runtime: &LodyClientRuntime,
    ns: &loro_repo_client::Namespace,
    ws: &WorkspaceId,
    user_id: &str,
    base: Option<PromptShortcutIndexEntry>,
    mut value: PromptShortcut,
    body_doc_id: &str,
) -> PortResult<Value> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "invalid_shortcut");
    let changed = || PortError::new(PortErrorKind::Conflict, "shortcut_changed");
    if value.workspace_id.is_empty() {
        value.workspace_id.clone_from(&ws.0);
    }
    let body_doc_id = body_doc_id.trim();
    if value.workspace_id != ws.0
        || value.owner_user_id != user_id
        || value.prompt.trim().is_empty()
        || value.slug.trim().is_empty()
        || value.revision.trim().is_empty()
        || body_doc_id.is_empty()
    {
        return Err(invalid());
    }
    if let Some(base) = &base
        && (base.id != value.id
            || base.workspace_id != ws.0
            || base.owner_user_id != user_id
            || base.body_doc_id != body_doc_id
            || base.created_at != value.created_at
            || base.revision == value.revision)
    {
        return Err(invalid());
    }
    let entry = PromptShortcutIndexEntry {
        v: value.v,
        id: value.id.clone(),
        workspace_id: ws.0.clone(),
        owner_user_id: value.owner_user_id.clone(),
        name: value.name.clone(),
        emoji: value.emoji.clone(),
        slug: value.slug.clone(),
        description: value.description.clone(),
        scope: value.scope.clone(),
        revision: value.revision.clone(),
        created_at: value.created_at,
        updated_at: value.updated_at,
        body_doc_id: body_doc_id.to_string(),
        dependency_summary: value.mentions.iter().map(|m| m.target.clone()).collect(),
    };
    let entries = shortcut_entries(runtime, ws).await?;
    if entries.iter().any(|e| {
        json_get(e, "id") != value.id.as_str() && json_get(e, "slug") == value.slug.as_str()
    }) {
        return Err(invalid());
    }
    let existing = entries
        .iter()
        .find(|e| json_get(e, "id") == value.id.as_str());
    let value_json = serde_json::to_value(&value)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("encode shortcut: {e}")))?;

    let doc = ns.doc(
        shortcut_body_doc_id(ws, body_doc_id),
        Some(shortcut_body_schema()),
    );
    let root = match read_session_doc_root(&doc, ReadMode::PullOnce).await {
        Ok((_, root)) => root,
        Err(err) if err.kind == PortErrorKind::NotFound => json!({}),
        Err(err) => return Err(err),
    };
    let revisions = root
        .get("revisions")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let parents: BTreeSet<&str> = revisions
        .values()
        .flat_map(|r| {
            r.get("parents")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(Value::as_str)
        .collect();
    let heads: Vec<&str> = revisions
        .keys()
        .map(String::as_str)
        .filter(|r| !parents.contains(r))
        .collect();
    if heads == [value.revision.as_str()] {
        if root
            .get("contents")
            .and_then(|c| c.get(&value.revision))
            .unwrap_or(&Value::Null)
            != &value_json
        {
            return Err(changed());
        }
    } else {
        let expected: Vec<&str> = match &base {
            Some(base) if heads == [base.revision.as_str()] => vec![base.revision.as_str()],
            Some(_) if heads.is_empty() => Vec::new(),
            None if heads.is_empty() && existing.is_none() => Vec::new(),
            _ => return Err(changed()),
        };
        let ops = json!([
            { "op": "set", "path": ["revisions", value.revision], "value": { "parents": expected } },
            { "op": "set", "path": ["contents", value.revision], "value": value_json },
        ]);
        let patch = crate::rooms::wire_patch_from_ops(ops)?;
        doc.apply_patch(patch.0, None)
            .await
            .map_err(map_client_err)?;
    }

    let entry_json = serde_json::to_value(&entry).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("encode shortcut entry: {e}"),
        )
    })?;
    ns.flock(shortcut_index_flock_id(ws))
        .batch(
            vec![flock_put(
                &["promptShortcut", &entry.id],
                &json!({ "kind": "active", "entry": entry_json }),
            )?],
            None,
        )
        .await
        .map_err(map_client_err)?;
    encode_result("promptShortcuts", PromptShortcutsResult::Save { entry })
}

pub(super) async fn handle_conversation_markdown(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: ConversationMarkdownParams = decode_params("conversationMarkdown", params)?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let ws_for_gate = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    check_workspace_e2ee_read_pregate(runtime, &ws_for_gate).await?;
    let (ws, ns, coord) = resolve_s2_ctx(runtime, Some(ws_for_gate)).await?;
    let (_tx_id, meta_fields) = load_session_meta_fields_strict(runtime, &ws, &sid).await?;
    let mut history = if is_roost_session(&meta_fields) {
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(&ws),
            lody_ports::WorkspaceSecurityMode::Encrypted { .. }
        );
        if encrypted {
            coord.ensure_local_owner_hex().await;
        }
        let local_owner_hex = coord.roost_projection_options().local_owner_hex;
        match read_full_roost_history(
            &ns,
            &ws,
            &sid,
            roost_read_sync(runtime, &ws),
            encrypted,
            local_owner_hex,
        )
        .await
        {
            Ok(entries) => entries,
            Err(err) => return Err(map_roost_read_error(runtime, &ws, err).await),
        }
    } else {
        let (_doc_tx, root_val) = read_session_doc_root_strict(runtime, &ns, &ws, &sid).await?;
        root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };

    if let Some(ref target) = p.through_message_id {
        let Some(end_idx) = history
            .iter()
            .position(|entry| json_str(entry, "id") == Some(target.as_str()))
        else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "copy_boundary_missing",
            ));
        };
        history.truncate(end_idx.saturating_add(1));
    }
    let sliced = history;
    if sliced.is_empty() {
        return encode_result("conversationMarkdown", ConversationMarkdownResult::Empty {});
    }

    let mut md = String::new();
    if let Some(title) = meta_str(&meta_fields, "title")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        md.push_str(&format!("# {title}\n\n"));
    }
    for entry in &sliced {
        let role = json_str(entry, "role").unwrap_or("user");
        let label = p
            .participants
            .get(role)
            .map(String::as_str)
            .unwrap_or(if role == "user" { "User" } else { "Assistant" });
        let content_items = entry
            .get("items")
            .and_then(Value::as_array)
            .or_else(|| entry.get("content").and_then(Value::as_array));
        let text = json_str(entry, "text")
            .map(ToOwned::to_owned)
            .or_else(|| {
                content_items
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|it| json_str(it, "text"))
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                entry
                    .pointer("/inputConfig/prompt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_default();
        let (cleaned, _refs, _err) = present_message_text(&text, None);
        md.push_str(&format!("## {label}\n\n{cleaned}\n\n"));
    }
    if let Some(last) = sliced.last()
        && json_str(last, "role") == Some("assistant")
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
        .filter(|item| json_str(item, "type") == Some("text"))
        .filter_map(|item| json_str(item, "text"))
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
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let ws_for_gate = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    check_workspace_e2ee_read_pregate(runtime, &ws_for_gate).await?;
    let (ws, ns, coord) = resolve_s2_ctx(runtime, Some(ws_for_gate)).await?;
    let (_tx_id, meta_fields) = load_session_meta_fields_strict(runtime, &ws, &sid).await?;
    let is_roost = is_roost_session(&meta_fields);
    let root_val = match read_session_doc_root_strict(runtime, &ns, &ws, &sid).await {
        Ok((_, root)) => root,
        Err(err) if is_roost && err.kind == PortErrorKind::NotFound => Value::Null,
        Err(err) => return Err(err),
    };
    let history = if is_roost {
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(&ws),
            lody_ports::WorkspaceSecurityMode::Encrypted { .. }
        );
        if encrypted {
            coord.ensure_local_owner_hex().await;
        }
        let local_owner_hex = coord.roost_projection_options().local_owner_hex;
        match read_full_roost_history(
            &ns,
            &ws,
            &sid,
            roost_read_sync(runtime, &ws),
            encrypted,
            local_owner_hex,
        )
        .await
        {
            Ok(entries) => entries,
            Err(err) => return Err(map_roost_read_error(runtime, &ws, err).await),
        }
    } else {
        root_val
            .get("history")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };

    // Inputs still waiting in the queue have not happened in the conversation yet.
    let queued: std::collections::HashSet<&str> = root_val
        .get("mq")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| json_str(item, "userTurnId"))
        .collect();
    let mut messages = Vec::new();
    for (idx, entry) in history.iter().enumerate() {
        let role = match json_str(entry, "role") {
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
            id: json_get(entry, "id")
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
            user_turn_id: json_str(entry, "userTurnId").map(ToOwned::to_owned),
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
            title: meta_str(&meta_fields, "title").map(ToOwned::to_owned),
            created_at: meta_str(&meta_fields, "createdAt").map(ToOwned::to_owned),
            cli_type: meta_str(&meta_fields, "cliType").map(ToOwned::to_owned),
            agent_type: meta_str(&meta_fields, "agentType").map(ToOwned::to_owned),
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
    if matches!(
        p.action,
        SessionSharingAction::Publish | SessionSharingAction::Revoke
    ) {
        pregate_workspace_write(runtime, &ws).await?;
    }
    if !matches!(
        runtime.e2ee_engine().workspace_security_mode(&ws),
        lody_ports::WorkspaceSecurityMode::Plaintext
    ) {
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
    let backend = runtime.control_backend();
    let sharing_port = backend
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
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionAutomationParams = decode_params("sessionAutomation", params)?;
    if matches!(
        p.command,
        lody_mobile_projection::SessionAutomationCommand::Configure { .. }
            | lody_mobile_projection::SessionAutomationCommand::Cancel { .. }
    ) {
        let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
        pregate_workspace_write(runtime, &ws).await?;
    }
    // session/automation-control requires a target-verified operation proof and response key.
    Err(PortError::new(
        PortErrorKind::CapabilityUnavailable,
        "unsupported_method: sessionAutomation",
    ))
}

pub(super) async fn handle_session_workspace_path(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionWorkspacePathParams = decode_params("sessionWorkspacePath", params)?;
    let ws = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (room, rows) = load_session_and_machine_meta_cas(runtime, &ws, &sid)
        .await
        .map_err(|err| {
            if err.kind == PortErrorKind::NotFound {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("session_not_found: {}", p.session_id),
                )
            } else {
                err
            }
        })?;
    let meta = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
    let machine_id = field_str(&meta, "machineId")
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let project = meta.get("project");
    let local_id = project
        .filter(|pr| json_str(pr, "kind") == Some("local"))
        .and_then(|pr| json_str(pr, "localProjectId"))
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
            local_root = json_str(&v, "rootPath").map(ToOwned::to_owned);
        }
    }

    let repo_full = project
        .and_then(|pr| {
            if json_str(pr, "kind") == Some("github") {
                json_str(pr, "repoFullName")
            } else {
                json_str(pr, "githubRepoFullName")
            }
        })
        .or_else(|| field_str(&meta, "repoFullName"));

    let path = resolve_session_workspace_path(
        &p.session_id,
        field_str(&meta, "parentSessionId"),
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
    let ws_for_gate = effective_workspace.unwrap_or_else(|| WorkspaceId(p.workspace_id.clone()));
    pregate_workspace_write(runtime, &ws_for_gate).await?;
    let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws_for_gate)).await?;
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
                .filter(|item| json_str(item, "url") != Some(target_url))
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
        if meta_str(&fields, "prUrl") == Some(target_url) {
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
        .and_then(|_| rest.get(8..))?;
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

mod files;
mod manifest;
mod paging;
mod v3_diff;
use paging::{
    MobileDiff, V3Context, check_response, decode_cursor, decode_v3_block, encode_cursor, invalid,
    root_path, stale,
};

const READ_FILE_MAX_BYTES: usize = 5 * 1024 * 1024;
const LIST_DIR_LIMIT: usize = 2000;

struct ResolvedFileTarget {
    plain_read: Option<crate::streams_remote_rpc::plain_reads::ReadTarget>,
    encrypted: bool,
    v3: Option<V3Context>,
    roots: Vec<String>,
    mounts: paging::Mounts,
    user_id: Option<String>,
    diff_blobs: bool,
    on_demand: bool,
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
    // Resolve the Session and machine advertisement against the same Meta snapshot.
    let (room, rows) = load_session_and_machine_meta_cas(runtime, &ws, &sid)
        .await
        .map_err(|err| {
            if err.kind == PortErrorKind::NotFound {
                PortError::new(PortErrorKind::NotFound, "session_not_found")
            } else {
                err
            }
        })?;
    let fields = lody_mobile_projection::doc_fields_from_meta(&rows, &room);
    let machine_id = field_str(&fields, "machineId")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("session_machine_missing: {trimmed_sid}"),
            )
        })?
        .to_string();
    let owner_session_id = field_str(&fields, "parentSessionId")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed_sid)
        .to_string();
    let local_project_id = fields.get("project").and_then(|p| {
        if json_str(p, "kind") == Some("local") {
            json_str(p, "localProjectId")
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

    let encrypted = runtime.is_workspace_e2ee(&ws);

    let machine_room = format!("machine-{machine_id}");
    let meta = if is_doc_soft_deleted(&rows, &machine_room) {
        Value::Object(serde_json::Map::new())
    } else {
        Value::Object(lody_mobile_projection::doc_fields_from_meta(
            &rows,
            &machine_room,
        ))
    };
    let caps = json_get(&meta, "protocolCapabilities");
    let user_id = runtime.resolved_user_id().await;
    let plain_reads = runtime.plain_reads.lock().clone();
    let plain_read = match (plain_reads.as_ref(), encrypted) {
        (Some(reads), false) => {
            reads
                .target(
                    runtime,
                    &ws,
                    &machine_id,
                    user_id.as_deref().ok_or_else(|| {
                        PortError::new(PortErrorKind::Unauthorized, "missing_user")
                    })?,
                )
                .await?
        }
        _ => None,
    };
    let v3 = if let Some(target) = &plain_read {
        let snapshot = &target.snapshot;
        let caps = &snapshot.capabilities;
        Some(V3Context {
            host_instance: snapshot.host_instance.clone(),
            capability_generation: snapshot.capability_generation,
            browse: caps.code_collab_v3_streams_browse == Some(1),
            files: caps.code_collab_v3_streams_files == Some(1),
            diff: caps.code_collab_v3_streams_diff == Some(1),
            diff_list: caps.code_collab_v3_streams_diff_list == Some(1),
        })
    } else {
        V3Context::parse(&meta, encrypted)?
    };
    let owner = if owner_session_id == trimmed_sid {
        fields
    } else {
        lody_mobile_projection::doc_fields_from_meta(
            &rows,
            &session_doc_id(&SessionId(owner_session_id.clone())),
        )
    };
    let roots = paging::project_roots(owner.get("projectRun"), &machine_id);
    let mounts = paging::Mounts::from_run(owner.get("projectRun"), &roots)?;
    Ok(ResolvedFileTarget {
        encrypted,
        roots,
        mounts,
        user_id,
        plain_read,
        v3,
        diff_blobs: caps.get("codeCollabDiffBlobs").and_then(Value::as_u64) == Some(1),
        on_demand: caps
            .get("codeCollabOnDemandQueries")
            .and_then(Value::as_u64)
            == Some(1),
        workspace_id: ws,
        machine_id,
        owner_session_id,
        local_project_id,
    })
}

/// Runs a file/diff read against a freshly resolved target, retrying once when a
/// cursorless plain v3 request receives an authenticated `context_mismatch`
/// (which invalidates the target machine's directory cache).
async fn with_file_target_retry<F, Fut>(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    session_id: &str,
    can_retry_context_mismatch: bool,
    mut run: F,
) -> PortResult<Value>
where
    F: FnMut(ResolvedFileTarget) -> Fut,
    Fut: std::future::Future<Output = PortResult<Value>>,
{
    let mut retried = false;
    loop {
        let target = resolve_file_target(runtime, effective_workspace.clone(), session_id).await?;
        let mismatch = target
            .plain_read
            .as_ref()
            .map(crate::streams_remote_rpc::plain_reads::ReadTarget::context_mismatch_flag);
        match run(target).await {
            Ok(value) => return Ok(value),
            Err(_)
                if can_retry_context_mismatch
                    && !retried
                    && mismatch.as_ref().is_some_and(|flag| {
                        flag.swap(false, std::sync::atomic::Ordering::SeqCst)
                    }) =>
            {
                retried = true;
            }
            Err(err) => return Err(err),
        }
    }
}

async fn forward_file_rpc(
    runtime: &LodyClientRuntime,
    target: &ResolvedFileTarget,
    rpc_method: &str,
    payload: Value,
) -> PortResult<Value> {
    if runtime.is_workspace_e2ee(&target.workspace_id) != target.encrypted {
        return Err(stale());
    }
    if rpc_method.starts_with("code-collab/v3-") && !target.encrypted {
        let Some(target_read) = &target.plain_read else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "permission_denied",
            ));
        };
        return target_read
            .send(runtime, rpc_method, payload, &target.owner_session_id)
            .await;
    }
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
    let prefix = flock_key(&["protocolCapabilities"]);
    let scan = match scan_flock_room_prefix(
        runtime.repo_client(),
        ws,
        loro_repo_client::loro_repo_types::RoomKey::flock(machine_flock_id(
            ws,
            &MachineId(machine_id.to_string()),
        )),
        Some(prefix),
    )
    .await
    {
        Ok(s) => s,
        Err(_) => return 0,
    };
    for (_canon, (key, val)) in scan.rows {
        if let [k0, k1] = key.as_slice()
            && k0.as_str() == Some("protocolCapabilities")
            && k1.as_str() == Some(cap_name)
        {
            return val.as_u64().unwrap_or(0);
        }
        if let [k0] = key.as_slice()
            && k0.as_str() == Some("protocolCapabilities")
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
    let room = format!("machine-{machine_id}");
    if let Ok((_, rows)) = load_meta_docs_cas(runtime, ws, &[&room]).await {
        if is_doc_soft_deleted(&rows, &room) {
            return 0;
        }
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

fn decode_encoded_text(val: &Value) -> PortResult<String> {
    match json_str(val, "encoding") {
        Some("plain") | Some("utf8-plain") => Ok(json_str(val, "text").unwrap_or("").to_string()),
        Some("base64") => {
            let b64 = json_str(val, "data").unwrap_or("");
            let bytes = STANDARD.decode(b64).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("base64 decode error: {err}"),
                )
            })?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
        Some("gzip-base64") | Some("utf8-gzip-base64") => {
            let b64 = json_str(val, "data").unwrap_or("");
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
    match json_str(snapshot, "kind") {
        Some("text") => Ok(DiffSide {
            kind: DiffSideKind::Text,
            text: Some(decode_encoded_text(json_get(snapshot, "text"))?),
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
                    let name = json_str(item, "name")?.to_string();
                    let kind = match json_str(item, "type")? {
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
    with_file_target_retry(
        runtime,
        Some(ws.clone()),
        &p.session_id,
        p.cursor.is_none(),
        |target| {
            let ws = ws.clone();
            let p = p.clone();
            let rel = rel.clone();
            async move {
                if let Some(page) = files::directory(runtime, &target, &p, &rel).await? {
                    return Ok(page);
                }

                let supports_session_dir = meta_protocol_capability(
                    runtime,
                    &ws,
                    &target.machine_id,
                    "sessionDirectoryListing",
                )
                .await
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
                    if json_str(&resp, "status") == Some("ok") {
                        return encode_result(
                            "listDir",
                            DirectoryListing {
                                next_cursor: None,
                                coverage: None,
                                entries: parse_sorted_entries(json_get(&resp, "entries")),
                                truncated: resp
                                    .get("truncated")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                            },
                        );
                    }
                    let code = json_str(&resp, "code").unwrap_or("");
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
                            next_cursor: None,
                            coverage: None,
                            entries: parse_sorted_entries(json_get(&resp, "entries")),
                            truncated: resp
                                .get("truncated")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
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
                if json_str(&resp, "status") == Some("ok") {
                    encode_result(
                        "listDir",
                        DirectoryListing {
                            next_cursor: None,
                            coverage: None,
                            entries: parse_sorted_entries(json_get(&resp, "entries")),
                            truncated: resp
                                .get("truncated")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        },
                    )
                } else {
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        json_str(&resp, "code")
                            .unwrap_or("project_unavailable")
                            .to_string(),
                    ))
                }
            }
        },
    )
    .await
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
    with_file_target_retry(
        runtime,
        effective_workspace,
        &p.session_id,
        true,
        |target| {
            let session_id = p.session_id.clone();
            let validated_path = validated_path.clone();
            async move {
                if let Some(context) = target.v3.as_ref().filter(|ctx| ctx.files) {
                    return files::preview(runtime, &target, &session_id, &validated_path, context)
                        .await;
                }

                let mut rpc_params = target.mounts.request(&validated_path);
                if let Some(obj) = rpc_params.as_object_mut() {
                    obj.insert("v".to_string(), json!(3));
                    obj.insert("sessionId".to_string(), json!(session_id));
                    obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
                    obj.insert("maxBytes".to_string(), json!(READ_FILE_MAX_BYTES));
                }
                let resp = forward_file_rpc(runtime, &target, "file/preview", rpc_params).await?;
                let status = json_str(&resp, "status").unwrap_or("");
                let resp_path = validated_path;

                if status != "ok" {
                    return encode_result(
                        "readFile",
                        FileContent::Error {
                            path: resp_path,
                            code: json_str(&resp, "code").unwrap_or("read_failed").to_string(),
                            message: json_str(&resp, "message").map(ToOwned::to_owned),
                        },
                    );
                }

                let bytes = resp.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0) as usize;
                let kind_str = json_str(&resp, "kind").unwrap_or("text");
                if kind_str == "binary" {
                    return encode_result(
                        "readFile",
                        FileContent::Ok {
                            path: resp_path,
                            kind: FileContentKind::Binary,
                            text: None,
                            base64: resp
                                .get("content")
                                .and_then(|v| v.get("data"))
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            mime_type: json_str(&resp, "mimeType").map(ToOwned::to_owned),
                            bytes,
                        },
                    );
                }
                let text = decode_encoded_text(json_get(&resp, "content"))?;
                encode_result(
                    "readFile",
                    FileContent::Ok {
                        path: resp_path,
                        kind: FileContentKind::Text,
                        text: Some(text),
                        base64: None,
                        mime_type: json_str(&resp, "mimeType").map(ToOwned::to_owned),
                        bytes,
                    },
                )
            }
        },
    )
    .await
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
    with_file_target_retry(
        runtime,
        effective_workspace,
        &p.session_id,
        p.revision.is_none(),
        |target| {
            let p = p.clone();
            let validated_path = validated_path.clone();
            async move {
                if let Some(context) = target.v3.as_ref().filter(|ctx| ctx.files) {
                    return files::chunk(runtime, &target, &p, &validated_path, context).await;
                }
                if p.revision.as_deref().is_some_and(|v| v.starts_with("cc3.")) {
                    return Err(stale());
                }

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

                let mut rpc_params = target.mounts.request(&validated_path);
                if let Some(obj) = rpc_params.as_object_mut() {
                    obj.insert("sessionId".to_string(), json!(p.session_id));
                    obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
                    obj.insert("offset".to_string(), json!(p.offset));
                    if let Some(rev) = p.revision {
                        obj.insert("revision".to_string(), json!(rev));
                    }
                }
                let resp =
                    forward_file_rpc(runtime, &target, "file/download-chunk", rpc_params).await?;
                if json_str(&resp, "status") != Some("ok") {
                    return encode_result(
                        "readFileChunk",
                        FileChunk::Error {
                            path: validated_path,
                            code: json_str(&resp, "code").unwrap_or("read_failed").to_string(),
                        },
                    );
                }
                encode_result(
                    "readFileChunk",
                    FileChunk::Ok {
                        path: validated_path,
                        revision: json_str(&resp, "revision").unwrap_or("").to_string(),
                        size_bytes: resp.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0),
                        offset: resp
                            .get("offset")
                            .and_then(Value::as_u64)
                            .unwrap_or(p.offset),
                        data: json_str(&resp, "data").unwrap_or("").to_string(),
                    },
                )
            }
        },
    )
    .await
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
    with_file_target_retry(
        runtime,
        effective_workspace,
        &p.session_id,
        p.cursor.is_none(),
        |target| {
            let p = p.clone();
            let validated_path = validated_path.clone();
            async move {
                let diff = MobileDiff {
                    runtime,
                    target: &target,
                    session_id: &p.session_id,
                    path: Some(&validated_path),
                    scope: p.scope,
                    turn_id: None,
                    cursor: p.cursor.as_deref(),
                    limit: 1,
                };
                if let Some(page) = diff.page().await? {
                    return Ok(page);
                }

                let mut rpc_params = target.mounts.request(&validated_path);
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
        },
    )
    .await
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
    with_file_target_retry(
        runtime,
        effective_workspace,
        &p.session_id,
        p.cursor.is_none(),
        |target| {
            let p = p.clone();
            let validated_path = validated_path.clone();
            async move {
                let diff = MobileDiff {
                    runtime,
                    target: &target,
                    session_id: &p.session_id,
                    path: Some(&validated_path),
                    scope: None,
                    turn_id: Some(&p.entry_id),
                    cursor: p.cursor.as_deref(),
                    limit: 1,
                };
                if let Some(page) = diff.page().await? {
                    return Ok(page);
                }

                let mut rpc_params = target.mounts.request(&validated_path);
                if let Some(obj) = rpc_params.as_object_mut() {
                    obj.insert("sessionId".to_string(), json!(p.session_id));
                    obj.insert("turnId".to_string(), json!(p.entry_id));
                    obj.insert("ownerSessionId".to_string(), json!(target.owner_session_id));
                }
                let resp =
                    forward_file_rpc(runtime, &target, "code-collab/open-turn-diff", rpc_params)
                        .await?;
                to_diff_result(&resp, DiffBase::Turn, &validated_path)
            }
        },
    )
    .await
}

fn to_diff_result(resp: &Value, base: DiffBase, fallback_path: &str) -> PortResult<Value> {
    let path = fallback_path.to_owned();
    if json_str(resp, "status") != Some("ok") {
        return encode_result(
            "diffResult",
            DiffResult::Unavailable {
                base,
                path,
                reason: json_str(resp, "reason")
                    .unwrap_or("unavailable")
                    .to_string(),
                message: json_str(resp, "message").map(ToOwned::to_owned),
            },
        );
    }
    encode_result(
        "diffResult",
        DiffResult::Ok {
            next_cursor: None,
            coverage: None,
            base,
            path,
            old: decode_diff_side(json_get(resp, "oldSnapshot"))?,
            new: decode_diff_side(json_get(resp, "newSnapshot"))?,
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
    let limit = paging::page_limit(p.limit)?;
    with_file_target_retry(
        runtime,
        effective_workspace,
        &p.session_id,
        p.cursor.is_none(),
        |target| {
            let p = p.clone();
            async move {
                let diff = MobileDiff {
                    runtime,
                    target: &target,
                    session_id: &p.session_id,
                    path: None,
                    scope: p.scope,
                    turn_id: None,
                    cursor: p.cursor.as_deref(),
                    limit,
                };
                if let Some(page) = diff.page().await? {
                    return Ok(page);
                }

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
                if json_str(&resp, "status") != Some("ok") {
                    return encode_result(
                        "workspaceChanges",
                        WorkspaceChanges::Unavailable {
                            reason: json_str(&resp, "reason")
                                .unwrap_or("unavailable")
                                .to_string(),
                            message: json_str(&resp, "message").map(ToOwned::to_owned),
                        },
                    );
                }
                let base = json_str(&resp, "base").unwrap_or("HEAD").to_string();
                let mut files: Vec<WorkspaceChangesFileItem> = json_get(&resp, "entries")
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter(|e| json_str(e, "status") != Some("unavailable"))
                            .filter_map(|e| {
                                let raw = manifest::display_path(e.get("path")?.as_str()?)?;
                                let path = target.mounts.display(&raw);
                                let kind = if json_str(e, "status") == Some("ok") {
                                    if e.get("oldSnapshot")
                                        .and_then(|v| v.get("kind"))
                                        .and_then(Value::as_str)
                                        == Some("missing")
                                    {
                                        Some(WorkspaceChangesFileKind::Added)
                                    } else if e
                                        .get("newSnapshot")
                                        .and_then(|v| v.get("kind"))
                                        .and_then(Value::as_str)
                                        == Some("missing")
                                    {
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
                encode_result(
                    "workspaceChanges",
                    WorkspaceChanges::Ok {
                        base,
                        files,
                        next_cursor: None,
                        coverage: None,
                    },
                )
            }
        },
    )
    .await
}

/// Expands composer references before a user turn is written, as the WebView
/// runtime does (`expandShortcuts` then `expandMentions`): `/shortcut:<slug>`
/// becomes the saved prompt, `@session:<id>` a session link and
/// `@role:<id>[@machine]` an Agent Role reference and `$skill` the skill's path on
/// the session's machine. Code spans keep their text. When the machine cannot list
/// its skills, `$skill` tokens stay as typed rather than blocking the turn.
pub(super) async fn expand_turn_references(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &loro_repo_client::Namespace,
    text: &str,
    machine_id: Option<&str>,
    local_project_id: Option<&str>,
) -> PortResult<String> {
    let tokens = reference_tokens(text);
    if tokens.is_empty() {
        return Ok(text.to_string());
    }
    let unavailable = |code: &str| PortError::new(PortErrorKind::InvalidInput, code.to_string());
    let needs_shortcuts = tokens.iter().any(|t| t.2.starts_with("/shortcut:"));
    let shortcuts = if needs_shortcuts {
        shortcut_entries(runtime, ws)
            .await
            .map_err(|_| unavailable("shortcut_unavailable"))?
    } else {
        Vec::new()
    };
    let (snap, mut role_pull_error) = if tokens.iter().any(|t| t.2.starts_with('@')) {
        let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
        let mut snap = coord.ensure_snapshot(!runtime.read_only_offline()).await?;
        let pull_error = if tokens.iter().any(|t| t.2.starts_with("@role:")) {
            let ws_sync = sync_workspace_flock_rows(runtime, &ws, &ns, &coord, false).await?;
            snap.workspace_rows = ws_sync.rows;
            snap.workspace_synced = ws_sync.synced;
            ws_sync.pull_error
        } else {
            None
        };
        (Some(snap), pull_error)
    } else {
        (None, None)
    };
    let skills = match machine_id.filter(|_| tokens.iter().any(|t| t.2.starts_with('$'))) {
        Some(mid) => match super::require_user_id(runtime, None).await {
            Ok(user) => skill_mentions(runtime, ws, mid, &user, local_project_id)
                .await
                .ok()
                .filter(|(_, incomplete, truncated)| !incomplete && !truncated)
                .map(|(items, _, _)| items)
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        },
        None => Vec::new(),
    };
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (start, end, token) in tokens {
        let replacement = if let Some(name) = token.strip_prefix('$') {
            let Some(skill) = skills.iter().find(|s| s.token == name) else {
                continue;
            };
            if text
                .get(end..)
                .is_some_and(|tail| tail.trim_start().starts_with("[Skill Path]("))
            {
                continue;
            }
            skill_prompt(skill)
        } else if let Some(slug) = token.strip_prefix("/shortcut:") {
            let mut found = shortcuts.iter().filter(|e| json_get(e, "slug") == slug);
            let (Some(entry), None) = (found.next(), found.next()) else {
                return Err(unavailable("shortcut_unavailable"));
            };
            let field = |k: &str| entry[k].as_str().unwrap_or_default();
            let read = read_shortcut(
                ns,
                ws,
                field("id"),
                field("revision"),
                field("bodyDocId"),
                read_mode(runtime),
            )
            .await
            .map_err(|_| unavailable("shortcut_unavailable"))?;
            read.get("shortcut")
                .and_then(|v| v.get("prompt"))
                .unwrap_or(&Value::Null)
                .as_str()
                .filter(|p| !p.trim().is_empty())
                .ok_or_else(|| unavailable("shortcut_unavailable"))?
                .to_string()
        } else if let Some(id) = token.strip_prefix("@session:") {
            let Some(snap) = &snap else { continue };
            let fields = lody_mobile_projection::doc_fields_from_meta(
                &snap.meta_rows,
                &format!("session-{id}"),
            );
            let Some(title) = fields
                .iter()
                .find(|(k, _)| *k == "title")
                .and_then(|(_, v)| v.as_str())
            else {
                continue;
            };
            let label: String = title
                .chars()
                .flat_map(|c| match c {
                    '\\' | ']' => vec!['\\', c],
                    c => vec![c],
                })
                .collect();
            format!("[@{label}](lody://session/{id})")
        } else if let Some(target) = token.strip_prefix("@role:") {
            let (id, machine) = match target.split_once('@') {
                Some((id, m)) => (id, Some(m)),
                None => (target, None),
            };
            let name = match snap.as_ref().and_then(|snap| {
                snap.workspace_rows.iter().find_map(|row| {
                    matches!(row.key.as_slice(), [k0, k1] if k0.as_str() == Some("agentRole") && k1.as_str() == Some(id))
                    .then(|| {
                        row.value
                            .as_ref()?
                            .get("name")?
                            .as_str()
                            .map(ToOwned::to_owned)
                    })
                    .flatten()
                })
            }) {
                Some(name) => name,
                None => {
                    if let Some(err) = role_pull_error.take() {
                        return Err(err);
                    }
                    return Err(unavailable("role_unavailable"));
                }
            };
            match machine {
                Some(m) => {
                    format!("[Agent Role: {name} (agentRoleId: {id}, agentRoleMachineId: {m})]")
                }
                None => format!("[Agent Role: {name} (agentRoleId: {id})]"),
            }
        } else {
            continue;
        };
        if let Some(chunk) = text.get(cursor..start) {
            out.push_str(chunk);
        }
        out.push_str(&replacement);
        cursor = end;
    }
    if let Some(tail) = text.get(cursor..) {
        out.push_str(tail);
    }
    Ok(out)
}

/// `(start, end)` byte ranges of whitespace-delimited references outside code spans.
fn reference_tokens(text: &str) -> Vec<(usize, usize, &str)> {
    let is_reference = |token: &str| {
        let shortcut = token.strip_prefix("/shortcut:").is_some_and(|slug| {
            (1..=40).contains(&slug.len())
                && slug.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
                && slug
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        });
        shortcut
            || is_skill_token(token)
            || ["@session:", "@role:"]
                .iter()
                .any(|p| token.strip_prefix(p).is_some_and(|rest| !rest.is_empty()))
    };
    let mut ranges = Vec::new();
    let mut in_code = false;
    let mut start: Option<usize> = None;
    for (i, c) in text.char_indices() {
        if c == '`' {
            in_code = !in_code;
            start = None;
        } else if c.is_whitespace() {
            if let Some(s) = start.take() {
                ranges.push((s, i));
            }
        } else if start.is_none() && !in_code {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        ranges.push((s, text.len()));
    }
    ranges
        .into_iter()
        .filter_map(|(s, e)| text.get(s..e).map(|tok| (s, e, tok)))
        .filter(|(_, _, token)| is_reference(token))
        .collect()
}

/// One skill as the composer inserts it: `$token` and the `SKILL.md` it names.
pub(super) struct SkillMention {
    pub(super) path: String,
    pub(super) name: String,
    pub(super) subtitle: String,
    pub(super) token: String,
}

/// The machine's skills, project scope first (`mentionCatalog` skill category in
/// `runtime/mentions.ts`). Returns `(items, incomplete, truncated)`.
pub(super) async fn skill_mentions(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    user_id: &str,
    local_project_id: Option<&str>,
) -> PortResult<(Vec<SkillMention>, bool, bool)> {
    let request = |mut req: Value| {
        if let Some(obj) = req.as_object_mut() {
            obj.insert("requestedByUserId".to_owned(), json!(user_id));
        }
        super::project_control(runtime, ws, machine_id, req)
    };
    let global = request(json!({ "type": "local-project/list-global-skills" })).await;
    let project = match local_project_id {
        Some(pid) => Some(
            request(
                json!({ "type": "local-project/list-skills", "localProjectId": pid,
                "skillDirs": [] }),
            )
            .await,
        ),
        None => None,
    };
    let asked = 1 + usize::from(project.is_some());
    let good: Vec<Value> = std::iter::once(global)
        .chain(project)
        .filter_map(Result::ok)
        .collect();
    if good.is_empty() {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "skills_unavailable",
        ));
    }
    let mut incomplete = good.len() != asked;
    let mut truncated = false;
    let mut groups: Vec<&Value> = Vec::new();
    for reply in &good {
        truncated |= json_get(reply, "truncated") == true;
        groups.extend(json_get(reply, "groups").as_array().into_iter().flatten());
    }
    let rank = |g: &Value| match json_str(g, "scope") {
        Some("project") => 0,
        Some("global") => 1,
        Some("system") => 2,
        _ => 3,
    };
    groups.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| text_of(json_get(a, "dir")).cmp(text_of(json_get(b, "dir"))))
    });
    let mut items: Vec<SkillMention> = Vec::new();
    for group in groups {
        truncated |= group
            .get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        incomplete |= !group.get("error").is_none_or(Value::is_null);
        for skill in group
            .get("skills")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let path = if json_get(group, "scope") == "project" {
                text_of(json_get(skill, "relativePath"))
            } else {
                json_get(skill, "absolutePath")
                    .as_str()
                    .unwrap_or_else(|| text_of(json_get(skill, "relativePath")))
            };
            let name = text_of(json_get(skill, "name"));
            if path.is_empty() || name.is_empty() || !path.to_lowercase().ends_with("/skill.md") {
                incomplete = true;
                continue;
            }
            let trimmed = name.trim();
            let token = if trimmed.is_empty() || trimmed.contains(char::is_whitespace) {
                let dir = path
                    .get(..path.len().saturating_sub("/SKILL.md".len()))
                    .unwrap_or(path);
                dir.rsplit('/')
                    .find(|s| !s.is_empty())
                    .unwrap_or_default()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join("-")
            } else {
                trimmed.to_string()
            };
            if token.is_empty() || items.iter().any(|i| i.token == token) {
                continue;
            }
            let subtitle = json_get(skill, "description")
                .as_str()
                .filter(|d| !d.is_empty())
                .unwrap_or_else(|| text_of(json_get(group, "dir")));
            items.push(SkillMention {
                path: path.to_string(),
                name: name.to_string(),
                subtitle: subtitle.to_string(),
                token,
            });
        }
    }
    Ok((items, incomplete, truncated))
}

fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// `$name` composer token: whitespace-delimited, no `$` or `@` after the sign, and at
/// least one letter, so prose like `costs $100` stays prose.
fn is_skill_token(token: &str) -> bool {
    token.strip_prefix('$').is_some_and(|rest| {
        !rest.is_empty() && !rest.contains(['$', '@']) && rest.chars().any(char::is_alphabetic)
    })
}

/// `mentionPrompt` for a skill.
fn skill_prompt(item: &SkillMention) -> String {
    let destination = item.path.replace('\\', "\\\\").replace(')', "\\)");
    format!("use /{} [Skill Path]({destination})", item.token)
}

pub(super) struct WorkspaceFlockSync {
    pub(super) rows: Vec<FlockRow>,
    pub(super) synced: bool,
    pub(super) pull_error: Option<PortError>,
}

/// Pulls `{ws}:wf:workspace` when online (outside `publish_gate`), then rescans local SQLite
/// into the catalog coordinator so MCP defaults and Roles never rely on a stale snapshot cache.
///
/// When `strict` is `false` and the initial catalog pull has already completed, transient
/// `Unavailable` / `Timeout` pull failures fall back to local rows while returning `pull_error`
/// so callers fail closed only for ids/Roles missing locally. `Forbidden` and E2EE custody errors
/// always fail closed immediately.
pub(super) async fn sync_workspace_flock_rows(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    coord: &Arc<WorkspaceCatalogCoordinator>,
    strict: bool,
) -> PortResult<WorkspaceFlockSync> {
    let mut pull_error = None;
    if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
        let wf_id = workspace_flock_id(ws);
        let encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        if let Err(err) = super::roost_ops::pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            &SessionId("workspace-flock".to_string()),
            RoomKey::flock(wf_id),
            encrypted,
            super::roost_ops::ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "workspace_flock_sync_timeout",
        )
        .await
        {
            if !strict
                && coord.has_remote_pulled()
                && matches!(
                    err.kind,
                    PortErrorKind::Unavailable | PortErrorKind::Timeout
                )
            {
                pull_error = Some(err);
            } else {
                return Err(err);
            }
        }
    }
    let (rows, synced) = coord.refresh_workspace_rows_local().await?;
    Ok(WorkspaceFlockSync {
        rows,
        synced,
        pull_error,
    })
}

/// `sessionMcpSelection` in `runtime/mcp.ts`: an explicit list wins; otherwise the
/// session's previous selection, the project's default, then servers enabled by
/// default. A session that already ran a user turn without a selection keeps none (`REQ-CONS-01`).
pub(crate) async fn session_mcp_selection(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    session_meta: &std::collections::BTreeMap<String, Value>,
    mq: &[Value],
    latest_user_turn: Option<&Value>,
    explicit: Option<Vec<String>>,
) -> PortResult<Option<Vec<String>>> {
    let persisted: Option<Vec<String>> = match explicit {
        Some(ids) => {
            if ids.is_empty() {
                return Ok(Some(Vec::new()));
            }
            Some(ids)
        }
        None => {
            let from_session = mq
                .iter()
                .rev()
                .map(|item| {
                    item.get("acpSessionConfig")
                        .and_then(|v| v.get("mcpServerIds"))
                        .unwrap_or(&Value::Null)
                })
                .chain(latest_user_turn.into_iter().map(|entry| {
                    entry
                        .get("inputConfig")
                        .and_then(|v| v.get("mcpServerIds"))
                        .unwrap_or(&Value::Null)
                }))
                .find_map(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect::<Vec<_>>()
                });
            match from_session {
                Some(ids) if ids.is_empty() => return Ok(Some(Vec::new())),
                Some(ids) => Some(ids),
                None if latest_user_turn.is_some() || !mq.is_empty() => {
                    return Ok(Some(Vec::new()));
                }
                None => None,
            }
        }
    };
    let (ws, ns, coord) = resolve_s1_ctx(runtime, Some(ws.clone())).await?;
    let mut ws_sync = sync_workspace_flock_rows(runtime, &ws, &ns, &coord, false).await?;
    let catalog = lody_mobile_projection::build_mcp_catalog(&ws_sync.rows, ws_sync.synced);
    let project = session_meta.get("project").cloned().unwrap_or(Value::Null);
    let project_key = match json_str(&project, "kind") {
        Some("github") => Some(format!(
            "github:{}",
            text_of(json_get(&project, "repoFullName"))
                .trim()
                .to_lowercase()
        ))
        .filter(|k| k.len() > "github:".len()),
        Some("local") => {
            let machine = meta_str(session_meta, "machineId")
                .unwrap_or_default()
                .trim();
            let local = text_of(json_get(&project, "localProjectId")).trim();
            (!machine.is_empty() && !local.is_empty()).then(|| format!("{machine}:local:{local}"))
        }
        _ => None,
    };
    let selected: Vec<String> = match (persisted, &project_key) {
        (Some(ids), _) => ids,
        (None, Some(key)) if catalog.project_defaults.contains_key(key) => catalog
            .project_defaults
            .get(key)
            .cloned()
            .unwrap_or_default(),
        _ => catalog
            .servers
            .iter()
            .filter(|s| s.enabled_by_default)
            .map(|s| s.id.clone())
            .collect(),
    };
    let mut ids: Vec<String> = Vec::new();
    for id in selected {
        let Some(server) = catalog.servers.iter().find(|s| s.id == id) else {
            if let Some(err) = ws_sync.pull_error.take() {
                return Err(err);
            }
            continue;
        };
        if server.connection_summary.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "mcp_connection_missing",
            ));
        }
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    Ok(Some(ids))
}
