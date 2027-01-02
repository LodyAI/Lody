#[cfg(unix)]
use crate::socket_paths::{
    MAX_UNIX_SOCKET_PATH_BYTES, ensure_private_dir_entry, path_byte_len,
    resolve_private_short_socket_dir,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, ErrorCode, PortError, PortErrorKind,
    PortResult, SessionId, TerminalEventSink, TerminalOutboundEvent, VerifiedPrincipal,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

const MAX_TERMINAL_LINE_BUFFER_BYTES: usize = 1024 * 1024;
const MAX_TERMINAL_OUTBOUND_QUEUE_BYTES: usize = MAX_TERMINAL_LINE_BUFFER_BYTES;

static NEXT_TERMINAL_SINK_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum TerminalClientMessage {
    #[serde(rename_all = "camelCase")]
    List {
        request_id: Option<String>,
        session_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Open {
        request_id: Option<String>,
        session_id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    Attach {
        request_id: Option<String>,
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    Input {
        request_id: Option<String>,
        terminal_id: String,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    Resize {
        request_id: Option<String>,
        terminal_id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    Close {
        request_id: Option<String>,
        terminal_id: String,
    },
    #[serde(rename_all = "camelCase")]
    CloseSession {
        request_id: Option<String>,
        session_id: String,
    },
}

const TERMINAL_TRIM_RESET: &str = "\u{001b}c";
const MAX_ESCAPE_LOOKBACK_BYTES: usize = 256;

fn is_csi_final(byte: u8) -> bool {
    (0x40..=0x7E).contains(&byte)
}

fn find_st_end(bytes: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while let Some(&b) = bytes.get(i) {
        if b == 0x1B && bytes.get(i.saturating_add(1)) == Some(&b'\\') {
            return Some(i.saturating_add(2));
        }
        i = i.saturating_add(1);
    }
    None
}

fn find_osc_end(bytes: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while let Some(&b) = bytes.get(i) {
        if b == 0x07 {
            return Some(i.saturating_add(1));
        }
        if b == 0x1B && bytes.get(i.saturating_add(1)) == Some(&b'\\') {
            return Some(i.saturating_add(2));
        }
        i = i.saturating_add(1);
    }
    None
}

/// Advances `start` past any UTF-8 continuation bytes and past the end of any ANSI escape
/// sequence that began before `start` so truncated terminal output never renders partial
/// escape garbage.
fn advance_past_incomplete_escape(s: &str, mut start: usize) -> usize {
    let bytes = s.as_bytes();
    while start < bytes.len() && !s.is_char_boundary(start) {
        start = start.saturating_add(1);
    }
    let lookback_start = start.saturating_sub(MAX_ESCAPE_LOOKBACK_BYTES);
    let mut esc_pos = None;
    let mut i = start;
    while i > lookback_start {
        i = i.saturating_sub(1);
        if bytes.get(i) == Some(&0x1B) {
            esc_pos = Some(i);
            break;
        }
    }
    if let Some(esc) = esc_pos {
        let next = bytes.get(esc.saturating_add(1)).copied();
        let body_start = esc.saturating_add(2);
        let skip_to = match next {
            Some(b'[') => {
                let mut closed = false;
                let mut j = body_start;
                while j < start {
                    if bytes.get(j).copied().is_some_and(is_csi_final) {
                        closed = true;
                        break;
                    }
                    j = j.saturating_add(1);
                }
                if closed {
                    None
                } else {
                    let mut k = start;
                    let mut end = bytes.len();
                    while let Some(&b) = bytes.get(k) {
                        if is_csi_final(b) {
                            end = k.saturating_add(1);
                            break;
                        }
                        k = k.saturating_add(1);
                    }
                    Some(end)
                }
            }
            Some(b']') => {
                let mut closed = false;
                let mut j = body_start;
                while j < start {
                    if bytes.get(j) == Some(&0x07) {
                        closed = true;
                        break;
                    }
                    if bytes.get(j) == Some(&0x1B) && bytes.get(j.saturating_add(1)) == Some(&b'\\')
                    {
                        closed = true;
                        break;
                    }
                    j = j.saturating_add(1);
                }
                if closed {
                    None
                } else {
                    Some(find_osc_end(bytes, start).unwrap_or(bytes.len()))
                }
            }
            Some(b'P' | b'X' | b'^' | b'_') => {
                let mut closed = false;
                let mut j = body_start;
                while j < start {
                    if bytes.get(j) == Some(&0x1B) && bytes.get(j.saturating_add(1)) == Some(&b'\\')
                    {
                        closed = true;
                        break;
                    }
                    j = j.saturating_add(1);
                }
                if closed {
                    None
                } else {
                    Some(find_st_end(bytes, start).unwrap_or(bytes.len()))
                }
            }
            Some(_) if start == esc.saturating_add(1) => Some(body_start),
            _ => None,
        };
        if let Some(next_start) = skip_to {
            start = next_start.min(bytes.len());
        }
    }
    while start < bytes.len() && !s.is_char_boundary(start) {
        start = start.saturating_add(1);
    }
    start
}

fn utf8_tail_within_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let start = advance_past_incomplete_escape(s, s.len().saturating_sub(max_bytes));
    s.get(start..).unwrap_or("")
}

struct TerminalOutboundQueueState {
    queue: VecDeque<TerminalOutboundEvent>,
    pending_bytes: usize,
    max_bytes: usize,
    /// Subscribed terminals whose older queued `Data` chunks were trimmed on overflow so the
    /// consumer marks the next delivered chunk with `replay: true` instead of disconnecting.
    trimmed_terminals: HashSet<String>,
    closed: bool,
}

enum TerminalQueueRecv {
    Event(TerminalOutboundEvent),
    Closed,
}

/// Bounded outbound terminal queue that:
/// - filters out unsubscribed terminals before enqueueing so they never consume budget;
/// - coalesces adjacent same-terminal, same-`replay` `Data` chunks preserving latest `seq`;
/// - on overflow, evicts only the overflowing terminal's oldest queued `Data` chunks, keeps the
///   tail bytes (UTF-8 aligned), preserves all `Title`/`Exit` events and all other terminals'
///   output, and marks the next delivered `Data` frame for that terminal with `replay: true`.
struct TerminalOutboundQueue {
    state: parking_lot::Mutex<TerminalOutboundQueueState>,
    subscribed: Arc<parking_lot::Mutex<HashSet<String>>>,
    notify: Notify,
}

impl TerminalOutboundQueue {
    fn new(max_bytes: usize, subscribed: Arc<parking_lot::Mutex<HashSet<String>>>) -> Arc<Self> {
        Arc::new(Self {
            state: parking_lot::Mutex::new(TerminalOutboundQueueState {
                queue: VecDeque::new(),
                pending_bytes: 0,
                max_bytes,
                trimmed_terminals: HashSet::new(),
                closed: false,
            }),
            subscribed,
            notify: Notify::new(),
        })
    }

    fn evict_oldest_data_for(&self, st: &mut TerminalOutboundQueueState, tid: &str, need: usize) {
        if st.pending_bytes.saturating_add(need) <= st.max_bytes {
            return;
        }
        let mut removed_any = false;
        let mut kept = VecDeque::with_capacity(st.queue.len());
        let mut remaining_bytes = 0usize;
        while let Some(ev) = st.queue.pop_front() {
            match ev {
                TerminalOutboundEvent::Data {
                    terminal_id,
                    ref data,
                    ..
                } if terminal_id == tid && st.pending_bytes.saturating_add(need) > st.max_bytes => {
                    st.pending_bytes = st.pending_bytes.saturating_sub(data.len());
                    removed_any = true;
                }
                other => {
                    if let TerminalOutboundEvent::Data { ref data, .. } = other {
                        remaining_bytes = remaining_bytes.saturating_add(data.len());
                    }
                    kept.push_back(other);
                }
            }
        }
        st.queue = kept;
        st.pending_bytes = remaining_bytes;
        if removed_any {
            st.trimmed_terminals.insert(tid.to_owned());
        }
    }

    fn push(&self, event: TerminalOutboundEvent) {
        let tid = event_terminal_id(&event);
        if !self.subscribed.lock().contains(tid) {
            return;
        }
        {
            let mut st = self.state.lock();
            if st.closed {
                return;
            }
            match event {
                TerminalOutboundEvent::Data {
                    terminal_id,
                    mut data,
                    mut replay,
                    seq,
                } => {
                    if data.len() > st.max_bytes {
                        data = utf8_tail_within_bytes(&data, st.max_bytes).to_owned();
                        st.trimmed_terminals.insert(terminal_id.clone());
                    }
                    self.evict_oldest_data_for(&mut st, &terminal_id, data.len());
                    // If other terminals still fill the budget after evicting all of this
                    // terminal's queued data, keep only its tail bytes rather than disconnecting.
                    if st.pending_bytes.saturating_add(data.len()) > st.max_bytes {
                        st.trimmed_terminals.insert(terminal_id.clone());
                        let room = st.max_bytes.saturating_sub(st.pending_bytes);
                        if room == 0 {
                            self.notify.notify_one();
                            return;
                        }
                        data = utf8_tail_within_bytes(&data, room).to_owned();
                    }
                    if st.trimmed_terminals.contains(&terminal_id) {
                        replay = Some(true);
                    }
                    let next_bytes = st.pending_bytes.saturating_add(data.len());
                    if let Some(TerminalOutboundEvent::Data {
                        terminal_id: prev_id,
                        data: prev_data,
                        replay: prev_replay,
                        seq: prev_seq,
                    }) = st.queue.back_mut()
                        && prev_id == &terminal_id
                        && prev_replay == &replay
                    {
                        prev_data.push_str(&data);
                        *prev_seq = seq;
                        st.pending_bytes = next_bytes;
                    } else {
                        st.pending_bytes = next_bytes;
                        st.queue.push_back(TerminalOutboundEvent::Data {
                            terminal_id,
                            data,
                            replay,
                            seq,
                        });
                    }
                }
                control => {
                    st.queue.push_back(control);
                }
            }
        }
        self.notify.notify_one();
    }

    fn close(&self) {
        self.state.lock().closed = true;
        self.notify.notify_one();
    }

    async fn recv(&self) -> TerminalQueueRecv {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut st = self.state.lock();
                if let Some(mut ev) = st.queue.pop_front() {
                    if let TerminalOutboundEvent::Data {
                        ref terminal_id,
                        ref mut data,
                        ref mut replay,
                        ..
                    } = ev
                    {
                        st.pending_bytes = st.pending_bytes.saturating_sub(data.len());
                        if st.trimmed_terminals.remove(terminal_id) {
                            *replay = Some(true);
                            if !data.starts_with(TERMINAL_TRIM_RESET) {
                                data.insert_str(0, TERMINAL_TRIM_RESET);
                            }
                        }
                    }
                    return TerminalQueueRecv::Event(ev);
                }
                if st.closed {
                    return TerminalQueueRecv::Closed;
                }
            }
            notified.await;
        }
    }
}

struct TerminalOutboundRxGuard(Arc<TerminalOutboundQueue>);

impl Drop for TerminalOutboundRxGuard {
    fn drop(&mut self) {
        self.0.close();
    }
}

struct SocketSinkForwarder {
    tx: Arc<TerminalOutboundQueue>,
}

impl TerminalEventSink for SocketSinkForwarder {
    fn on_terminal_event(&self, event: TerminalOutboundEvent) {
        self.tx.push(event);
    }
}

#[derive(Default)]
struct ConnectionReplayState {
    subscribed: Arc<parking_lot::Mutex<HashSet<String>>>,
    replaying: HashSet<String>,
    replay_buffers: HashMap<String, Vec<Value>>,
}

/// Resolves the terminal UDS path using explicit private fallback roots.
///
/// Precedence (S1-compliant; never uses a shared world-writable `/tmp`):
/// 1. `<data_dir>/run/<namespace>-terminal.sock` when <= 103 bytes
/// 2. `<data_dir>/run/t.sock` when <= 103 bytes
/// 3. User-private `0700` short directory via `runtime_dir`, private `temp_dir`,
///    or `<home_dir>/.lody-run`, failing closed if no private path fits.
pub fn resolve_terminal_socket_path_with_roots(
    data_dir: &Path,
    namespace: &str,
    #[cfg_attr(not(unix), allow(unused_variables))] runtime_dir: Option<&Path>,
    #[cfg_attr(not(unix), allow(unused_variables))] temp_dir: Option<&Path>,
    #[cfg_attr(not(unix), allow(unused_variables))] home_dir: Option<&Path>,
) -> io::Result<PathBuf> {
    let run_dir = data_dir.join("run");
    #[cfg(unix)]
    {
        ensure_private_dir_entry(&run_dir)?;

        let primary = run_dir.join(format!("{namespace}-terminal.sock"));
        if path_byte_len(&primary) <= MAX_UNIX_SOCKET_PATH_BYTES {
            return Ok(primary);
        }

        let short_in_run = run_dir.join("t.sock");
        if path_byte_len(&short_in_run) <= MAX_UNIX_SOCKET_PATH_BYTES {
            return Ok(short_in_run);
        }

        let short_dir =
            resolve_private_short_socket_dir(data_dir, "t.sock", runtime_dir, temp_dir, home_dir)?;
        Ok(short_dir.join("t.sock"))
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(&run_dir)?;
        let suffix = crate::socket_paths::short_data_dir_hash(data_dir);
        Ok(PathBuf::from(format!(
            r"\\.\pipe\{namespace}-terminal-{suffix}"
        )))
    }
}

pub fn resolve_terminal_socket_path(data_dir: &Path, namespace: &str) -> io::Result<PathBuf> {
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    let home_dir = lody_env::home_dir();
    resolve_terminal_socket_path_with_roots(
        data_dir,
        namespace,
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        home_dir.as_deref(),
    )
}

fn classify_terminal_error(err: &PortError) -> (&'static str, String) {
    let code = match err.code() {
        ErrorCode::SessionNotFound => "session_not_found",
        ErrorCode::SessionArchived => "session_archived",
        ErrorCode::SessionDeleted => "session_deleted",
        ErrorCode::MachineIdMismatch => "session_machine_mismatch",
        ErrorCode::SessionParentCycle => "session_parent_cycle",
        ErrorCode::SessionAmbiguous => "session_ambiguous",
        ErrorCode::TerminalNotFound => "terminal_not_found",
        ErrorCode::TerminalLimitExceeded => "terminal_limit_exceeded",
        ErrorCode::WorkdirUnavailable => "workdir_unavailable",
        ErrorCode::InvalidInput
        | ErrorCode::PathInvalid
        | ErrorCode::Unauthorized
        | ErrorCode::AuthExpired
        | ErrorCode::Forbidden
        | ErrorCode::NotFound
        | ErrorCode::Conflict
        | ErrorCode::CapabilityUnavailable
        | ErrorCode::MachineSigningUnavailable
        | ErrorCode::EntitlementReadOnly
        | ErrorCode::Timeout
        | ErrorCode::RpcPreSendTimeout
        | ErrorCode::UpstreamUnavailable
        | ErrorCode::RpcUnavailable
        | ErrorCode::MachineUnavailable
        | ErrorCode::MachineOffline
        | ErrorCode::RoostCatchingUp
        | ErrorCode::HistoryBudgetExceeded
        | ErrorCode::SessionActorClosed
        | ErrorCode::RateLimited
        | ErrorCode::E2eeDeviceRevoked
        | ErrorCode::E2eeMemberRemoved
        | ErrorCode::E2eeNotOpen
        | ErrorCode::E2eeWorkspaceLocked
        | ErrorCode::E2eeRpcClosed
        | ErrorCode::E2eeUpgradeRequired
        | ErrorCode::E2eeMissingBinding
        | ErrorCode::E2eeNotEncrypted
        | ErrorCode::E2eeNotPinned
        | ErrorCode::E2eeCustodyNotInitialized
        | ErrorCode::E2eeCustodyEmpty
        | ErrorCode::E2eeMachineBindingConflict
        | ErrorCode::E2eeMachineIdentityLost
        | ErrorCode::E2eeLocalAgentPending
        | ErrorCode::E2eePeerMissing
        | ErrorCode::RoostIdentityConflict
        | ErrorCode::RoostPatchConflict
        | ErrorCode::PeerDenied
        | ErrorCode::Internal => "terminal_error",
    };
    (code, err.message().to_string())
}

fn event_terminal_id(ev: &TerminalOutboundEvent) -> &str {
    match ev {
        TerminalOutboundEvent::Data { terminal_id, .. }
        | TerminalOutboundEvent::Title { terminal_id, .. }
        | TerminalOutboundEvent::Exit { terminal_id, .. } => terminal_id,
    }
}

fn outbound_event_to_json(ev: &TerminalOutboundEvent) -> Value {
    serde_json::to_value(ev).unwrap_or_else(
        |_| json!({ "type": "error", "code": "terminal_error", "message": "serialize failed" }),
    )
}

fn build_error_frame(
    request_id: Option<&str>,
    terminal_id: Option<&str>,
    code: &str,
    message: &str,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("type".to_string(), Value::String("error".to_string()));
    if let Some(req_id) = request_id {
        obj.insert("requestId".to_string(), Value::String(req_id.to_string()));
    }
    if let Some(tid) = terminal_id {
        obj.insert("terminalId".to_string(), Value::String(tid.to_string()));
    }
    obj.insert("code".to_string(), Value::String(code.to_string()));
    obj.insert("message".to_string(), Value::String(message.to_string()));
    Value::Object(obj)
}

fn decode_utf8_stream_chunk(pending: &mut Vec<u8>, bytes: &[u8]) -> String {
    pending.extend_from_slice(bytes);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_len = err.valid_up_to();
                if valid_len > 0 {
                    if let Ok(prefix) = std::str::from_utf8(&pending[..valid_len]) {
                        out.push_str(prefix);
                    }
                    pending.drain(..valid_len);
                }
                match err.error_len() {
                    Some(bad_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..bad_len);
                    }
                    None => break,
                }
            }
        }
    }
    out
}

