//! Loro documents: replica documents, Session reads and checked Session patches.

#[path = "docs_history_watch.rs"]
mod docs_history_watch;

use super::access::SessionAccess;
use super::flock::encode_uri_component;
use super::visibility::is_native_preview_comment_doc_id;
use super::{
    DesktopChannel, DesktopWindow, ObservationId, WireBytes, encode_bytes, params, unsupported,
    validate_id,
};
use crate::error::map_client_err;
use crate::rooms::{
    LEGACY_SESSION_COMMENT_DOC_PREFIX, SCHEDULE_DOC_PREFIX, SESSION_DOC_PREFIX,
    is_path_not_found_client_error, json_from_wire_value, session_doc_schema, wire_patch_from_ops,
    wire_path_from_segments,
};
use chrono::NaiveDate;
use lody_ports::{
    DataPlaneRoom, PlatformCapability, PortError, PortErrorKind, PortResult, SessionId,
    WorkspaceId, WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, ListFieldSpec, ListItemFilter, RepoError,
    RoomKey, TxId, WireValue, WritePrecondition,
};
use loro_repo_client::{
    ClientError, DocHandle, DocPathDelta, DocUpdatesDelta, InspectCausalOpts, Namespace, Observed,
    ReadListFieldsOpts, ReadMode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_DOC_COMMIT_BYTES: usize = 64 * 1024 * 1024;
const MAX_DOC_COMMIT_UPDATES: usize = 64;
const MAX_VERSION_PEERS: usize = 4096;
const MAX_PATH_SEGS: usize = 32;
const MAX_PATH_KEY_LEN: usize = 256;
const MAX_LIST_FIELDS: usize = 64;
const MAX_FILTER_VALUES: usize = 32;
const MAX_OMIT_PATHS: usize = 8;
const MAX_PATCH_OPS: usize = 256;

/// Hard row and byte bounds for read-only legacy local plaintext Loro history windows.
///
/// `loro-repo-engine`'s `read_list_fields` stops *after* the row that reaches `max_bytes`
/// (returning at least one row for non-empty ranges, measured over wrapped `[[entry]]` JSON).
/// `unpack_next_loro_rows` trims any trailing overshoot and rejects an oversized first row
/// with `Unavailable("next_loro_history_budget_exceeded")`.
pub const MAX_NEXT_LORO_WINDOW_ROWS: u64 = 64;
pub const MAX_NEXT_LORO_WINDOW_BYTES: u32 = 512 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NextLoroHistoryRequest {
    /// Inclusive lower bound; `None` selects tail or backward window before `end`.
    pub start: Option<u64>,
    /// Exclusive upper bound; `None` selects tail or forward window from `start`.
    pub end: Option<u64>,
    /// Bounded row count in `1..=MAX_NEXT_LORO_WINDOW_ROWS`.
    pub limit: u64,
    /// Optional caller-observed `room_tx_id`; mismatch fails closed with `Conflict`.
    pub expected_room_tx_id: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NextLoroHistoryWindow {
    pub len: u64,
    pub start: u64,
    pub end: u64,
    pub room_tx_id: u64,
    pub rows: Vec<Value>,
    pub truncated: bool,
}

const LOCAL_SHORTCUT_WORKING_DOC_PREFIX: &str = "shortcut-working:";
const TODAY_DOC_PREFIX: &str = "today-";
const TODAY_DATE_LEN: usize = 10;

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "openDoc" => open_doc(window, params(payload)?).await,
        "commitDoc" => commit_doc(window, params(payload)?).await,
        "readDocPath" => read_doc_path(window, params(payload)?).await,
        "readDocListFields" => read_doc_list_fields(window, params(payload)?).await,
        "observeDocPaths" => observe_doc_paths(window, params(payload)?).await,
        "applyDocPatch" => apply_doc_patch(window, params(payload)?).await,
        "sessionVersion" => session_version(window, params(payload)?).await,
        _ => Err(unsupported(action)),
    }
}

// ---------------------------------------------------------------------------
// Document ID classifiers and schemas
// ---------------------------------------------------------------------------

fn has_prefix(doc_id: &str, prefix: &str) -> bool {
    doc_id.starts_with(prefix) && doc_id.len() > prefix.len()
}

pub(super) fn is_native_session_doc_id(doc_id: &str) -> bool {
    has_prefix(doc_id, SESSION_DOC_PREFIX) && !doc_id.starts_with(LEGACY_SESSION_COMMENT_DOC_PREFIX)
}

fn is_native_schedule_doc_id(doc_id: &str) -> bool {
    has_prefix(doc_id, SCHEDULE_DOC_PREFIX)
}

/// Shared Prompt Shortcut body (`^[^:]+:shortcut:[^:]+$`).
fn is_native_shared_shortcut_doc_id(doc_id: &str) -> bool {
    let mut parts = doc_id.split(':');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(ws), Some("shortcut"), Some(body), None) => !ws.is_empty() && !body.is_empty(),
        _ => false,
    }
}

pub(super) fn is_native_shortcut_doc_id(doc_id: &str) -> bool {
    is_native_shared_shortcut_doc_id(doc_id)
        || has_prefix(doc_id, LOCAL_SHORTCUT_WORKING_DOC_PREFIX)
}

fn is_valid_today_date(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != TODAY_DATE_LEN || b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
        return false;
    }
    let digits =
        |r: std::ops::Range<usize>| b.get(r).is_some_and(|s| s.iter().all(u8::is_ascii_digit));
    if !digits(0..4) || !digits(5..7) || !digits(8..10) {
        return false;
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}

fn is_native_today_doc_id(doc_id: &str) -> bool {
    let Some(rest) = doc_id.strip_prefix(TODAY_DOC_PREFIX) else {
        return false;
    };
    let Some(split) = rest.len().checked_sub(TODAY_DATE_LEN) else {
        return false;
    };
    let Some(sep_pos) = split.checked_sub(1) else {
        return false;
    };
    let (Some(date), Some("-"), Some(encoded_user)) = (
        rest.get(split..),
        rest.get(sep_pos..split),
        rest.get(..sep_pos),
    ) else {
        return false;
    };
    if !is_valid_today_date(date) {
        return false;
    }
    let Ok(decoded) = percent_encoding::percent_decode_str(encoded_user).decode_utf8() else {
        return false;
    };
    !decoded.is_empty() && encode_uri_component(&decoded) == encoded_user
}

fn is_native_replica_doc_id(doc_id: &str) -> bool {
    is_native_schedule_doc_id(doc_id)
        || is_native_preview_comment_doc_id(doc_id)
        || is_native_shortcut_doc_id(doc_id)
        || is_native_today_doc_id(doc_id)
}

