//! Named Flock documents, the file index view and Prompt Shortcut sync.

use super::access::SessionAccess;
use super::docs::is_native_shortcut_doc_id;
use super::{
    DesktopChannel, DesktopWindow, ObservationId, WireBytes, encode_bytes, params, unsupported,
    validate_id,
};
use crate::e2ee::VerifiedNamespaceEncryption;
use crate::error::map_client_err;
use crate::rooms::{DEFAULT_REMOTE_ID, json_from_wire_value, workspace_flock_id};
use crate::runtime::LodyClientRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use lody_ports::{DataPlaneRoom, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockEntry, FlockReadBudget, FlockRegisterEntry, FlockStateEntry,
    RemoteHealthState, RoomKey, RpcResult, TxId, WireValue,
};
use loro_repo_client::{Namespace, Observed, ReadMode};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

const MAX_FLOCK_COMMIT_PAYLOADS: usize = 64;
const MAX_FLOCK_COMMIT_BYTES: usize = 8 * 1024 * 1024;
const MAX_REMOTE_WAIT_MS: u64 = 5 * 60_000;
const SHORTCUT_SYNC_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_WAIT_POLL_INTERVAL: Duration = Duration::from_secs(1);

const LOCAL_SHORTCUT_LEDGER_PREFIX: &str = "shortcut-local:";