async fn write_ndjson_frame<W: AsyncWriteExt + Unpin>(writer: &mut W, frame: &Value) -> bool {
    let Ok(mut encoded) = serde_json::to_vec(frame) else {
        return true;
    };
    encoded.push(b'\n');
    writer.write_all(&encoded).await.is_ok() && writer.flush().await.is_ok()
}

async fn handle_client_message<W: AsyncWriteExt + Unpin>(
    service: &Arc<dyn ApplicationService>,
    state: &mut ConnectionReplayState,
    writer: &mut W,
    msg: TerminalClientMessage,
) -> bool {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };

    match msg {
        TerminalClientMessage::List {
            request_id,
            session_id,
        } => {
            if session_id.is_empty() {
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(
                        request_id.as_deref(),
                        None,
                        "invalid_request",
                        "sessionId must be non-empty",
                    ),
                )
                .await;
            }
            let svc = Arc::clone(service);
            let sid = SessionId(session_id.clone());
            let res = tokio::task::spawn_blocking(move || {
                svc.query(&caller, AppQuery::ListTerminals { session_id: sid })
            })
            .await;
            match res {
                Ok(Ok(AppResponse::TerminalsListed { terminals, .. })) => {
                    let mut frame = json!({
                        "type": "terminals",
                        "sessionId": session_id,
                        "terminals": terminals,
                    });
                    if let Some(req_id) = request_id {
                        frame["requestId"] = Value::String(req_id);
                    }
                    write_ndjson_frame(writer, &frame).await
                }
                Ok(Err(err)) => {
                    let (code, message) = classify_terminal_error(&err);
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(request_id.as_deref(), None, code, &message),
                    )
                    .await
                }
                _ => {
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(
                            request_id.as_deref(),
                            None,
                            "terminal_error",
                            "unexpected response",
                        ),
                    )
                    .await
                }
            }
        }
        TerminalClientMessage::Open {
            request_id,
            session_id,
            cols,
            rows,
        } => {
            if session_id.is_empty() || cols == 0 || rows == 0 {
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(
                        request_id.as_deref(),
                        None,
                        "invalid_request",
                        "sessionId, cols, and rows must be positive",
                    ),
                )
                .await;
            }
            let svc = Arc::clone(service);
            let cmd = AppCommand::TerminalOpen {
                session_id: SessionId(session_id),
                cols,
                rows,
            };
            let res = tokio::task::spawn_blocking(move || svc.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(AppResponse::TerminalOpened(opened))) => {
                    let mut frame = json!({
                        "type": "opened",
                        "terminalId": opened.terminal_id,
                        "cwd": opened.cwd,
                    });
                    if let Some(req_id) = request_id {
                        frame["requestId"] = Value::String(req_id);
                    }
                    write_ndjson_frame(writer, &frame).await
                }
                Ok(Err(err)) => {
                    let (code, message) = classify_terminal_error(&err);
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(request_id.as_deref(), None, code, &message),
                    )
                    .await
                }
                _ => {
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(
                            request_id.as_deref(),
                            None,
                            "terminal_error",
                            "unexpected response",
                        ),
                    )
                    .await
                }
            }
        }
        TerminalClientMessage::Attach {
            request_id,
            terminal_id,
            cols,
            rows,
        } => {
            if terminal_id.is_empty() || cols == 0 || rows == 0 {
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(
                        request_id.as_deref(),
                        Some(&terminal_id),
                        "invalid_request",
                        "terminalId, cols, and rows must be positive",
                    ),
                )
                .await;
            }
            state.subscribed.lock().insert(terminal_id.clone());
            state.replaying.insert(terminal_id.clone());
            state.replay_buffers.insert(terminal_id.clone(), Vec::new());

            let svc = Arc::clone(service);
            let tid_for_cmd = terminal_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                svc.execute(
                    &caller,
                    AppCommand::TerminalAttach {
                        terminal_id: tid_for_cmd,
                        cols,
                        rows,
                    },
                )
            })
            .await;

            match res {
                Ok(Ok(AppResponse::TerminalAttached(replay))) => {
                    if !write_ndjson_frame(
                        writer,
                        &json!({
                            "type": "title",
                            "terminalId": terminal_id,
                            "title": replay.title,
                        }),
                    )
                    .await
                    {
                        return false;
                    }
                    if !replay.scrollback.is_empty()
                        && !write_ndjson_frame(
                            writer,
                            &json!({
                                "type": "data",
                                "terminalId": terminal_id,
                                "data": replay.scrollback,
                                "replay": true,
                            }),
                        )
                        .await
                    {
                        return false;
                    }
                    state.replaying.remove(&terminal_id);
                    if let Some(buffered) = state.replay_buffers.remove(&terminal_id) {
                        for ev in buffered {
                            let is_exit = ev.get("type").and_then(Value::as_str) == Some("exit");
                            if !write_ndjson_frame(writer, &ev).await {
                                return false;
                            }
                            if is_exit {
                                state.subscribed.lock().remove(&terminal_id);
                            }
                        }
                    }
                    true
                }
                Ok(Err(err)) => {
                    state.replaying.remove(&terminal_id);
                    state.replay_buffers.remove(&terminal_id);
                    state.subscribed.lock().remove(&terminal_id);
                    let (code, message) = classify_terminal_error(&err);
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(
                            request_id.as_deref(),
                            Some(&terminal_id),
                            code,
                            &message,
                        ),
                    )
                    .await
                }
                _ => {
                    state.replaying.remove(&terminal_id);
                    state.replay_buffers.remove(&terminal_id);
                    state.subscribed.lock().remove(&terminal_id);
                    write_ndjson_frame(
                        writer,
                        &build_error_frame(
                            request_id.as_deref(),
                            Some(&terminal_id),
                            "terminal_error",
                            "unexpected response",
                        ),
                    )
                    .await
                }
            }
        }
        TerminalClientMessage::Input {
            request_id,
            terminal_id,
            data,
        } => {
            let svc = Arc::clone(service);
            let tid_for_cmd = terminal_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                svc.execute(
                    &caller,
                    AppCommand::TerminalInput {
                        terminal_id: tid_for_cmd,
                        data,
                    },
                )
            })
            .await;
            if let Ok(Err(err)) = res {
                let (code, message) = classify_terminal_error(&err);
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(request_id.as_deref(), Some(&terminal_id), code, &message),
                )
                .await;
            }
            true
        }
        TerminalClientMessage::Resize {
            request_id,
            terminal_id,
            cols,
            rows,
        } => {
            if cols == 0 || rows == 0 {
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(
                        request_id.as_deref(),
                        Some(&terminal_id),
                        "invalid_request",
                        "cols and rows must be positive",
                    ),
                )
                .await;
            }
            let svc = Arc::clone(service);
            let tid_for_cmd = terminal_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                svc.execute(
                    &caller,
                    AppCommand::TerminalResize {
                        terminal_id: tid_for_cmd,
                        cols,
                        rows,
                    },
                )
            })
            .await;
            if let Ok(Err(err)) = res {
                let (code, message) = classify_terminal_error(&err);
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(request_id.as_deref(), Some(&terminal_id), code, &message),
                )
                .await;
            }
            true
        }
        TerminalClientMessage::Close {
            request_id,
            terminal_id,
        } => {
            let svc = Arc::clone(service);
            let tid_for_cmd = terminal_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                svc.execute(
                    &caller,
                    AppCommand::TerminalClose {
                        terminal_id: tid_for_cmd,
                    },
                )
            })
            .await;
            if let Ok(Err(err)) = res {
                let (code, message) = classify_terminal_error(&err);
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(request_id.as_deref(), Some(&terminal_id), code, &message),
                )
                .await;
            }
            true
        }
        TerminalClientMessage::CloseSession {
            request_id,
            session_id,
        } => {
            if session_id.is_empty() {
                return write_ndjson_frame(
                    writer,
                    &build_error_frame(
                        request_id.as_deref(),
                        None,
                        "invalid_request",
                        "sessionId must be non-empty",
                    ),
                )
                .await;
            }
            let svc = Arc::clone(service);
            if let Some(res) = lody_telemetry::ResultObserveExt::warn_on_err(
                tokio::task::spawn_blocking(move || {
                    svc.execute(
                        &caller,
                        AppCommand::TerminalCloseSession {
                            session_id: SessionId(session_id),
                        },
                    )
                })
                .await,
                "terminal.close_session_join",
            ) {
                lody_telemetry::ResultObserveExt::log_debug_if_err(res, "terminal.close_session");
            }
            true
        }
    }
}