fn engine_doc_schema_for(doc_id: &str) -> DocSchema {
    if is_native_schedule_doc_id(doc_id) {
        DocSchema {
            roots: BTreeMap::from([
                ("definition".to_owned(), DocRootContainerKind::Map),
                ("prompt".to_owned(), DocRootContainerKind::Text),
                ("message".to_owned(), DocRootContainerKind::Map),
                ("timeline".to_owned(), DocRootContainerKind::List),
            ]),
            rules: Vec::new(),
            default_object: Some(DocNodeKind::Map),
            default_array: Some(DocNodeKind::List),
            default_string: Some(DocNodeKind::Value),
            cid_patterns: Vec::new(),
        }
    } else if is_native_preview_comment_doc_id(doc_id) {
        DocSchema {
            roots: BTreeMap::from([
                ("meta".to_owned(), DocRootContainerKind::Map),
                ("turns".to_owned(), DocRootContainerKind::Map),
            ]),
            rules: Vec::new(),
            default_object: Some(DocNodeKind::Map),
            default_array: Some(DocNodeKind::List),
            default_string: Some(DocNodeKind::Value),
            cid_patterns: Vec::new(),
        }
    } else if is_native_shortcut_doc_id(doc_id) {
        DocSchema {
            roots: BTreeMap::from([
                ("revisions".to_owned(), DocRootContainerKind::Map),
                ("contents".to_owned(), DocRootContainerKind::Map),
            ]),
            rules: Vec::new(),
            default_object: Some(DocNodeKind::Map),
            default_array: Some(DocNodeKind::List),
            default_string: Some(DocNodeKind::Value),
            cid_patterns: Vec::new(),
        }
    } else if is_native_today_doc_id(doc_id) {
        DocSchema {
            roots: BTreeMap::new(),
            rules: Vec::new(),
            default_object: Some(DocNodeKind::Map),
            default_array: Some(DocNodeKind::List),
            default_string: Some(DocNodeKind::Value),
            cid_patterns: Vec::new(),
        }
    } else {
        session_doc_schema()
    }
}

fn doc_room(doc_id: &str) -> DataPlaneRoom {
    DataPlaneRoom::Doc {
        doc_id: doc_id.to_owned(),
    }
}

fn doc_handle_for(ns: &Namespace, doc_id: &str) -> DocHandle {
    let schema = engine_doc_schema_for(doc_id);
    let roots = schema.roots.clone();
    ns.doc(doc_id, Some(schema)).with_root_containers(roots)
}

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

fn invalid_input(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

fn validate_replica_doc_id(doc_id: &str) -> PortResult<()> {
    validate_id(doc_id, "docId")?;
    if !is_native_replica_doc_id(doc_id) {
        return Err(invalid_input("not a replica document"));
    }
    Ok(())
}

fn validate_session_doc_id(doc_id: &str) -> PortResult<()> {
    validate_id(doc_id, "docId")?;
    if !is_native_session_doc_id(doc_id) {
        return Err(invalid_input("not a Session document"));
    }
    Ok(())
}

fn validate_since(
    since: Option<BTreeMap<String, i64>>,
) -> PortResult<Option<BTreeMap<String, i32>>> {
    let Some(map) = since else {
        return Ok(None);
    };
    if map.len() > MAX_VERSION_PEERS {
        return Err(invalid_input("too many peers in since"));
    }
    let mut out = BTreeMap::new();
    for (peer, counter) in map {
        if peer.is_empty() || peer.len() > 20 || !peer.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid_input("invalid peer id in since"));
        }
        let counter_i32 = i32::try_from(counter)
            .ok()
            .filter(|c| *c >= 0)
            .ok_or_else(|| invalid_input("invalid counter in since"))?;
        out.insert(peer, counter_i32);
    }
    Ok(Some(out))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
enum PathSegInput {
    Key(String),
    Index(u64),
}

impl PathSegInput {
    fn validate(&self) -> PortResult<()> {
        match self {
            Self::Key(k) if k.len() > MAX_PATH_KEY_LEN => {
                Err(invalid_input("path key exceeds maximum length"))
            }
            Self::Key(_) | Self::Index(_) => Ok(()),
        }
    }

    fn to_json(&self) -> Value {
        match self {
            Self::Key(k) => Value::String(k.clone()),
            Self::Index(i) => Value::Number((*i).into()),
        }
    }

    fn as_key(&self) -> Option<&str> {
        match self {
            Self::Key(k) => Some(k.as_str()),
            Self::Index(_) => None,
        }
    }
}

fn validate_path(path: &[PathSegInput]) -> PortResult<()> {
    if path.len() > MAX_PATH_SEGS {
        return Err(invalid_input("path exceeds maximum length"));
    }
    for seg in path {
        seg.validate()?;
    }
    Ok(())
}

fn path_to_wire(path: &[PathSegInput]) -> PortResult<loro_repo_client::loro_repo_types::WirePath> {
    validate_path(path)?;
    let segs: Vec<Value> = path.iter().map(PathSegInput::to_json).collect();
    wire_path_from_segments(&segs)
}