/// Matches JavaScript `encodeURIComponent`: leaves `A-Z a-z 0-9 - _ . ! ~ * ' ( )` unencoded.
const URI_COMPONENT_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenFlockParams {
    workspace_id: String,
    flock_doc_id: String,
    observation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitFlockParams {
    workspace_id: String,
    flock_doc_id: String,
    payloads: Vec<WireBytes>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObserveFileIndexParams {
    workspace_id: String,
    flock_doc_id: String,
    observation_id: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ShortcutRoomParam {
    Flock { id: String },
    LoroDoc { id: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SyncShortcutRoomParams {
    workspace_id: String,
    room: ShortcutRoomParam,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WaitForContentRemoteParams {
    workspace_id: String,
    timeout_ms: u64,
}

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "openFlockDoc" => open_flock_doc(window, payload).await,
        "commitFlockDoc" => commit_flock_doc(window, payload).await,
        "observeFileIndex" => observe_file_index(window, payload).await,
        "syncShortcutRoom" => sync_shortcut_room(window, payload).await,
        "waitForContentRemote" => wait_for_content_remote(window, payload).await,
        _ => Err(unsupported(action)),
    }
}

// ---------------------------------------------------------------------------
// Room ID classification (mirrors packages/shared/src/native-workspace-meta-ipc.ts)
// ---------------------------------------------------------------------------

fn has_prefix(value: &str, prefix: &str) -> bool {
    value.starts_with(prefix) && value.len() > prefix.len()
}

pub(super) fn encode_uri_component(value: &str) -> String {
    utf8_percent_encode(value, URI_COMPONENT_SET).to_string()
}

fn shortcut_ledger_prefix(workspace_id: &str) -> String {
    format!(
        "{LOCAL_SHORTCUT_LEDGER_PREFIX}{}:",
        encode_uri_component(workspace_id)
    )
}

pub(super) fn is_native_shortcut_flock_doc_id(workspace_id: &str, flock_doc_id: &str) -> bool {
    flock_doc_id == format!("{}:shortcut-index", encode_uri_component(workspace_id))
        || has_prefix(flock_doc_id, &shortcut_ledger_prefix(workspace_id))
}

fn is_native_shared_shortcut_flock(flock_doc_id: &str) -> bool {
    flock_doc_id.ends_with(":shortcut-index")
}

/// Parses `<ws>:fi:<session>` or `<ws>:fis:<session>` into `(workspace_id, session_id)`.
fn parse_file_index_flock_doc_id(flock_doc_id: &str) -> Option<(&str, &str)> {
    let mut parts = flock_doc_id.split(':');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(ws), Some("fi" | "fis"), Some(sid), None) if !ws.is_empty() && !sid.is_empty() => {
            Some((ws, sid))
        }
        _ => None,
    }
}

pub(super) fn file_index_session_doc_id(workspace_id: &str, flock_doc_id: &str) -> Option<String> {
    let (ws, sid) = parse_file_index_flock_doc_id(flock_doc_id)?;
    (ws == workspace_id).then(|| format!("session-{sid}"))
}

pub(super) fn is_native_file_index_flock_doc_id(workspace_id: &str, flock_doc_id: &str) -> bool {
    file_index_session_doc_id(workspace_id, flock_doc_id).is_some()
}

pub(super) fn is_bot_workspace_flock_doc_id(workspace_id: &str, flock_doc_id: &str) -> bool {
    if flock_doc_id == format!("{workspace_id}:br") || flock_doc_id == format!("{workspace_id}:ba")
    {
        return true;
    }
    let prefix = format!("{workspace_id}:bot:");
    let Some(key) = flock_doc_id.strip_prefix(&prefix) else {
        return false;
    };
    !key.is_empty()
        && key.len() <= 320
        && key.len() % 4 != 1
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(super) fn is_native_flock_doc_id(workspace_id: &str, flock_doc_id: &str) -> bool {
    let machine_prefix = format!("{workspace_id}:mf:");
    flock_doc_id == format!("{workspace_id}:wf:workspace")
        || flock_doc_id == format!("{workspace_id}:sr")
        || has_prefix(flock_doc_id, &machine_prefix)
        || flock_doc_id == format!("{workspace_id}:dn")
        || is_native_shortcut_flock_doc_id(workspace_id, flock_doc_id)
        || is_native_file_index_flock_doc_id(workspace_id, flock_doc_id)
        || is_bot_workspace_flock_doc_id(workspace_id, flock_doc_id)
}

fn scope_denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "native_meta_scope_denied")
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

async fn open_flock_doc(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: OpenFlockParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_id(&input.flock_doc_id, "flockDocId")?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;

    if is_native_file_index_flock_doc_id(&input.workspace_id, &input.flock_doc_id)
        || !is_native_flock_doc_id(&input.workspace_id, &input.flock_doc_id)
    {
        return Err(scope_denied());
    }

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let flock = ns.flock(&input.flock_doc_id);

    let (ready_tx, ready_rx) = oneshot::channel::<PortResult<()>>();
    let window_for_task = Arc::clone(window);
    let guard = window.register_observation(obs_id.clone())?;

    window.spawn_observation(guard, async move {
        let mut ready_tx = Some(ready_tx);
        let mut obs = flock.observe_registers();
        if let Err(err) = obs.ready().await {
            if let Some(tx) = ready_tx.take() {
                drop(tx.send(Err(map_client_err(err))));
            }
            return;
        }

        let mut last_snapshot_room_tx_id = TxId::ZERO;
        let mut delivered_first = false;

        while let Some(event) = obs.next().await {
            match event {
                Observed::Snapshot(_snap) => match flock.export_raw().await {
                    Ok(raw) => {
                        last_snapshot_room_tx_id = raw.room_tx_id;
                        let mut map = Map::new();
                        map.insert(
                            "event".to_owned(),
                            json!({
                                "kind": "snapshot",
                                "file": encode_bytes(&raw.bytes),
                            }),
                        );
                        window_for_task.push(DesktopChannel::Flock, obs_id.as_str(), map);
                        delivered_first = true;
                        if let Some(tx) = ready_tx.take() {
                            drop(tx.send(Ok(())));
                        }
                    }
                    Err(err) => {
                        if let Some(tx) = ready_tx.take() {
                            drop(tx.send(Err(map_client_err(err))));
                            return;
                        }
                        let mut map = Map::new();
                        map.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                        window_for_task.push(DesktopChannel::Flock, obs_id.as_str(), map);
                    }
                },
                Observed::Delta(delta) => {
                    if !delivered_first || delta.room_tx_id <= last_snapshot_room_tx_id {
                        continue;
                    }
                    if delta.registers.is_empty() {
                        continue;
                    }
                    match encode_registers(&delta.registers) {
                        Ok(registers) => {
                            let mut map = Map::new();
                            map.insert(
                                "event".to_owned(),
                                json!({
                                    "kind": "changes",
                                    "registers": registers,
                                }),
                            );
                            window_for_task.push(DesktopChannel::Flock, obs_id.as_str(), map);
                        }
                        Err(_) => {
                            let mut map = Map::new();
                            map.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                            window_for_task.push(DesktopChannel::Flock, obs_id.as_str(), map);
                        }
                    }
                }
                Observed::Invalidated => {
                    if delivered_first {
                        let mut map = Map::new();
                        map.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                        window_for_task.push(DesktopChannel::Flock, obs_id.as_str(), map);
                    }
                }
            }
        }

        if let Some(tx) = ready_tx.take() {
            drop(tx.send(Err(PortError::new(
                PortErrorKind::Unavailable,
                "flock observation closed before snapshot",
            ))));
        }
    });

    match ready_rx.await {
        Ok(Ok(())) => Ok(Value::Null),
        Ok(Err(err)) => Err(err),
        Err(_) => Err(PortError::new(
            PortErrorKind::Unavailable,
            "flock observation cancelled",
        )),
    }
}

async fn commit_flock_doc(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: CommitFlockParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_id(&input.flock_doc_id, "flockDocId")?;
    validate_flock_payloads(&input.payloads)?;

    if is_native_file_index_flock_doc_id(&input.workspace_id, &input.flock_doc_id)
        || !is_native_flock_doc_id(&input.workspace_id, &input.flock_doc_id)
    {
        return Err(scope_denied());
    }

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;

    let allow_read_only_local_ledger = is_native_shortcut_flock_doc_id(&ws.0, &input.flock_doc_id)
        && !is_native_shared_shortcut_flock(&input.flock_doc_id);
    if !allow_read_only_local_ledger {
        window.authorize_workspace_write(&ws).await?;
    }

    commit_flock_inner(window.runtime(), &ws, &input.flock_doc_id, &input.payloads).await?;
    window.edited(
        &ws,
        DataPlaneRoom::FlockDoc {
            flock_doc_id: input.flock_doc_id,
        },
    );
    Ok(Value::Null)
}

async fn commit_flock_inner(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    flock_doc_id: &str,
    payloads: &[WireBytes],
) -> PortResult<()> {
    let ns = runtime.open_namespace(ws).await?;
    // Ensure the Flock room is declared with the workspace's encryption policy.
    ns.flock(flock_doc_id)
        .read_many(
            Vec::new(),
            FlockReadBudget {
                max_rows: 1,
                max_bytes: 1024,
            },
        )
        .await
        .map_err(map_client_err)?;

    let mode = runtime.e2ee_engine().workspace_security_mode(ws);
    let writer = match VerifiedNamespaceEncryption::from_security_mode(ws, &mode)? {
        VerifiedNamespaceEncryption::Plaintext => None,
        VerifiedNamespaceEncryption::Encrypted { writer, .. } => Some(writer.into_string()),
    };

    let room = RoomKey::flock(flock_doc_id);
    for payload in payloads {
        let (snapshot_b64, updates_b64) = if payload.0.first() == Some(&b'{') {
            (None, vec![BASE64.encode(&payload.0)])
        } else {
            (Some(BASE64.encode(&payload.0)), Vec::new())
        };
        let res = runtime
            .repo_client()
            .raw_call(ClientRequest::ImportRoomState {
                namespace: ws.0.clone(),
                room: room.clone(),
                snapshot_b64,
                updates_b64,
                enqueue_outbox: true,
                writer: writer.clone(),
            })
            .await
            .map_err(map_client_err)?;
        match res {
            RpcResult::Ack { .. } => {}
            other => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("expected ack for import_room_state, got {other:?}"),
                ));
            }
        }
    }
    Ok(())
}

