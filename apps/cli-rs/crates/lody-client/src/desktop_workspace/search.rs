//! Conversation search over the Sessions this account may read.

use super::access::{SessionAccess, SplitSearchSessions, WorkspaceAccessMode};
use super::docs::is_native_session_doc_id;
use super::roost_search_index::{
    self, RoostSearchCancelRegistry, RoostSearchGroup, RoostSearchOrder, RoostSearchStatus,
    RoostSessionSearchState,
};
use super::search_cache::{
    self, CacheStamp, CachedSearchSessions, SearchModeKey, build_cached_sessions,
    clear_all_searchable_sessions_caches, clear_searchable_sessions_cache,
};
use super::{DesktopWindow, params, unsupported};
use crate::error::map_client_err;
use crate::rooms::SESSION_DOC_PREFIX;
use crate::util::random_uuid_v4;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    FiniteF64, RepoError, RoomKind, TextIndexDefinition, TextIndexEntryRule, TextIndexFieldRule,
    TextIndexGroup, TextIndexGroupBy, TextIndexHit, TextIndexOrder, TextIndexRoomsRule,
    TextIndexSnippetSpec, TextIndexStatus, TextIndexTagRule, TextIndexTimeFormat,
    TextIndexTimeRule, TextIndexWhereClause,
};
use loro_repo_client::{ClientError, Namespace, ReadMode, TextIndexQueryOpts};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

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
const MAX_SESSION_SEARCH_MATCHES: usize = 2_000;
const MAX_CONCURRENT_HIT_AUTH: usize = 16;

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "searchConversations" => search_conversations(window, params(payload)?).await,
        "searchSessionMessages" => search_session_messages(window, params(payload)?).await,
        "cancelConversationSearch" => cancel_conversation_search(window, params(payload)?).await,
        "conversationSearchStatus" => conversation_search_status(window, params(payload)?).await,
        "getConversationSearchEnabled" => get_conversation_search_enabled(window),
        "setConversationSearchEnabled" => {
            set_conversation_search_enabled(window, params(payload)?).await
        }
        "dropConversationSearch" => drop_conversation_search(window, params(payload)?).await,
        "dropAllConversationSearch" => drop_all_conversation_search(window).await,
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
struct SearchSessionMessagesParams {
    workspace_id: String,
    session_id: String,
    query: String,
}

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
struct DropWorkspaceParams {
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

pub(crate) fn pending_text_index_drop_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(PENDING_DROPS_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn pending_drop_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    pending_text_index_drop_path(data_dir, workspace_id)
}

pub(crate) fn persist_pending_text_index_drop(data_dir: &Path, workspace_id: &str) {
    drop(atomic_write_json(
        &pending_text_index_drop_path(data_dir, workspace_id),
        &json!({
            "workspaceId": workspace_id,
            "index": CONVERSATION_SEARCH_INDEX_NAME,
        }),
    ));
}

pub(crate) fn clear_pending_text_index_drop(data_dir: &Path, workspace_id: &str) {
    remove_file_if_present(&pending_text_index_drop_path(data_dir, workspace_id));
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

fn roost_cancel_registry() -> &'static RoostSearchCancelRegistry {
    static REGISTRY: OnceLock<RoostSearchCancelRegistry> = OnceLock::new();
    REGISTRY.get_or_init(RoostSearchCancelRegistry::default)
}

pub(super) fn atomic_write_json(file: &Path, payload: &Value) -> PortResult<()> {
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

pub(super) fn remove_file_if_present(file: &Path) {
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

/// Returns readable legacy and Roost Session IDs for `ws` (plus pre-formatted sorted
/// legacy room IDs). Uses `search_cache` only when `data_dir` and `mode_key` are known,
/// validating mode, access generation, TTL, and `:meta` `room_tx_id` on every lookup.
async fn readable_sessions_split_cached(
    window: &DesktopWindow,
    ns: &Namespace,
    ws: &WorkspaceId,
    data_dir: Option<&Path>,
    mode_key: Option<&SearchModeKey>,
    now_ms: u64,
) -> PortResult<CachedSearchSessions> {
    if let (Some(dir), Some(key)) = (data_dir, mode_key) {
        let access_gen = *window.subscribe_access_changes().borrow();
        let probe_tx = search_cache::read_meta_room_tx_id(window.runtime().repo_client(), ws).await;
        if let Some(tx_id) = probe_tx
            && let Some(hit) = search_cache::lookup(dir, &ws.0, key, access_gen, tx_id, now_ms)
        {
            return Ok(hit);
        }
        if probe_tx.is_none() {
            clear_searchable_sessions_cache(dir, &ws.0);
        }
        let expected_epoch = search_cache::current_epoch(dir, &ws.0);
        if let Some((split, room_tx_id)) = window.readable_sessions_for_search_with_tx(ws).await? {
            let cached = build_cached_sessions(split);
            if probe_tx.is_some()
                && !search_cache::store_if_current(
                    dir,
                    &ws.0,
                    CacheStamp {
                        expected_epoch,
                        mode_key: key.clone(),
                        access_gen,
                        meta_room_tx_id: room_tx_id,
                        now_ms,
                    },
                    cached.clone(),
                )
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    expected_epoch,
                    "discarded stale searchable-sessions cache populate after invalidation"
                );
            }
            return Ok(cached);
        }
    } else if let Some((split, _)) = window.readable_sessions_for_search_with_tx(ws).await? {
        return Ok(build_cached_sessions(split));
    }
    let mut legacy = window.readable_session_ids(ws).await?;
    let mut roost = HashSet::new();
    if !legacy.is_empty()
        && let Ok(meta) = ns.meta().read(ReadMode::LocalOnly).await
    {
        let mut to_roost = Vec::new();
        legacy.retain(|sid| {
            let doc_id = format!("{SESSION_DOC_PREFIX}{sid}");
            match meta.docs.get(&doc_id) {
                Some(row) if row.deleted => false,
                Some(row) => {
                    let is_roost = row.meta.get("historyBackend").and_then(|v| {
                        serde_json::to_value(loro_repo_client::loro_repo_types::WireValue(
                            v.clone(),
                        ))
                        .ok()
                        .and_then(|j| j.as_str().map(str::to_owned))
                    }) == Some("roost".to_owned());
                    if is_roost {
                        to_roost.push(sid.clone());
                        false
                    } else {
                        true
                    }
                }
                None => true,
            }
        });
        roost.extend(to_roost);
    }
    Ok(build_cached_sessions(SplitSearchSessions {
        legacy,
        roost,
        roost_times: HashMap::new(),
    }))
}

async fn filter_authorized_groups(
    window: &Arc<DesktopWindow>,
    ws: &WorkspaceId,
    candidates: Vec<WireGroup>,
) -> Vec<WireGroup> {
    if candidates.is_empty() {
        return Vec::new();
    }
    let mut allowed = vec![false; candidates.len()];
    let mut join_set = tokio::task::JoinSet::new();
    let mut next_idx = 0usize;

    let spawn_one =
        |set: &mut tokio::task::JoinSet<(usize, bool)>, idx: usize, session_id: &str| {
            let win = Arc::clone(window);
            let ws_id = ws.clone();
            let doc_id = format!("{SESSION_DOC_PREFIX}{session_id}");
            set.spawn(async move {
                let ok = win
                    .authorize_session(&ws_id, &doc_id, SessionAccess::Read)
                    .await
                    .is_ok();
                (idx, ok)
            });
        };

    while next_idx < candidates.len() && join_set.len() < MAX_CONCURRENT_HIT_AUTH {
        if let Some(group) = candidates.get(next_idx) {
            spawn_one(&mut join_set, next_idx, &group.session_id);
        }
        next_idx += 1;
    }
    while let Some(res) = join_set.join_next().await {
        if let Ok((idx, ok)) = res
            && let Some(slot) = allowed.get_mut(idx)
        {
            *slot = ok;
        }
        if next_idx < candidates.len() {
            if let Some(group) = candidates.get(next_idx) {
                spawn_one(&mut join_set, next_idx, &group.session_id);
            }
            next_idx += 1;
        }
    }

    candidates
        .into_iter()
        .enumerate()
        .filter_map(|(idx, group)| allowed.get(idx).copied().unwrap_or(false).then_some(group))
        .collect()
}

fn project_roost_group(group: RoostSearchGroup) -> WireGroup {
    WireGroup {
        session_id: group.session_id,
        latest_hit_time: group.latest_hit_time,
        hit_count: group.hit_count,
        hit_count_capped: group.hit_count_capped,
        hits: group
            .hits
            .into_iter()
            .map(|h| WireHit {
                message_id: h.message_id,
                source: h.source,
                time: h.time,
                score: h.score,
                snippet: h.snippet.map(|s| WireSnippet {
                    text: s.text,
                    highlights: s.highlights,
                }),
            })
            .collect(),
    }
}

fn merge_status(legacy: WireStatus, roost: Option<RoostSearchStatus>) -> WireStatus {
    let Some(roost) = roost else {
        return legacy;
    };
    let covered_since = match (legacy.covered_since, roost.covered_since) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    WireStatus {
        enabled: legacy.enabled,
        indexed_sessions: legacy.indexed_sessions + roost.indexed_sessions,
        total_local_sessions: legacy.total_local_sessions + roost.total_local_sessions,
        total_readable_sessions: legacy.total_readable_sessions + roost.total_readable_sessions,
        unsynced_sessions: legacy.unsynced_sessions + roost.unsynced_sessions,
        pending_sessions: legacy.pending_sessions + roost.pending_sessions,
        covered_since,
        building: legacy.building || roost.building,
    }
}

fn sort_merged_groups(groups: &mut [WireGroup], order: TextIndexOrder) {
    match order {
        TextIndexOrder::Recent => {
            groups.sort_by(|a, b| {
                b.latest_hit_time
                    .cmp(&a.latest_hit_time)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }
        TextIndexOrder::Relevant => {
            groups.sort_by(|a, b| {
                let sa = a.hits.iter().map(|h| h.score).fold(0.0f64, f64::max);
                let sb = b.hits.iter().map(|h| h.score).fold(0.0f64, f64::max);
                sb.total_cmp(&sa)
                    .then_with(|| b.latest_hit_time.cmp(&a.latest_hit_time))
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }
    }
}

fn parse_merged_cursor(cursor: Option<&str>) -> (usize, Option<String>) {
    let Some(raw) = cursor else {
        return (0, None);
    };
    if let Some(offset_str) = raw.strip_prefix("m:")
        && let Ok(offset) = offset_str.parse::<usize>()
    {
        return (offset, None);
    }
    (0, Some(raw.to_owned()))
}

pub(super) struct RoostSearchMode {
    pub(super) encrypted: bool,
    pub(super) local_owner_hex: Option<String>,
}

/// Fail-closed check: Roost content search is permitted ONLY when the workspace
/// access mode is explicitly confirmed to be local-only, plaintext cloud, or an
/// unlocked encrypted workspace without `upgrade_required`. Resolution errors,
/// locked encrypted workspaces, and halted workspaces MUST NOT create, write,
/// or query the Roost SQLite index.
pub(super) async fn resolve_search_mode_context(
    window: &DesktopWindow,
    ws: &WorkspaceId,
) -> Option<(RoostSearchMode, SearchModeKey)> {
    #[cfg(test)]
    if let Some(hook) = &window.test_access
        && hook.should_fail_mode_resolution()
    {
        return None;
    }
    match window.resolve_workspace_access_mode(ws).await {
        Ok(WorkspaceAccessMode::LocalOnly) => Some((
            RoostSearchMode {
                encrypted: false,
                local_owner_hex: None,
            },
            SearchModeKey::LocalOnly,
        )),
        Ok(WorkspaceAccessMode::PlaintextCloud { account_id, .. }) => Some((
            RoostSearchMode {
                encrypted: false,
                local_owner_hex: None,
            },
            SearchModeKey::PlaintextCloud { account_id },
        )),
        Ok(WorkspaceAccessMode::Encrypted {
            account_id,
            membership_id,
            upgrade_required: false,
            ledger_head_hex,
            ..
        }) => {
            if !window.runtime().e2ee_engine().is_workspace_unlocked(ws) {
                return None;
            }
            let local_owner_hex =
                crate::rpc::roost_write::load_roost_writer_identity(window.runtime())
                    .await
                    .ok()
                    .map(|(_, hex)| hex);
            Some((
                RoostSearchMode {
                    encrypted: true,
                    local_owner_hex,
                },
                SearchModeKey::Encrypted {
                    account_id,
                    membership_id,
                    ledger_head_hex,
                },
            ))
        }
        Ok(WorkspaceAccessMode::Encrypted {
            upgrade_required: true,
            ..
        })
        | Err(_) => None,
    }
}

#[cfg(test)]
pub(super) async fn resolve_roost_search_mode(
    window: &DesktopWindow,
    ws: &WorkspaceId,
) -> Option<RoostSearchMode> {
    resolve_search_mode_context(window, ws)
        .await
        .map(|(mode, _)| mode)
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

async fn search_session_messages(
    window: &Arc<DesktopWindow>,
    input: SearchSessionMessagesParams,
) -> PortResult<Value> {
    let ws = validate_workspace_id(&input.workspace_id)?;
    let sid_trimmed = input.session_id.trim();
    if sid_trimmed.is_empty()
        || sid_trimmed.len() > MAX_ID_LEN
        || sid_trimmed.chars().any(char::is_control)
    {
        return Err(invalid_input("invalid sessionId"));
    }
    let sid = SessionId(sid_trimmed.to_owned());
    if input.query.len() > MAX_QUERY_LEN {
        return Err(invalid_input("query exceeds maximum length"));
    }
    window.require_attached(&ws)?;
    let _authorized = window
        .authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
        .await?;
    let Some((mode, mode_key)) = resolve_search_mode_context(window, &ws).await else {
        if let Some(dir) = native_repo_data_dir(window) {
            clear_searchable_sessions_cache(&dir, &ws.0);
        }
        return Ok(json!({ "status": "unsupported", "matches": [], "truncated": false }));
    };
    if mode.encrypted {
        return Ok(json!({ "status": "unsupported", "matches": [], "truncated": false }));
    }
    let Some(data_dir) = native_repo_data_dir(window) else {
        return Ok(json!({ "status": "unsupported", "matches": [], "truncated": false }));
    };
    roost_search_index::sweep_pending_roost_drops(&data_dir);
    if !read_enabled_from_dir(&data_dir) {
        return Ok(json!({ "status": "disabled", "matches": [], "truncated": false }));
    }
    // Query the room's current cursor cheaply (no workspace meta scan) so stale
    // indexes are detected instead of silently returning incomplete "ready" results.
    // Distinguish `RoomNotFound` (`Ok(None)`) from real read failures (`Err`).
    let current_cursor = match roost_search_index::read_session_event_cursor(
        window.runtime().repo_client(),
        &ws,
        &sid.0,
    )
    .await
    {
        Ok(cursor) => cursor,
        Err(err) => {
            let mapped = map_client_err(err);
            if matches!(mapped.kind, PortErrorKind::Forbidden) {
                return Err(mapped);
            }
            return Err(PortError::retryable(
                format!("roost session cursor unavailable: {mapped}"),
                None,
            ));
        }
    };
    let result = roost_search_index::query_roost_session_messages(
        &data_dir,
        &ws.0,
        &sid.0,
        input.query.trim(),
        MAX_SESSION_SEARCH_MATCHES,
        current_cursor,
    )
    .await?;
    match result.state {
        RoostSessionSearchState::Indexing => {
            let ns = window.runtime().open_namespace(&ws).await?;
            let now_ms = window.runtime().clock().now_epoch_ms().as_u64();
            let cached = readable_sessions_split_cached(
                window,
                &ns,
                &ws,
                Some(&data_dir),
                Some(&mode_key),
                now_ms,
            )
            .await?;
            let split = &cached.split;
            if !split.roost.contains(&sid.0) {
                return Ok(json!({ "status": "unsupported", "matches": [], "truncated": false }));
            }
            let sync_status = roost_search_index::kick_background_sync_and_read_status(
                window.runtime().repo_client(),
                &ns,
                &data_dir,
                &ws.0,
                &split.roost,
                &split.roost_times,
                now_ms,
                false,
                mode.local_owner_hex.clone(),
            )
            .await?;
            lody_telemetry::tracing::debug!(
                workspace_id = %ws.0,
                session_id = %sid.0,
                building = sync_status.building,
                pending_sessions = sync_status.pending_sessions,
                "roost in-session search triggered background workspace sync"
            );
        }
        RoostSessionSearchState::Stale => {
            if let Some(target_cursor) = current_cursor {
                let ns = window.runtime().open_namespace(&ws).await?;
                let now_ms = window.runtime().clock().now_epoch_ms().as_u64();
                roost_search_index::kick_single_session_sync(
                    window.runtime().repo_client(),
                    &ns,
                    &data_dir,
                    &ws.0,
                    &sid.0,
                    target_cursor,
                    now_ms,
                    mode.local_owner_hex.clone(),
                );
            }
        }
        RoostSessionSearchState::Ready => {}
    }
    let status = match result.state {
        RoostSessionSearchState::Indexing => "indexing",
        RoostSessionSearchState::Stale => "stale",
        RoostSessionSearchState::Ready => "ready",
    };
    lody_telemetry::tracing::debug!(
        workspace_id = %ws.0,
        session_id = %sid.0,
        status,
        match_count = result.matches.len(),
        truncated = result.truncated,
        "roost in-session search completed"
    );
    let matches: Vec<Value> = result
        .matches
        .into_iter()
        .map(|hit| json!({ "messageId": hit.message_id, "timeMs": hit.time_ms }))
        .collect();
    Ok(json!({
        "status": status,
        "matches": matches,
        "truncated": result.truncated,
        "indexedCursor": result.indexed_cursor,
        "supplementalCursor": result.supplemental_cursor,
        "targetCursor": current_cursor,
    }))
}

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
    let data_dir = native_repo_data_dir(window);
    if let Some(dir) = data_dir.as_deref() {
        roost_search_index::sweep_pending_roost_drops(dir);
    }
    let ns = window.runtime().open_namespace(&ws).await?;
    let now_ms = window.runtime().clock().now_epoch_ms().as_u64();
    let mode_ctx = resolve_search_mode_context(window, &ws).await;
    if mode_ctx.is_none()
        && let Some(dir) = data_dir.as_deref()
    {
        clear_searchable_sessions_cache(dir, &ws.0);
    }
    let cached = readable_sessions_split_cached(
        window,
        &ns,
        &ws,
        data_dir.as_deref(),
        mode_ctx.as_ref().map(|(_, key)| key),
        now_ms,
    )
    .await?;
    let split = &cached.split;
    let roost_mode = mode_ctx.as_ref().map(|(mode, _)| mode);
    let use_roost = roost_mode.is_some() && !split.roost.is_empty();
    let total_legacy = split.legacy.len();
    let enabled = data_dir.as_deref().is_none_or(read_enabled_from_dir);
    if !enabled {
        let roost_disabled = use_roost.then(|| RoostSearchStatus {
            total_readable_sessions: split.roost.len() as u64,
            unsynced_sessions: split.roost.len() as u64,
            ..Default::default()
        });
        let res = WireSearchResult {
            groups: Vec::new(),
            next_cursor: None,
            status: merge_status(project_status(None, false, total_legacy), roost_disabled),
            cancelled: None,
        };
        return serde_json::to_value(res)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }

    ensure_index(&ns, data_dir.as_deref(), &ws.0).await?;
    let trimmed = input.query.trim();
    let order = input
        .order
        .map(Into::into)
        .unwrap_or(TextIndexOrder::Recent);
    let roost_order = match order {
        TextIndexOrder::Recent => RoostSearchOrder::Recent,
        TextIndexOrder::Relevant => RoostSearchOrder::Relevant,
    };
    let limit = input.limit.unwrap_or(DEFAULT_LIMIT);
    let snippets_per_session = input
        .snippets_per_session
        .unwrap_or(DEFAULT_SNIPPETS_PER_SESSION);
    let cancel_entry = input
        .query_id
        .as_deref()
        .map(|qid| roost_cancel_registry().register(&ws.0, qid));
    let cancel_token = cancel_entry.as_ref().map(|(_, token)| token);

    // Non-blocking: kick the per-workspace background worker and return immediately using the
    // currently indexed SQLite contents plus live `building` / `pending` status.
    let roost_status = if let Some(mode) = roost_mode.as_ref().filter(|_| use_roost)
        && let Some(dir) = data_dir.as_deref()
    {
        Some(
            roost_search_index::kick_background_sync_and_read_status(
                window.runtime().repo_client(),
                &ns,
                dir,
                &ws.0,
                &split.roost,
                &split.roost_times,
                now_ms,
                mode.encrypted,
                mode.local_owner_hex.clone(),
            )
            .await?,
        )
    } else {
        None
    };

    if trimmed.is_empty() || (split.legacy.is_empty() && !use_roost) {
        if let (Some(qid), Some((generation, _))) =
            (input.query_id.as_deref(), cancel_entry.as_ref())
        {
            roost_cancel_registry().finish(&ws.0, qid, *generation);
        }
        let raw = ns
            .text_index(CONVERSATION_SEARCH_INDEX_NAME)
            .status()
            .await
            .map_err(map_client_err)?;
        let res = WireSearchResult {
            groups: Vec::new(),
            next_cursor: None,
            status: merge_status(project_status(Some(raw), true, total_legacy), roost_status),
            cancelled: None,
        };
        return serde_json::to_value(res)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }

    let (merged_offset, legacy_only_cursor) = parse_merged_cursor(input.cursor.as_deref());
    let fetch_window = if use_roost {
        (merged_offset + limit as usize + 1).min(MAX_LIMIT as usize * 10) as u32
    } else {
        limit
    };

    let (legacy_groups, legacy_next_cursor, legacy_raw_status, legacy_cancelled) =
        if split.legacy.is_empty() {
            let raw = ns
                .text_index(CONVERSATION_SEARCH_INDEX_NAME)
                .status()
                .await
                .map_err(map_client_err)?;
            (Vec::new(), None, raw, false)
        } else {
            let rooms = (*cached.legacy_rooms_sorted).clone();
            let opts = TextIndexQueryOpts {
                query_id: input.query_id.clone(),
                typing: input.typing.unwrap_or(false),
                rooms: Some(rooms),
                tags: None,
                order,
                group_by: TextIndexGroupBy::Room,
                limit: Some(fetch_window.min(MAX_LIMIT)),
                cursor: if use_roost { None } else { legacy_only_cursor },
                snippet: Some(TextIndexSnippetSpec {
                    max_chars: Some(SNIPPET_MAX_CHARS),
                    per_group: Some(snippets_per_session),
                }),
                count_budget: None,
            };
            match ns
                .text_index(CONVERSATION_SEARCH_INDEX_NAME)
                .query(trimmed, opts)
                .await
            {
                Ok(res) => (
                    project_groups(res.groups, &split.legacy),
                    res.next_cursor,
                    res.status,
                    false,
                ),
                Err(ClientError::Rpc(RepoError::Cancelled(_))) => {
                    let raw = ns
                        .text_index(CONVERSATION_SEARCH_INDEX_NAME)
                        .status()
                        .await
                        .map_err(map_client_err)?;
                    (Vec::new(), None, raw, true)
                }
                Err(err) => return Err(map_client_err(err)),
            }
        };

    let (roost_groups, roost_cancelled) = if legacy_cancelled {
        (Vec::new(), true)
    } else if use_roost && let Some(dir) = data_dir.as_deref() {
        let (raw_groups, cancelled) = roost_search_index::query_roost_search(
            dir,
            &ws.0,
            &split.roost,
            trimmed,
            roost_order,
            snippets_per_session as usize,
            SNIPPET_MAX_CHARS as usize,
            now_ms,
            cancel_token.cloned(),
        )
        .await?;
        (
            raw_groups.into_iter().map(project_roost_group).collect(),
            cancelled,
        )
    } else {
        (Vec::new(), false)
    };

    if let (Some(qid), Some((generation, _))) = (input.query_id.as_deref(), cancel_entry.as_ref()) {
        roost_cancel_registry().finish(&ws.0, qid, *generation);
    }

    if legacy_cancelled || roost_cancelled {
        let res = WireSearchResult {
            groups: Vec::new(),
            next_cursor: None,
            status: merge_status(
                project_status(Some(legacy_raw_status), true, total_legacy),
                roost_status,
            ),
            cancelled: Some(true),
        };
        return serde_json::to_value(res)
            .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }

    let mut candidates = Vec::with_capacity(legacy_groups.len() + roost_groups.len());
    candidates.extend(legacy_groups);
    candidates.extend(roost_groups);
    if use_roost {
        sort_merged_groups(&mut candidates, order);
    }

    // Re-verify read access for every hit before replying (Spec guarantee).
    let verified_groups = filter_authorized_groups(window, &ws, candidates).await;

    let (page_groups, next_cursor) = if use_roost {
        let total = verified_groups.len();
        let start = merged_offset.min(total);
        let end = (start + limit as usize).min(total);
        let has_more = end < total || legacy_next_cursor.is_some();
        let cursor = has_more.then(|| format!("m:{end}"));
        (
            verified_groups
                .into_iter()
                .skip(start)
                .take(limit as usize)
                .collect(),
            cursor,
        )
    } else {
        (verified_groups, legacy_next_cursor)
    };

    let res = WireSearchResult {
        groups: page_groups,
        next_cursor,
        status: merge_status(
            project_status(Some(legacy_raw_status), true, total_legacy),
            roost_status,
        ),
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
    roost_cancel_registry().cancel(&ws.0, &input.query_id);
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
    let data_dir = native_repo_data_dir(window);
    if let Some(dir) = data_dir.as_deref() {
        roost_search_index::sweep_pending_roost_drops(dir);
    }
    let ns = window.runtime().open_namespace(&ws).await?;
    let now_ms = window.runtime().clock().now_epoch_ms().as_u64();
    let mode_ctx = resolve_search_mode_context(window, &ws).await;
    if mode_ctx.is_none()
        && let Some(dir) = data_dir.as_deref()
    {
        clear_searchable_sessions_cache(dir, &ws.0);
    }
    let cached = readable_sessions_split_cached(
        window,
        &ns,
        &ws,
        data_dir.as_deref(),
        mode_ctx.as_ref().map(|(_, key)| key),
        now_ms,
    )
    .await?;
    let split = &cached.split;
    let roost_mode = mode_ctx.as_ref().map(|(mode, _)| mode);
    let use_roost = roost_mode.is_some() && !split.roost.is_empty();
    let enabled = data_dir.as_deref().is_none_or(read_enabled_from_dir);
    if !enabled {
        let roost_disabled = use_roost.then(|| RoostSearchStatus {
            total_readable_sessions: split.roost.len() as u64,
            unsynced_sessions: split.roost.len() as u64,
            ..Default::default()
        });
        return serde_json::to_value(merge_status(
            project_status(None, false, split.legacy.len()),
            roost_disabled,
        ))
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err));
    }
    ensure_index(&ns, data_dir.as_deref(), &ws.0).await?;
    let roost_status = if let Some(mode) = roost_mode.as_ref().filter(|_| use_roost)
        && let Some(dir) = data_dir.as_deref()
    {
        Some(
            roost_search_index::kick_background_sync_and_read_status(
                window.runtime().repo_client(),
                &ns,
                dir,
                &ws.0,
                &split.roost,
                &split.roost_times,
                now_ms,
                mode.encrypted,
                mode.local_owner_hex.clone(),
            )
            .await?,
        )
    } else {
        None
    };
    let raw = ns
        .text_index(CONVERSATION_SEARCH_INDEX_NAME)
        .status()
        .await
        .map_err(map_client_err)?;
    serde_json::to_value(merge_status(
        project_status(Some(raw), true, split.legacy.len()),
        roost_status,
    ))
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
        clear_all_searchable_sessions_caches(&data_dir);
        drop_all_indices_for_window(window, &data_dir).await;
    }

    Ok(json!({ "enabled": input.enabled }))
}

async fn drop_all_indices_for_window(window: &Arc<DesktopWindow>, data_dir: &Path) {
    let mut ws_ids: BTreeSet<String> = list_tracked_workspaces(data_dir).into_iter().collect();
    for tracked in roost_search_index::list_tracked_roost_search_workspaces(data_dir) {
        ws_ids.insert(tracked);
    }
    for attached in window.runtime().attached_workspaces() {
        ws_ids.insert(attached.0);
    }
    let extra: Vec<String> = ws_ids.iter().cloned().collect();
    for ws_id in &ws_ids {
        persist_pending_text_index_drop(data_dir, ws_id);
        roost_search_index::persist_pending_roost_drop(data_dir, ws_id);
    }
    roost_search_index::stop_and_drop_all_roost_search(data_dir, &extra).await;
    for ws_id in ws_ids {
        let ws = WorkspaceId(ws_id.clone());
        if !window.runtime().is_workspace_connected(&ws) {
            continue;
        }
        if let Ok(ns) = window.runtime().open_namespace(&ws).await {
            drop(execute_drop(&ns, Some(data_dir), &ws_id).await);
        }
    }
}

async fn drop_conversation_search(
    window: &Arc<DesktopWindow>,
    input: DropWorkspaceParams,
) -> PortResult<Value> {
    let ws = validate_workspace_id(&input.workspace_id)?;
    let data_dir = native_repo_data_dir(window);
    if let Some(dir) = data_dir.as_deref() {
        persist_pending_text_index_drop(dir, &ws.0);
        roost_search_index::stop_and_drop_roost_search_workspace(dir, &ws.0).await;
    }
    if window.runtime().is_workspace_connected(&ws)
        && let Ok(ns) = window.runtime().open_namespace(&ws).await
    {
        drop(execute_drop(&ns, data_dir.as_deref(), &ws.0).await);
    }
    Ok(json!({ "dropped": true }))
}

async fn drop_all_conversation_search(window: &Arc<DesktopWindow>) -> PortResult<Value> {
    if let Some(data_dir) = native_repo_data_dir(window) {
        drop_all_indices_for_window(window, &data_dir).await;
    }
    Ok(json!({ "dropped": true }))
}

#[cfg(all(test, feature = "sqlite-store"))]
#[path = "search_perf_tests.rs"]
mod perf_tests;

#[cfg(test)]
#[path = "search_cache_tests.rs"]
mod cache_tests;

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

    #[tokio::test]
    async fn roost_search_fails_closed_on_mode_resolution_error_and_creates_no_db() {
        let harness = TestHarness::new().await;
        harness.seed_searchable_message("r1", "m1", "user", "secret roost needle", 1_000);
        let access = Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::from(["r1".to_owned()]),
            true,
        ));
        access.set_fail_mode_resolution(true);
        let window = harness.window_with_access(Arc::clone(&access));

        assert!(
            resolve_roost_search_mode(&window, &WorkspaceId(harness.ws_id().to_owned()))
                .await
                .is_none(),
            "mode resolution error must fail closed"
        );

        let res = window
            .execute(
                "searchConversations",
                json!({
                    "workspaceId": harness.ws_id(),
                    "query": "needle",
                }),
            )
            .await
            .expect("searchConversations should succeed without Roost indexing");
        assert!(res.get("groups").is_some());

        let db = roost_search_index::db_path(
            &harness.base_data_dir().join("native-repo").join("v1"),
            harness.ws_id(),
        );
        assert!(
            !db.exists(),
            "mode resolution error must not create plaintext Roost SQLite DB"
        );
    }
}