// ---------------------------------------------------------------------------
// Request payloads
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenDocParams {
    workspace_id: String,
    doc_id: String,
    observation_id: String,
    since: Option<BTreeMap<String, i64>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitDocParams {
    workspace_id: String,
    doc_id: String,
    updates: Vec<WireBytes>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadDocPathParams {
    workspace_id: String,
    doc_id: String,
    path: Vec<PathSegInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListFieldWhereInput {
    key: String,
    #[serde(rename = "in")]
    any_of: Option<Vec<String>>,
    #[serde(rename = "notIn")]
    none_of: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListFieldInput {
    path: Vec<PathSegInput>,
    #[serde(default)]
    shape: bool,
    #[serde(rename = "where")]
    item_filter: Option<ListFieldWhereInput>,
    #[serde(default)]
    omit: Vec<Vec<PathSegInput>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadDocListFieldsParams {
    workspace_id: String,
    doc_id: String,
    start: i64,
    end: Option<i64>,
    fields: Vec<ListFieldInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObserveDocPathsParams {
    workspace_id: String,
    doc_id: String,
    observation_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum PatchOpInput {
    Set {
        path: Vec<PathSegInput>,
        value: Value,
    },
    Unset {
        path: Vec<PathSegInput>,
    },
    ArrSplice {
        path: Vec<PathSegInput>,
        at: u64,
        del: u64,
        items: Vec<Value>,
    },
    Move {
        from: Vec<PathSegInput>,
        to: Vec<PathSegInput>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum PatchPreconditionInput {
    Rebase { base_room_tx_id: u64 },
    Cas { expected_room_tx_id: u64 },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyDocPatchParams {
    workspace_id: String,
    doc_id: String,
    ops: Vec<PatchOpInput>,
    precondition: PatchPreconditionInput,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionVersionParams {
    workspace_id: String,
    doc_id: String,
}

// ---------------------------------------------------------------------------
// authorizeSessionPatch (exact port from native-workspace-meta-ipc.ts)
// ---------------------------------------------------------------------------

const WRITABLE_ROOTS: [&str; 4] = ["history", "mq", "humanInputReceipts", "cancelRequest"];

fn is_writable_root(seg: Option<&PathSegInput>) -> bool {
    seg.and_then(PathSegInput::as_key)
        .is_some_and(|key| WRITABLE_ROOTS.contains(&key))
}

fn is_my_receipt(value: &Value, user_id: &str) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.len() == 1 && obj.get("userId").and_then(Value::as_str) == Some(user_id)
}

/// Checks a renderer patch before it reaches the engine: only writable roots,
/// and a human-input receipt only for the current user, never removed or
/// reassigned (receipts authorize execution of human input).
fn authorize_session_patch(ops: &[PatchOpInput], user_id: &str) -> PortResult<()> {
    let deny = |reason: &str| {
        Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("native_doc_patch_denied:{reason}"),
        ))
    };

    for op in ops {
        let paths: [&[PathSegInput]; 2] = match op {
            PatchOpInput::Move { from, to } => [from.as_slice(), to.as_slice()],
            PatchOpInput::Set { path, .. }
            | PatchOpInput::Unset { path }
            | PatchOpInput::ArrSplice { path, .. } => [path.as_slice(), path.as_slice()],
        };
        for path in paths {
            if !is_writable_root(path.first()) {
                return deny("root");
            }
        }
        let touches_receipts = paths
            .iter()
            .any(|path| path.first().and_then(PathSegInput::as_key) == Some("humanInputReceipts"));
        if !touches_receipts {
            continue;
        }
        let PatchOpInput::Set { path, value } = op else {
            return deny("receipt_op");
        };
        match path.len() {
            1 => {
                let Some(obj) = value.as_object() else {
                    return deny("receipt");
                };
                if !obj.values().all(|entry| is_my_receipt(entry, user_id)) {
                    return deny("receipt_user");
                }
            }
            2 => {
                if !is_my_receipt(value, user_id) {
                    return deny("receipt_user");
                }
            }
            3 if path.get(2).and_then(|seg| seg.as_key()) == Some("userId") => {
                if value.as_str() != Some(user_id) {
                    return deny("receipt_user");
                }
            }
            _ => return deny("receipt_path"),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Access helpers
// ---------------------------------------------------------------------------

async fn authorize_replica_read(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    doc_id: &str,
) -> PortResult<()> {
    window.require_attached(ws)?;
    if is_native_preview_comment_doc_id(doc_id) {
        window
            .authorize_session(ws, doc_id, SessionAccess::Read)
            .await?;
    }
    Ok(())
}

async fn authorize_replica_write(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    doc_id: &str,
) -> PortResult<()> {
    window.require_attached(ws)?;
    if is_native_preview_comment_doc_id(doc_id) {
        window
            .authorize_session(ws, doc_id, SessionAccess::Write)
            .await?;
        return Ok(());
    }
    // Device-local Prompt Shortcut working copies are writable even in read-only roles.
    let local_only_shortcut =
        is_native_shortcut_doc_id(doc_id) && !is_native_shared_shortcut_doc_id(doc_id);
    if !local_only_shortcut {
        window.authorize_workspace_write(ws).await?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Push event helpers
// ---------------------------------------------------------------------------

fn push_doc_snapshot(window: &DesktopWindow, observation_id: &str, bytes: &[u8], delta: bool) {
    let mut map = Map::new();
    map.insert(
        "event".to_owned(),
        json!({
            "kind": "snapshot",
            "file": encode_bytes(bytes),
            "delta": delta,
        }),
    );
    window.push(DesktopChannel::Doc, observation_id, map);
}

fn push_doc_changes(window: &DesktopWindow, observation_id: &str, updates: &[Vec<u8>]) {
    if updates.is_empty() {
        return;
    }
    let encoded: Vec<Value> = updates.iter().map(|u| encode_bytes(u)).collect();
    let mut map = Map::new();
    map.insert(
        "event".to_owned(),
        json!({
            "kind": "changes",
            "updates": encoded,
        }),
    );
    window.push(DesktopChannel::Doc, observation_id, map);
}

fn push_doc_invalidated(window: &DesktopWindow, observation_id: &str) {
    let mut map = Map::new();
    map.insert("event".to_owned(), json!({ "kind": "invalidated" }));
    window.push(DesktopChannel::Doc, observation_id, map);
}

fn push_doc_paths_reset(window: &DesktopWindow, observation_id: &str) {
    let mut map = Map::new();
    map.insert("event".to_owned(), json!({ "kind": "reset" }));
    window.push(DesktopChannel::DocPaths, observation_id, map);
}

fn push_doc_paths_changes(window: &DesktopWindow, observation_id: &str, delta: DocPathDelta) {
    let Ok(changes) = json_from_wire_value(WireValue(delta.changes)) else {
        push_doc_paths_reset(window, observation_id);
        return;
    };
    let mut map = Map::new();
    map.insert(
        "event".to_owned(),
        json!({
            "kind": "changes",
            "changes": changes,
        }),
    );
    window.push(DesktopChannel::DocPaths, observation_id, map);
}

// ---------------------------------------------------------------------------
// Method implementations
// ---------------------------------------------------------------------------

async fn open_doc(window: &Arc<DesktopWindow>, input: OpenDocParams) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_replica_doc_id(&input.doc_id)?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;
    let since = validate_since(input.since)?;
    let has_since = since.is_some();

    let ws = WorkspaceId(input.workspace_id);
    authorize_replica_read(window, &ws, &input.doc_id).await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);

    let guard = window.register_observation(obs_id.clone())?;
    let cancel = guard.token().clone();

    // Subscribe before reading the baseline so no change after the snapshot can be lost.
    let mut obs = handle.observe_updates(since);
    let mut buffered_deltas: Vec<DocUpdatesDelta> = Vec::new();
    let baseline = loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "desktop window closed",
                ));
            }
            ev = obs.next() => ev,
        };
        match next {
            Some(Observed::Snapshot(snap)) => break snap,
            Some(Observed::Delta(delta)) => buffered_deltas.push(delta),
            Some(Observed::Invalidated) => buffered_deltas.clear(),
            None => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!(
                        "doc '{}' observation closed before initial baseline",
                        input.doc_id
                    ),
                ));
            }
        }
    };

    if cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }

    push_doc_snapshot(window, obs_id.as_str(), &baseline.bytes, has_since);
    for delta in buffered_deltas {
        push_doc_changes(window, obs_id.as_str(), &delta.updates);
    }

    let win = Arc::clone(window);
    let doc_id = input.doc_id;
    let allowed = move |window: Arc<DesktopWindow>| {
        let (ws, doc_id) = (ws.clone(), doc_id.clone());
        async move { authorize_replica_read(&window, &ws, &doc_id).await }
    };
    window.spawn_observation_while_allowed(guard, DesktopChannel::Doc, allowed, async move {
        while let Some(event) = obs.next().await {
            match event {
                Observed::Snapshot(snap) => {
                    push_doc_snapshot(&win, obs_id.as_str(), &snap.bytes, false);
                }
                Observed::Delta(delta) => {
                    push_doc_changes(&win, obs_id.as_str(), &delta.updates);
                }
                Observed::Invalidated => {
                    push_doc_invalidated(&win, obs_id.as_str());
                }
            }
        }
    });

    Ok(Value::Null)
}

async fn commit_doc(window: &Arc<DesktopWindow>, input: CommitDocParams) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_replica_doc_id(&input.doc_id)?;
    if input.updates.is_empty() || input.updates.len() > MAX_DOC_COMMIT_UPDATES {
        return Err(invalid_input("updates must have between 1 and 64 items"));
    }
    let total_bytes: usize = input.updates.iter().map(|u| u.0.len()).sum();
    if total_bytes > MAX_DOC_COMMIT_BYTES {
        return Err(invalid_input("updates too large"));
    }

    let ws = WorkspaceId(input.workspace_id);
    authorize_replica_write(window, &ws, &input.doc_id).await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);
    for update in &input.updates {
        handle.import_raw(&update.0).await.map_err(map_client_err)?;
    }
    window.edited(&ws, doc_room(&input.doc_id));
    Ok(Value::Null)
}

async fn read_doc_path(window: &Arc<DesktopWindow>, input: ReadDocPathParams) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_session_doc_id(&input.doc_id)?;
    let path = path_to_wire(&input.path)?;

    let ws = WorkspaceId(input.workspace_id);
    window
        .authorize_session(&ws, &input.doc_id, SessionAccess::Read)
        .await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);

    match handle.read(path.0, ReadMode::PullOnce).await {
        Ok(snap) => {
            let value = json_from_wire_value(WireValue(snap.value))?;
            Ok(json!({
                "value": value,
                "roomTxId": snap.room_tx_id.0,
            }))
        }
        Err(err) if is_path_not_found_client_error(&err) => {
            let history_path = wire_path_from_segments(&[Value::String("history".to_owned())])?;
            let page = handle
                .read_list_fields(
                    history_path.0,
                    ReadListFieldsOpts {
                        start: 0,
                        end: Some(0),
                        fields: Vec::new(),
                        max_bytes: None,
                    },
                )
                .await
                .map_err(map_client_err)?;
            // Omit `value` so the JS renderer observes `undefined`, not `null`.
            Ok(json!({ "roomTxId": page.room_tx_id.0 }))
        }
        Err(err) => Err(map_client_err(err)),
    }
}