async fn observe_file_index(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: ObserveFileIndexParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    validate_id(&input.flock_doc_id, "flockDocId")?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;

    let Some(session_doc_id) = file_index_session_doc_id(&input.workspace_id, &input.flock_doc_id)
    else {
        return Err(scope_denied());
    };

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    window
        .authorize_session(&ws, &session_doc_id, SessionAccess::Read)
        .await?;

    observe_file_index_inner(window, &ws, &session_doc_id, &input.flock_doc_id, obs_id).await
}

async fn observe_file_index_inner(
    window: &Arc<DesktopWindow>,
    ws: &WorkspaceId,
    session_doc_id: &str,
    flock_doc_id: &str,
    obs_id: ObservationId,
) -> PortResult<Value> {
    let ns = window.runtime().open_namespace(ws).await?;
    let flock = ns.flock(flock_doc_id);

    let (ready_tx, ready_rx) = oneshot::channel::<PortResult<()>>();
    let window_for_task = Arc::clone(window);
    let guard = window.register_observation(obs_id.clone())?;

    let target = (ws.clone(), session_doc_id.to_owned());
    let allowed = move |window: Arc<DesktopWindow>| {
        let (ws, doc_id) = target.clone();
        async move {
            window
                .authorize_session(&ws, &doc_id, SessionAccess::Read)
                .await
        }
    };
    window.spawn_observation_while_allowed(guard, DesktopChannel::FileIndex, allowed, async move {
        let mut ready_tx = Some(ready_tx);
        let mut obs = flock.observe_state(Vec::new());
        if let Err(err) = obs.ready().await {
            if let Some(tx) = ready_tx.take() {
                drop(tx.send(Err(map_client_err(err))));
            }
            return;
        }

        let mut delivered_first = false;

        while let Some(event) = obs.next().await {
            match event {
                Observed::Snapshot(snap) => match encode_live_entries(&snap.entries) {
                    Ok(entries) => {
                        let mut map = Map::new();
                        map.insert(
                            "event".to_owned(),
                            json!({
                                "kind": "snapshot",
                                "entries": entries,
                            }),
                        );
                        window_for_task.push(DesktopChannel::FileIndex, obs_id.as_str(), map);
                        delivered_first = true;
                        if let Some(tx) = ready_tx.take() {
                            drop(tx.send(Ok(())));
                        }
                    }
                    Err(err) => {
                        if let Some(tx) = ready_tx.take() {
                            drop(tx.send(Err(err)));
                            return;
                        }
                    }
                },
                Observed::Delta(delta) => {
                    if !delivered_first {
                        continue;
                    }
                    if let Ok(entries) = encode_state_entries(&delta.entries) {
                        let mut map = Map::new();
                        map.insert(
                            "event".to_owned(),
                            json!({
                                "kind": "changes",
                                "entries": entries,
                            }),
                        );
                        window_for_task.push(DesktopChannel::FileIndex, obs_id.as_str(), map);
                    }
                }
                Observed::Invalidated => {
                    if delivered_first {
                        let mut map = Map::new();
                        map.insert("event".to_owned(), json!({ "kind": "invalidated" }));
                        window_for_task.push(DesktopChannel::FileIndex, obs_id.as_str(), map);
                    }
                }
            }
        }

        if let Some(tx) = ready_tx.take() {
            drop(tx.send(Err(PortError::new(
                PortErrorKind::Unavailable,
                "file index observation closed before snapshot",
            ))));
        }
    });

    match ready_rx.await {
        Ok(Ok(())) => Ok(Value::Null),
        Ok(Err(err)) => Err(err),
        Err(_) => Err(PortError::new(
            PortErrorKind::Unavailable,
            "file index observation cancelled",
        )),
    }
}