async fn run_single_terminal_connection<S>(stream: S, service: Arc<dyn ApplicationService>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let sink_id = NEXT_TERMINAL_SINK_ID.fetch_add(1, Ordering::SeqCst);
    let mut state = ConnectionReplayState::default();
    let ev_queue = TerminalOutboundQueue::new(
        MAX_TERMINAL_OUTBOUND_QUEUE_BYTES,
        Arc::clone(&state.subscribed),
    );
    let _ev_guard = TerminalOutboundRxGuard(Arc::clone(&ev_queue));
    service.register_terminal_sink(
        sink_id,
        Arc::new(SocketSinkForwarder {
            tx: Arc::clone(&ev_queue),
        }),
    );

    let (mut reader, mut writer) = tokio::io::split(stream);
    let mut read_buf = [0u8; 4096];
    let mut utf8_pending = Vec::with_capacity(4);
    let mut line_buffer = String::new();

    loop {
        tokio::select! {
            biased;
            recv = ev_queue.recv() => {
                let ev = match recv {
                    TerminalQueueRecv::Event(ev) => ev,
                    TerminalQueueRecv::Closed => break,
                };
                let tid = event_terminal_id(&ev).to_string();
                if !state.subscribed.lock().contains(&tid) {
                    continue;
                }
                let frame = outbound_event_to_json(&ev);
                if state.replaying.contains(&tid) {
                    state.replay_buffers.entry(tid).or_default().push(frame);
                    continue;
                }
                let is_exit = matches!(ev, TerminalOutboundEvent::Exit { .. });
                if !write_ndjson_frame(&mut writer, &frame).await {
                    break;
                }
                if is_exit {
                    state.subscribed.lock().remove(&tid);
                }
            }
            read_res = reader.read(&mut read_buf) => {
                let Ok(n) = read_res else { break };
                if n == 0 {
                    break;
                }
                line_buffer.push_str(&decode_utf8_stream_chunk(&mut utf8_pending, &read_buf[..n]));
                if line_buffer.len() > MAX_TERMINAL_LINE_BUFFER_BYTES {
                    write_ndjson_frame(
                        &mut writer,
                        &build_error_frame(
                            None,
                            None,
                            "payload_too_large",
                            "Terminal socket payload exceeded buffer limit",
                        ),
                    )
                    .await;
                    break;
                }

                let mut keep_open = true;
                while let Some(newline_pos) = line_buffer.find('\n') {
                    let line = line_buffer[..newline_pos].trim().to_string();
                    line_buffer.drain(..=newline_pos);
                    if line.is_empty() {
                        continue;
                    }
                    let raw_val: Value = match serde_json::from_str(&line) {
                        Ok(v) => v,
                        Err(err) => {
                            if !write_ndjson_frame(
                                &mut writer,
                                &build_error_frame(None, None, "invalid_json", &err.to_string()),
                            )
                            .await
                            {
                                keep_open = false;
                                break;
                            }
                            continue;
                        }
                    };
                    let req_id_hint = raw_val
                        .get("requestId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let parsed: TerminalClientMessage = match serde_json::from_value(raw_val) {
                        Ok(m) => m,
                        Err(err) => {
                            if !write_ndjson_frame(
                                &mut writer,
                                &build_error_frame(
                                    req_id_hint.as_deref(),
                                    None,
                                    "invalid_request",
                                    &err.to_string(),
                                ),
                            )
                            .await
                            {
                                keep_open = false;
                                break;
                            }
                            continue;
                        }
                    };
                    if !handle_client_message(&service, &mut state, &mut writer, parsed).await {
                        keep_open = false;
                        break;
                    }
                }
                if !keep_open {
                    break;
                }
            }
        }
    }

    service.unregister_terminal_sink(sink_id);
}