async fn read_doc_list_fields(
    window: &Arc<DesktopWindow>,
    input: ReadDocListFieldsParams,
) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_session_doc_id(&input.doc_id)?;
    if input.fields.len() > MAX_LIST_FIELDS {
        return Err(invalid_input("too many fields"));
    }

    let mut fields = Vec::with_capacity(input.fields.len());
    for field in input.fields {
        let path = path_to_wire(&field.path)?;
        let item_filter = if let Some(filter) = field.item_filter {
            if filter.key.len() > MAX_PATH_KEY_LEN {
                return Err(invalid_input("filter key exceeds maximum length"));
            }
            if let Some(ref vals) = filter.any_of
                && (vals.len() > MAX_FILTER_VALUES
                    || vals.iter().any(|v| v.len() > MAX_PATH_KEY_LEN))
            {
                return Err(invalid_input("invalid filter.in"));
            }
            if let Some(ref vals) = filter.none_of
                && (vals.len() > MAX_FILTER_VALUES
                    || vals.iter().any(|v| v.len() > MAX_PATH_KEY_LEN))
            {
                return Err(invalid_input("invalid filter.notIn"));
            }
            Some(ListItemFilter {
                key: filter.key,
                any_of: filter.any_of,
                none_of: filter.none_of,
            })
        } else {
            None
        };
        if field.omit.len() > MAX_OMIT_PATHS {
            return Err(invalid_input("too many omit paths"));
        }
        let mut omit = Vec::with_capacity(field.omit.len());
        for omit_path in &field.omit {
            omit.push(path_to_wire(omit_path)?);
        }
        fields.push(ListFieldSpec {
            path,
            shape: field.shape,
            item_filter,
            omit,
        });
    }

    let ws = WorkspaceId(input.workspace_id);
    window
        .authorize_session(&ws, &input.doc_id, SessionAccess::Read)
        .await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);
    let history_path = wire_path_from_segments(&[Value::String("history".to_owned())])?;
    let page = handle
        .read_list_fields(
            history_path.0,
            ReadListFieldsOpts {
                start: input.start,
                end: input.end,
                fields,
                max_bytes: None,
            },
        )
        .await
        .map_err(map_client_err)?;
    let rows = json_from_wire_value(WireValue(page.rows))?;
    Ok(json!({
        "len": page.len,
        "start": page.start,
        "rows": rows,
        "roomTxId": page.room_tx_id.0,
    }))
}

// ---------------------------------------------------------------------------
// Restricted read-only window reader for legacy local plaintext Loro history
// ---------------------------------------------------------------------------

fn validate_next_loro_window_request(req: &NextLoroHistoryRequest) -> PortResult<()> {
    if req.limit == 0 || req.limit > MAX_NEXT_LORO_WINDOW_ROWS {
        return Err(invalid_input("invalid next loro history limit"));
    }
    if let (Some(start), Some(end)) = (req.start, req.end)
        && (start > end || end - start > req.limit)
    {
        return Err(invalid_input("invalid next loro history range"));
    }
    Ok(())
}

fn plan_next_loro_request(req: &NextLoroHistoryRequest) -> PortResult<(i64, Option<i64>, bool)> {
    validate_next_loro_window_request(req)?;
    let to_i64 = |v: u64, what: &str| {
        i64::try_from(v)
            .map_err(|_| invalid_input(format!("next loro history {what} out of range")))
    };
    match (req.start, req.end) {
        (None, None) => Ok((-(req.limit as i64), None, false)),
        (None, Some(end)) => {
            let e = to_i64(end, "end")?;
            Ok((
                to_i64(end.saturating_sub(req.limit), "start")?,
                Some(e),
                end == 0,
            ))
        }
        (Some(start), None) => {
            let s = to_i64(start, "start")?;
            let end = start
                .checked_add(req.limit)
                .ok_or_else(|| invalid_input("next loro history end out of range"))?;
            Ok((s, Some(to_i64(end, "end")?), false))
        }
        (Some(start), Some(end)) => Ok((
            to_i64(start, "start")?,
            Some(to_i64(end, "end")?),
            start == end,
        )),
    }
}

fn resolve_next_loro_window_range(
    len: u64,
    req: &NextLoroHistoryRequest,
) -> PortResult<(u64, u64)> {
    let stale = || PortError::new(PortErrorKind::Conflict, "next_loro_history_range_stale");
    if len == 0 {
        return if req.start.is_some_and(|s| s > 0) || req.end.is_some_and(|e| e > 0) {
            Err(stale())
        } else {
            Ok((0, 0))
        };
    }
    match (req.start, req.end) {
        (None, None) => Ok((len.saturating_sub(req.limit), len)),
        (None, Some(end)) if end <= len => Ok((end.saturating_sub(req.limit), end)),
        (Some(start), None) if start <= len => {
            Ok((start, start.saturating_add(req.limit).min(len)))
        }
        (Some(start), Some(end)) if end <= len => Ok((start, end)),
        _ => Err(stale()),
    }
}

fn check_next_loro_workspace(window: &DesktopWindow, ws: &WorkspaceId) -> PortResult<()> {
    window.require_attached(ws)?;
    let runtime = window.runtime();
    if !is_local_workspace_id(&ws.0)
        || runtime
            .control_backend()
            .profile()
            .supports(PlatformCapability::CloudSync)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "next_loro_history_local_only",
        ));
    }
    if runtime.is_workspace_receive_halted(ws) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_upgrade_required",
        ));
    }
    if !matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Plaintext
    ) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "next_loro_history_plaintext_only",
        ));
    }
    Ok(())
}

struct LimitedByteCounter(usize);

impl std::io::Write for LimitedByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or(std::io::ErrorKind::WriteZero)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_fits_remaining<T: Serialize + ?Sized>(
    value: &T,
    remaining: usize,
) -> PortResult<Option<usize>> {
    let mut counter = LimitedByteCounter(remaining);
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => Ok(Some(counter.0)),
        Err(err) if err.io_error_kind() == Some(std::io::ErrorKind::WriteZero) => Ok(None),
        Err(_) => Err(PortError::new(
            PortErrorKind::Internal,
            "next_loro_history_encode",
        )),
    }
}

fn unpack_next_loro_rows(raw: Value, requested_len: u64) -> PortResult<(Vec<Value>, bool)> {
    let Value::Array(items) = raw else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "next_loro_history_bad_rows",
        ));
    };
    if items.len() as u64 > MAX_NEXT_LORO_WINDOW_ROWS {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "next_loro_history_row_limit_exceeded",
        ));
    }
    let bad_cells = || PortError::new(PortErrorKind::Internal, "next_loro_history_bad_row_cells");
    let mut rows = Vec::with_capacity(items.len());
    let mut remaining = MAX_NEXT_LORO_WINDOW_BYTES as usize;
    let mut truncated = (items.len() as u64) < requested_len;
    for row in items {
        // Each projected row is `[[entry]]` or `[[]]` when absent.
        let entry = match row {
            Value::Array(mut cells) if !cells.is_empty() => match cells.swap_remove(0) {
                Value::Array(values) => values.into_iter().next().unwrap_or(Value::Null),
                _ => return Err(bad_cells()),
            },
            _ => return Err(bad_cells()),
        };
        // Never exceed the window byte budget: the engine pushes a row before checking `max_bytes`.
        let Some(next_remaining) = json_fits_remaining(&entry, remaining)? else {
            if rows.is_empty() {
                return Err(PortError::with_code(
                    lody_ports::ErrorCode::HistoryBudgetExceeded,
                    "next_loro_history_budget_exceeded",
                ));
            }
            truncated = true;
            break;
        };
        remaining = next_remaining;
        rows.push(entry);
    }
    Ok((rows, truncated))
}