async fn sync_shortcut_room(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: SyncShortcutRoomParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;

    let room_key = match input.room {
        ShortcutRoomParam::Flock { id } => {
            validate_id(&id, "room.id")?;
            if !is_native_shortcut_flock_doc_id(&ws.0, &id) {
                return Err(scope_denied());
            }
            RoomKey::flock(id)
        }
        ShortcutRoomParam::LoroDoc { id } => {
            validate_id(&id, "room.id")?;
            if !is_native_shortcut_doc_id(&id) {
                return Err(scope_denied());
            }
            RoomKey::doc(id)
        }
    };

    let ns = window.runtime().open_namespace(&ws).await?;
    if ns.is_receive_halted() {
        return Ok(json!(false));
    }
    if room_key.kind == loro_repo_client::loro_repo_types::RoomKind::LoroDoc {
        drop(
            ns.doc(&room_key.id, None)
                .read(Default::default(), ReadMode::LocalOnly)
                .await,
        );
    }

    let pulled = match tokio::time::timeout(
        SHORTCUT_SYNC_TIMEOUT,
        ns.sync_rooms(vec![room_key], Some(DEFAULT_REMOTE_ID), true),
    )
    .await
    {
        Ok(Ok(report)) => report.blocked_rooms == 0 && !ns.is_receive_halted(),
        Ok(Err(_)) | Err(_) => false,
    };

    Ok(json!(pulled))
}

