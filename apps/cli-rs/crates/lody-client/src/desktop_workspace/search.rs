//! Conversation search over the Sessions this account may read.

use super::access::SessionAccess;
use super::docs::is_native_session_doc_id;
use super::{DesktopWindow, params, unsupported};
use crate::error::map_client_err;
use crate::rooms::SESSION_DOC_PREFIX;
use crate::util::random_uuid_v4;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    FiniteF64, RepoError, RoomKind, TextIndexDefinition, TextIndexEntryRule, TextIndexFieldRule,
    TextIndexGroup, TextIndexGroupBy, TextIndexHit, TextIndexOrder, TextIndexRoomsRule,
    TextIndexSnippetSpec, TextIndexStatus, TextIndexTagRule, TextIndexTimeFormat,
    TextIndexTimeRule, TextIndexWhereClause,
};
use loro_repo_client::{ClientError, Namespace, ReadMode, TextIndexQueryOpts};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) const CONVERSATION_SEARCH_INDEX_NAME: &str = "conversation-search";

const SETTING_FILE: &str = "conversation-search-setting.json";
const PENDING_DROPS_DIR: &str = "pending-text-index-drops";
const INDEXED_WORKSPACES_DIR: &str = "text-index-workspaces";
const MAX_ID_LEN: usize = 512;
const MAX_QUERY_LEN: usize = 1000;
const MAX_QUERY_ID_LEN: usize = 128;
const MAX_CURSOR_LEN: usize = 2048;
const MAX_LIMIT: u32 = 100;
const DEFAULT_LIMIT: u32 = 30;
const MAX_SNIPPETS_PER_SESSION: u32 = 10;
const DEFAULT_SNIPPETS_PER_SESSION: u32 = 2;
const SNIPPET_MAX_CHARS: u32 = 160;

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "searchConversations" => search_conversations(window, params(payload)?).await,
        "cancelConversationSearch" => cancel_conversation_search(window, params(payload)?).await,
        "conversationSearchStatus" => conversation_search_status(window, params(payload)?).await,
        "getConversationSearchEnabled" => get_conversation_search_enabled(window),
        "setConversationSearchEnabled" => {
            set_conversation_search_enabled(window, params(payload)?).await
        }
        _ => Err(unsupported(action)),
    }
}

/// Exact match with `CONVERSATION_SEARCH_INDEX_DEFINITION` in
/// `packages/shared/src/node/native-conversation-search.ts`.
pub(super) fn conversation_search_index_definition() -> TextIndexDefinition {
    TextIndexDefinition {
        index: CONVERSATION_SEARCH_INDEX_NAME.to_owned(),
        version: 1,
        tokenizer: "lody_v1".to_owned(),
        boost: None,
        rooms: TextIndexRoomsRule {
            kind: RoomKind::LoroDoc,
            id_prefix: Some(SESSION_DOC_PREFIX.to_owned()),
        },
        entries: vec![TextIndexEntryRule {
            list: vec!["history".to_owned()],
            key: Some(vec!["id".to_owned()]),
            time: Some(TextIndexTimeRule {
                path: vec!["timestamp".to_owned()],
                format: TextIndexTimeFormat::Iso8601,
            }),
            fields: vec![
                TextIndexFieldRule {
                    path: vec!["items".into(), "*".into(), "text".into()],
                    r#where: vec![
                        TextIndexWhereClause {
                            path: vec!["role".into()],
                            values: vec!["user".into()],
                        },
                        TextIndexWhereClause {
                            path: vec!["items".into(), "*".into(), "type".into()],
                            values: vec!["text".into()],
                        },
                    ],
                    tag: Some(TextIndexTagRule::Static("user".into())),
                },
                TextIndexFieldRule {
                    path: vec!["items".into(), "*".into(), "text".into()],
                    r#where: vec![
                        TextIndexWhereClause {
                            path: vec!["role".into()],
                            values: vec!["assistant".into()],
                        },
                        TextIndexWhereClause {
                            path: vec!["items".into(), "*".into(), "type".into()],
                            values: vec!["text".into()],
                        },
                    ],
                    tag: Some(TextIndexTagRule::Static("assistant".into())),
                },
                TextIndexFieldRule {
                    path: vec!["items".into(), "*".into(), "markdown".into()],
                    r#where: vec![TextIndexWhereClause {
                        path: vec!["items".into(), "*".into(), "type".into()],
                        values: vec!["proposed_plan".into()],
                    }],
                    tag: Some(TextIndexTagRule::Static("plan".into())),
                },
                TextIndexFieldRule {
                    path: vec![
                        "items".into(),
                        "*".into(),
                        "entries".into(),
                        "*".into(),
                        "content".into(),
                    ],
                    r#where: vec![TextIndexWhereClause {
                        path: vec!["items".into(), "*".into(), "type".into()],
                        values: vec!["plan".into()],
                    }],
                    tag: Some(TextIndexTagRule::Static("plan".into())),
                },
                TextIndexFieldRule {
                    path: vec!["plan".into(), "*".into(), "content".into()],
                    r#where: Vec::new(),
                    tag: Some(TextIndexTagRule::Static("plan".into())),
                },
            ],
            tag_weights: BTreeMap::from([
                ("user".into(), FiniteF64(2.0)),
                ("plan".into(), FiniteF64(1.4)),
                ("assistant".into(), FiniteF64(1.0)),
            ]),
            max_field_bytes: None,
        }],
    }
}