impl DesktopWindow {
    /// Reads one bounded slice of a legacy local plaintext Loro session's `history` list
    /// in a single `read_list_fields` request (using negative `start = -limit` for tail reads
    /// and `fields = []` when `start == end` as a zero-body probe), capped at 64 rows / 512 KiB.
    /// Callers must enforce explicit `historyBackend == "loro"` via Meta double-auth before and after.
    pub async fn next_loro_history_window(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        session_id: &SessionId,
        req: NextLoroHistoryRequest,
    ) -> PortResult<NextLoroHistoryWindow> {
        validate_id(&ws.0, "workspaceId")?;
        validate_id(&session_id.0, "sessionId")?;
        if session_id.0.starts_with("ps1_") {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "next_loro_history_forbidden",
            ));
        }
        let (req_start, req_end, is_empty_probe) = plan_next_loro_request(&req)?;
        check_next_loro_workspace(self, ws)?;

        let doc_id = format!("{SESSION_DOC_PREFIX}{}", session_id.0);
        validate_session_doc_id(&doc_id)?;
        self.authorize_session(ws, &doc_id, SessionAccess::Read)
            .await?;

        let ns = self.runtime().open_namespace(ws).await?;
        let handle = doc_handle_for(&ns, &doc_id);
        let history_path = wire_path_from_segments(&[Value::String("history".to_owned())])?;
        let (fields, max_bytes) = if is_empty_probe {
            (Vec::new(), None)
        } else {
            let empty_path = wire_path_from_segments(&[])?;
            (
                vec![ListFieldSpec {
                    path: empty_path,
                    shape: false,
                    item_filter: None,
                    omit: Vec::new(),
                }],
                Some(MAX_NEXT_LORO_WINDOW_BYTES),
            )
        };
        let page = handle
            .read_list_fields(
                history_path.0,
                ReadListFieldsOpts {
                    start: req_start,
                    end: req_end,
                    fields,
                    max_bytes,
                },
            )
            .await
            .map_err(map_client_err)?;
        let rev_changed = || {
            PortError::new(
                PortErrorKind::Conflict,
                "next_loro_history_revision_changed",
            )
        };
        if req
            .expected_room_tx_id
            .is_some_and(|e| e != page.room_tx_id.0)
        {
            return Err(rev_changed());
        }
        let (expected_start, expected_end) = resolve_next_loro_window_range(page.len, &req)?;
        if page.start != expected_start {
            return Err(rev_changed());
        }
        let (rows, truncated) = if is_empty_probe || expected_start == expected_end {
            (Vec::new(), false)
        } else {
            let requested_len = expected_end - expected_start;
            let (rows, truncated) =
                unpack_next_loro_rows(json_from_wire_value(WireValue(page.rows))?, requested_len)?;
            if rows.len() as u64 > requested_len {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "next_loro_history_row_limit_exceeded",
                ));
            }
            (rows, truncated)
        };
        let actual_end = expected_start.saturating_add(rows.len() as u64);
        check_next_loro_workspace(self, ws)?;
        self.authorize_session(ws, &doc_id, SessionAccess::Read)
            .await?;
        Ok(NextLoroHistoryWindow {
            len: page.len,
            start: expected_start,
            end: actual_end,
            room_tx_id: page.room_tx_id.0,
            rows,
            truncated,
        })
    }
}

async fn observe_doc_paths(
    window: &Arc<DesktopWindow>,
    input: ObserveDocPathsParams,
) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_session_doc_id(&input.doc_id)?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;

    let ws = WorkspaceId(input.workspace_id);
    window
        .authorize_session(&ws, &input.doc_id, SessionAccess::Read)
        .await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);

    let guard = window.register_observation(obs_id.clone())?;
    let cancel = guard.token().clone();

    let mut obs = handle.observe_paths();
    let mut buffered_deltas: Vec<DocPathDelta> = Vec::new();
    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "desktop window closed",
                ));
            }
            ev = obs.next() => ev,
        };
        match next {
            Some(Observed::Snapshot(_)) => break,
            Some(Observed::Delta(delta)) => buffered_deltas.push(delta),
            Some(Observed::Invalidated) => buffered_deltas.clear(),
            None => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!(
                        "doc '{}' path observation closed before initial baseline",
                        input.doc_id
                    ),
                ));
            }
        }
    }

    if cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }

    push_doc_paths_reset(window, obs_id.as_str());
    for delta in buffered_deltas {
        push_doc_paths_changes(window, obs_id.as_str(), delta);
    }

    let win = Arc::clone(window);
    let doc_id = input.doc_id;
    let allowed = move |window: Arc<DesktopWindow>| {
        let (ws, doc_id) = (ws.clone(), doc_id.clone());
        async move {
            window
                .authorize_session(&ws, &doc_id, SessionAccess::Read)
                .await
        }
    };
    window.spawn_observation_while_allowed(guard, DesktopChannel::DocPaths, allowed, async move {
        while let Some(event) = obs.next().await {
            match event {
                Observed::Snapshot(_) | Observed::Invalidated => {
                    push_doc_paths_reset(&win, obs_id.as_str());
                }
                Observed::Delta(delta) => {
                    push_doc_paths_changes(&win, obs_id.as_str(), delta);
                }
            }
        }
    });

    Ok(Value::Null)
}

async fn apply_doc_patch(
    window: &Arc<DesktopWindow>,
    input: ApplyDocPatchParams,
) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_session_doc_id(&input.doc_id)?;
    if input.ops.is_empty() || input.ops.len() > MAX_PATCH_OPS {
        return Err(invalid_input("ops must have between 1 and 256 items"));
    }
    for op in &input.ops {
        match op {
            PatchOpInput::Set { path, .. } | PatchOpInput::Unset { path } => validate_path(path)?,
            PatchOpInput::ArrSplice { path, items, .. } => {
                validate_path(path)?;
                if items.len() > 64 {
                    return Err(invalid_input("arr_splice items exceeds maximum length"));
                }
            }
            PatchOpInput::Move { from, to } => {
                validate_path(from)?;
                validate_path(to)?;
            }
        }
    }

    let ws = WorkspaceId(input.workspace_id);
    window
        .authorize_session(&ws, &input.doc_id, SessionAccess::Write)
        .await?;
    let Some(user_id) = window.acting_user_id(&ws).await else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "native_meta_scope_denied",
        ));
    };
    authorize_session_patch(&input.ops, &user_id)?;

    let ops_json = serde_json::to_value(&input.ops)
        .map_err(|err| PortError::from_source(PortErrorKind::InvalidInput, err.to_string(), err))?;
    let wire_patch = wire_patch_from_ops(ops_json)?;
    let precondition = match input.precondition {
        PatchPreconditionInput::Rebase { base_room_tx_id } => WritePrecondition::Rebase {
            base_room_tx_id: TxId(base_room_tx_id),
        },
        PatchPreconditionInput::Cas {
            expected_room_tx_id,
        } => WritePrecondition::Cas {
            expected_room_tx_id: TxId(expected_room_tx_id),
        },
    };

    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);
    if let Err(err) = handle.apply_patch(wire_patch.0, Some(precondition)).await {
        return Err(match err {
            ClientError::Rpc(RepoError::PreconditionFailed { .. }) => {
                PortError::new(PortErrorKind::Conflict, "native_doc_write_conflict")
            }
            ClientError::Indeterminate(_) | ClientError::Closed => {
                PortError::new(PortErrorKind::Unavailable, "native_doc_write_indeterminate")
            }
            other => map_client_err(other),
        });
    }
    window.edited(&ws, doc_room(&input.doc_id));

    let causal = handle
        .inspect_causal(InspectCausalOpts::default())
        .await
        .map_err(map_client_err)?;
    Ok(json!({ "frontiers": causal.frontiers }))
}