async fn wait_for_content_remote(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: WaitForContentRemoteParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    if input.timeout_ms == 0 || input.timeout_ms > MAX_REMOTE_WAIT_MS {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "timeoutMs must be between 1 and 300000",
        ));
    }

    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let ns = window.runtime().open_namespace(&ws).await?;
    let closed = window.closed_token();
    if closed.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }

    let wait_loop = async {
        loop {
            if window
                .runtime()
                .ensure_workspace_connected(&ws, None)
                .await
                .is_ok()
                && is_remote_ready(&ns).await
            {
                return true;
            }
            tokio::time::sleep(REMOTE_WAIT_POLL_INTERVAL).await;
        }
    };

    tokio::select! {
        () = closed.cancelled() => Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        )),
        res = tokio::time::timeout(Duration::from_millis(input.timeout_ms), wait_loop) => {
            Ok(json!(res.unwrap_or(false)))
        }
    }
}

async fn is_remote_ready(ns: &Namespace) -> bool {
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return false;
    };
    statuses.iter().any(|s| {
        matches!(
            s.health,
            RemoteHealthState::Current | RemoteHealthState::Idle | RemoteHealthState::CatchingUp
        )
    })
}

// ---------------------------------------------------------------------------
// Wire encoding helpers (matching TS schemas)
// ---------------------------------------------------------------------------

fn validate_flock_payloads(payloads: &[WireBytes]) -> PortResult<()> {
    if payloads.is_empty() || payloads.len() > MAX_FLOCK_COMMIT_PAYLOADS {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "payloads must contain 1..=64 entries",
        ));
    }
    let total: usize = payloads.iter().map(|p| p.0.len()).sum();
    if total > MAX_FLOCK_COMMIT_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "payloads too large",
        ));
    }
    Ok(())
}

fn encode_registers(registers: &[FlockRegisterEntry]) -> PortResult<Vec<Value>> {
    let mut out = Vec::with_capacity(registers.len());
    for reg in registers {
        let key: Vec<Value> = reg
            .key
            .iter()
            .cloned()
            .map(json_from_wire_value)
            .collect::<PortResult<_>>()?;
        let value = if reg.deleted {
            Value::Null
        } else {
            json_from_wire_value(reg.value.clone())?
        };
        let metadata = json_from_wire_value(reg.metadata.clone())?;
        out.push(json!({
            "key": key,
            "value": value,
            "deleted": reg.deleted,
            "clock": {
                "physicalTime": reg.clock.physical_time,
                "logicalCounter": reg.clock.logical_counter,
                "peerId": reg.clock.peer_id,
            },
            "clockEncoded": reg.clock_encoded,
            "metadata": metadata,
        }));
    }
    Ok(out)
}