// ---------------------------------------------------------------------------
// Request and response shapes
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchConversationsParams {
    workspace_id: String,
    query: String,
    query_id: Option<String>,
    order: Option<SearchOrderInput>,
    typing: Option<bool>,
    limit: Option<u32>,
    cursor: Option<String>,
    snippets_per_session: Option<u32>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchOrderInput {
    Recent,
    Relevant,
}

impl From<SearchOrderInput> for TextIndexOrder {
    fn from(value: SearchOrderInput) -> Self {
        match value {
            SearchOrderInput::Recent => Self::Recent,
            SearchOrderInput::Relevant => Self::Relevant,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelSearchParams {
    workspace_id: String,
    query_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchStatusParams {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetEnabledParams {
    enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireSnippet {
    text: String,
    highlights: Vec<[u32; 2]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireHit {
    message_id: String,
    source: &'static str,
    time: u64,
    score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    snippet: Option<WireSnippet>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireGroup {
    session_id: String,
    latest_hit_time: u64,
    hit_count: u64,
    hit_count_capped: bool,
    hits: Vec<WireHit>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireStatus {
    enabled: bool,
    indexed_sessions: u64,
    total_local_sessions: u64,
    total_readable_sessions: u64,
    unsynced_sessions: u64,
    pending_sessions: u64,
    covered_since: Option<u64>,
    building: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireSearchResult {
    groups: Vec<WireGroup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    status: WireStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancelled: Option<bool>,
}

// ---------------------------------------------------------------------------
// Stored setting & drop marker files (matching TS native-conversation-search.ts)
// ---------------------------------------------------------------------------

fn native_repo_data_dir(window: &DesktopWindow) -> Option<PathBuf> {
    window
        .runtime()
        .base_data_dir()
        .map(|base| base.join("native-repo").join("v1"))
}

fn setting_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SETTING_FILE)
}

fn pending_drop_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(PENDING_DROPS_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn indexed_workspace_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(INDEXED_WORKSPACES_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn read_enabled_from_dir(data_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(setting_path(data_dir)) else {
        return true;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return true;
    };
    parsed
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn atomic_write_json(file: &Path, payload: &Value) -> PortResult<()> {
    let parent = file
        .parent()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "setting path has no parent dir"))?;
    std::fs::create_dir_all(parent).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("create search dir: {err}"),
            err,
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        drop(std::fs::set_permissions(
            parent,
            std::fs::Permissions::from_mode(0o700),
        ));
    }

    let suffix = random_uuid_v4()?;
    let temp = file.with_extension(format!("{}.{suffix}.tmp", std::process::id()));
    let bytes = serde_json::to_vec(payload)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;

    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        #[cfg(unix)]
        let mut handle = {
            use std::os::unix::fs::OpenOptionsExt as _;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?
        };
        #[cfg(not(unix))]
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        handle.write_all(&bytes)?;
        handle.sync_all()?;
        drop(handle);
        std::fs::rename(&temp, file)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        drop(std::fs::remove_file(&temp));
        return Err(PortError::from_source(
            PortErrorKind::Internal,
            format!("write search file: {err}"),
            err,
        ));
    }
    Ok(())
}

fn remove_file_if_present(file: &Path) {
    drop(std::fs::remove_file(file));
}

fn list_tracked_workspaces(data_dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(data_dir.join(INDEXED_WORKSPACES_DIR)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(hex_part) = name_str.strip_suffix(".json") else {
            continue;
        };
        if let Ok(bytes) = hex::decode(hex_part)
            && let Ok(ws) = String::from_utf8(bytes)
            && !ws.is_empty()
        {
            out.push(ws);
        }
    }
    out
}

async fn execute_drop(
    ns: &Namespace,
    data_dir: Option<&Path>,
    workspace_id: &str,
) -> PortResult<()> {
    match ns
        .text_index(CONVERSATION_SEARCH_INDEX_NAME)
        .drop_index()
        .await
    {
        Ok(()) => {}
        Err(ClientError::Rpc(RepoError::RoomNotFound(_))) => {}
        Err(err) => return Err(map_client_err(err)),
    }
    if let Some(dir) = data_dir {
        remove_file_if_present(&indexed_workspace_path(dir, workspace_id));
        remove_file_if_present(&pending_drop_path(dir, workspace_id));
    }
    Ok(())
}

async fn ensure_index(
    ns: &Namespace,
    data_dir: Option<&Path>,
    workspace_id: &str,
) -> PortResult<()> {
    if let Some(dir) = data_dir {
        if pending_drop_path(dir, workspace_id).exists() {
            execute_drop(ns, Some(dir), workspace_id).await?;
        }
        atomic_write_json(
            &indexed_workspace_path(dir, workspace_id),
            &json!({ "workspaceId": workspace_id }),
        )?;
    }
    ns.text_index(CONVERSATION_SEARCH_INDEX_NAME)
        .define(conversation_search_index_definition())
        .await
        .map_err(map_client_err)
}

// ---------------------------------------------------------------------------
// Projection helpers
// ---------------------------------------------------------------------------

fn to_source(tag: Option<&str>) -> &'static str {
    match tag {
        Some("user") => "user",
        Some("plan") => "plan",
        _ => "assistant",
    }
}

fn project_hit(hit: TextIndexHit) -> WireHit {
    WireHit {
        message_id: hit.entry_key,
        source: to_source(hit.tag.as_deref()),
        time: hit.time,
        score: hit.score.get(),
        snippet: hit.snippet.map(|s| WireSnippet {
            text: s.text,
            highlights: s.highlights,
        }),
    }
}

fn project_groups(
    groups: Vec<TextIndexGroup>,
    allowed_session_ids: &HashSet<String>,
) -> Vec<WireGroup> {
    let mut out = Vec::new();
    for group in groups {
        if group.room.kind != RoomKind::LoroDoc || !is_native_session_doc_id(&group.room.id) {
            continue;
        }
        let session_id = &group.room.id[SESSION_DOC_PREFIX.len()..];
        if !allowed_session_ids.contains(session_id) {
            continue;
        }
        out.push(WireGroup {
            session_id: session_id.to_owned(),
            latest_hit_time: group.latest_hit_time,
            hit_count: group.hit_count,
            hit_count_capped: group.hit_count_capped,
            hits: group.hits.into_iter().map(project_hit).collect(),
        });
    }
    out
}

fn project_status(
    raw: Option<TextIndexStatus>,
    enabled: bool,
    total_readable_sessions: usize,
) -> WireStatus {
    let total_readable = total_readable_sessions as u64;
    let Some(raw) = raw.filter(|_| enabled) else {
        return WireStatus {
            enabled,
            indexed_sessions: 0,
            total_local_sessions: 0,
            total_readable_sessions: total_readable,
            unsynced_sessions: total_readable,
            pending_sessions: 0,
            covered_since: None,
            building: false,
        };
    };
    let total_local = raw.total_rooms.min(total_readable);
    let indexed = raw.indexed_rooms.min(total_local);
    let unsynced = total_readable.saturating_sub(total_local);
    WireStatus {
        enabled: true,
        indexed_sessions: indexed,
        total_local_sessions: total_local,
        total_readable_sessions: total_readable,
        unsynced_sessions: unsynced,
        pending_sessions: raw.pending_rooms,
        covered_since: raw.covered_since,
        building: raw.building,
    }
}

/// Returns the readable legacy-format (non-Roost, non-deleted) Session IDs for `ws`.
async fn readable_legacy_session_ids(
    window: &DesktopWindow,
    ns: &Namespace,
    ws: &WorkspaceId,
) -> PortResult<HashSet<String>> {
    if let Some(allowed) = window.readable_legacy_session_ids_for_search(ws).await? {
        return Ok(allowed);
    }
    let mut allowed = window.readable_session_ids(ws).await?;
    if allowed.is_empty() {
        return Ok(allowed);
    }
    if let Ok(meta) = ns.meta().read(ReadMode::LocalOnly).await {
        allowed.retain(|sid| {
            let doc_id = format!("{SESSION_DOC_PREFIX}{sid}");
            match meta.docs.get(&doc_id) {
                Some(row) if row.deleted => false,
                Some(row) => {
                    row.meta.get("historyBackend").and_then(|v| {
                        serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(
                            v.clone(),
                        ))
                        .ok()
                        .and_then(|j| j.as_str().map(str::to_owned))
                    }) != Some("roost".to_owned())
                }
                None => true,
            }
        });
    }
    Ok(allowed)
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn validate_workspace_id(id: &str) -> PortResult<WorkspaceId> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(invalid_input("workspaceId must be between 1 and 512 bytes"));
    }
    Ok(WorkspaceId(id.to_owned()))
}

// ---------------------------------------------------------------------------
// Method implementations
// ---------------------------------------------------------------------------

async fn search_conversations(
    window: &Arc<DesktopWindow>,
    input: SearchConversationsParams,
) -> PortResult<Value> {
    let ws = validate_workspace_id(&input.workspace_id)?;
    if input.query.len() > MAX_QUERY_LEN {
        return Err(invalid_input("query exceeds maximum length"));
    }
    if let Some(ref qid) = input.query_id
        && (qid.is_empty() || qid.len() > MAX_QUERY_ID_LEN)
    {
        return Err(invalid_input("invalid queryId"));
    }
    if let Some(limit) = input.limit
        && (limit == 0 || limit > MAX_LIMIT)
    {
        return Err(invalid_input("limit must be between 1 and 100"));
    }
    if let Some(ref cursor) = input.cursor
        && cursor.len() > MAX_CURSOR_LEN
    {
        return Err(invalid_input("cursor exceeds maximum length"));
    }
    if let Some(per_session) = input.snippets_per_session
        && (per_session == 0 || per_session > MAX_SNIPPETS_PER_SESSION)
    {
        return Err(invalid_input("snippetsPerSession must be between 1 and 10"));
    }

    window.require_attached(&ws)?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let allowed = readable_legacy_session_ids(window, &ns, &ws).await?;
    let total_readable = allowed.len();
    let data_dir = native_repo_data_dir(window);
    let enabled = data_dir.as_deref().is_none_or(read_enabled_from_dir);
    if !enabled {
        let res = WireSearchResult {
            groups: Vec::new(),
            next_cursor: None,
            status: project_status(None, false, total_readable),
            cancelled: None,
        };
        return serde_json::to_value(res)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }

    ensure_index(&ns, data_dir.as_deref(), &ws.0).await?;
    let trimmed = input.query.trim();
    if trimmed.is_empty() || allowed.is_empty() {
        let raw = ns
            .text_index(CONVERSATION_SEARCH_INDEX_NAME)
            .status()
            .await
            .map_err(map_client_err)?;
        let res = WireSearchResult {
            groups: Vec::new(),
            next_cursor: None,
            status: project_status(Some(raw), true, total_readable),
            cancelled: None,
        };
        return serde_json::to_value(res)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }

    let mut rooms: Vec<String> = allowed
        .iter()
        .map(|sid| format!("{SESSION_DOC_PREFIX}{sid}"))
        .collect();
    rooms.sort();

    let opts = TextIndexQueryOpts {
        query_id: input.query_id,
        typing: input.typing.unwrap_or(false),
        rooms: Some(rooms),
        tags: None,
        order: input
            .order
            .map(Into::into)
            .unwrap_or(TextIndexOrder::Recent),
        group_by: TextIndexGroupBy::Room,
        limit: Some(input.limit.unwrap_or(DEFAULT_LIMIT)),
        cursor: input.cursor,
        snippet: Some(TextIndexSnippetSpec {
            max_chars: Some(SNIPPET_MAX_CHARS),
            per_group: Some(
                input
                    .snippets_per_session
                    .unwrap_or(DEFAULT_SNIPPETS_PER_SESSION),
            ),
        }),
        count_budget: None,
    };

    let query_res = match ns
        .text_index(CONVERSATION_SEARCH_INDEX_NAME)
        .query(trimmed, opts)
        .await
    {
        Ok(res) => res,
        Err(ClientError::Rpc(RepoError::Cancelled(_))) => {
            let raw = ns
                .text_index(CONVERSATION_SEARCH_INDEX_NAME)
                .status()
                .await
                .map_err(map_client_err)?;
            let res = WireSearchResult {
                groups: Vec::new(),
                next_cursor: None,
                status: project_status(Some(raw), true, total_readable),
                cancelled: Some(true),
            };
            return serde_json::to_value(res).map_err(|err| {
                PortError::from_source(PortErrorKind::Internal, err.to_string(), err)
            });
        }
        Err(err) => return Err(map_client_err(err)),
    };

    let candidates = project_groups(query_res.groups, &allowed);
    let mut verified_groups = Vec::with_capacity(candidates.len());
    for group in candidates {
        let doc_id = format!("{SESSION_DOC_PREFIX}{}", group.session_id);
        if window
            .authorize_session(&ws, &doc_id, SessionAccess::Read)
            .await
            .is_ok()
        {
            verified_groups.push(group);
        }
    }

    let res = WireSearchResult {
        groups: verified_groups,
        next_cursor: query_res.next_cursor,
        status: project_status(Some(query_res.status), true, total_readable),
        cancelled: None,
    };
    serde_json::to_value(res)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))
}

async fn cancel_conversation_search(
    window: &Arc<DesktopWindow>,
    input: CancelSearchParams,
) -> PortResult<Value> {
    let ws = validate_workspace_id(&input.workspace_id)?;
    if input.query_id.is_empty() || input.query_id.len() > MAX_QUERY_ID_LEN {
        return Err(invalid_input("invalid queryId"));
    }
    window.require_attached(&ws)?;
    let ns = window.runtime().open_namespace(&ws).await?;
    drop(
        ns.text_index(CONVERSATION_SEARCH_INDEX_NAME)
            .cancel(&input.query_id)
            .await,
    );
    Ok(Value::Null)
}

async fn conversation_search_status(
    window: &Arc<DesktopWindow>,
    input: SearchStatusParams,
) -> PortResult<Value> {
    let ws = validate_workspace_id(&input.workspace_id)?;
    window.require_attached(&ws)?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let allowed = readable_legacy_session_ids(window, &ns, &ws).await?;
    let data_dir = native_repo_data_dir(window);
    let enabled = data_dir.as_deref().is_none_or(read_enabled_from_dir);
    if !enabled {
        return serde_json::to_value(project_status(None, false, allowed.len()))
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }
    ensure_index(&ns, data_dir.as_deref(), &ws.0).await?;
    let raw = ns
        .text_index(CONVERSATION_SEARCH_INDEX_NAME)
        .status()
        .await
        .map_err(map_client_err)?;
    serde_json::to_value(project_status(Some(raw), true, allowed.len()))
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))
}

fn get_conversation_search_enabled(window: &DesktopWindow) -> PortResult<Value> {
    let enabled = native_repo_data_dir(window)
        .as_deref()
        .is_none_or(read_enabled_from_dir);
    Ok(json!({ "enabled": enabled }))
}

async fn set_conversation_search_enabled(
    window: &Arc<DesktopWindow>,
    input: SetEnabledParams,
) -> PortResult<Value> {
    let data_dir = native_repo_data_dir(window).ok_or_else(|| {
        PortError::new(PortErrorKind::Unavailable, "lody client runtime is stopped")
    })?;
    atomic_write_json(
        &setting_path(&data_dir),
        &json!({ "enabled": input.enabled }),
    )?;

    if !input.enabled {
        let mut ws_ids: BTreeSet<String> = list_tracked_workspaces(&data_dir).into_iter().collect();
        for attached in window.runtime().attached_workspaces() {
            ws_ids.insert(attached.0);
        }
        for ws_id in &ws_ids {
            drop(atomic_write_json(
                &pending_drop_path(&data_dir, ws_id),
                &json!({
                    "workspaceId": ws_id,
                    "index": CONVERSATION_SEARCH_INDEX_NAME,
                }),
            ));
        }
        for ws_id in ws_ids {
            let ws = WorkspaceId(ws_id.clone());
            if !window.runtime().is_workspace_connected(&ws) {
                continue;
            }
            if let Ok(ns) = window.runtime().open_namespace(&ws).await {
                drop(execute_drop(&ns, Some(&data_dir), &ws_id).await);
            }
        }
    }

    Ok(json!({ "enabled": input.enabled }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_workspace::test_support::{TestAccess, TestHarness};

    #[tokio::test]
    async fn search_never_returns_unreadable_sessions_and_rechecks_each_hit() {
        let harness = TestHarness::new().await;
        // Seed two sessions containing the same search term "needle".
        harness.seed_searchable_message("allowed-1", "m1", "user", "find the needle here", 1_000);
        harness.seed_searchable_message("secret-2", "m2", "user", "secret needle payload", 2_000);

        // Account may read only `allowed-1`, never `secret-2`.
        let access = Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::from(["allowed-1".to_owned()]),
            true,
        ));
        let window = harness.window_with_access(Arc::clone(&access));

        let res = window
            .execute(
                "searchConversations",
                json!({
                    "workspaceId": harness.ws_id(),
                    "query": "needle",
                }),
            )
            .await
            .expect("searchConversations");

        let groups = res["groups"].as_array().expect("groups array");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["sessionId"], "allowed-1");
        assert_eq!(groups[0]["hits"][0]["messageId"], "m1");
        assert_eq!(groups[0]["hits"][0]["source"], "user");
        assert_eq!(res["status"]["enabled"], true);
        assert_eq!(res["status"]["totalReadableSessions"], 1);

        // Even if the engine were to leak an unauthorized room, post-query re-verification drops it.
        access.revoke_read_on_recheck("allowed-1");
        let res_after_revoke = window
            .execute(
                "searchConversations",
                json!({
                    "workspaceId": harness.ws_id(),
                    "query": "needle",
                }),
            )
            .await
            .expect("searchConversations after revoke");
        assert_eq!(
            res_after_revoke["groups"]
                .as_array()
                .expect("groups array")
                .len(),
            0
        );
    }

    #[tokio::test]
    async fn search_setting_persists_in_same_json_file_as_ts() {
        let harness = TestHarness::new().await;
        let window = harness.window_with_access(Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::new(),
            true,
        )));

        // Default is enabled when file does not exist.
        let initial = window
            .execute("getConversationSearchEnabled", json!({}))
            .await
            .expect("get enabled default");
        assert_eq!(initial, json!({ "enabled": true }));

        // Disable writes `<base_data_dir>/native-repo/v1/conversation-search-setting.json`.
        let disabled = window
            .execute("setConversationSearchEnabled", json!({ "enabled": false }))
            .await
            .expect("set disabled");
        assert_eq!(disabled, json!({ "enabled": false }));

        let file = harness
            .base_data_dir()
            .join("native-repo")
            .join("v1")
            .join("conversation-search-setting.json");
        let raw = std::fs::read_to_string(&file).expect("setting file must exist");
        let parsed: Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(parsed, json!({ "enabled": false }));

        let reread = window
            .execute("getConversationSearchEnabled", json!({}))
            .await
            .expect("reread disabled");
        assert_eq!(reread, json!({ "enabled": false }));
    }
}