async fn session_version(
    window: &Arc<DesktopWindow>,
    input: SessionVersionParams,
) -> PortResult<Value> {
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_session_doc_id(&input.doc_id)?;

    let ws = WorkspaceId(input.workspace_id);
    window
        .authorize_session(&ws, &input.doc_id, SessionAccess::Read)
        .await?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let handle = doc_handle_for(&ns, &input.doc_id);

    let pulled = if let Some(remote_id) = window.runtime().effective_remote_id_for(&ws) {
        match ns
            .sync_rooms(vec![RoomKey::doc(&input.doc_id)], Some(&remote_id), true)
            .await
        {
            Ok(report) => report.blocked_rooms == 0,
            Err(_) => false,
        }
    } else {
        true
    };

    if pulled
        && let Ok(meta) = ns.meta().read(ReadMode::LocalOnly).await
        && meta.docs.get(&input.doc_id).is_some_and(|row| row.deleted)
    {
        return Ok(json!({
            "pulled": true,
            "version": {},
            "deleted": true,
        }));
    }

    match handle.inspect_causal(InspectCausalOpts::default()).await {
        Ok(causal) => Ok(json!({
            "pulled": pulled,
            "version": causal.version,
            "deleted": false,
        })),
        Err(ClientError::Rpc(RepoError::RoomNotFound(_))) => {
            if pulled
                && let Ok(meta) = ns.meta().read(ReadMode::LocalOnly).await
                && meta.docs.get(&input.doc_id).is_some_and(|row| row.deleted)
            {
                return Ok(json!({
                    "pulled": true,
                    "version": {},
                    "deleted": true,
                }));
            }
            Ok(json!({
                "pulled": false,
                "version": {},
                "deleted": false,
            }))
        }
        Err(err) => Err(map_client_err(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_workspace::test_support::{TestAccess, TestHarness};
    use loro::LoroDoc;
    use std::collections::HashSet;

    #[test]
    fn doc_id_classifiers_match_contract() {
        assert!(is_native_session_doc_id("session-abc"));
        assert!(!is_native_session_doc_id("session-"));
        assert!(!is_native_session_doc_id("session-comment-abc"));
        assert!(is_native_schedule_doc_id("schedule-1"));
        assert!(is_native_preview_comment_doc_id("preview-comment-1"));
        assert!(is_native_shortcut_doc_id("ws-1:shortcut:body-1"));
        assert!(is_native_shared_shortcut_doc_id("ws-1:shortcut:body-1"));
        assert!(is_native_shortcut_doc_id("shortcut-working:s1"));
        assert!(!is_native_shared_shortcut_doc_id("shortcut-working:s1"));
        assert!(is_native_today_doc_id("today-user%3A1-2026-12-24"));
        assert!(!is_native_today_doc_id("today-user-2026-02-30"));
        assert!(!is_native_today_doc_id("today-user-notadate"));
        assert!(is_native_replica_doc_id("schedule-1"));
        assert!(is_native_replica_doc_id("preview-comment-1"));
        assert!(is_native_replica_doc_id("ws-1:shortcut:body-1"));
        assert!(is_native_replica_doc_id("today-user1-2026-12-24"));
        assert!(!is_native_replica_doc_id("session-abc"));
    }

    #[tokio::test]
    async fn apply_doc_patch_refuses_disallowed_roots_and_other_users_receipts() {
        let harness = TestHarness::new().await;
        let access = Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::from(["s1".to_owned()]),
            true,
        ));
        let window = harness.window_with_access(access);

        // Disallowed root (`control` is not in WRITABLE_ROOTS).
        let err = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{ "op": "set", "path": ["control", "mode"], "value": "auto" }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect_err("disallowed root must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_patch_denied:root");

        // Receipt for another user must be refused.
        let err = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{
                        "op": "set",
                        "path": ["humanInputReceipts", "turn-1"],
                        "value": { "userId": "user-2" }
                    }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect_err("other user's receipt must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_patch_denied:receipt_user");

        // Unsetting a receipt must be refused.
        let err = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{ "op": "unset", "path": ["humanInputReceipts", "turn-1"] }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect_err("unset on receipt must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_patch_denied:receipt_op");

        // Extra field on receipt object must be refused.
        let err = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{
                        "op": "set",
                        "path": ["humanInputReceipts", "turn-1"],
                        "value": { "userId": "user-1", "extra": true }
                    }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect_err("receipt with extra keys must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_patch_denied:receipt_user");

        // Own receipt succeeds.
        let ok = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{
                        "op": "set",
                        "path": ["humanInputReceipts", "turn-1"],
                        "value": { "userId": "user-1" }
                    }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect("own receipt patch should succeed");
        assert!(ok.get("frontiers").is_some());
    }

    #[tokio::test]
    async fn apply_doc_patch_stale_cas_returns_native_doc_write_conflict() {
        let harness = TestHarness::new().await;
        let access = Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::from(["s1".to_owned()]),
            true,
        ));
        let window = harness.window_with_access(access);

        // First write advances room_tx_id.
        window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{ "op": "set", "path": ["cancelRequest", "reason"], "value": "stop" }],
                    "precondition": { "mode": "rebase", "base_room_tx_id": 0 }
                }),
            )
            .await
            .expect("initial patch");

        // Stale CAS expected_room_tx_id = 0 must return Conflict("native_doc_write_conflict").
        let err = window
            .execute(
                "applyDocPatch",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "session-s1",
                    "ops": [{ "op": "set", "path": ["cancelRequest", "reason"], "value": "again" }],
                    "precondition": { "mode": "cas", "expected_room_tx_id": 0 }
                }),
            )
            .await
            .expect_err("stale CAS must conflict");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(err.message, "native_doc_write_conflict");
    }

    #[tokio::test]
    async fn open_doc_with_since_sends_only_newer_changes() {
        let harness = TestHarness::new().await;
        let access = Arc::new(TestAccess::allowing("user-1", HashSet::new(), true));
        let window = harness.window_with_access(access);

        // Build v1 and v2 of a schedule LoroDoc.
        let source = LoroDoc::new();
        source.set_peer_id(42).expect("peer id");
        source
            .get_map("definition")
            .insert("title", "v1")
            .expect("insert v1");
        source.commit();
        let v1_bytes = source
            .export(loro::ExportMode::Snapshot)
            .expect("export v1");
        let v1_vv = source.oplog_vv();
        let since: BTreeMap<String, i32> = v1_vv
            .iter()
            .map(|(&peer, &ctr)| (peer.to_string(), ctr))
            .collect();

        source
            .get_map("definition")
            .insert("title", "v2")
            .expect("insert v2");
        source.commit();
        let v2_update = source
            .export(loro::ExportMode::updates(&v1_vv))
            .expect("export delta");

        // Commit both updates to the engine.
        window
            .execute(
                "commitDoc",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "schedule-1",
                    "updates": [encode_bytes(&v1_bytes), encode_bytes(&v2_update)],
                }),
            )
            .await
            .expect("commitDoc");

        // Open with `since = v1_vv` -> initial event must have `delta: true` and contain only ops after v1.
        let obs_id = "11111111-1111-4111-8111-111111111111";
        window
            .execute(
                "openDoc",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "schedule-1",
                    "observationId": obs_id,
                    "since": since,
                }),
            )
            .await
            .expect("openDoc with since");

        let events = harness.take_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].channel, DesktopChannel::Doc);
        assert_eq!(events[0].payload["observationId"], obs_id);
        assert_eq!(events[0].payload["event"]["kind"], "snapshot");
        assert_eq!(events[0].payload["event"]["delta"], true);

        let delta_wire: WireBytes =
            serde_json::from_value(events[0].payload["event"]["file"].clone())
                .expect("decode file bytes");
        // Importing the delta onto a fresh empty doc would fail to reconstruct v1 or be smaller than snapshot,
        // and importing it onto a v1 replica must advance the replica to "v2".
        let replica = LoroDoc::new();
        replica.import(&v1_bytes).expect("import v1");
        assert_eq!(
            replica
                .get_map("definition")
                .get("title")
                .and_then(|v| v.into_value().ok())
                .and_then(|v| v.into_string().ok())
                .as_deref()
                .map(String::as_str),
            Some("v1")
        );
        replica.import(&delta_wire.0).expect("import delta");
        assert_eq!(
            replica
                .get_map("definition")
                .get("title")
                .and_then(|v| v.into_value().ok())
                .and_then(|v| v.into_string().ok())
                .as_deref()
                .map(String::as_str),
            Some("v2")
        );
        // Verify the delta is strictly smaller / does not carry v1's op by importing into an empty doc:
        // Loro only applies ops whose dependencies are met, so v2-only updates won't set title on an empty doc.
        let empty = LoroDoc::new();
        drop(empty.import(&delta_wire.0));
        assert_ne!(
            empty
                .get_map("definition")
                .get("title")
                .and_then(|v| v.into_value().ok())
                .and_then(|v| v.into_string().ok())
                .as_deref()
                .map(String::as_str),
            Some("v1")
        );
    }

    /// Domain assumption: the local Agent acts on what the user does in a window, so every window
    /// edit is announced to it.
    #[tokio::test]
    async fn an_edit_from_a_window_is_announced_to_the_local_agent() {
        let harness = TestHarness::new().await;
        let window = harness.window_with_access(Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::new(),
            true,
        )));
        let mut edits = window.runtime().local_edits();
        let doc = LoroDoc::new();
        doc.get_map("definition")
            .insert("title", "nightly")
            .expect("insert");
        doc.commit();

        window
            .execute(
                "commitDoc",
                json!({
                    "workspaceId": harness.ws_id(),
                    "docId": "schedule-1",
                    "updates": [encode_bytes(
                        &doc.export(loro::ExportMode::Snapshot).expect("export"),
                    )],
                }),
            )
            .await
            .expect("commitDoc");

        assert_eq!(
            edits.try_recv().expect("announced"),
            (
                WorkspaceId(harness.ws_id().to_owned()),
                DataPlaneRoom::Doc {
                    doc_id: "schedule-1".to_owned()
                }
            )
        );
    }

    /// Domain assumption: a Session that is no longer shared disappears from an open page.
    #[tokio::test]
    async fn losing_access_ends_an_open_session_observation() {
        let harness = TestHarness::new().await;
        let access = Arc::new(TestAccess::allowing(
            "user-1",
            HashSet::from(["s1".to_owned()]),
            true,
        ));
        let window = harness.window_with_access(Arc::clone(&access));
        let obs_id = "11111111-1111-4111-8111-111111111111";
        let shown = Arc::new(tokio::sync::Notify::new());
        let still_running = Arc::downgrade(&shown);
        let target = WorkspaceId(harness.ws_id().to_owned());
        window
            .observe_while_allowed(
                DesktopChannel::DocPaths,
                obs_id,
                move |window| {
                    let ws = target.clone();
                    async move {
                        window
                            .authorize_session(&ws, "session-s1", SessionAccess::Read)
                            .await
                    }
                },
                async move { shown.notified().await },
            )
            .expect("observe");

        let ws = WorkspaceId(harness.ws_id().to_owned());
        window.access.invalidate_workspace(&ws);
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        assert!(harness.take_events().is_empty(), "still shared");
        assert!(still_running.upgrade().is_some());

        access.revoke_read_on_recheck("s1");
        window.access.invalidate_workspace(&ws);
        while still_running.upgrade().is_some() {
            tokio::task::yield_now().await;
        }
        let events = harness.take_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].payload["observationId"], obs_id);
        assert_eq!(events[0].payload["event"]["kind"], "reset");
    }

    #[tokio::test]
    async fn next_loro_history_window_reads_tail_and_older_pages_from_session_doc() {
        use crate::desktop_workspace::test_support::{
            StubControlBackend, StubHostBridge, spawn_duplex_repo_server, test_server_profile,
        };
        use crate::e2ee::PlaintextStubE2eeEngine;
        use crate::port::{ClientStartConfig, LodyClientPort};
        use crate::rooms::wire_value_from_json;
        use crate::runtime::LodyClientRuntime;
        use lody_ports::VirtualClock;
        use loro::{ExportMode, LoroMap, LoroValue};
        use loro_repo_client::loro_repo_types::{ClientRequest, RpcResult, ServerMessage};

        fn loro_to_json(val: &LoroValue) -> Value {
            match val {
                LoroValue::Null | LoroValue::Container(_) => Value::Null,
                LoroValue::Bool(b) => Value::Bool(*b),
                LoroValue::I64(i) => json!(i),
                LoroValue::Double(f) => json!(f),
                LoroValue::String(s) => Value::String(s.to_string()),
                LoroValue::Binary(b) => encode_bytes(b.as_slice()),
                LoroValue::List(a) => Value::Array(a.iter().map(loro_to_json).collect()),
                LoroValue::Map(m) => Value::Object(
                    m.iter()
                        .map(|(k, v)| (k.clone(), loro_to_json(v)))
                        .collect(),
                ),
            }
        }

        let seeded = LoroDoc::new();
        let history = seeded.get_list("history");
        for i in 0..5 {
            let entry = history.push_container(LoroMap::new()).expect("entry");
            entry.insert("id", format!("m{i}")).expect("id");
            entry
                .insert("role", if i % 2 == 0 { "user" } else { "assistant" })
                .expect("role");
            entry.insert("text", format!("msg-{i}")).expect("text");
        }
        seeded.commit();
        let server_doc = LoroDoc::new();
        server_doc
            .import(&seeded.export(ExportMode::Snapshot).expect("snapshot"))
            .expect("import");

        let room_tx_id = 7u64;
        let recorded = Arc::new(parking_lot::Mutex::new(Vec::<(
            Value,
            i64,
            Option<i64>,
            Vec<Value>,
            Option<u32>,
        )>::new()));
        let recorded_srv = Arc::clone(&recorded);
        let unexpected = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let unexpected_srv = Arc::clone(&unexpected);
        let duplex_srv = spawn_duplex_repo_server(256 * 1024, move |env, out_tx| {
            let req_id = env.req_id;
            let msg = match env.request {
                // Runtime startup also requests workspace presence and Meta changes.
                // This fixture only serves the session document.
                ClientRequest::EphemeralSubscribe { room, .. }
                | ClientRequest::FlockSubscribeChanges { room, .. }
                | ClientRequest::FlockScanPage { room, .. }
                    if room.id == "meta" || room.id == "lw_local_loro:wf:workspace" =>
                {
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::Unsupported("workspace subscriptions".into()),
                    }
                }
                ClientRequest::CreateRoom { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(room_tx_id),
                        receiving_held: false,
                    },
                },
                ClientRequest::DocReadListFields {
                    room,
                    list,
                    start,
                    end,
                    fields,
                    max_bytes,
                    ..
                } if room.id == "session-s1" => {
                    let list_json = serde_json::to_value(&list).expect("list");
                    let field_paths: Vec<Value> = fields
                        .iter()
                        .map(|f| serde_json::to_value(&f.path).expect("path"))
                        .collect();
                    recorded_srv.lock().push((
                        list_json.clone(),
                        start,
                        end,
                        field_paths,
                        max_bytes,
                    ));
                    if list_json != json!(["history"]) {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::InvalidQuery("path is not a list".into()),
                        }
                    } else {
                        let Value::Array(items) =
                            loro_to_json(&server_doc.get_list("history").get_deep_value())
                        else {
                            panic!("expected history array");
                        };
                        let len = items.len();
                        let position = |at: i64| -> usize {
                            let at = if at < 0 { len as i64 + at } else { at };
                            at.clamp(0, len as i64) as usize
                        };
                        let from = position(start);
                        let to = end.map(position).unwrap_or(len).max(from);
                        let rows: Vec<Value> = items[from..to]
                            .iter()
                            .map(|e| {
                                if fields.is_empty() {
                                    json!([])
                                } else {
                                    json!([[e]])
                                }
                            })
                            .collect();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocListFields {
                                tx_id: TxId(room_tx_id),
                                room_tx_id: TxId(room_tx_id),
                                len: len as u64,
                                start: from as u64,
                                rows: wire_value_from_json(&Value::Array(rows)).expect("rows"),
                                item_filters: false,
                            },
                        }
                    }
                }
                other => {
                    // Return a response even on failure. A panic in the detached server
                    // would strand the reader waiting for the unanswered request.
                    unexpected_srv.lock().push(format!("{other:?}"));
                    ServerMessage::Err {
                        req_id,
                        error: RepoError::Unsupported("unexpected fixture request".into()),
                    }
                }
            };
            drop(out_tx.send(msg));
        });

        let ws = WorkspaceId("lw_local_loro".to_owned());
        let base_dir = std::env::temp_dir().join(format!(
            "lody-loro-win-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&base_dir).expect("temp dir");
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("pin");
        let profile = test_server_profile("inst-loro-win", None);
        let runtime = Arc::new(LodyClientRuntime::new(
            duplex_srv.repo_client,
            Arc::new(StubControlBackend::new(profile.clone(), "local:u1")),
            Arc::new(StubHostBridge),
            e2ee,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: base_dir.clone(),
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: true,
            })
            .await
            .expect("start");
        let window = Arc::new(DesktopWindow::with_test_access(
            runtime,
            Arc::new(|_| {}),
            Arc::new(TestAccess::allowing(
                "local:u1",
                HashSet::from(["s1".to_owned()]),
                true,
            )),
        ));
        let sid = SessionId("s1".to_owned());
        let tail = window
            .next_loro_history_window(
                &ws,
                &sid,
                NextLoroHistoryRequest {
                    start: None,
                    end: None,
                    limit: 3,
                    expected_room_tx_id: None,
                },
            )
            .await
            .expect("tail");
        assert_eq!(
            (
                tail.len,
                tail.start,
                tail.end,
                tail.room_tx_id,
                tail.truncated
            ),
            (5, 2, 5, 7, false)
        );
        assert_eq!(
            tail.rows
                .iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["m2", "m3", "m4"]
        );

        let older = window
            .next_loro_history_window(
                &ws,
                &sid,
                NextLoroHistoryRequest {
                    start: None,
                    end: Some(tail.start),
                    limit: 3,
                    expected_room_tx_id: Some(tail.room_tx_id),
                },
            )
            .await
            .expect("older");
        assert_eq!(
            (
                older.len,
                older.start,
                older.end,
                older.room_tx_id,
                older.truncated
            ),
            (5, 0, 2, 7, false)
        );
        assert_eq!(
            older
                .rows
                .iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["m0", "m1"]
        );

        let after = window
            .next_loro_history_window(
                &ws,
                &sid,
                NextLoroHistoryRequest {
                    start: Some(1),
                    end: None,
                    limit: 3,
                    expected_room_tx_id: Some(tail.room_tx_id),
                },
            )
            .await
            .expect("after");
        assert_eq!(
            (
                after.len,
                after.start,
                after.end,
                after.room_tx_id,
                after.truncated
            ),
            (5, 1, 4, 7, false)
        );
        assert_eq!(
            after
                .rows
                .iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["m1", "m2", "m3"]
        );

        let probe = window
            .next_loro_history_window(
                &ws,
                &sid,
                NextLoroHistoryRequest {
                    start: Some(0),
                    end: Some(0),
                    limit: 1,
                    expected_room_tx_id: Some(tail.room_tx_id),
                },
            )
            .await
            .expect("probe");
        assert_eq!(
            (
                probe.len,
                probe.start,
                probe.end,
                probe.room_tx_id,
                probe.truncated
            ),
            (5, 0, 0, 7, false)
        );
        assert!(probe.rows.is_empty());

        assert_eq!(
            *recorded.lock(),
            vec![
                (
                    json!(["history"]),
                    -3,
                    None,
                    vec![json!([])],
                    Some(MAX_NEXT_LORO_WINDOW_BYTES)
                ),
                (
                    json!(["history"]),
                    0,
                    Some(2),
                    vec![json!([])],
                    Some(MAX_NEXT_LORO_WINDOW_BYTES)
                ),
                (
                    json!(["history"]),
                    1,
                    Some(4),
                    vec![json!([])],
                    Some(MAX_NEXT_LORO_WINDOW_BYTES)
                ),
                (json!(["history"]), 0, Some(0), vec![], None),
            ]
        );
        let err = window
            .next_loro_history_window(
                &ws,
                &sid,
                NextLoroHistoryRequest {
                    start: None,
                    end: Some(2),
                    limit: 3,
                    expected_room_tx_id: Some(tail.room_tx_id + 1),
                },
            )
            .await
            .expect_err("stale revision rejected");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(recorded.lock().len(), 5);
        assert_eq!(*unexpected.lock(), Vec::<String>::new());
        duplex_srv.server_task.abort();
        drop(std::fs::remove_dir_all(&base_dir));
    }

    #[test]
    fn unpack_next_loro_rows_caps_overshoot_and_rejects_oversized_first_row() {
        let budget = MAX_NEXT_LORO_WINDOW_BYTES as usize;
        let big = json!({ "text": "x".repeat(budget) });
        let err = unpack_next_loro_rows(json!([[[big]]]), 1).expect_err("oversized first row");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(err.message, "next_loro_history_budget_exceeded");

        let small = json!({ "id": "m0" });
        let overshoot = json!({ "text": "y".repeat(budget) });
        let (rows, truncated) =
            unpack_next_loro_rows(json!([[[small]], [[overshoot]]]), 2).expect("trim trailing row");
        assert!(truncated);
        assert_eq!(rows, vec![json!({ "id": "m0" })]);

        // Exact boundary fits with 0 bytes left; 1 byte less aborts early; serialize errors propagate.
        let exact = json!({ "a": 1 });
        let exact_len = serde_json::to_vec(&exact).expect("encode").len();
        assert_eq!(
            json_fits_remaining(&exact, exact_len).expect("fit"),
            Some(0)
        );
        assert_eq!(
            json_fits_remaining(&exact, exact_len - 1).expect("over"),
            None
        );

        struct FailingSerialize;
        impl Serialize for FailingSerialize {
            fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
                Err(serde::ser::Error::custom("boom"))
            }
        }
        let enc_err = json_fits_remaining(&FailingSerialize, 1024).expect_err("encode failure");
        assert_eq!(enc_err.kind, PortErrorKind::Internal);
        assert_eq!(enc_err.message, "next_loro_history_encode");
    }
}