fn encode_live_entries(entries: &[FlockEntry]) -> PortResult<Vec<Value>> {
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let key: Vec<Value> = entry
            .key
            .iter()
            .cloned()
            .map(json_from_wire_value)
            .collect::<PortResult<_>>()?;
        let value = json_from_wire_value(entry.value.clone())?;
        out.push(json!({
            "key": key,
            "value": value,
            "deleted": false,
        }));
    }
    Ok(out)
}

fn encode_state_entries(entries: &[FlockStateEntry]) -> PortResult<Vec<Value>> {
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let key: Vec<Value> = entry
            .key
            .iter()
            .cloned()
            .map(json_from_wire_value)
            .collect::<PortResult<_>>()?;
        let mut obj = Map::new();
        obj.insert("key".to_owned(), Value::Array(key));
        obj.insert("deleted".to_owned(), Value::Bool(entry.deleted));
        if !entry.deleted {
            obj.insert(
                "value".to_owned(),
                json_from_wire_value(entry.value.clone())?,
            );
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

impl DesktopWindow {
    /// Observes `["pinSection", ...]` rows in `{ws}:wf:workspace` and signals
    /// `changed.send_replace(())` whenever pin sections change or resync.
    pub async fn next_pin_sections_watch(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        changed: watch::Sender<()>,
        stop: CancellationToken,
    ) -> PortResult<()> {
        self.require_attached(ws)?;
        let ns = self.runtime().open_namespace(ws).await?;
        let flock = ns.flock(workspace_flock_id(ws));
        let closed = self.closed_token();
        let mut obs = flock.observe_state(Vec::new());
        tokio::select! {
            biased;
            () = stop.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "next_pin_sections_watch_stopped"));
            }
            () = closed.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "desktop window closed"));
            }
            res = obs.ready() => res.map_err(map_client_err)?,
        }
        let weak_win = Arc::downgrade(self);
        lody_task_scope::spawn_named("desktop_workspace.pin_sections_watch", async move {
            let mut delivered_first = false;
            loop {
                tokio::select! {
                    biased;
                    () = stop.cancelled() => return,
                    () = closed.cancelled() => return,
                    () = changed.closed() => return,
                    ev = obs.next() => {
                        if weak_win.upgrade().is_none() {
                            return;
                        }
                        match ev {
                            Some(Observed::Snapshot(_)) => {
                                if delivered_first {
                                    changed.send_replace(());
                                } else {
                                    delivered_first = true;
                                }
                            }
                            Some(Observed::Delta(delta)) => {
                                if delta.entries.iter().any(|e| {
                                    e.key.first().and_then(|v: &WireValue| v.0.as_str())
                                        == Some("pinSection")
                                }) {
                                    changed.send_replace(());
                                }
                            }
                            Some(Observed::Invalidated) => {
                                changed.send_replace(());
                            }
                            None => return,
                        }
                    }
                }
            }
        });
        Ok(())
    }
}

#[cfg(test)]
pub(super) async fn commit_flock_for_test(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    flock_doc_id: &str,
    payloads: Vec<Vec<u8>>,
) -> PortResult<()> {
    let wrapped: Vec<WireBytes> = payloads.into_iter().map(WireBytes).collect();
    validate_flock_payloads(&wrapped)?;
    commit_flock_inner(runtime, ws, flock_doc_id, &wrapped).await
}

#[cfg(test)]
pub(super) async fn observe_file_index_for_test(
    window: &Arc<DesktopWindow>,
    ws: &WorkspaceId,
    flock_doc_id: &str,
    observation_id: &str,
) -> PortResult<Value> {
    let session_doc_id = file_index_session_doc_id(&ws.0, flock_doc_id).expect("file index room");
    let obs_id = ObservationId::parse_uuid(observation_id)?;
    observe_file_index_inner(window, ws, &session_doc_id, flock_doc_id, obs_id).await
}