pub async fn start_local_terminal_server(
    data_dir: &Path,
    namespace: &str,
    service: Arc<dyn ApplicationService>,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, tokio::task::JoinHandle<()>)> {
    let home_dir = lody_env::home_dir();
    start_local_terminal_server_in_home(data_dir, home_dir.as_deref(), namespace, service, shutdown)
        .await
}

pub(crate) async fn start_local_terminal_server_in_home(
    data_dir: &Path,
    home_dir: Option<&Path>,
    namespace: &str,
    service: Arc<dyn ApplicationService>,
    shutdown: CancellationToken,
) -> PortResult<(PathBuf, tokio::task::JoinHandle<()>)> {
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    let socket_path = resolve_terminal_socket_path_with_roots(
        data_dir,
        namespace,
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        home_dir,
    )
    .map_err(|e| {
        PortError::from_source(PortErrorKind::Unavailable, "resolve terminal endpoint", e)
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tokio::net::UnixListener;

        lody_telemetry::ResultObserveExt::log_trace_if_err(
            fs::remove_file(&socket_path),
            "terminal.remove_stale_socket",
        );
        let listener = UnixListener::bind(&socket_path).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "bind terminal UDS", e)
        })?;
        fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!("enforce 0600 permissions on {}", socket_path.display()),
                e,
            )
        })?;
        let owner_uid = fs::metadata(&socket_path)
            .map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    format!("stat bound UDS {}", socket_path.display()),
                    e,
                )
            })?
            .uid();

        let sock_for_cleanup = socket_path.clone();
        let task = lody_task_scope::spawn_tracked_named(
            "entry.terminal_uds_listener",
            async move {
                let tracker = TaskTracker::new();

                loop {
                    tokio::select! {
                        _ = shutdown.cancelled() => {
                            break;
                        }
                        accept_res = listener.accept() => {
                            let Ok((stream, _)) = accept_res else { continue };
                            match stream.peer_cred() {
                                Ok(cred) if cred.uid() == owner_uid => {}
                                Ok(cred) => {
                                    lody_telemetry::tracing::warn!(
                                        peer_uid = cred.uid(),
                                        owner_uid,
                                        "rejected terminal UDS connection from foreign UID"
                                    );
                                    continue;
                                }
                                Err(err) => {
                                    lody_telemetry::tracing::debug!(
                                        error = %err,
                                        "terminal peer_cred failed; closing connection"
                                    );
                                    continue;
                                }
                            }
                            let svc = Arc::clone(&service);
                            let conn_cancel = shutdown.clone();
                            drop(tracker.spawn(async move {
                                conn_cancel
                                    .run_until_cancelled(run_single_terminal_connection(stream, svc))
                                    .await;
                            }));
                        }
                    }
                }

                tracker.close();
                drop(tokio::time::timeout(std::time::Duration::from_secs(2), tracker.wait()).await);
                lody_telemetry::ResultObserveExt::log_trace_if_err(
                    fs::remove_file(&sock_for_cleanup),
                    "terminal.remove_socket_on_shutdown",
                );
            },
        );

        Ok((socket_path, task))
    }

    #[cfg(windows)]
    {
        let pipe_name = socket_path.to_string_lossy().into_owned();
        let mut listener = crate::named_pipe::NamedPipeListener::bind(&pipe_name).map_err(|e| {
            PortError::from_source(PortErrorKind::Unavailable, "bind terminal named pipe", e)
        })?;

        let task = lody_task_scope::spawn_tracked_named(
            "entry.terminal_pipe_listener",
            async move {
                let tracker = TaskTracker::new();

                loop {
                    tokio::select! {
                        _ = shutdown.cancelled() => {
                            break;
                        }
                        accept_res = listener.accept_stream() => {
                            let Ok(stream) = accept_res else { continue };
                            let svc = Arc::clone(&service);
                            let conn_cancel = shutdown.clone();
                            drop(tracker.spawn(async move {
                                conn_cancel
                                    .run_until_cancelled(run_single_terminal_connection(stream, svc))
                                    .await;
                            }));
                        }
                    }
                }

                tracker.close();
                drop(tokio::time::timeout(std::time::Duration::from_secs(2), tracker.wait()).await);
            },
        );

        Ok((socket_path, task))
    }

    #[cfg(all(not(unix), not(windows)))]
    {
        drop((service, shutdown));
        Err(PortError::capability_unavailable("local-terminal"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_terminal_error_maps_typed_error_codes_without_string_matching() {
        let cases = [
            (ErrorCode::SessionNotFound, "session_not_found"),
            (ErrorCode::SessionArchived, "session_archived"),
            (ErrorCode::SessionDeleted, "session_deleted"),
            (ErrorCode::MachineIdMismatch, "session_machine_mismatch"),
            (ErrorCode::SessionParentCycle, "session_parent_cycle"),
            (ErrorCode::SessionAmbiguous, "session_ambiguous"),
            (ErrorCode::TerminalNotFound, "terminal_not_found"),
            (ErrorCode::TerminalLimitExceeded, "terminal_limit_exceeded"),
            (ErrorCode::WorkdirUnavailable, "workdir_unavailable"),
            (ErrorCode::Internal, "terminal_error"),
        ];
        for (code, expected) in cases {
            let err = PortError::with_code(code, "arbitrary text ENOENT workdir");
            let (mapped, msg) = classify_terminal_error(&err);
            assert_eq!(mapped, expected);
            assert_eq!(msg, "arbitrary text ENOENT workdir");
        }
    }

    #[cfg(unix)]
    #[test]
    fn long_path_terminal_uds_enforces_s1_and_rejects_shared_tmp() {
        use std::os::unix::fs::PermissionsExt;

        let sandbox = tempfile::tempdir().expect("tempdir");
        let shared_tmp = sandbox.path().join("shared-tmp");
        fs::create_dir_all(&shared_tmp).expect("mkdir shared-tmp");
        fs::set_permissions(&shared_tmp, fs::Permissions::from_mode(0o777))
            .expect("chmod shared-tmp 0777");

        let private_runtime = sandbox.path().join("rt");
        fs::create_dir_all(&private_runtime).expect("mkdir runtime");
        fs::set_permissions(&private_runtime, fs::Permissions::from_mode(0o700))
            .expect("chmod runtime 0700");

        let private_home = sandbox.path().join("home");
        fs::create_dir_all(&private_home).expect("mkdir home");
        fs::set_permissions(&private_home, fs::Permissions::from_mode(0o755))
            .expect("chmod home 0755");

        let deep_data_dir = sandbox
            .path()
            .join("deep-e2e-directory-segment-aaaaaaaaaaaaaaaaaaaaaaaa")
            .join("nested-segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        fs::create_dir_all(&deep_data_dir).expect("mkdir deep_data_dir");
        assert!(
            deep_data_dir
                .join("run")
                .join("t.sock")
                .as_os_str()
                .as_encoded_bytes()
                .len()
                > MAX_UNIX_SOCKET_PATH_BYTES,
            "test fixture data_dir must exceed sun_path limit"
        );

        // 1. With a private 0700 XDG_RUNTIME_DIR, uses it rather than shared /tmp.
        let sock_rt = resolve_terminal_socket_path_with_roots(
            &deep_data_dir,
            "lody-oss",
            Some(&private_runtime),
            Some(&shared_tmp),
            Some(&private_home),
        )
        .expect("resolve via private runtime_dir");
        assert!(sock_rt.starts_with(&private_runtime));
        assert!(sock_rt.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
        let rt_parent_mode = fs::metadata(sock_rt.parent().expect("parent"))
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(rt_parent_mode, 0o700);
        assert!(
            fs::read_dir(&shared_tmp)
                .expect("read shared_tmp")
                .next()
                .is_none(),
            "must never create entries inside shared world-writable tmp"
        );

        // 2. Without XDG_RUNTIME_DIR and with shared 0777 temp_dir, skips shared temp_dir and uses $HOME/.lody-run (0700).
        let sock_home = resolve_terminal_socket_path_with_roots(
            &deep_data_dir,
            "lody-oss",
            None,
            Some(&shared_tmp),
            Some(&private_home),
        )
        .expect("resolve via private home_dir");
        assert!(sock_home.starts_with(private_home.join(".lody-run")));
        assert!(sock_home.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
        assert_eq!(
            fs::metadata(private_home.join(".lody-run"))
                .expect("stat .lody-run")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert!(
            fs::read_dir(&shared_tmp)
                .expect("read shared_tmp")
                .next()
                .is_none(),
            "shared world-writable tmp must remain untouched"
        );

        // 3. With a strictly 0700 private temp_dir (macOS per-user TMPDIR), uses it safely.
        let private_tmp = sandbox.path().join("priv-tmp");
        fs::create_dir_all(&private_tmp).expect("mkdir priv-tmp");
        fs::set_permissions(&private_tmp, fs::Permissions::from_mode(0o700))
            .expect("chmod priv-tmp 0700");
        let sock_priv_tmp = resolve_terminal_socket_path_with_roots(
            &deep_data_dir,
            "lody-oss",
            None,
            Some(&private_tmp),
            Some(&private_home),
        )
        .expect("resolve via private 0700 temp_dir");
        assert!(sock_priv_tmp.starts_with(&private_tmp));
        assert!(sock_priv_tmp.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES);

        // 4. With only shared 0777 temp_dir and no safe runtime/home dir, fails closed (never falls back to shared tmp).
        let err = resolve_terminal_socket_path_with_roots(
            &deep_data_dir,
            "lody-oss",
            None,
            Some(&shared_tmp),
            None,
        )
        .expect_err("must fail closed when no private short root exists");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(err.to_string().contains("local_ipc_socket_path_too_long"));
        assert!(
            fs::read_dir(&shared_tmp)
                .expect("read shared_tmp")
                .next()
                .is_none(),
            "fail-closed path must not touch shared tmp"
        );

        // 5. Symlinked runtime_dir is rejected and skipped.
        let sym_rt = sandbox.path().join("sym-rt");
        std::os::unix::fs::symlink(&private_runtime, &sym_rt).expect("symlink rt");
        let sock_skip_sym = resolve_terminal_socket_path_with_roots(
            &deep_data_dir,
            "lody-oss",
            Some(&sym_rt),
            Some(&shared_tmp),
            Some(&private_home),
        )
        .expect("skip symlinked runtime_dir and fall back to private home");
        assert!(sock_skip_sym.starts_with(private_home.join(".lody-run")));

        // 6. Intermediate length where `<namespace>-terminal.sock` > 103 but `run/t.sock` <= 103 stays inside `data_dir/run`.
        let base_len = sandbox.path().as_os_str().as_encoded_bytes().len();
        // Target run/t.sock length ~95 bytes so lody-oss-terminal.sock (~111 bytes) overflows while t.sock fits.
        let pad_len = 95usize.saturating_sub(base_len + "/".len() + "/run/t.sock".len());
        if pad_len > 0 {
            let mid_data_dir = sandbox.path().join("x".repeat(pad_len));
            fs::create_dir_all(&mid_data_dir).expect("mkdir mid_data_dir");
            let sock_mid = resolve_terminal_socket_path_with_roots(
                &mid_data_dir,
                "lody-oss",
                None,
                Some(&shared_tmp),
                None,
            )
            .expect("fit t.sock inside existing run dir");
            assert_eq!(sock_mid, mid_data_dir.join("run").join("t.sock"));
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn terminal_outbound_queue_coalesces_filters_unsubscribed_and_keeps_tail_on_10mb_burst() {
        let subscribed = Arc::new(parking_lot::Mutex::new(HashSet::from([
            "t1".to_owned(),
            "t2".to_owned(),
        ])));
        let q = TerminalOutboundQueue::new(1024, Arc::clone(&subscribed));

        // Unsubscribed terminal output must not enter the queue or consume budget.
        q.push(TerminalOutboundEvent::Data {
            terminal_id: "unsubscribed".into(),
            data: "X".repeat(2048),
            replay: None,
            seq: 1,
        });
        assert_eq!(q.state.lock().pending_bytes, 0);

        // Coalescing preserves sequence and control ordering.
        q.push(TerminalOutboundEvent::Data {
            terminal_id: "t1".into(),
            data: "abc".into(),
            replay: None,
            seq: 1,
        });
        q.push(TerminalOutboundEvent::Data {
            terminal_id: "t1".into(),
            data: "def".into(),
            replay: None,
            seq: 2,
        });
        q.push(TerminalOutboundEvent::Title {
            terminal_id: "t1".into(),
            title: "sh".into(),
        });
        q.push(TerminalOutboundEvent::Data {
            terminal_id: "t2".into(),
            data: "keep-t2".into(),
            replay: None,
            seq: 1,
        });

        match q.recv().await {
            TerminalQueueRecv::Event(TerminalOutboundEvent::Data { data, seq, .. }) => {
                assert_eq!(data, "abcdef");
                assert_eq!(seq, 2);
            }
            other => assert!(
                matches!(
                    other,
                    TerminalQueueRecv::Event(TerminalOutboundEvent::Data { .. })
                ),
                "expected coalesced data event"
            ),
        }
        assert!(matches!(
            q.recv().await,
            TerminalQueueRecv::Event(TerminalOutboundEvent::Title { .. })
        ));

        // Simulate >10 MB burst on t1 while reader has not drained yet.
        let chunk = "A".repeat(64 * 1024);
        for seq in 10..175 {
            q.push(TerminalOutboundEvent::Data {
                terminal_id: "t1".into(),
                data: chunk.clone(),
                replay: None,
                seq,
            });
        }
        q.push(TerminalOutboundEvent::Data {
            terminal_id: "t1".into(),
            data: "TAIL-SENTINEL".into(),
            replay: None,
            seq: 175,
        });
        q.push(TerminalOutboundEvent::Exit {
            terminal_id: "t1".into(),
            exit_code: 0,
            signal: None,
        });
        assert!(q.state.lock().pending_bytes <= 1024);

        let mut saw_t2 = false;
        let mut saw_tail_replay = false;
        let mut saw_exit = false;
        q.close();
        while let TerminalQueueRecv::Event(ev) = q.recv().await {
            match ev {
                TerminalOutboundEvent::Data {
                    terminal_id,
                    data,
                    replay,
                    ..
                } if terminal_id == "t2" => {
                    assert_eq!(data, "keep-t2");
                    saw_t2 = true;
                }
                TerminalOutboundEvent::Data {
                    terminal_id,
                    data,
                    replay,
                    ..
                } if terminal_id == "t1" && data.ends_with("TAIL-SENTINEL") => {
                    assert_eq!(replay, Some(true));
                    assert!(
                        data.starts_with(TERMINAL_TRIM_RESET),
                        "trimmed replay frame must prepend terminal reset"
                    );
                    saw_tail_replay = true;
                }
                TerminalOutboundEvent::Exit { terminal_id, .. } if terminal_id == "t1" => {
                    saw_exit = true;
                }
                _ => {}
            }
        }
        assert!(saw_t2, "other terminal output must not be evicted");
        assert!(
            saw_tail_replay,
            "tail sentinel must be delivered with replay=true"
        );
        assert!(saw_exit, "exit event must be preserved");
    }

    #[test]
    fn terminal_trim_starts_at_safe_escape_boundary_and_subsequent_output_is_clean() {
        // Mid-CSI sequence: cutting inside `\x1b[38;5;196m` must skip to `ok`.
        let csi = "prefix-\u{001b}[38;5;196mok";
        assert_eq!(utf8_tail_within_bytes(csi, 8), "ok");

        // Mid-OSC sequence terminated by BEL.
        let osc = "p\u{001b}]0;title-text\u{0007}after";
        assert_eq!(utf8_tail_within_bytes(osc, 12), "after");

        // Mid-DCS sequence terminated by ST.
        let dcs = "p\u{001b}Ppayload\u{001b}\\done";
        assert_eq!(utf8_tail_within_bytes(dcs, 10), "done");

        // Mid-UTF-8 multibyte character.
        assert_eq!(utf8_tail_within_bytes("aé", 1), "");
        assert_eq!(utf8_tail_within_bytes("abé", 2), "é");

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("rt");
        rt.block_on(async {
            let subscribed = Arc::new(parking_lot::Mutex::new(HashSet::from(["t1".to_string()])));
            let q = TerminalOutboundQueue::new(14, subscribed);

            // Push an oversized chunk whose cut lands inside `\x1b[38;5;196m` (64 + 11 + 7 - 14 = 68).
            let burst = format!("{}\u{001b}[38;5;196mTAIL-OK", "X".repeat(64));
            q.push(TerminalOutboundEvent::Data {
                terminal_id: "t1".into(),
                data: burst,
                replay: None,
                seq: 1,
            });
            let first = q.recv().await;
            assert!(matches!(
                &first,
                TerminalQueueRecv::Event(TerminalOutboundEvent::Data { .. })
            ));
            if let TerminalQueueRecv::Event(TerminalOutboundEvent::Data { data, replay, .. }) =
                first
            {
                assert_eq!(replay, Some(true));
                assert_eq!(data, format!("{TERMINAL_TRIM_RESET}TAIL-OK"));
            }

            // Follow-up normal output must arrive without replay flag or reset prefix.
            q.push(TerminalOutboundEvent::Data {
                terminal_id: "t1".into(),
                data: "NEXT-NORMAL\r\n".into(),
                replay: None,
                seq: 2,
            });
            let second = q.recv().await;
            assert!(matches!(
                &second,
                TerminalQueueRecv::Event(TerminalOutboundEvent::Data { .. })
            ));
            if let TerminalQueueRecv::Event(TerminalOutboundEvent::Data { data, replay, .. }) =
                second
            {
                assert_eq!(replay, None);
                assert_eq!(data, "NEXT-NORMAL\r\n");
            }
        });
    }
}
